// Unified read/write streams and their builder — the TypeScript analogue of
// .NET's IMutableStream / IImmutableStream / IStreamBuilder (StreamBuilder
// .CreateMutable() / .CreateImmutable()). One cursor serves both directions:
// writes overwrite at the cursor inside existing content and extend at the
// end (exactly like the .NET MutableStream), reads advance the same cursor.
// WireWriter (write-only) and WireReader (read-only) remain the narrower
// building blocks underneath; reach for these when you work with raw bytes
// directly, without defining a model.

import { crc32, crc32c } from './crc32.js';
import {
  ContextNullError,
  DEFAULT_MAX_ARRAY_LENGTH,
  PointerOverflowError,
  ScribeFormatError,
  ScribeTruncatedInputError,
} from './errors.js';
import { WireReader } from './reader.js';
import type { Endian, ScribeLengthPrefix } from './types.js';
import { WireWriter } from './writer.js';

function checkByteIndex(index: number, length: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= length) {
    throw new ScribeTruncatedInputError(`Index ${index} is outside the stream (length ${length}).`);
  }
}

function checkSlice(offset: number, count: number, length: number): void {
  if (
    !Number.isInteger(offset) || !Number.isInteger(count) ||
    offset < 0 || count < 0 || offset + count > length
  ) {
    throw new ScribeFormatError(`Slice [${offset},${offset + count}) outside length ${length}.`);
  }
}

/**
 * A growable stream you can both read and write with one cursor — the
 * analogue of .NET's `IMutableStream` (from `StreamBuilder.createMutable()`).
 * All primitive reads/writes mirror `WireReader`/`WireWriter`; write methods
 * return `this` so calls chain fluently, like the .NET contexts.
 */
export class MutableStream {
  private backing: Uint8Array;
  private len = 0;
  private pos = 0;

  constructor(
    initial?: ArrayLike<number>,
    private readonly maxArrayLength: number = DEFAULT_MAX_ARRAY_LENGTH,
  ) {
    const src = initial === undefined ? new Uint8Array(0) : Uint8Array.from(initial);
    this.backing = new Uint8Array(Math.max(16, src.length));
    this.backing.set(src);
    this.len = src.length;
  }

  /** Number of bytes currently stored. */
  get length(): number {
    return this.len;
  }

  /** Current read/write position (0..length). */
  get position(): number {
    return this.pos;
  }

  /** Bytes remaining from {@link position} to the end. */
  get remaining(): number {
    return this.len - this.pos;
  }

  /** Whether the cursor has reached the end of the buffer. */
  get atEnd(): boolean {
    return this.pos >= this.len;
  }

  /** A copy of all bytes currently stored. */
  toBytes(): Uint8Array {
    return this.backing.slice(0, this.len);
  }

  /** Bytes before the cursor (a copy) — what checksumming converters read. */
  bytesSoFar(): Uint8Array {
    return this.backing.slice(0, this.pos);
  }

  /** Byte at an absolute index (0..length-1), cursor-independent. */
  byteAt(index: number): number {
    checkByteIndex(index, this.len);
    return this.backing[index];
  }

  /** Iterates over all stored bytes, from index 0. */
  *[Symbol.iterator](): IterableIterator<number> {
    yield* this.toBytes();
  }

  /** Deep copy: same bytes, cursor reset to 0. */
  clone(): MutableStream {
    return new MutableStream(this.toBytes(), this.maxArrayLength);
  }

  /** Byte-for-byte comparison against another stream or byte array (all bytes, any cursor). */
  equals(other: MutableStream | ImmutableStream | Uint8Array): boolean {
    const bytes = other instanceof Uint8Array ? other : other.toBytes();
    if (bytes.length !== this.len) return false;
    for (let i = 0; i < this.len; i++) if (this.backing[i] !== bytes[i]) return false;
    return true;
  }

  /** A new immutable stream over a copy of bytes [offset, offset+count). */
  slice(offset: number, count: number): ImmutableStream {
    checkSlice(offset, count, this.len);
    return new ImmutableStream(this.backing.slice(offset, offset + count));
  }

  /** IEEE CRC-32 over all stored bytes. */
  crc32(): number {
    return crc32(this.toBytes());
  }

  /** CRC-32C (Castagnoli) over all stored bytes. */
  crc32C(): number {
    return crc32c(this.toBytes());
  }

  // -- cursor movement -------------------------------------------------------

  /** Moves the cursor to an absolute position (0..length). */
  moveTo(position: number): this {
    if (!Number.isInteger(position) || position < 0 || position > this.len) {
      throw new PointerOverflowError(
        `Value of ${this.pos} has to be contained within the range of 0..${this.len}.`,
      );
    }
    this.pos = position;
    return this;
  }

  /** Moves the cursor by a signed offset. */
  moveBy(offset: number): this {
    if (!Number.isInteger(offset)) {
      throw new PointerOverflowError(
        `Value of ${this.pos} has to be contained within the range of 0..${this.len}.`,
      );
    }
    return this.moveTo(this.pos + offset);
  }

  /** Skips `count` bytes ahead. Throws ScribeTruncatedInputError past the end. */
  skip(count: number): this {
    if (!Number.isInteger(count) || count < 0) {
      throw new ScribeFormatError(`Cannot skip a negative number of bytes (${count}).`);
    }
    if (this.pos + count > this.len) {
      throw new ScribeTruncatedInputError(
        `Truncated input: wanted ${count} byte(s) at offset ${this.pos} (length ${this.len}).`,
      );
    }
    this.pos += count;
    return this;
  }

  /** Alias for {@link skip}. */
  skipBytes(count: number): this {
    return this.skip(count);
  }

  /** Advances to the next `alignment` boundary; returns bytes skipped. */
  alignRead(alignment: number): number {
    if (!Number.isInteger(alignment) || alignment <= 0) {
      throw new ScribeFormatError(`Alignment must be > 0, got ${alignment}.`);
    }
    const skipped = (alignment - (this.pos % alignment)) % alignment;
    if (skipped > 0) this.skip(skipped);
    return skipped;
  }

  /**
   * Overwrites every stored byte with `value` and leaves the cursor at the
   * end (the .NET `FillWith`). On an empty stream this is a no-op.
   */
  fillWith(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) {
      throw new ScribeFormatError(`byte value ${value} is out of range (0..255).`);
    }
    this.backing.fill(value, 0, this.len);
    this.pos = this.len;
    return this;
  }

  // -- delegation plumbing -----------------------------------------------------

  private ensureCapacity(needed: number): void {
    if (needed <= this.backing.length) return;
    let capacity = Math.max(16, this.backing.length * 2);
    while (capacity < needed) capacity *= 2;
    const grown = new Uint8Array(capacity);
    grown.set(this.backing.subarray(0, this.len));
    this.backing = grown;
  }

  private writeWith(fn: (writer: WireWriter) => void): this {
    const writer = new WireWriter();
    fn(writer);
    const bytes = writer.toBytes();
    if (bytes.length > 0) {
      this.ensureCapacity(this.pos + bytes.length);
      this.backing.set(bytes, this.pos);
      this.pos += bytes.length;
      if (this.pos > this.len) this.len = this.pos;
    }
    return this;
  }

  private readWith<T>(fn: (reader: WireReader) => T): T {
    const view = this.backing.subarray(this.pos, this.len);
    const reader = new WireReader(view, this.maxArrayLength);
    const value = fn(reader);
    this.pos += reader.position;
    return value;
  }

  // -- writes (fluent: every method returns this) ------------------------------

  /** Writes raw bytes at the cursor. */
  writeBytes(bytes: ArrayLike<number>): this { return this.writeWith((w) => w.writeBytes(bytes)); }
  /** Writes bytes from a span at the cursor. */
  writeSpan(bytes: ArrayLike<number>): this { return this.writeWith((w) => w.writeSpan(bytes)); }
  /** Writes bytes, requiring exactly `fixedLength` of them. */
  writeFixedBytes(bytes: ArrayLike<number>, fixedLength: number): this {
    return this.writeWith((w) => w.writeFixedBytes(bytes, fixedLength));
  }
  /** Writes `count` padding bytes filled with `fill` (default 0). */
  writePadding(count: number, fill = 0): this { return this.writeWith((w) => w.writePadding(count, fill)); }
  /** Writes an unsigned 8-bit integer (byte) at the cursor. */
  writeUInt8(value: number): this { return this.writeWith((w) => w.writeUInt8(value)); }
  /** Writes a signed 8-bit integer at the cursor. */
  writeInt8(value: number): this { return this.writeWith((w) => w.writeInt8(value)); }
  /** Writes a boolean at the cursor. */
  writeBoolean(value: boolean): this { return this.writeWith((w) => w.writeBoolean(value)); }
  /** Writes a signed 16-bit integer at the cursor. */
  writeInt16(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeInt16(value, endian)); }
  /** Writes an unsigned 16-bit integer at the cursor. */
  writeUInt16(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeUInt16(value, endian)); }
  /** Writes a UTF-16 code unit (char) at the cursor. */
  writeCharCodeUnit(value: number, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeCharCodeUnit(value, endian));
  }
  /** Writes a signed 32-bit integer at the cursor. */
  writeInt32(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeInt32(value, endian)); }
  /** Writes an unsigned 32-bit integer at the cursor. */
  writeUInt32(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeUInt32(value, endian)); }
  /** Writes a signed 64-bit integer at the cursor. */
  writeInt64(value: bigint | number, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeInt64(value, endian));
  }
  /** Writes an unsigned 64-bit integer at the cursor. */
  writeUInt64(value: bigint | number, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeUInt64(value, endian));
  }
  /** Writes a 32-bit float at the cursor. */
  writeSingle(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeSingle(value, endian)); }
  /** Writes a 64-bit float at the cursor. */
  writeDouble(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeDouble(value, endian)); }
  /** Writes a half-precision float at the cursor. */
  writeFloat16(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeFloat16(value, endian)); }
  /** Writes a half-precision float at the cursor. */
  writeHalf(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeHalf(value, endian)); }
  /** Writes an unsigned 24-bit integer at the cursor. */
  writeUInt24(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeUInt24(value, endian)); }
  /** Writes a signed 24-bit integer at the cursor. */
  writeInt24(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeInt24(value, endian)); }
  /** Writes an unsigned 48-bit integer at the cursor. */
  writeUInt48(value: bigint | number, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeUInt48(value, endian));
  }
  /** Writes a signed 48-bit integer at the cursor. */
  writeInt48(value: bigint | number, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeInt48(value, endian));
  }
  /** Writes an unsigned LEB128 varint (VarUInt32) at the cursor. */
  writeVarUInt32(value: number): this { return this.writeWith((w) => w.writeVarUInt32(value)); }
  /** Writes a zigzag varint (VarInt32) at the cursor. */
  writeVarInt32(value: number): this { return this.writeWith((w) => w.writeVarInt32(value)); }
  /** Writes a seven-bit-encoded integer at the cursor. */
  writeSevenBitEncodedInt(value: number): this { return this.writeWith((w) => w.writeSevenBitEncodedInt(value)); }
  /** Writes a length prefix at the cursor. */
  writeLengthPrefix(count: number, prefix: ScribeLengthPrefix, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeLengthPrefix(count, prefix, endian));
  }
  /** Writes a GUID at the cursor. */
  writeGuid(value: string): this { return this.writeWith((w) => w.writeGuid(value)); }
  /** Writes a decimal value at the cursor. */
  writeDecimal(value: string | number, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeDecimal(value, endian));
  }
  /** Writes a datetime (Unix milliseconds) at the cursor. */
  writeDateTime(value: Date, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeDateTime(value, endian));
  }
  /** Writes a UTC datetime (Unix milliseconds) at the cursor. */
  writeDateTimeUtc(value: Date, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeDateTimeUtc(value, endian));
  }
  /** Writes a timespan (in .NET ticks) at the cursor. */
  writeTimeSpan(ticks: bigint | number, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeTimeSpan(ticks, endian));
  }
  /** Writes a datetime-offset value at the cursor. */
  writeDateTimeOffset(value: { ticks: bigint | number; offsetMinutes: number }, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeDateTimeOffset(value, endian));
  }
  /** Writes a U8-length-prefixed string at the cursor. */
  writeStringU8(value: string): this { return this.writeWith((w) => w.writeStringU8(value)); }
  /** Writes a U16-length-prefixed string at the cursor. */
  writeStringU16(value: string, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeStringU16(value, endian));
  }
  /** Writes a U32-length-prefixed string at the cursor. */
  writeStringU32(value: string, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeStringU32(value, endian));
  }
  /** Writes a signed 16-bit integer in big-endian byte order at the cursor. */
  writeInt16BigEndian(value: number): this { return this.writeWith((w) => w.writeInt16BigEndian(value)); }
  /** Writes a signed 16-bit integer in little-endian byte order at the cursor. */
  writeInt16LittleEndian(value: number): this { return this.writeWith((w) => w.writeInt16LittleEndian(value)); }
  /** Writes an unsigned 16-bit integer in big-endian byte order at the cursor. */
  writeUInt16BigEndian(value: number): this { return this.writeWith((w) => w.writeUInt16BigEndian(value)); }
  /** Writes an unsigned 16-bit integer in little-endian byte order at the cursor. */
  writeUInt16LittleEndian(value: number): this { return this.writeWith((w) => w.writeUInt16LittleEndian(value)); }
  /** Writes a signed 32-bit integer in big-endian byte order at the cursor. */
  writeInt32BigEndian(value: number): this { return this.writeWith((w) => w.writeInt32BigEndian(value)); }
  /** Writes a signed 32-bit integer in little-endian byte order at the cursor. */
  writeInt32LittleEndian(value: number): this { return this.writeWith((w) => w.writeInt32LittleEndian(value)); }
  /** Writes an unsigned 32-bit integer in big-endian byte order at the cursor. */
  writeUInt32BigEndian(value: number): this { return this.writeWith((w) => w.writeUInt32BigEndian(value)); }
  /** Writes an unsigned 32-bit integer in little-endian byte order at the cursor. */
  writeUInt32LittleEndian(value: number): this { return this.writeWith((w) => w.writeUInt32LittleEndian(value)); }
  /** Writes a signed 64-bit integer in big-endian byte order at the cursor. */
  writeInt64BigEndian(value: bigint | number): this { return this.writeWith((w) => w.writeInt64BigEndian(value)); }
  /** Writes a signed 64-bit integer in little-endian byte order at the cursor. */
  writeInt64LittleEndian(value: bigint | number): this { return this.writeWith((w) => w.writeInt64LittleEndian(value)); }
  /** Writes an unsigned 64-bit integer in big-endian byte order at the cursor. */
  writeUInt64BigEndian(value: bigint | number): this { return this.writeWith((w) => w.writeUInt64BigEndian(value)); }
  /** Writes an unsigned 64-bit integer in little-endian byte order at the cursor. */
  writeUInt64LittleEndian(value: bigint | number): this { return this.writeWith((w) => w.writeUInt64LittleEndian(value)); }
  /** Writes a 32-bit float in big-endian byte order at the cursor. */
  writeSingleBigEndian(value: number): this { return this.writeWith((w) => w.writeSingleBigEndian(value)); }
  /** Writes a 32-bit float in little-endian byte order at the cursor. */
  writeSingleLittleEndian(value: number): this { return this.writeWith((w) => w.writeSingleLittleEndian(value)); }
  /** Writes a 64-bit float in big-endian byte order at the cursor. */
  writeDoubleBigEndian(value: number): this { return this.writeWith((w) => w.writeDoubleBigEndian(value)); }
  /** Writes a 64-bit float in little-endian byte order at the cursor. */
  writeDoubleLittleEndian(value: number): this { return this.writeWith((w) => w.writeDoubleLittleEndian(value)); }
  /** Writes a signed 16-bit integer in host byte order at the cursor. */
  writeInt16Native(value: number): this { return this.writeWith((w) => w.writeInt16Native(value)); }
  /** Writes an unsigned 16-bit integer in host byte order at the cursor. */
  writeUInt16Native(value: number): this { return this.writeWith((w) => w.writeUInt16Native(value)); }
  /** Writes a signed 32-bit integer in host byte order at the cursor. */
  writeInt32Native(value: number): this { return this.writeWith((w) => w.writeInt32Native(value)); }
  /** Writes an unsigned 32-bit integer in host byte order at the cursor. */
  writeUInt32Native(value: number): this { return this.writeWith((w) => w.writeUInt32Native(value)); }
  /** Writes a signed 64-bit integer in host byte order at the cursor. */
  writeInt64Native(value: bigint | number): this { return this.writeWith((w) => w.writeInt64Native(value)); }
  /** Writes an unsigned 64-bit integer in host byte order at the cursor. */
  writeUInt64Native(value: bigint | number): this { return this.writeWith((w) => w.writeUInt64Native(value)); }
  /** Writes a 32-bit float in host byte order at the cursor. */
  writeSingleNative(value: number): this { return this.writeWith((w) => w.writeSingleNative(value)); }
  /** Writes a 64-bit float in host byte order at the cursor. */
  writeDoubleNative(value: number): this { return this.writeWith((w) => w.writeDoubleNative(value)); }

  // -- reads -------------------------------------------------------------------

  /** Reads raw bytes at the cursor. */
  readBytes(count: number): Uint8Array { return this.readWith((r) => r.readBytes(count)); }
  /** Reads exactly `count` bytes or throws `ScribeTruncatedInputError`. */
  readBytesExact(count: number): Uint8Array { return this.readWith((r) => r.readBytesExact(count)); }
  /** Reads `count` bytes. */
  readBytesMemory(count: number): Uint8Array { return this.readWith((r) => r.readBytesMemory(count)); }
  /** Reads exactly `count` bytes. */
  readFixedBytes(count: number): Uint8Array { return this.readWith((r) => r.readFixedBytes(count)); }
  /** Tries to read an unsigned 8-bit integer (byte) at the cursor; returns null instead of throwing when too few bytes remain. */
  tryReadUInt8(): number | null { return this.readWith((r) => r.tryReadUInt8()); }
  /** Tries to read raw bytes at the cursor; returns null instead of throwing when too few bytes remain. */
  tryReadBytes(count: number): Uint8Array | null { return this.readWith((r) => r.tryReadBytes(count)); }
  /** Reads as many bytes as fit into `destination`, returning the count copied. */
  readInto(destination: Uint8Array): number { return this.readWith((r) => r.readInto(destination)); }
  /** Reads exactly `destination.length` bytes into `destination`, throwing `ScribeTruncatedInputError` on short input. */
  readExactly(destination: Uint8Array): void { this.readWith((r) => r.readExactly(destination)); }
  /** Reads an unsigned 8-bit integer (byte) at the cursor. */
  readUInt8(): number { return this.readWith((r) => r.readUInt8()); }
  /** Reads a signed 8-bit integer at the cursor. */
  readInt8(): number { return this.readWith((r) => r.readInt8()); }
  /** Reads a boolean at the cursor. */
  readBoolean(): boolean { return this.readWith((r) => r.readBoolean()); }
  /** Reads a signed 16-bit integer at the cursor. */
  readInt16(endian: Endian = 'little'): number { return this.readWith((r) => r.readInt16(endian)); }
  /** Reads an unsigned 16-bit integer at the cursor. */
  readUInt16(endian: Endian = 'little'): number { return this.readWith((r) => r.readUInt16(endian)); }
  /** Reads a UTF-16 code unit (char) at the cursor. */
  readCharCodeUnit(endian: Endian = 'little'): number { return this.readWith((r) => r.readCharCodeUnit(endian)); }
  /** Reads a signed 32-bit integer at the cursor. */
  readInt32(endian: Endian = 'little'): number { return this.readWith((r) => r.readInt32(endian)); }
  /** Reads an unsigned 32-bit integer at the cursor. */
  readUInt32(endian: Endian = 'little'): number { return this.readWith((r) => r.readUInt32(endian)); }
  /** Reads a signed 64-bit integer at the cursor. */
  readInt64(endian: Endian = 'little'): bigint { return this.readWith((r) => r.readInt64(endian)); }
  /** Reads an unsigned 64-bit integer at the cursor. */
  readUInt64(endian: Endian = 'little'): bigint { return this.readWith((r) => r.readUInt64(endian)); }
  /** Reads a 32-bit float at the cursor. */
  readSingle(endian: Endian = 'little'): number { return this.readWith((r) => r.readSingle(endian)); }
  /** Reads a 64-bit float at the cursor. */
  readDouble(endian: Endian = 'little'): number { return this.readWith((r) => r.readDouble(endian)); }
  /** Reads a half-precision float at the cursor. */
  readFloat16(endian: Endian = 'little'): number { return this.readWith((r) => r.readFloat16(endian)); }
  /** Reads a half-precision float at the cursor. */
  readHalf(endian: Endian = 'little'): number { return this.readWith((r) => r.readHalf(endian)); }
  /** Reads an unsigned 24-bit integer at the cursor. */
  readUInt24(endian: Endian = 'little'): number { return this.readWith((r) => r.readUInt24(endian)); }
  /** Reads a signed 24-bit integer at the cursor. */
  readInt24(endian: Endian = 'little'): number { return this.readWith((r) => r.readInt24(endian)); }
  /** Reads an unsigned 48-bit integer at the cursor. */
  readUInt48(endian: Endian = 'little'): number { return this.readWith((r) => r.readUInt48(endian)); }
  /** Reads a signed 48-bit integer at the cursor. */
  readInt48(endian: Endian = 'little'): number { return this.readWith((r) => r.readInt48(endian)); }
  /** Reads an unsigned LEB128 varint (VarUInt32) at the cursor. */
  readVarUInt32(): number { return this.readWith((r) => r.readVarUInt32()); }
  /** Reads a zigzag varint (VarInt32) at the cursor. */
  readVarInt32(): number { return this.readWith((r) => r.readVarInt32()); }
  /** Reads a seven-bit-encoded integer at the cursor. */
  readSevenBitEncodedInt(): number { return this.readWith((r) => r.readSevenBitEncodedInt()); }
  /** Reads a length prefix at the cursor. */
  readLengthPrefix(prefix: ScribeLengthPrefix, endian: Endian = 'little'): number {
    return this.readWith((r) => r.readLengthPrefix(prefix, endian));
  }
  /** Returns `count` after validating it against the maximum array length cap (throws `ScribeFormatError` when exceeded). */
  checkLength(count: number): number { return this.readWith((r) => r.checkLength(count)); }
  /** Reads a GUID at the cursor. */
  readGuid(): string { return this.readWith((r) => r.readGuid()); }
  /** Reads a decimal value at the cursor. */
  readDecimal(endian: Endian = 'little'): string { return this.readWith((r) => r.readDecimal(endian)); }
  /** Reads a datetime (Unix milliseconds) at the cursor. */
  readDateTime(endian: Endian = 'little'): Date { return this.readWith((r) => r.readDateTime(endian)); }
  /** Reads a UTC datetime (Unix milliseconds) at the cursor. */
  readDateTimeUtc(endian: Endian = 'little'): Date { return this.readWith((r) => r.readDateTimeUtc(endian)); }
  /** Reads a timespan (in .NET ticks) at the cursor. */
  readTimeSpan(endian: Endian = 'little'): bigint { return this.readWith((r) => r.readTimeSpan(endian)); }
  /** Reads a datetime-offset value at the cursor. */
  readDateTimeOffset(endian: Endian = 'little'): { ticks: bigint; offsetMinutes: number } {
    return this.readWith((r) => r.readDateTimeOffset(endian));
  }
  /** Reads a U8-length-prefixed string at the cursor. */
  readStringU8(): string { return this.readWith((r) => r.readStringU8()); }
  /** Reads a U16-length-prefixed string at the cursor. */
  readStringU16(endian: Endian = 'little'): string { return this.readWith((r) => r.readStringU16(endian)); }
  /** Reads a U32-length-prefixed string at the cursor. */
  readStringU32(endian: Endian = 'little'): string { return this.readWith((r) => r.readStringU32(endian)); }
  /** Reads a signed 16-bit integer in big-endian byte order at the cursor. */
  readInt16BigEndian(): number { return this.readWith((r) => r.readInt16BigEndian()); }
  /** Reads a signed 16-bit integer in little-endian byte order at the cursor. */
  readInt16LittleEndian(): number { return this.readWith((r) => r.readInt16LittleEndian()); }
  /** Reads an unsigned 16-bit integer in big-endian byte order at the cursor. */
  readUInt16BigEndian(): number { return this.readWith((r) => r.readUInt16BigEndian()); }
  /** Reads an unsigned 16-bit integer in little-endian byte order at the cursor. */
  readUInt16LittleEndian(): number { return this.readWith((r) => r.readUInt16LittleEndian()); }
  /** Reads a signed 32-bit integer in big-endian byte order at the cursor. */
  readInt32BigEndian(): number { return this.readWith((r) => r.readInt32BigEndian()); }
  /** Reads a signed 32-bit integer in little-endian byte order at the cursor. */
  readInt32LittleEndian(): number { return this.readWith((r) => r.readInt32LittleEndian()); }
  /** Reads an unsigned 32-bit integer in big-endian byte order at the cursor. */
  readUInt32BigEndian(): number { return this.readWith((r) => r.readUInt32BigEndian()); }
  /** Reads an unsigned 32-bit integer in little-endian byte order at the cursor. */
  readUInt32LittleEndian(): number { return this.readWith((r) => r.readUInt32LittleEndian()); }
  /** Reads a signed 64-bit integer in big-endian byte order at the cursor. */
  readInt64BigEndian(): bigint { return this.readWith((r) => r.readInt64BigEndian()); }
  /** Reads a signed 64-bit integer in little-endian byte order at the cursor. */
  readInt64LittleEndian(): bigint { return this.readWith((r) => r.readInt64LittleEndian()); }
  /** Reads an unsigned 64-bit integer in big-endian byte order at the cursor. */
  readUInt64BigEndian(): bigint { return this.readWith((r) => r.readUInt64BigEndian()); }
  /** Reads an unsigned 64-bit integer in little-endian byte order at the cursor. */
  readUInt64LittleEndian(): bigint { return this.readWith((r) => r.readUInt64LittleEndian()); }
  /** Reads a 32-bit float in big-endian byte order at the cursor. */
  readSingleBigEndian(): number { return this.readWith((r) => r.readSingleBigEndian()); }
  /** Reads a 32-bit float in little-endian byte order at the cursor. */
  readSingleLittleEndian(): number { return this.readWith((r) => r.readSingleLittleEndian()); }
  /** Reads a 64-bit float in big-endian byte order at the cursor. */
  readDoubleBigEndian(): number { return this.readWith((r) => r.readDoubleBigEndian()); }
  /** Reads a 64-bit float in little-endian byte order at the cursor. */
  readDoubleLittleEndian(): number { return this.readWith((r) => r.readDoubleLittleEndian()); }
  /** Reads a signed 16-bit integer in host byte order at the cursor. */
  readInt16Native(): number { return this.readWith((r) => r.readInt16Native()); }
  /** Reads an unsigned 16-bit integer in host byte order at the cursor. */
  readUInt16Native(): number { return this.readWith((r) => r.readUInt16Native()); }
  /** Reads a signed 32-bit integer in host byte order at the cursor. */
  readInt32Native(): number { return this.readWith((r) => r.readInt32Native()); }
  /** Reads an unsigned 32-bit integer in host byte order at the cursor. */
  readUInt32Native(): number { return this.readWith((r) => r.readUInt32Native()); }
  /** Reads a signed 64-bit integer in host byte order at the cursor. */
  readInt64Native(): bigint { return this.readWith((r) => r.readInt64Native()); }
  /** Reads an unsigned 64-bit integer in host byte order at the cursor. */
  readUInt64Native(): bigint { return this.readWith((r) => r.readUInt64Native()); }
  /** Reads a 32-bit float in host byte order at the cursor. */
  readSingleNative(): number { return this.readWith((r) => r.readSingleNative()); }
  /** Reads a 64-bit float in host byte order at the cursor. */
  readDoubleNative(): number { return this.readWith((r) => r.readDoubleNative()); }
}

/**
 * A read-only stream over a private copy of the given bytes — the analogue of
 * .NET's `IImmutableStream` (from `StreamBuilder.createImmutable(bytes)`).
 * Everything readable is inherited from `WireReader`; this adds the stream
 * operations (slice/clone/equals).
 */
export class ImmutableStream extends WireReader {
  constructor(bytes: ArrayLike<number>, maxArrayLength?: number) {
    super(Uint8Array.from(bytes), maxArrayLength);
  }

  /** A new immutable stream over a copy of bytes [offset, offset+count). */
  slice(offset: number, count: number): ImmutableStream {
    checkSlice(offset, count, this.length);
    return new ImmutableStream(this.toBytes().subarray(offset, offset + count));
  }

  /** Copy with the cursor reset to 0. */
  clone(): ImmutableStream {
    return new ImmutableStream(this.toBytes());
  }

  /** Byte-for-byte comparison against another stream or byte array (all bytes, any cursor). */
  equals(other: ImmutableStream | MutableStream | Uint8Array): boolean {
    const bytes = other instanceof Uint8Array ? other : other.toBytes();
    const mine = this.toBytes();
    if (bytes.length !== mine.length) return false;
    for (let i = 0; i < mine.length; i++) if (mine[i] !== bytes[i]) return false;
    return true;
  }
}

/**
 * Factory/builder for streams — the analogue of .NET's `StreamBuilder` /
 * `IStreamBuilder`. The `withContext(...).build...( )` form is consume-once:
 * building takes the context, so a second build starts empty (mutable) or
 * throws `ContextNullError` (immutable), exactly as in .NET.
 */
export class StreamBuilder {
  private context: Uint8Array | null = null;

  /** A new builder (`.NET`: `StreamBuilder.GetInstance()`). */
  static getInstance(): StreamBuilder {
    return new StreamBuilder();
  }

  /** A fresh empty mutable stream. */
  static createMutable(initial?: ArrayLike<number>): MutableStream {
    return new MutableStream(initial);
  }

  /** A read-only stream over a copy of `bytes`. */
  static createImmutable(bytes: ArrayLike<number>): ImmutableStream {
    return new ImmutableStream(bytes);
  }

  /** Sets the initial bytes for the next build; returns this builder for chaining. */
  withContext(context: ArrayLike<number>): this {
    if (context == null) {
      throw new ScribeFormatError('context must not be null.');
    }
    this.context = Uint8Array.from(context);
    return this;
  }

  /** Builds a mutable stream over the context bytes (consumes them), or an empty one. */
  buildMutableStream(): MutableStream {
    if (this.context === null) return new MutableStream();
    const context = this.context;
    this.context = null;
    return new MutableStream(context);
  }

  /** Builds an immutable stream over the context bytes (consumes them). Throws when no context was set. */
  buildImmutableStream(): ImmutableStream {
    if (this.context === null) {
      throw new ContextNullError(
        'IImmutableStream requires initial Context of Uint8Array to be provided.',
      );
    }
    const context = this.context;
    this.context = null;
    return new ImmutableStream(context);
  }
}

/** Creates an empty (or pre-filled) mutable stream — shorthand for `StreamBuilder.createMutable()`. */
export function createMutableStream(initial?: ArrayLike<number>): MutableStream {
  return new MutableStream(initial);
}

/** Creates a read-only stream over a copy of `bytes` — shorthand for `StreamBuilder.createImmutable()`. */
export function createImmutableStream(bytes: ArrayLike<number>): ImmutableStream {
  return new ImmutableStream(bytes);
}

/** Creates a stream builder — shorthand for `StreamBuilder.getInstance()`. */
export function createStreamBuilder(): StreamBuilder {
  return new StreamBuilder();
}

// .NET interface names as type aliases, for discoverability when porting code.
/** .NET interface name for `MutableStream`, kept as a type alias for porting discoverability. */
export type IMutableStream = MutableStream;
/** .NET interface name for `ImmutableStream`, kept as a type alias. */
export type IImmutableStream = ImmutableStream;
/** .NET interface name for `StreamBuilder`, kept as a type alias. */
export type IStreamBuilder = StreamBuilder;

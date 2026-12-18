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
  TruncatedInputError,
} from './errors.js';
import { WireReader } from './reader.js';
import type { Endian, LengthPrefix } from './types.js';
import { WireWriter } from './writer.js';

function checkByteIndex(index: number, length: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= length) {
    throw new TruncatedInputError(`Index ${index} is outside the stream (length ${length}).`);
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

  /** Skips `count` bytes ahead. Throws TruncatedInputError past the end. */
  skip(count: number): this {
    if (!Number.isInteger(count) || count < 0) {
      throw new ScribeFormatError(`Cannot skip a negative number of bytes (${count}).`);
    }
    if (this.pos + count > this.len) {
      throw new TruncatedInputError(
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

  writeBytes(bytes: ArrayLike<number>): this { return this.writeWith((w) => w.writeBytes(bytes)); }
  writeSpan(bytes: ArrayLike<number>): this { return this.writeWith((w) => w.writeSpan(bytes)); }
  writeFixedBytes(bytes: ArrayLike<number>, fixedLength: number): this {
    return this.writeWith((w) => w.writeFixedBytes(bytes, fixedLength));
  }
  writePadding(count: number, fill = 0): this { return this.writeWith((w) => w.writePadding(count, fill)); }
  writeUInt8(value: number): this { return this.writeWith((w) => w.writeUInt8(value)); }
  writeInt8(value: number): this { return this.writeWith((w) => w.writeInt8(value)); }
  writeBoolean(value: boolean): this { return this.writeWith((w) => w.writeBoolean(value)); }
  writeInt16(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeInt16(value, endian)); }
  writeUInt16(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeUInt16(value, endian)); }
  writeCharCodeUnit(value: number, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeCharCodeUnit(value, endian));
  }
  writeInt32(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeInt32(value, endian)); }
  writeUInt32(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeUInt32(value, endian)); }
  writeInt64(value: bigint | number, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeInt64(value, endian));
  }
  writeUInt64(value: bigint | number, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeUInt64(value, endian));
  }
  writeSingle(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeSingle(value, endian)); }
  writeDouble(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeDouble(value, endian)); }
  writeFloat16(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeFloat16(value, endian)); }
  writeHalf(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeHalf(value, endian)); }
  writeUInt24(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeUInt24(value, endian)); }
  writeInt24(value: number, endian: Endian = 'little'): this { return this.writeWith((w) => w.writeInt24(value, endian)); }
  writeUInt48(value: bigint | number, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeUInt48(value, endian));
  }
  writeInt48(value: bigint | number, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeInt48(value, endian));
  }
  writeVarUInt32(value: number): this { return this.writeWith((w) => w.writeVarUInt32(value)); }
  writeVarInt32(value: number): this { return this.writeWith((w) => w.writeVarInt32(value)); }
  writeSevenBitEncodedInt(value: number): this { return this.writeWith((w) => w.writeSevenBitEncodedInt(value)); }
  writeLengthPrefix(count: number, prefix: LengthPrefix, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeLengthPrefix(count, prefix, endian));
  }
  writeGuid(value: string): this { return this.writeWith((w) => w.writeGuid(value)); }
  writeDecimal(value: string | number, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeDecimal(value, endian));
  }
  writeDateTime(value: Date, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeDateTime(value, endian));
  }
  writeDateTimeUtc(value: Date, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeDateTimeUtc(value, endian));
  }
  writeTimeSpan(ticks: bigint | number, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeTimeSpan(ticks, endian));
  }
  writeDateTimeOffset(value: { ticks: bigint | number; offsetMinutes: number }, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeDateTimeOffset(value, endian));
  }
  writeStringU8(value: string): this { return this.writeWith((w) => w.writeStringU8(value)); }
  writeStringU16(value: string, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeStringU16(value, endian));
  }
  writeStringU32(value: string, endian: Endian = 'little'): this {
    return this.writeWith((w) => w.writeStringU32(value, endian));
  }
  writeInt16BigEndian(value: number): this { return this.writeWith((w) => w.writeInt16BigEndian(value)); }
  writeInt16LittleEndian(value: number): this { return this.writeWith((w) => w.writeInt16LittleEndian(value)); }
  writeUInt16BigEndian(value: number): this { return this.writeWith((w) => w.writeUInt16BigEndian(value)); }
  writeUInt16LittleEndian(value: number): this { return this.writeWith((w) => w.writeUInt16LittleEndian(value)); }
  writeInt32BigEndian(value: number): this { return this.writeWith((w) => w.writeInt32BigEndian(value)); }
  writeInt32LittleEndian(value: number): this { return this.writeWith((w) => w.writeInt32LittleEndian(value)); }
  writeUInt32BigEndian(value: number): this { return this.writeWith((w) => w.writeUInt32BigEndian(value)); }
  writeUInt32LittleEndian(value: number): this { return this.writeWith((w) => w.writeUInt32LittleEndian(value)); }
  writeInt64BigEndian(value: bigint | number): this { return this.writeWith((w) => w.writeInt64BigEndian(value)); }
  writeInt64LittleEndian(value: bigint | number): this { return this.writeWith((w) => w.writeInt64LittleEndian(value)); }
  writeUInt64BigEndian(value: bigint | number): this { return this.writeWith((w) => w.writeUInt64BigEndian(value)); }
  writeUInt64LittleEndian(value: bigint | number): this { return this.writeWith((w) => w.writeUInt64LittleEndian(value)); }
  writeSingleBigEndian(value: number): this { return this.writeWith((w) => w.writeSingleBigEndian(value)); }
  writeSingleLittleEndian(value: number): this { return this.writeWith((w) => w.writeSingleLittleEndian(value)); }
  writeDoubleBigEndian(value: number): this { return this.writeWith((w) => w.writeDoubleBigEndian(value)); }
  writeDoubleLittleEndian(value: number): this { return this.writeWith((w) => w.writeDoubleLittleEndian(value)); }
  writeInt16Native(value: number): this { return this.writeWith((w) => w.writeInt16Native(value)); }
  writeUInt16Native(value: number): this { return this.writeWith((w) => w.writeUInt16Native(value)); }
  writeInt32Native(value: number): this { return this.writeWith((w) => w.writeInt32Native(value)); }
  writeUInt32Native(value: number): this { return this.writeWith((w) => w.writeUInt32Native(value)); }
  writeInt64Native(value: bigint | number): this { return this.writeWith((w) => w.writeInt64Native(value)); }
  writeUInt64Native(value: bigint | number): this { return this.writeWith((w) => w.writeUInt64Native(value)); }
  writeSingleNative(value: number): this { return this.writeWith((w) => w.writeSingleNative(value)); }
  writeDoubleNative(value: number): this { return this.writeWith((w) => w.writeDoubleNative(value)); }

  // -- reads -------------------------------------------------------------------

  readBytes(count: number): Uint8Array { return this.readWith((r) => r.readBytes(count)); }
  readBytesExact(count: number): Uint8Array { return this.readWith((r) => r.readBytesExact(count)); }
  readBytesMemory(count: number): Uint8Array { return this.readWith((r) => r.readBytesMemory(count)); }
  readFixedBytes(count: number): Uint8Array { return this.readWith((r) => r.readFixedBytes(count)); }
  tryReadUInt8(): number | null { return this.readWith((r) => r.tryReadUInt8()); }
  tryReadBytes(count: number): Uint8Array | null { return this.readWith((r) => r.tryReadBytes(count)); }
  readInto(destination: Uint8Array): number { return this.readWith((r) => r.readInto(destination)); }
  readExactly(destination: Uint8Array): void { this.readWith((r) => r.readExactly(destination)); }
  readUInt8(): number { return this.readWith((r) => r.readUInt8()); }
  readInt8(): number { return this.readWith((r) => r.readInt8()); }
  readBoolean(): boolean { return this.readWith((r) => r.readBoolean()); }
  readInt16(endian: Endian = 'little'): number { return this.readWith((r) => r.readInt16(endian)); }
  readUInt16(endian: Endian = 'little'): number { return this.readWith((r) => r.readUInt16(endian)); }
  readCharCodeUnit(endian: Endian = 'little'): number { return this.readWith((r) => r.readCharCodeUnit(endian)); }
  readInt32(endian: Endian = 'little'): number { return this.readWith((r) => r.readInt32(endian)); }
  readUInt32(endian: Endian = 'little'): number { return this.readWith((r) => r.readUInt32(endian)); }
  readInt64(endian: Endian = 'little'): bigint { return this.readWith((r) => r.readInt64(endian)); }
  readUInt64(endian: Endian = 'little'): bigint { return this.readWith((r) => r.readUInt64(endian)); }
  readSingle(endian: Endian = 'little'): number { return this.readWith((r) => r.readSingle(endian)); }
  readDouble(endian: Endian = 'little'): number { return this.readWith((r) => r.readDouble(endian)); }
  readFloat16(endian: Endian = 'little'): number { return this.readWith((r) => r.readFloat16(endian)); }
  readHalf(endian: Endian = 'little'): number { return this.readWith((r) => r.readHalf(endian)); }
  readUInt24(endian: Endian = 'little'): number { return this.readWith((r) => r.readUInt24(endian)); }
  readInt24(endian: Endian = 'little'): number { return this.readWith((r) => r.readInt24(endian)); }
  readUInt48(endian: Endian = 'little'): number { return this.readWith((r) => r.readUInt48(endian)); }
  readInt48(endian: Endian = 'little'): number { return this.readWith((r) => r.readInt48(endian)); }
  readVarUInt32(): number { return this.readWith((r) => r.readVarUInt32()); }
  readVarInt32(): number { return this.readWith((r) => r.readVarInt32()); }
  readSevenBitEncodedInt(): number { return this.readWith((r) => r.readSevenBitEncodedInt()); }
  readLengthPrefix(prefix: LengthPrefix, endian: Endian = 'little'): number {
    return this.readWith((r) => r.readLengthPrefix(prefix, endian));
  }
  checkLength(count: number): number { return this.readWith((r) => r.checkLength(count)); }
  readGuid(): string { return this.readWith((r) => r.readGuid()); }
  readDecimal(endian: Endian = 'little'): string { return this.readWith((r) => r.readDecimal(endian)); }
  readDateTime(endian: Endian = 'little'): Date { return this.readWith((r) => r.readDateTime(endian)); }
  readDateTimeUtc(endian: Endian = 'little'): Date { return this.readWith((r) => r.readDateTimeUtc(endian)); }
  readTimeSpan(endian: Endian = 'little'): bigint { return this.readWith((r) => r.readTimeSpan(endian)); }
  readDateTimeOffset(endian: Endian = 'little'): { ticks: bigint; offsetMinutes: number } {
    return this.readWith((r) => r.readDateTimeOffset(endian));
  }
  readStringU8(): string { return this.readWith((r) => r.readStringU8()); }
  readStringU16(endian: Endian = 'little'): string { return this.readWith((r) => r.readStringU16(endian)); }
  readStringU32(endian: Endian = 'little'): string { return this.readWith((r) => r.readStringU32(endian)); }
  readInt16BigEndian(): number { return this.readWith((r) => r.readInt16BigEndian()); }
  readInt16LittleEndian(): number { return this.readWith((r) => r.readInt16LittleEndian()); }
  readUInt16BigEndian(): number { return this.readWith((r) => r.readUInt16BigEndian()); }
  readUInt16LittleEndian(): number { return this.readWith((r) => r.readUInt16LittleEndian()); }
  readInt32BigEndian(): number { return this.readWith((r) => r.readInt32BigEndian()); }
  readInt32LittleEndian(): number { return this.readWith((r) => r.readInt32LittleEndian()); }
  readUInt32BigEndian(): number { return this.readWith((r) => r.readUInt32BigEndian()); }
  readUInt32LittleEndian(): number { return this.readWith((r) => r.readUInt32LittleEndian()); }
  readInt64BigEndian(): bigint { return this.readWith((r) => r.readInt64BigEndian()); }
  readInt64LittleEndian(): bigint { return this.readWith((r) => r.readInt64LittleEndian()); }
  readUInt64BigEndian(): bigint { return this.readWith((r) => r.readUInt64BigEndian()); }
  readUInt64LittleEndian(): bigint { return this.readWith((r) => r.readUInt64LittleEndian()); }
  readSingleBigEndian(): number { return this.readWith((r) => r.readSingleBigEndian()); }
  readSingleLittleEndian(): number { return this.readWith((r) => r.readSingleLittleEndian()); }
  readDoubleBigEndian(): number { return this.readWith((r) => r.readDoubleBigEndian()); }
  readDoubleLittleEndian(): number { return this.readWith((r) => r.readDoubleLittleEndian()); }
  readInt16Native(): number { return this.readWith((r) => r.readInt16Native()); }
  readUInt16Native(): number { return this.readWith((r) => r.readUInt16Native()); }
  readInt32Native(): number { return this.readWith((r) => r.readInt32Native()); }
  readUInt32Native(): number { return this.readWith((r) => r.readUInt32Native()); }
  readInt64Native(): bigint { return this.readWith((r) => r.readInt64Native()); }
  readUInt64Native(): bigint { return this.readWith((r) => r.readUInt64Native()); }
  readSingleNative(): number { return this.readWith((r) => r.readSingleNative()); }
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
export type IMutableStream = MutableStream;
export type IImmutableStream = ImmutableStream;
export type IStreamBuilder = StreamBuilder;

// Sequential reader over a byte array with bounds tracking and length caps
// (WIRE-SPEC sections 2-5, 12). Truncated input throws ScribeTruncatedInputError;
// malformed framing throws ScribeFormatError.

import { crc32, crc32c } from './crc32.js';
import { decimalFromBits } from './decimal.js';
import {
  DEFAULT_MAX_ARRAY_LENGTH,
  PointerOverflowError,
  ScribeFormatError,
  ScribeTruncatedInputError,
} from './errors.js';
import { float16FromBits } from './float16.js';
import { guidFromBytes } from './guid.js';
import { decodeText } from './text.js';
import { HOST_ENDIAN, isLittleEndian, type Endian, type ScribeLengthPrefix } from './types.js';

/**
 * Low-level cursor reader over a `Uint8Array` (the two-object style
 * counterpart of `ImmutableStream`). Reads are bounds-checked and throw
 * `ScribeTruncatedInputError` when the input ends early.
 */
export class WireReader {
  private readonly view: DataView;
  private pos = 0;

  constructor(
    private readonly bytes: Uint8Array,
    private readonly maxArrayLength: number = DEFAULT_MAX_ARRAY_LENGTH,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  /** Total bytes in the underlying buffer. */
  get length(): number {
    return this.bytes.length;
  }

  /** Current read cursor position. */
  get position(): number {
    return this.pos;
  }

  /** Moves the read cursor (same as {@link moveTo}). */
  set position(value: number) {
    this.moveTo(value);
  }

  /** Bytes remaining from the cursor to the end. */
  get remaining(): number {
    return this.bytes.length - this.pos;
  }

  /** Whether the read cursor has reached the end. */
  get atEnd(): boolean {
    return this.pos >= this.bytes.length;
  }

  /** Bytes consumed so far (a copy). Used by checksumming converters. */
  bytesSoFar(): Uint8Array {
    return this.bytes.slice(0, this.pos);
  }

  private need(count: number): void {
    if (count < 0 || this.pos + count > this.bytes.length) {
      throw new ScribeTruncatedInputError(
        `Truncated input: wanted ${count} byte(s) at offset ${this.pos} (length ${this.bytes.length}).`,
      );
    }
  }

  /** Skips `count` bytes, throwing `ScribeTruncatedInputError` past the end. */
  skip(count: number): void {
    this.need(count);
    this.pos += count;
  }

  /** Moves the cursor to an absolute position (0..length). Throws PointerOverflowError outside. */
  moveTo(position: number): void {
    if (!Number.isInteger(position) || position < 0 || position > this.bytes.length) {
      throw new PointerOverflowError(
        `Value of ${this.pos} has to be contained within the range of 0..${this.bytes.length}.`,
      );
    }
    this.pos = position;
  }

  /** Moves the cursor by a signed offset. Throws PointerOverflowError if the target leaves 0..length. */
  moveBy(offset: number): void {
    if (!Number.isInteger(offset)) {
      throw new PointerOverflowError(
        `Value of ${this.pos} has to be contained within the range of 0..${this.bytes.length}.`,
      );
    }
    this.moveTo(this.pos + offset);
  }

  /** Skips `count` bytes ahead (fluent name for forward {@link skip}/{@link moveBy}). */
  skipBytes(count: number): void {
    if (!Number.isInteger(count) || count < 0) {
      throw new ScribeFormatError(`Cannot skip a negative number of bytes (${count}).`);
    }
    this.skip(count);
  }

  /** Advances to the next `alignment` boundary; returns the number of bytes skipped. */
  alignRead(alignment: number): number {
    if (!Number.isInteger(alignment) || alignment <= 0) {
      throw new ScribeFormatError(`Alignment must be > 0, got ${alignment}.`);
    }
    const skipped = (alignment - (this.pos % alignment)) % alignment;
    if (skipped > 0) this.skip(skipped);
    return skipped;
  }

  /** Reads exactly `count` bytes (a copy). */
  readBytesExact(count: number): Uint8Array {
    this.need(count);
    const out = this.bytes.slice(this.pos, this.pos + count);
    this.pos += count;
    return out;
  }

  /**
   * Reads exactly `count` bytes (a copy) — the `ReadBytes` name from .NET.
   * Throws ScribeTruncatedInputError when fewer than `count` bytes remain, without
   * advancing the cursor.
   */
  readBytes(count: number): Uint8Array {
    if (!Number.isInteger(count) || count < 0) {
      throw new ScribeFormatError(`Amount must be >= 0, got ${count}.`);
    }
    return this.readBytesExact(count);
  }

  /**
   * Reads exactly `count` bytes as a view sharing the underlying buffer (no
   * copy); the cursor advances. Later mutation of the source array is visible
   * through the returned view.
   */
  readBytesMemory(count: number): Uint8Array {
    if (!Number.isInteger(count) || count < 0) {
      throw new ScribeFormatError(`Amount must be >= 0, got ${count}.`);
    }
    this.need(count);
    const out = this.bytes.subarray(this.pos, this.pos + count);
    this.pos += count;
    return out;
  }

  /** Reads one byte, or returns null at end of input (never throws for short input). */
  tryReadUInt8(): number | null {
    if (this.remaining < 1) return null;
    return this.readUInt8();
  }

  /**
   * Reads exactly `count` bytes, or returns null when fewer remain. Unlike
   * the .NET version the cursor does not move on failure (atomic).
   */
  tryReadBytes(count: number): Uint8Array | null {
    if (!Number.isInteger(count) || count < 0) {
      throw new ScribeFormatError(`Amount must be >= 0, got ${count}.`);
    }
    if (count > this.remaining) return null;
    return this.readBytesExact(count);
  }

  /**
   * Copies up to `destination.length` bytes into `destination` and returns the
   * count copied (0 at end of input). Unlike {@link readBytes} a short stream
   * ends the copy instead of throwing (the `ReadInto` extension in .NET).
   */
  readInto(destination: Uint8Array): number {
    const count = Math.min(destination.length, this.remaining);
    if (count > 0) {
      destination.set(this.bytes.subarray(this.pos, this.pos + count));
      this.pos += count;
    }
    return count;
  }

  /** Fills `destination` completely or throws ScribeTruncatedInputError (the `ReadExactly` extension). */
  readExactly(destination: Uint8Array): void {
    const read = this.readInto(destination);
    if (read < destination.length) {
      throw new ScribeTruncatedInputError(
        `Cannot read ${destination.length} bytes at position ${this.pos} (got ${read}).`,
      );
    }
  }

  /** Byte at an absolute index (the stream indexer in .NET). */
  byteAt(index: number): number {
    if (!Number.isInteger(index) || index < 0 || index >= this.bytes.length) {
      throw new ScribeTruncatedInputError(`Index ${index} is outside the stream (length ${this.bytes.length}).`);
    }
    return this.bytes[index];
  }

  /** A copy of all bytes in the stream, regardless of cursor position (the `ToArraySafe` extension). */
  toBytes(): Uint8Array {
    return this.bytes.slice();
  }

  /** IEEE CRC-32 over all bytes in the stream (the .NET `Crc32()` extension). */
  crc32(): number {
    return crc32(this.bytes);
  }

  /** CRC-32C (Castagnoli) over all bytes in the stream (the .NET `Crc32C()` extension). */
  crc32C(): number {
    return crc32c(this.bytes);
  }

  /** Iterates over all bytes in the stream, from index 0. */
  *[Symbol.iterator](): IterableIterator<number> {
    yield* this.bytes;
  }

  /** Reads exactly `count` bytes. */
  readFixedBytes(count: number): Uint8Array {
    return this.readBytesExact(count);
  }

  /** Reads an unsigned 8-bit integer (byte). */
  readUInt8(): number {
    this.need(1);
    return this.view.getUint8(this.pos++);
  }

  /** Signed byte (sbyte). */
  readInt8(): number {
    const b = this.readUInt8();
    return b < 0x80 ? b : b - 0x100;
  }

  /** Reads a boolean. */
  readBoolean(): boolean {
    return this.readUInt8() !== 0;
  }

  /** Reads a signed 16-bit integer. */
  readInt16(endian: Endian = 'little'): number {
    this.need(2);
    const v = this.view.getInt16(this.pos, isLittleEndian(endian));
    this.pos += 2;
    return v;
  }

  /** Reads an unsigned 16-bit integer. */
  readUInt16(endian: Endian = 'little'): number {
    this.need(2);
    const v = this.view.getUint16(this.pos, isLittleEndian(endian));
    this.pos += 2;
    return v;
  }

  /** Reads a UTF-16 code unit (char). */
  readCharCodeUnit(endian: Endian = 'little'): number {
    return this.readUInt16(endian);
  }

  /** Reads a signed 32-bit integer. */
  readInt32(endian: Endian = 'little'): number {
    this.need(4);
    const v = this.view.getInt32(this.pos, isLittleEndian(endian));
    this.pos += 4;
    return v;
  }

  /** Reads an unsigned 32-bit integer. */
  readUInt32(endian: Endian = 'little'): number {
    this.need(4);
    const v = this.view.getUint32(this.pos, isLittleEndian(endian));
    this.pos += 4;
    return v;
  }

  /** Reads a signed 64-bit integer. */
  readInt64(endian: Endian = 'little'): bigint {
    this.need(8);
    const v = this.view.getBigInt64(this.pos, isLittleEndian(endian));
    this.pos += 8;
    return v;
  }

  /** Reads an unsigned 64-bit integer. */
  readUInt64(endian: Endian = 'little'): bigint {
    this.need(8);
    const v = this.view.getBigUint64(this.pos, isLittleEndian(endian));
    this.pos += 8;
    return v;
  }

  /** Reads a 32-bit float. */
  readSingle(endian: Endian = 'little'): number {
    this.need(4);
    const v = this.view.getFloat32(this.pos, isLittleEndian(endian));
    this.pos += 4;
    return v;
  }

  /** Reads a 64-bit float. */
  readDouble(endian: Endian = 'little'): number {
    this.need(8);
    const v = this.view.getFloat64(this.pos, isLittleEndian(endian));
    this.pos += 8;
    return v;
  }

  /** Reads a half-precision float. */
  readFloat16(endian: Endian = 'little'): number {
    return float16FromBits(this.readUInt16(endian));
  }

  /** Reads an unsigned 24-bit integer. */
  readUInt24(endian: Endian = 'little'): number {
    this.need(3);
    const p = this.pos;
    this.pos += 3;
    if (isLittleEndian(endian)) {
      return this.view.getUint8(p) | (this.view.getUint8(p + 1) << 8) | (this.view.getUint8(p + 2) << 16);
    }
    return this.view.getUint8(p + 2) | (this.view.getUint8(p + 1) << 8) | (this.view.getUint8(p) << 16);
  }

  /** Reads a signed 24-bit integer. */
  readInt24(endian: Endian = 'little'): number {
    const v = this.readUInt24(endian);
    return v & 0x800000 ? v - 0x1000000 : v;
  }

  /** Reads an unsigned 48-bit integer. */
  readUInt48(endian: Endian = 'little'): number {
    this.need(6);
    let v = 0n;
    for (let i = 0; i < 6; i++) {
      const index = isLittleEndian(endian) ? this.pos + i : this.pos + (5 - i);
      v |= BigInt(this.view.getUint8(index)) << BigInt(i * 8);
    }
    this.pos += 6;
    return Number(v);
  }

  /** Reads a signed 48-bit integer. */
  readInt48(endian: Endian = 'little'): number {
    const v = this.readUInt48(endian);
    return v >= 2 ** 47 ? v - 2 ** 48 : v;
  }

  /** Unsigned LEB128, at most 5 bytes (ScribeFormat.VarUInt32). */
  readVarUInt32(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      const byte = this.readUInt8();
      result = (result | ((byte & 0x7f) << shift)) >>> 0;
      if ((byte & 0x80) === 0) return result;
      shift += 7;
      if (shift > 28) throw new ScribeFormatError('Malformed VarUInt32: more than 5 bytes.');
    }
  }

  /** ZigZag + unsigned LEB128 (ScribeFormat.VarInt32). */
  readVarInt32(): number {
    const v = this.readVarUInt32();
    return ((v >>> 1) ^ -(v & 1)) | 0;
  }

  /** 7-bit encoded int, BinaryReader-compatible (ScribeFormat.SevenBit). */
  readSevenBitEncodedInt(): number {
    let result = 0;
    let shift = 0;
    for (let i = 0; i < 5; i++) {
      const byte = this.readUInt8();
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result | 0;
      shift += 7;
    }
    throw new ScribeFormatError('Malformed 7-bit encoded int: more than 5 bytes.');
  }

  /** Reads a length/count prefix and enforces the MaxArrayLength cap. */
  readLengthPrefix(prefix: ScribeLengthPrefix, endian: Endian = 'little'): number {
    let count: number;
    switch (prefix) {
      case 'varUInt32':
        count = this.readVarUInt32();
        break;
      case 'u8':
        count = this.readUInt8();
        break;
      case 'u16':
        count = this.readUInt16(endian);
        break;
      case 'u32':
        count = this.readUInt32(endian);
        break;
      case 'none':
        throw new ScribeFormatError('ScribeLengthPrefix.None carries no length on the wire.');
    }
    if (count > this.maxArrayLength) {
      throw new ScribeFormatError(
        `Length ${count} exceeds the maximum of ${this.maxArrayLength} (MaxArrayLength).`,
      );
    }
    return count;
  }

  /** Enforces the MaxArrayLength cap on a count that came from elsewhere (CountFrom / fixed). */
  checkLength(count: number): number {
    if (count < 0 || count > this.maxArrayLength) {
      throw new ScribeFormatError(
        `Length ${count} exceeds the maximum of ${this.maxArrayLength} (MaxArrayLength).`,
      );
    }
    return count;
  }

  /** Reads a GUID. */
  readGuid(): string {
    return guidFromBytes(this.readBytesExact(16));
  }

  /** Reads a decimal value. */
  readDecimal(endian: Endian = 'little'): string {
    const words = [this.readInt32(endian), this.readInt32(endian), this.readInt32(endian), this.readInt32(endian)];
    return decimalFromBits(words);
  }

  /** Unix milliseconds as a Date (WIRE-SPEC section 2, DateTime).
   * Milliseconds outside the representable DateTime range
   * (0001-01-01T00:00:00Z .. 9999-12-31T23:59:59.999Z, the range every
   * port can represent) throw instead of silently returning an
   * Invalid Date or a Date other ports cannot represent. */
  readDateTime(endian: Endian = 'little'): Date {
    const ms = Number(this.readInt64(endian));
    if (ms < -62135596800000 || ms > 253402300799999) {
      throw new ScribeFormatError(
        `datetime milliseconds ${ms} are out of the supported range (0001-01-01 to 9999-12-31 UTC).`,
      );
    }
    return new Date(ms);
  }

  /** TimeSpan ticks. */
  readTimeSpan(endian: Endian = 'little'): bigint {
    return this.readInt64(endian);
  }

  /** Reads a datetime-offset value. */
  readDateTimeOffset(endian: Endian = 'little'): { ticks: bigint; offsetMinutes: number } {
    const ticks = this.readInt64(endian);
    const offsetMinutes = this.readInt16(endian);
    return { ticks, offsetMinutes };
  }

  // -------------------------------------------------------------------------
  // Direct-operation helpers (mirrors of the .NET ScribeExtensions surface).
  // -------------------------------------------------------------------------

  /** Alias for {@link readFloat16} (the .NET `ReadHalf` extension). */
  readHalf(endian: Endian = 'little'): number {
    return this.readFloat16(endian);
  }

  /** Alias for {@link readDateTime} (the .NET `ReadDateTimeUtc` extension). */
  readDateTimeUtc(endian: Endian = 'little'): Date {
    return this.readDateTime(endian);
  }

  /** Reads a UTF-8 string with a 1-byte length prefix (pair of writeStringU8). */
  readStringU8(): string {
    const len = this.readUInt8();
    return len === 0 ? '' : decodeText(this.readBytesExact(len), 'utf8', 'little');
  }

  /** Reads a UTF-8 string with a 2-byte length prefix in `endian`. */
  readStringU16(endian: Endian = 'little'): string {
    const len = this.readUInt16(endian);
    return len === 0 ? '' : decodeText(this.readBytesExact(len), 'utf8', endian);
  }

  /** Reads a UTF-8 string with a 4-byte length prefix in `endian`. */
  readStringU32(endian: Endian = 'little'): string {
    const len = this.readUInt32(endian);
    if (len > 0x7fffffff) {
      throw new ScribeFormatError(`String payload ${len} exceeds max.`);
    }
    return len === 0 ? '' : decodeText(this.readBytesExact(len), 'utf8', endian);
  }

  /** Reads a signed 16-bit integer in big-endian byte order. */
  readInt16BigEndian(): number { return this.readInt16('big'); }
  /** Reads a signed 16-bit integer in little-endian byte order. */
  readInt16LittleEndian(): number { return this.readInt16('little'); }
  /** Reads an unsigned 16-bit integer in big-endian byte order. */
  readUInt16BigEndian(): number { return this.readUInt16('big'); }
  /** Reads an unsigned 16-bit integer in little-endian byte order. */
  readUInt16LittleEndian(): number { return this.readUInt16('little'); }
  /** Reads a signed 32-bit integer in big-endian byte order. */
  readInt32BigEndian(): number { return this.readInt32('big'); }
  /** Reads a signed 32-bit integer in little-endian byte order. */
  readInt32LittleEndian(): number { return this.readInt32('little'); }
  /** Reads an unsigned 32-bit integer in big-endian byte order. */
  readUInt32BigEndian(): number { return this.readUInt32('big'); }
  /** Reads an unsigned 32-bit integer in little-endian byte order. */
  readUInt32LittleEndian(): number { return this.readUInt32('little'); }
  /** Reads a signed 64-bit integer in big-endian byte order. */
  readInt64BigEndian(): bigint { return this.readInt64('big'); }
  /** Reads a signed 64-bit integer in little-endian byte order. */
  readInt64LittleEndian(): bigint { return this.readInt64('little'); }
  /** Reads an unsigned 64-bit integer in big-endian byte order. */
  readUInt64BigEndian(): bigint { return this.readUInt64('big'); }
  /** Reads an unsigned 64-bit integer in little-endian byte order. */
  readUInt64LittleEndian(): bigint { return this.readUInt64('little'); }
  /** Reads a 32-bit float in big-endian byte order. */
  readSingleBigEndian(): number { return this.readSingle('big'); }
  /** Reads a 32-bit float in little-endian byte order. */
  readSingleLittleEndian(): number { return this.readSingle('little'); }
  /** Reads a 64-bit float in big-endian byte order. */
  readDoubleBigEndian(): number { return this.readDouble('big'); }
  /** Reads a 64-bit float in little-endian byte order. */
  readDoubleLittleEndian(): number { return this.readDouble('little'); }

  /** Reads a signed 16-bit integer in host byte order. */
  readInt16Native(): number { return this.readInt16(HOST_ENDIAN); }
  /** Reads an unsigned 16-bit integer in host byte order. */
  readUInt16Native(): number { return this.readUInt16(HOST_ENDIAN); }
  /** Reads a signed 32-bit integer in host byte order. */
  readInt32Native(): number { return this.readInt32(HOST_ENDIAN); }
  /** Reads an unsigned 32-bit integer in host byte order. */
  readUInt32Native(): number { return this.readUInt32(HOST_ENDIAN); }
  /** Reads a signed 64-bit integer in host byte order. */
  readInt64Native(): bigint { return this.readInt64(HOST_ENDIAN); }
  /** Reads an unsigned 64-bit integer in host byte order. */
  readUInt64Native(): bigint { return this.readUInt64(HOST_ENDIAN); }
  /** Reads a 32-bit float in host byte order. */
  readSingleNative(): number { return this.readSingle(HOST_ENDIAN); }
  /** Reads a 64-bit float in host byte order. */
  readDoubleNative(): number { return this.readDouble(HOST_ENDIAN); }
}

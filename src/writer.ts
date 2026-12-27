// Accumulates wire bytes (WIRE-SPEC sections 2-5). All multi-byte writes
// take an explicit endianness; lengths are byte counts for strings/blobs
// and element counts for collections.

import { crc32, crc32c } from './crc32.js';
import { decimalToBits } from './decimal.js';
import { ScribeFormatError } from './errors.js';
import { float16ToBits } from './float16.js';
import { guidToBytes } from './guid.js';
import { HOST_ENDIAN, type Endian, type ScribeLengthPrefix } from './types.js';

const utf8Encoder = new TextEncoder();

function checkInt(value: number, min: number, max: number, label: string): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ScribeFormatError(`${label} value ${value} is out of range (${min}..${max}).`);
  }
}

function toBigInt(value: bigint | number, label: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
  throw new ScribeFormatError(`${label} value ${String(value)} is not an integer.`);
}

function isLittle(endian: Endian): boolean {
  return endian === 'little';
}

/**
 * Low-level accumulating byte writer (the two-object style counterpart of
 * `MutableStream`). Append primitive encodings, then take the bytes with
 * `toBytes()`. Not cursor-based: use `MutableStream` when random-access
 * writes to an existing buffer are needed.
 */
export class WireWriter {
  private readonly chunks: Uint8Array[] = [];
  private totalLength = 0;
  private readonly scratch = new ArrayBuffer(8);
  private readonly view = new DataView(this.scratch);

  /** Total bytes written so far. */
  get length(): number {
    return this.totalLength;
  }

  /** All bytes written so far (a copy). Used by checksumming converters. */
  bytesSoFar(): Uint8Array {
    return this.toBytes();
  }

  /** The accumulated bytes (a fresh copy). */
  toBytes(): Uint8Array {
    const out = new Uint8Array(this.totalLength);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  private push(bytes: Uint8Array): void {
    this.chunks.push(bytes);
    this.totalLength += bytes.length;
  }

  private pushScratch(count: number): void {
    this.push(new Uint8Array(this.scratch, 0, count).slice());
  }

  /** Writes raw bytes. */
  writeBytes(bytes: ArrayLike<number>): void {
    this.push(bytes instanceof Uint8Array ? bytes.slice() : Uint8Array.from(bytes));
  }

  /** Alias for {@link writeBytes} (the `WriteSpan` extension in .NET). */
  writeSpan(bytes: ArrayLike<number>): void {
    this.writeBytes(bytes);
  }

  /**
   * Replaces every byte written so far with `value` (length unchanged).
   * The append-only analogue of .NET's `FillWith`: on a `MutableStream` the
   * same call overwrites the existing content in place.
   */
  fillWith(value: number): void {
    checkInt(value, 0, 0xff, 'byte');
    if (this.totalLength === 0) return;
    this.chunks.length = 0;
    this.chunks.push(new Uint8Array(this.totalLength).fill(value));
  }

  /** Writes raw bytes zero-padded (or truncated) to exactly `fixedLength`. */
  writeFixedBytes(bytes: ArrayLike<number>, fixedLength: number): void {
    const src = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
    const count = Math.min(src.length, fixedLength);
    if (count > 0) this.push(src.subarray(0, count).slice());
    for (let i = count; i < fixedLength; i++) this.writeUInt8(0);
  }

  /** Writes `count` copies of `fill` (0 by default): reserved/padding fields. */
  writePadding(count: number, fill = 0): void {
    if (!Number.isInteger(count) || count < 0) {
      throw new ScribeFormatError(`Padding count must be >= 0, got ${count}.`);
    }
    checkInt(fill, 0, 0xff, 'byte');
    for (let i = 0; i < count; i++) this.writeUInt8(fill);
  }

  /** Writes an unsigned 8-bit integer (byte). */
  writeUInt8(value: number): void {
    checkInt(value, 0, 0xff, 'byte');
    this.push(Uint8Array.of(value));
  }

  /** Signed byte (sbyte), stored as its two's-complement byte. */
  writeInt8(value: number): void {
    checkInt(value, -0x80, 0x7f, 'sbyte');
    this.push(Uint8Array.of(value & 0xff));
  }

  /** Writes a boolean. */
  writeBoolean(value: boolean): void {
    this.writeUInt8(value ? 1 : 0);
  }

  /** Writes a signed 16-bit integer. */
  writeInt16(value: number, endian: Endian = 'little'): void {
    checkInt(value, -0x8000, 0x7fff, 'int16');
    this.view.setInt16(0, value, isLittle(endian));
    this.pushScratch(2);
  }

  /** Writes an unsigned 16-bit integer. */
  writeUInt16(value: number, endian: Endian = 'little'): void {
    checkInt(value, 0, 0xffff, 'uint16');
    this.view.setUint16(0, value, isLittle(endian));
    this.pushScratch(2);
  }

  /** Writes a UTF-16 code unit (char). */
  writeCharCodeUnit(value: number, endian: Endian = 'little'): void {
    this.writeUInt16(value & 0xffff, endian);
  }

  /** Writes a signed 32-bit integer. */
  writeInt32(value: number, endian: Endian = 'little'): void {
    checkInt(value, -0x80000000, 0x7fffffff, 'int32');
    this.view.setInt32(0, value, isLittle(endian));
    this.pushScratch(4);
  }

  /** Writes an unsigned 32-bit integer. */
  writeUInt32(value: number, endian: Endian = 'little'): void {
    checkInt(value, 0, 0xffffffff, 'uint32');
    this.view.setUint32(0, value >>> 0, isLittle(endian));
    this.pushScratch(4);
  }

  /** Writes a signed 64-bit integer. */
  writeInt64(value: bigint | number, endian: Endian = 'little'): void {
    const v = toBigInt(value, 'int64');
    if (v < -(1n << 63n) || v > (1n << 63n) - 1n) {
      throw new ScribeFormatError(`int64 value ${v} is out of range.`);
    }
    this.view.setBigInt64(0, v, isLittle(endian));
    this.pushScratch(8);
  }

  /** Writes an unsigned 64-bit integer. */
  writeUInt64(value: bigint | number, endian: Endian = 'little'): void {
    const v = toBigInt(value, 'uint64');
    if (v < 0n || v > (1n << 64n) - 1n) {
      throw new ScribeFormatError(`uint64 value ${v} is out of range.`);
    }
    this.view.setBigUint64(0, v, isLittle(endian));
    this.pushScratch(8);
  }

  /** Writes a 32-bit float. */
  writeSingle(value: number, endian: Endian = 'little'): void {
    this.view.setFloat32(0, value, isLittle(endian));
    this.pushScratch(4);
  }

  /** Writes a 64-bit float. */
  writeDouble(value: number, endian: Endian = 'little'): void {
    this.view.setFloat64(0, value, isLittle(endian));
    this.pushScratch(8);
  }

  /** Writes a half-precision float. */
  writeFloat16(value: number, endian: Endian = 'little'): void {
    this.writeUInt16(float16ToBits(value), endian);
  }

  /** Writes an unsigned 24-bit integer. */
  writeUInt24(value: number, endian: Endian = 'little'): void {
    checkInt(value, 0, 0xffffff, 'uint24');
    if (isLittle(endian)) {
      this.writeUInt8(value & 0xff);
      this.writeUInt8((value >> 8) & 0xff);
      this.writeUInt8((value >> 16) & 0xff);
    } else {
      this.writeUInt8((value >> 16) & 0xff);
      this.writeUInt8((value >> 8) & 0xff);
      this.writeUInt8(value & 0xff);
    }
  }

  /** Writes a signed 24-bit integer. */
  writeInt24(value: number, endian: Endian = 'little'): void {
    checkInt(value, -0x800000, 0x7fffff, 'int24');
    this.writeUInt24(value & 0xffffff, endian);
  }

  /** Writes an unsigned 48-bit integer. */
  writeUInt48(value: bigint | number, endian: Endian = 'little'): void {
    let v = toBigInt(value, 'uint48');
    if (v < 0n || v > (1n << 48n) - 1n) {
      throw new ScribeFormatError(`uint48 value ${v} is out of range.`);
    }
    const bytes = new Uint8Array(6);
    for (let i = 0; i < 6; i++) {
      bytes[i] = Number(v & 0xffn);
      v >>= 8n;
    }
    if (!isLittle(endian)) bytes.reverse();
    this.push(bytes);
  }

  /** Writes a signed 48-bit integer. */
  writeInt48(value: bigint | number, endian: Endian = 'little'): void {
    const v = toBigInt(value, 'int48');
    if (v < -(1n << 47n) || v > (1n << 47n) - 1n) {
      throw new ScribeFormatError(`int48 value ${v} is out of range.`);
    }
    this.writeUInt48(v & ((1n << 48n) - 1n), endian);
  }

  /** Unsigned LEB128 (ScribeFormat.VarUInt32 and VarUInt32 length prefixes). */
  writeVarUInt32(value: number): void {
    let v = value >>> 0;
    while (v >= 0x80) {
      this.writeUInt8((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    this.writeUInt8(v);
  }

  /** ZigZag + unsigned LEB128 (ScribeFormat.VarInt32). */
  writeVarInt32(value: number): void {
    checkInt(value, -0x80000000, 0x7fffffff, 'varint32');
    this.writeVarUInt32(((value << 1) ^ (value >> 31)) >>> 0);
  }

  /** 7-bit encoded int, BinaryWriter-compatible (ScribeFormat.SevenBit). */
  writeSevenBitEncodedInt(value: number): void {
    this.writeVarUInt32(value >>> 0);
  }

  /** Writes a length prefix. */
  writeLengthPrefix(count: number, prefix: ScribeLengthPrefix, endian: Endian = 'little'): void {
    switch (prefix) {
      case 'none':
        return;
      case 'varUInt32':
        this.writeVarUInt32(count);
        return;
      case 'u8':
        checkInt(count, 0, 0xff, 'length (u8 prefix)');
        this.writeUInt8(count);
        return;
      case 'u16':
        checkInt(count, 0, 0xffff, 'length (u16 prefix)');
        this.writeUInt16(count, endian);
        return;
      case 'u32':
        this.writeUInt32(count, endian);
        return;
    }
  }

  /** Writes a GUID. */
  writeGuid(guid: string): void {
    this.push(guidToBytes(guid));
  }

  /** Writes a decimal value. */
  writeDecimal(value: string | number, endian: Endian = 'little'): void {
    for (const word of decimalToBits(String(value))) this.writeInt32(word, endian);
  }

  /** Unix milliseconds as int64 (WIRE-SPEC section 2, DateTime). */
  writeDateTime(value: Date, endian: Endian = 'little'): void {
    this.writeInt64(BigInt(value.getTime()), endian);
  }

  /** TimeSpan ticks as int64. */
  writeTimeSpan(ticks: bigint | number, endian: Endian = 'little'): void {
    this.writeInt64(ticks, endian);
  }

  /** UTC ticks (int64) + offset minutes (int16), WIRE-SPEC section 2. */
  writeDateTimeOffset(value: { ticks: bigint | number; offsetMinutes: number }, endian: Endian = 'little'): void {
    this.writeInt64(value.ticks, endian);
    this.writeInt16(value.offsetMinutes, endian);
  }

  // -------------------------------------------------------------------------
  // Direct-operation helpers (mirrors of the .NET ScribeExtensions surface).
  // The endian-parameter methods above are the primary API; the suffixed
  // pairs and *Native methods below exist for parity/discoverability.
  // -------------------------------------------------------------------------

  /** Alias for {@link writeFloat16} (the .NET `WriteHalf` extension). */
  writeHalf(value: number, endian: Endian = 'little'): void {
    this.writeFloat16(value, endian);
  }

  /** Alias for {@link writeDateTime} (the .NET `WriteDateTimeUtc` extension). */
  writeDateTimeUtc(value: Date, endian: Endian = 'little'): void {
    this.writeDateTime(value, endian);
  }

  /** Writes a UTF-8 string with a 1-byte length prefix (payload must fit in 255 bytes). */
  writeStringU8(value: string): void {
    const payload = utf8Encoder.encode(value);
    if (payload.length > 0xff) {
      throw new ScribeFormatError(`UTF-8 payload is ${payload.length} bytes, exceeds U8 max 255.`);
    }
    this.writeUInt8(payload.length);
    this.push(payload);
  }

  /** Writes a UTF-8 string with a 2-byte length prefix in `endian`. */
  writeStringU16(value: string, endian: Endian = 'little'): void {
    const payload = utf8Encoder.encode(value);
    if (payload.length > 0xffff) {
      throw new ScribeFormatError(`UTF-8 payload is ${payload.length} bytes, exceeds U16 max.`);
    }
    this.writeUInt16(payload.length, endian);
    this.push(payload);
  }

  /** Writes a UTF-8 string with a 4-byte length prefix in `endian`. */
  writeStringU32(value: string, endian: Endian = 'little'): void {
    const payload = utf8Encoder.encode(value);
    this.writeUInt32(payload.length, endian);
    this.push(payload);
  }

  /** Writes a signed 16-bit integer in big-endian byte order. */
  writeInt16BigEndian(value: number): void { this.writeInt16(value, 'big'); }
  /** Writes a signed 16-bit integer in little-endian byte order. */
  writeInt16LittleEndian(value: number): void { this.writeInt16(value, 'little'); }
  /** Writes an unsigned 16-bit integer in big-endian byte order. */
  writeUInt16BigEndian(value: number): void { this.writeUInt16(value, 'big'); }
  /** Writes an unsigned 16-bit integer in little-endian byte order. */
  writeUInt16LittleEndian(value: number): void { this.writeUInt16(value, 'little'); }
  /** Writes a signed 32-bit integer in big-endian byte order. */
  writeInt32BigEndian(value: number): void { this.writeInt32(value, 'big'); }
  /** Writes a signed 32-bit integer in little-endian byte order. */
  writeInt32LittleEndian(value: number): void { this.writeInt32(value, 'little'); }
  /** Writes an unsigned 32-bit integer in big-endian byte order. */
  writeUInt32BigEndian(value: number): void { this.writeUInt32(value, 'big'); }
  /** Writes an unsigned 32-bit integer in little-endian byte order. */
  writeUInt32LittleEndian(value: number): void { this.writeUInt32(value, 'little'); }
  /** Writes a signed 64-bit integer in big-endian byte order. */
  writeInt64BigEndian(value: bigint | number): void { this.writeInt64(value, 'big'); }
  /** Writes a signed 64-bit integer in little-endian byte order. */
  writeInt64LittleEndian(value: number | bigint): void { this.writeInt64(value, 'little'); }
  /** Writes an unsigned 64-bit integer in big-endian byte order. */
  writeUInt64BigEndian(value: bigint | number): void { this.writeUInt64(value, 'big'); }
  /** Writes an unsigned 64-bit integer in little-endian byte order. */
  writeUInt64LittleEndian(value: bigint | number): void { this.writeUInt64(value, 'little'); }
  /** Writes a 32-bit float in big-endian byte order. */
  writeSingleBigEndian(value: number): void { this.writeSingle(value, 'big'); }
  /** Writes a 32-bit float in little-endian byte order. */
  writeSingleLittleEndian(value: number): void { this.writeSingle(value, 'little'); }
  /** Writes a 64-bit float in big-endian byte order. */
  writeDoubleBigEndian(value: number): void { this.writeDouble(value, 'big'); }
  /** Writes a 64-bit float in little-endian byte order. */
  writeDoubleLittleEndian(value: number): void { this.writeDouble(value, 'little'); }

  /** Writes a signed 16-bit integer in host byte order. */
  writeInt16Native(value: number): void { this.writeInt16(value, HOST_ENDIAN); }
  /** Writes an unsigned 16-bit integer in host byte order. */
  writeUInt16Native(value: number): void { this.writeUInt16(value, HOST_ENDIAN); }
  /** Writes a signed 32-bit integer in host byte order. */
  writeInt32Native(value: number): void { this.writeInt32(value, HOST_ENDIAN); }
  /** Writes an unsigned 32-bit integer in host byte order. */
  writeUInt32Native(value: number): void { this.writeUInt32(value, HOST_ENDIAN); }
  /** Writes a signed 64-bit integer in host byte order. */
  writeInt64Native(value: bigint | number): void { this.writeInt64(value, HOST_ENDIAN); }
  /** Writes an unsigned 64-bit integer in host byte order. */
  writeUInt64Native(value: bigint | number): void { this.writeUInt64(value, HOST_ENDIAN); }
  /** Writes a 32-bit float in host byte order. */
  writeSingleNative(value: number): void { this.writeSingle(value, HOST_ENDIAN); }
  /** Writes a 64-bit float in host byte order. */
  writeDoubleNative(value: number): void { this.writeDouble(value, HOST_ENDIAN); }

  /** IEEE CRC-32 of everything written so far (the .NET `Crc32()` stream extension). */
  crc32(): number {
    return crc32(this.toBytes());
  }

  /** CRC-32C (Castagnoli) of everything written so far (the .NET `Crc32C()` extension). */
  crc32C(): number {
    return crc32c(this.toBytes());
  }

  /** Iterates over a snapshot of the bytes written so far. */
  *[Symbol.iterator](): IterableIterator<number> {
    yield* this.toBytes();
  }
}
// BitPack: carve small flag/value fields out of packed integers and pack them
// back — the TypeScript analogue of .NET's static `BitPack` class. Bit 0 is
// the least significant bit of the unit; fields pack least-significant-first.
// Number helpers operate on a 32-bit unit (JavaScript bitwise semantics);
// the `64` helpers take and return bigint. Every method validates arguments
// in all builds and throws ScribeFormatError on misuse, like its .NET twin.

import { ScribeFormatError } from './errors.js';

/** Mask (32-bit) with the lowest `count` bits set. Count must be 0..32. */
export function maskUInt32(count: number): number {
  if (!Number.isInteger(count) || count < 0 || count > 32) {
    throw new ScribeFormatError(`Count must be in 0..32, got ${count}.`);
  }
  return count >= 32 ? 0xffffffff : ((1 << count) - 1) >>> 0;
}

/** Mask (64-bit) with the lowest `count` bits set. Count must be 0..64. */
export function maskUInt64(count: number): bigint {
  if (!Number.isInteger(count) || count < 0 || count > 64) {
    throw new ScribeFormatError(`Count must be in 0..64, got ${count}.`);
  }
  return count >= 64 ? (1n << 64n) - 1n : (1n << BigInt(count)) - 1n;
}

function checkRange(unitBits: number, offset: number, count: number): void {
  if (!Number.isInteger(offset) || offset < 0 || offset > unitBits - 1) {
    throw new ScribeFormatError(`Offset must be in 0..${unitBits - 1}, got ${offset}.`);
  }
  if (!Number.isInteger(count) || count < 1 || offset + count > unitBits) {
    throw new ScribeFormatError(`Count must be >= 1 with offset + count <= ${unitBits}, got ${count}.`);
  }
}

function checkFits32(field: number, count: number): void {
  if ((field >>> 0 & ~maskUInt32(count)) !== 0) {
    throw new ScribeFormatError(`Value does not fit in ${count} bits.`);
  }
}

function checkFits64(field: bigint, count: number): void {
  if ((field & ~maskUInt64(count)) !== 0n) {
    throw new ScribeFormatError(`Value does not fit in ${count} bits.`);
  }
}

function checkSignedFits(field: number | bigint, count: number): void {
  if (count >= 64) return;
  const width = BigInt(count);
  const min = -(1n << (width - 1n));
  const max = (1n << (width - 1n)) - 1n;
  const value = BigInt(field);
  if (value < min || value > max) {
    throw new ScribeFormatError(`Value does not fit in the signed ${count}-bit range [${min}, ${max}].`);
  }
}

/** Extracts `count` bits at `offset` from a 32-bit value, right-aligned. */
export function getBits(raw: number, offset: number, count: number): number {
  checkRange(32, offset, count);
  return ((raw >>> offset) & maskUInt32(count)) >>> 0;
}

/** Extracts `count` bits at `offset` from a 64-bit value, right-aligned. */
export function getBits64(raw: bigint, offset: number, count: number): bigint {
  checkRange(64, offset, count);
  return (raw >> BigInt(offset)) & maskUInt64(count);
}

/** Replaces `count` bits at `offset` in a 32-bit value; `field` must fit. */
export function setBits(raw: number, offset: number, count: number, field: number): number {
  checkRange(32, offset, count);
  checkFits32(field, count);
  const mask = maskUInt32(count) << offset;
  return ((raw & ~mask) | ((field << offset) & mask)) >>> 0;
}

/** Replaces `count` bits at `offset` in a 64-bit value; `field` must fit. */
export function setBits64(raw: bigint, offset: number, count: number, field: bigint): bigint {
  checkRange(64, offset, count);
  checkFits64(field, count);
  const shift = BigInt(offset);
  const mask = maskUInt64(count) << shift;
  return (raw & ~mask) | ((field << shift) & mask);
}

/** Extracts a signed (two's complement, sign-extended) field from a 32-bit value. */
export function getSignedBits(raw: number, offset: number, count: number): number {
  checkRange(32, offset, count);
  let field = (raw >>> offset) & maskUInt32(count);
  if (count < 32 && (field & (1 << (count - 1))) !== 0) field |= ~maskUInt32(count);
  return field | 0;
}

/** Extracts a signed (two's complement, sign-extended) field from a 64-bit value. */
export function getSignedBits64(raw: bigint, offset: number, count: number): bigint {
  checkRange(64, offset, count);
  let field = (raw >> BigInt(offset)) & maskUInt64(count);
  if (count < 64 && (field & (1n << BigInt(count - 1))) !== 0n) field |= ~maskUInt64(count);
  return field;
}

/** Replaces a signed field in a 32-bit value; `field` must fit the signed range. */
export function setSignedBits(raw: number, offset: number, count: number, field: number): number {
  checkRange(32, offset, count);
  checkSignedFits(field, count);
  const mask = maskUInt32(count) << offset;
  return ((raw & ~mask) | (((field & maskUInt32(count)) << offset) & mask)) >>> 0;
}

/** Replaces a signed field in a 64-bit value; `field` must fit the signed range. */
export function setSignedBits64(raw: bigint, offset: number, count: number, field: bigint): bigint {
  checkRange(64, offset, count);
  checkSignedFits(field, count);
  const shift = BigInt(offset);
  const mask = maskUInt64(count) << shift;
  return (raw & ~mask) | (((field & maskUInt64(count)) << shift) & mask);
}

/** Packs consecutive unsigned fields into a 32-bit value, first field at bit 0. Each field is [value, width]. */
export function packUInt32(...fields: ReadonlyArray<readonly [number, number]>): number {
  let packed = 0;
  let offset = 0;
  for (const [value, width] of fields) {
    if (!Number.isInteger(width) || offset + width > 32) {
      throw new ScribeFormatError(`Field width ${width} at offset ${offset} exceeds the 32-bit unit.`);
    }
    checkFits32(value, width);
    packed |= (value << offset) >>> 0;
    offset += width;
  }
  return packed >>> 0;
}

/** Packs consecutive unsigned fields into a 64-bit value, first field at bit 0. Each field is [value, width]. */
export function packUInt64(...fields: ReadonlyArray<readonly [bigint, number]>): bigint {
  let packed = 0n;
  let offset = 0;
  for (const [value, width] of fields) {
    if (!Number.isInteger(width) || offset + width > 64) {
      throw new ScribeFormatError(`Field width ${width} at offset ${offset} exceeds the 64-bit unit.`);
    }
    checkFits64(value, width);
    packed |= value << BigInt(offset);
    offset += width;
  }
  return packed;
}

/** Unpacks consecutive unsigned fields from a 32-bit value, first width at bit 0. */
export function unpackUInt32(raw: number, ...widths: number[]): number[] {
  const values: number[] = [];
  let offset = 0;
  for (const width of widths) {
    if (!Number.isInteger(width) || offset + width > 32) {
      throw new ScribeFormatError(`Field width ${width} at offset ${offset} exceeds the 32-bit unit.`);
    }
    values.push(width === 0 ? 0 : getBits(raw, offset, width) & maskUInt32(width));
    offset += width;
  }
  return values;
}

/** Unpacks consecutive unsigned fields from a 64-bit value, first width at bit 0. */
export function unpackUInt64(raw: bigint, ...widths: number[]): bigint[] {
  const values: bigint[] = [];
  let offset = 0;
  for (const width of widths) {
    if (!Number.isInteger(width) || offset + width > 64) {
      throw new ScribeFormatError(`Field width ${width} at offset ${offset} exceeds the 64-bit unit.`);
    }
    values.push(width === 0 ? 0n : getBits64(raw, offset, width));
    offset += width;
  }
  return values;
}

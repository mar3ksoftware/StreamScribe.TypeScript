// Width-specific bitwise helpers — the TypeScript analogue of .NET's
// UInt8/Int8/UInt16/... BitwiseExtensions classes. .NET ships one class per
// integer width because C# has no generics over primitives; JavaScript has
// one number type (32-bit bitwise semantics) plus bigint, so each helper here
// dispatches on the input kind: pass a bigint for 64-bit behaviour, a number
// for 32-bit behaviour. Unlike BitPack these validate only the bit position
// (the .NET classes assert the rest in Debug builds only).
//
// .NET's ClearFlag takes a `ref` parameter and mutates in place; JavaScript
// has no by-reference integers, so clearFlag returns the new value — assign
// the result: `value = clearFlag(value, flag)`.

import { ScribeFormatError } from './errors.js';

function assertPosition(position: number, bits: number): void {
  if (!Number.isInteger(position) || position < 0 || position > bits - 1) {
    throw new ScribeFormatError(`Bit position ${position} is out of range (0..${bits - 1}).`);
  }
}

function mask32(amount: number): number {
  return amount >= 32 ? -1 : (1 << amount) - 1;
}

function mask64(amount: number): bigint {
  return amount >= 64 ? (1n << 64n) - 1n : (1n << BigInt(amount)) - 1n;
}

/** Returns `value` with the bit at `position` cleared. */
export function clearBit<T extends number | bigint>(value: T, position: number): T {
  if (typeof value === 'bigint') {
    assertPosition(position, 64);
    return (value & ~(1n << BigInt(position))) as T;
  }
  assertPosition(position, 32);
  return (value & ~(1 << position)) as T;
}

/** Returns `value` with the bit at `position` set. */
export function setBit<T extends number | bigint>(value: T, position: number): T {
  if (typeof value === 'bigint') {
    assertPosition(position, 64);
    return (value | (1n << BigInt(position))) as T;
  }
  assertPosition(position, 32);
  return (value | (1 << position)) as T;
}

/** True when the bit at `position` is set in `value`. */
export function isBitSet(value: number | bigint, position: number): boolean {
  if (typeof value === 'bigint') {
    assertPosition(position, 64);
    return (value & (1n << BigInt(position))) !== 0n;
  }
  assertPosition(position, 32);
  return (value & (1 << position)) !== 0;
}

/** Extracts `amount` bits starting at `position`, right-aligned. */
export function extractValue<T extends number | bigint>(value: T, position: number, amount: number): T {
  if (typeof value === 'bigint') {
    assertPosition(position, 64);
    return ((value >> BigInt(position)) & mask64(amount)) as T;
  }
  assertPosition(position, 32);
  return ((value >> position) & mask32(amount)) as T;
}

/** Inserts `field` at `position` (bits outside the field are preserved). */
export function insertValue<T extends number | bigint>(value: T, position: number, field: T): T {
  if (typeof value === 'bigint') {
    assertPosition(position, 64);
    return ((value as bigint) | ((field as bigint) << BigInt(position))) as T;
  }
  assertPosition(position, 32);
  return (value | (field << position)) as T;
}

/** True when every flag bit in `flag` is set in `value`. */
export function hasFlag(value: number | bigint, flag: number | bigint): boolean {
  if (typeof value === 'bigint' || typeof flag === 'bigint') {
    const v = BigInt(value);
    const f = BigInt(flag);
    return (v & f) === f;
  }
  return (value & flag) === flag;
}

/** Returns `value` with all bits of `flag` set. */
export function setFlag<T extends number | bigint>(value: T, flag: T): T {
  return (value | flag) as T;
}

/** Returns `value` with all bits of `flag` cleared (assign the result; JS has no `ref`). */
export function clearFlag<T extends number | bigint>(value: T, flag: T): T {
  return (value & ~flag) as T;
}

/** True when no flag bit in `flag` is set in `value` (convenience inverse of hasFlag). */
export function hasNoFlag(value: number | bigint, flag: number | bigint): boolean {
  if (typeof value === 'bigint' || typeof flag === 'bigint') {
    return (BigInt(value) & BigInt(flag)) === 0n;
  }
  return (value & flag) === 0;
}

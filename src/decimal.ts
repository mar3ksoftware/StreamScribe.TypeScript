// .NET decimal (WIRE-SPEC section 2): four int32 words from
// decimal.GetBits - 96-bit mantissa plus sign/scale flags.

import { ScribeFormatError } from './errors.js';

/**
 * Formats .NET decimal bits (lo, mid, hi, flags as int32 words) as an exact
 * decimal string. Flags: bit 31 = sign, bits 16-23 = scale (0-28).
 */
export function decimalFromBits(words: readonly number[]): string {
  if (words.length !== 4) throw new ScribeFormatError('Decimal needs 4 words.');
  const [lo, mid, hi, flags] = words;
  const mantissa =
    (BigInt(hi >>> 0) << 64n) | (BigInt(mid >>> 0) << 32n) | BigInt(lo >>> 0);
  const scale = (flags >>> 16) & 0xff;
  // Mirror the .NET decimal constructor's validation (wrapped as
  // ScribeSerializationException("Decimal data is malformed.") in .NET):
  // scale must be 0-28 and reserved flag bits (0-15 and 24-30) zero.
  // Corrupt input is rejected here instead of producing a string that
  // cannot be re-encoded.
  if (scale > 28 || (flags & 0x7f00ffff) !== 0) {
    throw new ScribeFormatError('Decimal data is malformed.');
  }
  let digits = mantissa.toString();
  if (scale > 0) {
    if (digits.length <= scale) digits = '0'.repeat(scale - digits.length + 1) + digits;
    digits = digits.slice(0, digits.length - scale) + '.' + digits.slice(digits.length - scale);
  }
  return ((flags & 0x80000000) !== 0 ? '-' : '') + digits;
}

/** Parses an exact decimal string to .NET decimal bits (int32 words). Exponents are rejected. */
export function decimalToBits(text: string): number[] {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) throw new ScribeFormatError(`Invalid decimal string: ${text}`);
  const frac = m[3] ?? '';
  if (frac.length > 28) throw new ScribeFormatError(`Decimal scale ${frac.length} exceeds 28: ${text}`);
  const mantissa = BigInt(m[2] + frac);
  if (mantissa > (1n << 96n) - 1n) {
    throw new ScribeFormatError(`Decimal mantissa overflows 96 bits: ${text}`);
  }
  const at = (shift: bigint) => Number((mantissa >> shift) & 0xffffffffn) | 0;
  const flags = (((m[1] === '-' ? 1 : 0) << 31) | (frac.length << 16)) | 0;
  return [at(0n), at(32n), at(64n), flags];
}

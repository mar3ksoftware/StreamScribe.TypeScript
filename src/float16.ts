// Half-precision floats (IEEE-754 binary16, WIRE-SPEC section 2).

/** Decodes one IEEE-754 binary16 value from its 16 bits. */
export function float16FromBits(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const frac = bits & 0x3ff;
  if (exp === 0) return sign * (frac / 1024) * 2 ** -14; // subnormal (also signed zero)
  if (exp === 0x1f) return frac === 0 ? sign * Infinity : NaN;
  return sign * (1 + frac / 1024) * 2 ** (exp - 15);
}

const f32Scratch = new DataView(new ArrayBuffer(4));

/** Encodes a number as IEEE-754 binary16 bits (round-to-nearest-even). */
export function float16ToBits(value: number): number {
  if (Number.isNaN(value)) return 0x7e00;
  f32Scratch.setFloat32(0, value, true);
  const bits32 = f32Scratch.getUint32(0, true);
  const sign = (bits32 >>> 16) & 0x8000;
  let exp = (bits32 >> 23) & 0xff;
  let frac = bits32 & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (frac !== 0 ? 0x0200 : 0);
  exp += 15 - 127;
  if (exp >= 31) return sign | 0x7c00;
  if (exp <= 0) {
    if (exp < -10) return sign;
    frac |= 0x800000;
    const shift = 14 - exp;
    const half = 1 << (shift - 1);
    let target = frac >> shift;
    const remainder = frac & ((1 << shift) - 1);
    if (remainder > half || (remainder === half && (target & 1) === 1)) target++;
    return sign | target;
  }
  const half = 0x1000;
  const remainder = frac & 0x1fff;
  let h = sign | (exp << 10) | (frac >> 13);
  if (remainder > half || (remainder === half && (h & 1) === 1)) h++;
  return h & 0xffff;
}


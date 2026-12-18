// IEEE CRC-32 (WIRE-SPEC section 11, ScribeCrc32Converter).

let crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (crcTable !== null) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

/** IEEE CRC-32 of the given bytes, returned as an unsigned 32-bit number. */
export function crc32(data: Uint8Array): number {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (const b of data) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

let crc32cTable: Uint32Array | null = null;

function getCrc32cTable(): Uint32Array {
  if (crc32cTable !== null) return crc32cTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  crc32cTable = table;
  return table;
}

/** CRC-32C (Castagnoli) of the given bytes — the `Crc32C()` stream extension in .NET. */
export function crc32c(data: Uint8Array): number {
  const table = getCrc32cTable();
  let crc = 0xffffffff;
  for (const b of data) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Alias for {@link crc32c}. */
export const crc32Castagnoli = crc32c;


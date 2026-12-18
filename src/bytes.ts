// Hex <-> bytes helpers.

import { ScribeFormatError } from './errors.js';

/** Decodes a hex string (with or without 0x prefix / separators) to bytes. */
export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/0x/i, '').replace(/[\s:_-]/g, '');
  if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) {
    throw new ScribeFormatError(`Invalid hex string: ${hex.slice(0, 40)}`);
  }
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return bytes;
}

/** Encodes bytes as lowercase hex. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

// ---------------------------------------------------------------------------
// Text encodings (WIRE-SPEC section 4). Lengths are always byte counts of the
// encoded payload; UTF-16 uses the member endianness (as in .NET).
// ---------------------------------------------------------------------------

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8'); // replacement fallback, like .NET Encoding.UTF8

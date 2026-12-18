// Guids in .NET Guid.ToByteArray order (WIRE-SPEC section 2).

import { bytesToHex } from './bytes.js';
import { ScribeFormatError } from './errors.js';

const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Parses a canonical Guid string ("xxxxxxxx-xxxx-...") into the 16 .NET wire bytes. */
export function guidToBytes(guid: string): Uint8Array {
  if (!GUID_RE.test(guid)) throw new ScribeFormatError(`Invalid Guid string: ${guid}`);
  const hex = guid.replace(/-/g, '').toLowerCase();
  const out = new Uint8Array(16);
  const put = (hexIndex: number, byteIndex: number) => {
    out[byteIndex] = parseInt(hex.substr(hexIndex, 2), 16);
  };
  // .NET stores the first three groups little-endian, the rest as-is.
  put(0, 3); put(2, 2); put(4, 1); put(6, 0);
  put(8, 5); put(10, 4);
  put(12, 7); put(14, 6);
  for (let i = 0; i < 8; i++) put(16 + i * 2, 8 + i);
  return out;
}

/** Formats 16 .NET wire bytes as a canonical lowercase Guid string. */
export function guidFromBytes(bytes: Uint8Array): string {
  if (bytes.length !== 16) throw new ScribeFormatError(`Guid needs 16 bytes, got ${bytes.length}.`);
  const hex = bytesToHex(bytes);
  const le = (h: string) => h.match(/../g)!.reverse().join('');
  const g = le(hex.slice(0, 8)) + '-' + le(hex.slice(8, 12)) + '-' + le(hex.slice(12, 16)) + '-' +
    hex.slice(16, 20) + '-' + hex.slice(20);
  return g;
}

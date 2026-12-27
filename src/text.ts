// Text encodings for string members (WIRE-SPEC section 4). Lengths are
// always byte counts of the encoded payload; UTF-16 uses the member
// endianness (as in .NET). Unmappable characters become '?' on encode,
// like the .NET fallback encoders.

import { isLittleEndian, type Endian, type ScribeTextEncoding } from './types.js';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8'); // replacement fallback, like .NET Encoding.UTF8

/** Encodes text to bytes in the given encoding (.NET-compatible fallbacks: '?' for unmappable). */
export function encodeText(text: string, encoding: ScribeTextEncoding, endian: Endian): Uint8Array {
  switch (encoding) {
    case 'utf8':
      return utf8Encoder.encode(text);
    case 'ascii': {
      const out = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        out[i] = c <= 0x7f ? c : 0x3f; // '?'
      }
      return out;
    }
    case 'latin1': {
      const out = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        out[i] = c <= 0xff ? c : 0x3f; // '?'
      }
      return out;
    }
    case 'utf16': {
      const out = new Uint8Array(text.length * 2);
      const le = isLittleEndian(endian);
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (le) {
          out[i * 2] = c & 0xff;
          out[i * 2 + 1] = (c >> 8) & 0xff;
        } else {
          out[i * 2] = (c >> 8) & 0xff;
          out[i * 2 + 1] = c & 0xff;
        }
      }
      return out;
    }
  }
}

/** Decodes bytes in the given encoding (invalid sequences are replaced, as in .NET). */
export function decodeText(bytes: Uint8Array, encoding: ScribeTextEncoding, endian: Endian): string {
  switch (encoding) {
    case 'utf8':
      return utf8Decoder.decode(bytes);
    case 'ascii': {
      let out = '';
      for (const b of bytes) out += b <= 0x7f ? String.fromCharCode(b) : '?';
      return out;
    }
    case 'latin1': {
      let out = '';
      for (let i = 0; i < bytes.length; i += 4096) {
        out += String.fromCharCode(...bytes.subarray(i, Math.min(i + 4096, bytes.length)));
      }
      return out;
    }
    case 'utf16': {
      const le = isLittleEndian(endian);
      const units = Math.floor(bytes.length / 2);
      let out = '';
      const chunk: number[] = [];
      for (let i = 0; i < units; i++) {
        chunk.push(le ? bytes[i * 2] | (bytes[i * 2 + 1] << 8) : (bytes[i * 2] << 8) | bytes[i * 2 + 1]);
        if (chunk.length === 4096) {
          out += String.fromCharCode(...chunk);
          chunk.length = 0;
        }
      }
      if (chunk.length > 0) out += String.fromCharCode(...chunk);
      return out;
    }
  }
}

/**
 * Decodes a fixed-size string payload the way the .NET backend does: the
 * payload is cut at the first NUL byte (UTF-16: first zero code unit), so
 * zero padding written by the encoder is not part of the string.
 */
export function decodeFixedText(bytes: Uint8Array, encoding: ScribeTextEncoding, endian: Endian): string {
  if (encoding === 'utf16') {
    let end = bytes.length & ~1;
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      if (bytes[i] === 0 && bytes[i + 1] === 0) {
        end = i;
        break;
      }
    }
    return end === 0 ? '' : decodeText(bytes.subarray(0, end), encoding, endian);
  }
  const cut = bytes.indexOf(0);
  return cut <= 0 ? '' : decodeText(bytes.subarray(0, cut), encoding, endian);
}


// LZ4 block codec for the ScribeLz4Converter wire form (WIRE-SPEC section 11):
// VarUInt32 original length + VarUInt32 compressed length + raw LZ4 block.
// An empty payload is two zero prefixes and no block bytes.
//
// The decoder implements the full LZ4 block format (literals + match copies)
// with bounds checks on every run, offset and output position, mirroring the
// .NET decoder. The encoder is a hash-table match finder producing standard
// LZ4 blocks (any StreamScribe decoder reads them; output is not required to
// be byte-identical to the .NET encoder's, only decodable).

import { ScribeFormatError } from './errors.js';
import type { WireReader } from './reader.js';
import type { WireWriter } from './writer.js';

/** Decodes one raw LZ4 block. Throws ScribeFormatError on any bounds violation. */
export function decodeLz4Block(
  source: Uint8Array,
  expectedLength: number,
  maxOutputLength = 1_000_000,
): Uint8Array {
  if (expectedLength < 0 || expectedLength > maxOutputLength) {
    throw new ScribeFormatError(
      `LZ4 original length ${expectedLength} exceeds the maximum of ${maxOutputLength}.`,
    );
  }
  const out = new Uint8Array(expectedLength);
  let sp = 0;
  let op = 0;

  const readLengthExtension = (): number => {
    let sum = 0;
    for (;;) {
      if (sp >= source.length) throw new ScribeFormatError('LZ4 block ends inside a length extension.');
      const b = source[sp++];
      sum += b;
      if (b !== 0xff) return sum;
    }
  };

  while (sp < source.length) {
    const token = source[sp++];
    let literalLength = token >> 4;
    if (literalLength === 0x0f) literalLength += readLengthExtension();
    if (literalLength > 0) {
      if (sp + literalLength > source.length) {
        throw new ScribeFormatError('LZ4 literal run overruns the block.');
      }
      if (op + literalLength > out.length) {
        throw new ScribeFormatError('LZ4 literal run overruns the output.');
      }
      out.set(source.subarray(sp, sp + literalLength), op);
      sp += literalLength;
      op += literalLength;
    }
    if (sp >= source.length) break; // last sequence is literals-only

    if (sp + 2 > source.length) throw new ScribeFormatError('LZ4 block ends inside a match offset.');
    const offset = source[sp] | (source[sp + 1] << 8);
    sp += 2;
    if (offset === 0 || offset > op) {
      throw new ScribeFormatError(`LZ4 match offset ${offset} is invalid at output position ${op}.`);
    }
    let matchLength = token & 0x0f;
    if (matchLength === 0x0f) matchLength += readLengthExtension();
    matchLength += 4;
    if (op + matchLength > out.length) {
      throw new ScribeFormatError('LZ4 match overruns the output.');
    }
    let from = op - offset;
    for (let i = 0; i < matchLength; i++) {
      out[op++] = out[from++];
    }
  }

  if (op !== out.length) {
    throw new ScribeFormatError(`LZ4 decoded ${op} byte(s), expected ${expectedLength}.`);
  }
  return out;
}

/**
 * Encodes bytes as an LZ4 block with real match compression (hash-table
 * match finder, spec-conformant end conditions: matches never extend into
 * the last 5 bytes and never start in the last 12 bytes).
 */
export function encodeLz4Block(source: Uint8Array): Uint8Array {
  const out: number[] = [];
  const emitLastLiterals = (from: number): void => {
    const literalLength = source.length - from;
    if (literalLength === 0) return;
    if (literalLength < 0x0f) {
      out.push(literalLength << 4);
    } else {
      out.push(0xf0);
      let rest = literalLength - 0x0f;
      while (rest >= 0xff) {
        out.push(0xff);
        rest -= 0xff;
      }
      out.push(rest);
    }
    for (let i = from; i < source.length; i++) out.push(source[i]);
  };

  const len = source.length;
  if (len < 13) {
    emitLastLiterals(0);
    return Uint8Array.from(out);
  }

  const HASH_LOG = 12;
  const table = new Int32Array(1 << HASH_LOG).fill(-1);
  const read32 = (at: number): number =>
    source[at] | (source[at + 1] << 8) | (source[at + 2] << 16) | (source[at + 3] << 24);
  const hash32 = (v: number): number => Math.imul(v, 2654435761) >>> (32 - HASH_LOG);

  const matchLimit = len - 5; // matches may not extend into the last 5 bytes
  const searchLimit = len - 12; // matches may not start in the last 12 bytes
  let anchor = 0;
  let ip = 0;
  while (ip < searchLimit) {
    const seq = read32(ip);
    const slot = hash32(seq);
    const ref = table[slot];
    table[slot] = ip;
    if (ref < 0 || ip - ref >= 65536 || read32(ref) !== seq) {
      ip++;
      continue;
    }
    // Extend the match (byte-wise; overlaps are handled naturally).
    let matchLength = 4;
    while (ip + matchLength < matchLimit && source[ref + matchLength] === source[ip + matchLength]) {
      matchLength++;
    }
    const literalLength = ip - anchor;
    const matchCode = matchLength - 4;
    out.push((Math.min(literalLength, 0x0f) << 4) | Math.min(matchCode, 0x0f));
    if (literalLength >= 0x0f) {
      let rest = literalLength - 0x0f;
      while (rest >= 0xff) {
        out.push(0xff);
        rest -= 0xff;
      }
      out.push(rest);
    }
    for (let i = anchor; i < ip; i++) out.push(source[i]);
    const offset = ip - ref;
    out.push(offset & 0xff, (offset >> 8) & 0xff);
    if (matchCode >= 0x0f) {
      let rest = matchCode - 0x0f;
      while (rest >= 0xff) {
        out.push(0xff);
        rest -= 0xff;
      }
      out.push(rest);
    }
    ip += matchLength;
    anchor = ip;
    // Seed the table inside the match tail so following repeats chain well.
    if (ip - 2 >= 0 && ip - 2 < searchLimit) {
      table[hash32(read32(ip - 2))] = ip - 2;
    }
  }
  emitLastLiterals(anchor);
  return Uint8Array.from(out);
}

/**
 * The ScribeLz4Converter field converter for `bytes` members, mirroring the
 * .NET converter: VarUInt32 original length, VarUInt32 compressed length,
 * then the raw block. Lengths are capped at `maxArrayLength` (default 1e6).
 */
export function makeLz4Converter(maxArrayLength = 1_000_000): {
  name: string;
  write: (writer: WireWriter, value: Uint8Array | null | undefined) => void;
  read: (reader: WireReader) => Uint8Array;
} {
  const check = (length: number, what: string) => {
    if (length > maxArrayLength) {
      throw new ScribeFormatError(`LZ4 ${what} ${length} exceeds the maximum of ${maxArrayLength}.`);
    }
    return length;
  };
  return {
    name: 'StreamScribe.Serialization.ScribeLz4Converter',
    write(writer: WireWriter, value: Uint8Array | null | undefined): void {
      const payload = value ?? new Uint8Array(0);
      check(payload.length, 'original length');
      if (payload.length === 0) {
        writer.writeVarUInt32(0);
        writer.writeVarUInt32(0);
        return;
      }
      const compressed = encodeLz4Block(payload);
      writer.writeVarUInt32(payload.length);
      writer.writeVarUInt32(compressed.length);
      writer.writeBytes(compressed);
    },
    read(reader: WireReader): Uint8Array {
      const originalLength = check(reader.readVarUInt32(), 'original length');
      const compressedLength = check(reader.readVarUInt32(), 'compressed length');
      if (originalLength === 0 && compressedLength === 0) return new Uint8Array(0);
      const compressed = reader.readBytesExact(compressedLength);
      return decodeLz4Block(compressed, originalLength, maxArrayLength);
    },
  };
}

/** Default LZ4 converter instance (1,000,000-length caps, like the .NET default). */
export const lz4Converter = makeLz4Converter();

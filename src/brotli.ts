// Brotli member converter (WIRE-SPEC section 11), mirroring
// ScribeBrotliConverter in .NET: VarUInt32 compressed length + raw Brotli
// stream (no original-length prefix). Both lengths are capped at
// maxArrayLength (default 1,000,000).
//
// Compression itself is delegated to a synchronous codec: on Node and Bun
// the built-in node:zlib Brotli is used automatically; in browsers (or with
// any other engine) pass a codec to makeBrotliConverter, e.g. a WASM Brotli
// build. Compressed bytes need only be decodable by any Brotli decoder —
// .NET-produced streams decode here and vice versa.

import { ScribeFormatError } from './errors.js';
import type { ScribeConverter } from './types.js';
import type { WireReader } from './reader.js';
import type { WireWriter } from './writer.js';

/** Synchronous Brotli codec (e.g. backed by node:zlib or a WASM build). */
export interface BrotliCodec {
  /** Compresses the data and returns the Brotli bytes. */
  compress(data: Uint8Array): Uint8Array;
  /** Must throw when the output would exceed maxOutputLength bytes. */
  decompress(data: Uint8Array, maxOutputLength: number): Uint8Array;
}

interface NodeZlibModule {
  brotliCompressSync(data: Uint8Array): Uint8Array;
  brotliDecompressSync(data: Uint8Array, options?: { maxOutputLength?: number }): Uint8Array;
}

let cachedNodeZlib: NodeZlibModule | null | undefined;

/** Loads node:zlib synchronously where available (Node >= 22.3 / 20.16, Bun), else undefined. */
function loadNodeZlib(): NodeZlibModule | undefined {
  if (cachedNodeZlib !== undefined) return cachedNodeZlib ?? undefined;
  cachedNodeZlib = null;
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    let mod = proc?.getBuiltinModule?.('node:zlib') as NodeZlibModule | undefined;
    if (!mod) {
      // Fallback for runtimes without process.getBuiltinModule (older Node via
      // CJS interop, Bun): a global require, when present, can load node:zlib.
      const req = (globalThis as { require?: (id: string) => unknown }).require;
      mod = req?.('node:zlib') as NodeZlibModule | undefined;
    }
    if (mod && typeof mod.brotliCompressSync === 'function' && typeof mod.brotliDecompressSync === 'function') {
      cachedNodeZlib = {
        brotliCompressSync: (data) => new Uint8Array(mod.brotliCompressSync(data)),
        brotliDecompressSync: (data, options) =>
          new Uint8Array(mod.brotliDecompressSync(data, options)),
      };
    }
  } catch {
    cachedNodeZlib = null;
  }
  return cachedNodeZlib ?? undefined;
}

function defaultBrotliCodec(): BrotliCodec {
  const zlib = loadNodeZlib();
  if (!zlib) {
    throw new ScribeFormatError(
      'Brotli codec unavailable in this runtime (node:zlib not found). ' +
        'Pass a codec to makeBrotliConverter(maxArrayLength, codec), e.g. backed by node:zlib or a WASM Brotli build.',
    );
  }
  return {
    compress: (data) => zlib.brotliCompressSync(data),
    decompress: (data, maxOutputLength) => zlib.brotliDecompressSync(data, { maxOutputLength }),
  };
}

/**
 * The ScribeBrotliConverter field converter for `bytes` members: VarUInt32
 * compressed length, then the raw Brotli stream. Lengths are capped at
 * `maxArrayLength` (default 1,000,000). `codec` defaults to node:zlib where
 * available (Node/Bun); pass one explicitly for browsers or other engines.
 */
export function makeBrotliConverter(maxArrayLength = 1_000_000, codec?: BrotliCodec): ScribeConverter {
  const resolveCodec = (): BrotliCodec => codec ?? defaultBrotliCodec();
  return {
    name: 'StreamScribe.Serialization.ScribeBrotliConverter',
    write(writer: WireWriter, value: unknown): void {
      const payload =
        value === null || value === undefined
          ? new Uint8Array(0)
          : value instanceof Uint8Array
            ? value
            : Uint8Array.from(value as number[]);
      const compressed = resolveCodec().compress(payload);
      writer.writeVarUInt32(compressed.length);
      if (compressed.length > 0) writer.writeBytes(compressed);
    },
    read(reader: WireReader): unknown {
      const length = reader.readVarUInt32();
      if (length > maxArrayLength) {
        throw new ScribeFormatError(
          `Compressed payload declares ${length} bytes, which exceeds the maximum of ${maxArrayLength}.`,
        );
      }
      const compressed = reader.readBytesExact(length);
      let out: Uint8Array;
      try {
        out = resolveCodec().decompress(compressed, maxArrayLength + 1);
      } catch (err) {
        // node:zlib reports output-overflow with ERR_BUFFER_TOO_LARGE; map it
        // to the same cap error .NET raises, everything else is malformed input.
        const code = (err as { code?: string })?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          throw new ScribeFormatError(`Decompressed payload exceeds the maximum of ${maxArrayLength} bytes.`);
        }
        throw new ScribeFormatError(
          `Brotli decompression failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (out.length > maxArrayLength) {
        throw new ScribeFormatError(`Decompressed payload exceeds the maximum of ${maxArrayLength} bytes.`);
      }
      return out;
    },
  };
}

/** Default Brotli converter instance (node:zlib-backed where available, 1,000,000 caps). */
export const brotliConverter: ScribeConverter = makeBrotliConverter();

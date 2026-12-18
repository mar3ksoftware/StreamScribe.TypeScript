// MemoryPartitioner: split a byte buffer into fixed-size chunks — the
// TypeScript analogue of .NET's MemoryChunk / MemoryPartitioner. Sync chunks
// are zero-copy views over the source (like .NET's ReadOnlyMemory slices):
// mutating the source afterwards is visible through the chunks. The async
// streaming variant copies each full chunk, exactly like its .NET twin,
// because its source is a stream of individual bytes.

import { ScribeFormatError } from './errors.js';

/** One chunk of a partitioned buffer: the bytes plus their starting offset. */
export interface MemoryChunk {
  data: Uint8Array;
  position: number;
}

function checkChunkSize(chunkSize: number): void {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new ScribeFormatError('Chunk size must be > 0.');
  }
}

/**
 * Splits `data` into chunks of `chunkSize` bytes (the last may be shorter).
 * Chunks are views over the source when it is already a Uint8Array (no copy);
 * other array-likes are copied once up front.
 */
export function generateChunks(chunkSize: number, data: ArrayLike<number>): Iterable<MemoryChunk> {
  checkChunkSize(chunkSize);
  if (data == null) {
    throw new ScribeFormatError('data must not be null.');
  }
  const source = data instanceof Uint8Array ? data : Uint8Array.from(data);
  return (function* () {
    for (let position = 0; position < source.length; position += chunkSize) {
      yield {
        data: source.subarray(position, Math.min(position + chunkSize, source.length)),
        position,
      };
    }
  })();
}

/**
 * Streaming chunker: consumes bytes one at a time from any sync or async
 * iterable and yields each full chunk (copied) plus a final partial chunk.
 * Pass an AbortSignal to stop early.
 */
export async function* generateChunksAsyncEnumerable(
  chunkSize: number,
  data: Iterable<number> | AsyncIterable<number>,
  signal?: AbortSignal,
): AsyncIterable<MemoryChunk> {
  checkChunkSize(chunkSize);
  if (data == null) {
    throw new ScribeFormatError('data must not be null.');
  }
  const buffer = new Uint8Array(chunkSize);
  let filled = 0;
  let offset = 0;
  for await (const byte of data) {
    if (signal?.aborted) {
      throw new ScribeFormatError('Chunk generation was aborted.');
    }
    buffer[filled++] = byte;
    if (filled === chunkSize) {
      yield { data: buffer.slice(), position: offset };
      offset += chunkSize;
      filled = 0;
    }
  }
  if (filled > 0) {
    yield { data: buffer.slice(0, filled), position: offset };
  }
}

/** Collects {@link generateChunks} into an array (the .NET `GenerateChunksAsync` convenience form). */
export async function generateChunksAsync(
  chunkSize: number,
  data: ArrayLike<number>,
  signal?: AbortSignal,
): Promise<MemoryChunk[]> {
  if (signal?.aborted) {
    throw new ScribeFormatError('Chunk generation was aborted.');
  }
  return [...generateChunks(chunkSize, data)];
}

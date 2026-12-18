// Message framing and tagged envelopes (WIRE-SPEC section 14): 4-byte
// little-endian length-prefixed frames, and strictly-increasing
// tag + length + payload envelopes for independently versioned fields.

import { DEFAULT_MAX_ARRAY_LENGTH, ScribeFormatError, TruncatedInputError } from './errors.js';
import { deserialize, serialize } from './model.js';
import type { ModelDef, ScribeOptions } from './types.js';
import { WireReader } from './reader.js';
import { WireWriter } from './writer.js';

/** Writes one frame: UInt32LE payload length + payload. */
export function writeMessageFrame(writer: WireWriter, payload: Uint8Array): void {
  writer.writeUInt32(payload.length, 'little');
  writer.writeBytes(payload);
}

/**
 * Reads all frames until a clean end of input. Frame lengths are capped at
 * maxArrayLength (default 1,000,000); truncated headers/payloads throw.
 */
export function readMessageFrames(bytes: Uint8Array, options?: ScribeOptions): Uint8Array[] {
  const reader = new WireReader(bytes, options?.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH);
  const frames: Uint8Array[] = [];
  while (!reader.atEnd) {
    const length = reader.checkLength(reader.readUInt32('little'));
    frames.push(reader.readBytesExact(length));
  }
  return frames;
}

export interface TaggedOptions {
  /** Tags that are known (returned); unknown tags are validated and skipped. Omit = return all. */
  knownTags?: Iterable<number>;
  /** Retired tags: writers refuse them, readers skip them like unknown entries. */
  reservedTags?: Iterable<number>;
  /** Whole-message cap (bytes). Readers enforce it when supplied. */
  maxMessageLength?: number;
}

/**
 * Writes a tagged envelope: entries of UInt32LE tag + UInt32LE length +
 * payload, sorted by strictly increasing tag. Tag 0 is reserved.
 */
export function writeTagged(
  entries: Iterable<readonly [number, Uint8Array]>,
  options?: Pick<TaggedOptions, 'reservedTags' | 'maxMessageLength'>,
): Uint8Array {
  const reserved = new Set(options?.reservedTags ?? []);
  const list = [...entries].sort((a, b) => a[0] - b[0]);
  const writer = new WireWriter();
  let prev = 0;
  for (const [tag, payload] of list) {
    if (!Number.isInteger(tag) || tag <= 0) {
      throw new ScribeFormatError(`Tagged envelope tag must be a positive integer, got ${tag}.`);
    }
    if (reserved.has(tag)) {
      throw new ScribeFormatError(`Tagged envelope tag ${tag} is reserved (retired) and cannot be written.`);
    }
    if (tag <= prev) {
      throw new ScribeFormatError(`Tagged envelope tags must be strictly increasing (tag ${tag} after ${prev}).`);
    }
    prev = tag;
    writer.writeUInt32(tag, 'little');
    writer.writeUInt32(payload.length, 'little');
    writer.writeBytes(payload);
  }
  const bytes = writer.toBytes();
  if (options?.maxMessageLength !== undefined && bytes.length > options.maxMessageLength) {
    throw new ScribeFormatError(`Tagged envelope of ${bytes.length} byte(s) exceeds the maximum message length ${options.maxMessageLength}.`);
  }
  return bytes;
}

/**
 * Reads a tagged envelope into a Map of tag -> payload (copies). Known tags
 * are returned (all tags when `knownTags` is omitted); unknown and reserved
 * entries are validated and skipped. Truncated input throws.
 */
export function readTagged(bytes: Uint8Array, options?: TaggedOptions): Map<number, Uint8Array> {
  if (options?.maxMessageLength !== undefined && bytes.length > options.maxMessageLength) {
    throw new ScribeFormatError(
      `Tagged envelope of ${bytes.length} byte(s) exceeds the maximum message length ${options.maxMessageLength}.`,
    );
  }
  const known = options?.knownTags === undefined ? null : new Set(options.knownTags);
  const reserved = new Set(options?.reservedTags ?? []);
  if (known) {
    for (const tag of known) {
      if (reserved.has(tag)) {
        throw new ScribeFormatError(`Tagged envelope tag ${tag} is both known and reserved.`);
      }
    }
  }
  const reader = new WireReader(bytes);
  const out = new Map<number, Uint8Array>();
  let prev = 0;
  while (!reader.atEnd) {
    const tag = reader.readUInt32('little');
    const length = reader.readUInt32('little');
    if (tag === 0) throw new ScribeFormatError('Tagged envelope tag 0 is reserved.');
    if (tag <= prev) {
      throw new ScribeFormatError(`Tagged envelope tags must be strictly increasing (tag ${tag} after ${prev}).`);
    }
    prev = tag;
    const payload = reader.readBytesExact(length);
    if (reserved.has(tag)) continue;
    if (known === null || known.has(tag)) out.set(tag, payload);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Async chunk framing (mirrors ScribeFraming's stream APIs in .NET): frames
// are pulled from any async (or sync) iterable of Uint8Array chunks — sockets,
// files, web streams adapted via `yield*`, test generators — and pushed to a
// chunk sink. Single-frame reads consume the iterator they were given; use
// the generators for long-lived streams.

/** Destination for framed bytes: a callback receiving each chunk. */
export type ChunkSink = (chunk: Uint8Array) => void | Promise<void>;

/** Source of byte chunks: an async iterable, or a sync iterable for convenience. */
export type ChunkSource = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

function toAsyncIterator(source: ChunkSource): AsyncIterator<Uint8Array> {
  const asyncIt = (source as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]?.();
  if (asyncIt) return asyncIt;
  const syncIt = (source as Iterable<Uint8Array>)[Symbol.iterator]();
  return {
    next: () => Promise.resolve(syncIt.next()),
    return: (value?: unknown) => {
      syncIt.return?.(value);
      return Promise.resolve({ value, done: true as const });
    },
  };
}

class ChunkReader {
  private buf = new Uint8Array(0);
  private pos = 0;
  private done = false;

  constructor(private readonly it: AsyncIterator<Uint8Array>) {}

  private get buffered(): number {
    return this.buf.length - this.pos;
  }

  private async fillUntil(count: number): Promise<boolean> {
    while (this.buffered < count && !this.done) {
      const { value, done } = await this.it.next();
      if (done) {
        this.done = true;
        break;
      }
      if (value.length === 0) continue;
      const next = new Uint8Array(this.buffered + value.length);
      next.set(this.buf.subarray(this.pos));
      next.set(value, this.buffered);
      this.buf = next;
      this.pos = 0;
    }
    return this.buffered >= count;
  }

  private async readExact(count: number, what: string): Promise<Uint8Array> {
    if (!(await this.fillUntil(count))) {
      throw new TruncatedInputError(
        `Truncated input: ${what} ends after ${this.buffered} of ${count} byte(s).`,
      );
    }
    const out = this.buf.slice(this.pos, this.pos + count);
    this.pos += count;
    if (this.pos === this.buf.length) {
      this.buf = new Uint8Array(0);
      this.pos = 0;
    }
    return out;
  }

  /** Reads one frame, or null on clean end of input at a frame boundary. */
  async readFrame(maxLength: number): Promise<Uint8Array | null> {
    if (!(await this.fillUntil(4))) {
      if (this.buffered === 0) return null;
      throw new TruncatedInputError(
        `Truncated input: frame header ends after ${this.buffered} byte(s).`,
      );
    }
    const header = await this.readExact(4, 'frame header');
    const length = header[0] | (header[1] << 8) | (header[2] << 16) | (header[3] << 24);
    const unsigned = length >>> 0;
    if (unsigned > maxLength) {
      throw new ScribeFormatError(`Length ${unsigned} exceeds the maximum of ${maxLength} (MaxArrayLength).`);
    }
    return this.readExact(unsigned, 'frame payload');
  }

  async close(): Promise<void> {
    await this.it.return?.();
  }
}

/** Writes one length-prefixed frame (payload bytes) to a chunk sink. */
export async function writeMessageFrameAsync(sink: ChunkSink, payload: Uint8Array): Promise<void> {
  const writer = new WireWriter();
  writeMessageFrame(writer, payload);
  await sink(writer.toBytes());
}

/** Serializes a model and writes it as one length-prefixed frame (ScribeFraming.WriteMessageAsync). */
export async function writeMessageAsync(
  sink: ChunkSink,
  model: ModelDef,
  value: object,
  options?: ScribeOptions,
): Promise<void> {
  await writeMessageFrameAsync(sink, serialize(model, value, options));
}

/** Reads exactly one frame from a chunk source. Throws TruncatedInputError on clean EOF or truncation. */
export async function readMessageFrameAsync(
  source: ChunkSource,
  options?: ScribeOptions,
): Promise<Uint8Array> {
  const reader = new ChunkReader(toAsyncIterator(source));
  try {
    const frame = await reader.readFrame(options?.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH);
    if (frame === null) {
      throw new TruncatedInputError('Truncated input: stream ended before a frame header.');
    }
    return frame;
  } finally {
    await reader.close();
  }
}

/** Reads the first frame from a chunk source and deserializes it as a model (ScribeFraming.ReadMessageAsync). */
export async function readMessageAsync<T = Record<string, unknown>>(
  source: ChunkSource,
  model: ModelDef,
  options?: ScribeOptions,
): Promise<T> {
  const payload = await readMessageFrameAsync(source, options);
  return deserialize<T>(model, payload, options);
}

/** Yields frames from a chunk source until a clean end of input (ScribeFraming.ReadMessagesAsync over payloads). */
export async function* readMessageFramesAsync(
  source: ChunkSource,
  options?: ScribeOptions,
): AsyncGenerator<Uint8Array> {
  const reader = new ChunkReader(toAsyncIterator(source));
  try {
    for (;;) {
      const frame = await reader.readFrame(options?.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH);
      if (frame === null) return;
      yield frame;
    }
  } finally {
    await reader.close();
  }
}

/** Yields deserialized models from a chunk source until a clean end of input (ScribeFraming.ReadMessagesAsync). */
export async function* readMessagesAsync<T = Record<string, unknown>>(
  source: ChunkSource,
  model: ModelDef,
  options?: ScribeOptions,
): AsyncGenerator<T> {
  for await (const payload of readMessageFramesAsync(source, options)) {
    yield deserialize<T>(model, payload, options);
  }
}

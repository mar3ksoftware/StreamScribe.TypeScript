// Message framing and tagged envelopes (WIRE-SPEC section 14): by default
// 4-byte little-endian length-prefixed frames (configurable to 1- or 2-byte
// prefixes via FramingOptions), and strictly-increasing
// tag + length + payload envelopes for independently versioned fields.

import { DEFAULT_MAX_ARRAY_LENGTH, ScribeFormatError, TruncatedInputError } from './errors.js';
import { deserialize, serialize } from './model.js';
import type { Endian, ModelDef, ScribeOptions } from './types.js';
import { WireReader } from './reader.js';
import { WireWriter } from './writer.js';

/** Width of a frame's payload-length prefix. */
export type FrameLengthPrefix = 'u8' | 'u16' | 'u32';

/**
 * Frame length-prefix options: the width and byte order of the payload-length
 * prefix preceding each frame. The defaults (`u32`, little-endian) produce
 * frames byte-identical to earlier releases; narrower widths embed frames in
 * byte-oriented transports whose length fields are 1 or 2 bytes. Writers
 * throw {@link ScribeFormatError} when a payload exceeds the prefix maximum.
 */
export interface FramingOptions {
  /** Length prefix width: 'u8' (max 255 bytes), 'u16' (max 65,535) or 'u32'. Default 'u32'. */
  lengthPrefix?: FrameLengthPrefix;
  /** Byte order for 'u16'/'u32' prefixes ('u8' has none). Default 'little'. */
  endian?: Endian;
}

interface ResolvedFraming {
  prefix: FrameLengthPrefix;
  endian: Endian;
  headerSize: number;
  maxPayload: number;
}

function resolveFraming(options?: FramingOptions): ResolvedFraming {
  const prefix = options?.lengthPrefix ?? 'u32';
  const endian = options?.endian ?? 'little';
  return {
    prefix,
    endian,
    headerSize: prefix === 'u8' ? 1 : prefix === 'u16' ? 2 : 4,
    maxPayload: prefix === 'u8' ? 0xff : prefix === 'u16' ? 0xffff : 0xffffffff,
  };
}

function checkFramePayloadLength(length: number, framing: ResolvedFraming): void {
  if (length > framing.maxPayload) {
    throw new ScribeFormatError(
      `Frame payload is ${length} bytes, which exceeds the maximum of ${framing.maxPayload} bytes for a ${framing.prefix} length prefix. Use a wider lengthPrefix (FramingOptions).`,
    );
  }
}

function writeFrameLength(writer: WireWriter, length: number, framing: ResolvedFraming): void {
  switch (framing.prefix) {
    case 'u8':
      writer.writeUInt8(length);
      break;
    case 'u16':
      writer.writeUInt16(length, framing.endian);
      break;
    default:
      writer.writeUInt32(length, framing.endian);
      break;
  }
}

function readFrameLength(reader: WireReader, framing: ResolvedFraming): number {
  switch (framing.prefix) {
    case 'u8':
      return reader.readUInt8();
    case 'u16':
      return reader.readUInt16(framing.endian);
    default:
      return reader.readUInt32(framing.endian);
  }
}

function decodeFrameLength(header: Uint8Array, framing: ResolvedFraming): number {
  switch (framing.prefix) {
    case 'u8':
      return header[0];
    case 'u16':
      return framing.endian === 'big' ? (header[0] << 8) | header[1] : header[0] | (header[1] << 8);
    default: {
      const v = framing.endian === 'big'
        ? (header[0] << 24) | (header[1] << 16) | (header[2] << 8) | header[3]
        : header[0] | (header[1] << 8) | (header[2] << 16) | (header[3] << 24);
      return v >>> 0;
    }
  }
}

/** Writes one frame: payload-length prefix (UInt32LE by default) + payload. */
export function writeMessageFrame(writer: WireWriter, payload: Uint8Array, framing?: FramingOptions): void {
  const resolved = resolveFraming(framing);
  checkFramePayloadLength(payload.length, resolved);
  writeFrameLength(writer, payload.length, resolved);
  writer.writeBytes(payload);
}

/**
 * Reads all frames until a clean end of input. Frame lengths are capped at
 * maxArrayLength (default 1,000,000); truncated headers/payloads throw.
 * `framing` selects the length-prefix width/byte order (default UInt32LE).
 */
export function readMessageFrames(bytes: Uint8Array, options?: ScribeOptions, framing?: FramingOptions): Uint8Array[] {
  const resolved = resolveFraming(framing);
  const reader = new WireReader(bytes, options?.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH);
  const frames: Uint8Array[] = [];
  while (!reader.atEnd) {
    const length = reader.checkLength(readFrameLength(reader, resolved));
    frames.push(reader.readBytesExact(length));
  }
  return frames;
}

/**
 * One frame found by {@link scanFrames}: where a length-prefixed frame starts
 * in the scanned buffer, what its header declares, and whether the buffer
 * actually contains the whole frame. Diagnostic counterpart of
 * {@link readMessageFrames}: scanning never throws on malformed input, applies
 * no length cap, and stops after the first truncated frame (always the last
 * entry). An empty buffer yields an empty list.
 */
export interface FrameInfo {
  /** Zero-based position of this frame in the scan. */
  index: number;
  /** Byte offset where this frame's length prefix starts. */
  offset: number;
  /** Header size (1/2/4 bytes per the framing options); bytes present when the header is truncated. */
  headerLength: number;
  /** Byte offset where this frame's payload starts (`offset + headerLength`). */
  payloadOffset: number;
  /** Payload length declared in the header (0 when the header is truncated). */
  declaredLength: number;
  /** Header plus declared payload; for truncated frames, what the header promised. */
  totalLength: number;
  /** Whether the buffer ends inside this frame (truncated header or payload). */
  isTruncated: boolean;
}

/** Scans concatenated length-prefixed frames without decoding payloads (see {@link FrameInfo}). */
export function scanFrames(bytes: Uint8Array, framing?: FramingOptions): FrameInfo[] {
  const resolved = resolveFraming(framing);
  const out: FrameInfo[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const remaining = bytes.length - offset;
    if (remaining < resolved.headerSize) {
      out.push({
        index: out.length, offset, headerLength: remaining, payloadOffset: offset + remaining,
        declaredLength: 0, totalLength: remaining, isTruncated: true,
      });
      break;
    }
    const declared = decodeFrameLength(bytes.subarray(offset, offset + resolved.headerSize), resolved);
    if (declared > remaining - resolved.headerSize) {
      out.push({
        index: out.length, offset, headerLength: resolved.headerSize,
        payloadOffset: offset + resolved.headerSize, declaredLength: declared,
        totalLength: resolved.headerSize + declared, isTruncated: true,
      });
      break;
    }
    out.push({
      index: out.length, offset, headerLength: resolved.headerSize,
      payloadOffset: offset + resolved.headerSize, declaredLength: declared,
      totalLength: resolved.headerSize + declared, isTruncated: false,
    });
    offset += resolved.headerSize + declared;
  }
  return out;
}

/** Options for tagged envelopes: which tags are returned/retired and the whole-message size cap. */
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

/**
 * One tagged field found by {@link scanTaggedFields}: where the field starts
 * in the message, its tag, what its header declares, and whether the message
 * actually contains the whole field. Diagnostic counterpart of
 * {@link readTagged}: scanning never throws on malformed input and stops
 * after the first truncated or out-of-order field (always the last entry).
 * An empty message yields an empty list.
 */
export interface TaggedFieldInfo {
  /** Zero-based position of this field in the scan. */
  index: number;
  /** Tag read from the header, or 0 when the header is truncated (0 is never valid). */
  tag: number;
  /** Byte offset where this field's header starts. */
  offset: number;
  /** Header size (8 for a complete header; bytes present when truncated). */
  headerLength: number;
  /** Byte offset where this field's payload starts (`offset + headerLength`). */
  payloadOffset: number;
  /** Payload length declared in the header (0 when the header is truncated). */
  declaredLength: number;
  /** Whether the message ends inside this field (truncated header or payload). */
  isTruncated: boolean;
  /** Whether the tag violates the strictly increasing, positive order (tag 0, or not greater than the previous tag). */
  isOutOfOrder: boolean;
}

/** Scans one tagged message and reports where each field starts, without decoding payloads (see {@link TaggedFieldInfo}). */
export function scanTaggedFields(bytes: Uint8Array): TaggedFieldInfo[] {
  const out: TaggedFieldInfo[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let prev = 0;
  while (offset < bytes.length) {
    const remaining = bytes.length - offset;
    if (remaining < 8) {
      out.push({
        index: out.length, tag: 0, offset, headerLength: remaining, payloadOffset: offset + remaining,
        declaredLength: 0, isTruncated: true, isOutOfOrder: false,
      });
      break;
    }
    const tag = view.getUint32(offset, true);
    const length = view.getUint32(offset + 4, true);
    if (tag <= prev) {
      out.push({
        index: out.length, tag, offset, headerLength: 8, payloadOffset: offset + 8,
        declaredLength: length, isTruncated: false, isOutOfOrder: true,
      });
      break;
    }
    if (length > remaining - 8) {
      out.push({
        index: out.length, tag, offset, headerLength: 8, payloadOffset: offset + 8,
        declaredLength: length, isTruncated: true, isOutOfOrder: false,
      });
      break;
    }
    out.push({
      index: out.length, tag, offset, headerLength: 8, payloadOffset: offset + 8,
      declaredLength: length, isTruncated: false, isOutOfOrder: false,
    });
    offset += 8 + length;
    prev = tag;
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
  async readFrame(maxLength: number, framing: ResolvedFraming): Promise<Uint8Array | null> {
    if (!(await this.fillUntil(framing.headerSize))) {
      if (this.buffered === 0) return null;
      throw new TruncatedInputError(
        `Truncated input: frame header ends after ${this.buffered} byte(s).`,
      );
    }
    const header = await this.readExact(framing.headerSize, 'frame header');
    const unsigned = decodeFrameLength(header, framing);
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
export async function writeMessageFrameAsync(sink: ChunkSink, payload: Uint8Array, framing?: FramingOptions): Promise<void> {
  const writer = new WireWriter();
  writeMessageFrame(writer, payload, framing);
  await sink(writer.toBytes());
}

/** Serializes a model and writes it as one length-prefixed frame (ScribeFraming.WriteMessageAsync). */
export async function writeMessageAsync(
  sink: ChunkSink,
  model: ModelDef,
  value: object,
  options?: ScribeOptions,
  framing?: FramingOptions,
): Promise<void> {
  await writeMessageFrameAsync(sink, serialize(model, value, options), framing);
}

/** Reads exactly one frame from a chunk source. Throws TruncatedInputError on clean EOF or truncation. */
export async function readMessageFrameAsync(
  source: ChunkSource,
  options?: ScribeOptions,
  framing?: FramingOptions,
): Promise<Uint8Array> {
  const reader = new ChunkReader(toAsyncIterator(source));
  try {
    const frame = await reader.readFrame(options?.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH, resolveFraming(framing));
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
  framing?: FramingOptions,
): Promise<T> {
  const payload = await readMessageFrameAsync(source, options, framing);
  return deserialize<T>(model, payload, options);
}

/** Yields frames from a chunk source until a clean end of input (ScribeFraming.ReadMessagesAsync over payloads). */
export async function* readMessageFramesAsync(
  source: ChunkSource,
  options?: ScribeOptions,
  framing?: FramingOptions,
): AsyncGenerator<Uint8Array> {
  const reader = new ChunkReader(toAsyncIterator(source));
  const resolved = resolveFraming(framing);
  try {
    for (;;) {
      const frame = await reader.readFrame(options?.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH, resolved);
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
  framing?: FramingOptions,
): AsyncGenerator<T> {
  for await (const payload of readMessageFramesAsync(source, options, framing)) {
    yield deserialize<T>(model, payload, options);
  }
}

// Message framing and tagged envelopes (WIRE-SPEC section 14): by default
// 4-byte little-endian length-prefixed frames (configurable to 1- or 2-byte
// prefixes via ScribeFramingOptions), and strictly-increasing
// tag + length + payload envelopes for independently versioned fields.

import { DEFAULT_MAX_ARRAY_LENGTH, ScribeFormatError, ScribeTruncatedInputError } from './errors.js';
import { decodeLz4Block, encodeLz4Block } from './lz4.js';
import { deserialize, serialize } from './model.js';
import type { Endian, ModelDef, ScribeOptions } from './types.js';
import { WireReader } from './reader.js';
import { WireWriter } from './writer.js';

/** Width of a frame's payload-length prefix. */
export type ScribeFrameLengthPrefix = 'u8' | 'u16' | 'u32';

/**
 * Frame length-prefix options: the width and byte order of the payload-length
 * prefix preceding each frame. The defaults (`u32`, little-endian) produce
 * frames byte-identical to earlier releases; narrower widths embed frames in
 * byte-oriented transports whose length fields are 1 or 2 bytes. Writers
 * throw {@link ScribeFormatError} when a payload exceeds the prefix maximum.
 */
export interface ScribeFramingOptions {
  /** Length prefix width: 'u8' (max 255 bytes), 'u16' (max 65,535) or 'u32'. Default 'u32'. */
  lengthPrefix?: ScribeFrameLengthPrefix;
  /** Byte order for 'u16'/'u32' prefixes ('u8' has none). Default 'little'. */
  endian?: Endian;
  /**
   * Per-frame payload compression: 'none' (default) writes payloads verbatim,
   * 'lz4' wraps each payload as VarUInt32 original length + VarUInt32
   * compressed length + LZ4 block (the .NET `Compression = Lz4` shape; the
   * frame length prefix then covers the compressed bytes). Readers with
   * 'lz4' decompress with the MaxArrayLength cap.
   */
  compression?: 'none' | 'lz4';
}

interface ResolvedFraming {
  prefix: ScribeFrameLengthPrefix;
  endian: Endian;
  headerSize: number;
  maxPayload: number;
  compression: 'none' | 'lz4';
}

function resolveFraming(options?: ScribeFramingOptions): ResolvedFraming {
  const prefix = options?.lengthPrefix ?? 'u32';
  const endian = options?.endian ?? 'little';
  return {
    prefix,
    endian,
    headerSize: prefix === 'u8' ? 1 : prefix === 'u16' ? 2 : 4,
    maxPayload: prefix === 'u8' ? 0xff : prefix === 'u16' ? 0xffff : 0xffffffff,
    compression: options?.compression ?? 'none',
  };
}

/**
 * Wraps a frame payload for LZ4 compression framing: VarUInt32 original
 * length + VarUInt32 compressed length + raw LZ4 block; an empty payload is
 * two zero prefixes. The original length is capped at `maxLength` (the
 * MaxArrayLength cap), mirroring the .NET `CompressFramePayload`.
 */
export function compressFramePayload(payload: Uint8Array, maxLength = DEFAULT_MAX_ARRAY_LENGTH): Uint8Array {
  if (payload.length > maxLength) {
    throw new ScribeFormatError(
      `Frame payload of ${payload.length} byte(s) exceeds the maximum of ${maxLength} (MaxArrayLength) and cannot be LZ4-compressed.`,
    );
  }
  const writer = new WireWriter();
  if (payload.length === 0) {
    writer.writeVarUInt32(0);
    writer.writeVarUInt32(0);
    return writer.toBytes();
  }
  const compressed = encodeLz4Block(payload);
  writer.writeVarUInt32(payload.length);
  writer.writeVarUInt32(compressed.length);
  writer.writeBytes(compressed);
  return writer.toBytes();
}

/**
 * Reverses {@link compressFramePayload}: reads the two VarUInt32 lengths
 * (each capped at `maxLength`), decodes the block, and rejects trailing
 * bytes after the compressed block.
 */
export function decompressFramePayload(payload: Uint8Array, maxLength = DEFAULT_MAX_ARRAY_LENGTH): Uint8Array {
  const reader = new WireReader(payload, maxLength);
  const originalLength = reader.readVarUInt32();
  const compressedLength = reader.readVarUInt32();
  if (originalLength > maxLength) {
    throw new ScribeFormatError(
      `Compressed frame declares an original length of ${originalLength} byte(s), which exceeds the maximum of ${maxLength} (MaxArrayLength).`,
    );
  }
  if (compressedLength > maxLength) {
    throw new ScribeFormatError(
      `Compressed frame declares a compressed length of ${compressedLength} byte(s), which exceeds the maximum of ${maxLength} (MaxArrayLength).`,
    );
  }
  if (originalLength === 0 && compressedLength === 0) {
    if (!reader.atEnd) {
      throw new ScribeFormatError('Compressed frame has trailing bytes after the LZ4 block.');
    }
    return new Uint8Array(0);
  }
  const compressed = reader.readBytesExact(compressedLength);
  if (!reader.atEnd) {
    throw new ScribeFormatError('Compressed frame has trailing bytes after the LZ4 block.');
  }
  return decodeLz4Block(compressed, originalLength, maxLength);
}

function checkFramePayloadLength(length: number, framing: ResolvedFraming): void {
  if (length > framing.maxPayload) {
    throw new ScribeFormatError(
      `Frame payload is ${length} bytes, which exceeds the maximum of ${framing.maxPayload} bytes for a ${framing.prefix} length prefix. Use a wider lengthPrefix (ScribeFramingOptions).`,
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

/** Writes one frame: payload-length prefix (UInt32LE by default) + payload. With `compression: 'lz4'` the payload is LZ4-wrapped first. */
export function writeMessageFrame(writer: WireWriter, payload: Uint8Array, framing?: ScribeFramingOptions): void {
  const resolved = resolveFraming(framing);
  const effective = resolved.compression === 'lz4' ? compressFramePayload(payload) : payload;
  checkFramePayloadLength(effective.length, resolved);
  writeFrameLength(writer, effective.length, resolved);
  writer.writeBytes(effective);
}

/**
 * Reads all frames until a clean end of input. Frame lengths are capped at
 * maxArrayLength (default 1,000,000); truncated headers/payloads throw.
 * `framing` selects the length-prefix width/byte order (default UInt32LE).
 */
export function readMessageFrames(bytes: Uint8Array, options?: ScribeOptions, framing?: ScribeFramingOptions): Uint8Array[] {
  const resolved = resolveFraming(framing);
  const maxLength = options?.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH;
  const reader = new WireReader(bytes, maxLength);
  const frames: Uint8Array[] = [];
  while (!reader.atEnd) {
    const length = reader.checkLength(readFrameLength(reader, resolved));
    const raw = reader.readBytesExact(length);
    frames.push(resolved.compression === 'lz4' ? decompressFramePayload(raw, maxLength) : raw);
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
export interface ScribeFrameInfo {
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

/** Scans concatenated length-prefixed frames without decoding payloads (see {@link ScribeFrameInfo}). With `compression: 'lz4'` the declared lengths and payload slices are the compressed on-wire bytes. */
export function scanFrames(bytes: Uint8Array, framing?: ScribeFramingOptions): ScribeFrameInfo[] {
  const resolved = resolveFraming(framing);
  const out: ScribeFrameInfo[] = [];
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
 * One tagged field with its payload copied out of the message — the building
 * block for preserving unknown fields across a decode/rewrite round-trip
 * (the .NET `ScribeTaggedField` analogue).
 */
export interface ScribeTaggedField {
  /** Positive, strictly increasing tag (tag 0 is reserved). */
  tag: number;
  /** Payload bytes copied from the message. */
  payload: Uint8Array;
}

/**
 * Reads every field of a tagged message in wire order, including tags this
 * peer does not understand. Validation mirrors {@link readTagged}:
 * strictly increasing positive tags, truncation throws.
 */
export function readAllFields(bytes: Uint8Array, options?: Pick<TaggedOptions, 'maxMessageLength'>): ScribeTaggedField[] {
  if (options?.maxMessageLength !== undefined && bytes.length > options.maxMessageLength) {
    throw new ScribeFormatError(
      `Tagged envelope of ${bytes.length} byte(s) exceeds the maximum message length ${options.maxMessageLength}.`,
    );
  }
  const reader = new WireReader(bytes);
  const out: ScribeTaggedField[] = [];
  let prev = 0;
  while (!reader.atEnd) {
    const tag = reader.readUInt32('little');
    const length = reader.readUInt32('little');
    if (tag === 0) throw new ScribeFormatError('Tagged envelope tag 0 is reserved.');
    if (tag <= prev) {
      throw new ScribeFormatError(`Tagged envelope tags must be strictly increasing (tag ${tag} after ${prev}).`);
    }
    prev = tag;
    out.push({ tag, payload: reader.readBytesExact(length) });
  }
  return out;
}

/**
 * Writes tagged fields in the given order: unlike {@link writeTagged} (which
 * sorts a map), the list is emitted exactly as provided after validating
 * strictly increasing positive tags, so unknown fields survive a
 * decode/modify/rewrite round-trip in their original positions. Tag zero
 * and reserved tags are refused.
 */
export function writeAllFields(
  fields: Iterable<ScribeTaggedField>,
  options?: Pick<TaggedOptions, 'reservedTags' | 'maxMessageLength'>,
): Uint8Array {
  const reserved = new Set(options?.reservedTags ?? []);
  const writer = new WireWriter();
  let prev = 0;
  for (const field of fields) {
    const { tag, payload } = field;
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
 * One tagged field found by {@link scanTaggedFields}: where the field starts
 * in the message, its tag, what its header declares, and whether the message
 * actually contains the whole field. Diagnostic counterpart of
 * {@link readTagged}: scanning never throws on malformed input and stops
 * after the first truncated or out-of-order field (always the last entry).
 * An empty message yields an empty list.
 */
export interface ScribeTaggedFieldInfo {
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

/** Scans one tagged message and reports where each field starts, without decoding payloads (see {@link ScribeTaggedFieldInfo}). */
export function scanTaggedFields(bytes: Uint8Array): ScribeTaggedFieldInfo[] {
  const out: ScribeTaggedFieldInfo[] = [];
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
      throw new ScribeTruncatedInputError(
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
      throw new ScribeTruncatedInputError(
        `Truncated input: frame header ends after ${this.buffered} byte(s).`,
      );
    }
    const header = await this.readExact(framing.headerSize, 'frame header');
    const unsigned = decodeFrameLength(header, framing);
    if (unsigned > maxLength) {
      throw new ScribeFormatError(`Length ${unsigned} exceeds the maximum of ${maxLength} (MaxArrayLength).`);
    }
    const raw = await this.readExact(unsigned, 'frame payload');
    return framing.compression === 'lz4' ? decompressFramePayload(raw, maxLength) : raw;
  }

  async close(): Promise<void> {
    await this.it.return?.();
  }
}

/** Writes one length-prefixed frame (payload bytes) to a chunk sink. */
export async function writeMessageFrameAsync(sink: ChunkSink, payload: Uint8Array, framing?: ScribeFramingOptions): Promise<void> {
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
  framing?: ScribeFramingOptions,
): Promise<void> {
  await writeMessageFrameAsync(sink, serialize(model, value, options), framing);
}

/** Reads exactly one frame from a chunk source. Throws ScribeTruncatedInputError on clean EOF or truncation. */
export async function readMessageFrameAsync(
  source: ChunkSource,
  options?: ScribeOptions,
  framing?: ScribeFramingOptions,
): Promise<Uint8Array> {
  const reader = new ChunkReader(toAsyncIterator(source));
  try {
    const frame = await reader.readFrame(options?.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH, resolveFraming(framing));
    if (frame === null) {
      throw new ScribeTruncatedInputError('Truncated input: stream ended before a frame header.');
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
  framing?: ScribeFramingOptions,
): Promise<T> {
  const payload = await readMessageFrameAsync(source, options, framing);
  return deserialize<T>(model, payload, options);
}

/** Yields frames from a chunk source until a clean end of input (ScribeFraming.ReadMessagesAsync over payloads). */
export async function* readMessageFramesAsync(
  source: ChunkSource,
  options?: ScribeOptions,
  framing?: ScribeFramingOptions,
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
  framing?: ScribeFramingOptions,
): AsyncGenerator<T> {
  for await (const payload of readMessageFramesAsync(source, options, framing)) {
    yield deserialize<T>(model, payload, options);
  }
}

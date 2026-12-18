// Shared type definitions for the StreamScribe describe-once model schema.
// Runtime values and defaults (Endian on members, LengthPrefix resolution)
// follow the .NET attribute semantics (docs/WIRE-SPEC.md).

import type { WireReader } from './reader.js';
import type { WireWriter } from './writer.js';

/** Byte order for multi-byte members: 'little' (default) or 'big'. */
export type Endian = 'little' | 'big';

/** Length framing for strings, blobs and collections (WIRE-SPEC section 5). */
export type LengthPrefix = 'varUInt32' | 'u8' | 'u16' | 'u32' | 'none';

/** Text encodings for string members (WIRE-SPEC section 4). */
export type TextEncoding = 'utf8' | 'ascii' | 'latin1' | 'utf16';

/** True when the byte order is little-endian (the wire default). */
export function isLittleEndian(endian: Endian): boolean {
  return endian === 'little';
}

/** Byte order of the host machine (the `*Native` read/write methods use this). */
export const HOST_ENDIAN: Endian =
  new DataView(new Uint8Array([1, 0]).buffer).getUint16(0, true) === 1 ? 'little' : 'big';

/** Returns {@link HOST_ENDIAN}. */
export function hostEndian(): Endian {
  return HOST_ENDIAN;
}

/** Integer encodings selectable per member (ScribeFormat). */
export type IntFormat =
  | 'default'
  | 'uint24'
  | 'int24'
  | 'uint48'
  | 'int48'
  | 'varUInt32'
  | 'varInt32'
  | 'sevenBit';

/** Scalar wire types (WIRE-SPEC section 2). */
export type ScalarType =
  | 'bool'
  | 'byte'
  | 'sbyte'
  | 'int16'
  | 'uint16'
  | 'char'
  | 'int32'
  | 'uint32'
  | 'int64'
  | 'uint64'
  | 'float16'
  | 'float32'
  | 'float64'
  | 'guid'
  | 'datetime'
  | 'timespan'
  | 'datetimeoffset'
  | 'decimal';

/** Definition of an enum member: encoded as its underlying integral type. */
export interface EnumDef {
  /** Stable (usually .NET full) type name used by layout hashing and schema export. */
  name?: string;
  underlying: ScalarType;
  /** Optional name -> value map, used to resolve `When` literals like "Mode == Fast". */
  values?: Readonly<Record<string, number | bigint>>;
}

/** Runtime options mirroring ScribeSerializerOptions (only the safety caps). */
export interface ScribeOptions {
  /** Max items/bytes per prefixed read. Default 1,000,000. */
  maxArrayLength?: number;
  /** Max nested-model depth. Default 64. */
  maxDepth?: number;
}

/** Context handed to custom converters. */
export interface ConverterContext {
  endian: Endian;
  options: Required<ScribeOptions>;
}

/** A member-level converter: it owns the member's bytes completely (section 11). */
export interface Converter {
  /** Stable converter name used by layout hashing (built-ins carry their .NET type names). */
  name?: string;
  /** Serializes a member value (owns the member's bytes completely). */
  write(writer: WireWriter, value: unknown, ctx: ConverterContext): void;
  /** Deserializes a member value previously written by `write`. */
  read(reader: WireReader, ctx: ConverterContext): unknown;
}

/** Options shared by a field and by array elements. */
export interface TypeOptions {
  type: ScalarType | 'string' | 'bytes' | 'enum' | 'model' | 'union' | 'array' | 'custom';
  endian?: Endian;
  format?: IntFormat;
  lengthPrefix?: LengthPrefix;
  textEncoding?: TextEncoding;
  /** Exact byte/element count with no prefix (string/bytes/arrays at field level). */
  fixedLength?: number;
  /** Nested model definition (for type 'model', and per-case under 'union' via UnionDef). */
  model?: ModelDef;
  /** Union definition (for type 'union'). */
  union?: UnionDef;
  /** Enum definition (for type 'enum'). */
  enumType?: EnumDef;
  /** Element type (for type 'array'). */
  element?: TypeOptions;
  /** Custom converter (for type 'custom'; also usable on scalar/string/bytes fields). */
  converter?: Converter;
  /** Collection flavor for layout hashing: 'array' (default) or 'list' (mirrors the .NET List<T> plan kind; wire bytes are identical). */
  collection?: 'array' | 'list';
}

/** One model member. Members serialize in ascending `order`. */
export interface FieldDef extends TypeOptions {
  name: string;
  order: number;
  /** Bit-field packing: members sharing an order with bitWidth set form one unit. */
  bitOffset?: number;
  bitWidth?: number;
  /** Name of an earlier integral member supplying the byte/element count. */
  countFrom?: string;
  /** Condition grammar: `Member`, `Member == literal`, `Member != literal`. */
  when?: string;
  /** Trailing member that may be absent at end of input (section 10). */
  optional?: boolean;
  /** Zero bytes written (and skipped on read) after this member. */
  padAfter?: number;
  /** Name of a converter registered via registerConverter (mirrors [ScribeConverter("name")]). */
  converterName?: string;
}

/** A serializable model definition (the [ScribeSerializable] class analogue). */
export interface ModelDef {
  name: string;
  fields: FieldDef[];
  defaultEndian?: Endian;
  defaultLengthPrefix?: LengthPrefix;
}

/** A polymorphic union root: VarUInt32 tag + case payload (WIRE-SPEC section 9). */
export interface UnionDef {
  name: string;
  cases: Readonly<Record<number, ModelDef>>;
}

/** Runtime value of a union member. */
export interface UnionValue {
  tag: number;
  value: Record<string, unknown>;
}

/** Runtime context threaded through (de)serialization recursion. */
export interface CodecContext {
  options: Required<ScribeOptions>;
  depth: number;
}

/**
 * Hooks the typed-value codec uses for nested models, supplied by the model
 * engine (keeps the typed codec and the model walker decoupled).
 */
export interface ModelHooks {
  /** Writes a nested model value (supplied by the model engine). */
  writeModel(writer: WireWriter, model: ModelDef, value: Record<string, unknown>, ctx: CodecContext): void;
  /** Reads a nested model value (supplied by the model engine). */
  readModel(reader: WireReader, model: ModelDef, ctx: CodecContext): Record<string, unknown>;
}

/** Resolves a member's effective endianness (member, else model default, else little). */
export function resolveEndian(t: TypeOptions, model: ModelDef): Endian {
  return t.endian ?? model.defaultEndian ?? 'little';
}

/** Resolves a member's effective length prefix (member, else model default, else VarUInt32). */
export function resolvePrefix(t: TypeOptions, model: ModelDef): LengthPrefix {
  return t.lengthPrefix ?? model.defaultLengthPrefix ?? 'varUInt32';
}

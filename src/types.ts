// Shared type definitions for the StreamScribe describe-once model schema.
// Runtime values and defaults (Endian on members, ScribeLengthPrefix resolution)
// follow the .NET attribute semantics (docs/WIRE-SPEC.md).

import { ScribeFormatError } from './errors.js';
import type { WireReader } from './reader.js';
import type { WireWriter } from './writer.js';

/** Byte order for multi-byte members: 'little' (default) or 'big'. */
export type Endian = 'little' | 'big';

/** Length framing for strings, blobs and collections (WIRE-SPEC section 5). */
export type ScribeLengthPrefix = 'varUInt32' | 'u8' | 'u16' | 'u32' | 'none';

/** Text encodings for string members (WIRE-SPEC section 4). */
export type ScribeTextEncoding = 'utf8' | 'ascii' | 'latin1' | 'utf16';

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

/**
 * Builds an {@link EnumDef} from a TypeScript enum (or an `as const`
 * object of the same shape) so `when: 'Mode == Fast'` literals and
 * schema export see the member names. Numeric enums contribute their
 * declared values (reverse mappings are dropped); string enums are
 * encoded by declaration ordinal. Heterogeneous mixes throw.
 */
export function enumDef(
  name: string,
  members: Readonly<Record<string, string | number | bigint>>,
  underlying: ScalarType = 'int32',
): EnumDef {
  const entries = Object.entries(members);
  const numericKey = (k: string): boolean => /^-?\d+$/.test(k);
  const forward = entries.filter(([k, v]) => typeof v === 'number' && !numericKey(k));
  const values: Record<string, number | bigint> = {};
  if (forward.length > 0) {
    for (const [k, v] of forward) values[k] = v as number;
    for (const [k, v] of entries) {
      if (!forward.some(([fk]) => fk === k) && typeof v !== 'string') {
        throw new ScribeFormatError(`enumDef '${name}': heterogeneous enum member '${k}' is not supported.`);
      }
    }
    return { name, underlying, values };
  }
  const stringy = entries.filter(([, v]) => typeof v === 'string' || typeof v === 'bigint');
  if (stringy.length !== entries.length || entries.length === 0) {
    throw new ScribeFormatError(`enumDef '${name}': expected a TypeScript enum or const object with members.`);
  }
  stringy.forEach(([k, v], i) => {
    values[k] = typeof v === 'bigint' ? v : i;
  });
  return { name, underlying, values };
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
export interface ScribeConverter {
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
  lengthPrefix?: ScribeLengthPrefix;
  textEncoding?: ScribeTextEncoding;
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
  converter?: ScribeConverter;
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
export interface ModelDef<D extends ModelDefSpec = any> {
  name: string;
  fields: FieldDef[];
  defaultEndian?: Endian;
  defaultLengthPrefix?: ScribeLengthPrefix;
  /**
   * Phantom row type carried from `defineModel<const D>(...)` (type-level
   * only; never present at runtime). `RowOf<D>` is the inferred row shape
   * used by the typed `serialize`/`deserialize` overloads. The default
   * type argument is `any` (not `ModelDefSpec`) so a plain `ModelDef`
   * annotation accepts every `ModelDef<D>` instantiation: the phantom
   * makes `ModelDef<D>` invariant in `D`, and `ModelDef<ModelDefSpec>`
   * would reject literal models.
   */
  readonly _row?: RowOf<D>;
}

/** A polymorphic union root: VarUInt32 tag + case payload (WIRE-SPEC section 9). */
export interface UnionDef<D extends UnionDefSpec = any> {
  name: string;
  cases: Readonly<Record<number, ModelDef>>;
  /**
   * Phantom discriminated value type carried from
   * `defineUnion<const D>(...)` (type-level only; never present at
   * runtime). See {@link UnionValueOf}.
   */
  readonly _value?: UnionValueOf<D>;
}

/** Runtime value of a union member. */
export interface UnionValue {
  tag: number;
  value: Record<string, unknown>;
}

/** Canonical row form of a `datetimeoffset` member. */
export interface ScribeDateTimeOffset {
  /** .NET ticks (100ns units since 0001-01-01), as a bigint. */
  ticks: bigint;
  /** Offset from UTC in minutes. */
  offsetMinutes: number;
}

/**
 * Member options as written in a model literal (the spec shape
 * `defineModel<const D>(...)` infers from). Identical to
 * {@link TypeOptions} except nested `model`/`element` are specs, so
 * {@link RowOf} can recurse into nested models.
 */
export interface TypeOptionsSpec {
  type: TypeOptions['type'];
  endian?: Endian;
  format?: IntFormat;
  lengthPrefix?: ScribeLengthPrefix;
  textEncoding?: ScribeTextEncoding;
  /** Exact byte/element count with no prefix (string/bytes/arrays at field level). */
  fixedLength?: number;
  /** Nested model spec (for type 'model'). */
  model?: ModelDefSpec;
  /** Union definition (for type 'union'). */
  union?: UnionDef;
  /** Enum definition (for type 'enum'). */
  enumType?: EnumDef;
  /** Element type spec (for type 'array'). */
  element?: TypeOptionsSpec;
  /** Custom converter (for type 'custom'; also usable on scalar/string/bytes fields). */
  converter?: ScribeConverter;
  /** Collection flavor for layout hashing: 'array' (default) or 'list'. */
  collection?: 'array' | 'list';
}

/** One model member as written in a model literal (see {@link TypeOptionsSpec}). */
export interface FieldDefSpec extends TypeOptionsSpec {
  name: string;
  order: number;
  bitOffset?: number;
  bitWidth?: number;
  countFrom?: string;
  when?: string;
  optional?: boolean;
  padAfter?: number;
  converterName?: string;
}

/** A model definition as written in a literal passed to `defineModel`. */
export interface ModelDefSpec {
  name: string;
  readonly fields: readonly FieldDefSpec[];
  defaultEndian?: Endian;
  defaultLengthPrefix?: ScribeLengthPrefix;
}

/** Canonical row value of a scalar wire type (the form `deserialize` produces). */
export type ScalarRowValue<T> =
  T extends 'bool' ? boolean
  : T extends 'byte' | 'sbyte' | 'int16' | 'uint16' | 'int32' | 'uint32' | 'float16' | 'float32' | 'float64' ? number
  : T extends 'int64' | 'uint64' | 'timespan' ? bigint
  : T extends 'char' | 'guid' | 'decimal' | 'string' ? string
  : T extends 'bytes' ? Uint8Array
  : T extends 'datetime' ? Date
  : T extends 'datetimeoffset' ? ScribeDateTimeOffset
  : unknown;

/** Canonical row value of one member spec; recurses for arrays and nested models. */
export type RowValueOf<O> =
  O extends { type: 'model'; model: infer M }
    ? M extends { readonly _row: infer R } ? NonNullable<R>
    : M extends ModelDefSpec ? RowOf<M>
    : Record<string, unknown>
  : O extends { type: 'union'; union: infer U }
    ? U extends { readonly _value: infer V } ? NonNullable<V>
    : UnionValue
  : O extends { type: 'union' } ? UnionValue
  : O extends { type: 'array'; element: infer E } ? RowValueOf<E>[]
  : O extends { type: 'enum' } ? number | bigint
  : O extends { type: infer T } ? ScalarRowValue<T>
  : unknown;

/** A union definition as written in a literal passed to `defineUnion`. */
export interface UnionDefSpec {
  name: string;
  readonly cases: Readonly<Record<number, ModelDefSpec>>;
}

/** The row carried by one union case spec (via its phantom row type when present). */
type UnionCaseRow<C> = C extends { readonly _row: infer R } ? NonNullable<R>
  : C extends ModelDefSpec ? RowOf<C>
  : Record<string, unknown>;

/**
 * The discriminated union-value type inferred from a `defineUnion`
 * literal: one `{ tag, value }` shape per case, so `switch (v.tag)`
 * narrows `v.value` to that case's row. Accepts either the spec
 * literal (`UnionValueOf<typeof shapeSpec>`) or the validated
 * definition (`UnionValueOf<typeof shape>` — resolved through the
 * `_value` phantom). Falls back to plain {@link UnionValue} for
 * non-literal definitions.
 */
export type UnionValueOf<D> =
  '_value' extends keyof D ? NonNullable<D['_value']>
  : D extends UnionDefSpec
    ? string extends keyof D['cases'] ? UnionValue
    : {
        [K in keyof D['cases']]: {
          tag: K extends `${infer N extends number}` ? N : K;
          value: UnionCaseRow<D['cases'][K]>;
        };
      }[keyof D['cases']]
    : UnionValue;

/** True when a member may be absent from a row (trailing `optional`, or `when`-gated). */
type FieldIsOptional<F> = F extends { optional: true } ? true : F extends { when: string } ? true : false;

/**
 * The typed row shape inferred from a `defineModel` literal: one
 * property per member, named by the member's `name`, valued by its
 * canonical row form ({@link RowValueOf}). `optional`/`when` members
 * are optional properties (readers still fill their type defaults, so
 * they are present after `deserialize`). Writers must still supply
 * `optional` members — absence is a read-side tolerance for bytes
 * written by older schemas; a `when` member may be omitted only when
 * its condition is false. Accepts either the spec
 * literal or the validated definition (`RowOf<typeof player>` —
 * resolved through the `_row` phantom). Falls back to
 * `Record<string, unknown>` for non-literal specs.
 */
export type RowOf<D> =
  '_row' extends keyof D ? NonNullable<D['_row']>
  : D extends ModelDefSpec
    ? string extends D['fields'][number]['name'] ? Record<string, unknown>
    : {
        [F in D['fields'][number] as F extends { name: infer N extends string }
          ? (FieldIsOptional<F> extends true ? never : N)
          : never]: RowValueOf<F>;
      } & {
        [F in D['fields'][number] as F extends { name: infer N extends string }
          ? (FieldIsOptional<F> extends true ? N : never)
          : never]?: RowValueOf<F>;
      }
    : Record<string, unknown>;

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
export function resolvePrefix(t: TypeOptions, model: ModelDef): ScribeLengthPrefix {
  return t.lengthPrefix ?? model.defaultLengthPrefix ?? 'varUInt32';
}

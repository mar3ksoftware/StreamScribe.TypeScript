// Polymorphic unions (WIRE-SPEC section 9): VarUInt32 tag + case payload.
// Serialize and deserialize through the union root, never a case type.

import { DEFAULT_MAX_ARRAY_LENGTH, ScribeFormatError } from './errors.js';
import { readModel, writeModel } from './model.js';
import { resolveOptions } from './options.js';
import type {
  ScribeOptions,
  UnionDef,
  UnionDefSpec,
  UnionValue,
  UnionValueOf,
} from './types.js';
import { WireReader } from './reader.js';
import { WireWriter } from './writer.js';

/**
 * Validates a union root definition and returns it ready for
 * `serializeUnion`/`deserializeUnion`. The const-generic overload
 * carries the discriminated value type ({@link UnionValueOf}) so case
 * payloads are checked per tag at compile time; the plain overload
 * keeps pre-3.3.1 call sites working unchanged.
 */
export function defineUnion<const D extends UnionDefSpec>(def: D): UnionDef<D>;
export function defineUnion(def: UnionDef): UnionDef;
export function defineUnion(def: UnionDefSpec): UnionDef {
  if (!def || typeof def !== 'object' || !def.cases || typeof def.cases !== 'object') {
    throw new ScribeFormatError('defineUnion expects { name, cases: { <tag>: model, ... } }.');
  }
  if (Object.keys(def.cases).length === 0) {
    throw new ScribeFormatError(`Union '${def.name}' has no cases.`);
  }
  return def as unknown as UnionDef;
}

/** Serializes a union value ({ tag, value }) against a UnionDef. */
export function serializeUnion<D extends UnionDefSpec>(
  union: UnionDef<D>,
  value: UnionValueOf<D>,
  options?: ScribeOptions,
): Uint8Array;
export function serializeUnion(union: UnionDef<UnionDefSpec>, value: UnionValue, options?: ScribeOptions): Uint8Array;
export function serializeUnion(union: UnionDef, value: UnionValue, options?: ScribeOptions): Uint8Array {
  const writer = new WireWriter();
  const caseModel = union.cases[value.tag];
  if (!caseModel) throw new ScribeFormatError(`Unknown union tag ${value.tag} for union '${union.name}'.`);
  writer.writeVarUInt32(value.tag);
  writeModel(writer, caseModel, value.value, { options: resolveOptions(options), depth: 1 });
  return writer.toBytes();
}

/** Deserializes a union value against a UnionDef; returns { tag, value }. */
export function deserializeUnion<D extends UnionDefSpec>(
  union: UnionDef<D>,
  bytes: Uint8Array,
  options?: ScribeOptions,
): UnionValueOf<D>;
export function deserializeUnion<T = UnionValue>(union: UnionDef, bytes: Uint8Array, options?: ScribeOptions): T;
export function deserializeUnion(union: UnionDef, bytes: Uint8Array, options?: ScribeOptions): UnionValue {
  const reader = new WireReader(bytes, options?.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH);
  const tag = reader.readVarUInt32();
  const caseModel = union.cases[tag];
  if (!caseModel) throw new ScribeFormatError(`Unknown union tag ${tag} for union '${union.name}'.`);
  const value = readModel(reader, caseModel, { options: resolveOptions(options), depth: 1 });
  return { tag, value };
}

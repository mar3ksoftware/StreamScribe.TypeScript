// Polymorphic unions (WIRE-SPEC section 9): VarUInt32 tag + case payload.
// Serialize and deserialize through the union root, never a case type.

import { DEFAULT_MAX_ARRAY_LENGTH, ScribeFormatError } from './errors.js';
import { readModel, writeModel } from './model.js';
import { resolveOptions } from './options.js';
import type { ScribeOptions, UnionDef, UnionValue } from './types.js';
import { WireReader } from './reader.js';
import { WireWriter } from './writer.js';

/** Serializes a union value ({ tag, value }) against a UnionDef. */
export function serializeUnion(union: UnionDef, value: UnionValue, options?: ScribeOptions): Uint8Array {
  const writer = new WireWriter();
  const caseModel = union.cases[value.tag];
  if (!caseModel) throw new ScribeFormatError(`Unknown union tag ${value.tag} for union '${union.name}'.`);
  writer.writeVarUInt32(value.tag);
  writeModel(writer, caseModel, value.value, { options: resolveOptions(options), depth: 1 });
  return writer.toBytes();
}

/** Deserializes a union value against a UnionDef; returns { tag, value }. */
export function deserializeUnion<T = UnionValue>(union: UnionDef, bytes: Uint8Array, options?: ScribeOptions): T {
  const reader = new WireReader(bytes, options?.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH);
  const tag = reader.readVarUInt32();
  const caseModel = union.cases[tag];
  if (!caseModel) throw new ScribeFormatError(`Unknown union tag ${tag} for union '${union.name}'.`);
  const value = readModel(reader, caseModel, { options: resolveOptions(options), depth: 1 });
  return { tag, value } as T;
}

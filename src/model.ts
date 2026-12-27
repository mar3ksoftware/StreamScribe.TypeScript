// Model definitions and the serialize/deserialize walk (WIRE-SPEC
// sections 1, 6, 8, 10, 12): fields in ascending order, bit groups,
// When-gated members, trailing Optionals, PadAfter, depth/length caps.

import { DEFAULT_MAX_ARRAY_LENGTH, ScribeFormatError } from './errors.js';
import { readBitGroup, validateBitField, writeBitGroup } from './bitfields.js';
import { resolveOptions } from './options.js';
import { defaultValueFor } from './primitives.js';
import { evaluateWhen, getWhen } from './when.js';
import { readTyped, writeTyped, type TypedEnv } from './typed.js';
import { resolveEndian, resolvePrefix } from './types.js';
import type {
  CodecContext,
  FieldDef,
  ModelDef,
  ModelDefSpec,
  ModelHooks,
  RowOf,
  ScribeOptions,
  TypeOptions,
} from './types.js';
import { WireReader } from './reader.js';
import type { MutableStream } from './stream.js';
import { WireWriter } from './writer.js';

function sortFields(fields: readonly FieldDef[]): FieldDef[] {
  return [...fields].sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return (a.bitOffset ?? 0) - (b.bitOffset ?? 0);
  });
}

function groupFields(fields: readonly FieldDef[]): FieldDef[][] {
  const groups: FieldDef[][] = [];
  for (const field of fields) {
    const last = groups[groups.length - 1];
    if (last && last[0].order === field.order && field.bitWidth !== undefined) {
      last.push(field);
    } else {
      groups.push([field]);
    }
  }
  return groups;
}

/**
 * Validates a model definition (member order, bit groups, When sources and
 * type-specific requirements), sorts its fields, and returns the definition
 * to pass to serialize/deserialize. Light-weight plain definitions without
 * `defineModel` also work; this mainly fails fast on model mistakes.
 *
 * The const-generic overload infers the row type from the literal
 * (`ModelDef<D>`), so `serialize`/`deserialize` check row shapes at
 * compile time ({@link RowOf}); the plain overload keeps pre-3.3.1
 * call sites working unchanged.
 */
export function defineModel<const D extends ModelDefSpec>(def: D): ModelDef<D>;
export function defineModel(def: ModelDef): ModelDef;
export function defineModel(def: ModelDef): ModelDef {
  const model = def as unknown as ModelDef;
  if (!model || typeof model !== 'object' || !Array.isArray(model.fields)) {
    throw new ScribeFormatError('defineModel expects { name, fields: [...] }.');
  }
  const fields = sortFields(model.fields);
  const names = new Set<string>();
  for (const field of fields) {
    if (names.has(field.name)) {
      throw new ScribeFormatError(`Duplicate member name '${field.name}' in model '${model.name}'.`);
    }
    names.add(field.name);
    validateTypeReady(field, model.name);
    if (field.when !== undefined) {
      const condition = getWhen(field, { ...model, fields });
      const source = fields.find((f) => f.name === condition.source)!;
      if (source.order >= field.order) {
        throw new ScribeFormatError(
          `When on member '${field.name}' refers to '${condition.source}', which must have a lower order.`,
        );
      }
    }
  }
  for (const group of groupFields(fields)) {
    const orders = group[0].order;
    if (group.length > 1) {
      for (const field of group) {
        if (field.bitWidth === undefined) {
          throw new ScribeFormatError(
            `Order ${orders} in model '${model.name}' mixes bit fields with whole members.`,
          );
        }
        validateBitField(field, model.name);
      }
      const endian = resolveEndian(group[0], def);
      for (const field of group) {
        if (resolveEndian(field, def) !== endian) {
          throw new ScribeFormatError(`Bit group at order ${orders} in model '${model.name}' mixes endiannesses.`);
        }
      }
    } else if (group[0].bitWidth !== undefined) {
      validateBitField(group[0], model.name);
    }
  }
  // duplicate whole-member orders
  const seenOrders = new Set<number>();
  for (const group of groupFields(fields)) {
    if (group.length > 1 || group[0].bitWidth !== undefined) continue;
    if (seenOrders.has(group[0].order)) {
      throw new ScribeFormatError(`Duplicate order ${group[0].order} in model '${model.name}'.`);
    }
    seenOrders.add(group[0].order);
  }
  return { ...model, fields };
}

function validateTypeReady(t: TypeOptions, label: string): void {
  switch (t.type) {
    case 'model':
      if (!t.model) throw new ScribeFormatError(`${label}: type 'model' needs a model definition.`);
      break;
    case 'union':
      if (!t.union) throw new ScribeFormatError(`${label}: type 'union' needs a union definition.`);
      break;
    case 'enum':
      if (!t.enumType) throw new ScribeFormatError(`${label}: type 'enum' needs an enumType.`);
      break;
    case 'array':
      if (!t.element) throw new ScribeFormatError(`${label}: type 'array' needs an element type.`);
      validateTypeReady(t.element, label + '[]');
      break;
    case 'custom':
      if (!t.converter && !(t as FieldDef).converterName) throw new ScribeFormatError(`${label}: type 'custom' needs a converter.`);
      break;
    default:
      break;
  }
}

function writeField(
  writer: WireWriter,
  field: FieldDef,
  value: Record<string, unknown>,
  model: ModelDef,
  ctx: CodecContext,
): void {
  if (field.when !== undefined && !evaluateWhen(getWhen(field, model), value)) {
    return;
  }
  const env: TypedEnv = {
    endian: resolveEndian(field, model),
    prefix: resolvePrefix(field, model),
  };
  writeTyped(writer, field, value[field.name], env, ctx, value, field, hooks);
  if ((field.padAfter ?? 0) > 0) writer.writePadding(field.padAfter!);
}

/** Writes a whole model value to a writer (depth-checked against the codec context). Most callers want `serialize` or `writeObject`. */
export function writeModel(writer: WireWriter, model: ModelDef, value: Record<string, unknown>, ctx: CodecContext): void {
  if (ctx.depth > ctx.options.maxDepth) {
    throw new ScribeFormatError(`Model '${model.name}' exceeds the maximum nesting depth of ${ctx.options.maxDepth}.`);
  }
  for (const group of groupFields(sortFields(model.fields))) {
    if (group.length > 1 || group[0].bitWidth !== undefined) {
      writeBitGroup(writer, group, value, model);
    } else {
      writeField(writer, group[0], value, model, ctx);
    }
  }
}

/**
 * Serializes a value directly into an existing writer/stream instead of
 * allocating bytes — the analogue of .NET's `ScribeStreamExtensions.WriteObject`.
 * Works with a plain `WireWriter` (append) or a `MutableStream` (cursor-based).
 */
export function writeObject(
  writer: WireWriter | MutableStream,
  model: ModelDef,
  value: object,
  options?: ScribeOptions,
): void {
  writeModel(writer as unknown as WireWriter, model, value as Record<string, unknown>, {
    options: resolveOptions(options),
    depth: 0,
  });
}

/** Serializes a value against a model definition to wire bytes. */
export function serialize<D extends ModelDefSpec>(
  model: ModelDef<D>,
  value: RowOf<D>,
  options?: ScribeOptions,
): Uint8Array;
export function serialize(
  model: ModelDef<ModelDefSpec>,
  value: object,
  options?: ScribeOptions,
): Uint8Array;
export function serialize(
  model: ModelDef,
  value: object,
  options?: ScribeOptions,
): Uint8Array {
  const writer = new WireWriter();
  writeObject(writer, model, value, options);
  return writer.toBytes();
}

/**
 * Exact wire size of a value under a model, in bytes (the analogue of .NET's
 * `ScribeSerializer.GetSerializedSize`). Note: unlike the .NET counting pass
 * this serializes into a scratch buffer and measures it, so it allocates the
 * payload once.
 */
export function serializedSize<D extends ModelDefSpec>(
  model: ModelDef<D>,
  value: RowOf<D>,
  options?: ScribeOptions,
): number;
export function serializedSize(model: ModelDef<ModelDefSpec>, value: object, options?: ScribeOptions): number;
export function serializedSize(model: ModelDef, value: object, options?: ScribeOptions): number {
  return serialize(model, value, options).length;
}

/** Reads a whole model value from a reader (depth-checked). Most callers want `deserialize` or `readObject`. */
export function readModel(reader: WireReader, model: ModelDef, ctx: CodecContext): Record<string, unknown> {
  if (ctx.depth > ctx.options.maxDepth) {
    throw new ScribeFormatError(`Model '${model.name}' exceeds the maximum nesting depth of ${ctx.options.maxDepth}.`);
  }
  const obj: Record<string, unknown> = {};
  const groups = groupFields(sortFields(model.fields));
  outer: for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    if (group.length > 1 || group[0].bitWidth !== undefined) {
      readBitGroup(reader, group, model, obj);
      continue;
    }
    const field = group[0];
    if (field.when !== undefined && !evaluateWhen(getWhen(field, model), obj)) {
      obj[field.name] = defaultValueFor(field);
      continue;
    }
    if (field.optional && reader.atEnd) {
      // Trailing optionals are absent: fill defaults for this and all later members.
      for (let gj = gi; gj < groups.length; gj++) {
        for (const rest of groups[gj]) obj[rest.name] = defaultValueFor(rest);
      }
      break outer;
    }
    const env: TypedEnv = {
      endian: resolveEndian(field, model),
      prefix: resolvePrefix(field, model),
    };
    obj[field.name] = readTyped(reader, field, env, ctx, obj, field, hooks);
    if ((field.padAfter ?? 0) > 0) reader.skip(field.padAfter!);
  }
  return obj;
}

/** Deserializes wire bytes against a model definition. Throws on trailing-data-checked models by the caller. */
export function deserialize<D extends ModelDefSpec>(
  model: ModelDef<D>,
  bytes: Uint8Array,
  options?: ScribeOptions,
): RowOf<D>;
export function deserialize<T = Record<string, unknown>>(
  model: ModelDef,
  bytes: Uint8Array,
  options?: ScribeOptions,
): T;
export function deserialize(
  model: ModelDef,
  bytes: Uint8Array,
  options?: ScribeOptions,
): unknown {
  const reader = new WireReader(bytes, options?.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH);
  return readObject(reader, model, options);
}

/**
 * Deserializes a value from an existing reader/stream at its current cursor —
 * the analogue of .NET's `ScribeStreamExtensions.ReadObject`. Length caps are
 * the reader's own (see `WireReader`'s constructor); `options` carries the
 * depth/model limits for the walk.
 */
export function readObject<D extends ModelDefSpec>(
  reader: WireReader | MutableStream,
  model: ModelDef<D>,
  options?: ScribeOptions,
): RowOf<D>;
export function readObject<T = Record<string, unknown>>(
  reader: WireReader | MutableStream,
  model: ModelDef,
  options?: ScribeOptions,
): T;
export function readObject(
  reader: WireReader | MutableStream,
  model: ModelDef,
  options?: ScribeOptions,
): unknown {
  const value = readModel(reader as unknown as WireReader, model, { options: resolveOptions(options), depth: 0 });
  return value;
}

const hooks: ModelHooks = {
  writeModel: (writer, model, value, ctx) => writeModel(writer, model, value, ctx),
  readModel: (reader, model, ctx) => readModel(reader, model, ctx),
};

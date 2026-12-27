// Typed-value codec: strings/blobs framing, collections, nested models,
// unions and custom converters (WIRE-SPEC sections 4-5, 7, 9, 11). Nested
// model traversal is delegated back to the model engine via ModelHooks.

import { resolveNamedConverter } from './converters.js';
import { ScribeFormatError } from './errors.js';
import { decodeFixedText, decodeText, encodeText } from './text.js';
import { readPrimitive, writePrimitive } from './primitives.js';
import type {
  CodecContext,
  Endian,
  FieldDef,
  ScribeLengthPrefix,
  ModelHooks,
  TypeOptions,
  UnionValue,
} from './types.js';
import type { WireReader } from './reader.js';
import type { WireWriter } from './writer.js';

function asUint8Array(value: unknown, label: string): Uint8Array {
  if (value === null || value === undefined) return new Uint8Array(0);
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  throw new ScribeFormatError(`${label} expects a Uint8Array, got ${typeof value}.`);
}

/** Defaults a member inherits when it does not specify its own: byte order and string/bytes/collection length prefix. */
export interface TypedEnv {
  endian: Endian;
  prefix: ScribeLengthPrefix;
}

/**
 * Writes one typed value (scalar, string, bytes, array, model, union, or
 * custom-converted) according to its type options. Internal workhorse
 * behind model serialization; most callers want `serialize` instead.
 */
export function writeTyped(
  writer: WireWriter,
  t: TypeOptions,
  value: unknown,
  env: TypedEnv,
  ctx: CodecContext,
  owner: Record<string, unknown> | undefined,
  field: FieldDef | undefined,
  hooks: ModelHooks,
): void {
  const endian = t.endian ?? env.endian;
  const label = field ? `member '${field.name}'` : 'element';

  const converter =
    t.converter ??
    (field?.converterName !== undefined
      ? resolveNamedConverter(field.converterName, t.type, field.name)
      : undefined);
  if (converter) {
    converter.write(writer, value, { endian, options: ctx.options });
    return;
  }

  switch (t.type) {
    case 'string': {
      const payload = encodeText(value === null || value === undefined ? '' : String(value), t.textEncoding ?? 'utf8', endian);
      writeFramedPayload(writer, payload, t, env, endian, owner, field, label);
      return;
    }
    case 'bytes': {
      const payload = asUint8Array(value, label);
      writeFramedPayload(writer, payload, t, env, endian, owner, field, label);
      return;
    }
    case 'array': {
      const arr = value === null || value === undefined ? [] : value;
      if (!Array.isArray(arr)) {
        throw new ScribeFormatError(`${label} expects an array, got ${typeof arr}.`);
      }
      const element = t.element!;
      const effectivePrefix = t.lengthPrefix ?? env.prefix;
      if (field && (field.fixedLength ?? 0) > 0) {
        if (arr.length !== field.fixedLength) {
          throw new ScribeFormatError(`${label} expects exactly ${field.fixedLength} elements but has ${arr.length}.`);
        }
      } else if (field && field.countFrom !== undefined) {
        const expected = Number(owner?.[field.countFrom]);
        if (expected !== arr.length) {
          throw new ScribeFormatError(`${label} CountFrom '${field.countFrom}' is ${expected} but the array has ${arr.length} element(s).`);
        }
      } else {
        writer.writeLengthPrefix(arr.length, effectivePrefix, endian);
      }
      const elemEnv: TypedEnv = { endian, prefix: effectivePrefix };
      for (const item of arr) {
        writeTyped(writer, element, item, elemEnv, ctx, undefined, undefined, hooks);
      }
      return;
    }
    case 'model': {
      if (value === null || typeof value !== 'object') {
        throw new ScribeFormatError(`${label} expects a nested model object.`);
      }
      hooks.writeModel(writer, t.model!, value as Record<string, unknown>, { options: ctx.options, depth: ctx.depth + 1 });
      return;
    }
    case 'union': {
      const wrapped = value as UnionValue;
      if (!wrapped || typeof wrapped !== 'object' || typeof wrapped.tag !== 'number') {
        throw new ScribeFormatError(`${label} expects a union value { tag, value }.`);
      }
      const caseModel = t.union!.cases[wrapped.tag];
      if (!caseModel) {
        throw new ScribeFormatError(`${label}: unknown union tag ${wrapped.tag} for union '${t.union!.name}'.`);
      }
      writer.writeVarUInt32(wrapped.tag);
      hooks.writeModel(writer, caseModel, wrapped.value, { options: ctx.options, depth: ctx.depth + 1 });
      return;
    }
    case 'custom':
      throw new ScribeFormatError(`${label}: type 'custom' needs a converter.`);
    default:
      writePrimitive(writer, t, value, endian);
      return;
  }
}

function writeFramedPayload(
  writer: WireWriter,
  payload: Uint8Array,
  t: TypeOptions,
  env: TypedEnv,
  endian: Endian,
  owner: Record<string, unknown> | undefined,
  field: FieldDef | undefined,
  label: string,
): void {
  if (field && (field.fixedLength ?? 0) > 0) {
    writer.writeFixedBytes(payload, field.fixedLength!);
    return;
  }
  if (field && field.countFrom !== undefined) {
    const expected = Number(owner?.[field.countFrom]);
    if (expected !== payload.length) {
      throw new ScribeFormatError(`${label} CountFrom '${field.countFrom}' is ${expected} but the payload has ${payload.length} byte(s).`);
    }
    writer.writeBytes(payload);
    return;
  }
  const prefix = t.lengthPrefix ?? env.prefix;
  writer.writeLengthPrefix(payload.length, prefix, endian);
  writer.writeBytes(payload);
}

/**
 * Reads one typed value written by `writeTyped`. Internal workhorse behind
 * model deserialization; most callers want `deserialize` instead.
 */
export function readTyped(
  reader: WireReader,
  t: TypeOptions,
  env: TypedEnv,
  ctx: CodecContext,
  owner: Record<string, unknown> | undefined,
  field: FieldDef | undefined,
  hooks: ModelHooks,
): unknown {
  const endian = t.endian ?? env.endian;
  const label = field ? `member '${field.name}'` : 'element';

  const converter =
    t.converter ??
    (field?.converterName !== undefined
      ? resolveNamedConverter(field.converterName, t.type, field.name)
      : undefined);
  if (converter) {
    return converter.read(reader, { endian, options: ctx.options });
  }

  switch (t.type) {
    case 'string': {
      if (field && (field.fixedLength ?? 0) > 0) {
        reader.checkLength(field.fixedLength!);
        return decodeFixedText(reader.readFixedBytes(field.fixedLength!), t.textEncoding ?? 'utf8', endian);
      }
      const count = readCount(reader, t, env, endian, owner, field, label);
      return decodeText(reader.readBytesExact(count), t.textEncoding ?? 'utf8', endian);
    }
    case 'bytes': {
      if (field && (field.fixedLength ?? 0) > 0) {
        reader.checkLength(field.fixedLength!);
        return reader.readFixedBytes(field.fixedLength!);
      }
      const count = readCount(reader, t, env, endian, owner, field, label);
      return reader.readBytesExact(count);
    }
    case 'array': {
      const element = t.element!;
      const effectivePrefix = t.lengthPrefix ?? env.prefix;
      let count: number;
      if (field && (field.fixedLength ?? 0) > 0) {
        count = reader.checkLength(field.fixedLength!);
      } else if (field && field.countFrom !== undefined) {
        count = reader.checkLength(Number(owner?.[field.countFrom]));
      } else {
        count = reader.readLengthPrefix(effectivePrefix, endian);
      }
      const elemEnv: TypedEnv = { endian, prefix: effectivePrefix };
      const out: unknown[] = [];
      for (let i = 0; i < count; i++) {
        out.push(readTyped(reader, element, elemEnv, ctx, undefined, undefined, hooks));
      }
      return out;
    }
    case 'model':
      return hooks.readModel(reader, t.model!, { options: ctx.options, depth: ctx.depth + 1 });
    case 'union': {
      const tag = reader.readVarUInt32();
      const caseModel = t.union!.cases[tag];
      if (!caseModel) {
        throw new ScribeFormatError(`Unknown union tag ${tag} for union '${t.union!.name}'.`);
      }
      const value = hooks.readModel(reader, caseModel, { options: ctx.options, depth: ctx.depth + 1 });
      return { tag, value } as UnionValue;
    }
    case 'custom':
      throw new ScribeFormatError(`${label}: type 'custom' needs a converter.`);
    default:
      return readPrimitive(reader, t, endian);
  }
}

function readCount(
  reader: WireReader,
  t: TypeOptions,
  env: TypedEnv,
  endian: Endian,
  owner: Record<string, unknown> | undefined,
  field: FieldDef | undefined,
  label: string,
): number {
  if (field && field.countFrom !== undefined) {
    const count = Number(owner?.[field.countFrom]);
    if (!Number.isInteger(count) || count < 0) {
      throw new ScribeFormatError(`${label} CountFrom '${field.countFrom}' is not a valid count (${String(owner?.[field.countFrom])}).`);
    }
    return reader.checkLength(count);
  }
  const prefix = t.lengthPrefix ?? env.prefix;
  if (prefix === 'none') {
    throw new ScribeFormatError(`${label} uses ScribeLengthPrefix.None without FixedLength/CountFrom; its length cannot be framed.`);
  }
  return reader.readLengthPrefix(prefix, endian);
}

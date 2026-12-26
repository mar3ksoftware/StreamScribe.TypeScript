// JSON projection of models (mirrors ScribeJson in .NET): member names
// become property names in declaration order; when-gated members are
// omitted when false; optional members are omitted when equal to the
// type default and default when absent; unknown/read-missing properties
// are lenient (JSON is self-describing). Unions are
// {"tag": "<CaseName>", "value": {...}}; byte[] is base64; enums are
// numbers; guid/datetime/timespan/datetimeoffset/char are strings;
// non-finite floats and converter members throw ScribeFormatError.
// 64-bit integers/decimals cross as JSON numbers, so values beyond the
// safe-integer range throw on write rather than silently lose precision.

import { ScribeFormatError } from './errors.js';
import { guidFromBytes, guidToBytes } from './guid.js';
import { defaultValueFor, underlyingOf } from './primitives.js';
import type { FieldDef, ModelDef, TypeOptions, UnionDef } from './types.js';
import { evaluateWhen, getWhen } from './when.js';

const EPOCH_MS_AT_YEAR_1 = 62135596800000;

function sortedFields(model: ModelDef): FieldDef[] {
  return [...model.fields].sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return (a.bitOffset ?? 0) - (b.bitOffset ?? 0);
  });
}

function shortName(fullName: string): string {
  const dot = fullName.lastIndexOf('.');
  return dot >= 0 ? fullName.slice(dot + 1) : fullName;
}

function throwIfConverter(t: TypeOptions, field: FieldDef | undefined, label: string): void {
  if (t.converter || field?.converterName !== undefined || t.type === 'custom') {
    throw new ScribeFormatError(`Member '${label}' uses a converter, which JSON serialization does not support.`);
  }
}

function nullMember(label: string): ScribeFormatError {
  return new ScribeFormatError(`Member '${label}' is null.`);
}

function isDefaultValue(value: unknown, t: TypeOptions): boolean {
  const fallback = defaultValueFor(t);
  if (value === null || value === undefined) return fallback === null || fallback === undefined;
  if (t.type === 'bytes') {
    const bytes = value instanceof Uint8Array ? value : Uint8Array.from(value as number[]);
    return bytes.length === 0;
  }
  if (t.type === 'array') return Array.isArray(value) && value.length === 0;
  if (t.type === 'datetime') {
    return value instanceof Date && value.getTime() === (fallback as Date).getTime();
  }
  if (t.type === 'datetimeoffset') {
    const v = value as { ticks: bigint | number; offsetMinutes: number };
    const f = fallback as { ticks: bigint; offsetMinutes: number };
    return v && BigInt(v.ticks) === f.ticks && v.offsetMinutes === f.offsetMinutes;
  }
  return value === fallback;
}

// ---------------------------------------------------------------------------
// Scalar conversions to/from JSON shapes
// ---------------------------------------------------------------------------

function writeScalarJson(t: TypeOptions, value: unknown, label: string): unknown {
  const scalar = underlyingOf(t);
  const v = value === undefined ? defaultValueFor(t) : value;
  if (v === null) throw nullMember(label);

  switch (scalar) {
    case 'bool':
      if (typeof v !== 'boolean') throw new ScribeFormatError(`Member '${label}' must be a boolean.`);
      return v;
    case 'byte':
    case 'sbyte':
    case 'int16':
    case 'uint16':
    case 'int32':
    case 'uint32':
      if (typeof v === 'bigint') {
        if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) {
          throw new ScribeFormatError(`Member '${label}' exceeds the safe integer range for JSON.`);
        }
        return Number(v);
      }
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new ScribeFormatError(`Member '${label}' must be a finite number.`);
      }
      return v;
    case 'int64':
    case 'uint64': {
      const b = typeof v === 'bigint' ? v : typeof v === 'number' && Number.isInteger(v) ? BigInt(v) : null;
      if (b === null) throw new ScribeFormatError(`Member '${label}' must be an integer.`);
      if (b > BigInt(Number.MAX_SAFE_INTEGER) || b < BigInt(Number.MIN_SAFE_INTEGER)) {
        throw new ScribeFormatError(`Member '${label}' exceeds the safe integer range for JSON.`);
      }
      return Number(b);
    }
    case 'float16':
    case 'float32':
    case 'float64': {
      const n = Number(v);
      if (!Number.isFinite(n)) {
        throw new ScribeFormatError(`Member '${label}' has a non-finite floating-point value, which JSON cannot represent.`);
      }
      return n;
    }
    case 'char': {
      const s = typeof v === 'string' ? v : String.fromCharCode(Number(v) & 0xffff);
      if (s.length !== 1) throw new ScribeFormatError(`Member '${label}' must be a single-character string.`);
      return s;
    }
    case 'guid':
      return guidFromBytes(guidToBytes(String(v)));
    case 'datetime': {
      const d = v instanceof Date ? v : new Date(Number(v));
      if (Number.isNaN(d.getTime())) throw new ScribeFormatError(`Member '${label}' must be a Date.`);
      return d.toISOString();
    }
    case 'timespan':
      return formatTimeSpan(typeof v === 'bigint' ? v : BigInt(Math.trunc(Number(v))));
    case 'datetimeoffset': {
      const o = v as { ticks: bigint | number; offsetMinutes: number };
      if (!o || typeof o !== 'object') {
        throw new ScribeFormatError(`Member '${label}' must be a { ticks, offsetMinutes } value.`);
      }
      return formatDateTimeOffset(BigInt(o.ticks), o.offsetMinutes);
    }
    case 'decimal': {
      const n = Number(String(v));
      if (!Number.isFinite(n)) throw new ScribeFormatError(`Member '${label}' must be a finite decimal.`);
      return n;
    }
    default:
      throw new ScribeFormatError(`Member '${label}' has unsupported type '${scalar}'.`);
  }
}

function readScalarJson(t: TypeOptions, json: unknown, label: string): unknown {
  const scalar = underlyingOf(t);
  switch (scalar) {
    case 'bool':
      if (typeof json !== 'boolean') throw new ScribeFormatError(`Member '${label}' must be a JSON boolean.`);
      return json;
    case 'int64':
    case 'uint64':
    case 'timespan':
      if (scalar === 'timespan') {
        if (typeof json !== 'string') throw new ScribeFormatError(`Member '${label}' must be a TimeSpan string.`);
        return parseTimeSpan(json, label);
      }
      if (typeof json !== 'number' || !Number.isInteger(json)) {
        throw new ScribeFormatError(`Member '${label}' must be an integer.`);
      }
      return BigInt(json);
    case 'byte':
    case 'sbyte':
    case 'int16':
    case 'uint16':
    case 'int32':
    case 'uint32':
      if (typeof json !== 'number' || !Number.isInteger(json)) {
        throw new ScribeFormatError(`Member '${label}' must be an integer.`);
      }
      return json;
    case 'float16':
    case 'float32':
    case 'float64':
      if (typeof json !== 'number') throw new ScribeFormatError(`Member '${label}' must be a JSON number.`);
      return json;
    case 'char':
      if (typeof json !== 'string' || json.length !== 1) {
        throw new ScribeFormatError(`Member '${label}' must be a single-character string.`);
      }
      return json;
    case 'guid':
      if (typeof json !== 'string') throw new ScribeFormatError(`Member '${label}' must be a GUID string.`);
      return guidFromBytes(guidToBytes(json));
    case 'datetime': {
      if (typeof json !== 'string') throw new ScribeFormatError(`Member '${label}' must be an ISO 8601 date-time string.`);
      const d = new Date(json);
      if (Number.isNaN(d.getTime())) {
        throw new ScribeFormatError(`Member '${label}' must be an ISO 8601 date-time string.`);
      }
      return d;
    }
    case 'datetimeoffset':
      if (typeof json !== 'string') {
        throw new ScribeFormatError(`Member '${label}' must be an ISO 8601 date-time string.`);
      }
      return parseDateTimeOffset(json, label);
    case 'decimal':
      if (typeof json !== 'number' || !Number.isFinite(json)) {
        throw new ScribeFormatError(`Member '${label}' must be a JSON number in decimal range.`);
      }
      return String(json);
    default:
      throw new ScribeFormatError(`Member '${label}' has unsupported type '${scalar}'.`);
  }
}

/** Formats .NET ticks as an invariant TimeSpan "c" string (e.g. "1.02:03:04.5"). */
function formatTimeSpan(ticks: bigint): string {
  const sign = ticks < 0n ? '-' : '';
  let rest = ticks < 0n ? -ticks : ticks;
  const frac = rest % 10000000n;
  rest /= 10000000n;
  const seconds = Number(rest % 60n);
  rest /= 60n;
  const minutes = Number(rest % 60n);
  rest /= 60n;
  const hours = Number(rest % 24n);
  const days = rest / 24n;
  const pad = (n: number) => String(n).padStart(2, '0');
  const fracText = frac === 0n ? '' : '.' + frac.toString().padStart(7, '0').replace(/0+$/, '');
  return `${sign}${days > 0n ? days.toString() + '.' : ''}${pad(hours)}:${pad(minutes)}:${pad(seconds)}${fracText}`;
}

function parseTimeSpan(text: string, label: string): bigint {
  const match = /^(-)?(?:(\d+)\.)?(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,7}))?$/.exec(text.trim());
  if (!match) throw new ScribeFormatError(`Member '${label}' must be a TimeSpan string.`);
  const sign = match[1] ? -1n : 1n;
  const days = BigInt(match[2] ?? '0');
  const totalSeconds = ((days * 24n + BigInt(match[3])) * 60n + BigInt(match[4])) * 60n + BigInt(match[5]);
  const frac = BigInt((match[6] ?? '').padEnd(7, '0') || '0');
  return sign * (totalSeconds * 10000000n + frac);
}

function formatDateTimeOffset(ticks: bigint, offsetMinutes: number): string {
  // Ticks are clock-time ticks: the wall-clock reading is ticks themselves,
  // displayed with the offset suffix (UTC instant = ticks - offset).
  const localMs = Number(ticks) / 10000 - EPOCH_MS_AT_YEAR_1;
  const local = new Date(Math.round(localMs));
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  return (
    `${pad(local.getUTCFullYear(), 4)}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}` +
    `T${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}` +
    `.${pad(local.getUTCMilliseconds(), 3)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

function parseDateTimeOffset(text: string, label: string): { ticks: bigint; offsetMinutes: number } {
  const match = /(Z|[+-]\d{2}:\d{2})$/.exec(text.trim());
  const ms = Date.parse(text);
  if (!match || Number.isNaN(ms)) {
    throw new ScribeFormatError(`Member '${label}' must be an ISO 8601 date-time string.`);
  }
  let offsetMinutes = 0;
  if (match[1] !== 'Z') {
    const sign = match[1][0] === '-' ? -1 : 1;
    offsetMinutes = sign * (Number(match[1].slice(1, 3)) * 60 + Number(match[1].slice(4, 6)));
  }
  const ticks = BigInt(Math.round(ms + EPOCH_MS_AT_YEAR_1) + offsetMinutes * 60000) * 10000n;
  return { ticks, offsetMinutes };
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Encodes bytes as base64 (portable; no Buffer/btoa dependency). */
function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += BASE64_ALPHABET[a >> 2];
    out += BASE64_ALPHABET[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[((b & 15) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? BASE64_ALPHABET[c & 63] : '=';
  }
  return out;
}

/** Decodes a base64 string, throwing ScribeFormatError on malformed input. */
function base64ToBytes(text: string, label: string): Uint8Array {
  const clean = text.replace(/[^A-Za-z0-9+/=]/g, '');
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new ScribeFormatError(`Member '${label}' must be a base64 string.`);
  }
  const lookup = new Map<string, number>([...BASE64_ALPHABET].map((ch, i) => [ch, i]));
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = lookup.get(clean[i]) ?? 0;
    const b = lookup.get(clean[i + 1]) ?? 0;
    const c = clean[i + 2] === '=' ? -1 : lookup.get(clean[i + 2]) ?? 0;
    const d = clean[i + 3] === '=' ? -1 : lookup.get(clean[i + 3]) ?? 0;
    out.push(((a << 2) | (b >> 4)) & 0xff);
    if (c >= 0) out.push((((b & 15) << 4) | (c >> 2)) & 0xff);
    if (d >= 0) out.push((((c & 3) << 6) | d) & 0xff);
  }
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------------------
// Model walk (write)
// ---------------------------------------------------------------------------

function writeValue(t: TypeOptions, value: unknown, label: string): unknown {
  throwIfConverter(t, t as FieldDef, label);
  const v = value === undefined ? defaultValueFor(t) : value;

  switch (t.type) {
    case 'string':
      if (v === null) throw nullMember(label);
      return String(v);
    case 'bytes':
      if (v === null) throw nullMember(label);
      return bytesToBase64(v instanceof Uint8Array ? v : Uint8Array.from(v as number[]));
    case 'array': {
      if (v === null) throw nullMember(label);
      if (!Array.isArray(v)) throw new ScribeFormatError(`Member '${label}' must be an array.`);
      const element = t.element!;
      return v.map((item) => writeElement(element, item, label));
    }
    case 'model':
      if (v === null || typeof v !== 'object') {
        throw new ScribeFormatError(`Member '${label}' is null. Nested model members must be non-null when serializing to JSON.`);
      }
      return writeModelObject(t.model!, v as Record<string, unknown>);
    case 'union':
      if (v === null || typeof v !== 'object') {
        throw new ScribeFormatError(`Member '${label}' is null. Nested model members must be non-null when serializing to JSON.`);
      }
      return writeUnionObject(t.union!, v as { tag: number; value: Record<string, unknown> }, label);
    case 'custom':
      throw new ScribeFormatError(`Member '${label}' uses a converter, which JSON serialization does not support.`);
    default:
      return writeScalarJson(t, v, label);
  }
}

function writeElement(t: TypeOptions, value: unknown, label: string): unknown {
  throwIfConverter(t, undefined, label);
  switch (t.type) {
    case 'string':
      if (value === null || value === undefined) throw nullMember(label);
      return String(value);
    case 'bytes':
      if (value === null || value === undefined) throw nullMember(label);
      return bytesToBase64(value instanceof Uint8Array ? value : Uint8Array.from(value as number[]));
    case 'model':
      if (value === null || value === undefined || typeof value !== 'object') throw nullMember(label);
      return writeModelObject(t.model!, value as Record<string, unknown>);
    case 'union':
      if (value === null || value === undefined || typeof value !== 'object') throw nullMember(label);
      return writeUnionObject(t.union!, value as { tag: number; value: Record<string, unknown> }, label);
    case 'array': {
      if (value === null || value === undefined) throw nullMember(label);
      if (!Array.isArray(value)) throw new ScribeFormatError(`Member '${label}' must be an array.`);
      const element = t.element!;
      return value.map((item) => writeElement(element, item, label));
    }
    case 'custom':
      throw new ScribeFormatError(`Member '${label}' uses a converter, which JSON serialization does not support.`);
    default:
      return writeScalarJson(t, value, label);
  }
}

function writeModelObject(model: ModelDef, value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of sortedFields(model)) {
    throwIfConverter(field, field, `${model.name}.${field.name}`);
    if (field.when !== undefined && !evaluateWhen(getWhen(field, model), value)) {
      continue;
    }
    const raw = value[field.name];
    if (field.optional && isDefaultValue(raw, field)) {
      continue;
    }
    out[field.name] = writeValue(field, raw, `${model.name}.${field.name}`);
  }
  return out;
}

function writeUnionObject(union: UnionDef, value: { tag: number; value: Record<string, unknown> }, label: string): Record<string, unknown> {
  const caseModel = union.cases[value.tag];
  if (!caseModel) {
    throw new ScribeFormatError(`Member '${label}' has unknown union tag ${value.tag} for union '${union.name}'.`);
  }
  return { tag: shortName(caseModel.name), value: writeModelObject(caseModel, value.value ?? {}) };
}

// ---------------------------------------------------------------------------
// Model walk (read)
// ---------------------------------------------------------------------------

function isReferenceType(t: TypeOptions): boolean {
  return t.type === 'string' || t.type === 'bytes' || t.type === 'array' || t.type === 'model' || t.type === 'union';
}

function readValue(t: TypeOptions, json: unknown, label: string): unknown {
  throwIfConverter(t, t as FieldDef, label);
  if (json === null) {
    if (isReferenceType(t)) return null;
    throw new ScribeFormatError(`Member '${label}' must not be null.`);
  }

  switch (t.type) {
    case 'string':
      if (typeof json !== 'string') throw new ScribeFormatError(`Member '${label}' must be a string.`);
      return json;
    case 'bytes':
      if (typeof json !== 'string') throw new ScribeFormatError(`Member '${label}' must be a base64 string.`);
      return base64ToBytes(json, label);
    case 'array': {
      if (!Array.isArray(json)) throw new ScribeFormatError(`Member '${label}' must be a JSON array.`);
      const element = t.element!;
      return json.map((item) => readElement(element, item, label));
    }
    case 'model':
      return readModelObject(t.model!, asJsonObject(json, label));
    case 'union':
      return readUnionObject(t.union!, asJsonObject(json, label), label);
    case 'custom':
      throw new ScribeFormatError(`Member '${label}' uses a converter, which JSON serialization does not support.`);
    default:
      return readScalarJson(t, json, label);
  }
}

function readElement(t: TypeOptions, json: unknown, label: string): unknown {
  throwIfConverter(t, undefined, label);
  if (json === null) {
    if (isReferenceType(t)) return null;
    throw new ScribeFormatError(`Member '${label}' must not be null.`);
  }
  switch (t.type) {
    case 'string':
      if (typeof json !== 'string') throw new ScribeFormatError(`Member '${label}' must be a string.`);
      return json;
    case 'bytes':
      if (typeof json !== 'string') throw new ScribeFormatError(`Member '${label}' must be a base64 string.`);
      return base64ToBytes(json, label);
    case 'model':
      return readModelObject(t.model!, asJsonObject(json, label));
    case 'union':
      return readUnionObject(t.union!, asJsonObject(json, label), label);
    case 'array': {
      if (!Array.isArray(json)) throw new ScribeFormatError(`Member '${label}' must be a JSON array.`);
      const element = t.element!;
      return json.map((item) => readElement(element, item, label));
    }
    case 'custom':
      throw new ScribeFormatError(`Member '${label}' uses a converter, which JSON serialization does not support.`);
    default:
      return readScalarJson(t, json, label);
  }
}

function asJsonObject(json: unknown, label: string): Record<string, unknown> {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    throw new ScribeFormatError(`Member '${label}' must be a JSON object.`);
  }
  return json as Record<string, unknown>;
}

function readModelObject(model: ModelDef, json: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of sortedFields(model)) {
    throwIfConverter(field, field, `${model.name}.${field.name}`);
    out[field.name] = defaultValueFor(field);
  }
  for (const field of sortedFields(model)) {
    if (!(field.name in json)) continue;
    out[field.name] = readValue(field, json[field.name], `${model.name}.${field.name}`);
  }
  return out;
}

function readUnionObject(union: UnionDef, json: Record<string, unknown>, label: string): { tag: number; value: Record<string, unknown> } {
  const tag = json.tag;
  if (typeof tag !== 'string') {
    throw new ScribeFormatError(`Union '${label}' is missing its "tag" property.`);
  }
  let matchTag: number | undefined;
  let caseModel: ModelDef | undefined;
  for (const [key, model] of Object.entries(union.cases)) {
    if (shortName(model.name) === tag) {
      matchTag = Number(key);
      caseModel = model;
      break;
    }
  }
  if (caseModel === undefined || matchTag === undefined) {
    throw new ScribeFormatError(`Unknown union case '${tag}' for '${union.name}'.`);
  }
  if (!('value' in json)) {
    throw new ScribeFormatError(`Union case '${tag}' is missing its "value" property.`);
  }
  return { tag: matchTag, value: readModelObject(caseModel, asJsonObject(json.value, label)) };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Options for {@link serializeJson}. */
export interface JsonSerializeOptions {
  /** Pretty-print with two-space indentation when true. Default false (compact). */
  indented?: boolean;
}

/**
 * Serializes a model value to JSON text (see the module header for the
 * mapping). `model` may be a {@link ModelDef} or a {@link UnionDef} root.
 * Throws `ScribeFormatError` for converter members, null nested members,
 * and non-finite floats.
 */
export function serializeJson(model: ModelDef | UnionDef, value: object, options?: JsonSerializeOptions): string {
  if (value === null || typeof value !== 'object') {
    throw new ScribeFormatError('serializeJson expects a non-null model value.');
  }
  const projected = 'cases' in model
    ? writeUnionObject(model, value as { tag: number; value: Record<string, unknown> }, model.name)
    : writeModelObject(model, value as Record<string, unknown>);
  return JSON.stringify(projected, null, options?.indented ? 2 : undefined);
}

/**
 * Deserializes JSON text (or UTF-8 bytes) into a model value. Literal
 * `null` JSON yields `null`. Unknown properties are ignored; missing
 * properties keep type defaults. Throws `ScribeFormatError` on malformed
 * JSON or shape mismatches.
 */
export function deserializeJson<T = Record<string, unknown>>(model: ModelDef | UnionDef, json: string | Uint8Array): T {
  const text = typeof json === 'string' ? json : new TextDecoder().decode(json);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (ex) {
    throw new ScribeFormatError(`Invalid JSON: ${ex instanceof Error ? ex.message : String(ex)}`);
  }
  if (parsed === null) return null as T;
  const value = 'cases' in model
    ? readUnionObject(model, asJsonObject(parsed, model.name), model.name)
    : readModelObject(model, asJsonObject(parsed, model.name));
  return value as T;
}

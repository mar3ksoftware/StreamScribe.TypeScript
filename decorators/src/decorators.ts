// Legacy decorator front-end for StreamScribe (TypeScript port).
//
// Companion package to @mar3ksoftware/streamscribe: @ScribeModel() /
// @ScribeField() / @ScribeIgnore() decorators register field specs in a
// WeakMap registry (no reflect-metadata, no runtime dependencies beyond the
// core package), and modelForClass() builds the identical ModelDef the core
// defineModel() engine consumes, so wire bytes are unchanged.
//
// Legacy (experimentalDecorators) flavor only for now: it has the widest
// transpiler support (tsc, Babel, esbuild, SWC) and works the same compiled
// to JavaScript for Node.js and Bun. The registry core is flavor-agnostic, so
// a TC39 standard-decorators adapter can be added later without changing the
// user-facing call shape. Wire types are explicit decorator arguments because
// TypeScript types are erased at runtime — a decorator cannot see whether a
// field was declared `number`, `string?`, an array, or a union.

import {
  defineModel,
  enumDef,
  ScribeFormatError,
  serialize as coreSerializeRaw,
  deserialize as coreDeserializeRaw,
  type Endian,
  type EnumDef,
  type FieldDef,
  type IntFormat,
  type ModelDef,
  type ScalarType,
  type ScribeConverter,
  type ScribeLengthPrefix,
  type ScribeOptions,
  type ScribeTextEncoding,
  type TypeOptions,
  type UnionDef,
} from '@mar3ksoftware/streamscribe';

const coreSerialize = coreSerializeRaw as unknown as (
  model: ModelDef,
  value: object,
  options?: ScribeOptions,
) => Uint8Array;
const coreDeserialize = coreDeserializeRaw as unknown as (
  model: ModelDef,
  bytes: Uint8Array,
  options?: ScribeOptions,
) => Record<string, unknown>;

/** Wire type names accepted as a string {@link ScribeFieldType}. */
export type ScribeWireTypeName =
  | ScalarType
  | 'string'
  | 'bytes'
  | 'i8'
  | 'u8'
  | 'i16'
  | 'u16'
  | 'i32'
  | 'u32'
  | 'i64'
  | 'u64'
  | 'f16'
  | 'f32'
  | 'f64'
  | 'str';

/** Marker returned by {@link arrayOf}: a field whose type is an array of the element type. */
export interface ScribeArrayType {
  /** Element type spec (wire name, model class, enum, union, or nested arrayOf). */
  readonly scribeArrayOf: ScribeFieldType;
}

/**
 * One decorated member's type argument: a wire type name ('int32', 'string',
 * 'bytes', …), a nested model class, an {@link EnumDef} (see core `enumDef`),
 * a TypeScript enum / const-enum object, a core `UnionDef`, or `arrayOf(...)`.
 */
export type ScribeFieldType =
  | ScribeWireTypeName
  | (abstract new (...args: any[]) => any)
  | EnumDef
  | UnionDef
  | Readonly<Record<string, string | number | bigint>>
  | ScribeArrayType;

/** Options for {@link ScribeModel}. */
export interface ScribeModelOptions {
  /** Wire model name (default: the class name). */
  name?: string;
  /** Default byte order for members without their own `endian` (core ModelDef.defaultEndian). */
  defaultEndian?: Endian;
  /** Default length prefix for members without their own `lengthPrefix` (core ModelDef.defaultLengthPrefix). */
  defaultLengthPrefix?: ScribeLengthPrefix;
}

/** Options for {@link ScribeField} (mirrors the core FieldDef member options). */
export interface ScribeFieldOptions {
  /** Wire member name (default: the property key). */
  name?: string;
  /** Member order (default: declaration order). Adjacent bit fields share one order. */
  order?: number;
  /** Bit-field width; same-order neighbours pack into one bit group. */
  bits?: number;
  /** Alias for `bits` (the core FieldDef spelling). */
  bitWidth?: number;
  /** Bit offset within a bit group (core FieldDef.bitOffset). Default: auto-assigned cumulatively within the same-order group in declaration order. */
  bitOffset?: number;
  /** `When` grammar condition referencing an earlier member by wire name. */
  when?: string;
  /** Trailing member that may be absent at end of input. */
  optional?: boolean;
  /** Name of an earlier integral member supplying the byte/element count. */
  countFrom?: string;
  /** Zero bytes written (and skipped on read) after this member. */
  padAfter?: number;
  /** Byte order for this member ('little' default, or 'big'). */
  endian?: Endian;
  /** Integer encoding for this member (core IntFormat). */
  format?: IntFormat;
  /** Length framing for string/bytes/array members. */
  lengthPrefix?: ScribeLengthPrefix;
  /** Text encoding for string members. */
  textEncoding?: ScribeTextEncoding;
  /** Exact byte/element count with no prefix. */
  fixedLength?: number;
  /** Custom converter owning this member's bytes (also on scalar/string/bytes fields). */
  converter?: ScribeConverter;
  /** Name of a converter registered via the core registerConverter. */
  converterName?: string;
  /** Collection flavor for layout hashing: 'array' (default) or 'list' (wire-identical). */
  collection?: 'array' | 'list';
  /** Required when the type argument is a raw TS enum object: its stable enum name. */
  enumName?: string;
  /** Underlying integral type for a raw enum object (default 'int32'). */
  enumUnderlying?: ScalarType;
}

interface FieldRecord {
  typeArg: ScribeFieldType;
  options: ScribeFieldOptions;
  ignored?: boolean;
}

interface ResolvedType {
  options: TypeOptions;
  modelClass?: abstract new (...args: any[]) => any;
  enumDef?: EnumDef;
  enumKind?: 'numeric' | 'string';
  enumMembers?: Readonly<Record<string, string | number | bigint>>;
  unionDef?: UnionDef;
  element?: ResolvedType;
}

interface ResolvedField {
  key: string;
  wireName: string;
  field: FieldDef;
  resolved: ResolvedType;
}

interface BuiltModel {
  model: ModelDef;
  fields: ResolvedField[];
}

const WIRE_TYPE_ALIASES: Readonly<Record<string, string>> = {
  i8: 'sbyte',
  u8: 'byte',
  i16: 'int16',
  u16: 'uint16',
  i32: 'int32',
  u32: 'uint32',
  i64: 'int64',
  u64: 'uint64',
  f16: 'float16',
  f32: 'float32',
  f64: 'float64',
  str: 'string',
};

const DIRECT_WIRE_TYPES = new Set<string>([
  'bool', 'byte', 'sbyte', 'int16', 'uint16', 'char', 'int32', 'uint32',
  'int64', 'uint64', 'float16', 'float32', 'float64', 'guid', 'datetime',
  'timespan', 'datetimeoffset', 'decimal', 'string', 'bytes',
]);

const specsByPrototype = new WeakMap<object, Map<string, FieldRecord>>();
const classOptionsByClass = new WeakMap<object, ScribeModelOptions>();
const builtByClass = new WeakMap<object, BuiltModel>();

function registerField(target: object, key: string | symbol, record: FieldRecord): void {
  if (typeof target === 'function') {
    throw new ScribeFormatError(
      `@ScribeField/@ScribeIgnore cannot be used on static member '${String(key)}': ` +
      `only instance members are serializable.`,
    );
  }
  if (typeof key !== 'string') {
    throw new ScribeFormatError(
      `StreamScribe decorators do not support symbol-keyed members (${String(key)}).`,
    );
  }
  let specs = specsByPrototype.get(target);
  if (!specs) {
    specs = new Map<string, FieldRecord>();
    specsByPrototype.set(target, specs);
  }
  specs.set(key, record);
}

/**
 * Marks a class as a StreamScribe model. Registration is what makes a class
 * usable as a nested-model field type and legitimizes empty models; classes
 * with decorated fields also work without it (the class name is the default
 * wire name). Returns nothing — the class is registered as-is.
 */
export function ScribeModel(options: ScribeModelOptions = {}): ClassDecorator {
  return ((ctor: object) => {
    if (typeof ctor !== 'function') {
      throw new ScribeFormatError('@ScribeModel can only decorate a class.');
    }
    classOptionsByClass.set(ctor, { ...options });
  }) as unknown as ClassDecorator;
}

/**
 * Declares one wire member on the property it decorates, in declaration
 * order. The first argument is the wire type: a core wire type name
 * ('int32', 'string', 'bytes', …; short aliases like 'i32'/'str' are also
 * accepted), a nested @ScribeModel class, an EnumDef or TS enum object
 * (raw enum objects also need `enumName`), a core UnionDef, or
 * `arrayOf(elementType)`. Remaining member options go in the second argument.
 */
export function ScribeField(
  type: ScribeFieldType,
  options: ScribeFieldOptions = {},
): PropertyDecorator {
  return ((target: object, propertyKey: string | symbol, descriptor?: unknown) => {
    const desc = descriptor as { value?: unknown } | undefined;
    if (desc && typeof desc.value === 'function') {
      throw new ScribeFormatError(
        `@ScribeField cannot decorate method '${String(propertyKey)}'; decorate data properties or accessors.`,
      );
    }
    registerField(target, propertyKey, { typeArg: type, options });
  }) as unknown as PropertyDecorator;
}

/**
 * Excludes a property from the model. On a derived class it removes an
 * inherited @ScribeField of the same name; on the declaring class it simply
 * documents that the property is not serialized.
 */
export function ScribeIgnore(): PropertyDecorator {
  return ((target: object, propertyKey: string | symbol) => {
    registerField(target, propertyKey, { typeArg: 'string', options: {}, ignored: true });
  }) as unknown as PropertyDecorator;
}

/** Returns an array-of-element field type for {@link ScribeField} (nestable). */
export function arrayOf(element: ScribeFieldType): ScribeArrayType {
  return { scribeArrayOf: element };
}

function isArrayType(arg: unknown): arg is ScribeArrayType {
  return typeof arg === 'object' && arg !== null && 'scribeArrayOf' in arg;
}

function collectSpecs(ctor: object): Map<string, FieldRecord> {
  const protos: object[] = [];
  let proto: object | null = (ctor as { prototype?: object }).prototype ?? null;
  while (proto && proto !== Object.prototype) {
    protos.unshift(proto);
    proto = Object.getPrototypeOf(proto) as object | null;
  }
  const merged = new Map<string, FieldRecord>();
  for (const p of protos) {
    const specs = specsByPrototype.get(p);
    if (!specs) continue;
    for (const [key, record] of specs) {
      if (record.ignored) merged.delete(key);
      else merged.set(key, record);
    }
  }
  return merged;
}

function hasSpecs(ctor: object): boolean {
  return classOptionsByClass.has(ctor) || collectSpecs(ctor).size > 0;
}

function enumKindOf(members: Readonly<Record<string, string | number | bigint>>): 'numeric' | 'string' {
  const numericKey = (k: string): boolean => /^-?\d+$/.test(k);
  const forward = Object.entries(members).filter(([k]) => !numericKey(k));
  return forward.length > 0 && forward.every(([, v]) => typeof v === 'string') ? 'string' : 'numeric';
}

function resolveType(
  typeArg: ScribeFieldType,
  options: ScribeFieldOptions,
  label: string,
): ResolvedType {
  if (typeof typeArg === 'string') {
    const canonical = WIRE_TYPE_ALIASES[typeArg] ?? typeArg;
    if (!DIRECT_WIRE_TYPES.has(canonical)) {
      throw new ScribeFormatError(
        `Unknown wire type '${typeArg}' for member '${label}'. Use a core wire type name ` +
        `('int32', 'string', 'bytes', …), a model class, an enum, a union, or arrayOf(...).`,
      );
    }
    return { options: { type: canonical as TypeOptions['type'] } };
  }
  if (typeof typeArg === 'function') {
    const built = buildModel(typeArg);
    return { options: { type: 'model', model: built.model }, modelClass: typeArg };
  }
  if (isArrayType(typeArg)) {
    const element = resolveType(typeArg.scribeArrayOf, {}, label);
    return { options: { type: 'array', element: element.options }, element };
  }
  if (typeof typeArg === 'object' && typeArg !== null) {
    if ('cases' in typeArg) {
      const unionDef = typeArg as UnionDef;
      return { options: { type: 'union', union: unionDef }, unionDef };
    }
    if ('underlying' in typeArg) {
      const def = typeArg as EnumDef;
      return { options: { type: 'enum', enumType: def }, enumDef: def, enumKind: 'numeric' };
    }
    const name = options.enumName;
    if (!name) {
      throw new ScribeFormatError(
        `Member '${label}': a raw TypeScript enum object needs the enumName option ` +
        `(or pass core enumDef('${'Name'}', MyEnum) as the type argument).`,
      );
    }
    const def = enumDef(name, typeArg, options.enumUnderlying ?? 'int32');
    return {
      options: { type: 'enum', enumType: def },
      enumDef: def,
      enumKind: enumKindOf(typeArg),
      enumMembers: typeArg,
    };
  }
  throw new ScribeFormatError(`Unsupported @ScribeField type argument for member '${label}'.`);
}

function pickFieldOptions(options: ScribeFieldOptions): Partial<FieldDef> {
  const picked: Partial<FieldDef> = {};
  if (options.endian !== undefined) picked.endian = options.endian;
  if (options.format !== undefined) picked.format = options.format;
  if (options.lengthPrefix !== undefined) picked.lengthPrefix = options.lengthPrefix;
  if (options.textEncoding !== undefined) picked.textEncoding = options.textEncoding;
  if (options.fixedLength !== undefined) picked.fixedLength = options.fixedLength;
  if (options.converter !== undefined) picked.converter = options.converter;
  if (options.converterName !== undefined) picked.converterName = options.converterName;
  if (options.collection !== undefined) picked.collection = options.collection;
  if (options.countFrom !== undefined) picked.countFrom = options.countFrom;
  if (options.when !== undefined) picked.when = options.when;
  if (options.optional !== undefined) picked.optional = options.optional;
  if (options.padAfter !== undefined) picked.padAfter = options.padAfter;
  if (options.bitOffset !== undefined) picked.bitOffset = options.bitOffset;
  if (options.bits !== undefined && options.bitWidth !== undefined && options.bits !== options.bitWidth) {
    throw new ScribeFormatError(
      `Conflicting bits (${options.bits}) and bitWidth (${options.bitWidth}) options; set only one.`,
    );
  }
  const bitWidth = options.bits ?? options.bitWidth;
  if (bitWidth !== undefined) picked.bitWidth = bitWidth;
  return picked;
}

/**
 * CLR-style type default for an undefined member value, mirroring the core
 * primitives defaultValueFor table (that helper is not reliably reachable
 * through the core package root's star re-exports, so it is restated here;
 * the values are wire-format constants, not behavior that can drift).
 */
function typeDefault(t: TypeOptions): unknown {
  switch (t.type) {
    case 'bool': return false;
    case 'byte':
    case 'sbyte':
    case 'int16':
    case 'uint16':
    case 'int32':
    case 'uint32':
    case 'float16':
    case 'float32':
    case 'float64': return 0;
    case 'int64':
    case 'uint64':
    case 'timespan': return 0n;
    case 'char': return '\0';
    case 'guid': return '00000000-0000-0000-0000-000000000000';
    case 'datetime': return new Date(0);
    case 'datetimeoffset': return { ticks: 0n, offsetMinutes: 0 };
    case 'decimal': return '0';
    case 'string': return '';
    case 'bytes': return new Uint8Array(0);
    case 'array': return [];
    case 'enum': {
      const u = t.enumType?.underlying;
      return u === 'int64' || u === 'uint64' ? 0n : 0;
    }
    default: return t.type === 'custom' ? undefined : null;
  }
}

function buildModel(ctor: abstract new (...args: any[]) => any): BuiltModel {
  const cached = builtByClass.get(ctor);
  if (cached) return cached;
  const opts = classOptionsByClass.get(ctor) ?? {};
  const name = opts.name ?? (ctor as { name?: string }).name ?? 'Model';
  // Placeholder first: a self-referential model (a field typed by its own
  // class) resolves to this same object, completed in place below.
  const placeholder: ModelDef = { name, fields: [] };
  if (opts.defaultEndian !== undefined) placeholder.defaultEndian = opts.defaultEndian;
  if (opts.defaultLengthPrefix !== undefined) placeholder.defaultLengthPrefix = opts.defaultLengthPrefix;
  const built: BuiltModel = { model: placeholder, fields: [] };
  builtByClass.set(ctor, built);

  const specs = collectSpecs(ctor);
  if (specs.size === 0 && !classOptionsByClass.has(ctor)) {
    builtByClass.delete(ctor);
    throw new ScribeFormatError(
      `Class '${name}' has no StreamScribe field specs: decorate it with @ScribeModel() ` +
      `and its members with @ScribeField(...).`,
    );
  }

  try {
    const resolvedFields: ResolvedField[] = [];
    const fields: FieldDef[] = [];
    const bitCursorByOrder = new Map<number, number>();
    let index = 0;
    for (const [key, record] of specs) {
      const resolved = resolveType(record.typeArg, record.options, key);
      const wireName = record.options.name ?? key;
      const field: FieldDef = {
        name: wireName,
        order: record.options.order ?? index,
        ...resolved.options,
        ...pickFieldOptions(record.options),
      };
      if (field.bitWidth !== undefined) {
        // Auto-assign cumulative offsets within a same-order bit group when the
        // user did not specify bitOffset (the core schema requires offsets;
        // the decorator layer fills them in declaration order).
        const cursor = bitCursorByOrder.get(field.order) ?? 0;
        if (record.options.bitOffset === undefined) field.bitOffset = cursor;
        bitCursorByOrder.set(field.order, cursor + field.bitWidth);
      }
      fields.push(field);
      resolvedFields.push({ key, wireName, field, resolved });
      index++;
    }

    const validated = defineModel({ name, fields } as unknown as ModelDef);
    placeholder.fields = validated.fields;
    built.fields = resolvedFields;
    return built;
  } catch (e) {
    // A failed build must not leave the placeholder cached: the next caller
    // would silently receive an empty model instead of the same error.
    builtByClass.delete(ctor);
    throw e;
  }
}

/**
 * Returns the core ModelDef for a decorated class (building and validating
 * it on first use via the core defineModel, then caching it). Inherited
 * @ScribeField specs merge base-first; @ScribeIgnore removes a spec.
 * Throws ScribeFormatError for undecorated classes and invalid specs.
 */
export function modelForClass<T>(ctor: abstract new (...args: any[]) => T): ModelDef {
  return buildModel(ctor).model;
}

function instanceToRow(value: unknown, resolved: ResolvedType, label: string, depth: number, maxDepth: number): unknown {
  void label;
  if (value === null || typeof value !== 'object') return value;
  // Class instance with its own specs: convert by property key.
  const ctor = (value as { constructor?: unknown }).constructor;
  if (typeof ctor === 'function' && hasSpecs(ctor)) {
    const built = buildModel(ctor as abstract new (...args: any[]) => any);
    const row: Record<string, unknown> = {};
    for (const f of built.fields) {
      row[f.wireName] = toRowValue(f.resolved, (value as Record<string, unknown>)[f.key], f.wireName, depth + 1, maxDepth);
    }
    return row;
  }
  // Plain object already in wire shape: still convert nested values if a
  // model class is known for this slot.
  if (resolved.modelClass && hasSpecs(resolved.modelClass)) {
    const built = buildModel(resolved.modelClass);
    const row: Record<string, unknown> = {};
    for (const f of built.fields) {
      const src = value as Record<string, unknown>;
      const raw = f.wireName in src ? src[f.wireName] : src[f.key];
      row[f.wireName] = toRowValue(f.resolved, raw, f.wireName, depth + 1, maxDepth);
    }
    return row;
  }
  return value;
}

function toRowValue(resolved: ResolvedType, value: unknown, label: string, depth: number, maxDepth: number): unknown {
  if (depth > maxDepth) {
    // Mirrors the core nesting cap so cyclic instance graphs fail with a
    // ScribeFormatError here instead of a stack overflow in conversion.
    throw new ScribeFormatError(
      `Member conversion at '${label}' exceeds the maximum nesting depth of ${maxDepth}.`,
    );
  }
  if (value === undefined) {
    if (resolved.options.type === 'custom') return value;
    return typeDefault(resolved.options);
  }
  switch (resolved.options.type) {
    case 'array': {
      if (!Array.isArray(value) || !resolved.element) return value;
      return value.map((v, i) => toRowValue(resolved.element!, v, `${label}[${i}]`, depth, maxDepth));
    }
    case 'model':
      return instanceToRow(value, resolved, label, depth, maxDepth);
    case 'enum': {
      if (typeof value === 'string' && resolved.enumDef?.values) {
        // Direct member name first (EnumDef values are keyed by name).
        if (value in resolved.enumDef.values) return resolved.enumDef.values[value];
        // String-enum runtime value ('FAST'): map value -> member name -> ordinal.
        if (resolved.enumKind === 'string' && resolved.enumMembers) {
          for (const [memberName, memberValue] of Object.entries(resolved.enumMembers)) {
            if (memberValue === value && memberName in resolved.enumDef.values) {
              return resolved.enumDef.values[memberName];
            }
          }
        }
      }
      return value;
    }
    case 'union': {
      if (value && typeof value === 'object' && 'tag' in value && 'value' in value) {
        const payload = (value as { value: unknown }).value;
        const converted =
          payload && typeof payload === 'object' && typeof (payload as { constructor?: unknown }).constructor === 'function' &&
          hasSpecs((payload as { constructor: object }).constructor)
            ? instanceToRow(payload, { options: { type: 'model' } }, label, depth, maxDepth)
            : payload;
        return { tag: (value as { tag: unknown }).tag, value: converted };
      }
      return value;
    }
    default:
      return value;
  }
}

function assignMember(instance: Record<string, unknown>, key: string, value: unknown): void {
  try {
    instance[key] = value;
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    throw new ScribeFormatError(
      `Cannot assign deserialized member '${key}' (is it an accessor without a setter?): ${detail}`,
    );
  }
}

function rowToInstance(row: unknown, resolved: ResolvedType): unknown {
  if (row === null || typeof row !== 'object') return row;
  const ctor = resolved.modelClass;
  if (!ctor) return row;
  const built = buildModel(ctor);
  const instance: Record<string, unknown> = Object.create(ctor.prototype) as Record<string, unknown>;
  for (const f of built.fields) {
    const raw = f.wireName in (row as Record<string, unknown>)
      ? (row as Record<string, unknown>)[f.wireName]
      : undefined;
    assignMember(instance, f.key, fromRowValue(f.resolved, raw));
  }
  return instance;
}

function fromRowValue(resolved: ResolvedType, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  switch (resolved.options.type) {
    case 'array': {
      if (!Array.isArray(value) || !resolved.element) return value;
      return value.map((v) => fromRowValue(resolved.element!, v));
    }
    case 'model':
      return rowToInstance(value, resolved);
    case 'enum': {
      if (resolved.enumKind === 'string' && resolved.enumDef?.values) {
        for (const [memberName, memberValue] of Object.entries(resolved.enumDef.values)) {
          if (memberValue === value) {
            // Back to the runtime enum value ('FAST'), not the member name.
            return resolved.enumMembers?.[memberName] ?? memberName;
          }
        }
      }
      return value;
    }
    default:
      return value;
  }
}

/**
 * Serializes a decorated class instance to wire bytes through the core
 * engine (identical bytes to serialize(modelForClass(ctor), plainRow)).
 * Nested model instances, arrays of models, string-enum values (raw enum
 * object form), and renamed members are converted automatically; undefined
 * members serialize as their type default (mirroring core defaults),
 * exactly as a plain row would.
 */
export function serializeModel(
  instance: object,
  options?: ScribeOptions,
): Uint8Array {
  if (instance === null || typeof instance !== 'object') {
    throw new ScribeFormatError('serializeModel expects a decorated class instance.');
  }
  const ctor = (instance as { constructor?: unknown }).constructor;
  if (typeof ctor !== 'function') {
    throw new ScribeFormatError('serializeModel expects a decorated class instance.');
  }
  const built = buildModel(ctor as abstract new (...args: any[]) => any);
  const maxDepth = options?.maxDepth ?? 64;
  const row: Record<string, unknown> = {};
  for (const f of built.fields) {
    row[f.wireName] = toRowValue(f.resolved, (instance as Record<string, unknown>)[f.key], f.wireName, 0, maxDepth);
  }
  return coreSerialize(built.model, row, options);
}

/** Exact wire size of a decorated instance (serializes and measures, like the core). */
export function serializedSizeModel(instance: object, options?: ScribeOptions): number {
  return serializeModel(instance, options).length;
}

/**
 * Deserializes wire bytes into an instance of a decorated class. The
 * instance is created with Object.create(Cls.prototype) — the constructor
 * (and its side effects / required arguments) never runs — then every
 * decorated member is assigned its converted value (nested models become
 * class instances, string enums become their runtime values, renamed wire
 * members land back on their property keys). Union payloads stay plain core
 * rows ({tag, value}) in this version.
 */
export function deserializeModel<T>(
  ctor: abstract new (...args: any[]) => T,
  bytes: Uint8Array,
  options?: ScribeOptions,
): T {
  const built = buildModel(ctor);
  const row = coreDeserialize(built.model, bytes, options);
  const instance: Record<string, unknown> = Object.create(ctor.prototype) as Record<string, unknown>;
  for (const f of built.fields) {
    const raw = f.wireName in row ? row[f.wireName] : undefined;
    assignMember(instance, f.key, fromRowValue(f.resolved, raw));
  }
  return instance as T;
}

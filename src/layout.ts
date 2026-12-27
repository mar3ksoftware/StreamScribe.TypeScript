// Wire-layout introspection (mirrors ScribeDebug.DumpLayout / LayoutHash and
// ScribeProtocol in .NET): a human-readable layout dump and a stable FNV-1a
// fingerprint of everything that affects the bytes on the wire. Hash parity
// with .NET holds when model/enum names are the .NET full type names and
// scalar members use the CLR type names below (see README).

import { ScribeFormatError } from './errors.js';
import { resolveEndian, resolvePrefix } from './types.js';
import type {
  Endian,
  FieldDef,
  IntFormat,
  ScribeLengthPrefix,
  ModelDef,
  ScalarType,
  ScribeTextEncoding,
  TypeOptions,
  UnionDef,
} from './types.js';
import { getWhen } from './when.js';

/** Thrown by ensureCompatible when a remote fingerprint differs (ScribeHandshakeException analogue). */
export class ScribeHandshakeError extends ScribeFormatError {
  readonly localFingerprint: string;
  readonly remoteFingerprint: string;
  constructor(modelName: string, local: string, remote: string) {
    super(
      `Protocol mismatch for '${modelName}': local ${local}, remote ${remote}. ` +
        'One peer runs a different model version; update both ends to the same protocol.',
    );
    this.name = 'ScribeHandshakeError';
    this.localFingerprint = local;
    this.remoteFingerprint = remote;
  }
}

// ---------------------------------------------------------------------------
// Stable (.NET) names and enum ordinals — the hash canonical form.

const CLR_SCALAR: Record<ScalarType, string> = {
  bool: 'System.Boolean',
  byte: 'System.Byte',
  sbyte: 'System.SByte',
  int16: 'System.Int16',
  uint16: 'System.UInt16',
  char: 'System.Char',
  int32: 'System.Int32',
  uint32: 'System.UInt32',
  int64: 'System.Int64',
  uint64: 'System.UInt64',
  float16: 'System.Half',
  float32: 'System.Single',
  float64: 'System.Double',
  guid: 'System.Guid',
  datetime: 'System.DateTime',
  timespan: 'System.TimeSpan',
  datetimeoffset: 'System.DateTimeOffset',
  decimal: 'System.Decimal',
};

const OBJECT_NAME = 'System.Object';

// ScribeMemberKind ordinals.
const KIND = { primitive: 0, string: 1, bytes: 2, array: 3, list: 4, nested: 5 } as const;

const FORMAT_INT: Record<IntFormat, number> = {
  default: 0,
  uint24: 1,
  int24: 2,
  uint48: 3,
  int48: 4,
  varUInt32: 5,
  varInt32: 6,
  sevenBit: 7,
};
const FORMAT_NAME: Record<IntFormat, string> = {
  default: 'Default',
  uint24: 'UInt24',
  int24: 'Int24',
  uint48: 'UInt48',
  int48: 'Int48',
  varUInt32: 'VarUInt32',
  varInt32: 'VarInt32',
  sevenBit: 'SevenBit',
};

const PREFIX_INT: Record<ScribeLengthPrefix, number> = { none: 1, u8: 2, u16: 3, u32: 4, varUInt32: 5 };
const PREFIX_NAME: Record<number, string> = { 1: 'None', 2: 'U8', 3: 'U16', 4: 'U32', 5: 'VarUInt32' };

const ENCODING_INT: Record<ScribeTextEncoding, number> = { utf8: 0, ascii: 1, latin1: 2, utf16: 3 };
const ENCODING_NAME: Record<ScribeTextEncoding, string> = {
  utf8: 'Utf8',
  ascii: 'Ascii',
  latin1: 'Latin1',
  utf16: 'Utf16',
};

function isUnionDef(model: ModelDef | UnionDef): model is UnionDef {
  return 'cases' in model;
}

function sortedFields(model: ModelDef): FieldDef[] {
  return [...model.fields].sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return (a.bitOffset ?? 0) - (b.bitOffset ?? 0);
  });
}

function enumStableName(t: TypeOptions): string {
  if (t.enumType?.name) return t.enumType.name;
  return CLR_SCALAR[t.enumType?.underlying ?? 'int32'];
}

/** Stable .NET-style type name of a field's element/member type (ScribeTypePlan MemberType). */
function stableTypeName(t: TypeOptions): string {
  switch (t.type) {
    case 'string':
      return 'System.String';
    case 'bytes':
      return 'System.Byte[]';
    case 'array':
      return `${stableTypeName(t.element ?? { type: 'int32' })}[]`;
    case 'model':
      return t.model?.name ?? OBJECT_NAME;
    case 'union':
      return t.union?.name ?? OBJECT_NAME;
    case 'enum':
      return enumStableName(t);
    case 'custom':
      return OBJECT_NAME;
    default:
      return CLR_SCALAR[t.type];
  }
}

/** Canonical When text (ScribeTypePlan stores the resolved/canonical form). */
export function canonicalWhen(field: FieldDef, model: ModelDef): string {
  const condition = getWhen(field, model);
  const source = model.fields.find((f) => f.name === condition.source);
  if (source?.type === 'bool') {
    if (condition.op === 'truthy') return condition.source;
    return `${condition.source} ${condition.op === 'eq' ? '==' : '!='} ${condition.literal ? 'true' : 'false'}`;
  }
  if (condition.op === 'truthy') return `${condition.source} != 0`;
  const literal = typeof condition.literal === 'bigint' ? condition.literal.toString() : String(condition.literal);
  return `${condition.source} ${condition.op === 'eq' ? '==' : '!='} ${literal}`;
}

interface ResolvedMember {
  field: FieldDef;
  kind: number;
  memberType: string;
  codecType: string;
  isEnum: boolean;
  endian: Endian;
  format: IntFormat;
  prefixInt: number;
  fixedLength: number;
  bitOffset: number;
  bitWidth: number;
  isBitField: boolean;
  countFrom: string | null;
  when: string | null;
  optional: boolean;
  padAfter: number;
  textEncoding: ScribeTextEncoding;
  converterSegment: string;
  inlineConverter: string | null;
}

function resolveMember(field: FieldDef, model: ModelDef): ResolvedMember {
  const memberType = stableTypeName(field);
  const isBitField = field.bitWidth !== undefined;
  const isEnum = field.type === 'enum';
  let kind: number;
  let codecType: string;
  if (isBitField) {
    kind = KIND.primitive;
    codecType = isEnum ? CLR_SCALAR[field.enumType?.underlying ?? 'int32'] : memberType;
  } else if (field.converter || field.converterName !== undefined) {
    kind = KIND.primitive;
    codecType = memberType;
  } else {
    switch (field.type) {
      case 'string':
        kind = KIND.string;
        codecType = OBJECT_NAME;
        break;
      case 'bytes':
        kind = KIND.bytes;
        codecType = OBJECT_NAME;
        break;
      case 'array':
        kind = field.collection === 'list' ? KIND.list : KIND.array;
        codecType = OBJECT_NAME;
        break;
      case 'model':
      case 'union':
        kind = KIND.nested;
        codecType = OBJECT_NAME;
        break;
      case 'enum':
        kind = KIND.primitive;
        codecType = CLR_SCALAR[field.enumType?.underlying ?? 'int32'];
        break;
      case 'custom':
        kind = KIND.primitive;
        codecType = OBJECT_NAME;
        break;
      default:
        kind = KIND.primitive;
        codecType = memberType;
        break;
    }
  }

  const fixedLength = field.fixedLength ?? 0;
  let prefixInt: number;
  if (kind === KIND.string || kind === KIND.bytes) {
    prefixInt = fixedLength > 0 ? PREFIX_INT.none : PREFIX_INT[resolvePrefix(field, model)];
  } else if (kind === KIND.array || kind === KIND.list) {
    prefixInt = PREFIX_INT[resolvePrefix(field, model)];
  } else {
    prefixInt = PREFIX_INT.varUInt32; // ScribeMemberPlan.Prefix field default.
  }

  return {
    field,
    kind,
    memberType,
    codecType,
    isEnum,
    endian: resolveEndian(field, model),
    format: field.format ?? 'default',
    prefixInt,
    fixedLength,
    bitOffset: field.bitOffset ?? 0,
    bitWidth: field.bitWidth ?? 0,
    isBitField,
    countFrom: field.countFrom ?? null,
    when: field.when !== undefined ? canonicalWhen(field, model) : null,
    optional: field.optional ?? false,
    padAfter: field.padAfter ?? 0,
    textEncoding: field.textEncoding ?? 'utf8',
    converterSegment:
      field.converterName !== undefined
        ? 'named:' + field.converterName
        : field.converter
          ? field.converter.name ?? 'custom'
          : '-',
    inlineConverter: field.converterName ?? null,
  };
}

function fnv1a64(text: string): string {
  let hash = 14695981039346656037n;
  const prime = 1099511628211n;
  const mask = (1n << 64n) - 1n;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/**
 * Stable 64-bit layout hash (16 lowercase hex chars) covering everything that
 * affects wire bytes. Member names are excluded except CountFrom/When targets.
 * For .NET-interoperable fingerprints, name models/enums with their .NET full
 * type names (e.g. 'MyApp.Messages.PlayerState').
 */
export function layoutHash(model: ModelDef | UnionDef): string {
  let out = `${model.name};`;
  if (isUnionDef(model)) {
    out += 'union|';
    const cases = Object.entries(model.cases).sort((a, b) => Number(a[0]) - Number(b[0]));
    for (const [tag, caseModel] of cases) {
      out += `${tag}:${caseModel.name};`;
    }
    return fnv1a64(out);
  }
  for (const field of sortedFields(model)) {
    const m = resolveMember(field, model);
    out +=
      [
        field.order,
        m.kind,
        m.memberType,
        m.codecType,
        m.isEnum ? 1 : 0,
        m.endian === 'little' ? 0 : 1,
        FORMAT_INT[m.format],
        m.prefixInt,
        m.fixedLength,
        m.bitOffset,
        m.bitWidth,
        m.countFrom ?? '-',
        m.when ?? '-',
        m.optional ? 1 : 0,
        m.padAfter,
        ENCODING_INT[m.textEncoding],
        m.converterSegment,
      ].join('|') + ';';
  }
  return fnv1a64(out);
}

/** Alias matching the .NET ScribeProtocol.Fingerprint name. */
export function fingerprint(model: ModelDef | UnionDef): string {
  return layoutHash(model);
}

/**
 * Throws ScribeHandshakeError when the remote fingerprint differs from the
 * local model's — the peer speaks another protocol version.
 */
export function ensureCompatible(model: ModelDef | UnionDef, remoteFingerprint: string): void {
  const local = layoutHash(model);
  if (local !== remoteFingerprint) {
    throw new ScribeHandshakeError(model.name, local, remoteFingerprint);
  }
}

function bitStorageBits(members: ResolvedMember[], order: number): number {
  let highest = 0;
  for (const m of members) {
    if (m.isBitField && m.field.order === order) {
      highest = Math.max(highest, m.bitOffset + m.bitWidth);
    }
  }
  return highest <= 8 ? 8 : highest <= 16 ? 16 : highest <= 32 ? 32 : 64;
}

/**
 * Human-readable resolved wire layout, mirroring ScribeDebug.DumpLayout:
 * one line per member with order, type, endianness, framing and bit packing.
 */
export function dumpLayout(model: ModelDef | UnionDef): string {
  const lines: string[] = [];
  if (isUnionDef(model)) {
    lines.push(`${model.name} (0 members)`);
    const cases = Object.entries(model.cases).sort((a, b) => Number(a[0]) - Number(b[0]));
    for (const [tag, caseModel] of cases) {
      lines.push(`  [tag ${tag}] ${caseModel.name}`);
    }
    return lines.join('\n') + '\n';
  }
  const members = sortedFields(model).map((f) => resolveMember(f, model));
  lines.push(`${model.name} (${members.length} members)`);
  for (const m of members) {
    const endianName = m.endian === 'little' ? 'Little' : 'Big';
    let details = m.memberType;
    if (m.isBitField) {
      details += `, bits ${m.bitOffset}+${m.bitWidth} of ${bitStorageBits(members, m.field.order)} (${endianName})`;
    } else if (m.kind === KIND.nested) {
      details += `, nested (${endianName} default)`;
    } else {
      details += `, ${endianName}`;
    }
    if (m.format !== 'default') details += `, ${FORMAT_NAME[m.format]}`;
    if (m.kind === KIND.string || m.kind === KIND.bytes || m.kind === KIND.array || m.kind === KIND.list) {
      details += m.fixedLength > 0 ? `, fixed ${m.fixedLength}` : `, prefix ${PREFIX_NAME[m.prefixInt]}`;
    }
    if (m.countFrom !== null) details += `, count from ${m.countFrom}`;
    if (m.when !== null) details += `, when ${m.when}`;
    if (m.inlineConverter !== null) details += `, inline converter '${m.inlineConverter}'`;
    else if (m.field.converter) details += `, converter ${m.converterSegment}`;
    if (m.textEncoding !== 'utf8') details += `, ${ENCODING_NAME[m.textEncoding]}`;
    if (m.optional) details += ', optional';
    if (m.padAfter > 0) details += `, pad ${m.padAfter}`;
    lines.push(`  [${m.field.order}] ${m.field.name} : ${details}`);
  }
  return lines.join('\n') + '\n';
}

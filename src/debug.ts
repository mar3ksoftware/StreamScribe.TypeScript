// Debug tooling mirroring ScribeDebug in .NET: wire baselines
// (DumpBaseline / VerifyBaseline / BaselinesMatch) and Inspect, the annotated
// hex-dump that decodes bytes member by member with byte spans.

import { resolveNamedConverter } from './converters.js';
import { ScribeFormatError, ScribeTruncatedInputError } from './errors.js';
import { canonicalWhen } from './layout.js';
import { resolveOptions } from './options.js';
import { isSignedScalar, readPrimitive, underlyingOf } from './primitives.js';
import { WireReader } from './reader.js';
import { decodeFixedText, decodeText } from './text.js';
import { resolveEndian, resolvePrefix } from './types.js';
import type {
  Endian,
  FieldDef,
  IntFormat,
  ModelDef,
  ScalarType,
  ScribeOptions,
  TypeOptions,
  UnionDef,
} from './types.js';
import { evaluateWhen, getWhen } from './when.js';

type PlanLike = ModelDef | UnionDef;

function isUnionDef(model: PlanLike): model is UnionDef {
  return 'cases' in model;
}

function shortName(fullName: string): string {
  const dot = fullName.lastIndexOf('.');
  return dot >= 0 ? fullName.slice(dot + 1) : fullName;
}

function sortedFields(model: ModelDef): FieldDef[] {
  return [...model.fields].sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return (a.bitOffset ?? 0) - (b.bitOffset ?? 0);
  });
}

function nestedPlanOf(t: TypeOptions): PlanLike | undefined {
  if (t.type === 'model') return t.model;
  if (t.type === 'union') return t.union;
  if (t.type === 'array') return nestedPlanOf(t.element ?? { type: 'int32' });
  return undefined;
}

// ---------------------------------------------------------------------------
// Wire baseline (ScribeDebug.DumpBaseline / VerifyBaseline / BaselinesMatch).

interface BaselineEntry {
  members: Map<string, number>;
  cases: { tag: number; caseName: string }[];
}

const BASELINE_HEADER_1 = "# StreamScribe wire baseline v1. Lines: 'Type.Member: Order' and 'Type#tag: Case'.";
const BASELINE_HEADER_2 =
  '# Regenerate with ScribeDebug.DumpBaseline() only for intentional protocol changes and review the diff.';

function parseBaseline(text: string): Map<string, BaselineEntry> {
  const result = new Map<string, BaselineEntry>();
  const lines = text.split('\n');
  const parseIntStrict = (s: string): number | null => (/^[+-]?\d+$/.test(s) ? Number(s) : null);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const colon = line.lastIndexOf(':');
    if (colon < 0) throw new ScribeFormatError(`Malformed baseline line ${i + 1}: '${line}'.`);
    const left = line.slice(0, colon).trim();
    const right = line.slice(colon + 1).trim();
    const hash = left.indexOf('#');
    if (hash >= 0) {
      const unionTypeName = left.slice(0, hash);
      const tag = parseIntStrict(left.slice(hash + 1).trim());
      if (tag === null || right.length === 0) {
        throw new ScribeFormatError(`Malformed baseline line ${i + 1}: '${line}'.`);
      }
      let entry = result.get(unionTypeName);
      if (!entry) {
        entry = { members: new Map(), cases: [] };
        result.set(unionTypeName, entry);
      }
      entry.cases.push({ tag, caseName: right });
    } else {
      const dot = left.lastIndexOf('.');
      const order = parseIntStrict(right);
      if (dot < 0 || order === null) {
        throw new ScribeFormatError(`Malformed baseline line ${i + 1}: '${line}'.`);
      }
      const memberTypeName = left.slice(0, dot);
      const memberName = left.slice(dot + 1);
      let entry = result.get(memberTypeName);
      if (!entry) {
        entry = { members: new Map(), cases: [] };
        result.set(memberTypeName, entry);
      }
      entry.members.set(memberName, order);
    }
  }
  return result;
}

function collectBaselinePlans(roots: PlanLike[]): PlanLike[] {
  const ordered: PlanLike[] = [];
  const seen = new Set<string>();
  const queue: PlanLike[] = [];
  const tryAdd = (plan: PlanLike): boolean => {
    if (seen.has(plan.name)) return false;
    seen.add(plan.name);
    ordered.push(plan);
    queue.push(plan);
    return true;
  };
  for (const root of roots) tryAdd(root);
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (isUnionDef(current)) {
      for (const caseModel of Object.values(current.cases)) tryAdd(caseModel);
      continue;
    }
    for (const field of current.fields) {
      const nested = nestedPlanOf(field);
      if (nested) tryAdd(nested);
    }
  }
  return ordered;
}

/**
 * Dumps the wire baseline for protocol entry points: one sorted line per
 * member (`Type.Member: Order`) and per union case (`Type#tag: Case`), with
 * nested and case types followed transitively. LF endings, no trailing newline.
 */
export function dumpBaseline(roots: PlanLike[]): string {
  const ordered = collectBaselinePlans(roots);
  ordered.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const lines: string[] = [BASELINE_HEADER_1, BASELINE_HEADER_2];
  for (const plan of ordered) {
    if (isUnionDef(plan)) {
      const cases = Object.entries(plan.cases).sort((a, b) => Number(a[0]) - Number(b[0]));
      for (const [tag, caseModel] of cases) {
        lines.push(`${plan.name}#${tag}: ${caseModel.name}`);
      }
      continue;
    }
    const members = sortedFields(plan).sort((a, b) => {
      if (a.order !== b.order) return a.order - b.order;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    for (const member of members) {
      lines.push(`${plan.name}.${member.name}: ${member.order}`);
    }
  }
  return lines.join('\n');
}

function formatCases(cases: Map<number, string>): string {
  const tags = [...cases.keys()].sort((a, b) => a - b);
  return tags.map((tag) => `${tag}:${cases.get(tag)}`).join(',');
}

/**
 * Verifies a checked-in baseline against the current models. Removing a type
 * or member, renumbering, changing a union case set, or adding a required
 * member throws; adding an optional member and new model types are allowed.
 */
export function verifyBaseline(baselineText: string, roots: PlanLike[]): void {
  const baseline = parseBaseline(baselineText);
  const current = new Map<string, PlanLike>();
  for (const plan of collectBaselinePlans(roots)) current.set(plan.name, plan);

  const problems: string[] = [];
  for (const [typeName, baseEntry] of baseline) {
    const plan = current.get(typeName);
    if (!plan) {
      problems.push(`Type '${typeName}' is in the baseline but no longer reachable from the protocol roots.`);
      continue;
    }
    const fields = isUnionDef(plan) ? [] : plan.fields;
    const byName = new Map<string, FieldDef>();
    for (const f of fields) byName.set(f.name, f);
    for (const [memberName, baseOrder] of baseEntry.members) {
      const member = byName.get(memberName);
      if (!member) {
        problems.push(`Member '${typeName}.${memberName}' was removed (baseline order ${baseOrder}).`);
      } else if (member.order !== baseOrder) {
        problems.push(
          `Member '${typeName}.${memberName}' moved from order ${baseOrder} to ${member.order}. Renumbering breaks the wire format.`,
        );
      }
    }
    for (const member of fields) {
      if (!baseEntry.members.has(member.name) && !member.optional) {
        problems.push(
          `Member '${typeName}.${member.name}' (order ${member.order}) is new and required. Only optional members may be added.`,
        );
      }
    }
    const baseCases = new Map<number, string>();
    for (const c of baseEntry.cases) baseCases.set(c.tag, c.caseName);
    const currentCases = new Map<number, string>();
    if (isUnionDef(plan)) {
      for (const [tag, caseModel] of Object.entries(plan.cases)) {
        currentCases.set(Number(tag), caseModel.name);
      }
    }
    const equal =
      baseCases.size === currentCases.size &&
      [...baseCases.entries()].every(([tag, name]) => currentCases.get(tag) === name);
    if (!equal) {
      problems.push(
        `Union '${typeName}' changed case set (baseline [${formatCases(baseCases)}], now [${formatCases(currentCases)}]). Case changes break the wire format.`,
      );
    }
  }
  if (problems.length > 0) {
    throw new ScribeFormatError('Wire baseline drift detected:\n- ' + problems.join('\n- '));
  }
}

/** Checks whether two saved baselines record the same member orders and union case sets (ignores line order and comments). */
export function baselinesMatch(expected: string, actual: string): boolean {
  const left = parseBaseline(expected);
  const right = parseBaseline(actual);
  if (left.size !== right.size) return false;
  for (const [typeName, entry] of left) {
    const other = right.get(typeName);
    if (!other || entry.members.size !== other.members.size) return false;
    for (const [member, order] of entry.members) {
      if (other.members.get(member) !== order) return false;
    }
    const byTagName = (a: { tag: number; caseName: string }, b: { tag: number; caseName: string }): number =>
      a.tag !== b.tag ? a.tag - b.tag : a.caseName < b.caseName ? -1 : a.caseName > b.caseName ? 1 : 0;
    const aCases = [...entry.cases].sort(byTagName);
    const bCases = [...other.cases].sort(byTagName);
    if (aCases.length !== bCases.length) return false;
    for (let i = 0; i < aCases.length; i++) {
      if (aCases[i].tag !== bCases[i].tag || aCases[i].caseName !== bCases[i].caseName) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Inspect: annotated hex-dump walk (ScribeDebug.Inspect).

const MAX_INSPECT_LINES = 20000;
const MAX_INSPECT_HEX_BYTES = 16;
const MAX_INSPECT_PREVIEW_CHARS = 48;

const CLR_SHORT: Record<ScalarType, string> = {
  bool: 'Boolean',
  byte: 'Byte',
  sbyte: 'SByte',
  int16: 'Int16',
  uint16: 'UInt16',
  char: 'Char',
  int32: 'Int32',
  uint32: 'UInt32',
  int64: 'Int64',
  uint64: 'UInt64',
  float16: 'Half',
  float32: 'Single',
  float64: 'Double',
  guid: 'Guid',
  datetime: 'DateTime',
  timespan: 'TimeSpan',
  datetimeoffset: 'DateTimeOffset',
  decimal: 'Decimal',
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

const PREFIX_NAME: Record<string, string> = {
  varUInt32: 'VarUInt32',
  u8: 'U8',
  u16: 'U16',
  u32: 'U32',
  none: 'None',
};

const ENCODING_NAME: Record<string, string> = { utf8: 'Utf8', ascii: 'Ascii', latin1: 'Latin1', utf16: 'Utf16' };

/** Errors that propagate out of inspect (unknown union tag, depth cap) instead of becoming markers. */
class FatalInspectError extends ScribeFormatError {}

function endianName(endian: Endian): string {
  return endian === 'little' ? 'Little' : 'Big';
}

function truncatePreview(text: string): string {
  return text.length > MAX_INSPECT_PREVIEW_CHARS ? text.slice(0, MAX_INSPECT_PREVIEW_CHARS) + '…' : text;
}

function hexPreview(bytes: Uint8Array): string {
  if (bytes.length === 0) return '<empty>';
  const shown = bytes.subarray(0, Math.min(8, bytes.length));
  let hex = '';
  for (const b of shown) hex += b.toString(16).padStart(2, '0');
  return bytes.length > 8 ? hex + '…' : hex;
}

const TICKS_PER_MS = 10000n;
const EPOCH_TICKS_1970 = 621355968000000000n;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatFraction(ticksRemainder: bigint): string {
  // ticksRemainder: sub-second ticks (0..9,999,999), rendered trimmed like .NET.
  if (ticksRemainder === 0n) return '';
  return '.' + ticksRemainder.toString().padStart(7, '0').replace(/0+$/, '');
}

function formatDateTimeTicks(totalTicks: bigint): string {
  const ms = totalTicks / TICKS_PER_MS;
  const d = new Date(Number(ms));
  const frac = totalTicks - ms * TICKS_PER_MS;
  const date = `${pad2(d.getUTCMonth() + 1)}/${pad2(d.getUTCDate())}/${String(d.getUTCFullYear()).padStart(4, '0')}`;
  const time = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
  return `${date} ${time}${formatFraction(frac >= 0n ? frac : -frac)}`;
}

function formatTimeSpan(ticks: bigint): string {
  const negative = ticks < 0n;
  let rest = negative ? -ticks : ticks;
  const fracTicks = rest % 10000000n;
  rest /= 10000000n;
  const seconds = Number(rest % 60n);
  rest /= 60n;
  const minutes = Number(rest % 60n);
  rest /= 60n;
  const hours = Number(rest % 24n);
  const days = rest / 24n;
  const hms = `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}${formatFraction(fracTicks)}`;
  return `${negative ? '-' : ''}${days > 0n ? `${days}.` : ''}${hms}`;
}

function previewValue(value: unknown, hint: ScalarType | null): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Uint8Array) return `byte[${value.length}] ${hexPreview(value)}`;
  if (typeof value === 'string') {
    if (hint === 'decimal' || hint === 'guid' || hint === 'char') return truncatePreview(value);
    return '"' + truncatePreview(value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')) + '"';
  }
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'bigint') {
    return truncatePreview(hint === 'timespan' ? formatTimeSpan(value) : value.toString());
  }
  if (typeof value === 'number') return truncatePreview(String(value));
  if (value instanceof Date) return truncatePreview(formatDateTimeTicks(BigInt(value.getTime()) * TICKS_PER_MS + EPOCH_TICKS_1970));
  if (typeof value === 'object' && 'ticks' in value && 'offsetMinutes' in value) {
    const dto = value as { ticks: bigint; offsetMinutes: number };
    const local = formatDateTimeTicks(dto.ticks + BigInt(dto.offsetMinutes) * 600000000n);
    const sign = dto.offsetMinutes < 0 ? '-' : '+';
    const abs = Math.abs(dto.offsetMinutes);
    return truncatePreview(`${local}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`);
  }
  return truncatePreview(String(value));
}

/**
 * One structured row of an inspect walk: a decoded member (or a marker for
 * absent/truncated data) with its byte span in the inspected buffer. The data
 * behind {@link inspect}'s text dump, for callers that render, filter, or
 * navigate the decode themselves. Spans are half-open `[offset, endOffset)`
 * ranges; nested members repeat the parent span or their own sub-range
 * exactly as the text dump reports them.
 */
export interface ScribeInspectEntry {
  /** Byte offset where this entry starts, or -1 for markers (no span). */
  offset: number;
  /** End offset (exclusive), or -1 for markers. */
  endOffset: number;
  /** Dotted member path (empty only for the too-many-entries cap marker). */
  path: string;
  /** Encoding description; for markers, the note without angle brackets (e.g. `absent: end of input`). */
  description: string;
  /** Decoded-value preview exactly as the text dump renders it, or null when the entry carries no value. */
  preview: string | null;
  /** Whether this entry is a marker (absent member, truncated/malformed tail, cap) rather than a decoded member. */
  isMarker: boolean;
}

class InspectWalk {
  output = '';
  entries: ScribeInspectEntry[] = [];
  lines = 0;
  capped = false;

  constructor(
    private readonly reader: WireReader,
    private readonly data: Uint8Array,
    private readonly options: Required<ScribeOptions>,
  ) {}

  private hexSpan(start: number, end: number): string {
    const from = Math.min(start, this.data.length);
    const to = Math.min(end, this.data.length);
    if (to <= from) return '';
    const slice = this.data.subarray(from, to);
    let hex = '';
    const shown = Math.min(slice.length, MAX_INSPECT_HEX_BYTES);
    for (let i = 0; i < shown; i++) hex += slice[i].toString(16).padStart(2, '0');
    return slice.length > MAX_INSPECT_HEX_BYTES ? hex + '…' : hex;
  }

  /** Appends one inspected member line (offset span, path, description, optional preview and hex) to the report. */
  line(start: number, end: number, path: string, description: string, preview: string | null): void {
    if (this.capped) return;
    if (this.lines >= MAX_INSPECT_LINES) {
      this.capped = true;
      this.output += '<... truncated: too many entries>\n';
      this.entries.push({ offset: -1, endOffset: -1, path: '', description: 'truncated: too many entries', preview: null, isMarker: true });
      return;
    }
    this.lines++;
    this.entries.push({ offset: start, endOffset: end, path, description, preview, isMarker: false });
    let text = `${start.toString(16).padStart(4, '0')}..${end.toString(16).padStart(4, '0')}  ${path} : ${description}`;
    if (preview !== null) text += ` = ${preview}`;
    const hex = this.hexSpan(start, end);
    if (hex.length > 0) text += `  | ${hex}`;
    this.output += text + '\n';
  }

  /** Appends a marker line to the inspection report. */
  marker(path: string, note: string): void {
    if (this.capped) return;
    if (this.lines >= MAX_INSPECT_LINES) {
      this.capped = true;
      this.output += '<... truncated: too many entries>\n';
      this.entries.push({ offset: -1, endOffset: -1, path: '', description: 'truncated: too many entries', preview: null, isMarker: true });
      return;
    }
    this.lines++;
    this.entries.push({ offset: -1, endOffset: -1, path, description: note, preview: null, isMarker: true });
    this.output += `----..----  ${path} : <${note}>\n`;
  }

  /** Walks a model/union plan at the current offset, appending inspected entries and advancing the cursor. */
  plan(plan: PlanLike, path: string, depth: number): void {
    if (depth > this.options.maxDepth) {
      throw new FatalInspectError(
        `Maximum deserialization depth ${this.options.maxDepth} exceeded at '${path}'. The data is nested deeper than allowed.`,
      );
    }
    if (isUnionDef(plan)) {
      this.union(plan, path, depth);
      return;
    }
    const model = plan;
    const fields = sortedFields(model);
    const values: unknown[] = new Array(fields.length).fill(undefined);
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      if (field.bitWidth !== undefined) {
        const group = fields.filter((f) => f.order === field.order && f.bitWidth !== undefined);
        const endian = resolveEndian(group[0], model);
        const storage = bitStorage(group);
        const start = this.reader.position;
        const packed = this.readUnit(storage, endian);
        const end = this.reader.position;
        group.forEach((gf, k) => {
          const value = decodeBits(packed, gf);
          values[i + k] = value;
          this.line(
            start,
            end,
            `${path}.${gf.name}`,
            `bits ${gf.bitOffset ?? 0}+${gf.bitWidth} of ${storage} (${endianName(endian)})`,
            previewValue(value, underlyingOf(gf)),
          );
        });
        i += group.length - 1;
        continue;
      }
      if (field.optional && this.reader.remaining === 0) {
        this.marker(`${path}.${field.name}`, 'absent: end of input');
        break;
      }
      if (field.when !== undefined) {
        const condition = getWhen(field, model);
        const owner: Record<string, unknown> = {};
        fields.forEach((f, idx) => {
          owner[f.name] = values[idx];
        });
        if (!evaluateWhen(condition, owner)) {
          const canonical = canonicalWhen(field, model);
          const note =
            condition.op === 'truthy'
              ? `absent: When '${canonical}' was not true`
              : `absent: condition '${canonical}' was not satisfied`;
          this.marker(`${path}.${field.name}`, note);
          continue;
        }
      }
      values[i] = this.member(field, model, path, values, fields, depth);
      if ((field.padAfter ?? 0) > 0) {
        const padStart = this.reader.position;
        this.reader.skip(field.padAfter!);
        this.line(padStart, this.reader.position, `${path}.${field.name}`, `pad ${field.padAfter}`, null);
      }
    }
  }

  private union(union: UnionDef, path: string, depth: number): void {
    const start = this.reader.position;
    const tag = this.reader.readVarUInt32();
    const end = this.reader.position;
    const caseModel = union.cases[tag];
    if (!caseModel) {
      throw new FatalInspectError(
        `Unknown union tag ${tag} for '${union.name}'. The peer speaks a newer protocol version; update this end.`,
      );
    }
    this.line(start, end, path, 'union tag', `${tag} (${caseModel.name})`);
    this.plan(caseModel, path, depth + 1);
  }

  private readUnit(storage: number, endian: Endian): bigint {
    switch (storage) {
      case 8:
        return BigInt(this.reader.readUInt8());
      case 16:
        return BigInt(this.reader.readUInt16(endian));
      case 32:
        return BigInt(this.reader.readUInt32(endian));
      default:
        return this.reader.readUInt64(endian);
    }
  }

  private countFromValue(field: FieldDef, fields: FieldDef[], values: unknown[]): number {
    const idx = fields.findIndex((f) => f.name === field.countFrom);
    const raw = idx >= 0 ? values[idx] : undefined;
    return this.reader.checkLength(Number(raw));
  }

  private framing(field: FieldDef, model: ModelDef): string {
    if ((field.fixedLength ?? 0) > 0) return `fixed ${field.fixedLength}`;
    if (field.countFrom !== undefined) return `count from ${field.countFrom}`;
    return `prefix ${PREFIX_NAME[resolvePrefix(field, model)]}`;
  }

  private member(
    field: FieldDef,
    model: ModelDef,
    path: string,
    values: unknown[],
    fields: FieldDef[],
    depth: number,
  ): unknown {
    const at = `${path}.${field.name}`;
    const endian = resolveEndian(field, model);
    const hint: ScalarType | null =
      field.type === 'enum' || isScalarType(field.type) ? underlyingOf(field) : null;

    if (field.converterName !== undefined && !field.converter) {
      const start = this.reader.position;
      const converter = resolveNamedConverter(field.converterName, field.type, field.name);
      const value = converter.read(this.reader, { endian, options: this.options });
      this.line(start, this.reader.position, at, `inline converter '${field.converterName}'`, previewValue(value, hint));
      return value;
    }
    if (field.converter) {
      const start = this.reader.position;
      const value = field.converter.read(this.reader, { endian, options: this.options });
      this.line(
        start,
        this.reader.position,
        at,
        `converter ${field.converter.name ?? 'custom'}`,
        previewValue(value, hint),
      );
      return value;
    }

    switch (field.type) {
      case 'string': {
        const start = this.reader.position;
        const text = this.readStringLike(field, model, fields, values, endian);
        this.line(
          start,
          this.reader.position,
          at,
          `string (${ENCODING_NAME[field.textEncoding ?? 'utf8']}, ${this.framing(field, model)})`,
          previewValue(text, null),
        );
        return text;
      }
      case 'bytes': {
        const start = this.reader.position;
        const bytes = this.readBytesLike(field, model, fields, values, endian);
        this.line(start, this.reader.position, at, `bytes (${this.framing(field, model)})`, previewValue(bytes, null));
        return bytes;
      }
      case 'array': {
        if (depth + 1 > this.options.maxDepth) {
          throw new FatalInspectError(
            `Maximum deserialization depth ${this.options.maxDepth} exceeded at '${at}'. The data is nested deeper than allowed.`,
          );
        }
        const countStart = this.reader.position;
        let count: number;
        if ((field.fixedLength ?? 0) > 0) count = this.reader.checkLength(field.fixedLength!);
        else if (field.countFrom !== undefined) count = this.countFromValue(field, fields, values);
        else count = this.reader.readLengthPrefix(resolvePrefix(field, model), endian);
        const kindName = field.collection === 'list' ? 'list' : 'array';
        this.line(countStart, this.reader.position, at, `${kindName} of ${describeElement(field, model)} [${count}]`, null);
        for (let n = 0; n < count; n++) {
          this.element(field, model, `${at}[${n}]`, depth + 1);
        }
        return null;
      }
      case 'model': {
        this.line(this.reader.position, this.reader.position, at, `nested ${field.model!.name}`, null);
        this.plan(field.model!, at, depth + 1);
        return null;
      }
      case 'union': {
        this.line(this.reader.position, this.reader.position, at, `nested ${field.union!.name}`, null);
        this.plan(field.union!, at, depth + 1);
        return null;
      }
      default: {
        const start = this.reader.position;
        const value = readPrimitive(this.reader, field, endian);
        this.line(start, this.reader.position, at, describePrimitive(field, model), previewValue(value, hint));
        return value;
      }
    }
  }

  private readStringLike(
    field: FieldDef,
    model: ModelDef,
    fields: FieldDef[],
    values: unknown[],
    endian: Endian,
  ): string {
    const encoding = field.textEncoding ?? 'utf8';
    if ((field.fixedLength ?? 0) > 0) {
      this.reader.checkLength(field.fixedLength!);
      return decodeFixedText(this.reader.readFixedBytes(field.fixedLength!), encoding, endian);
    }
    const count =
      field.countFrom !== undefined
        ? this.countFromValue(field, fields, values)
        : this.reader.readLengthPrefix(resolvePrefix(field, model), endian);
    return decodeText(this.reader.readBytesExact(count), encoding, endian);
  }

  private readBytesLike(
    field: FieldDef,
    model: ModelDef,
    fields: FieldDef[],
    values: unknown[],
    endian: Endian,
  ): Uint8Array {
    if ((field.fixedLength ?? 0) > 0) {
      this.reader.checkLength(field.fixedLength!);
      return this.reader.readFixedBytes(field.fixedLength!);
    }
    const count =
      field.countFrom !== undefined
        ? this.countFromValue(field, fields, values)
        : this.reader.readLengthPrefix(resolvePrefix(field, model), endian);
    return this.reader.readBytesExact(count);
  }

  private element(field: FieldDef, model: ModelDef, path: string, depth: number): void {
    const el = field.element!;
    const endian = resolveEndian(field, model);
    if (el.type === 'model') {
      this.line(this.reader.position, this.reader.position, path, `nested ${el.model!.name}`, null);
      this.plan(el.model!, path, depth);
      return;
    }
    if (el.type === 'union') {
      this.line(this.reader.position, this.reader.position, path, `nested ${el.union!.name}`, null);
      this.plan(el.union!, path, depth);
      return;
    }
    if (el.type === 'string') {
      const start = this.reader.position;
      const count = this.reader.readLengthPrefix(resolvePrefix(field, model), endian);
      const text = decodeText(this.reader.readBytesExact(count), el.textEncoding ?? 'utf8', endian);
      this.line(start, this.reader.position, path, 'string element', previewValue(text, null));
      return;
    }
    const start = this.reader.position;
    const value = readPrimitive(this.reader, el, endian);
    const format = field.format && field.format !== 'default' ? `, ${FORMAT_NAME[field.format]}` : '';
    const description = `${describeElement(field, model)} (${endianName(endian)}${format})`;
    this.line(start, this.reader.position, path, description, previewValue(value, isScalarType(el.type) || el.type === 'enum' ? underlyingOf(el) : null));
  }
}

function isScalarType(type: string): type is ScalarType {
  return !(type in { string: 1, bytes: 1, enum: 1, model: 1, union: 1, array: 1, custom: 1 });
}

function bitStorage(group: FieldDef[]): number {
  let highest = 0;
  for (const f of group) highest = Math.max(highest, (f.bitOffset ?? 0) + (f.bitWidth ?? 0));
  return highest <= 8 ? 8 : highest <= 16 ? 16 : highest <= 32 ? 32 : 64;
}

function decodeBits(unit: bigint, field: FieldDef): unknown {
  const width = BigInt(field.bitWidth ?? 0);
  const offset = BigInt(field.bitOffset ?? 0);
  let raw = (unit >> offset) & ((1n << width) - 1n);
  const scalar = underlyingOf(field);
  if (field.type === 'bool') return raw !== 0n;
  if (isSignedScalar(scalar) && width >= 1n && raw >= (1n << (width - 1n))) {
    raw -= 1n << width;
  }
  return scalar === 'int64' || scalar === 'uint64' ? raw : Number(raw);
}

function enumShortName(field: TypeOptions): string {
  return field.enumType?.name ? shortName(field.enumType.name) : CLR_SHORT[field.enumType?.underlying ?? 'int32'];
}

function describePrimitive(field: FieldDef, model: ModelDef): string {
  const codec =
    field.type === 'enum'
      ? `enum ${enumShortName(field)} as ${CLR_SHORT[field.enumType?.underlying ?? 'int32']}`
      : CLR_SHORT[underlyingOf(field)];
  const format = field.format && field.format !== 'default' ? `, ${FORMAT_NAME[field.format]}` : '';
  return `${codec} (${endianName(resolveEndian(field, model))}${format})`;
}

function describeElement(field: FieldDef, model: ModelDef): string {
  const el = field.element!;
  void model;
  if (el.type === 'model') return el.model!.name;
  if (el.type === 'union') return el.union!.name;
  if (el.type === 'string') return 'string';
  if (el.type === 'enum') return `enum ${enumShortName(el)} as ${CLR_SHORT[el.enumType?.underlying ?? 'int32']}`;
  return CLR_SHORT[underlyingOf(el)];
}

/**
 * Decodes `bytes` as `model` and describes every member's byte span, encoding
 * and decoded value (annotated hex-dump, LF endings, no trailing newline).
 * Absent Optional/When members appear as `<absent: ...>` markers; truncated or
 * malformed input ends the dump with a `<truncated: ...>` / `<malformed: ...>`
 * marker instead of throwing. Unknown union tags and depth-cap violations throw.
 */
function inspectCore(model: PlanLike, bytes: Uint8Array, options?: ScribeOptions): { text: string; entries: ScribeInspectEntry[] } {
  const opts = resolveOptions(options);
  const reader = new WireReader(bytes, opts.maxArrayLength);
  const walk = new InspectWalk(reader, bytes, opts);
  const label = model.name;
  let incomplete = false;
  try {
    walk.plan(model, label, 0);
  } catch (err) {
    if (err instanceof FatalInspectError) throw err;
    if (err instanceof ScribeTruncatedInputError) {
      walk.marker(label, 'truncated: ' + err.message);
      incomplete = true;
    } else if (err instanceof ScribeFormatError && !/exceeds the maximum/.test(err.message)) {
      walk.marker(label, 'malformed: ' + err.message);
      incomplete = true;
    } else {
      throw err;
    }
  }
  if (!incomplete && !walk.capped && reader.remaining > 0) {
    walk.line(reader.position, bytes.length, `${label}.<end>`, `trailing ${reader.remaining} byte(s) ignored`, null);
  }
  return { text: walk.output.replace(/[\n\r]+$/, ''), entries: walk.entries };
}

export function inspect(model: PlanLike, bytes: Uint8Array, options?: ScribeOptions): string {
  return inspectCore(model, bytes, options).text;
}

/**
 * Decodes `bytes` as `model` and returns the structured equivalent of
 * {@link inspect}: one {@link ScribeInspectEntry} per member, in stream order,
 * with markers for absent/truncated data. Text rendering and error behavior
 * are identical to {@link inspect}.
 */
export function inspectEntries(model: PlanLike, bytes: Uint8Array, options?: ScribeOptions): ScribeInspectEntry[] {
  return inspectCore(model, bytes, options).entries;
}

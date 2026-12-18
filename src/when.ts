// Conditional members (WIRE-SPEC section 8): grammar is a bare member name
// (bool true / integral non-zero) or "Member == literal" / "Member !=
// literal", where literals are booleans, enum member names, or integers
// (decimal or 0x hex).

import { ScribeFormatError } from './errors.js';
import type { FieldDef, ModelDef } from './types.js';

/** A parsed `when` condition: a source member plus truthiness or an equality/inequality test against a literal. */
export interface WhenCondition {
  source: string;
  op: 'eq' | 'ne' | 'truthy';
  literal?: unknown;
}

// ---------------------------------------------------------------------------

const whenCache = new WeakMap<FieldDef, WhenCondition>();

function parseWhenLiteral(text: string, source: FieldDef): unknown {
  const t = text.trim();
  if (source.type === 'bool') {
    if (t === 'true') return true;
    if (t === 'false') return false;
    throw new ScribeFormatError(`When literal '${text}' is not a boolean (member '${source.name}').`);
  }
  if (source.type === 'enum' && source.enumType?.values && t in source.enumType.values) {
    return source.enumType.values[t];
  }
  if (/^-?0x[0-9a-fA-F]+$/.test(t)) {
    const negative = t.startsWith('-');
    const v = BigInt(t.replace('-', ''));
    return negative ? -v : v;
  }
  if (/^-?\d+$/.test(t)) {
    // Keep 64-bit-range literals exact.
    try {
      const b = BigInt(t);
      return b <= BigInt(Number.MAX_SAFE_INTEGER) && b >= BigInt(Number.MIN_SAFE_INTEGER)
        ? Number(b)
        : b;
    } catch {
      return Number(t);
    }
  }
  if (source.type === 'enum') {
    throw new ScribeFormatError(
      `When literal '${text}' is not a known ${source.enumType?.underlying ?? 'enum'} member name or number (member '${source.name}').`,
    );
  }
  throw new ScribeFormatError(`When literal '${text}' is not an integer (member '${source.name}').`);
}

/** Parses (and caches) a field's `when` condition against its model. Throws `ScribeFormatError` for malformed conditions or unknown source members. */
export function getWhen(field: FieldDef, model: ModelDef): WhenCondition {
  const cached = whenCache.get(field);
  if (cached) return cached;
  const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:(==|!=)\s*(.+?)\s*)?$/.exec((field.when ?? '').trim());
  if (!match) {
    throw new ScribeFormatError(`Invalid When condition '${field.when}' on member '${field.name}'.`);
  }
  const sourceName = match[1];
  const source = model.fields.find((f) => f.name === sourceName);
  if (!source) {
    throw new ScribeFormatError(`When on member '${field.name}' refers to unknown member '${sourceName}'.`);
  }
  const condition: WhenCondition =
    match[2] === undefined
      ? { source: sourceName, op: 'truthy' }
      : {
          source: sourceName,
          op: match[2] === '==' ? 'eq' : 'ne',
          literal: parseWhenLiteral(match[3], source),
        };
  whenCache.set(field, condition);
  return condition;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (typeof a === 'boolean' || typeof b === 'boolean') return a === b;
  if (typeof a === 'bigint' || typeof b === 'bigint') {
    try {
      return BigInt(a as bigint | number) === BigInt(b as bigint | number);
    } catch {
      return false;
    }
  }
  return a === b;
}

/** Evaluates a parsed `when` condition against a partially decoded/encoded object (earlier members are already present). */
export function evaluateWhen(condition: WhenCondition, obj: Record<string, unknown>): boolean {
  const v = obj[condition.source];
  if (condition.op === 'truthy') {
    if (typeof v === 'bigint') return v !== 0n;
    return typeof v === 'boolean' ? v : v !== undefined && v !== null && (v as number) !== 0;
  }
  const eq = valuesEqual(v, condition.literal);
  return condition.op === 'eq' ? eq : !eq;
}

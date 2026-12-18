// JSON-Schema and TypeScript export of a model's JSON projection (mirrors
// ScribeSchema in .NET): property names and JSON/TS types, not byte layout.
// Optional and When-gated members are not required / become optional (?).

import type { EnumDef, FieldDef, ModelDef, ScalarType, TypeOptions, UnionDef } from './types.js';

function isUnionDef(model: ModelDef | UnionDef): model is UnionDef {
  return 'cases' in model;
}

/** Short type name: the part after the last '.' (ModelDef.name.FullName -> Name). */
function shortName(fullName: string): string {
  const dot = fullName.lastIndexOf('.');
  return dot >= 0 ? fullName.slice(dot + 1) : fullName;
}

function jsonString(value: string): string {
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function sortedFields(model: ModelDef): FieldDef[] {
  return [...model.fields].sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return (a.bitOffset ?? 0) - (b.bitOffset ?? 0);
  });
}

function sortedCases(union: UnionDef): { tag: number; model: ModelDef }[] {
  return Object.entries(union.cases)
    .map(([tag, model]) => ({ tag: Number(tag), model }))
    .sort((a, b) => a.tag - b.tag);
}

function nestedModelOf(t: TypeOptions): ModelDef | undefined {
  if (t.type === 'model') return t.model;
  if (t.type === 'array') return nestedModelOf(t.element ?? { type: 'int32' });
  return undefined;
}

// ---------------------------------------------------------------------------
// JSON Schema (compact form, key order matching the .NET exporter).

function enumValues(enumDef: EnumDef): (number | bigint)[] {
  if (!enumDef.values) return [];
  const values = Object.values(enumDef.values);
  values.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
  return values;
}

function primitiveSchema(type: ScalarType): string {
  switch (type) {
    case 'bool':
      return '{"type":"boolean"}';
    case 'char':
      return '{"type":"string"}';
    case 'guid':
      return '{"type":"string","format":"uuid"}';
    case 'datetime':
    case 'datetimeoffset':
      return '{"type":"string","format":"date-time"}';
    case 'timespan':
      return '{"type":"string","format":"duration"}';
    case 'float16':
    case 'float32':
    case 'float64':
    case 'decimal':
      return '{"type":"number"}';
    case 'byte':
    case 'uint16':
    case 'uint32':
      return '{"type":"integer","minimum":0}';
    case 'uint64':
      return '{"type":"integer","minimum":0}';
    default:
      return '{"type":"integer"}';
  }
}

function enumSchema(enumDef: EnumDef): string {
  const values = enumValues(enumDef);
  if (values.length === 0) return '{"type":"integer"}';
  return `{"type":"integer","enum":[${values.map((v) => String(v)).join(',')}]}`;
}

function appendTypeSchema(t: TypeOptions): string {
  switch (t.type) {
    case 'string':
      return '{"type":"string"}';
    case 'bytes':
      return '{"type":"string","contentEncoding":"base64"}';
    case 'array':
      return `{"type":"array","items":${appendElementSchema(t.element ?? { type: 'int32' })}}`;
    case 'model':
      return `{"$ref":"#/$defs/${t.model ? shortName(t.model.name) : ''}"}`;
    case 'union':
      // Mirrors .NET: $ref to the union root's $defs entry (an empty object schema).
      return `{"$ref":"#/$defs/${t.union ? shortName(t.union.name) : ''}"}`;
    case 'enum':
      return enumSchema(t.enumType ?? { underlying: 'int32' });
    case 'custom':
      return '{}';
    default:
      return primitiveSchema(t.type);
  }
}

function appendElementSchema(t: TypeOptions): string {
  return appendTypeSchema(t);
}

function appendMemberSchema(field: FieldDef): string {
  // Converter members are Primitive-kind in .NET: schema follows the member type.
  if ((field.converter || field.converterName !== undefined) && field.type !== 'custom') {
    const { converter: _converter, converterName: _converterName, ...rest } = field;
    return appendTypeSchema(rest);
  }
  return appendTypeSchema(field);
}

function objectSchema(model: ModelDef): string {
  const fields = sortedFields(model);
  let out = '"type":"object","properties":{';
  let first = true;
  for (const field of fields) {
    if (!first) out += ',';
    first = false;
    out += `${jsonString(field.name)}:${appendMemberSchema(field)}`;
  }
  out += '}';
  const required = fields.filter((f) => !f.optional && f.when === undefined).map((f) => f.name);
  if (required.length > 0) {
    out += `,"required":[${required.map(jsonString).join(',')}]`;
  }
  return out;
}

function collectDefs(root: ModelDef | UnionDef): Map<string, ModelDef | UnionDef> {
  const defs = new Map<string, ModelDef | UnionDef>();
  const visitModel = (model: ModelDef): void => {
    for (const field of model.fields) {
      visitType(field);
    }
  };
  const visitType = (t: TypeOptions): void => {
    if (t.type === 'union' && t.union) {
      // .NET CollectDefs adds the union plan itself, then its cases.
      if (!defs.has(t.union.name)) defs.set(t.union.name, t.union);
      for (const { model } of sortedCases(t.union)) visitCase(model);
      return;
    }
    const nested = nestedModelOf(t);
    if (nested) visitCase(nested);
  };
  const visitCase = (model: ModelDef): void => {
    if (!defs.has(model.name)) {
      defs.set(model.name, model);
      visitModel(model);
    }
  };
  if (isUnionDef(root)) {
    for (const { model } of sortedCases(root)) visitCase(model);
  } else {
    visitModel(root);
  }
  return defs;
}

/**
 * JSON Schema (draft 2020-12) of the model's JSON projection, compact form.
 * Nested models land in $defs; union roots export as oneOf $refs.
 */
export function toJsonSchema(model: ModelDef | UnionDef): string {
  const defs = collectDefs(model);
  let out =
    '{"$schema":"https://json-schema.org/draft/2020-12/schema",' +
    `"${'$id'}":"https://streamscribe/${model.name}",` +
    `"title":${jsonString(shortName(model.name))},`;
  if (isUnionDef(model)) {
    out += `"oneOf":[${sortedCases(model)
      .map((c) => `{"$ref":"#/$defs/${shortName(c.model.name)}"}`)
      .join(',')}]`;
  } else {
    out += objectSchema(model);
  }
  if (defs.size > 0) {
    const ordered = [...defs.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    out += `,"$defs":{${ordered
      .map((m) => `${jsonString(shortName(m.name))}:{${isUnionDef(m) ? '"type":"object","properties":{}' : objectSchema(m)}}`)
      .join(',')}}`;
  }
  out += '}';
  return out;
}

// ---------------------------------------------------------------------------
// TypeScript interfaces.

function primitiveTsType(type: ScalarType): string {
  switch (type) {
    case 'bool':
      return 'boolean';
    case 'char':
    case 'guid':
    case 'datetime':
    case 'datetimeoffset':
    case 'timespan':
      return 'string';
    case 'int64':
    case 'uint64':
      return 'bigint';
    default:
      return 'number';
  }
}

function tsTypeOf(t: TypeOptions): string {
  switch (t.type) {
    case 'string':
      return 'string';
    case 'bytes':
      return 'Uint8Array';
    case 'array':
      return `${tsTypeOf(t.element ?? { type: 'int32' })}[]`;
    case 'model':
      return t.model ? shortName(t.model.name) : 'unknown';
    case 'union':
      return t.union ? shortName(t.union.name) : 'unknown';
    case 'enum':
      return t.enumType?.name ? shortName(t.enumType.name) : 'number';
    case 'custom':
      return 'unknown';
    default:
      return primitiveTsType(t.type);
  }
}

function collectOrdered(root: ModelDef | UnionDef): (ModelDef | UnionDef)[] {
  const ordered: (ModelDef | UnionDef)[] = [root];
  const seen = new Set<string>([root.name]);
  const visitModel = (model: ModelDef): void => {
    for (const field of sortedFields(model)) visitType(field);
  };
  const visitType = (t: TypeOptions): void => {
    if (t.type === 'union' && t.union) {
      if (!seen.has(t.union.name)) {
        seen.add(t.union.name);
        ordered.push(t.union);
        for (const { model } of sortedCases(t.union)) visitCase(model);
      }
      return;
    }
    const nested = nestedModelOf(t);
    if (nested) visitCase(nested);
  };
  const visitCase = (model: ModelDef): void => {
    if (!seen.has(model.name)) {
      seen.add(model.name);
      ordered.push(model);
      visitModel(model);
    }
  };
  if (isUnionDef(root)) {
    for (const { model } of sortedCases(root)) visitCase(model);
  } else {
    visitModel(root);
  }
  return ordered;
}

function collectEnums(models: (ModelDef | UnionDef)[]): { name: string; def: EnumDef }[] {
  const byName = new Map<string, EnumDef>();
  const visitType = (t: TypeOptions): void => {
    if (t.type === 'enum' && t.enumType?.name && !byName.has(t.enumType.name)) {
      byName.set(t.enumType.name, t.enumType);
    }
    if (t.type === 'array' && t.element) visitType(t.element);
  };
  for (const model of models) {
    if (!isUnionDef(model)) {
      for (const field of model.fields) visitType(field);
    }
  }
  return [...byName.entries()]
    .map(([name, def]) => ({ name, def }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * TypeScript source: one `export interface` per model, one `export type` per
 * union root and per named enum, mirroring ScribeSchema.ToTypeScript.
 */
export function toTypeScript(model: ModelDef | UnionDef): string {
  const ordered = collectOrdered(model);
  let out = '';
  for (const entry of ordered) {
    if (isUnionDef(entry)) {
      out += `export type ${shortName(entry.name)} = ${sortedCases(entry)
        .map((c) => shortName(c.model.name))
        .join(' | ')};\n`;
      continue;
    }
    out += `export interface ${shortName(entry.name)} {\n`;
    for (const field of sortedFields(entry)) {
      const optionalMark = field.optional || field.when !== undefined ? '?' : '';
      out += `  ${field.name}${optionalMark}: ${tsTypeOf(field)};\n`;
    }
    out += '}\n';
  }
  for (const { name, def } of collectEnums(ordered)) {
    const values = enumValues(def);
    out +=
      values.length > 0
        ? `export type ${shortName(name)} = ${values.map((v) => String(v)).join(' | ')};\n`
        : `export type ${shortName(name)} = number;\n`;
  }
  return out;
}

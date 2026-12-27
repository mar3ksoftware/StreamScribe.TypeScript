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
  // ScribeConverter members are Primitive-kind in .NET: schema follows the member type.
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


 // ---------------------------------------------------------------------------
 // Python dataclasses, Go structs, Rust serde structs, Dart classes and
 // Kotlin data classes — mirrors ScribeSchema.ToPython/ToGo/ToRust/ToDart/
 // ToKotlin in .NET (same JSON projection, same optional/union handling).

function enumPairs(def: EnumDef): { name: string; value: number | bigint }[] {
  if (!def.values) return [];
  return Object.entries(def.values)
    .map(([name, value]) => ({ name, value }))
    .sort((a, b) => (BigInt(a.value) < BigInt(b.value) ? -1 : BigInt(a.value) > BigInt(b.value) ? 1 : 0));
}

function isOptionalField(field: FieldDef): boolean {
  return field.optional === true || field.when !== undefined;
}

type Lang = 'python' | 'go' | 'rust' | 'dart' | 'kotlin';

function langPrimitive(lang: Lang, type: ScalarType, enumName?: string): string {
  if (enumName) return enumName;
  switch (lang) {
    case 'python':
      if (type === 'bool') return 'bool';
      if (type === 'float16' || type === 'float32' || type === 'float64' || type === 'decimal') return 'float';
      if (type === 'char' || type === 'guid' || type === 'datetime' || type === 'datetimeoffset' || type === 'timespan') return 'str';
      return 'int';
    case 'go':
      if (type === 'bool') return 'bool';
      if (type === 'char' || type === 'guid' || type === 'datetime' || type === 'datetimeoffset' || type === 'timespan') return 'string';
      if (type === 'byte') return 'uint8';
      if (type === 'sbyte') return 'int8';
      if (type === 'int16') return 'int16';
      if (type === 'uint16') return 'uint16';
      if (type === 'uint32') return 'uint32';
      if (type === 'int64') return 'int64';
      if (type === 'uint64') return 'uint64';
      if (type === 'float16' || type === 'float32') return 'float32';
      if (type === 'float64' || type === 'decimal') return 'float64';
      return 'int32';
    case 'rust':
      if (type === 'bool') return 'bool';
      if (type === 'char' || type === 'guid' || type === 'datetime' || type === 'datetimeoffset' || type === 'timespan') return 'String';
      if (type === 'byte') return 'u8';
      if (type === 'sbyte') return 'i8';
      if (type === 'int16') return 'i16';
      if (type === 'uint16') return 'u16';
      if (type === 'uint32') return 'u32';
      if (type === 'int64') return 'i64';
      if (type === 'uint64') return 'u64';
      if (type === 'float16' || type === 'float32') return 'f32';
      if (type === 'float64' || type === 'decimal') return 'f64';
      return 'i32';
    case 'dart':
      if (type === 'bool') return 'bool';
      if (type === 'char' || type === 'guid' || type === 'datetime' || type === 'datetimeoffset' || type === 'timespan') return 'String';
      if (type === 'float16' || type === 'float32' || type === 'float64' || type === 'decimal') return 'double';
      return 'int';
    case 'kotlin':
      if (type === 'bool') return 'Boolean';
      if (type === 'char' || type === 'guid' || type === 'datetime' || type === 'datetimeoffset' || type === 'timespan') return 'String';
      if (type === 'byte') return 'UByte';
      if (type === 'sbyte') return 'Byte';
      if (type === 'int16') return 'Short';
      if (type === 'uint16') return 'UShort';
      if (type === 'uint32') return 'UInt';
      if (type === 'int64') return 'Long';
      if (type === 'uint64') return 'ULong';
      if (type === 'float16' || type === 'float32') return 'Float';
      if (type === 'float64' || type === 'decimal') return 'Double';
      return 'Int';
  }
}

function langType(lang: Lang, t: TypeOptions): string {
  switch (t.type) {
    case 'string':
      return lang === 'python' ? 'str' : lang === 'go' ? 'string' : lang === 'dart' || lang === 'rust' ? 'String' : 'String';
    case 'bytes':
      if (lang === 'python') return 'bytes';
      if (lang === 'go') return '[]byte';
      if (lang === 'rust') return 'Vec<u8>';
      if (lang === 'dart') return 'Uint8List';
      return 'ByteArray';
    case 'array': {
      const el = langType(lang, t.element ?? { type: 'int32' });
      if (lang === 'python') return `list[${el}]`;
      if (lang === 'go') return `[]${el}`;
      if (lang === 'rust') return `Vec<${el}>`;
      if (lang === 'dart') return `List<${el}>`;
      return `List<${el}>`;
    }
    case 'model':
      return t.model ? shortName(t.model.name) : langPrimitive(lang, 'int32');
    case 'union':
      return t.union ? shortName(t.union.name) : langPrimitive(lang, 'int32');
    case 'enum':
      return t.enumType?.name ? shortName(t.enumType.name) : langPrimitive(lang, t.enumType?.underlying ?? 'int32');
    case 'custom':
      return langPrimitive(lang, 'int32');
    default:
      return langPrimitive(lang, t.type);
  }
}

function dartFromJsonExpr(field: FieldDef, expr: string, optional: boolean): string {
  let core: string;
  if (field.type === 'string') {
    core = `${expr} as String`;
  } else if (field.type === 'bytes') {
    core = `Uint8List.fromList((${expr} as List<dynamic>).cast<int>())`;
  } else if (field.type === 'array') {
    const el = field.element ?? { type: 'int32' as ScalarType };
    if (el.type === 'model' && el.model) {
      core = `(${expr} as List<dynamic>).map((e) => ${shortName(el.model.name)}.fromJson(e as Map<String, dynamic>)).toList()`;
    } else if (el.type === 'enum' && el.enumType?.name) {
      core = `(${expr} as List<dynamic>).map((e) => ${shortName(el.enumType.name)}.values.firstWhere((v) => v.value == e as int)).toList()`;
    } else {
      core = `(${expr} as List<dynamic>).cast<${langType('dart', el)}>().toList()`;
    }
  } else if (field.type === 'model' && field.model) {
    core = `${shortName(field.model.name)}.fromJson(${expr} as Map<String, dynamic>)`;
  } else if (field.type === 'enum' && field.enumType?.name) {
    core = `${shortName(field.enumType.name)}.values.firstWhere((v) => v.value == ${expr} as int)`;
  } else if (field.type === 'float16' || field.type === 'float32' || field.type === 'float64' || field.type === 'decimal') {
    core = `(${expr} as num).toDouble()`;
  } else if (field.type === 'bool') {
    core = `${expr} as bool`;
  } else if (field.type === 'char' || field.type === 'guid' || field.type === 'datetime' || field.type === 'datetimeoffset' || field.type === 'timespan') {
    core = `${expr} as String`;
  } else {
    core = `${expr} as int`;
  }
  return optional ? `${expr} == null ? null : ${core}` : core;
}

/** Python source: one @dataclass per model, one IntEnum per enum (mirrors ScribeSchema.ToPython). */
export function toPython(model: ModelDef | UnionDef): string {
  const ordered = collectOrdered(model);
  const enums = collectEnums(ordered);
  const needsOptional = ordered.some((e) => !isUnionDef(e) && sortedFields(e).some(isOptionalField));
  const needsUnion = ordered.some((e) => isUnionDef(e));
  let out = '';
  out += '# Generated by ScribeSchema.ToPython — describes the JSON projection, not the wire bytes.\n';
  out += '# Optional members (Optional / When) are Optional[...] with no default: pass None explicitly when constructing.\n';
  out += 'from __future__ import annotations\n\n';
  if (ordered.some((e) => !isUnionDef(e))) out += 'from dataclasses import dataclass\n';
  if (enums.length > 0) out += 'from enum import IntEnum\n';
  const typing: string[] = [];
  if (needsOptional) typing.push('Optional');
  if (needsUnion) typing.push('Union');
  if (typing.length > 0) out += `from typing import ${typing.join(', ')}\n`;
  out += '\n';
  for (const entry of ordered) {
    if (isUnionDef(entry)) {
      out += `${shortName(entry.name)} = Union[${sortedCases(entry).map((c) => shortName(c.model.name)).join(', ')}]\n\n`;
      continue;
    }
    out += '@dataclass\n';
    out += `class ${shortName(entry.name)}:\n`;
    const fields = sortedFields(entry);
    if (fields.length === 0) out += '    pass\n';
    for (const field of fields) {
      let ft = langType('python', field);
      if (isOptionalField(field)) ft = `Optional[${ft}]`;
      out += `    ${field.name}: ${ft}\n`;
    }
    out += '\n';
  }
  for (const { name, def } of enums) {
    out += `class ${shortName(name)}(IntEnum):\n`;
    const pairs = enumPairs(def);
    if (pairs.length === 0) out += '    pass\n';
    for (const p of pairs) out += `    ${p.name} = ${p.value}\n`;
    out += '\n';
  }
  return out;
}

/** Go source in package schema: one struct per model, typed constants per enum (mirrors ScribeSchema.ToGo). */
export function toGo(model: ModelDef | UnionDef): string {
  const ordered = collectOrdered(model);
  const enums = collectEnums(ordered);
  let out = '';
  out += '// Code generated by ScribeSchema.ToGo — describes the JSON projection, not the wire bytes. DO NOT EDIT.\n';
  out += 'package schema\n\n';
  for (const entry of ordered) {
    if (isUnionDef(entry)) {
      out += `// ${shortName(entry.name)} is a union of: ${sortedCases(entry).map((c) => shortName(c.model.name)).join(', ')}. On the wire it is discriminated by tag; there is no single Go type.\n`;
      out += `type ${shortName(entry.name)} interface{}\n\n`;
      continue;
    }
    out += `type ${shortName(entry.name)} struct {\n`;
    for (const field of sortedFields(entry)) {
      const optional = isOptionalField(field);
      let ft = langType('go', field);
      if (optional) ft = `*${ft}`;
      out += `\t${field.name} ${ft} \`json:"${field.name}${optional ? ',omitempty' : ''}"\`\n`;
    }
    out += '}\n\n';
  }
  for (const { name, def } of enums) {
    const en = shortName(name);
    out += `type ${en} ${langPrimitive('go', def.underlying)}\n`;
    out += 'const (\n';
    for (const p of enumPairs(def)) out += `\t${en}${p.name} ${en} = ${p.value}\n`;
    out += ')\n\n';
  }
  return out;
}

/** Rust source: serde structs per model, repr enums per enum (mirrors ScribeSchema.ToRust). */
export function toRust(model: ModelDef | UnionDef): string {
  const ordered = collectOrdered(model);
  const enums = collectEnums(ordered);
  let out = '';
  out += '// Code generated by ScribeSchema.ToRust — describes the JSON projection, not the wire bytes. DO NOT EDIT.\n';
  out += 'use serde::{Deserialize, Serialize};\n\n';
  for (const entry of ordered) {
    if (isUnionDef(entry)) {
      out += '#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]\n';
      out += '#[serde(untagged)]\n';
      out += `pub enum ${shortName(entry.name)} {\n`;
      for (const c of sortedCases(entry)) {
        const cn = shortName(c.model.name);
        out += `    ${cn}(Box<${cn}>),\n`;
      }
      out += '}\n\n';
      continue;
    }
    out += '#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]\n';
    out += '#[allow(non_snake_case)]\n';
    out += `pub struct ${shortName(entry.name)} {\n`;
    for (const field of sortedFields(entry)) {
      let ft = langType('rust', field);
      if (isOptionalField(field)) ft = `Option<${ft}>`;
      out += `    pub ${field.name}: ${ft},\n`;
    }
    out += '}\n\n';
  }
  for (const { name, def } of enums) {
    out += '#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]\n';
    out += `#[repr(${langPrimitive('rust', def.underlying)})]\n`;
    out += `pub enum ${shortName(name)} {\n`;
    for (const p of enumPairs(def)) out += `    ${p.name} = ${p.value},\n`;
    out += '}\n\n';
  }
  return out;
}

/** Dart source: one class with fromJson/toJson per model (mirrors ScribeSchema.ToDart). */
export function toDart(model: ModelDef | UnionDef): string {
  const ordered = collectOrdered(model);
  const enums = collectEnums(ordered);
  let out = '';
  out += '// Code generated by ScribeSchema.ToDart — describes the JSON projection, not the wire bytes. DO NOT EDIT.\n';
  const needsBytes = ordered.some(
    (e) => !isUnionDef(e) && sortedFields(e).some((f) => f.type === 'bytes'),
  );
  if (needsBytes) out += "import 'dart:typed_data';\n";
  out += '\n';
  for (const entry of ordered) {
    if (isUnionDef(entry)) {
      out += `// ${shortName(entry.name)} is a union of: ${sortedCases(entry).map((c) => shortName(c.model.name)).join(', ')}. On the wire it is discriminated by tag; there is no single Dart type.\n`;
      out += `typedef ${shortName(entry.name)} = Object;\n\n`;
      continue;
    }
    const name = shortName(entry.name);
    const fields = sortedFields(entry);
    out += `class ${name} {\n`;
    for (const field of fields) {
      let ft = langType('dart', field);
      if (isOptionalField(field)) ft += '?';
      out += `  final ${ft} ${field.name};\n`;
    }
    const params = fields
      .map((f) => `${isOptionalField(f) ? '' : 'required '}this.${f.name}`)
      .join(', ');
    out += `  const ${name}({${params}});\n\n`;
    out += `  factory ${name}.fromJson(Map<String, dynamic> json) =>\n`;
    const args = fields
      .map((f) => `${f.name}: ${dartFromJsonExpr(f, `json['${f.name}']`, isOptionalField(f))}`)
      .join(', ');
    out += `      ${name}(${args});\n\n`;
    out += '  Map<String, dynamic> toJson() => <String, dynamic>{\n';
    for (const field of fields) {
      const v = field.type === 'enum' ? `${field.name}.value` : field.name;
      out += `        '${field.name}': ${v},\n`;
    }
    out += '      };\n';
    out += '}\n\n';
  }
  for (const { name, def } of enums) {
    const en = shortName(name);
    out += `enum ${en} {\n`;
    for (const p of enumPairs(def)) out += `  ${p.name},\n`;
    out += '}\n';
    out += `extension ${en}Value on ${en} {\n`;
    out += '  int get value => switch (this) {\n';
    for (const p of enumPairs(def)) out += `        ${en}.${p.name} => ${p.value},\n`;
    out += '      };\n';
    out += '}\n\n';
  }
  return out;
}

/** Kotlin source: kotlinx.serialization data classes (mirrors ScribeSchema.ToKotlin). */
export function toKotlin(model: ModelDef | UnionDef): string {
  const ordered = collectOrdered(model);
  const enums = collectEnums(ordered);
  let out = '';
  out += '// Code generated by ScribeSchema.ToKotlin — describes the JSON projection, not the wire bytes. DO NOT EDIT.\n';
  out += 'import kotlinx.serialization.Serializable\n\n';
  for (const entry of ordered) {
    if (isUnionDef(entry)) {
      out += `// ${shortName(entry.name)} is a union of: ${sortedCases(entry).map((c) => shortName(c.model.name)).join(', ')}. On the wire it is discriminated by tag; there is no single Kotlin type.\n`;
      out += `typealias ${shortName(entry.name)} = Any\n\n`;
      continue;
    }
    out += '@Serializable\n';
    out += `data class ${shortName(entry.name)}(\n`;
    for (const field of sortedFields(entry)) {
      const optional = isOptionalField(field);
      let ft = langType('kotlin', field);
      out += `    val ${field.name}: ${ft}${optional ? '? = null' : ''}${!optional && field.type === 'array' ? ' = emptyList()' : ''},\n`;
    }
    out += ')\n\n';
  }
  for (const { name, def } of enums) {
    out += '@Serializable\n';
    out += `enum class ${shortName(name)}(val value: Int) {\n`;
    for (const p of enumPairs(def)) out += `    ${p.name}(${p.value}),\n`;
    out += '}\n\n';
  }
  return out;
}

// ---------------------------------------------------------------------------
// C# model classes and proto3 schema — mirrors ScribeSchema.ToCSharp/ToProto
// in .NET (same field layout; wire attributes carried for CSharp).

function csharpPrimitive(type: string, enumName?: string): string {
  if (enumName) return enumName;
  switch (type) {
    case 'bool':
      return 'bool';
    case 'byte':
    case 'uint8':
      return 'byte';
    case 'sbyte':
    case 'int8':
      return 'sbyte';
    case 'int16':
      return 'short';
    case 'uint16':
      return 'ushort';
    case 'int32':
      return 'int';
    case 'uint32':
      return 'uint';
    case 'int64':
      return 'long';
    case 'uint64':
      return 'ulong';
    case 'float16':
      return 'Half';
    case 'float32':
      return 'float';
    case 'float64':
      return 'double';
    case 'decimal':
      return 'decimal';
    case 'char':
      return 'char';
    case 'guid':
      return 'Guid';
    case 'datetime':
      return 'DateTime';
    case 'datetimeoffset':
      return 'DateTimeOffset';
    case 'timespan':
      return 'TimeSpan';
    default:
      return 'int';
  }
}

function csharpType(t: TypeOptions): string {
  switch (t.type) {
    case 'string':
      return 'string';
    case 'bytes':
      return 'byte[]';
    case 'array': {
      const el = csharpType(t.element ?? { type: 'int32' });
      return t.collection === 'list' ? `List<${el}>` : `${el}[]`;
    }
    case 'model':
      return t.model ? shortName(t.model.name) : csharpPrimitive('int32');
    case 'union':
      return t.union ? shortName(t.union.name) : csharpPrimitive('int32');
    case 'enum':
      return t.enumType?.name ? shortName(t.enumType.name) : csharpPrimitive(t.enumType?.underlying ?? 'int32');
    case 'custom':
      return csharpPrimitive('int32');
    default:
      return csharpPrimitive(t.type);
  }
}

const CSHARP_FORMATS: Record<string, string> = {
  uint24: 'UInt24', int24: 'Int24', uint48: 'UInt48', int48: 'Int48',
  varUInt32: 'VarUInt32', varInt32: 'VarInt32', sevenBit: 'SevenBit',
};
const CSHARP_PREFIXES: Record<string, string> = {
  none: 'None', u8: 'U8', u16: 'U16', u32: 'U32', varUInt32: 'VarUInt32',
};
const CSHARP_TEXT_ENCODINGS: Record<string, string> = {
  ascii: 'Ascii', latin1: 'Latin1', utf16: 'Utf16',
};

function csharpFieldAttr(field: FieldDef): string {
  const parts: string[] = [String(field.order)];
  if (field.bitWidth !== undefined) {
    if (field.bitOffset) parts.push(`BitOffset = ${field.bitOffset}`);
    parts.push(`BitWidth = ${field.bitWidth}`);
  }
  if (field.when !== undefined) {
    if (field.when.includes('==') || field.when.includes('!=')) {
      const escaped = field.when.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      parts.push(`When = "${escaped}"`);
    } else {
      parts.push(`When = nameof(${field.when})`);
    }
  }
  if (field.countFrom !== undefined) parts.push(`CountFrom = nameof(${field.countFrom})`);
  if (field.optional === true) parts.push('Optional = true');
  if (field.padAfter) parts.push(`PadAfter = ${field.padAfter}`);
  if (field.fixedLength) parts.push(`FixedLength = ${field.fixedLength}`);
  // Format/ScribeLengthPrefix/ScribeTextEncoding: emitted only when explicitly set on the
  // field (the resolved framing default is never stamped).
  if (field.format && CSHARP_FORMATS[field.format]) {
    parts.push(`Format = ScribeFormat.${CSHARP_FORMATS[field.format]}`);
  }
  if (field.lengthPrefix && CSHARP_PREFIXES[field.lengthPrefix]) {
    parts.push(`LengthPrefix = ScribeLengthPrefix.${CSHARP_PREFIXES[field.lengthPrefix]}`);
  }
  if (field.textEncoding && CSHARP_TEXT_ENCODINGS[field.textEncoding]) {
    parts.push(`TextEncoding = ScribeTextEncoding.${CSHARP_TEXT_ENCODINGS[field.textEncoding]}`);
  }
  return `[ScribeField(${parts.join(', ')})]`;
}

/** C# annotated model classes (mirrors ScribeSchema.ToCSharp). */
export function toCSharp(model: ModelDef | UnionDef): string {
  const ordered = collectOrdered(model);
  const enums = collectEnums(ordered);
  let out = '';
  out += '// Code generated by ScribeSchema.ToCSharp — annotated model classes mirroring the StreamScribe wire layout. DO NOT EDIT.\n';
  out += 'using System;\nusing System.Collections.Generic;\nusing StreamScribe.Serialization;\n\n';
  for (const entry of ordered) {
    if (isUnionDef(entry)) {
      out += '[ScribeSerializable]\n';
      for (const c of sortedCases(entry)) {
        out += `[ScribeUnionCase(${c.tag}, typeof(${shortName(c.model.name)}))]\n`;
      }
      out += `public abstract partial class ${shortName(entry.name)}\n{\n}\n\n`;
      continue;
    }
    out += '[ScribeSerializable]\n';
    out += `public sealed partial class ${shortName(entry.name)}\n{\n`;
    for (const field of sortedFields(entry)) {
      let init = '';
      if (field.type === 'string') init = ' = "";';
      else if (field.type === 'bytes') init = ' = [];';
      else if (field.type === 'model') init = ' = new();';
      else if (field.type === 'array') init = field.collection === 'list' ? ' = new();' : ' = [];';
      out += `    ${csharpFieldAttr(field)} public ${csharpType(field)} ${field.name} { get; set; }${init}\n`;
    }
    out += '}\n\n';
  }
  for (const { name, def } of enums) {
    out += `public enum ${shortName(name)}\n{\n`;
    for (const p of enumPairs(def)) out += `    ${p.name} = ${p.value},\n`;
    out += '}\n\n';
  }
  return out;
}

function protoPrimitive(type: string, enumName?: string): string {
  if (enumName) return enumName;
  switch (type) {
    case 'bool':
      return 'bool';
    case 'sbyte':
    case 'int8':
    case 'int16':
    case 'int32':
      return 'int32';
    case 'byte':
    case 'uint8':
    case 'uint16':
    case 'uint32':
    case 'char':
      return 'uint32';
    case 'int64':
      return 'int64';
    case 'uint64':
      return 'uint64';
    case 'float16':
    case 'float32':
      return 'float';
    case 'float64':
      return 'double';
    default:
      return 'string';
  }
}

function protoType(t: TypeOptions): string {
  switch (t.type) {
    case 'string':
      return 'string';
    case 'bytes':
      return 'bytes';
    case 'array':
      return protoType(t.element ?? { type: 'int32' });
    case 'model':
      return t.model ? shortName(t.model.name) : protoPrimitive('int32');
    case 'union':
      return t.union ? shortName(t.union.name) : protoPrimitive('int32');
    case 'enum':
      return t.enumType?.name ? shortName(t.enumType.name) : protoPrimitive(t.enumType?.underlying ?? 'int32');
    case 'custom':
      return protoPrimitive('int32');
    default:
      return protoPrimitive(t.type);
  }
}

/** Proto3 schema (mirrors ScribeSchema.ToProto). */
export function toProto(model: ModelDef | UnionDef): string {
  const ordered = collectOrdered(model);
  const enums = collectEnums(ordered);
  let out = '';
  out += 'syntax = "proto3";\n\n';
  out += '// Code generated by ScribeSchema.ToProto — describes the field layout, not the StreamScribe wire bytes (which are not protobuf encoding). DO NOT EDIT.\n\n';
  for (const entry of ordered) {
    if (isUnionDef(entry)) {
      const unionName = shortName(entry.name);
      const cases = sortedCases(entry);
      for (const c of cases) {
        const caseName = shortName(c.model.name);
        out += `message ${unionName}_${caseName} {\n  ${caseName} ${caseName} = 1;\n}\n\n`;
      }
      out += `message ${unionName} {\n  oneof value {\n`;
      cases.forEach((c, i) => {
        const caseName = shortName(c.model.name);
        out += `    ${unionName}_${caseName} ${caseName} = ${i + 1};\n`;
      });
      out += '  }\n}\n\n';
      continue;
    }
    out += `message ${shortName(entry.name)} {\n`;
    sortedFields(entry).forEach((field, i) => {
      const repeated = field.type === 'array';
      const optional =
        (field.optional === true || field.when !== undefined) &&
        field.type !== 'array' &&
        field.type !== 'model' &&
        field.type !== 'union';
      let line = '  ';
      if (repeated) line += 'repeated ';
      else if (optional) line += 'optional ';
      line += `${protoType(field)} ${field.name} = ${i + 1};`;
      if (field.when !== undefined) line += ` // present when ${field.when.split(/[=!]/)[0].trim()}`;
      else if (field.bitWidth !== undefined) line += ` // bit field at offset ${field.bitOffset ?? 0}, width ${field.bitWidth} (packed on the StreamScribe wire)`;
      out += line + '\n';
    });
    out += '}\n\n';
  }
  for (const { name, def } of enums) {
    const en = shortName(name);
    const pairs = enumPairs(def);
    out += `enum ${en} {\n`;
    if (!pairs.some((p) => String(p.value) === '0')) out += `  ${en}_UNSPECIFIED = 0;\n`;
    for (const p of pairs) out += `  ${p.name} = ${p.value};\n`;
    out += '}\n\n';
  }
  return out;
}

// ---------------------------------------------------------------------------
// Annotated model definitions (ScribeSchema.ToTypeScriptModel mirror): the
// StreamScribe defineModel idiom, copy-paste-ready for user projects.

function tsModelEnumLiteral(enumType: EnumDef): string {
  const parts: string[] = [];
  if (enumType.name) parts.push(`name: '${shortName(enumType.name)}'`);
  parts.push(`underlying: '${enumType.underlying}'`);
  const entries = Object.entries(enumType.values ?? {})
    .sort((a, b) => (BigInt(a[1]) < BigInt(b[1]) ? -1 : BigInt(a[1]) > BigInt(b[1]) ? 1 : 0))
    .map(([k, v]) => `${k}: ${v}`);
  parts.push(`values: { ${entries.join(', ')} }`);
  return `{ ${parts.join(', ')} }`;
}

function tsModelElementOptions(t: TypeOptions | undefined): string {
  const el: TypeOptions = t ?? { type: 'int32' };
  switch (el.type) {
    case 'enum':
      return `{ type: 'enum', enumType: ${el.enumType ? tsModelEnumLiteral(el.enumType) : "{ underlying: 'int32' }" } }`;
    case 'model':
      return el.model ? `{ type: 'model', model: ${shortName(el.model.name)} }` : "{ type: 'model' }";
    case 'union':
      return el.union ? `{ type: 'union', union: ${shortName(el.union.name)} }` : "{ type: 'union' }";
    case 'array':
      return `{ type: 'array', element: ${tsModelElementOptions(el.element)} }`;
    default:
      return `{ type: '${el.type}' }`;
  }
}

function tsModelFieldParts(field: FieldDef): string[] {
  const parts: string[] = [`name: '${field.name}'`, `order: ${field.order}`];
  switch (field.type) {
    case 'array':
      parts.push("type: 'array'");
      parts.push(`element: ${tsModelElementOptions(field.element)}`);
      if (field.collection === 'list') parts.push("collection: 'list'");
      break;
    case 'model':
      parts.push("type: 'model'");
      if (field.model) parts.push(`model: ${shortName(field.model.name)}`);
      break;
    case 'union':
      parts.push("type: 'union'");
      if (field.union) parts.push(`union: ${shortName(field.union.name)}`);
      break;
    case 'enum':
      parts.push("type: 'enum'");
      if (field.enumType) parts.push(`enumType: ${tsModelEnumLiteral(field.enumType)}`);
      break;
    default:
      parts.push(`type: '${field.type}'`);
      break;
  }
  if (field.endian === 'big') parts.push("endian: 'big'");
  if (field.format && field.format !== 'default') parts.push(`format: '${field.format}'`);
  if (field.lengthPrefix) parts.push(`lengthPrefix: '${field.lengthPrefix}'`);
  if (field.textEncoding && field.textEncoding !== 'utf8') parts.push(`textEncoding: '${field.textEncoding}'`);
  if (field.fixedLength) parts.push(`fixedLength: ${field.fixedLength}`);
  if (field.converterName) parts.push(`converterName: '${field.converterName}'`);
  if (field.bitWidth !== undefined) {
    if (field.bitOffset) parts.push(`bitOffset: ${field.bitOffset}`);
    parts.push(`bitWidth: ${field.bitWidth}`);
  }
  if (field.countFrom !== undefined) parts.push(`countFrom: '${field.countFrom}'`);
  if (field.when !== undefined) {
    parts.push(`when: '${field.when.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`);
  }
  if (field.optional === true) parts.push('optional: true');
  if (field.padAfter) parts.push(`padAfter: ${field.padAfter}`);
  return parts;
}

/** StreamScribe defineModel definitions mirroring the wire layout (mirrors ScribeSchema.ToTypeScriptModel). */
export function toTypeScriptModel(model: ModelDef | UnionDef): string {
  const ordered = collectOrdered(model);
  let out = '';
  out += '// Code generated by ScribeSchema.ToTypeScriptModel — StreamScribe defineModel definitions mirroring the wire layout. DO NOT EDIT.\n';
  out += "import { defineModel } from '@mar3ksoftware/streamscribe';\n\n";
  // Nested models first: field options reference the nested consts.
  for (const entry of [...ordered].reverse()) {
    if (isUnionDef(entry)) {
      const cases = sortedCases(entry).map((c) => `${c.tag}: ${shortName(c.model.name)}`).join(', ');
      out += `export const ${shortName(entry.name)} = {\n  name: '${shortName(entry.name)}',\n  cases: { ${cases} },\n};\n\n`;
      continue;
    }
    out += `export const ${shortName(entry.name)} = defineModel({\n  name: '${shortName(entry.name)}',\n  fields: [\n`;
    for (const field of sortedFields(entry)) {
      out += `    { ${tsModelFieldParts(field).join(', ')} },\n`;
    }
    out += '  ],\n});\n\n';
  }
  return out;
}

// ---------------------------------------------------------------------------
// Python @scribe_model and Go scribe-tag definitions (ScribeSchema.ToPythonModel /
// ToGoModel mirrors): copy-paste-ready annotated model code.

const PY_MODEL_DEFAULT_WIRE = new Set([
  'bool', 'string', 'bytes', 'int32', 'float64', 'decimal', 'guid', 'datetime',
]);

function pyModelAnnotation(t: TypeOptions | undefined): string {
  if (!t) return 'int';
  switch (t.type) {
    case 'string':
    case 'char':
      return 'str';
    case 'bytes':
      return 'bytes';
    case 'bool':
      return 'bool';
    case 'array':
      return `list[${pyModelAnnotation(t.element)}]`;
    case 'model':
      return t.model ? shortName(t.model.name) : 'object';
    case 'union':
      return t.union ? shortName(t.union.name) : 'object';
    case 'enum':
      return t.enumType?.name ? shortName(t.enumType.name) : 'int';
    case 'guid':
      return 'UUID';
    case 'decimal':
      return 'Decimal';
    case 'datetime':
    case 'datetimeoffset':
      return 'datetime';
    case 'float16':
    case 'float32':
    case 'float64':
      return 'float';
    case 'custom':
      return 'object';
    default:
      return 'int';
  }
}

function pyModelTypeOverride(t: TypeOptions | undefined): string | undefined {
  if (!t || PY_MODEL_DEFAULT_WIRE.has(t.type)) return undefined;
  if (t.type === 'model' || t.type === 'union' || t.type === 'enum' || t.type === 'array') return undefined;
  return t.type;
}

function pyModelFieldOptions(field: FieldDef): string[] {
  const options: string[] = [`order = ${field.order}`];
  if (field.type === 'array') {
    const el = field.element;
    if (el && el.type !== 'model' && el.type !== 'union' && el.type !== 'enum' && el.type !== 'array') {
      const ov = pyModelTypeOverride(el);
      if (ov) options.push(`element_metadata = {"type": "${ov}"}`);
    }
    if (field.collection === 'list') options.push('collection = "list"');
  } else if (field.type === 'union') {
    options.push('type = "union"');
    if (field.union) options.push(`union = ${shortName(field.union.name)}`);
  } else if (field.type === 'custom') {
    options.push('type = "custom"');
  } else if (field.type !== 'model' && field.type !== 'enum') {
    const ov = pyModelTypeOverride(field);
    if (ov) options.push(`type = "${ov}"`);
  }
  if (field.endian === 'big') options.push('endian = "big"');
  if (field.format && field.format !== 'default') options.push(`format = "${field.format}"`);
  if (field.lengthPrefix) options.push(`length_prefix = "${field.lengthPrefix}"`);
  if (field.textEncoding && field.textEncoding !== 'utf8') options.push(`text_encoding = "${field.textEncoding}"`);
  if (field.fixedLength) options.push(`fixed_length = ${field.fixedLength}`);
  if (field.bitWidth !== undefined) {
    if (field.bitOffset) options.push(`bit_offset = ${field.bitOffset}`);
    options.push(`bit_width = ${field.bitWidth}`);
  }
  if (field.countFrom !== undefined) options.push(`count_from = "${field.countFrom}"`);
  if (field.when !== undefined) {
    options.push(`when = "${field.when.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  }
  if (field.optional === true) options.push('optional = True');
  if (field.padAfter) options.push(`pad_after = ${field.padAfter}`);
  if (field.converterName) options.push(`converter_name = "${field.converterName}"`);
  return options;
}

/** Python @scribe_model dataclasses mirroring the wire layout (mirrors ScribeSchema.ToPythonModel). */
export function toPythonModel(model: ModelDef | UnionDef): string {
  const ordered = collectOrdered(model);
  const enums = collectEnums(ordered);
  const allTypes: TypeOptions[] = [];
  for (const entry of ordered) {
    if (isUnionDef(entry)) continue;
    for (const f of sortedFields(entry)) {
      allTypes.push(f);
      if (f.element) allTypes.push(f.element);
    }
  }
  const needsOptional = ordered.some((e) => !isUnionDef(e) && sortedFields(e).some(isOptionalField));
  const needsUnion = ordered.some((e) => isUnionDef(e));
  let out = '';
  out += '# Generated by ScribeSchema.ToPythonModel — StreamScribe @scribe_model dataclasses mirroring the wire layout. DO NOT EDIT.\n';
  out += 'from __future__ import annotations\n';
  out += 'from dataclasses import dataclass\n';
  if (allTypes.some((t) => t.type === 'decimal')) out += 'from decimal import Decimal\n';
  if (allTypes.some((t) => t.type === 'datetime' || t.type === 'datetimeoffset')) out += 'from datetime import datetime\n';
  if (enums.length > 0) out += 'from enum import IntEnum\n';
  if (needsOptional) out += 'from typing import Optional\n';
  if (allTypes.some((t) => t.type === 'guid')) out += 'from uuid import UUID\n';
  out += 'from streamscribe import ' + (needsUnion ? 'define_union, scribe_field, scribe_model' : 'scribe_field, scribe_model') + '\n\n';
  for (const { name, def } of enums) {
    out += `class ${shortName(name)}(IntEnum):\n`;
    const pairs = enumPairs(def);
    if (pairs.length === 0) out += '    pass\n';
    for (const p of pairs) out += `    ${p.name} = ${p.value}\n`;
    out += '\n';
  }
  // Nested models first: @scribe_model resolves annotations at decoration
  // time. Unions are emitted at their reversed-order position.
  for (const entry of [...ordered].reverse()) {
    if (isUnionDef(entry)) {
      const cases = sortedCases(entry).map((c) => `${c.tag}: ${shortName(c.model.name)}`).join(', ');
      out += `${shortName(entry.name)} = define_union("${shortName(entry.name)}", {${cases}})\n\n`;
      continue;
    }
    out += '@scribe_model\n@dataclass\n';
    out += `class ${shortName(entry.name)}:\n`;
    for (const field of sortedFields(entry)) {
      let ft = pyModelAnnotation(field);
      if (isOptionalField(field)) ft = `Optional[${ft}]`;
      out += `    ${field.name}: ${ft} = scribe_field(${pyModelFieldOptions(field).join(', ')})\n`;
    }
    out += '\n';
  }
  return out;
}

function goModelTag(field: FieldDef): string {
  const tokens: string[] = [`${field.order}`];
  if (field.bitWidth) {
    if (field.bitOffset) tokens.push(`bitoffset=${field.bitOffset}`);
    tokens.push(`bitwidth=${field.bitWidth}`);
  }
  if (field.when !== undefined) tokens.push(`when=${field.when}`);
  if (field.countFrom !== undefined) tokens.push(`countfrom=${field.countFrom}`);
  if (field.optional === true) tokens.push('optional');
  if (field.padAfter) tokens.push(`pad=${field.padAfter}`);
  if (field.fixedLength) tokens.push(`fixed=${field.fixedLength}`);
  if (field.format && field.format !== 'default') tokens.push(`format=${field.format.toLowerCase()}`);
  if (field.lengthPrefix) tokens.push(`prefix=${field.lengthPrefix.toLowerCase()}`);
  if (field.textEncoding && field.textEncoding !== 'utf8') tokens.push(`encoding=${field.textEncoding.toLowerCase()}`);
  if (field.endian === 'big') tokens.push('endian=big');
  if (field.converterName) tokens.push(`converter=${field.converterName}`);
  if (field.type === 'union' && field.union) tokens.push(`union=${shortName(field.union.name)}`);
  if (field.type === 'array' && field.collection === 'list') tokens.push('collection=list');
  if (field.type === 'char') tokens.push('kind=char');
  return tokens.join(',');
}

/** Go structs with scribe tags mirroring the wire layout (mirrors ScribeSchema.ToGoModel). */
export function toGoModel(model: ModelDef | UnionDef): string {
  const ordered = collectOrdered(model);
  const enums = collectEnums(ordered);
  let out = '';
  out += '// Code generated by ScribeSchema.ToGoModel — StreamScribe structs with scribe tags mirroring the wire layout. DO NOT EDIT.\n';
  out += 'package schema\n\n';
  for (const entry of ordered) {
    if (isUnionDef(entry)) {
      out += `// ${shortName(entry.name)} is a union of: ${sortedCases(entry).map((c) => shortName(c.model.name)).join(', ')}. On the wire it is discriminated by tag; there is no single Go struct (register the case structs with the streamscribe package's union registry).\n\n`;
      continue;
    }
    out += `type ${shortName(entry.name)} struct {\n`;
    for (const field of sortedFields(entry)) {
      let ft = langType('go', field);
      if (isOptionalField(field)) ft = `*${ft}`;
      out += `\t${field.name} ${ft} ` + '`scribe:"' + goModelTag(field) + '"`\n';
    }
    out += '}\n\n';
  }
  for (const { name, def } of enums) {
    const en = shortName(name);
    out += `type ${en} ${langPrimitive('go', def.underlying)}\n`;
    out += 'const (\n';
    for (const p of enumPairs(def)) out += `\t${en}${p.name} ${en} = ${p.value}\n`;
    out += ')\n\n';
  }
  return out;
}

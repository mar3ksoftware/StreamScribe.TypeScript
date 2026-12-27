// Schema IDL parser (mirrors ScribeIdl.Parse in .NET): a small text
// grammar —
//   enum Name : underlying { A = 1, B = 2 }
//   model Name { order: type name (options); ... }
//   union Name { tag: CaseModel; ... }
// Semicolons are optional and '#' starts a line comment. Field types are
// the scalar names (bool, byte, ..., float, double, half, char, string,
// bytes, guid, datetime, timespan, datetimeoffset, decimal; int32-style
// aliases accepted), a declared enum/model/union name, T[] for arrays or
// list<T> for lists ('bytes' may not be a collection element). Options
// mirror FieldDef: format, endian (little|big), prefix, encoding,
// fixedLength, countFrom, when (quoted), optional, padAfter, bitOffset,
// bitWidth. All failures throw ScribeFormatError with the line number;
// the resulting definitions feed serialize/deserialize and every schema
// exporter in schema.ts.

import { ScribeFormatError } from './errors.js';
import type { EnumDef, FieldDef, ModelDef, ScalarType, TypeOptions, UnionDef } from './types.js';

/** A parsed IDL document: model, enum and union definitions in source order per kind. */
export interface ScribeIdlDocument {
  /** Model definitions (pass through `defineModel` before use if desired). */
  models: ModelDef[];
  /** Enum definitions (each carries its declared `name`). */
  enums: EnumDef[];
  /** Union definitions whose cases reference the parsed models by tag. */
  unions: UnionDef[];
}

const IDL_SCALARS: Readonly<Record<string, ScalarType | 'string'>> = {
  bool: 'bool', byte: 'byte', sbyte: 'sbyte',
  short: 'int16', int16: 'int16', ushort: 'uint16', uint16: 'uint16',
  int: 'int32', int32: 'int32', uint: 'uint32', uint32: 'uint32',
  long: 'int64', int64: 'int64', ulong: 'uint64', uint64: 'uint64',
  float: 'float32', double: 'float64', half: 'float16',
  char: 'char', string: 'string', guid: 'guid',
  datetime: 'datetime', timespan: 'timespan', datetimeoffset: 'datetimeoffset',
  decimal: 'decimal',
};

const IDL_INTEGRAL: ReadonlySet<string> = new Set([
  'byte', 'sbyte', 'short', 'int16', 'ushort', 'uint16',
  'int', 'int32', 'uint', 'uint32', 'long', 'int64', 'ulong', 'uint64',
]);

type IdlTokenKind = 'ident' | 'number' | 'string' | 'punct' | 'eof';

interface IdlToken {
  kind: IdlTokenKind;
  text: string;
  line: number;
}

function idlFail(line: number, message: string): ScribeFormatError {
  return new ScribeFormatError(`IDL line ${line}: ${message}`);
}

function tokenizeIdl(text: string): IdlToken[] {
  const tokens: IdlToken[] = [];
  let i = 0;
  let line = 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n') { line++; i++; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue; }
    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '"') {
      const startLine = line;
      i++;
      let value = '';
      let closed = false;
      while (i < text.length) {
        const c = text[i];
        if (c === '"') { closed = true; i++; break; }
        if (c === '\n') line++;
        if (c === '\\' && i + 1 < text.length) {
          const next = text[i + 1];
          value += next === 'n' ? '\n' : next === 't' ? '\t' : next;
          i += 2;
          continue;
        }
        value += c;
        i++;
      }
      if (!closed) throw idlFail(startLine, 'unterminated string literal.');
      tokens.push({ kind: 'string', text: value, line: startLine });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < text.length && /[A-Za-z0-9_]/.test(text[i])) i++;
      tokens.push({ kind: 'ident', text: text.slice(start, i), line });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < text.length && /[0-9]/.test(text[i])) i++;
      tokens.push({ kind: 'number', text: text.slice(start, i), line });
      continue;
    }
    tokens.push({ kind: 'punct', text: ch, line });
    i++;
  }
  tokens.push({ kind: 'eof', text: '', line });
  return tokens;
}

interface RawIdlField {
  order: number;
  typeText: string;
  isList: boolean;
  isArray: boolean;
  name: string;
  options: Map<string, string>;
  line: number;
}

interface RawIdlModel {
  name: string;
  fields: RawIdlField[];
  line: number;
}

interface RawIdlEnum {
  name: string;
  underlying: string;
  members: { name: string; value: number; line: number }[];
  line: number;
}

interface RawIdlUnion {
  name: string;
  cases: { tag: number; typeName: string; line: number }[];
  line: number;
}

/**
 * Parses IDL text into model/enum/union definitions usable with
 * serialize/deserialize and every schema exporter in schema.ts.
 * Throws `ScribeFormatError` (with the line number) on syntax errors,
 * unknown types or options, duplicate declarations/orders, and invalid
 * enum/union shapes.
 */
export function parseIdl(text: string): ScribeIdlDocument {
  const tokens = tokenizeIdl(text);
  let pos = 0;
  const peek = (): IdlToken => tokens[pos];
  const next = (): IdlToken => tokens[pos++];
  const fail = (token: IdlToken, message: string): never => {
    throw idlFail(token.line, message);
  };
  const expectPunct = (p: string): IdlToken => {
    const token = next();
    if (token.kind !== 'punct' || token.text !== p) {
      fail(token, `expected '${p}' but found ${token.kind === 'eof' ? 'end of input' : `'${token.text}'`}.`);
    }
    return token;
  };
  const expectIdent = (what: string): IdlToken => {
    const token = next();
    if (token.kind !== 'ident') {
      fail(token, `expected ${what} but found ${token.kind === 'eof' ? 'end of input' : `'${token.text}'`}.`);
    }
    return token;
  };
  const expectNumber = (what: string): IdlToken => {
    const token = next();
    if (token.kind !== 'number') {
      fail(token, `expected ${what} but found ${token.kind === 'eof' ? 'end of input' : `'${token.text}'`}.`);
    }
    return token;
  };
  const skipSep = (): void => {
    while (peek().kind === 'punct' && (peek().text === ';' || peek().text === ',')) pos++;
  };

  const rawModels: RawIdlModel[] = [];
  const rawEnums: RawIdlEnum[] = [];
  const rawUnions: RawIdlUnion[] = [];

  while (peek().kind !== 'eof') {
    const keyword = expectIdent("a declaration ('enum', 'model' or 'union')");
    if (keyword.text === 'enum') {
      const nameTok = expectIdent('an enum name');
      expectPunct(':');
      const underlyingTok = expectIdent('an enum underlying type');
      expectPunct('{');
      const members: RawIdlEnum['members'] = [];
      while (!(peek().kind === 'punct' && peek().text === '}')) {
        if (peek().kind === 'eof') fail(peek(), `enum '${nameTok.text}' is missing its closing '}'.`);
        const memberTok = expectIdent('an enum member name');
        expectPunct('=');
        const negative = peek().kind === 'punct' && peek().text === '-';
        if (negative) pos++;
        const valueTok = expectNumber('an enum member value');
        members.push({
          name: memberTok.text,
          value: (negative ? -1 : 1) * Number(valueTok.text),
          line: memberTok.line,
        });
        skipSep();
      }
      expectPunct('}');
      rawEnums.push({ name: nameTok.text, underlying: underlyingTok.text, members, line: keyword.line });
    } else if (keyword.text === 'model') {
      const nameTok = expectIdent('a model name');
      expectPunct('{');
      const fields: RawIdlField[] = [];
      while (!(peek().kind === 'punct' && peek().text === '}')) {
        if (peek().kind === 'eof') fail(peek(), `model '${nameTok.text}' is missing its closing '}'.`);
        const orderTok = expectNumber('a field order');
        expectPunct(':');
        const typeTok = expectIdent('a field type');
        let typeText = typeTok.text;
        let isList = false;
        let isArray = false;
        if (typeText === 'list' && peek().kind === 'punct' && peek().text === '<') {
          pos++;
          const innerTok = expectIdent('a list element type');
          typeText = innerTok.text;
          expectPunct('>');
          isList = true;
        }
        if (peek().kind === 'punct' && peek().text === '[') {
          pos++;
          expectPunct(']');
          isArray = true;
        }
        const fieldNameTok = expectIdent('a field name');
        const options = new Map<string, string>();
        if (peek().kind === 'punct' && peek().text === '(') {
          pos++;
          for (;;) {
            const optTok = expectIdent('an option name');
            if (peek().kind === 'punct' && peek().text === '=') {
              pos++;
              const valueTok = next();
              if (valueTok.kind !== 'ident' && valueTok.kind !== 'string' && valueTok.kind !== 'number') {
                fail(valueTok, `expected a value for option '${optTok.text}'.`);
              }
              options.set(optTok.text, valueTok.text);
            } else {
              options.set(optTok.text, 'true');
            }
            if (peek().kind === 'punct' && peek().text === ',') { pos++; continue; }
            break;
          }
          expectPunct(')');
        }
        fields.push({
          order: Number(orderTok.text),
          typeText,
          isList,
          isArray,
          name: fieldNameTok.text,
          options,
          line: orderTok.line,
        });
        skipSep();
      }
      expectPunct('}');
      rawModels.push({ name: nameTok.text, fields, line: keyword.line });
    } else if (keyword.text === 'union') {
      const nameTok = expectIdent('a union name');
      expectPunct('{');
      const cases: RawIdlUnion['cases'] = [];
      while (!(peek().kind === 'punct' && peek().text === '}')) {
        if (peek().kind === 'eof') fail(peek(), `union '${nameTok.text}' is missing its closing '}'.`);
        const tagTok = expectNumber('a union tag');
        expectPunct(':');
        const caseTok = expectIdent('a union case model name');
        cases.push({ tag: Number(tagTok.text), typeName: caseTok.text, line: tagTok.line });
        skipSep();
      }
      expectPunct('}');
      rawUnions.push({ name: nameTok.text, cases, line: keyword.line });
    } else {
      fail(keyword, `expected 'enum', 'model' or 'union' but found '${keyword.text}'.`);
    }
  }

  // ---- validation + resolution ------------------------------------------
  const declared = new Map<string, number>();
  const declare = (name: string, line: number): void => {
    if (declared.has(name)) throw idlFail(line, `duplicate declaration '${name}'.`);
    declared.set(name, line);
  };
  for (const e of rawEnums) declare(e.name, e.line);
  for (const m of rawModels) declare(m.name, m.line);
  for (const u of rawUnions) declare(u.name, u.line);

  const enums: EnumDef[] = [];
  const enumByName = new Map<string, EnumDef>();
  for (const raw of rawEnums) {
    if (!IDL_INTEGRAL.has(raw.underlying)) {
      throw idlFail(raw.line, `enum '${raw.name}' underlying type '${raw.underlying}' is not an integral type.`);
    }
    const values: Record<string, number> = {};
    const seenValues = new Map<number, string>();
    for (const member of raw.members) {
      if (member.name in values) {
        throw idlFail(member.line, `duplicate member '${member.name}' in enum '${raw.name}'.`);
      }
      if (seenValues.has(member.value)) {
        throw idlFail(member.line, `duplicate value ${member.value} in enum '${raw.name}' ('${seenValues.get(member.value)}' and '${member.name}').`);
      }
      values[member.name] = member.value;
      seenValues.set(member.value, member.name);
    }
    const def: EnumDef = {
      name: raw.name,
      underlying: IDL_SCALARS[raw.underlying] as ScalarType,
      values,
    };
    enums.push(def);
    enumByName.set(raw.name, def);
  }

  const models: ModelDef[] = [];
  const modelByName = new Map<string, ModelDef>();
  for (const raw of rawModels) {
    const model: ModelDef = { name: raw.name, fields: [] };
    models.push(model);
    modelByName.set(raw.name, model);
  }

  const unions: UnionDef[] = [];
  const unionByName = new Map<string, UnionDef>();
  const unionCases = new Map<string, Record<number, ModelDef>>();
  for (const raw of rawUnions) {
    const cases: Record<number, ModelDef> = {};
    const union: UnionDef = { name: raw.name, cases };
    unions.push(union);
    unionByName.set(raw.name, union);
    unionCases.set(raw.name, cases);
  }

  const resolveElement = (typeText: string, line: number, asElement: boolean): TypeOptions => {
    if (typeText === 'bytes') {
      if (asElement) throw idlFail(line, `'bytes' cannot be a collection element type.`);
      return { type: 'bytes' };
    }
    const scalar = IDL_SCALARS[typeText];
    if (scalar !== undefined) return { type: scalar as ScalarType };
    const enumDef = enumByName.get(typeText);
    if (enumDef) return { type: 'enum', enumType: enumDef };
    const modelDef = modelByName.get(typeText);
    if (modelDef) return { type: 'model', model: modelDef };
    const unionDef = unionByName.get(typeText);
    if (unionDef) return { type: 'union', union: unionDef };
    throw idlFail(line, `unknown type '${typeText}'.`);
  };

  const intOption = (value: string, optName: string, line: number): number => {
    if (!/^-?\d+$/.test(value)) throw idlFail(line, `option '${optName}' expects an integer but found '${value}'.`);
    return Number(value);
  };

  for (const raw of rawModels) {
    const model = modelByName.get(raw.name)!;
    const fieldNames = new Set<string>();
    const orderGroups = new Map<number, RawIdlField[]>();
    for (const field of raw.fields) {
      if (fieldNames.has(field.name)) {
        throw idlFail(field.line, `duplicate field name '${field.name}' in model '${raw.name}'.`);
      }
      fieldNames.add(field.name);
      const group = orderGroups.get(field.order) ?? [];
      group.push(field);
      orderGroups.set(field.order, group);
    }
    for (const [order, group] of orderGroups) {
      if (group.length > 1 && !group.every((f) => f.options.has('bitWidth'))) {
        throw idlFail(group[1].line, `duplicate order ${order} in model '${raw.name}' (only bit fields may share an order).`);
      }
    }

    for (const field of raw.fields) {
      const element = resolveElement(field.typeText, field.line, field.isList || field.isArray);
      const def: FieldDef = { name: field.name, order: field.order, ...element };
      if (field.isArray) {
        def.type = 'array';
        def.element = element;
        def.collection = 'array';
      }
      if (field.isList) {
        def.type = 'array';
        def.element = element;
        def.collection = 'list';
      }
      for (const [optName, optValue] of field.options) {
        switch (optName) {
          case 'format': {
            const key = optValue.toLowerCase();
            const formats: Record<string, FieldDef['format']> = {
              default: 'default', uint24: 'uint24', int24: 'int24',
              uint48: 'uint48', int48: 'int48', varuint32: 'varUInt32',
              varint32: 'varInt32', sevenbit: 'sevenBit', sevenbitencodedint: 'sevenBit',
            };
            const format = formats[key];
            if (format === undefined) throw idlFail(field.line, `unknown format '${optValue}' on member '${field.name}'.`);
            if (format !== 'default') def.format = format;
            break;
          }
          case 'endian':
            if (optValue !== 'little' && optValue !== 'big') {
              throw idlFail(field.line, `option 'endian' on member '${field.name}' must be 'little' or 'big'.`);
            }
            def.endian = optValue;
            break;
          case 'prefix': {
            const key = optValue.toLowerCase();
            const prefixes: Record<string, FieldDef['lengthPrefix']> = {
              varuint32: 'varUInt32', u8: 'u8', u16: 'u16', u32: 'u32', none: 'none',
            };
            const prefix = prefixes[key];
            if (prefix === undefined) throw idlFail(field.line, `unknown prefix '${optValue}' on member '${field.name}'.`);
            def.lengthPrefix = prefix;
            break;
          }
          case 'encoding': {
            const key = optValue.toLowerCase().replace('-', '');
            const encodings: Record<string, FieldDef['textEncoding']> = {
              utf8: 'utf8', ascii: 'ascii', latin1: 'latin1', utf16: 'utf16',
            };
            const encoding = encodings[key];
            if (encoding === undefined) throw idlFail(field.line, `unknown encoding '${optValue}' on member '${field.name}'.`);
            def.textEncoding = encoding;
            break;
          }
          case 'fixedLength': def.fixedLength = intOption(optValue, optName, field.line); break;
          case 'padAfter': def.padAfter = intOption(optValue, optName, field.line); break;
          case 'bitOffset': def.bitOffset = intOption(optValue, optName, field.line); break;
          case 'bitWidth': def.bitWidth = intOption(optValue, optName, field.line); break;
          case 'countFrom': def.countFrom = optValue; break;
          case 'when': def.when = optValue; break;
          case 'optional':
            if (optValue === 'true') def.optional = true;
            else if (optValue === 'false') def.optional = false;
            else throw idlFail(field.line, `option 'optional' on member '${field.name}' must be true or false.`);
            break;
          default:
            throw idlFail(field.line, `unknown option '${optName}' on member '${field.name}'.`);
        }
      }
      model.fields.push(def);
    }
  }

  const caseOwner = new Map<string, string>();
  for (const raw of rawUnions) {
    const tags = new Set<number>();
    for (const unionCase of raw.cases) {
      const caseModel = modelByName.get(unionCase.typeName);
      if (!caseModel) {
        throw idlFail(unionCase.line, `union '${raw.name}' case '${unionCase.typeName}' is not a declared model.`);
      }
      if (tags.has(unionCase.tag)) {
        throw idlFail(unionCase.line, `duplicate tag ${unionCase.tag} in union '${raw.name}'.`);
      }
      tags.add(unionCase.tag);
      const owner = caseOwner.get(unionCase.typeName);
      if (owner !== undefined && owner !== raw.name) {
        throw idlFail(unionCase.line, `model '${unionCase.typeName}' is a case of both '${owner}' and '${raw.name}'.`);
      }
      caseOwner.set(unionCase.typeName, raw.name);
      unionCases.get(raw.name)![unionCase.tag] = caseModel;
    }
  }

  return { models, enums, unions };
}

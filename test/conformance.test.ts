// Conformance-corpus tests: hand-generated cases in
// fixtures/conformance/corpus.json (schema + rows + frozen expected bytes),
// decoded/re-encoded byte-identically, plus decoder-hardening sweeps:
// every proper prefix of the non-optional cases must throw, every single
// bit flip must throw or change the decoded value/canonical bytes, crafted
// length/depth bombs must throw, and seeded random rows must round-trip.
// See CONFORMANCE.md at the repo root for the corpus format.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  crc32,
  crc32Converter,
  defineModel,
  deserialize,
  deserializeUnion,
  serialize,
  serializeUnion,
  WireWriter,
  type ModelDef,
  type UnionDef,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// Corpus loading + interpretation
// ---------------------------------------------------------------------------

function corpusPath(): string {
  const candidates = [
    new URL(`../fixtures/conformance/corpus.json`, import.meta.url),
    new URL(`../../fixtures/conformance/corpus.json`, import.meta.url),
  ];
  for (const url of candidates) {
    const path = fileURLToPath(url);
    if (existsSync(path)) return path;
  }
  throw new Error(`conformance corpus not found (tried: ${candidates.map((u) => fileURLToPath(u)).join(', ')})`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = Record<string, any>;

const corpus = JSON.parse(readFileSync(corpusPath(), 'utf8')) as AnyObj;
const modelsSpec = corpus.models as Record<string, AnyObj>;
const unionsSpec = corpus.unions as Record<string, AnyObj>;

const builtModels = new Map<string, ModelDef>();
const builtUnions = new Map<string, UnionDef>();

function buildUnion(name: string): UnionDef {
  const existing = builtUnions.get(name);
  if (existing) return existing;
  const def = unionsSpec[name];
  const cases: Record<number, ModelDef> = {};
  for (const [tag, modelName] of Object.entries(def.cases as Record<string, string>)) {
    cases[Number(tag)] = buildModel(modelName);
  }
  const union: UnionDef = { name: def.name, cases };
  builtUnions.set(name, union);
  return union;
}

function resolveField(field: AnyObj): AnyObj {
  const out: AnyObj = { ...field };
  if (field.element) out.element = resolveField(field.element);
  if (typeof field.model === 'string') out.model = buildModel(field.model);
  if (typeof field.union === 'string') out.union = buildUnion(field.union);
  if (field.converter === 'crc32') out.converter = crc32Converter;
  return out;
}

function buildModel(name: string): ModelDef {
  const existing = builtModels.get(name);
  if (existing) return existing;
  const def = modelsSpec[name];
  const model = defineModel({ name: def.name, fields: def.fields.map(resolveField) });
  builtModels.set(name, model);
  return model;
}

for (const name of Object.keys(modelsSpec)) buildModel(name);
for (const name of Object.keys(unionsSpec)) buildUnion(name);

// Tagged JSON -> runtime row values (see CONFORMANCE.md for the tag set).
function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function convert(value: any): any {
  if (Array.isArray(value)) return value.map(convert);
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0].startsWith('$')) {
      const tag = keys[0];
      const val = value[tag];
      switch (tag) {
        case '$i64': return BigInt(val);
        case '$bytes': return hexToBytes(val);
        case '$guid': return val;
        case '$decimal': return val;
        case '$datetime': return new Date(val);
        case '$dto': return { ticks: BigInt(val.ticks), offsetMinutes: val.offsetMinutes };
        case '$float':
          return val === 'NaN' ? NaN
            : val === 'Infinity' ? Infinity
            : val === '-Infinity' ? -Infinity
            : val === '-0' ? -0
            : Number(val);
        case '$union': return { tag: val.tag, value: convert(val.value) };
        default: throw new Error(`unknown corpus tag ${tag}`);
      }
    }
    const out: AnyObj = {};
    for (const k of keys) out[k] = convert(value[k]);
    return out;
  }
  return value;
}

// Structural row equality that treats NaN as equal to NaN, distinguishes
// +0 from -0 (Object.is), and compares Dates/bytes/bigints by value.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rowEqual(a: any, b: any): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => rowEqual(x, b[i]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => rowEqual(a[k], b[k]));
  }
  return false;
}

interface CorpusCase {
  name: string;
  model?: string;
  union?: string;
  row: unknown;
  expect?: unknown;
  hex: string;
  shortHex?: string;
  shortExpect?: unknown;
}

const cases = corpus.cases as CorpusCase[];

function encodeCase(c: CorpusCase, row: unknown): Uint8Array {
  return c.union
    ? serializeUnion(builtUnions.get(c.union)!, row as never)
    : serialize(builtModels.get(c.model!)!, row as never);
}

function decodeCase(c: CorpusCase, bytes: Uint8Array): unknown {
  return c.union
    ? deserializeUnion(builtUnions.get(c.union)!, bytes)
    : deserialize(builtModels.get(c.model!)!, bytes);
}

function expectRow(c: CorpusCase): unknown {
  return convert(c.expect !== undefined ? c.expect : c.row);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function containsNaN(value: any): boolean {
  if (typeof value === 'number') return Number.isNaN(value);
  if (Array.isArray(value)) return value.some(containsNaN);
  if (value && typeof value === 'object' && !(value instanceof Date) && !(value instanceof Uint8Array)) {
    return Object.values(value).some(containsNaN);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Byte-parity against the corpus
// ---------------------------------------------------------------------------

for (const c of cases) {
  test(`corpus ${c.name}: encode/decode byte-identical`, () => {
    const encoded = encodeCase(c, convert(c.row));
    assert.equal(bytesToHex(encoded), c.hex, `${c.name}: encoded bytes differ from corpus`);
    const decoded = decodeCase(c, hexToBytes(c.hex));
    assert.ok(rowEqual(decoded, expectRow(c)), `${c.name}: decoded row differs from corpus expectation`);
    const reencoded = encodeCase(c, decoded);
    assert.equal(bytesToHex(reencoded), c.hex, `${c.name}: re-encoded bytes differ from corpus`);
    if (c.shortHex !== undefined) {
      const shortDecoded = decodeCase(c, hexToBytes(c.shortHex));
      assert.ok(
        rowEqual(shortDecoded, convert(c.shortExpect)),
        `${c.name}: short-form decode differs from corpus expectation`,
      );
    }
  });
}

// ---------------------------------------------------------------------------
// Decoder-hardening sweeps
// ---------------------------------------------------------------------------

// Truncation sweep: proper prefixes must throw. Excluded: cases with
// trailing optionals or a trailing when-gated member (BitsWhenOptional,
// EnumModel), whose short forms are valid by design and are covered by the
// corpus shortHex/expect fields above.
const TRUNCATION_EXCLUDED = new Set(['packet-armed', 'packet-disarmed', 'packet-optional-zero', 'mode-off', 'mode-turbo']);

test('truncation sweep: every proper prefix throws', () => {
  for (const c of cases) {
    if (TRUNCATION_EXCLUDED.has(c.name)) continue;
    const bytes = hexToBytes(c.hex);
    if (bytes.length > 1024) continue;
    for (let cut = 0; cut < bytes.length; cut++) {
      let threw = false;
      try {
        decodeCase(c, bytes.slice(0, cut));
      } catch {
        threw = true;
      }
      assert.ok(threw, `${c.name}: prefix of ${cut}/${bytes.length} bytes unexpectedly decoded`);
    }
  }
});

test('bit-flip sweep: flips throw or change the decoded value', () => {
  for (const c of cases) {
    const bytes = hexToBytes(c.hex);
    if (bytes.length > 1024) continue;
    const expected = expectRow(c);
    for (let i = 0; i < bytes.length; i++) {
      const flipped = bytes.slice();
      flipped[i] ^= 0xff;
      let decoded: unknown;
      try {
        decoded = decodeCase(c, flipped);
      } catch {
        continue;
      }
      // A flip may legitimately decode when it lands in ignored padding:
      // then the row is unchanged but canonical re-encoding differs from
      // the flipped bytes. Anything else must change the decoded row.
      // Exception: flips affecting only NaN payload bits are unobservable
      // through JS numbers (engines may preserve or canonicalize the
      // payload on re-encode), so they are not failures.
      let reencoded: Uint8Array | null = null;
      try {
        reencoded = encodeCase(c, decoded);
      } catch {
        reencoded = null; // unencodable decoded row: certainly not silently canonical
      }
      const silentlyCanonical = rowEqual(decoded, expected) && reencoded !== null && bytesEqual(reencoded, flipped);
      assert.ok(
        !silentlyCanonical || containsNaN(decoded),
        `${c.name}: bit flip at byte ${i} silently produced canonical bytes`,
      );
    }
  }
});

test('length-prefix bombs throw instead of allocating', () => {
  const bombBytes = defineModel({ name: 'BombBytes', fields: [{ name: 'Data', order: 0, type: 'bytes' }] });
  const bombString = defineModel({ name: 'BombString', fields: [{ name: 'S', order: 0, type: 'string' }] });
  const bombArray = defineModel({
    name: 'BombArray',
    fields: [{ name: 'Items', order: 0, type: 'array', element: { type: 'int32' } }],
  });

  const hugeBytes = new WireWriter();
  hugeBytes.writeVarUInt32(0xffffffff);
  assert.throws(() => deserialize(bombBytes, hugeBytes.toBytes()));

  const overCapBytes = new WireWriter();
  overCapBytes.writeVarUInt32(1_000_001); // MaxArrayLength is 1_000_000
  for (let i = 0; i < 64; i++) overCapBytes.writeUInt8(0xaa);
  assert.throws(() => deserialize(bombBytes, overCapBytes.toBytes()));

  const hugeString = new WireWriter();
  hugeString.writeVarUInt32(1_000_001);
  assert.throws(() => deserialize(bombString, hugeString.toBytes()));

  const hugeArray = new WireWriter();
  hugeArray.writeVarUInt32(2_000_000);
  for (let i = 0; i < 16; i++) hugeArray.writeUInt8(0);
  assert.throws(() => deserialize(bombArray, hugeArray.toBytes()));
});

test('float32/float16 overflow saturates to Infinity (multi-engine parity)', () => {
  // Finite doubles too large for float32/float16 saturate to +/-Infinity
  // (IEEE cast semantics) instead of raising.
  const model = defineModel({
    name: 'FloatEdges',
    fields: [
      { name: 'F', order: 0, type: 'float32' },
      { name: 'H', order: 1, type: 'float16' },
    ],
  });
  assert.deepEqual(deserialize(model, serialize(model, { F: 1e300, H: 1e30 })), { F: Infinity, H: Infinity });
  assert.deepEqual(deserialize(model, serialize(model, { F: -1e300, H: -1e30 })), { F: -Infinity, H: -Infinity });
});

test('datetime range: out-of-range milliseconds throw the format error', () => {
  const model = defineModel({
    name: 'DateEdges',
    fields: [{ name: 'T', order: 0, type: 'datetime' }],
  });
  const craft = (ms: number): Uint8Array => {
    const w = new WireWriter();
    w.writeInt64(BigInt(ms));
    return w.toBytes();
  };
  // Boundaries of the representable range decode fine...
  assert.equal(deserialize<{ T: Date }>(model, craft(253402300799999)).T.getTime(), 253402300799999);
  assert.equal(deserialize<{ T: Date }>(model, craft(-62135596800000)).T.getTime(), -62135596800000);
  // ...and one millisecond beyond either end is rejected (no Invalid
  // Date, no bare OverflowError/ArgumentOutOfRangeException).
  assert.throws(() => deserialize(model, craft(253402300800000)));
  assert.throws(() => deserialize(model, craft(-62135596800001)));
});

test('decimal: malformed scale/reserved flags throw the format error', () => {
  // Mirrors the .NET decimal constructor validation: scale must be 0-28
  // and reserved flag bits (0-15, 24-30) must be zero.
  const model = defineModel({
    name: 'DecimalEdges',
    fields: [{ name: 'A', order: 0, type: 'decimal' }],
  });
  const craft = (flags: number): Uint8Array => {
    const w = new WireWriter();
    w.writeInt32(0);
    w.writeInt32(0);
    w.writeInt32(0);
    w.writeInt32(flags | 0);
    return w.toBytes();
  };
  assert.throws(() => deserialize(model, craft(255 << 16)));
  assert.throws(() => deserialize(model, craft(1 << 24)));
  assert.deepEqual(deserialize(model, craft((28 << 16) | 0x80000000)), { A: '-0.0000000000000000000000000000' });
});

test('varint overflow throws', () => {
  const varModel = defineModel({
    name: 'VarModel',
    fields: [{ name: 'A', order: 0, type: 'uint32', format: 'varUInt32' }],
  });
  const overflow = Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01);
  assert.throws(() => deserialize(varModel, overflow));
});

test('nesting-depth bomb throws; shallow nesting decodes', () => {
  // A chain of 80 distinct nested models (no self-reference needed):
  // Nest0 { V } <- Nest1 { V, Child: Nest0? } <- ... Each level adds one
  // int32 (V) followed by the child bytes; the deepest level omits Child.
  const chain: ModelDef[] = [
    defineModel({ name: 'Nest0', fields: [{ name: 'V', order: 0, type: 'int32' }] }),
  ];
  for (let i = 1; i < 80; i++) {
    chain.push(defineModel({
      name: `Nest${i}`,
      fields: [
        { name: 'V', order: 0, type: 'int32' },
        { name: 'Child', order: 1, type: 'model', model: chain[i - 1], optional: true },
      ],
    }));
  }
  const deepBytes = (depth: number): Uint8Array => {
    let bytes = Uint8Array.of(7, 0, 0, 0);
    for (let i = 0; i < depth; i++) {
      const head = new Uint8Array(4);
      new DataView(head.buffer).setInt32(0, i, true);
      const next = new Uint8Array(head.length + bytes.length);
      next.set(head);
      next.set(bytes, head.length);
      bytes = next;
    }
    return bytes;
  };
  // Control: shallow nesting must decode.
  deserialize(chain[9], deepBytes(9));
  // 79 levels exceeds the default MaxDepth (64).
  assert.throws(() => deserialize(chain[79], deepBytes(79)));
});

// ---------------------------------------------------------------------------
// Seeded fuzz round-trips
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rng = () => number;
const ri = (rng: Rng, min: number, max: number): number => Math.floor(rng() * (max - min + 1)) + min;
const pick = <T,>(rng: Rng, arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;
const randU32 = (rng: Rng): number => Math.floor(rng() * 4294967296);
const randI64 = (rng: Rng): bigint => {
  const v = (BigInt(randU32(rng)) << 32n) | BigInt(randU32(rng));
  return v >= 1n << 63n ? v - (1n << 64n) : v;
};
const randU64 = (rng: Rng): bigint => (BigInt(randU32(rng)) << 32n) | BigInt(randU32(rng));

const STRING_ALPHABET = ['a', 'b', 'Z', '0', ' ', 'é', 'Ω', '🌍', '\n', '"', '\\'];
function randString(rng: Rng, maxLen: number): string {
  const n = ri(rng, 0, maxLen);
  let s = '';
  for (let i = 0; i < n; i++) s += pick(rng, STRING_ALPHABET);
  return s;
}
function randAscii(rng: Rng, maxLen: number): string {
  const n = ri(rng, 0, maxLen);
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(ri(rng, 32, 126));
  return s;
}
function randBytes(rng: Rng, maxLen: number): Uint8Array {
  const out = new Uint8Array(ri(rng, 0, maxLen));
  for (let i = 0; i < out.length; i++) out[i] = ri(rng, 0, 255);
  return out;
}
function fixedBytes(rng: Rng, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = ri(rng, 0, 255);
  return out;
}
const FLOAT_POOL = [0, -0, 1, -1, 3.14, 1e300, -1e-300, 5e-324, NaN, Infinity, -Infinity, 123456.789];
const F16_POOL = [0, -0, 1, -1, 0.5, 65504, -65504, NaN, Infinity, -Infinity, 3.140625];
const GUID_POOL = [
  '00000000-0000-0000-0000-000000000000',
  '00112233-4455-6677-8899-aabbccddeeff',
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
];
const DECIMAL_POOL = ['0', '1', '-1', '123.45', '-0.0001', '79228162514264337593543950335', '0.000000000000000000000000001', '1000000.5'];
const DATE_POOL_MS = [0, -62135596800000, 253402300799999, 951782400000, -2147483648000];
const OFFSET_POOL = [-720, -480, 0, 330, 345, 840];

interface GenResult {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  row: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  expect?: any;
  unionDef?: string;
}

function genAllScalars(rng: Rng): GenResult {
  const f32 = pick(rng, FLOAT_POOL);
  const row = {
    Flag: rng() < 0.5,
    U8: ri(rng, 0, 255),
    I8: ri(rng, -128, 127),
    I16: ri(rng, -32768, 32767),
    U16: ri(rng, 0, 65535),
    Ch: pick(rng, ['\u0000', 'a', 'Ω', 'é', '\n']),
    I32: ri(rng, -2147483648, 2147483647),
    U32: randU32(rng),
    I64: randI64(rng),
    U64: randU64(rng),
    F16: pick(rng, F16_POOL),
    F32: f32,
    F64: pick(rng, FLOAT_POOL),
    Id: pick(rng, GUID_POOL),
    WhenTs: new Date(pick(rng, DATE_POOL_MS)),
    Span: randI64(rng),
    Stamp: { ticks: BigInt(Math.floor(rng() * 253402300800000) - 62135596800000) * 10000n, offsetMinutes: pick(rng, OFFSET_POOL) },
    Amount: pick(rng, DECIMAL_POOL),
    Name: randString(rng, 24),
  };
  return { row, expect: { ...row, F32: Math.fround(f32) } };
}

function genFormats(rng: Rng): GenResult {
  return {
    row: {
      A: randU32(rng),
      B: ri(rng, -2147483648, 2147483647),
      C: ri(rng, -8388608, 8388607),
      D: ri(rng, 0, 16777215),
      E: ri(rng, 0, 65535),
      F: randU64(rng),
      G: ri(rng, -8388608, 8388607),
    },
  };
}

function genStringsBytes(rng: Rng): GenResult {
  const latinAlphabet = ['a', 'b', 'é', 'è', 'à', 'ÿ', 'ü'];
  let latin = '';
  const latinLen = ri(rng, 0, 40);
  for (let i = 0; i < latinLen; i++) latin += pick(rng, latinAlphabet);
  return {
    row: {
      S: randString(rng, 60),
      S8: randAscii(rng, 200),
      S16: randAscii(rng, 500),
      B: randBytes(rng, 120),
      B32: randBytes(rng, 40),
      Tag: fixedBytes(rng, 4),
      Latin: latin,
    },
  };
}

function genPoint(rng: Rng): AnyObj {
  return { X: ri(rng, -2147483648, 2147483647), Y: ri(rng, -2147483648, 2147483647) };
}

function genCollections(rng: Rng): GenResult {
  const numbers = Array.from({ length: ri(rng, 0, 8) }, () => ri(rng, -2147483648, 2147483647));
  const words = Array.from({ length: ri(rng, 0, 6) }, () => randString(rng, 10));
  const blobs = Array.from({ length: ri(rng, 0, 5) }, () => randBytes(rng, 20));
  const flags = Array.from({ length: ri(rng, 0, 6) }, () => rng() < 0.5);
  const points = Array.from({ length: ri(rng, 0, 5) }, () => genPoint(rng));
  return { row: { Numbers: numbers, Words: words, Blobs: blobs, Flags: flags, Points: points } };
}

function genNested(rng: Rng): GenResult {
  const inner = (): AnyObj => ({ X: ri(rng, -2147483648, 2147483647), S: randString(rng, 10) });
  return { row: { Inner: inner(), Items: Array.from({ length: ri(rng, 0, 4) }, inner) } };
}

function genFraming(rng: Rng): GenResult {
  const payload = randBytes(rng, 300);
  return { row: { Length: payload.length, Payload: payload, Tag: fixedBytes(rng, 4), Check: ri(rng, 0, 65535) } };
}

function genBitsWhenOptional(rng: Rng): GenResult {
  const row = {
    Kind: ri(rng, 0, 3),
    Flags: ri(rng, 0, 7),
    Armed: rng() < 0.5,
    Gated: ri(rng, -2147483648, 2147483647),
    Note: randString(rng, 8),
    Name: randString(rng, 8),
    Level: ri(rng, -2147483648, 2147483647),
    Score: pick(rng, FLOAT_POOL),
  };
  return { row, expect: row.Armed ? row : { ...row, Gated: 0, Note: '' } };
}

function genEnumModel(rng: Rng): GenResult {
  const mode = pick(rng, [0, 1, 7]);
  const row = { Mode: mode, Extra: randString(rng, 8) };
  return { row, expect: mode === 7 ? row : { Mode: mode, Extra: '' } };
}

function genUnionValue(rng: Rng): AnyObj {
  const tag = pick(rng, [1, 2, 3]);
  if (tag === 1) return { tag, value: { Radius: pick(rng, FLOAT_POOL) } };
  if (tag === 2) return { tag, value: { Text: randString(rng, 12) } };
  return { tag, value: genPoint(rng) };
}

function genUnionField(rng: Rng): GenResult {
  return { row: { Kind: ri(rng, -2147483648, 2147483647), Shape: genUnionValue(rng) } };
}

function genDeepNest(rng: Rng): GenResult {
  return { row: { Child: { Child: { V: ri(rng, -2147483648, 2147483647) }, N: ri(rng, -2147483648, 2147483647) } } };
}

const FUZZ_GENERATORS: Record<string, (rng: Rng) => GenResult> = {
  AllScalars: genAllScalars,
  Formats: genFormats,
  StringsBytes: genStringsBytes,
  Collections: genCollections,
  Nested: genNested,
  Framing: genFraming,
  BitsWhenOptional: genBitsWhenOptional,
  EnumModel: genEnumModel,
  UnionField: genUnionField,
  DeepNest: genDeepNest,
};

test('seeded fuzz: random rows round-trip for every corpus model', () => {
  const rng = mulberry32(0xc0ffee);
  for (const [modelName, gen] of Object.entries(FUZZ_GENERATORS)) {
    const model = builtModels.get(modelName)!;
    for (let i = 0; i < 120; i++) {
      const { row, expect } = gen(rng);
      const encoded = serialize(model, row);
      const decoded = deserialize(model, encoded);
      assert.ok(rowEqual(decoded, expect ?? row), `${modelName} fuzz #${i}: decoded row differs`);
      assert.ok(bytesEqual(serialize(model, decoded), encoded), `${modelName} fuzz #${i}: re-encoded bytes differ`);
    }
  }
  // Union roots.
  const shape = builtUnions.get('ShapeUnion')!;
  for (let i = 0; i < 120; i++) {
    const row = genUnionValue(rng);
    const encoded = serializeUnion(shape, row as never);
    const decoded = deserializeUnion(shape, encoded);
    assert.ok(rowEqual(decoded, row), `ShapeUnion fuzz #${i}: decoded row differs`);
    assert.ok(bytesEqual(serializeUnion(shape, decoded as never), encoded), `ShapeUnion fuzz #${i}: re-encoded bytes differ`);
  }
});

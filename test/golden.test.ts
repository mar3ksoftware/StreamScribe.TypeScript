// Golden-vector tests: decode the frozen .NET wire vectors in
// fixtures/golden/ (copied from the StreamScribe repo - the source of truth
// for the wire format) and re-encode them byte-identically.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  baselinesMatch,
  clearBit,
  clearFlag,
  ContextNullError,
  crc32,
  crc32c,
  createImmutableStream,
  createMutableStream,
  createStreamBuilder,
  brotliConverter,
  compressFramePayload,
  crc32Converter,
  decodeLz4Block,
  decompressFramePayload,
  deserializeJson,
  decimalFromBits,
  decimalToBits,
  defineModel,
  deserialize,
  deserializeUnion,
  dumpLayout,
  ensureCompatible,
  extractValue,
  fingerprint,
  dumpBaseline,
  encodeLz4Block,
  generateChunks,
  generateChunksAsync,
  generateChunksAsyncEnumerable,
  getBits,
  getBits64,
  getSignedBits,
  getSignedBits64,
  guidFromBytes,
  hasFlag,
  ImmutableStream,
  inspect,
  inspectEntries,
  insertValue,
  InteractivePointer,
  isBitSet,
  guidToBytes,
  layoutHash,
  lz4Converter,
  maskUInt32,
  maskUInt64,
  MutableStream,
  packUInt32,
  packUInt64,
  parseIdl,
  PointerOverflowError,
  readAllFields,
  readMessageFrameAsync,
  readMessageFrames,
  readMessagesAsync,
  readObject,
  registerConverter,
  readTagged,
  scanFrames,
  scanTaggedFields,
  serializeJson,
  ScribeFormatError,
  serialize,
  serializedSize,
  serializeUnion,
  setBit,
  setBits,
  setBits64,
  setFlag,
  setSignedBits,
  StreamBuilder,
  toCSharp,
  toDart,
  toGo,
  toGoModel,
  toJsonSchema,
  toKotlin,
  toProto,
  toPython,
  toPythonModel,
  toRust,
  toTypeScript,
  toTypeScriptModel,
  ScribeTruncatedInputError,
  unpackUInt32,
  unpackUInt64,
  WireReader,
  WireWriter,
  verifyBaseline,
  writeMessageAsync,
  writeMessageFrame,
  writeObject,
  writeAllFields,
  writeTagged,
  type ScribeConverter,
  type MemoryChunk,
  type ModelDef,
  type UnionDef,
} from '../src/index.js';

function vector(name: string): Uint8Array {
  // The test file lives in test/ as source (bun test) and in dist/test/ when
  // built (node --test), so the golden fixtures are one level up in one
  // layout and two levels up in the other. Try both, source layout first.
  const candidates = [
    new URL(`../fixtures/golden/${name}`, import.meta.url),
    new URL(`../../fixtures/golden/${name}`, import.meta.url),
  ];
  for (const url of candidates) {
    const path = fileURLToPath(url);
    if (existsSync(path)) return new Uint8Array(readFileSync(path));
  }
  throw new Error(
    `golden vector not found: ${name} (tried: ${candidates.map((u) => fileURLToPath(u)).join(', ')})`,
  );
}

interface GoldenPrimitives { A: number; B: number; C: number; D: number; E: string; F: boolean }
const GoldenPrimitives = defineModel({
  name: 'GoldenPrimitives',
  fields: [
    { name: 'A', order: 0, type: 'int32' },
    { name: 'B', order: 1, type: 'uint16', endian: 'big' },
    { name: 'C', order: 2, type: 'uint32', format: 'varUInt32' },
    { name: 'D', order: 3, type: 'int32', format: 'int24' },
    { name: 'E', order: 4, type: 'string' },
    { name: 'F', order: 5, type: 'bool' },
  ],
});

test('G1 primitives: decode values and re-encode byte-identically', () => {
  const bytes = vector('G1_Primitives.bin');
  const value = deserialize<GoldenPrimitives>(GoldenPrimitives, bytes);
  assert.equal(value.A, 0x01020304);
  assert.equal(value.B, 0x0506);
  assert.equal(value.C, 300);
  assert.equal(value.D, -1);
  assert.equal(value.E, 'Hi');
  assert.equal(value.F, true);
  assert.deepEqual(serialize(GoldenPrimitives, value), bytes);
});

interface GoldenCollections { Numbers: number[]; Words: string[] }
const GoldenCollections = defineModel({
  name: 'GoldenCollections',
  fields: [
    { name: 'Numbers', order: 0, type: 'array', element: { type: 'int32' } },
    { name: 'Words', order: 1, type: 'array', lengthPrefix: 'u16', element: { type: 'string' } },
  ],
});

test('G2 collections: decode values and re-encode byte-identically', () => {
  const bytes = vector('G2_Collections.bin');
  const value = deserialize<GoldenCollections>(GoldenCollections, bytes);
  assert.deepEqual(value.Numbers, [1, 2]);
  assert.deepEqual(value.Words, ['a', 'bc']);
  assert.deepEqual(serialize(GoldenCollections, value), bytes);
});

const GoldenBits = defineModel({
  name: 'GoldenBits',
  fields: [
    { name: 'Kind', order: 0, type: 'uint32', bitOffset: 0, bitWidth: 2 },
    { name: 'Flags', order: 0, type: 'uint32', bitOffset: 2, bitWidth: 3 },
  ],
});

test('G3 bits: decode values and re-encode byte-identically', () => {
  const bytes = vector('G3_Bits.bin');
  const value = deserialize<{ Kind: number; Flags: number }>(GoldenBits, bytes);
  assert.equal(value.Kind, 3);
  assert.equal(value.Flags, 5);
  assert.deepEqual(serialize(GoldenBits, value), bytes);
});

const GoldenFraming = defineModel({
  name: 'GoldenFraming',
  fields: [
    { name: 'Length', order: 0, type: 'uint32' },
    { name: 'Payload', order: 1, type: 'bytes', countFrom: 'Length' },
    { name: 'Tag', order: 2, type: 'bytes', fixedLength: 4 },
    { name: 'Check', order: 3, type: 'uint16', padAfter: 2 },
  ],
});

test('G4 framing: CountFrom, fixed padding and PadAfter round-trip', () => {
  const bytes = vector('G4_Framing.bin');
  const value = deserialize<{ Length: number; Payload: Uint8Array; Tag: Uint8Array; Check: number }>(
    GoldenFraming, bytes,
  );
  assert.equal(value.Length, 3);
  assert.deepEqual([...value.Payload], [0xaa, 0xbb, 0xcc]);
  assert.deepEqual([...value.Tag], [0x01, 0x02, 0x00, 0x00]);
  assert.equal(value.Check, 0x1234);
  assert.deepEqual(serialize(GoldenFraming, value), bytes);
});

const GoldenCrc = defineModel({
  name: 'GoldenCrc',
  fields: [
    { name: 'Length', order: 0, type: 'uint32' },
    { name: 'Data', order: 1, type: 'bytes', countFrom: 'Length' },
    { name: 'Checksum', order: 2, type: 'uint32', converter: crc32Converter },
  ],
});

test('G5 crc: decode values, verify checksum, re-encode byte-identically', () => {
  const bytes = vector('G5_Crc.bin');
  const value = deserialize<{ Length: number; Data: Uint8Array; Checksum: number }>(GoldenCrc, bytes);
  assert.equal(value.Length, 3);
  assert.deepEqual([...value.Data], [0x61, 0x62, 0x63]);
  assert.deepEqual(serialize(GoldenCrc, value), bytes);
  const corrupted = bytes.slice();
  corrupted[5] ^= 0xff; // inside the "abc" payload (after the 4-byte length)
  assert.throws(() => deserialize(GoldenCrc, corrupted), /CRC32 mismatch/);
});

const GoldenOptional = defineModel({
  name: 'GoldenOptional',
  fields: [
    { name: 'Name', order: 0, type: 'string' },
    { name: 'Level', order: 1, type: 'int32', optional: true },
  ],
});

test('G6 optional: full vector round-trips, short vector keeps the default', () => {
  const full = vector('G6_OptionalFull.bin');
  const value = deserialize<{ Name: string; Level: number }>(GoldenOptional, full);
  assert.equal(value.Name, 'Z');
  assert.equal(value.Level, 7);
  assert.deepEqual(serialize(GoldenOptional, value), full);

  const short = deserialize<{ Name: string; Level: number }>(GoldenOptional, vector('G6_OptionalShort.bin'));
  assert.equal(short.Name, 'Z');
  assert.equal(short.Level, 0);
});

const GoldenWhen = defineModel({
  name: 'GoldenWhen',
  fields: [
    { name: 'Armed', order: 0, type: 'bool' },
    { name: 'Yield', order: 1, type: 'int32', when: 'Armed' },
  ],
});

test('G8 when: true carries the member, false skips it (and reads the default)', () => {
  const armedBytes = vector('G8_WhenTrue.bin');
  const armed = deserialize<{ Armed: boolean; Yield: number }>(GoldenWhen, armedBytes);
  assert.equal(armed.Armed, true);
  assert.equal(armed.Yield, 42);
  assert.deepEqual(serialize(GoldenWhen, armed), armedBytes);

  const disarmedBytes = vector('G8_WhenFalse.bin');
  const disarmed = deserialize<{ Armed: boolean; Yield: number }>(GoldenWhen, disarmedBytes);
  assert.equal(disarmed.Armed, false);
  assert.equal(disarmed.Yield, 0);
  assert.deepEqual(serialize(GoldenWhen, disarmed), disarmedBytes);
});

// ---------------------------------------------------------------------------
// Unit checks for the wire helpers
// ---------------------------------------------------------------------------

test('crc32 matches the standard check value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('varint encodings round-trip', () => {
  const w = new WireWriter();
  w.writeVarUInt32(300);
  w.writeVarUInt32(0xffffffff);
  w.writeVarInt32(-1);
  w.writeVarInt32(123456);
  w.writeSevenBitEncodedInt(-1);
  const r = new WireReader(w.toBytes());
  assert.equal(r.readVarUInt32(), 300);
  assert.equal(r.readVarUInt32(), 0xffffffff);
  assert.equal(r.readVarInt32(), -1);
  assert.equal(r.readVarInt32(), 123456);
  assert.equal(r.readSevenBitEncodedInt(), -1);
  assert.equal(r.atEnd, true);
});

test('seven-bit -1 is five bytes (BinaryWriter-compatible)', () => {
  const w = new WireWriter();
  w.writeSevenBitEncodedInt(-1);
  assert.deepEqual([...w.toBytes()], [0xff, 0xff, 0xff, 0xff, 0x0f]);
});

test('48-bit ints round-trip at the edges', () => {
  const w = new WireWriter();
  w.writeInt48(-(2 ** 47));
  w.writeUInt48(2 ** 48 - 1);
  w.writeInt48(123456789, 'big');
  const r = new WireReader(w.toBytes());
  assert.equal(r.readInt48(), -(2 ** 47));
  assert.equal(r.readUInt48(), 2 ** 48 - 1);
  assert.equal(r.readInt48('big'), 123456789);
  assert.throws(() => new WireWriter().writeInt48(2 ** 47), /out of range/);
});

test('float16 round-trips common values', () => {
  for (const v of [0, 1.5, -2, 65504, 0.00006103515625, -0.000000059604644775390625]) {
    const w = new WireWriter();
    w.writeFloat16(v);
    assert.equal(new WireReader(w.toBytes()).readFloat16(), v, `float16 ${v}`);
  }
  const w = new WireWriter();
  w.writeFloat16(Infinity);
  assert.equal(new WireReader(w.toBytes()).readFloat16(), Infinity);
});

test('guid bytes follow the .NET mixed-endian layout', () => {
  const guid = '00112233-4455-6677-8899-aabbccddeeff';
  const bytes = guidToBytes(guid);
  assert.deepEqual(
    [...bytes],
    [0x33, 0x22, 0x11, 0x00, 0x55, 0x44, 0x77, 0x66, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff],
  );
  assert.equal(guidFromBytes(bytes), guid);
});

test('decimal bits round-trip exact strings', () => {
  for (const s of ['0', '1.5', '-123.4500', '79228162514264337593543950335', '0.001']) {
    assert.equal(decimalFromBits(decimalToBits(s)), s);
  }
  assert.deepEqual(decimalToBits('1.5'), [15, 0, 0, 1 << 16]);
});

test('lz4: literal block round-trips and match decoding works', () => {
  const payload = new TextEncoder().encode('the quick brown fox jumps over the lazy dog '.repeat(4));
  const block = encodeLz4Block(payload);
  assert.deepEqual(decodeLz4Block(block, payload.length), payload);

  // Hand-built block: literals "ab", match offset 2 length 4, end token.
  const matchBlock = Uint8Array.of(0x20, 0x61, 0x62, 0x02, 0x00, 0x00);
  assert.equal(new TextDecoder().decode(decodeLz4Block(matchBlock, 6)), 'ababab');

  assert.throws(() => decodeLz4Block(Uint8Array.of(0x10, 0x61), 5), /decoded 1 byte/);
});

test('lz4 converter field round-trips through a model (incl. empty)', () => {
  const model = defineModel({
    name: 'Lz4Packet',
    fields: [{ name: 'Blob', order: 0, type: 'bytes', converter: lz4Converter }],
  });
  const value = { Blob: new TextEncoder().encode('compressible compressible compressible') };
  const back = deserialize<{ Blob: Uint8Array }>(model, serialize(model, value));
  assert.deepEqual(back.Blob, value.Blob);

  const emptyBack = deserialize<{ Blob: Uint8Array }>(model, serialize(model, { Blob: new Uint8Array(0) }));
  assert.equal(emptyBack.Blob.length, 0);
});

test('message framing round-trips and truncated frames throw', () => {
  const w = new WireWriter();
  writeMessageFrame(w, Uint8Array.of(1, 2, 3));
  writeMessageFrame(w, new TextEncoder().encode('second'));
  const frames = readMessageFrames(w.toBytes());
  assert.equal(frames.length, 2);
  assert.deepEqual([...frames[0]], [1, 2, 3]);
  assert.equal(new TextDecoder().decode(frames[1]), 'second');
  assert.throws(() => readMessageFrames(Uint8Array.of(5, 0, 0, 0, 1)), ScribeTruncatedInputError);
});

test('framing length prefix is configurable (u8/u16, both endians) with overflow guards', async () => {
  // U8: one-byte header, sync round-trip.
  const w8 = new WireWriter();
  writeMessageFrame(w8, Uint8Array.of(1, 2, 3), { lengthPrefix: 'u8' });
  assert.deepEqual([...w8.toBytes()], [3, 1, 2, 3]);
  assert.deepEqual([...readMessageFrames(w8.toBytes(), undefined, { lengthPrefix: 'u8' })[0]], [1, 2, 3]);
  assert.throws(() => writeMessageFrame(new WireWriter(), new Uint8Array(300), { lengthPrefix: 'u8' }), ScribeFormatError);

  // U16 big-endian: 300-byte payload survives (header 0x01 0x2C), 70,000 does not.
  const w16 = new WireWriter();
  const payload300 = new Uint8Array(300).fill(7);
  writeMessageFrame(w16, payload300, { lengthPrefix: 'u16', endian: 'big' });
  const b16 = w16.toBytes();
  assert.deepEqual([b16[0], b16[1]], [0x01, 0x2c]);
  assert.deepEqual([...readMessageFrames(b16, undefined, { lengthPrefix: 'u16', endian: 'big' })[0]], [...payload300]);
  assert.throws(() => writeMessageFrame(new WireWriter(), new Uint8Array(70_000), { lengthPrefix: 'u16' }), ScribeFormatError);

  // U16 little-endian async model round-trip through 1-byte chunks.
  const framing = { lengthPrefix: 'u16', endian: 'little' } as const;
  const chunks: Uint8Array[] = [];
  const sink = (c: Uint8Array) => { chunks.push(c.slice()); };
  await writeMessageAsync(sink, GoldenPrimitives, { A: 1, B: 2, C: 3, D: 4, E: 'x', F: true }, undefined, framing);
  const all = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
  let off = 0;
  for (const c of chunks) { all.set(c, off); off += c.length; }
  async function* oneByte(data: Uint8Array): AsyncGenerator<Uint8Array> {
    for (let i = 0; i < data.length; i++) yield data.subarray(i, i + 1);
  }
  const got: unknown[] = [];
  for await (const v of readMessagesAsync(oneByte(all), GoldenPrimitives, undefined, framing)) got.push(v);
  assert.deepEqual(got, [{ A: 1, B: 2, C: 3, D: 4, E: 'x', F: true }]);

  // Truncated U16 header (single byte then EOF) throws.
  await assert.rejects(
    () => readMessageFrameAsync((async function* () { yield Uint8Array.of(1); })(), undefined, { lengthPrefix: 'u16' }),
    ScribeTruncatedInputError,
  );
});

test('tagged envelopes sort, skip unknown/reserved and reject tag 0', () => {
  const bytes = writeTagged([
    [7, Uint8Array.of(9)],
    [1, Uint8Array.of(1, 2)],
  ]);
  const all = readTagged(bytes);
  assert.deepEqual([...all.get(1)!], [1, 2]);
  assert.deepEqual([...all.get(7)!], [9]);

  const known = readTagged(bytes, { knownTags: [1] });
  assert.equal(known.size, 1);
  assert.equal(known.has(7), false);

  assert.throws(() => writeTagged([[0, Uint8Array.of(1)]]), /positive/);
  assert.throws(() => writeTagged([[3, Uint8Array.of(1)]], { reservedTags: [3] }), /reserved/);

  const w = new WireWriter();
  w.writeUInt32(0, 'little');
  w.writeUInt32(1, 'little');
  w.writeUInt8(0xaa);
  assert.throws(() => readTagged(w.toBytes()), /reserved/);
});

test('unions round-trip by tag and reject unknown tags', () => {
  const circle: ModelDef = defineModel({
    name: 'Circle',
    fields: [{ name: 'Radius', order: 0, type: 'float64' }],
  });
  const label: ModelDef = defineModel({
    name: 'Label',
    fields: [{ name: 'Text', order: 0, type: 'string' }],
  });
  const shape: UnionDef = { name: 'Shape', cases: { 1: circle, 2: label } };

  const bytes = serializeUnion(shape, { tag: 2, value: { Text: 'hi' } });
  const back = deserializeUnion(shape, bytes) as { tag: number; value: { Text: string } };
  assert.equal(back.tag, 2);
  assert.equal(back.value.Text, 'hi');

  assert.throws(() => deserializeUnion(shape, Uint8Array.of(9)), /Unknown union tag 9/);
});

test('When with an enum literal gates the member', () => {
  const model = defineModel({
    name: 'ModePacket',
    fields: [
      {
        name: 'Mode', order: 0, type: 'enum',
        enumType: { underlying: 'int32', values: { Off: 0, On: 1 } },
      },
      { name: 'Extra', order: 1, type: 'string', when: 'Mode == On' },
    ],
  });
  const on = serialize(model, { Mode: 1, Extra: 'yes' });
  assert.deepEqual(deserialize<{ Mode: number; Extra: string }>(model, on), { Mode: 1, Extra: 'yes' });
  const off = serialize(model, { Mode: 0, Extra: 'yes' });
  assert.deepEqual(deserialize<{ Mode: number; Extra: string }>(model, off), { Mode: 0, Extra: '' });
});

test('CountFrom mismatch on write throws', () => {
  assert.throws(
    () => serialize(GoldenFraming, { Length: 9, Payload: Uint8Array.of(1), Tag: new Uint8Array(0), Check: 0 }),
    /CountFrom/,
  );
});

test('truncated input throws ScribeTruncatedInputError', () => {
  const bytes = vector('G1_Primitives.bin');
  assert.throws(() => deserialize(GoldenPrimitives, bytes.slice(0, bytes.length - 1)), ScribeTruncatedInputError);
  assert.throws(() => deserialize(GoldenPrimitives, new Uint8Array(0)), ScribeTruncatedInputError);
});

// ---------------------------------------------------------------------------
// Layout hash + schema export (parity with .NET ScribeDebug / ScribeSchema).
// Hash goldens are the exact values asserted in the .NET test suite
// (ScribeLayoutHashTests) for the same models; names carry the .NET full type
// names so the fingerprints interoperate.

const HASH_NS = 'StreamScribe.Tests.Serialization.';
const HashGoldenPrimitives: ModelDef = {
  name: HASH_NS + 'GoldenPrimitives',
  fields: [
    { name: 'A', order: 0, type: 'int32' },
    { name: 'B', order: 1, type: 'uint16', endian: 'big' },
    { name: 'C', order: 2, type: 'uint32', format: 'varUInt32' },
    { name: 'D', order: 3, type: 'int32', format: 'int24' },
    { name: 'E', order: 4, type: 'string' },
    { name: 'F', order: 5, type: 'bool' },
  ],
};
const HashGoldenBits: ModelDef = {
  name: HASH_NS + 'GoldenBits',
  fields: [
    { name: 'Kind', order: 0, type: 'uint32', bitWidth: 2 },
    { name: 'Flags', order: 0, type: 'uint32', bitOffset: 2, bitWidth: 3 },
  ],
};
const HashGoldenFraming: ModelDef = {
  name: HASH_NS + 'GoldenFraming',
  fields: [
    { name: 'Length', order: 0, type: 'uint32' },
    { name: 'Payload', order: 1, type: 'bytes', countFrom: 'Length' },
    { name: 'Tag', order: 2, type: 'bytes', fixedLength: 4 },
    { name: 'Check', order: 3, type: 'uint16', padAfter: 2 },
  ],
};
const HashGoldenCrc: ModelDef = {
  name: HASH_NS + 'GoldenCrc',
  fields: [
    { name: 'Length', order: 0, type: 'uint32' },
    { name: 'Data', order: 1, type: 'bytes', countFrom: 'Length' },
    { name: 'Checksum', order: 2, type: 'uint32', converter: crc32Converter },
  ],
};
const HashGoldenWhen: ModelDef = {
  name: HASH_NS + 'GoldenWhen',
  fields: [
    { name: 'Armed', order: 0, type: 'bool' },
    { name: 'Yield', order: 1, type: 'int32', when: 'Armed' },
  ],
};
const HashWhenPacket: ModelDef = {
  name: HASH_NS + 'WhenPacket',
  fields: [
    { name: 'HasPayload', order: 0, type: 'bool' },
    { name: 'Payload', order: 1, type: 'int32', when: 'HasPayload' },
    { name: 'Trailer', order: 2, type: 'byte' },
  ],
};

test('layout hash matches the .NET golden values', () => {
  assert.equal(layoutHash(HashGoldenPrimitives), '125efb6934e78486');
  assert.equal(layoutHash(HashGoldenBits), '563edc108ec328cd');
  assert.equal(layoutHash(HashGoldenCrc), '4d80503106e2898a');
  assert.equal(layoutHash(HashGoldenWhen), '6256d2ecf581bd43');
  assert.equal(layoutHash(HashWhenPacket), 'd94e10cfc6ccdcaa');
  assert.equal(layoutHash(HashGoldenFraming), 'ec201b9ca927f975');
  assert.equal(fingerprint(HashGoldenBits), layoutHash(HashGoldenBits));
  assert.notEqual(layoutHash(HashGoldenBits), layoutHash(HashGoldenPrimitives));
});

test('dumpLayout describes framing, bits and converters', () => {
  assert.match(dumpLayout(HashGoldenWhen), /when Armed/);
  assert.match(dumpLayout(HashGoldenBits), /bits 2\+3 of 8 \(Little\)/);
  assert.match(dumpLayout(HashGoldenFraming), /count from Length/);
  assert.match(dumpLayout(HashGoldenFraming), /fixed 4/);
  assert.match(dumpLayout(HashGoldenCrc), /converter StreamScribe\.Serialization\.ScribeCrc32Converter/);
});

test('ensureCompatible throws on fingerprint mismatch', () => {
  assert.throws(() => ensureCompatible(HashGoldenBits, '0000000000000000'), /Protocol mismatch/);
  ensureCompatible(HashGoldenBits, layoutHash(HashGoldenBits));
});

const SchemaCustomer: ModelDef = {
  name: 'SchemaCustomer',
  fields: [
    { name: 'Name', order: 0, type: 'string' },
    { name: 'Level', order: 1, type: 'int32', optional: true },
  ],
};
const SchemaOrder = defineModel({
  name: 'SchemaOrder',
  fields: [
    { name: 'Id', order: 0, type: 'int32' },
    { name: 'Customer', order: 1, type: 'model', model: SchemaCustomer },
    { name: 'Raw', order: 2, type: 'bytes', countFrom: 'Id' },
    { name: 'HasNote', order: 3, type: 'bool' },
    { name: 'Note', order: 4, type: 'string', when: 'HasNote' },
  ],
});

test('json schema export mirrors ScribeSchema', () => {
  const schema = toJsonSchema(SchemaOrder);
  assert.match(schema, /"\$schema":"https:\/\/json-schema\.org\/draft\/2020-12\/schema"/);
  assert.match(schema, /"title":"SchemaOrder"/);
  assert.ok(schema.includes('"Id":{"type":"integer"}'));
  assert.ok(schema.includes('"Customer":{"$ref":"#/$defs/SchemaCustomer"}'));
  assert.ok(schema.includes('"Raw":{"type":"string","contentEncoding":"base64"}'));
  assert.ok(schema.includes('"required":["Id","Customer","Raw","HasNote"]'));
  assert.ok(schema.includes('"$defs":{"SchemaCustomer":{"type":"object"'));
  assert.ok(toJsonSchema(SchemaCustomer).includes('"required":["Name"]'));
});

test('typescript export emits interfaces with optional marks', () => {
  const ts = toTypeScript(SchemaOrder);
  assert.ok(ts.includes('export interface SchemaOrder {'));
  assert.ok(ts.includes('Id: number;'));
  assert.ok(ts.includes('Customer: SchemaCustomer;'));
  assert.ok(ts.includes('Raw: Uint8Array;'));
  assert.ok(ts.includes('HasNote: boolean;'));
  assert.ok(ts.includes('Note?: string;'));
  assert.ok(ts.includes('export interface SchemaCustomer {'));
  assert.ok(ts.includes('Level?: number;'));
});

test('python/go/rust/dart/kotlin schema exports mirror ScribeSchema', () => {
  const py = toPython(SchemaOrder);
  assert.ok(py.includes('class SchemaOrder:'));
  assert.ok(py.includes('Note: Optional[str]'));
  assert.ok(py.includes('Raw: bytes'));
  const go = toGo(SchemaOrder);
  assert.ok(go.includes('type SchemaOrder struct {'));
  assert.ok(go.includes('Note *string'));
  const rust = toRust(SchemaOrder);
  assert.ok(rust.includes('pub struct SchemaOrder {'));
  assert.ok(rust.includes('pub Note: Option<String>,'));
  const dart = toDart(SchemaOrder);
  assert.ok(dart.includes('class SchemaOrder {'));
  assert.ok(dart.includes('final String? Note;'));
  assert.ok(dart.includes('factory SchemaOrder.fromJson'));
  const kotlin = toKotlin(SchemaOrder);
  assert.ok(kotlin.includes('data class SchemaOrder('));
  assert.ok(kotlin.includes('val Note: String? = null,'));
});

test('csharp/proto schema exports mirror ScribeSchema', () => {
  const cs = toCSharp(SchemaOrder);
  assert.ok(cs.includes('public sealed partial class SchemaOrder'));
  assert.ok(cs.includes('[ScribeField(0)] public int Id { get; set; }'));
  assert.ok(cs.includes('[ScribeField(2, CountFrom = nameof(Id))] public byte[] Raw { get; set; } = [];'));
  assert.ok(cs.includes('[ScribeField(1, Optional = true)] public int Level { get; set; }'));
  const styled = defineModel({
    name: 'Styled',
    fields: [
      { name: 'Amount', order: 0, type: 'int32', format: 'varUInt32' },
      { name: 'Label', order: 1, type: 'string', lengthPrefix: 'u16', textEncoding: 'latin1' },
    ],
  });
  const styledCs = toCSharp(styled);
  assert.ok(styledCs.includes('[ScribeField(0, Format = ScribeFormat.VarUInt32)] public int Amount { get; set; }'));
  assert.ok(
    styledCs.includes(
      '[ScribeField(1, LengthPrefix = ScribeLengthPrefix.U16, TextEncoding = ScribeTextEncoding.Latin1)] public string Label { get; set; } = "";',
    ),
  );
  const proto = toProto(SchemaOrder);
  assert.ok(proto.includes('syntax = "proto3";'));
  assert.ok(proto.includes('message SchemaOrder {'));
  assert.ok(proto.includes('int32 Id = 1;'));
  assert.ok(proto.includes('optional int32 Level = 2;'));
  assert.ok(proto.includes('string Note = 5; // present when HasNote'));
  const tsModel = toTypeScriptModel(SchemaOrder);
  assert.ok(tsModel.includes("import { defineModel } from '@mar3ksoftware/streamscribe';"));
  assert.ok(tsModel.includes('export const SchemaCustomer = defineModel({'));
  assert.ok(tsModel.includes("{ name: 'Id', order: 0, type: 'int32' }"));
  assert.ok(tsModel.includes("{ name: 'Customer', order: 1, type: 'model', model: SchemaCustomer }"));
  assert.ok(tsModel.includes("{ name: 'Raw', order: 2, type: 'bytes', countFrom: 'Id' }"));
  assert.ok(tsModel.includes("{ name: 'Note', order: 4, type: 'string', when: 'HasNote' }"));
  assert.ok(tsModel.includes("{ name: 'Level', order: 1, type: 'int32', optional: true }"));
  assert.ok(tsModel.indexOf('export const SchemaCustomer') < tsModel.indexOf('export const SchemaOrder'));
  const pyModel = toPythonModel(SchemaOrder);
  assert.ok(pyModel.includes('scribe_field, scribe_model'));
  assert.ok(pyModel.includes('class SchemaOrder:'));
  assert.ok(pyModel.includes('Id: int = scribe_field(order = 0)'));
  assert.ok(pyModel.includes('Customer: SchemaCustomer = scribe_field(order = 1)'));
  assert.ok(pyModel.includes('Raw: bytes = scribe_field(order = 2, count_from = "Id")'));
  assert.ok(pyModel.includes('Note: Optional[str] = scribe_field(order = 4, when = "HasNote")'));
  const goModel = toGoModel(SchemaOrder);
  assert.ok(goModel.includes('package schema'));
  assert.ok(goModel.includes('type SchemaOrder struct {'));
  assert.ok(goModel.includes('`scribe:"2,countfrom=Id"`'));
  assert.ok(goModel.includes('`scribe:"4,when=HasNote"`'));
});

test('robustness: every truncation/corruption of golden payloads fails typed or succeeds', () => {
  const cases: [string, ModelDef][] = [
    ['G1_Primitives.bin', GoldenPrimitives],
    ['G2_Collections.bin', GoldenCollections],
    ['G3_Bits.bin', GoldenBits],
    ['G4_Framing.bin', GoldenFraming],
  ];
  for (const [file, model] of cases) {
    const bytes = vector(file);
    for (let len = 0; len < bytes.length; len++) {
      try {
        deserialize(model, bytes.slice(0, len));
      } catch (e) {
        assert.ok(
          e instanceof ScribeFormatError || e instanceof ScribeTruncatedInputError,
          `${file} truncated@${len}: unexpected ${String(e)}`,
        );
      }
    }
    for (let i = 0; i < bytes.length; i++) {
      const copy = Uint8Array.from(bytes);
      copy[i] ^= 0xff;
      try {
        deserialize(model, copy);
      } catch (e) {
        assert.ok(
          e instanceof ScribeFormatError || e instanceof ScribeTruncatedInputError,
          `${file} corrupt@${i}: unexpected ${String(e)}`,
        );
      }
    }
  }
});

// ---------------------------------------------------------------------------
// Parity completion: LZ4 compression, Brotli, named converters, baselines,
// Inspect, async framing, list-kind hashing.

test('lz4 encoder compresses repetitive payloads and round-trips', () => {
  const repetitive = new Uint8Array(10000).fill(7);
  const encoded = encodeLz4Block(repetitive);
  assert.ok(encoded.length < 100, 'expected strong compression, got ' + encoded.length);
  assert.deepEqual(decodeLz4Block(encoded, repetitive.length), repetitive);
  const semi = new Uint8Array(8192);
  for (let i = 0; i < semi.length; i++) semi[i] = i % 97 < 90 ? (i >> 3) & 0xff : (i * 31) & 0xff;
  const encSemi = encodeLz4Block(semi);
  assert.ok(encSemi.length < semi.length);
  assert.deepEqual(decodeLz4Block(encSemi, semi.length), semi);
  assert.deepEqual(decodeLz4Block(encodeLz4Block(new Uint8Array(0)), 0), new Uint8Array(0));
});

test('brotli converter round-trips where a codec is available', () => {
  const model = defineModel({
    name: 'BrotliPacket',
    fields: [{ name: 'Data', order: 0, type: 'bytes', converter: brotliConverter }],
  });
  const value = { Data: new TextEncoder().encode('compressible data '.repeat(20)) };
  let bytes: Uint8Array;
  try {
    bytes = serialize(model, value);
  } catch (e) {
    // Older Node without node:zlib access: the converter reports this clearly.
    if (e instanceof Error && e.message.includes('codec unavailable')) return;
    throw e;
  }
  assert.deepEqual(deserialize(model, bytes), value);
  assert.ok(bytes.length < value.Data.length);
});

const addOneConverter: ScribeConverter = {
  write(writer, value) { writer.writeUInt32((value as number) + 1, 'little'); },
  read(reader) { return reader.readUInt32('little') - 1; },
};
registerConverter('test-suite/add-one', addOneConverter, 'int32');

test('named converter registry resolves, rejects duplicates and unknowns', () => {
  assert.throws(() => registerConverter('test-suite/add-one', addOneConverter));
  const model = defineModel({
    name: 'InlinePacket',
    fields: [
      { name: 'Id', order: 0, type: 'int32' },
      { name: 'Offset', order: 1, type: 'int32', converterName: 'test-suite/add-one' },
    ],
  });
  assert.deepEqual(deserialize(model, serialize(model, { Id: 1, Offset: 5 })), { Id: 1, Offset: 5 });
  assert.match(dumpLayout(model), /inline converter 'test-suite\/add-one'/);
  assert.match(inspect(model, serialize(model, { Id: 1, Offset: 5 })), /\.Offset : inline converter 'test-suite\/add-one' = 5/);
  const unknown = defineModel({
    name: 'UnknownConvPacket',
    fields: [{ name: 'X', order: 0, type: 'int32', converterName: 'test-suite/never-registered' }],
  });
  assert.throws(() => serialize(unknown, { X: 1 }), /unknown inline converter/);
});

test('list collection kind hashes differently from array (wire bytes identical)', () => {
  const asArray: ModelDef = { name: 'Bag', fields: [{ name: 'Items', order: 0, type: 'array', element: { type: 'int32' } }] };
  const asList: ModelDef = { name: 'Bag', fields: [{ name: 'Items', order: 0, type: 'array', collection: 'list', element: { type: 'int32' } }] };
  assert.notEqual(layoutHash(asArray), layoutHash(asList));
  assert.equal(dumpLayout(asArray), dumpLayout(asList));
});

const BaselineCircle: ModelDef = { name: 'BaselineCircle', fields: [{ name: 'Radius', order: 0, type: 'float64' }] };
const BaselineSquare: ModelDef = { name: 'BaselineSquare', fields: [{ name: 'Side', order: 0, type: 'float64' }] };
const BaselineShape: UnionDef = { name: 'BaselineShape', cases: { 1: BaselineCircle, 2: BaselineSquare } };
const BaselineDoc: ModelDef = {
  name: 'BaselineDoc',
  fields: [
    { name: 'Title', order: 0, type: 'string' },
    { name: 'Shape', order: 1, type: 'union', union: BaselineShape },
    { name: 'Count', order: 2, type: 'uint32' },
    { name: 'Note', order: 3, type: 'string', optional: true },
  ],
};

test('baseline dump is exact and stable; verify enforces the evolution policy', () => {
  const baseline = dumpBaseline([BaselineDoc, BaselineShape]);
  assert.equal(baseline, [
    "# StreamScribe wire baseline v1. Lines: 'Type.Member: Order' and 'Type#tag: Case'.",
    '# Regenerate with ScribeDebug.DumpBaseline() only for intentional protocol changes and review the diff.',
    'BaselineCircle.Radius: 0',
    'BaselineDoc.Title: 0',
    'BaselineDoc.Shape: 1',
    'BaselineDoc.Count: 2',
    'BaselineDoc.Note: 3',
    'BaselineShape#1: BaselineCircle',
    'BaselineShape#2: BaselineSquare',
    'BaselineSquare.Side: 0',
  ].join('\n'));
  assert.equal(dumpBaseline([BaselineShape, BaselineDoc]), baseline);
  verifyBaseline(baseline, [BaselineDoc, BaselineShape]);
  const DocNoTitle: ModelDef = { ...BaselineDoc, fields: BaselineDoc.fields.filter((f) => f.name !== 'Title') };
  assert.throws(() => verifyBaseline(baseline, [DocNoTitle, BaselineShape]), /was removed/);
  assert.throws(() => verifyBaseline(baseline.replace('BaselineDoc.Count: 2', 'BaselineDoc.Count: 9'), [BaselineDoc, BaselineShape]), /moved from order/);
  assert.throws(() => verifyBaseline(baseline.replace('BaselineDoc.Title: 0\n', ''), [BaselineDoc, BaselineShape]), /new and required/);
  const DocV2: ModelDef = { ...BaselineDoc, fields: [...BaselineDoc.fields, { name: 'Extra', order: 4, type: 'string', optional: true }] };
  verifyBaseline(baseline, [DocV2, BaselineShape]);
  assert.throws(
    () => verifyBaseline(baseline.replace('BaselineShape#2: BaselineSquare', 'BaselineShape#2: BaselineCircle'), [BaselineDoc, BaselineShape]),
    /changed case set/,
  );
  assert.throws(() => verifyBaseline('this is not a baseline', [BaselineDoc]), /Malformed baseline/);
});

test('baselinesMatch ignores line order and comments, detects changes', () => {
  const baseline = dumpBaseline([BaselineDoc, BaselineShape]);
  assert.ok(baselinesMatch(baseline, baseline));
  assert.ok(baselinesMatch(baseline, baseline.split('\n').reverse().join('\n')));
  assert.ok(!baselinesMatch(baseline, baseline.replace('BaselineDoc.Count: 2', 'BaselineDoc.Count: 3')));
  assert.throws(() => baselinesMatch('nope', 'also nope'), /Malformed baseline/);
});

test('inspect annotates spans, values, absent members and truncation', () => {
  const bytes = serialize(GoldenPrimitives, { A: 0x01020304, B: 0x0506, C: 300, D: -1, E: 'Hi', F: true });
  const dump = inspect(GoldenPrimitives, bytes);
  assert.match(dump, /\.A : Int32 \(Little\) = 16909060/);
  assert.match(dump, /\.B : UInt16 \(Big\) = 1286/);
  assert.match(dump, /\.E : string \(Utf8, prefix VarUInt32\) = "Hi"/);
  assert.match(dump, /\.F : Boolean \(Little\) = True/);
  assert.match(dump, /0000\.\.0004/);
  assert.match(inspect(GoldenPrimitives, bytes.slice(0, 5)), /<truncated:/);
  assert.match(inspect(GoldenPrimitives, Uint8Array.from([...bytes, 9, 9, 9])), /trailing 3 byte\(s\) ignored/);

  const whenModel = defineModel({
    name: 'InspectWhen',
    fields: [
      { name: 'Armed', order: 0, type: 'bool' },
      { name: 'Yield', order: 1, type: 'int32', when: 'Armed' },
      { name: 'Level', order: 2, type: 'int32', optional: true },
    ],
  });
  assert.match(
    inspect(whenModel, serialize(whenModel, { Armed: false, Yield: 42, Level: 7 })),
    /\.Yield : <absent: When 'Armed' was not true>/,
  );
  assert.match(
    inspect(whenModel, serialize(whenModel, { Armed: true, Yield: 42, Level: 7 }).slice(0, 5)),
    /\.Level : <absent: end of input>/,
  );
  assert.match(inspect(GoldenBits, serialize(GoldenBits, { Kind: 3, Flags: 5 })), /bits 2\+3 of 8 \(Little\) = 5/);
});

test('async framing round-trips over 1-byte chunks and rejects truncation', async () => {
  const chunks: Uint8Array[] = [];
  const sink = (c: Uint8Array) => { chunks.push(c.slice()); };
  await writeMessageAsync(sink, GoldenPrimitives, { A: 1, B: 2, C: 3, D: 4, E: 'x', F: true });
  await writeMessageAsync(sink, GoldenPrimitives, { A: 5, B: 6, C: 7, D: 8, E: 'yy', F: false });
  const all = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
  let off = 0;
  for (const c of chunks) { all.set(c, off); off += c.length; }
  async function* oneByte(data: Uint8Array): AsyncGenerator<Uint8Array> {
    for (let i = 0; i < data.length; i++) yield data.subarray(i, i + 1);
  }
  const got: unknown[] = [];
  for await (const v of readMessagesAsync(oneByte(all), GoldenPrimitives)) got.push(v);
  assert.deepEqual(got, [
    { A: 1, B: 2, C: 3, D: 4, E: 'x', F: true },
    { A: 5, B: 6, C: 7, D: 8, E: 'yy', F: false },
  ]);
  const first = await readMessageFrameAsync((async function* () { yield all; })());
  assert.ok(first.length > 0);
  await assert.rejects(async () => {
    for await (const _ of readMessagesAsync(oneByte(all.slice(0, all.length - 2)), GoldenPrimitives)) { /* drain */ }
  }, ScribeTruncatedInputError);
});

test('direct WireWriter/WireReader operations without a model', () => {
  const writer = new WireWriter();
  writer.writeInt32BigEndian(0x01020304);
  writer.writeUInt16LittleEndian(0x0506);
  writer.writeInt8(-5);
  writer.writeStringU8('hi');
  writer.writeStringU16('hé', 'big');
  writer.writeStringU32('x', 'little');
  writer.writeHalf(1.5);
  const bytes = writer.toBytes();

  const reader = new WireReader(bytes);
  assert.equal(reader.readInt32BigEndian(), 0x01020304);
  assert.equal(reader.readUInt16LittleEndian(), 0x0506);
  assert.equal(reader.readInt8(), -5);
  assert.equal(reader.readStringU8(), 'hi');
  assert.equal(reader.readStringU16('big'), 'hé');
  assert.equal(reader.readStringU32('little'), 'x');
  assert.equal(reader.readHalf(), 1.5);
  assert.equal(reader.atEnd, true);
  assert.equal(reader.tryReadUInt8(), null);

  // Endian pairs produce exactly the endian-parameter bytes.
  const a = new WireWriter(); a.writeInt64BigEndian(9n); a.writeDoubleLittleEndian(2.5);
  const b = new WireWriter(); b.writeInt64(9n, 'big'); b.writeDouble(2.5, 'little');
  assert.deepEqual(a.toBytes(), b.toBytes());

  // String caps mirror the .NET extensions.
  assert.throws(() => new WireWriter().writeStringU8('x'.repeat(256)), /exceeds U8 max/);

  // Cursor movement, alignment and try-reads.
  const r2 = new WireReader(Uint8Array.from([1, 2, 3, 4, 5]));
  assert.equal(r2.alignRead(4), 0);
  r2.moveBy(1);
  assert.equal(r2.alignRead(4), 3);
  assert.equal(r2.tryReadBytes(2), null);
  assert.equal(r2.position, 4);
  r2.moveTo(0);
  assert.deepEqual(r2.tryReadBytes(2), Uint8Array.from([1, 2]));
  assert.throws(() => r2.moveTo(6), PointerOverflowError);
  assert.throws(() => r2.moveBy(-3), PointerOverflowError);

  const dest = new Uint8Array(4);
  const r3 = new WireReader(Uint8Array.from([9, 8]));
  assert.equal(r3.readInto(dest), 2);
  assert.deepEqual(dest.subarray(0, 2), Uint8Array.from([9, 8]));
  assert.throws(() => r3.readExactly(new Uint8Array(2)), /Cannot read 2 bytes at position 2 \(got 0\)/);

  // Checksums over the whole stream; CRC-32C check value for "123456789".
  const text = new TextEncoder().encode('123456789');
  assert.equal(crc32(text), 0xcbf43926);
  assert.equal(crc32c(text), 0xe3069283);
  const r4 = new WireReader(text);
  r4.skip(3);
  assert.equal(r4.crc32(), 0xcbf43926);
  assert.equal(r4.crc32C(), 0xe3069283);
  assert.equal(r4.byteAt(0), 0x31);
  assert.deepEqual([...new WireReader(text)], [...text]);
});

test('MutableStream/ImmutableStream/StreamBuilder mirror the .NET stream layer', () => {
  const stream = createMutableStream();
  stream.writeUInt32LittleEndian(0x11223344).writeStringU8('Ok');
  assert.equal(stream.length, 7);
  assert.equal(stream.position, 7);

  // Writes overwrite at the cursor inside existing content, .NET-style.
  stream.moveTo(0);
  assert.equal(stream.readUInt32LittleEndian(), 0x11223344);
  stream.moveTo(0).writeUInt16LittleEndian(0x5566);
  assert.deepEqual(stream.toBytes().subarray(0, 2), Uint8Array.from([0x66, 0x55]));
  assert.equal(stream.length, 7);

  // fillWith overwrites all existing bytes and parks the cursor at the end.
  stream.fillWith(0xee);
  assert.deepEqual(stream.toBytes(), new Uint8Array(7).fill(0xee));
  assert.equal(stream.position, 7);

  // Clone is independent; slice yields a read-only stream.
  const copy = stream.clone();
  copy.moveTo(0).writeUInt8(1);
  assert.equal(stream.byteAt(0), 0xee);
  const slice = stream.slice(2, 2);
  assert.ok(slice instanceof ImmutableStream);
  assert.equal(slice.length, 2);
  assert.equal(slice.readUInt8(), 0xee);
  assert.ok(stream.equals(copy) === false);
  assert.ok(stream.equals(stream.toBytes()));

  // Builder: factories and consume-once build semantics.
  const immutable = StreamBuilder.createImmutable(Uint8Array.from([7, 8]));
  assert.ok(immutable instanceof ImmutableStream);
  assert.equal(immutable.readUInt8(), 7);
  const builder = StreamBuilder.getInstance().withContext(Uint8Array.from([1, 2, 3]));
  const mutable = builder.buildMutableStream();
  assert.ok(mutable instanceof MutableStream);
  assert.equal(mutable.length, 3);
  assert.equal(builder.buildMutableStream().length, 0); // context consumed
  assert.throws(() => builder.buildImmutableStream(), ContextNullError);
  assert.equal(createStreamBuilder().buildMutableStream().length, 0);
  assert.equal(createImmutableStream(Uint8Array.from([4])).readUInt8(), 4);
});

test('writeObject/readObject/serializedSize operate on existing streams', () => {
  const value = { A: 1, B: 2, C: 3, D: 4, E: 'x', F: true };
  const stream = createMutableStream();
  stream.writeUInt8(0xee); // model payload starts at offset 1
  writeObject(stream, GoldenPrimitives, value);
  assert.equal(serializedSize(GoldenPrimitives, value), serialize(GoldenPrimitives, value).length);
  assert.equal(stream.toBytes().length, 1 + serializedSize(GoldenPrimitives, value));

  stream.moveTo(1);
  assert.deepEqual(readObject(stream, GoldenPrimitives), value);

  const writer = new WireWriter();
  writeObject(writer, GoldenPrimitives, value);
  assert.deepEqual(writer.toBytes(), serialize(GoldenPrimitives, value));
});

test('BitPack packs and extracts fields least-significant-bit first', () => {
  const packed = packUInt32([0b101, 3], [0b11, 2]);
  assert.equal(packed, 0b11101);
  assert.deepEqual(unpackUInt32(packed, 3, 2), [0b101, 0b11]);
  assert.equal(getBits(packed, 3, 2), 0b11);
  assert.equal(setBits(0, 4, 3, 0b101), 0b1010000);
  assert.equal(maskUInt32(3), 0b111);
  assert.equal(maskUInt32(32), 0xffffffff);
  assert.equal(maskUInt64(64), (1n << 64n) - 1n);

  // 0b101 in 3 bits is the signed value -3.
  assert.equal(getSignedBits(0b101, 0, 3), -3);
  assert.equal(setSignedBits(0, 0, 3, -3), 0b101);
  assert.equal(getSignedBits64(0b101n, 0, 3), -3n);

  const packed64 = packUInt64([5n, 3], [7n, 3]);
  assert.equal(packed64, 61n);
  assert.deepEqual(unpackUInt64(packed64, 3, 3), [5n, 7n]);
  assert.equal(getBits64(setBits64(0n, 10, 4, 9n), 10, 4), 9n);

  assert.throws(() => getBits(0, 31, 2), /offset \+ count/);
  assert.throws(() => setBits(0, 0, 3, 8), /does not fit/);
  assert.throws(() => packUInt32([1, 33]), /exceeds the 32-bit unit/);
});

test('bitwise helpers operate on number and bigint values', () => {
  assert.equal(clearBit(0xff, 1), 0xfd);
  assert.equal(setBit(0, 5), 32);
  assert.equal(isBitSet(32, 5), true);
  assert.equal(isBitSet(32, 4), false);
  assert.equal(extractValue(0b110110, 2, 3), 0b101);
  assert.equal(insertValue(0, 4, 0b11), 0b110000);
  assert.equal(hasFlag(0b110, 0b100), true);
  assert.equal(setFlag(0b100, 0b001), 0b101);
  assert.equal(clearFlag(0b111, 0b010), 0b101);
  assert.equal(setBit(0n, 40), 1n << 40n);
  assert.equal(extractValue(0xffn << 8n, 8, 8), 0xffn);
  assert.throws(() => clearBit(0, 32), /out of range/);
  assert.throws(() => isBitSet(0n, 64), /out of range/);
});

test('generateChunks partitions buffers and streams', async () => {
  const data = Uint8Array.from({ length: 10 }, (_, i) => i);
  const chunks: MemoryChunk[] = [...generateChunks(4, data)];
  assert.deepEqual(chunks.map((c) => c.position), [0, 4, 8]);
  assert.deepEqual(chunks.map((c) => c.data.length), [4, 4, 2]);
  assert.deepEqual(chunks[1].data, Uint8Array.from([4, 5, 6, 7]));
  assert.throws(() => generateChunks(0, data), /Chunk size must be > 0/);

  const streamed: MemoryChunk[] = [];
  async function* bytes(): AsyncGenerator<number> {
    for (const byte of data) yield byte;
  }
  for await (const chunk of generateChunksAsyncEnumerable(3, bytes())) streamed.push(chunk);
  assert.deepEqual(streamed.map((c) => c.position), [0, 3, 6, 9]);
  assert.deepEqual(streamed.flatMap((c) => [...c.data]), [...data]);

  const collected = await generateChunksAsync(5, data);
  assert.deepEqual(collected.map((c) => c.data.length), [5, 5]);
});

test('InteractivePointer enforces its boundaries', () => {
  const pointer = new InteractivePointer(0, 3);
  assert.equal(pointer.current, 0);
  pointer.advance();
  pointer.setOffset(2);
  assert.equal(pointer.current, 3);
  assert.throws(() => pointer.advance(), PointerOverflowError);
  assert.throws(() => pointer.advance(), /has to be contained within the range of 0\.\.3/);
  pointer.regress();
  pointer.setPosition(0);
  assert.equal(pointer.current, 0);
  assert.throws(() => pointer.setBoundaries(2, 5), /will cause the value of 0 to overflow/);
  pointer.setStartBoundary(0);
  pointer.setStopBoundary(2);
  assert.equal(pointer.stop, 2);
  assert.throws(() => pointer.setOffset(3), PointerOverflowError);
});

test('scanFrames reports offsets/lengths and flags truncation without throwing', () => {
  const frame = (payload: number[]): Uint8Array => {
    const w = new WireWriter();
    writeMessageFrame(w, Uint8Array.from(payload));
    return w.toBytes();
  };
  const both = new Uint8Array([...frame([1, 2, 3]), ...frame([4])]);
  const frames = scanFrames(both);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], {
    index: 0, offset: 0, headerLength: 4, payloadOffset: 4, declaredLength: 3, totalLength: 7, isTruncated: false,
  });
  assert.equal(frames[1].offset, 7);
  assert.equal(frames[1].declaredLength, 1);
  assert.equal(frames[1].isTruncated, false);

  // Truncated payload and truncated header are reported, never thrown.
  const cutPayload = scanFrames(both.slice(0, 6));
  assert.equal(cutPayload.length, 1);
  assert.equal(cutPayload[0].isTruncated, true);
  assert.equal(cutPayload[0].declaredLength, 3);
  const cutHeader = scanFrames(frame([9]).slice(0, 3));
  assert.equal(cutHeader.length, 1);
  assert.equal(cutHeader[0].isTruncated, true);
  assert.equal(cutHeader[0].headerLength, 3);
  assert.equal(cutHeader[0].declaredLength, 0);
  assert.deepEqual(scanFrames(new Uint8Array(0)), []);

  // Custom prefix: U16 big-endian.
  const be = scanFrames(Uint8Array.from([0x00, 0x03, 9, 8, 7]), { lengthPrefix: 'u16', endian: 'big' });
  assert.equal(be.length, 1);
  assert.equal(be[0].headerLength, 2);
  assert.equal(be[0].declaredLength, 3);
  assert.equal(be[0].isTruncated, false);
});

test('scanTaggedFields reports tags/spans and flags out-of-order and truncation', () => {
  const bytes = writeTagged([[1, Uint8Array.from([0xaa])], [3, Uint8Array.from([0xbb, 0xcc])]]);
  const fields = scanTaggedFields(bytes);
  assert.equal(fields.length, 2);
  assert.deepEqual(fields[0], {
    index: 0, tag: 1, offset: 0, headerLength: 8, payloadOffset: 8,
    declaredLength: 1, isTruncated: false, isOutOfOrder: false,
  });
  assert.equal(fields[1].tag, 3);
  assert.equal(fields[1].offset, 9);
  assert.equal(fields[1].declaredLength, 2);

  // Out of order: hand-build tag 3 then tag 2.
  const w = new WireWriter();
  w.writeUInt32(3, 'little'); w.writeUInt32(1, 'little'); w.writeUInt8(7);
  w.writeUInt32(2, 'little'); w.writeUInt32(1, 'little'); w.writeUInt8(8);
  const oo = scanTaggedFields(w.toBytes());
  assert.equal(oo.length, 2);
  assert.equal(oo[1].tag, 2);
  assert.equal(oo[1].isOutOfOrder, true);

  const cut = scanTaggedFields(bytes.slice(0, 18));
  assert.equal(cut.length, 2);
  assert.equal(cut[1].isTruncated, true);
  assert.equal(cut[1].declaredLength, 2);
  assert.deepEqual(scanTaggedFields(new Uint8Array(0)), []);
});

test('inspectEntries mirrors the text dump lines with spans and markers', () => {
  const bytes = serialize(GoldenPrimitives, { A: 42, B: 5, C: 300, D: -1, E: 'Hi', F: true });
  const entries = inspectEntries(GoldenPrimitives, bytes);
  const dump = inspect(GoldenPrimitives, bytes);
  assert.equal(entries.length, dump.split('\n').length);
  const a = entries.find((e) => e.path.endsWith('.A'));
  assert.ok(a);
  assert.equal(a.offset, 0);
  assert.equal(a.endOffset, 4);
  assert.equal(a.preview, '42');
  assert.match(a.description, /Int32/);
  assert.equal(a.isMarker, false);

  const truncated = inspectEntries(GoldenPrimitives, bytes.slice(0, 5));
  const last = truncated[truncated.length - 1];
  assert.equal(last.isMarker, true);
  assert.match(last.description, /^truncated:/);
  assert.equal(last.offset, -1);

  // Absent Optional member: marker with no span.
  const whenModel = defineModel({
    name: 'EntriesWhen',
    fields: [
      { name: 'Armed', order: 0, type: 'bool' },
      { name: 'Level', order: 1, type: 'int32', optional: true },
    ],
  });
  const absent = inspectEntries(whenModel, serialize(whenModel, { Armed: true, Level: 7 }).slice(0, 1));
  const level = absent.find((e) => e.path.endsWith('.Level'));
  assert.ok(level);
  assert.equal(level.isMarker, true);
  assert.match(level.description, /^absent:/);
  assert.equal(level.endOffset, -1);
});

// ---------------------------------------------------------------------------
// fix153: frame LZ4 compression, JSON projection, IDL, tagged preservation.
// ---------------------------------------------------------------------------

test('lz4-compressed frames round-trip and match the [0,0] empty form', () => {
  const framing = { compression: 'lz4' } as const;
  const payload = new TextEncoder().encode('compressible compressible compressible payload payload');
  const w = new WireWriter();
  writeMessageFrame(w, payload, framing);
  writeMessageFrame(w, new Uint8Array(0), framing);
  const frames = readMessageFrames(w.toBytes(), undefined, framing);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], payload);
  assert.deepEqual(frames[1], new Uint8Array(0));
  assert.deepEqual(compressFramePayload(new Uint8Array(0)), Uint8Array.of(0, 0));
  assert.deepEqual(decompressFramePayload(Uint8Array.of(0, 0)), new Uint8Array(0));
  // Corrupt inputs throw: trailing bytes, and a declared length over the cap.
  assert.throws(() => decompressFramePayload(Uint8Array.of(0, 0, 9)), ScribeFormatError);
  assert.throws(() => decompressFramePayload(compressFramePayload(payload), 4), ScribeFormatError);
});

test('lz4-compressed async frames round-trip', async () => {
  const framing = { compression: 'lz4' } as const;
  const chunks: Uint8Array[] = [];
  const sink = (chunk: Uint8Array) => { chunks.push(chunk); };
  await writeMessageAsync(sink, GoldenPrimitives, { A: 42, B: 5, C: 300, D: -1, E: 'Hi', F: true }, undefined, framing);
  await writeMessageAsync(sink, GoldenPrimitives, { A: 1, B: 2, C: 3, D: 4, E: 'again again again', F: false }, undefined, framing);
  const got: unknown[] = [];
  for await (const value of readMessagesAsync(chunks, GoldenPrimitives, undefined, framing)) {
    got.push(value);
  }
  assert.deepEqual(got, [
    { A: 42, B: 5, C: 300, D: -1, E: 'Hi', F: true },
    { A: 1, B: 2, C: 3, D: 4, E: 'again again again', F: false },
  ]);
});

const JsonInner = defineModel({
  name: 'JsonInner',
  fields: [
    { name: 'Note', order: 0, type: 'string' },
    { name: 'Score', order: 1, type: 'float64' },
  ],
});
const JsonPing = defineModel({
  name: 'JsonPing',
  fields: [{ name: 'Seq', order: 0, type: 'int32' }],
});
const JsonReading = defineModel({
  name: 'JsonReading',
  fields: [{ name: 'Value', order: 0, type: 'int32' }],
});
const JsonSignal: UnionDef = { name: 'JsonSignal', cases: { 1: JsonPing, 2: JsonReading } };
const JsonOuter = defineModel({
  name: 'JsonOuter',
  fields: [
    { name: 'Id', order: 0, type: 'int32' },
    { name: 'Enabled', order: 1, type: 'bool' },
    { name: 'Kind', order: 2, type: 'enum', enumType: { name: 'JsonColor', underlying: 'byte', values: { Red: 1, Blue: 2 } } },
    { name: 'Blob', order: 3, type: 'bytes' },
    { name: 'Inner', order: 4, type: 'model', model: JsonInner },
    { name: 'Signal', order: 5, type: 'union', union: JsonSignal },
    { name: 'Tag', order: 6, type: 'string', optional: true },
  ],
});

test('JSON projection round-trips models, unions, enums and base64', () => {
  const value = {
    Id: 42,
    Enabled: true,
    Kind: 2,
    Blob: Uint8Array.of(1, 2, 250),
    Inner: { Note: 'héllo', Score: 1.5 },
    Signal: { tag: 2, value: { Value: -7 } },
    Tag: '',
  };
  const json = serializeJson(JsonOuter, value);
  const parsed = JSON.parse(json) as Record<string, unknown>;
  assert.equal(parsed.Id, 42);
  assert.equal(parsed.Blob, 'AQL6');
  assert.deepEqual(parsed.Signal, { tag: 'JsonReading', value: { Value: -7 } });
  assert.equal('Tag' in parsed, false); // Optional at default is omitted.
  const back = deserializeJson<Record<string, any>>(JsonOuter, json);
  assert.equal(back.Id, 42);
  assert.equal(back.Kind, 2);
  assert.deepEqual(back.Blob, Uint8Array.of(1, 2, 250));
  assert.equal(back.Inner.Note, 'héllo');
  assert.deepEqual(back.Signal, { tag: 2, value: { Value: -7 } });
  assert.equal(back.Tag, '');
  // Root union via UnionDef.
  const unionJson = serializeJson(JsonSignal, { tag: 1, value: { Seq: 9 } });
  assert.deepEqual(deserializeJson(JsonSignal, unionJson), { tag: 1, value: { Seq: 9 } });
});

test('JSON projection rejects non-finite floats and converter members', () => {
  assert.throws(
    () => serializeJson(JsonOuter, { Id: 1, Enabled: true, Kind: 1, Blob: new Uint8Array(0), Inner: { Note: 'x', Score: Infinity }, Signal: { tag: 1, value: { Seq: 1 } } }),
    ScribeFormatError,
  );
  const converted = defineModel({
    name: 'JsonConverted',
    fields: [{ name: 'Blob', order: 0, type: 'bytes', converter: lz4Converter }],
  });
  assert.throws(() => serializeJson(converted, { Blob: Uint8Array.of(1) }), ScribeFormatError);
  assert.throws(() => deserializeJson(converted, '{"Blob":"AQ=="}'), ScribeFormatError);
});

test('IDA parse builds definitions that serialize and export', () => {
  const doc = parseIdl(`
    # comment
    enum Color : byte { Red = 1, Blue = 2 }
    model Inner { 0: string note; 1: float score }
    model Ping { 0: int32 seq }
    union Signal { 1: Ping }
    model Outer {
      0: int32 id
      1: Color kind
      2: bytes blob
      3: Inner inner
      4: Signal signal
      5: list<int32> values
      6: bool armed
      7: uint32 flags (bitOffset=0, bitWidth=3)
      7: uint32 mode (bitOffset=3, bitWidth=5)
      8: int32 extra (when="armed == true")
      9: string tail (optional)
    }
  `);
  const outer = doc.models.find((m) => m.name === 'Outer')!;
  assert.ok(outer);
  assert.equal(doc.enums[0].name, 'Color');
  assert.equal(doc.unions[0].name, 'Signal');
  const defined = defineModel(outer);
  const value = {
    id: 3, kind: 2, blob: Uint8Array.of(9, 8),
    inner: { note: 'n', score: 2.5 },
    signal: { tag: 1, value: { seq: 5 } },
    values: [1, 2, 3], armed: true, flags: 5, mode: 17, extra: 33, tail: '',
  };
  const round = deserialize<typeof value>(defined, serialize(defined, value));
  assert.deepEqual(round, value);
  assert.match(toCSharp(defined), /\[ScribeField\(0\)\]/);
  assert.match(toJsonSchema(defined), /"Outer"/);
  assert.throws(() => parseIdl('model Bad { 0: nosuchtype x }'), ScribeFormatError);
  assert.throws(() => parseIdl('model Bad { 0: int32 x (bogus=1) }'), ScribeFormatError);
  assert.throws(() => parseIdl('model Bad { 0: int32 x; 0: int32 y }'), ScribeFormatError);
});

test('tagged preservation reads and rewrites unknown fields in order', () => {
  const bytes = writeTagged(new Map<number, Uint8Array>([
    [2, Uint8Array.of(20)],
    [1, Uint8Array.of(10, 11)],
    [9, Uint8Array.of(90)],
  ]));
  const fields = readAllFields(bytes);
  assert.deepEqual(fields.map((f) => f.tag), [1, 2, 9]);
  assert.deepEqual(fields[0].payload, Uint8Array.of(10, 11));
  const rewritten = writeAllFields([
    { tag: 1, payload: Uint8Array.of(10, 11) },
    { tag: 2, payload: Uint8Array.of(21) },
    { tag: 9, payload: Uint8Array.of(90) },
  ]);
  assert.deepEqual(readTagged(rewritten).get(2), Uint8Array.of(21));
  assert.throws(() => writeAllFields([{ tag: 2, payload: new Uint8Array(0) }, { tag: 1, payload: new Uint8Array(0) }]), ScribeFormatError);
  assert.throws(() => writeAllFields([{ tag: 0, payload: new Uint8Array(0) }]), ScribeFormatError);
});

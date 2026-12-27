// Typed-row tests (3.3.1): `defineModel` infers the row shape from the
// schema literal, and `serialize`/`deserialize` check against it at
// compile time. The `@ts-expect-error` lines are the type-level
// assertions — `tsc` fails the build if any of them stops erroring.
// Runtime behavior is unchanged (same bytes as the untyped API).

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  defineModel,
  defineUnion,
  deserialize,
  deserializeUnion,
  enumDef,
  serialize,
  serializeUnion,
  serializedSize,
} from '../src/index.js';
import type { RowOf, UnionValueOf } from '../src/index.js';

const Inner = defineModel({
  name: 'Inner',
  fields: [
    { name: 'X', order: 0, type: 'int32' },
    { name: 'Y', order: 1, type: 'string' },
  ],
});

const Player = defineModel({
  name: 'Player',
  fields: [
    { name: 'Id', order: 0, type: 'uint32' },
    { name: 'Name', order: 1, type: 'string' },
    { name: 'Big', order: 2, type: 'uint64' },
    { name: 'Score', order: 3, type: 'int32', format: 'varInt32' },
    { name: 'Tags', order: 4, type: 'array', element: { type: 'string' } },
    { name: 'Blob', order: 5, type: 'bytes' },
    { name: 'Inner', order: 6, type: 'model', model: Inner },
    { name: 'When', order: 7, type: 'datetime' },
    { name: 'Armed', order: 8, type: 'bool' },
    { name: 'Yield', order: 9, type: 'int32', when: 'Armed' },
    { name: 'Level', order: 10, type: 'int32', optional: true },
  ],
});

type PlayerRow = RowOf<typeof Player>;
type AssertEqual<A, B> = A extends B ? (B extends A ? true : never) : never;
const _rowShape: AssertEqual<PlayerRow['Id'], number> = true;
const _rowBig: AssertEqual<PlayerRow['Big'], bigint> = true;
const _rowTags: AssertEqual<PlayerRow['Tags'], string[]> = true;
const _rowBlob: AssertEqual<PlayerRow['Blob'], Uint8Array> = true;
const _rowWhen: AssertEqual<PlayerRow['When'], Date> = true;
const _rowInnerX: AssertEqual<PlayerRow['Inner']['X'], number> = true;

test('typed rows round-trip through serialize/deserialize', () => {
  const row: PlayerRow = {
    Id: 7,
    Name: 'Ada',
    Big: 9_000_000_000n,
    Score: -3,
    Tags: ['a', 'b'],
    Blob: new Uint8Array([1, 2]),
    Inner: { X: 1, Y: 'in' },
    When: new Date(0),
    Armed: true,
    Yield: 42,
    Level: 3,
  };
  const bytes = serialize(Player, row);
  const back = deserialize(Player, bytes);
  assert.equal(back.Id, 7);
  assert.equal(back.Name, 'Ada');
  assert.equal(back.Big, 9_000_000_000n);
  assert.deepEqual(back.Tags, ['a', 'b']);
  assert.deepEqual([...back.Blob], [1, 2]);
  assert.equal(back.Inner.Y, 'in');
  assert.equal(back.Yield, 42);
  assert.equal(back.Level, 3);
  assert.equal(serializedSize(Player, row), bytes.length);
  // Trailing-optional absence is a read-side tolerance only (writers in
  // every port require the value); deserializing bytes that end early
  // fills the type default instead (covered by golden G6).
  assert.throws(() => serialize(Player, { ...row, Level: undefined } as unknown as PlayerRow));

  // @ts-expect-error: Id is uint32 (number), not a string.
  assert.throws(() => serialize(Player, { ...row, Id: 'seven' }));
  // @ts-expect-error: Big is uint64 (bigint), not a number literal type.
  const badBig: PlayerRow = { ...row, Big: '9' };
  void badBig;
  const typeOnly = (): void => {
    // @ts-expect-error: Name is required.
    serialize(Player, { ...row, Name: undefined });
    // @ts-expect-error: Tags elements are strings.
    serialize(Player, { ...row, Tags: [1] });
    // @ts-expect-error: unknown members are rejected on fresh literals.
    serialize(Player, { ...row, Nope: 1 });
  };
  void typeOnly;
  assert.ok(_rowShape && _rowBig && _rowTags && _rowBlob && _rowWhen && _rowInnerX);
});

test('untyped call sites keep working (legacy overloads)', () => {
  const plain = defineModel({
    name: 'Plain',
    fields: [{ name: 'A', order: 0, type: 'int32' }],
  });
  const bytes = serialize(plain, { A: 5 });
  const back = deserialize<{ A: number }>(plain, bytes);
  assert.equal(back.A, 5);
  const loose = deserialize(plain, bytes);
  assert.equal((loose as { A: number }).A, 5);
});

test('enumDef builds EnumDefs from TypeScript enums', () => {
  enum Mode { Slow, Fast }
  const modeDef = enumDef('Mode', Mode);
  assert.deepEqual(modeDef.values, { Slow: 0, Fast: 1 });
  assert.equal(modeDef.underlying, 'int32');

  enum StrMode { Slow = 'slow', Fast = 'fast' }
  const strDef = enumDef('StrMode', StrMode, 'uint32');
  assert.deepEqual(strDef.values, { Slow: 0, Fast: 1 });
  assert.equal(strDef.underlying, 'uint32');

  const WithMode = defineModel({
    name: 'WithMode',
    fields: [
      { name: 'Mode', order: 0, type: 'enum', enumType: modeDef },
      { name: 'Note', order: 1, type: 'string', when: 'Mode == Fast' },
    ],
  });
  const bytes = serialize(WithMode, { Mode: Mode.Fast, Note: 'zoom' });
  const back = deserialize(WithMode, bytes);
  assert.equal(back.Mode, Mode.Fast);
  assert.equal(back.Note, 'zoom');
});

test('defineUnion infers discriminated union values', () => {
  const Circle = defineModel({
    name: 'Circle',
    fields: [{ name: 'Radius', order: 0, type: 'float64' }],
  });
  const Square = defineModel({
    name: 'Square',
    fields: [{ name: 'Side', order: 0, type: 'float64' }],
  });
  const Shape = defineUnion({ name: 'Shape', cases: { 1: Circle, 2: Square } });
  type ShapeValue = UnionValueOf<typeof Shape>;

  const one: ShapeValue = { tag: 1, value: { Radius: 2.5 } };
  const bytes = serializeUnion(Shape, one);
  const back = deserializeUnion(Shape, bytes);
  if (back.tag === 1) {
    assert.equal(back.value.Radius, 2.5);
  } else {
    assert.fail(`expected circle, got tag ${back.tag}`);
  }

  const typeOnly = (): void => {
    // @ts-expect-error: tag 1 (Circle) carries Radius, not Side.
    serializeUnion(Shape, { tag: 1, value: { Side: 1 } });
    // @ts-expect-error: tag 3 is not a case of Shape.
    serializeUnion(Shape, { tag: 3, value: {} });
    // @ts-expect-error: tag 2 (Square) carries Side, not Radius.
    const bad: ShapeValue = { tag: 2, value: { Radius: 1 } };
    void bad;
  };
  void typeOnly;
  assert.throws(() => serializeUnion(Shape, { tag: 3, value: {} } as unknown as ShapeValue));
});

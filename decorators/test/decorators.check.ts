// Framework-free checks for the decorator front-end.
//
// Runs the same under both supported runtimes:
//   Node (compiled):  npm run test:node   (tsc emits dist-test/, node executes)
//   Bun (direct TS):  bun run test/decorators.check.ts
//                     (or bun run the compiled dist-test output as plain JS)
// Every case compares decorated-class bytes against the equivalent core
// defineModel row (byte equality is the contract), plus round-trip and
// error checks. Exits non-zero on any failure when run standalone.

import {
  defineModel,
  defineUnion,
  deserialize,
  enumDef,
  serialize,
  ScribeFormatError,
  type ModelDef,
} from '@mar3ksoftware/streamscribe';
import {
  arrayOf,
  deserializeModel,
  modelForClass,
  serializeModel,
  ScribeField,
  ScribeIgnore,
  ScribeModel,
} from '../src/index.js';

const ser = serialize as unknown as (m: unknown, v: unknown) => Uint8Array;
const des = deserialize as unknown as (m: unknown, b: Uint8Array) => Record<string, unknown>;

let assertions = 0;
const failures: string[] = [];

function check(cond: boolean, label: string): void {
  assertions++;
  if (!cond) failures.push(label);
}

function eqBytes(a: Uint8Array, b: Uint8Array, label: string): void {
  assertions++;
  const x = Array.from(a).join(',');
  const y = Array.from(b).join(',');
  if (x !== y) failures.push(`${label}: bytes differ (got [${x}], want [${y}])`);
}

function throws(fn: () => void, label: string, messagePattern?: RegExp): void {
  assertions++;
  try {
    fn();
    failures.push(`${label}: expected a throw, got none`);
  } catch (e) {
    if (!(e instanceof ScribeFormatError)) {
      failures.push(`${label}: threw ${String(e)} instead of ScribeFormatError`);
    } else if (messagePattern && !messagePattern.test(e.message)) {
      failures.push(`${label}: message '${e.message}' does not match ${String(messagePattern)}`);
    }
  }
}

// ---------- 1. Basic scalars, rename, alias type names ----------
@ScribeModel()
class Player {
  @ScribeField('i32') level = 0;
  @ScribeField('string') name = '';
  @ScribeField('float64') score = 0;
  @ScribeField('bool', { name: 'isActive' }) active = false;
}

const playerCore = defineModel({
  name: 'Player',
  fields: [
    { name: 'level', order: 0, type: 'int32' },
    { name: 'name', order: 1, type: 'string' },
    { name: 'score', order: 2, type: 'float64' },
    { name: 'isActive', order: 3, type: 'bool' },
  ],
} as unknown as ModelDef);

{
  const p = new Player();
  p.level = 7;
  p.name = 'Ada';
  p.score = 12.5;
  p.active = true;
  eqBytes(serializeModel(p), ser(playerCore, { level: 7, name: 'Ada', score: 12.5, isActive: true }), 'basic serialize');
  const back = deserializeModel(Player, ser(playerCore, { level: 7, name: 'Ada', score: 12.5, isActive: true }) as unknown as Uint8Array);
  check(back instanceof Player, 'basic deserialize instanceof');
  check(back.level === 7 && back.name === 'Ada' && back.score === 12.5 && back.active === true, 'basic round-trip values');
  check(modelForClass(Player).name === 'Player', 'modelForClass name');
}

// ---------- 2. Nested model class + arrays (of scalar and of model) ----------
@ScribeModel()
class Weapon {
  @ScribeField('int32') damage = 0;
  @ScribeField('str') label = '';
}

@ScribeModel()
class Knight {
  @ScribeField(Weapon) weapon!: Weapon;
  @ScribeField(arrayOf('int32')) scores: number[] = [];
  @ScribeField(arrayOf(Weapon)) bag: Weapon[] = [];
}

const weaponCore = defineModel({
  name: 'Weapon',
  fields: [
    { name: 'damage', order: 0, type: 'int32' },
    { name: 'label', order: 1, type: 'string' },
  ],
} as unknown as ModelDef);
const knightCore = defineModel({
  name: 'Knight',
  fields: [
    { name: 'weapon', order: 0, type: 'model', model: weaponCore },
    { name: 'scores', order: 1, type: 'array', element: { type: 'int32' } },
    { name: 'bag', order: 2, type: 'array', element: { type: 'model', model: weaponCore } },
  ],
} as unknown as ModelDef);

{
  const w1 = new Weapon();
  w1.damage = 9;
  w1.label = 'Sword';
  const w2 = new Weapon();
  w2.damage = 3;
  w2.label = 'Bow';
  const k = new Knight();
  k.weapon = w1;
  k.scores = [1, -2, 300];
  k.bag = [w1, w2];
  const row = {
    weapon: { damage: 9, label: 'Sword' },
    scores: [1, -2, 300],
    bag: [
      { damage: 9, label: 'Sword' },
      { damage: 3, label: 'Bow' },
    ],
  };
  eqBytes(serializeModel(k), ser(knightCore, row), 'nested/array serialize');
  const back = deserializeModel(Knight, ser(knightCore, row));
  check(back instanceof Knight, 'nested instanceof Knight');
  check(back.weapon instanceof Weapon && back.weapon.damage === 9, 'nested weapon materialized');
  check(back.bag[1] instanceof Weapon && back.bag[1].label === 'Bow', 'array of models materialized');
  check(back.scores.join(',') === '1,-2,300', 'int array round-trip');
}

// ---------- 3. Enums: numeric TS enum via enumDef, raw object, string enum ----------
enum Kind {
  A = 1,
  B = 2,
}
enum Mode {
  Fast = 'FAST',
  Slow = 'SLOW',
}
const PlainKind = { X: 0, Y: 1 } as const;

@ScribeModel()
class EnumHolder {
  @ScribeField(enumDef('Kind', Kind, 'byte')) kind: Kind = Kind.A;
  @ScribeField(PlainKind, { enumName: 'PlainKind', enumUnderlying: 'byte' }) plain = 0;
  @ScribeField(Mode, { enumName: 'Mode' }) mode: Mode = Mode.Fast;
}

const enumCore = defineModel({
  name: 'EnumHolder',
  fields: [
    { name: 'kind', order: 0, type: 'enum', enumType: { name: 'Kind', underlying: 'byte', values: { A: 1, B: 2 } } },
    { name: 'plain', order: 1, type: 'enum', enumType: { name: 'PlainKind', underlying: 'byte', values: { X: 0, Y: 1 } } },
    { name: 'mode', order: 2, type: 'enum', enumType: enumDef('Mode', Mode) },
  ],
} as unknown as ModelDef);

{
  const h = new EnumHolder();
  h.kind = Kind.B;
  h.plain = 1;
  h.mode = Mode.Slow;
  eqBytes(serializeModel(h), ser(enumCore, { kind: 2, plain: 1, mode: 1 }), 'enum serialize');
  const back = deserializeModel(EnumHolder, ser(enumCore, { kind: 2, plain: 1, mode: 1 }));
  check(back.kind === Kind.B && back.plain === 1, 'numeric enum round-trip');
  check(back.mode === Mode.Slow, `string enum round-trip (got ${String(back.mode)})`);
}

// ---------- 4. Inheritance + ScribeIgnore override ----------
class Entity {
  @ScribeField('int32') id = 0;
}

@ScribeModel()
class Hero extends Entity {
  @ScribeField('string') title = '';
}

@ScribeModel()
class Villain extends Entity {
  @ScribeIgnore() id = 0;
  @ScribeField('string') title = '';
}

{
  const heroCore = defineModel({
    name: 'Hero',
    fields: [
      { name: 'id', order: 0, type: 'int32' },
      { name: 'title', order: 1, type: 'string' },
    ],
  } as unknown as ModelDef);
  const h = new Hero();
  h.id = 42;
  h.title = 'Sir';
  eqBytes(serializeModel(h), ser(heroCore, { id: 42, title: 'Sir' }), 'inherited field serialize');
  const backH = deserializeModel(Hero, ser(heroCore, { id: 42, title: 'Sir' }));
  check(backH instanceof Hero && backH.id === 42, 'inherited round-trip');

  const villainCore = defineModel({
    name: 'Villain',
    fields: [{ name: 'title', order: 0, type: 'string' }],
  } as unknown as ModelDef);
  const v = new Villain();
  v.id = 999;
  v.title = 'Zed';
  eqBytes(serializeModel(v), ser(villainCore, { title: 'Zed' }), 'ScribeIgnore removes inherited field');
  const backV = deserializeModel(Villain, ser(villainCore, { title: 'Zed' }));
  check(backV.title === 'Zed' && !('id' in backV), 'ignored field absent after round-trip');
}

// ---------- 5. Optional trailing member + When ----------
@ScribeModel()
class Conditional {
  @ScribeField('int32') kind = 0;
  @ScribeField('string', { when: 'kind == 1' }) detail = '';
  @ScribeField('string', { optional: true }) note = '';
}

const condCore = defineModel({
  name: 'Conditional',
  fields: [
    { name: 'kind', order: 0, type: 'int32' },
    { name: 'detail', order: 1, type: 'string', when: 'kind == 1' },
    { name: 'note', order: 2, type: 'string', optional: true },
  ],
} as unknown as ModelDef);

{
  const c = new Conditional();
  c.kind = 0;
  c.detail = 'ignored-when-false';
  c.note = 'hi';
  eqBytes(serializeModel(c), ser(condCore, { kind: 0, detail: 'ignored-when-false', note: 'hi' }), 'when-false serialize matches core');
  const back = deserializeModel(Conditional, ser(condCore, { kind: 0, detail: 'x', note: 'hi' }));
  check(back.detail === '' && back.note === 'hi', 'when-false reads default');

  const c2 = new Conditional();
  c2.kind = 1;
  c2.detail = 'shown';
  // note left undefined -> type default '' on both sides
  eqBytes(serializeModel(c2), ser(condCore, { kind: 1, detail: 'shown', note: '' }), 'when-true + undefined optional serialize');
}

// ---------- 6. Bit group via shared order ----------
@ScribeModel()
class Packed {
  @ScribeField('byte', { order: 0, bits: 3 }) low = 0;
  @ScribeField('byte', { order: 0, bits: 5 }) high = 0;
  @ScribeField('int32') tail = 0;
}

const packedCore = defineModel({
  name: 'Packed',
  fields: [
    { name: 'low', order: 0, type: 'byte', bitOffset: 0, bitWidth: 3 },
    { name: 'high', order: 0, type: 'byte', bitOffset: 3, bitWidth: 5 },
    { name: 'tail', order: 1, type: 'int32' },
  ],
} as unknown as ModelDef);

{
  const p = new Packed();
  p.low = 5;
  p.high = 17;
  p.tail = -1;
  eqBytes(serializeModel(p), ser(packedCore, { low: 5, high: 17, tail: -1 }), 'bit group serialize');
  const back = deserializeModel(Packed, ser(packedCore, { low: 5, high: 17, tail: -1 }));
  check(back.low === 5 && back.high === 17 && back.tail === -1, `bit group round-trip (low=${String(back.low)} high=${String(back.high)} tail=${String(back.tail)})`);
}

// ---------- 7. Accessor member ----------
@ScribeModel()
class Gauge {
  private stored = 0;
  @ScribeField('int32')
  get value(): number {
    return this.stored;
  }
  set value(v: number) {
    this.stored = v;
  }
}

const gaugeCore = defineModel({
  name: 'Gauge',
  fields: [{ name: 'value', order: 0, type: 'int32' }],
} as unknown as ModelDef);

{
  const g = new Gauge();
  g.value = 123;
  eqBytes(serializeModel(g), ser(gaugeCore, { value: 123 }), 'accessor serialize');
  const back = deserializeModel(Gauge, ser(gaugeCore, { value: 123 }));
  // Assigned through the setter by deserializeModel's property assignment.
  check(back.value === 123, 'accessor round-trip via setter');
}

// ---------- 8. Union field (core UnionDef; payload stays a plain row) ----------
const CircleCase = defineModel({
  name: 'CircleCase',
  fields: [{ name: 'radius', order: 0, type: 'float64' }],
} as unknown as ModelDef);
const Shape = defineUnion({
  name: 'Shape',
  cases: { 1: CircleCase },
} as never);

@ScribeModel()
class Canvas {
  @ScribeField(Shape as never) shape: { tag: number; value: Record<string, unknown> } = { tag: 1, value: {} };
}

const canvasCore = defineModel({
  name: 'Canvas',
  fields: [{ name: 'shape', order: 0, type: 'union', union: Shape }],
} as unknown as ModelDef);

{
  const cv = new Canvas();
  cv.shape = { tag: 1, value: { radius: 2.5 } };
  eqBytes(serializeModel(cv), ser(canvasCore, { shape: { tag: 1, value: { radius: 2.5 } } }), 'union serialize');
  const back = deserializeModel(Canvas, ser(canvasCore, { shape: { tag: 1, value: { radius: 2.5 } } }));
  check(back.shape.tag === 1 && back.shape.value.radius === 2.5, 'union round-trip (plain payload)');
}

// ---------- 9. Errors ----------
class Undecorated {
  plain = 1;
}

throws(() => modelForClass(Undecorated), 'undecorated class rejected', /no StreamScribe field specs/);

@ScribeModel()
class BadType {
  // @ts-expect-error runtime validation is what is under test here
  @ScribeField('nope') x = 0;
}
throws(() => modelForClass(BadType), 'unknown wire type rejected', /Unknown wire type/);

throws(
  () => {
    class WithStatic {
      @ScribeField('int32') static count = 0;
    }
    void WithStatic;
  },
  'static member rejected at definition',
  /static member/,
);

// ---------- 10. Self-reference, cycle depth cap, failed-build retry ----------
@ScribeModel()
class Linked {
  @ScribeField('int32') v = 0;
  @ScribeField(Linked, { optional: true }) next?: Linked;
}

{
  // Self-reference resolves against the placeholder model completed in place.
  const linkedModel = modelForClass(Linked);
  const nextField = linkedModel.fields.find((f) => f.name === 'next');
  check(nextField?.type === 'model' && nextField.model === linkedModel, 'self-referential model identity');

  // Trailing-absent read: bytes holding only {v:1} decode with next defaulted.
  const back = deserializeModel(Linked, Uint8Array.of(1, 0, 0, 0));
  check(back instanceof Linked && back.v === 1 && back.next == null, 'trailing-absent self-reference reads default');

  const cyclic = new Linked();
  cyclic.v = 1;
  cyclic.next = cyclic;
  throws(() => serializeModel(cyclic), 'cyclic instance graph hits depth cap', /maximum nesting depth/);

  // A failed build must not poison the cache: the same error repeats.
  throws(() => modelForClass(BadType), 'failed build throws again on retry', /Unknown wire type/);
}

// ---------- 11. Getter-only accessor cannot be assigned on read ----------
@ScribeModel()
class GetOnly {
  private stored = 0;
  @ScribeField('int32')
  get value(): number {
    return this.stored;
  }
}

throws(
  () => deserializeModel(GetOnly, ser(modelForClass(GetOnly) as never, { value: 1 })),
  'getter-only accessor rejected on deserialize',
  /Cannot assign deserialized member/,
);

// ---------- summary ----------
const summary = { assertions, failures };
(globalThis as unknown as { __scribeDecoratorCheck?: typeof summary }).__scribeDecoratorCheck = summary;
if (failures.length === 0) {
  console.log(`decorators.check: all ${assertions} assertions passed`);
} else {
  console.error(`decorators.check: ${failures.length} failure(s) out of ${assertions} assertions:`);
  for (const f of failures) console.error(`  - ${f}`);
  const proc = (globalThis as unknown as { process?: { exit?: (code: number) => void } }).process;
  proc?.exit?.(1);
}

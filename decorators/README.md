# StreamScribe for TypeScript — decorators companion

Legacy-decorator front-end for
[`@mar3ksoftware/streamscribe`](https://www.npmjs.com/package/@mar3ksoftware/streamscribe):
declare wire members on your classes with `@ScribeModel()` / `@ScribeField()`
instead of a separate `defineModel({...})` literal. The decorators register
field specs into the **same core engine**, so the wire bytes are identical to
the equivalent `defineModel` form — this package changes declaration syntax
only, never the format.

```ts
import {
  ScribeModel,
  ScribeField,
  arrayOf,
  serializeModel,
  deserializeModel,
} from '@mar3ksoftware/streamscribe-decorators';

@ScribeModel()
class Player {
  @ScribeField('int32') level = 0;
  @ScribeField('string') name = '';
  @ScribeField('bool', { name: 'isActive' }) active = false;
  @ScribeField(arrayOf('int32')) scores: number[] = [];
}

const p = new Player();
p.level = 7;
p.name = 'Ada';
p.active = true;

const bytes = serializeModel(p);
const back = deserializeModel(Player, bytes); // Player instance
```

Not useful here? The core package's `defineModel` + row/mapper style remains
the documented primary pattern — see the core README's "Could decorators do
this instead?" section for the full reasoning. This companion package is
opt-in: the core package stays zero-dependency, and this package's only
dependency is the core itself (a peer dependency).

## Requirements (read this before adopting)

- **Legacy decorators.** This package implements the legacy
  (`experimentalDecorators`) flavor, which has the widest transpiler support
  today (tsc, Babel, esbuild, SWC). Your `tsconfig.json` needs
  `"experimentalDecorators": true`. TC39 standard decorators are **not**
  supported yet — the registry core is flavor-agnostic, so a standard-flavor
  adapter can be added later without changing this API's call shape.
- **Explicit wire types.** TypeScript types are erased at runtime, so no
  decorator can see whether a field was declared `number`, `string?`, an
  array, or a union. The wire type is therefore the decorator's first
  argument — spelled once, next to the declaration, exactly like a Go struct
  tag's options (but including the type). Short aliases are accepted:
  `i32` for `int32`, `str` for `string`, `u8` for `byte`, `f64` for
  `float64`, etc.
- **`emitDecoratorMetadata` is not needed** (and this package sets it aside by
  design): there is no `reflect-metadata` dependency. Metadata lives in a
  plain `WeakMap` registry owned by this package.
- **Node.js ≥ 18** runs the compiled JavaScript (`dist/`).
  **Bun ≥ 1.1** can run either the compiled JavaScript or the TypeScript
  sources directly (the package's `bun` export condition points at `src/`).
  In both cases your *build/transpiler* must transform decorator syntax —
  legacy support varies by tool (tsc and esbuild do; Node's type-stripping
  does not transform decorators, so under plain Node use the compiled
  output).

## API

| Export | What it does |
|---|---|
| `@ScribeModel({name?, defaultEndian?, defaultLengthPrefix?})` | Registers a class as a model (wire name defaults to the class name). Also legitimizes classes with no fields. Classes with decorated fields work without it too. |
| `@ScribeField(type, options?)` | Declares one wire member, in declaration order. `type`: wire name, nested model class, `EnumDef`, raw TS enum object, core `UnionDef`, or `arrayOf(...)`. |
| `@ScribeIgnore()` | Excludes a property; on a derived class it removes an inherited `@ScribeField`. |
| `arrayOf(elementType)` | Array-of field type (nestable: `arrayOf(arrayOf('int32'))`). |
| `modelForClass(Cls)` | Builds/validates (core `defineModel`) and caches the `ModelDef` for a class. |
| `serializeModel(instance, options?)` | Instance → wire bytes (nested instances, arrays of models, enums, renames converted automatically). |
| `serializedSizeModel(instance, options?)` | Exact wire size (serializes and measures, like the core). |
| `deserializeModel(Cls, bytes, options?)` | Wire bytes → class instance (see semantics below). |

Field options mirror the core `FieldDef`: `name` (wire rename), `order`
(default: declaration order; adjacent bit fields share an order),
`bits`/`bitWidth` (bit fields — `bitOffset` is auto-assigned cumulatively
within the group unless specified), `when`, `optional`, `countFrom`,
`padAfter`, `endian`, `format`, `lengthPrefix`, `textEncoding`,
`fixedLength`, `converter`, `converterName`, `collection`. Raw enum objects
additionally take `enumName` (required) and `enumUnderlying`.

### Nested models, enums, unions

```ts
@ScribeModel()
class Weapon {
  @ScribeField('int32') damage = 0;
}

enum Kind { A = 1, B = 2 }

@ScribeModel()
class Knight {
  @ScribeField(Weapon) weapon!: Weapon;                 // nested model class
  @ScribeField(arrayOf(Weapon)) bag: Weapon[] = [];     // array of models
  @ScribeField(Kind, { enumName: 'Kind', enumUnderlying: 'byte' }) kind: Kind = Kind.A;
}
```

- A field typed by a model **class** serializes class instances (converted
  recursively, renames included) and deserializes back into instances.
- **String enums** map by member value: assigning `Mode.Slow` (`'SLOW'`)
  writes its declaration ordinal, and reading returns `'SLOW'` again.
  Numeric enums pass their numeric value through.
- **Union fields** take a core `UnionDef` (from `defineUnion`) and values in
  the core `{tag, value}` shape. Payloads that are decorated-class instances
  are converted on write (matched by the payload's own specs); on read the
  payload stays a plain wire-shaped row in this version.

### Deserialization semantics

`deserializeModel` creates the instance with `Object.create(Cls.prototype)`:
**your constructor never runs** (no side effects, no required arguments),
then every decorated member is assigned its converted value. Accessor
members are assigned through their setters. `undefined` members on write
serialize as the core type default (`0`, `''`, `[]`, …), matching plain-row
behavior.

## Inheritance

Field specs merge base-first in declaration order; a derived
`@ScribeField` on an inherited property overrides it in place, and
`@ScribeIgnore()` removes it. The intermediate class does not need
`@ScribeModel()` for its specs to be inherited.

## Limitations (v1)

- Legacy decorators only (see Requirements). Standard decorators later.
- Wire types are explicit — nothing is inferred from TS types (impossible at
  runtime; see the core README). Even the declared TS type is unchecked
  against the wire type: `@ScribeField('int32') name = ''` compiles and
  fails at serialize time.
- No static members and no ECMAScript `#private` fields (legacy decorators
  cannot target them; both throw at class definition). TypeScript `private`
  properties are ordinary runtime properties and work.
- Symbol-keyed members are not supported.
- Union payloads are not materialized into case classes on read (above).
- String-enum *value* conversion (`Mode.Slow` → ordinal → `'SLOW'`) applies
  when the field type is the raw TS enum object. With a prebuilt core
  `EnumDef` instead, assign member names or ordinals directly.
- Accessor members deserialize through their setter, so they need one;
  a getter-only accessor throws a `ScribeFormatError` on read.
- Self-referential models (`@ScribeField(MyClass)` inside `MyClass`) work —
  resolution is lazy against a placeholder model completed in place.
  Cyclic instance *graphs* fail with the core nesting-depth error
  (`maxDepth`, default 64) rather than overflowing the stack.

## Development in this repo

This package lives in `decorators/` inside the StreamScribe.TypeScript
repository and is published separately (the core package is untouched by it;
it is a peer dependency: `@mar3ksoftware/streamscribe@^3.3.2`).

```sh
# from the repo root, once: build the core so its types/dist exist
npm ci && npm run build

cd decorators
npm install            # dev-dependency "file:.." links the core package
npm run typecheck
npm run test:node      # tsc (legacy decorators) -> dist-test/, then node
bun run test:bun       # direct TypeScript under Bun
```

The check script (`test/decorators.check.ts`) is framework-free (plain
assertions, non-zero exit on failure) so the identical checks run under both
runtimes. CI: `.github/workflows/test-decorators.yml` (node + bun jobs).
Publishing is done from the maintainer's machine with `npm publish --access
public` (from `decorators/`) after the core package version it peers on has
been published; `prepack` builds `dist/`, and the published tarball includes
`README.md`, `CHANGELOG.md`, `src/` and `dist/`.

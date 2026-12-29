# Changelog — @mar3ksoftware/streamscribe-decorators

## 3.3.2 — 2026-12-28

Initial release: legacy-decorator front-end for the StreamScribe TypeScript
core (peer `@mar3ksoftware/streamscribe@^3.3.2`).

- `@ScribeModel()` / `@ScribeField(type, options?)` / `@ScribeIgnore()`
  register field specs in a dependency-free `WeakMap` registry (no
  `reflect-metadata`); `modelForClass()` builds and validates the identical
  core `ModelDef`, so wire bytes match the equivalent `defineModel` form.
- `serializeModel` / `deserializeModel` / `serializedSizeModel` convert
  between decorated class instances and wire bytes (nested model classes,
  `arrayOf(...)` incl. arrays of models, numeric and string enums, core
  `UnionDef` fields in `{tag, value}` shape, renames, accessors).
- Bit groups: shared `order` + `bits`/`bitWidth`, with `bitOffset`
  auto-assigned cumulatively within the group.
- Inheritance: base-first spec merge, in-place override, `@ScribeIgnore()`
  removal. Self-referential models supported.
- Runs on Node.js ≥ 18 (compiled `dist/`) and Bun ≥ 1.1 (compiled output or
  direct TypeScript via the `bun` export condition). Requires the consumer's
  transpiler/tsconfig to enable legacy (`experimentalDecorators`)
  decorators; wire types are explicit decorator arguments because runtime
  decorators cannot see erased TypeScript types.

# Changelog

All notable changes to the TypeScript port are documented here. The wire
format is frozen and shared with the .NET implementation (see the
[WIRE-SPEC](https://github.com/mar3ksoftware/StreamScribe/blob/master/docs/WIRE-SPEC.md)
in the .NET repo); this port never changes it independently. Golden vectors in
`fixtures/golden/` (copied from the .NET repo) guard byte compatibility.


## 3.3.2

- **README only:** README trimmed under npm's 64 KiB registry limit (65,953 → 63,636 bytes;
  npm truncates the stored copy at exactly 65,536 chars, which left the 3.3.1 version page
  with no README). Prose-only tightening — no code, API or wire-format changes.
- **Version alignment:** aligns the TypeScript package version with .NET 3.3.2 (which carries
  the `ScribeJson` strict UTF-8 fix; no TypeScript code changes were needed for it).
## 3.3.1

- **Breaking (naming alignment, see `CONVENTIONS.md`):** public types renamed to the canonical cross-language names: `Converter` → `ScribeConverter`, `FrameInfo` → `ScribeFrameInfo`, `FrameLengthPrefix` → `ScribeFrameLengthPrefix`, `FramingOptions` → `ScribeFramingOptions`, `IdlDocument` → `ScribeIdlDocument`, `InspectEntry` → `ScribeInspectEntry`, `LengthPrefix` → `ScribeLengthPrefix`, `TaggedField` → `ScribeTaggedField`, `TaggedFieldInfo` → `ScribeTaggedFieldInfo`, `TextEncoding` → `ScribeTextEncoding`, `DateTimeOffsetValue` → `ScribeDateTimeOffset`, `TruncatedInputError` → `ScribeTruncatedInputError`. The 3.3.0 names no longer exist; update references.

- Decoder hardening (no wire change): reading a `decimal` now validates
  scale (0-28) and reserved flag bits, and reading a `datetime` validates
  the millisecond range — corrupt values throw `ScribeFormatError`
  ("Decimal data is malformed." / out-of-range message) instead of
  producing unencodable strings or Invalid Dates. New cross-language
  conformance corpus (`fixtures/conformance/corpus.json`, 30 cases) with
  truncation/bit-flip/length-bomb/depth-bomb sweeps and seeded fuzz
  round-trips in `test/conformance.test.ts` (see `CONFORMANCE.md`).
- Typed rows (language-level API for TypeScript): `defineModel` is now
  const-generic (`defineModel<const D extends ModelDefSpec>(def): ModelDef<D>`),
  so the schema literal infers its row type. The new `RowOf<D>` mapped
  type (`ModelDefSpec` / `FieldDefSpec` / `TypeOptionsSpec`,
  `RowValueOf` / `ScalarRowValue`, `DateTimeOffsetValue` in `types.ts`)
  gives `serialize` / `deserialize` / `readObject` / `serializedSize`
  compile-time-checked row shapes — canonical row values per wire type
  (bigint for 64-bit ints, `Date` for datetime, `Uint8Array` for bytes,
  nested models and arrays recurse), with `optional`/`when` members as
  optional properties. Type-level only: zero runtime change, wire bytes
  identical, and the pre-3.3.1 call shapes (`deserialize<T>(...)`,
  plain-object rows, programmatic `ModelDef`s) keep working via legacy
  overloads. Requires TypeScript ≥ 5.0 for const-generic inference
  (older compilers use the untyped overloads). Type tests in
  `test/typed-rows.test.ts` (compiled by `bun run build`).
- Unions and enums, typed the same way: `defineUnion` infers the
  discriminated `UnionValueOf<D>` (per-tag payload rows) for
  `serializeUnion`/`deserializeUnion` and for `type: 'union'` fields,
  and the new `enumDef(name, tsEnum)` helper builds an `EnumDef` from
  a TypeScript numeric/string enum (or `as const` object) so member
  names resolve in `when` literals and schema export.

## 3.3.0

- Frame compression: `FramingOptions.compression: 'lz4'` wraps each frame
  payload (VarUInt32 original length + VarUInt32 compressed length + LZ4
  block) before the length prefix, in the sync and async framing helpers;
  `compressFramePayload`/`decompressFramePayload` are exported. Default
  remains none; wire bytes with the default are unchanged.
- JSON projection: `serializeJson`/`deserializeJson` (+ `serializeJsonUnion`/
  `deserializeJsonUnion` via the root argument) for `ModelDef`/`UnionDef` roots:
  member names as properties, `when` members omitted when false, `optional`
  members omitted at the type default, unions as
  `{"tag": CaseName, "value": {...}}`, enums numeric, bytes base64,
  guid/datetime/timespan/datetimeoffset/char strings + `{ ticks, offsetMinutes }`
  clock-tick semantics; non-finite floats and converter members throw
  `ScribeFormatError`.
- Schema IDL: `parseIdl` parses the `.scribe` text grammar into
  `{ models, enums, unions }` definitions that feed `serialize` and every
  schema exporter. See SCHEMA-IDL in the .NET repo.
- Tagged unknown-field preservation: `readAllFields`/`writeAllFields`
  (+ `TaggedField`) read every field in wire order and rewrite them in the
  given order after validation, so unknown fields survive a
  decode/modify/rewrite round-trip.

## 3.2.0

- Scanners and structured inspect (parity with .NET 3.2.0):
  `scanFrames(bytes, framing?)` reports each frame's index/offset/header
  length/payload offset/declared length/truncated state without decoding
  payloads and never throws on malformed input; `scanTaggedFields(bytes)`
  does the same for one tagged envelope (tag, spans, truncated/out-of-order
  flags); `inspectEntries(model, bytes)` returns the structured rows behind
  `inspect` (`offset`/`endOffset`/`path`/`description`/`preview`/`isMarker`)
  for renderers that need data instead of the text dump. The text dump is
  unchanged.
- Annotated model generators complete the matrix (parity with .NET 3.2.0):
  `toPythonModel` (`@scribe_model` dataclasses) and `toGoModel`
  (`scribe`-tagged structs) join `toTypeScriptModel`, mirroring
  `ScribeSchema.ToPythonModel`/`ToGoModel`.

## 3.1.0

- Framing: configurable frame length prefix. `FramingOptions.lengthPrefix`
  (`u8`/`u16`/`u32`) and `FramingOptions.endian` can be passed to the framing
  read/write helpers, so frames embed in byte-oriented transports whose
  length fields are 1 or 2 bytes. The default remains 4-byte little-endian:
  default frames are byte-identical to earlier releases (the `G4_Framing`
  golden vector is unchanged) and the model encoding inside a frame does not
  change. Writers throw `ScribeFormatError` when a payload exceeds the
  selected prefix's maximum instead of truncating.
- Documentation: JSDoc added across the public API surface.

## 3.0.0

Initial TypeScript port of StreamScribe, at full feature parity with the
.NET implementation's wire format:

- Schema models as data: `defineModel`, `serialize`/`deserialize`,
  `writeObject`/`readObject`, `serializedSize`, unions —
  byte-identical to .NET against the frozen golden vectors.
- Direct stream layer: `WireWriter` / `WireReader` / `MutableStream` /
  `ImmutableStream` / `StreamBuilder` with every .NET primitive codec
  (24/48-bit integers, varints, seven-bit, float16, GUID, decimal,
  datetime/timespan/datetimeoffset, U8/U16/U32 strings), endian pairs and
  `*Native` forms, cursor movement, try-reads, and CRC-32/CRC-32C.
- Bit helpers, width-specific bitwise helpers, `MemoryChunk` chunking, and
  `InteractivePointer`.
- Converters: CRC32, an LZ4 block codec (decoder byte-exact with .NET;
  encoder output valid but not byte-identical), Brotli via a pluggable codec,
  and a named-converter registry.
- Framing over streams with the default 4-byte little-endian length prefix,
  tagged envelopes, and layout tooling: `layoutHash` / `fingerprint` /
  `ensureCompatible` handshake (reproduces all six .NET golden hashes),
  `dumpLayout`, `dumpBaseline` / `verifyBaseline` / `baselinesMatch`,
  `inspect`, and schema export (`toJsonSchema`, `toTypeScript`).
- Typed errors: `ScribeFormatError`, `TruncatedInputError`,
  `ContextNullError`, `PointerOverflowError`, with .NET-matching messages.

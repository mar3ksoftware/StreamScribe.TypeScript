# Changelog

All notable changes to the TypeScript port are documented here. The wire
format is frozen and shared with the .NET implementation (see the
[WIRE-SPEC](https://github.com/mar3ksoftware/StreamScribe/blob/master/docs/WIRE-SPEC.md)
in the .NET repo); this port never changes it independently. Golden vectors in
`fixtures/golden/` (copied from the .NET repo) guard byte compatibility.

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

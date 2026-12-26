# StreamScribe for TypeScript

[![CI](https://github.com/mar3ksoftware/StreamScribe.TypeScript/actions/workflows/test.yml/badge.svg)](https://github.com/mar3ksoftware/StreamScribe.TypeScript/actions/workflows/test.yml)
[![npm](https://img.shields.io/npm/v/@mar3ksoftware/streamscribe)](https://www.npmjs.com/package/@mar3ksoftware/streamscribe)
[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](LICENSE.txt)

**Schema-driven binary serialization for TypeScript/JavaScript — byte-compatible with the .NET implementation.**

Define a model once, then serialize plain objects to compact `Uint8Array`s and back.
The wire format is shared with [StreamScribe](https://github.com/mar3ksoftware/StreamScribe) (.NET):
a TypeScript service and a .NET service speaking the same model exchange identical bytes in both
directions. The format contract is [WIRE-SPEC](https://github.com/mar3ksoftware/StreamScribe/blob/master/docs/WIRE-SPEC.md),
locked by frozen golden vectors (`fixtures/golden/`) that this package decodes and re-encodes
byte-identically. Zero runtime dependencies; runs on Node ≥ 18, Bun ≥ 1.1 and in browsers.

```sh
npm install @mar3ksoftware/streamscribe
# or
bun add @mar3ksoftware/streamscribe
```

## Contents

- [Quick start](#quick-start)
- [Direct stream operations (no models)](#direct-stream-operations-no-models)
  - [Two-object style: `WireWriter` / `WireReader`](#two-object-style-wirewriter--wirereader)
  - [One-object style: `MutableStream` / `ImmutableStream` / `StreamBuilder`](#one-object-style-mutablestream--immutablestream--streambuilder)
  - [Endianness](#endianness)
  - [Cursor movement, bounds and try-reads](#cursor-movement-bounds-and-try-reads)
  - [Length-prefixed strings](#length-prefixed-strings)
  - [Checksums](#checksums)
  - [Bit packing and bitwise helpers](#bit-packing-and-bitwise-helpers)
  - [Chunking buffers](#chunking-buffers)
  - [The interactive pointer](#the-interactive-pointer)
  - [Name mapping from .NET](#name-mapping-from-net)
- [Models](#models)
  - [Declaring a model](#declaring-a-model)
  - [Supported member types](#supported-member-types)
  - [Member options](#member-options)
  - [Integer formats](#integer-formats)
  - [Length framing, fixed size and padding](#length-framing-fixed-size-and-padding)
  - [Bit fields](#bit-fields)
  - [Counts from another field](#counts-from-another-field)
  - [Conditional members with `when`](#conditional-members-with-when)
  - [Protocol versioning with `optional`](#protocol-versioning-with-optional)
  - [Polymorphism with unions](#polymorphism-with-unions)
  - [Protocol handshake with layouts](#protocol-handshake-with-layouts)
  - [String encodings](#string-encodings)
  - [Custom converters](#custom-converters)
  - [Serializing into existing streams](#serializing-into-existing-streams)
  - [Framing a message stream](#framing-a-message-stream)
  - [Tagged envelopes (opt-in)](#tagged-envelopes-opt-in)
  - [Safety limits](#safety-limits)
  - [Diagnostics: baselines and inspection](#diagnostics-baselines-and-inspection)
  - [Exporting schemas](#exporting-schemas)
  - [Error handling](#error-handling)
- [Parity with the .NET implementation](#parity-with-the-net-implementation)
- [API summary](#api-summary)
- [Build and test](#build-and-test)
- [Project layout](#project-layout)
- [Part of the StreamScribe family](#part-of-the-streamscribe-family)
- [License](#license)

## Quick start

```ts
import { defineModel, serialize, deserialize } from '@mar3ksoftware/streamscribe';

const Player = defineModel({
  name: 'Player',
  fields: [
    { name: 'Health', order: 0, type: 'int32' },
    { name: 'Name', order: 1, type: 'string' },
    { name: 'Scores', order: 2, type: 'array', element: { type: 'int32' } },
  ],
});

const bytes = serialize(Player, { Health: 87, Name: 'Nova', Scores: [1, 2, 3] });
const back = deserialize(Player, bytes);
// { Health: 87, Name: 'Nova', Scores: [1, 2, 3] }
```

In .NET the same model is a `[ScribeSerializable]` class — the bytes are interchangeable.
See the cross-language sample in the main repo (`samples/CrossLanguage/`).

Members serialize in ascending `order`; declaration order in the array does not matter.
That makes the format explicit, reviewable, and stable across refactors — exactly like the
.NET attribute model, except the schema is data instead of a code-generated class.

## Direct stream operations (no models)

Everything a model does is built on a low-level stream layer, and that layer is public:
you can read and write raw protocol bytes directly, with no model definition at all —
the equivalent of .NET's `IWriteContext` / `IReadContext` / `IMutableStream` /
`IImmutableStream` / `StreamBuilder` surface. There are two styles.

### Two-object style: `WireWriter` / `WireReader`

`WireWriter` accumulates bytes; `WireReader` reads them back sequentially with bounds
checking. This is the style converters use, and the fastest way to hand-roll a protocol:

```ts
import { WireWriter, WireReader } from '@mar3ksoftware/streamscribe';

const writer = new WireWriter();
writer.writeUInt8(0xff);
writer.writeInt32(0x01020304, 'big');   // explicit endian parameter
writer.writeStringU32('hello');         // length-prefixed UTF-8 (see below)
writer.writeVarUInt32(300);             // LEB128
const bytes = writer.toBytes();

const reader = new WireReader(bytes);
reader.readUInt8();                     // 0xff
reader.readInt32('big');                // 0x01020304
reader.readStringU32();                 // 'hello'
reader.readVarUInt32();                 // 300
reader.atEnd;                           // true
```

Method groups (both classes; every multi-byte method takes an optional
`Endian = 'little' | 'big'` parameter — see [Endianness](#endianness)):

| Group | Writer | Reader |
|---|---|---|
| Raw bytes | `writeBytes`, `writeSpan`, `writeFixedBytes(bytes, n)`, `writePadding(count, fill?)`, `fillWith(value)` | `readBytes(n)` (copy), `readBytesExact(n)`, `readBytesMemory(n)` (zero-copy view), `readFixedBytes(n)`, `tryReadBytes(n)`, `readInto(dest)`, `readExactly(dest)` |
| Integers | `writeUInt8`, `writeInt8`, `writeInt16/UInt16`, `writeInt32/UInt32`, `writeInt64/UInt64` (number or bigint), `writeCharCodeUnit` | `readUInt8`, `readInt8`, `readInt16/UInt16`, `readInt32/UInt32`, `readInt64/UInt64` (bigint), `readCharCodeUnit` |
| Wide & varints | `writeUInt24/Int24`, `writeUInt48/Int48`, `writeVarUInt32`, `writeVarInt32`, `writeSevenBitEncodedInt`, `writeLengthPrefix(count, prefix, endian?)` | `readUInt24/Int24`, `readUInt48/Int48`, `readVarUInt32`, `readVarInt32`, `readSevenBitEncodedInt`, `readLengthPrefix(prefix, endian?)` (cap-checked) |
| Floats | `writeSingle`, `writeDouble`, `writeFloat16` / `writeHalf` | `readSingle`, `readDouble`, `readFloat16` / `readHalf` |
| Strings | `writeStringU8`, `writeStringU16(s, endian?)`, `writeStringU32(s, endian?)` | `readStringU8`, `readStringU16(endian?)`, `readStringU32(endian?)` |
| Special values | `writeBoolean`, `writeGuid(string)`, `writeDecimal(string\|number, endian?)`, `writeDateTime(Date, endian?)` / `writeDateTimeUtc`, `writeTimeSpan(ticks, endian?)`, `writeDateTimeOffset({ticks, offsetMinutes}, endian?)` | `readBoolean`, `readGuid`, `readDecimal`, `readDateTime` / `readDateTimeUtc`, `readTimeSpan`, `readDateTimeOffset` |
| State | `length`, `toBytes()`, `bytesSoFar()`, `crc32()`, `crc32C()`, iteration | `length`, `position` (get/set), `remaining`, `atEnd`, `toBytes()`, `bytesSoFar()`, `byteAt(i)`, `crc32()`, `crc32C()`, iteration |

Reader specifics worth knowing:

- Short reads throw `TruncatedInputError` with offset/length information — never a silent
  garbage value, never a bare `RangeError` from `DataView`.
- `tryReadUInt8()` / `tryReadBytes(n)` return `null` instead of throwing at end of input,
  and `tryReadBytes` is atomic: on failure the cursor does not move.
- `bytesSoFar()` returns the bytes consumed/written before the cursor — what the CRC
  converter checksums.
- `toBytes()` on a reader returns *all* bytes regardless of cursor position;
  `byteAt(index)` reads any absolute index; iterating a reader/writer yields all its bytes.
- Length prefixes read through `readLengthPrefix` enforce the `maxArrayLength` cap
  (default 1,000,000, set in the `WireReader` constructor).

### One-object style: `MutableStream` / `ImmutableStream` / `StreamBuilder`

For protocol work where you patch, seek and re-read the same buffer, use the unified
streams — the direct analogue of .NET's `IMutableStream`/`IImmutableStream`:

```ts
import { createMutableStream, createImmutableStream, StreamBuilder } from '@mar3ksoftware/streamscribe';

const stream = createMutableStream();
stream
  .writeUInt32LittleEndian(0x11223344)
  .writeStringU8('Ok');            // write methods return `this` (fluent)
stream.length;                     // 7
stream.position;                   // 7

stream.moveTo(0);
stream.readUInt32LittleEndian();   // 0x11223344 — same cursor serves reads

// Writes overwrite at the cursor inside existing content (append only at the end):
stream.moveTo(0).writeUInt16LittleEndian(0x5566);
stream.toBytes();                  // 66 55 22 11 02 4F 6B  (length unchanged)
```

- `MutableStream` exposes the **entire** `WireReader` + `WireWriter` surface (every
  method listed above, including endian pairs and `*Native` variants) plus stream
  operations: `moveTo/moveBy/skip/skipBytes`, `alignRead`, `fillWith`, `byteAt`,
  `toBytes()`, `bytesSoFar()`, `length/position/remaining/atEnd`, `slice(offset, count)`,
  `clone()`, `equals(other)`, `crc32()/crc32C()`, and iteration over all bytes.
- `fillWith(value)` overwrites every stored byte and parks the cursor at the end
  (on an empty stream it is a no-op) — reserve-and-stamp pattern: `createMutableStream(new Uint8Array(64)).fillWith(0)`.
- `slice(offset, count)` returns an `ImmutableStream` over a copy of that range.
- `clone()` is a deep copy with the cursor reset to 0; `equals()` compares all bytes
  regardless of either cursor.
- `ImmutableStream` is a `WireReader` subclass over a private copy of its bytes, adding
  `slice()`, `clone()` and `equals()`.

Creating streams — factories, or the builder with its consume-once context (same
semantics as .NET):

```ts
import { StreamBuilder, createStreamBuilder } from '@mar3ksoftware/streamscribe';

const mutable = StreamBuilder.createMutable();                    // empty
const mutable2 = StreamBuilder.createMutable(Uint8Array.from([1, 2, 3]));
const immutable = StreamBuilder.createImmutable(Uint8Array.from([4, 5]));

const built = StreamBuilder.getInstance()
  .withContext(Uint8Array.from([9, 9]))
  .buildMutableStream();      // takes the context...
built.length;                 // 2
builder.buildMutableStream(); // ...second build starts empty (context consumed)

// Immutable builds require a context:
createStreamBuilder().buildImmutableStream(); // throws ContextNullError
```

`createMutableStream(initial?)`, `createImmutableStream(bytes)` and
`createStreamBuilder()` are shorthand for the statics. Passing initial bytes always
copies them.

### Endianness

Byte order is an explicit `'little' | 'big'` parameter everywhere (the .NET `Endian`
enum) — prefer it, it is required for mixed-endian protocols:

```ts
writer.writeInt32(value, 'big');    // == writeInt32BigEndian(value)
reader.readInt32('little');         // == readInt32LittleEndian()
writer.writeUInt24(rgb, 'big');     // 24-bit fields
writer.writeStringU16(text, 'big'); // endian selects the prefix order
```

Every method also exists in the suffixed pair form (`writeInt16BigEndian`,
`readUInt64LittleEndian`, `writeDoubleBigEndian`, … — 16 pairs per side) and in a
host-order `*Native` form (`writeInt32Native`, `readDoubleNative`, …) using
`HOST_ENDIAN` from this package. The endian-parameter form is the recommended one;
the pairs are kept for parity and discovery.

### Cursor movement, bounds and try-reads

```ts
reader.moveTo(0);          // absolute, 0..length
reader.moveBy(-2);         // relative
reader.skip(4);            // forward only, throws TruncatedInputError past the end
reader.skipBytes(4);       // fluent alias
reader.alignRead(8);       // advance to next 8-boundary, returns bytes skipped
reader.position = 12;      // setter form of moveTo
```

Moves that would leave `0..length` throw `PointerOverflowError`
(`Value of 12 has to be contained within the range of 0..64.`) and leave the cursor
untouched — the same message shape as .NET's `InteractivePointer`. `MutableStream`
shares one cursor for reads and writes, so `moveTo` affects both directions;
`WireReader`/`WireWriter` cursors are one-directional by construction.

### Length-prefixed strings

UTF-8 strings with a numeric length prefix — the endian-free helpers (the .NET
`WriteStringU8/U16/U32` extensions). The prefix is a **byte** count:

```ts
writer.writeStringU8('hi');            // 02 68 69            (1-byte length)
writer.writeStringU16('hé', 'big');    // 00 03 68 C3 A9      (2-byte, big-endian)
writer.writeStringU32('x');            // 01 00 00 00 78      (4-byte, little-endian)
```

Caps mirror .NET: U8 rejects payloads over 255 bytes, U16 over 65535.
(`readStringU32` rejects lengths above `2^31 - 1` as malformed.)

### Checksums

```ts
import { crc32, crc32c } from '@mar3ksoftware/streamscribe';

crc32(new TextEncoder().encode('123456789'));   // 0xCBF43926 (IEEE)
crc32c(new TextEncoder().encode('123456789'));  // 0xE3069283 (Castagnoli)
```

The same checksums are available as methods on readers, writers and streams
(`reader.crc32()`, `stream.crc32C()`, …) — always computed over **all** bytes in the
stream, regardless of cursor position, exactly like the .NET `Crc32()`/`Crc32C()`
stream extensions. For CRC-of-preceding-bytes member checksums in models, use
`crc32Converter` (see [Converters](#custom-converters)).

### Bit packing and bitwise helpers

For hand-packed protocol fields, two complementary helper sets:

```ts
import {
  packUInt32, unpackUInt32, getBits, setBits, getSignedBits, setSignedBits, maskUInt32,
  clearBit, setBit, isBitSet, extractValue, insertValue, hasFlag, setFlag, clearFlag,
} from '@mar3ksoftware/streamscribe';

// BitPack-style: fields pack least-significant-bit first, validated always.
const packed = packUInt32([0b101, 3], [0b11, 2]);   // 0b11101
unpackUInt32(packed, 3, 2);                          // [5, 3]
getBits(packed, 3, 2);                               // 3
setBits(0, 4, 3, 0b101);                             // 0b1010000
getSignedBits(0b101, 0, 3);                          // -3 (sign-extended)
maskUInt32(3);                                       // 0b111
//                    …and 64-bit bigint twins: packUInt64, unpackUInt64,
//                    getBits64, setBits64, getSignedBits64, setSignedBits64, maskUInt64.

// Width-specific bitwise helpers (number = 32-bit, bigint = 64-bit):
clearBit(0xff, 1);          // 0xfd
isBitSet(32, 5);            // true
extractValue(0b110110, 2, 3); // 0b101
hasFlag(0b110, 0b100);      // true
clearFlag(0b111, 0b010);    // 0b101 — returns the new value; assign it (JS has no ref)
```

Model bit *fields* (see [Bit fields](#bit-fields)) are the declarative version of this.

### Chunking buffers

```ts
import { generateChunks, generateChunksAsyncEnumerable } from '@mar3ksoftware/streamscribe';

for (const chunk of generateChunks(4096, data)) {
  send({ offset: chunk.position, bytes: chunk.data });
}

// Streaming: consume bytes one at a time from any iterable of numbers.
async function* byteSource() { /* …yield bytes… */ }
for await (const chunk of generateChunksAsyncEnumerable(4096, byteSource())) { /* … */ }
```

`generateChunks` yields `{ data, position }` chunks whose `data` are **zero-copy views**
over the source (when it is already a `Uint8Array`) — mutating the source afterwards is
visible through the chunks, just like .NET's `ReadOnlyMemory` slices. The async form
copies each full chunk, because its source is a byte stream. `generateChunksAsync`
collects the sync form into an array. A non-positive chunk size throws immediately.

### The interactive pointer

The bounded cursor behind the streams, exported directly for protocol walkers:

```ts
import { InteractivePointer } from '@mar3ksoftware/streamscribe';

const p = new InteractivePointer(0, 100);
p.advance(); p.setOffset(41); p.setPosition(0); p.regress(); // regress can throw
p.current; p.start; p.stop;
p.setBoundaries(0, 50);   // throws PointerOverflowError if current would fall outside
```

Moves outside `[start, stop]` throw `PointerOverflowError` with the same messages as
.NET, and leave the cursor untouched.

### Name mapping from .NET

Names differ where TypeScript idiom differs; the mapping is:

| .NET | TypeScript |
|---|---|
| `IWriteContext` (write half) | `WireWriter`, and the write methods of `MutableStream` |
| `IReadContext` (read half) | `WireReader`, and the read methods of `MutableStream` |
| `IMutableStream` | `MutableStream` (also exported as type `IMutableStream`) |
| `IImmutableStream` | `ImmutableStream` (extends `WireReader`) |
| `IStreamContext` (`Length/Position/Remaining`, indexer, enumeration, `Equals`, `Clone`) | `length/position/remaining`, `byteAt(i)`, iteration, `equals()`, `clone()` on the streams |
| `StreamBuilder.CreateMutable()/CreateImmutable()`, `GetInstance().WithContext(…).Build…Stream()` | `StreamBuilder.createMutable()/createImmutable()/getInstance()`, `withContext().buildMutableStream()/buildImmutableStream()`; free functions `createMutableStream()` etc. |
| `Endian.Little/Big` | `'little' \| 'big'` |
| `WriteInt32(v, Endian.Big)` / `WriteInt32BigEndian(v)` | `writeInt32(v, 'big')` / `writeInt32BigEndian(v)` |
| `ScribeExtensions` (c endorsed methods on contexts) | methods on `WireWriter`/`WireReader`/`MutableStream` (`writeStringU8`, `readInto`, `alignRead`, `crc32()`, …) |
| `ScribeStreamExtensions.WriteObject/ReadObject` | `writeObject(writerOrStream, model, value)` / `readObject(readerOrStream, model)` |
| `BitPack` | `packUInt32`/`unpackUInt32`/… + `getBits`/`setBits`/`getSignedBits`/`setSignedBits`/`maskUInt32` (+ `64` bigint twins) |
| `*BitwiseExtensions` (`ClearBit`, `HasFlag`, …) | `clearBit`, `setBit`, `isBitSet`, `extractValue`, `insertValue`, `hasFlag`, `setFlag`, `clearFlag` (number or bigint) |
| `MemoryChunk` / `MemoryPartitioner` | `MemoryChunk` (`{ data, position }`) / `generateChunks`, `generateChunksAsync`, `generateChunksAsyncEnumerable` |
| `IInteractivePointer` | `InteractivePointer` class |
| `ContextNullException` / `PointerOverflowException` | `ContextNullError` / `PointerOverflowError` (both extend `ScribeFormatError`) |

## Models

The declarative layer: mark each member with a name, an `order` and a `type` — the
analogue of `[ScribeField(order)]` on a `[ScribeSerializable]` class.

### Declaring a model

```ts
import { defineModel } from '@mar3ksoftware/streamscribe';

const Player = defineModel({
  name: 'Player',
  fields: [
    { name: 'Health', order: 1, type: 'int32' },
    { name: 'Name', order: 0, type: 'string' },   // order, not array position, defines layout
  ],
});
```

`defineModel` validates (duplicate orders/names, bit-group shape, `when` sources,
missing nested definitions) and sorts fields by order. Plain object literals work too —
`defineModel` mainly fails fast on model mistakes. Model-level `defaultEndian` /
`defaultLengthPrefix` apply to members that don't set their own (the
`[ScribeSerializable(DefaultEndian = …, DefaultLengthPrefix = …)]` analogue).

For layout fingerprints and schema export to match a .NET peer, give the model (and any
enums/unions) its .NET full type name, e.g. `name: 'MyApp.Messages.Player'`.

### Supported member types

| `type` | TypeScript value | Notes |
|---|---|---|
| `bool`, `byte`, `sbyte`, `int16`, `uint16`, `char`, `int32`, `uint32` | `number` (`char` is a 1–2 char string on read) | fixed width, member `endian` |
| `int64`, `uint64`, `timespan` | `bigint` (timespan = ticks) | |
| `float16`, `float32`, `float64` | `number` | |
| `guid` | canonical lowercase string | .NET mixed-endian byte layout |
| `datetime` | `Date` | Unix milliseconds, int64 |
| `datetimeoffset` | `{ ticks: bigint, offsetMinutes: number }` | UTC ticks + offset, int64 + int16 |
| `decimal` | exact decimal string, e.g. `"123.4500"` | scale preserved |
| `string` | `string` | byte-length prefixed (or fixed/countFrom) |
| `bytes` | `Uint8Array` | byte-length prefixed (or fixed/countFrom) |
| `enum` | `number` (or `bigint` for 64-bit underlyings) | needs `enumType: { underlying, name?, values? }` |
| `model` | nested object | needs `model` |
| `union` | `{ tag: number, value: {...} }` | needs `union` (see below) |
| `array` | `Array<…>` | needs `element` (any of the above, recursively) |
| `custom` | converter-defined | needs `converter` or `converterName` |

### Member options

All options live on the field object (the `[ScribeField]` analogue):

| Option | Applies to | Default | Meaning |
|---|---|---|---|
| `name`, `order` | all | required | Wire position; ascending order defines the layout |
| `endian` | multi-byte members | model `defaultEndian` (`'little'`) | `'little'` / `'big'`; also selects U16/U32 prefix order and UTF-16 byte order |
| `format` | integrals + enums | `'default'` | 24/48-bit packing or varints (see below) |
| `lengthPrefix` | `string`, `bytes`, collections | model `defaultLengthPrefix` (`'varUInt32'`) | How the length/count is framed (see below) |
| `fixedLength` | `string`, `bytes`, collections | absent (prefixed mode) | Exact byte count (`string`/`bytes`) or element count (collections); no prefix written |
| `bitOffset` / `bitWidth` | bit-capable types | absent (whole member) | Packs the member into a shared bit unit (see below) |
| `countFrom` | `string`, `bytes`, collections | absent | Takes the count from an earlier integral member instead of a prefix |
| `when` | whole members | absent | Present only when the condition over the named earlier bool/enum/integral member holds |
| `optional` | whole members | `false` | Trailing members may be absent; see versioning |
| `padAfter` | whole members | `0` | Zero bytes written after the member, skipped on read |
| `textEncoding` | `string` (+ string elements) | `'utf8'` | `'utf8'`, `'ascii'`, `'latin1'`, `'utf16'` |
| `converter` / `converterName` | any member | absent | Custom converter instance, or a name registered via `registerConverter` |
| `collection` | arrays | `'array'` | `'list'` fingerprint-matches a .NET `List<T>` twin (wire bytes identical) |

### Integer formats

`format` on integral (and enum) members — the `ScribeFormat` analogue. Formats are only
valid on integral types; anything else is a model error:

| `format` | Encoding |
|---|---|
| `'default'` | the type's fixed width |
| `'uint24'` / `'int24'` | 3 bytes, member endian |
| `'uint48'` / `'int48'` | 6 bytes, member endian (`bigint` values) |
| `'varUInt32'` | unsigned LEB128 |
| `'varInt32'` | zigzag + LEB128 |
| `'sevenBit'` | 7-bit encoded int, `BinaryWriter`-compatible |

```ts
{ name: 'Port', order: 0, type: 'uint32', format: 'uint24', endian: 'big' }
{ name: 'Delta', order: 1, type: 'int32', format: 'varInt32' }
```

### Length framing, fixed size and padding

For `string`, `bytes` and collections, exactly one framing mode applies:

- **Length prefix** (default): `lengthPrefix: 'varUInt32' | 'u8' | 'u16' | 'u32' | 'none'`.
  Lengths are byte counts for strings/blobs and element counts for collections.
  `'none'` only makes sense with `countFrom`/`fixedLength` (or a trailing member read to end).
- **Fixed size**: `fixedLength: n` — no prefix; strings/blobs are zero-padded (or, for
  fixed text, cut at the first NUL on read) to exactly `n` bytes; collections must have
  exactly `n` elements.
- **`countFrom`**: the count comes from an earlier integral member (see below).

`padAfter: n` writes `n` zero bytes after the member and skips them on read — the
reserved-field pattern for protocol evolution.

### Bit fields

Members sharing an `order` with `bitWidth` set pack into one 1/2/4/8-byte unit at their
offsets (chosen by the highest bit used), in the group's endianness:

```ts
const Header = defineModel({
  name: 'Header',
  fields: [
    { name: 'Kind', order: 0, type: 'uint32', bitWidth: 2 },
    { name: 'Flags', order: 0, type: 'uint32', bitOffset: 2, bitWidth: 3 },
    { name: 'Armed', order: 0, type: 'bool', bitOffset: 5, bitWidth: 1 }, // bool bits are exactly 1
  ],
});
serialize(Header, { Kind: 3, Flags: 5, Armed: true }); // one byte: 3 | (5 << 2) | (1 << 5) = 0x37
```

Bit groups validate widths, signed ranges and endianness consistency at `defineModel`
time; values that don't fit their field throw on write. This is the declarative form of
the [BitPack helpers](#bit-packing-and-bitwise-helpers) — wire bytes are identical.

### Counts from another field

```ts
const Frame = defineModel({
  name: 'Frame',
  fields: [
    { name: 'Length', order: 0, type: 'uint32' },
    { name: 'Payload', order: 1, type: 'bytes', countFrom: 'Length' },
  ],
});
```

On write, `Length` must equal the actual payload length (`CountFrom` mismatch throws)
and counts are cap-checked against `maxArrayLength` on read.

### Conditional members with `when`

```ts
{ name: 'HasPayload', order: 0, type: 'bool' },
{ name: 'Payload', order: 1, type: 'int32', when: 'HasPayload' },
{ name: 'Mode', order: 0, type: 'enum', enumType: { underlying: 'uint8', values: { Idle: 0, Fast: 1 } } },
{ name: 'Turbo', order: 2, type: 'uint16', when: 'Mode == Fast' },
{ name: 'Tail', order: 3, type: 'int32', when: 'Count != 0' },
```

Grammar: bare member (truthy: bool true, enum/integral non-zero), or
`Member == literal` / `Member != literal` where the literal is a decimal/hex integer or
an enum name. The source must be an earlier member. Absent conditional members read
back as the type default (no exception) — everywhere, including nested models.

### Protocol versioning with `optional`

Trailing members marked `optional: true` may be absent at end of input; everything
after the first absent optional also fills defaults. This is the protocol-evolution
mechanism: ship v2 fields as trailing optionals and v1 readers keep working.

```ts
{ name: 'Level', order: 2, type: 'int32', optional: true }
```

### Polymorphism with unions

```ts
import { serializeUnion, deserializeUnion } from '@mar3ksoftware/streamscribe';

const Shape = {
  name: 'Shape',
  cases: {
    1: defineModel({ name: 'Circle', fields: [{ name: 'Radius', order: 0, type: 'float64' }] }),
    2: defineModel({ name: 'Rect', fields: [
      { name: 'W', order: 0, type: 'float64' },
      { name: 'H', order: 1, type: 'float64' },
    ] }),
  },
};
serializeUnion(Shape, { tag: 2, value: { W: 3, H: 4 } });
deserializeUnion(Shape, bytes); // { tag: 2, value: { W: 3, H: 4 } }
```

A union is a `VarUInt32` tag + the case model payload, usable both standalone
(`serializeUnion`) and as a member (`type: 'union', union: Shape`). Unknown tags and
unrepresentable runtime values throw — version skew is loud, never silent. Unions
cannot nest inside unions.

### Protocol handshake with layouts

```ts
import { dumpLayout, layoutHash, fingerprint, ensureCompatible } from '@mar3ksoftware/streamscribe';

dumpLayout(Player);
// Player (3 members)
//   [0] Health : System.Int32, Little
//   [1] Name : System.String, Little, prefix VarUInt32
//   [2] Scores : System.Int32[], Little, prefix VarUInt32

const fp = layoutHash(Player);              // 16 hex chars, FNV-1a over the resolved layout
ensureCompatible(Player, peerFingerprint);  // throws ScribeHandshakeError on mismatch
fingerprint(Player);                        // the string form for wire headers
```

The hash covers everything that affects wire bytes — order, kinds, CLR type names,
endianness, formats, framing, bit packing, `countFrom`/`when` targets, optionality,
padding, text encoding, converters (named converters hash as `named:<name>`) — but
**not** member names, so renames are free. For hashes to match a .NET peer, models and
enums need their .NET full names (`name: 'MyApp.Messages.PlayerState'`) and
`collection: 'list'` on fields that are `List<T>` in .NET. The six .NET golden hashes
are reproduced exactly (verified in the test suite).

### String encodings

`textEncoding: 'utf8' | 'ascii' | 'latin1' | 'utf16'` (default `'utf8'`). Lengths are
always encoded **byte** counts. Unmappable characters become `?` on encode (like the
.NET fallback encoders); invalid sequences are replaced on decode. UTF-16 uses the
member endianness. Fixed-size strings are cut at the first NUL (UTF-16: first zero
code unit), so zero padding written by the encoder is not part of the string.

### Custom converters

A converter owns its member's bytes completely (WIRE-SPEC §11) — it receives the raw
`WireWriter`/`WireReader`, which is where the direct-operations layer shines:

```ts
import { crc32Converter, lz4Converter, brotliConverter } from '@mar3ksoftware/streamscribe';

const Frame = defineModel({
  name: 'Frame',
  fields: [
    { name: 'Body', order: 0, type: 'bytes', converter: lz4Converter },
    { name: 'Snapshot', order: 1, type: 'bytes', converter: brotliConverter },
    { name: 'Checksum', order: 2, type: 'uint32', converter: crc32Converter }, // CRC32 of all preceding bytes
  ],
});
```

Built-ins:

- `crc32Converter` — the member holds the IEEE CRC-32 of every preceding byte; mismatch
  on read throws.
- `lz4Converter` / `makeLz4Converter(maxArrayLength?)` — LZ4 block, framed as
  `VarUInt32 originalLength + VarUInt32 compressedLength + block` (empty = two zero
  prefixes), with the same caps and error messages as .NET. The encoder here uses a
  hash-table match finder; its bytes are valid LZ4 that every StreamScribe decoder
  reads, but are not byte-identical to the .NET encoder's choices.
- `brotliConverter` / `makeBrotliConverter(maxArrayLength?, codec?)` — Brotli stream,
  framed as `VarUInt32 compressedLength + bytes`, caps/errors mirroring
  `ScribeBrotliConverter`. Uses Node/Bun's built-in `node:zlib` Brotli when available
  (Node ≥ 22.3 / 20.16, Bun); on older Node or in browsers pass a synchronous codec:
  `makeBrotliConverter(1_000_000, { compress, decompress })`. Brotli encoders are not
  byte-identical across implementations; decoders are interoperable both ways.

Custom converters are plain objects — `{ name?, write(writer, value, ctx), read(reader, ctx) }`
with `ctx = { endian, options }` — and can also be registered process-wide by name and
referenced from fields (the `ScribeConverters.Register` analogue, including full
field-option parity: the layout hash covers `named:<name>`):

```ts
import { registerConverter } from '@mar3ksoftware/streamscribe';

registerConverter('unix-seconds', {
  write(writer, value, ctx) { writer.writeInt64(BigInt(Math.floor((value as Date).getTime() / 1000)), ctx.endian); },
  read(reader, ctx) { return new Date(Number(reader.readInt64(ctx.endian)) * 1000); },
}, 'unix-seconds');

const Event = defineModel({
  name: 'Event',
  fields: [{ name: 'At', order: 0, type: 'datetime', converterName: 'unix-seconds' }],
});
```

(Attributes in .NET cannot hold lambdas, so .NET resolves named converters from a
runtime registry too — same trade-off, same semantics.)

### Serializing into existing streams

```ts
import { writeObject, readObject, serializedSize } from '@mar3ksoftware/streamscribe';

const stream = createMutableStream();
stream.writeUInt8(0xee);                          // your own header byte…
writeObject(stream, Player, player);              // …then the model, same stream
const size = serializedSize(Player, player);      // exact wire size in bytes
stream.moveTo(1);
const back = readObject(stream, Player);          // read the model back from the cursor
```

`serialize`/`deserialize` allocate; `writeObject`/`readObject` work on any existing
`WireWriter`/`WireReader`/`MutableStream` at its current cursor (the
`ScribeStreamExtensions.WriteObject/ReadObject` analogue). Note `serializedSize`
serializes into a scratch buffer to measure — it allocates the payload once (unlike
.NET's counting pass).

### Framing a message stream

Length-prefixed transport framing (WIRE-SPEC §14): `UInt32LE length + payload` by
default, cap-checked on read (`maxArrayLength`); a clean EOF ends a stream, a truncated frame
throws. The length prefix is configurable for byte-oriented transports whose frames carry
1- or 2-byte lengths: pass a `FramingOptions` (`{ lengthPrefix: 'u8' | 'u16' | 'u32', endian }`)
to the framing functions below — writers throw `ScribeFormatError` when a payload exceeds the
selected prefix's maximum, and the default remains byte-identical. This is the pipe you put on a socket between the [direct operations](#direct-stream-operations-no-models):

```ts
import { WireWriter, writeMessageFrame, readMessageFrames } from '@mar3ksoftware/streamscribe';

const writer = new WireWriter();
writeMessageFrame(writer, serialize(Player, player));
socket.write(writer.toBytes());

const payloads = readMessageFrames(incomingBytes); // throws on truncated frames
```

Async chunk APIs mirror .NET's stream framing for socket/file pipelines — any async
(or sync) iterable of `Uint8Array` chunks works as a source (boundaries may fall
anywhere, including mid-frame) and a callback is a sink:

```ts
import { writeMessageAsync, readMessagesAsync } from '@mar3ksoftware/streamscribe';

await writeMessageAsync((chunk) => socket.write(chunk), Player, player);

for await (const player of readMessagesAsync(socketChunks, Player)) {
  handle(player);
}
```

Frame-level variants (`writeMessageFrameAsync`, `readMessageFrameAsync`,
`readMessageFramesAsync`) move pre-serialized payloads instead of models.

### Tagged envelopes (opt-in)

Independently versioned fields: `UInt32LE tag + UInt32LE length + payload` entries,
strictly increasing tags, tag 0 reserved. Known tags are returned; unknown tags are
skipped (forward compatibility); reserved/retired tags can be refused on read and are
rejected on write:

```ts
import { writeTagged, readTagged } from '@mar3ksoftware/streamscribe';

const bytes = writeTagged(new Map([[1, payloadA], [2, payloadB]]), { reservedTags: [3] });
const fields = readTagged(bytes, { knownTags: [1, 2], reservedTags: [3], maxMessageLength: 1 << 20 });
```

### Safety limits

```ts
serialize(Model, value, { maxArrayLength: 100, maxDepth: 8 });
deserialize(Model, bytes, { maxArrayLength: 100, maxDepth: 8 });
```

Defaults match .NET's `ScribeSerializerOptions`: `maxArrayLength` 1,000,000 (per
prefixed read — strings, blobs, collections, frame lengths) and `maxDepth` 64 (nested
models). Corrupt input cannot force huge allocations past these caps.

### Diagnostics: baselines and inspection

```ts
import { dumpBaseline, verifyBaseline, baselinesMatch, inspect, inspectEntries, scanFrames, scanTaggedFields } from '@mar3ksoftware/streamscribe';

const baseline = dumpBaseline([Player]);       // checked-in text snapshot of the layout
verifyBaseline(baseline, [Player]);            // throws listing evolution problems
baselinesMatch(fileText, dumpBaseline([Player]));

inspect(Player, bytes);                        // annotated hex-dump, never throws
inspectEntries(Player, bytes);                 // structured rows behind the dump (spans, previews, markers)
scanFrames(captureBytes);                      // where each frame starts; flags a truncated tail, never throws
scanTaggedFields(messageBytes);                // same for one tagged envelope (tags, spans, out-of-order)
```

Baselines use the identical text format and evolution policy as .NET's
`ScribeDebug.DumpBaseline/VerifyBaseline`: removals, renumbering, union-case changes
and new **required** members fail; added optional members and new types pass — wire
`Player` v2 as trailing optionals and old baselines keep verifying.
`inspect` mirrors `ScribeDebug.Inspect`: byte spans, decoded values, bit-field and
endian annotations, `<absent: …>` markers for skipped/absent members, and
`<truncated: …>` instead of throwing (capped at 20,000 lines).
`inspectEntries` returns the same walk as data (`offset`/`endOffset`/`path`/
`description`/`preview`/`isMarker`, markers at `-1`) for custom renderers such
as hex viewers. `scanFrames`/`scanTaggedFields` are the diagnostic scanners
behind capture tooling: they report offsets, header sizes, and declared
lengths, flag a truncated (or, for tagged, out-of-order) final entry, and
never throw on malformed input.

### Exporting schemas

```ts
import { toJsonSchema, toTypeScript } from '@mar3ksoftware/streamscribe';

toJsonSchema(Player);  // JSON Schema draft 2020-12 (JSON projection, `$defs` for nested)
toTypeScript(Player);  // `export interface Player { ... }`
// plus toPython / toGo / toRust / toDart / toKotlin / toCSharp / toProto for the same projection in those languages
```

Same output contract as .NET's `ScribeSchema` (verified against its test assertions):
enums are numeric, `bigint` fields are integers, `bytes` is base64/`Uint8Array`,
optionals leave `required`, unions are `oneOf` with `$ref` case definitions. Note the
schema describes the *JSON projection* of values, not the bytes themselves.
Enum literal lists in schemas need `EnumDef.values` (there is no reflection to read them from).

### Error handling

| Situation | Exception |
|---|---|
| Invalid model (bad orders, unsupported types/options, bad bit groups, …) | `ScribeFormatError` (alias `ScribeSerializationError`) |
| Truncated input | `TruncatedInputError` (with offset/length info) |
| Count/prefix exceeding `maxArrayLength`, depth exceeded | `ScribeFormatError` |
| `countFrom` mismatch on write, CRC mismatch on read | `ScribeFormatError` |
| Cursor move outside stream bounds | `PointerOverflowError` |
| `buildImmutableStream()` without a context | `ContextNullError` |
| Handshake fingerprint mismatch | `ScribeHandshakeError` |
| Absent `when`/`optional` member | by design — reads back as the type default, no exception |

All of the above extend `Error` (the format/pointer/context errors share the
`ScribeFormatError` base), so a single `catch` can discriminate by class.

## Parity with the .NET implementation

**Full parity for the wire format and everything built on it.** Every golden vector
(G1–G8, 9 files) decodes and re-encodes byte-identically; all six .NET golden layout
hashes reproduce exactly; baselines use the identical text format and evolution policy;
`inspect` mirrors the .NET annotated dump; schema exports follow the same contract as
`ScribeSchema`. For the low-level layer, every .NET public type has a TypeScript
counterpart (see the [name mapping](#name-mapping-from-net)):

| .NET area | TypeScript status |
|---|---|
| `ScribeSerializer` + models (reflection backend) | `defineModel` / `serialize` / `deserialize` / `writeObject` / `readObject` / `serializedSize` — full parity |
| Stream contexts (`IWriteContext`, `IReadContext`, `IMutableStream`, `IImmutableStream`, `StreamBuilder`) | `WireWriter`, `WireReader`, `MutableStream`, `ImmutableStream`, `StreamBuilder` — full parity incl. overwrite-at-cursor, `FillWith`, consume-once builder |
| `ScribeExtensions` (endian-unified, native, 24/48-bit, varints, U8/U16/U32 strings, Half/Guid/DateTime, skip/padding/align, CRC32/CRC32C, `ReadInto`/`ReadExactly`, `Slice`, `ToArraySafe`) | methods on the above classes — full parity (plus `crc32C` as a standalone function) |
| `BitPack`, `*BitwiseExtensions`, `MemoryPartitioner`/`MemoryChunk`, `IInteractivePointer` | `packUInt32`…, `clearBit`…, `generateChunks`…, `InteractivePointer` — full parity |
| Converters (CRC32, LZ4, Brotli, named registry) | `crc32Converter`, `lz4Converter`, `brotliConverter`, `registerConverter` — full parity (see codec note below) |
| Framing, tagged envelopes, handshake (`ScribeProtocol`) | sync + async-chunk framing, `writeTagged`/`readTagged`, `layoutHash`/`fingerprint`/`ensureCompatible` — full parity |
| Diagnostics (`ScribeDebug`: layout, hash, baseline, inspect), `ScribeSchema` | `dumpLayout`, `layoutHash`, `dumpBaseline`/`verifyBaseline`/`baselinesMatch`, `inspect`/`inspectEntries`, `scanFrames`/`scanTaggedFields`, `toJsonSchema`/`toTypeScript`/`toPython`/`toGo`/`toRust`/`toDart`/`toKotlin` — full parity |
| Source generator + analyzer + code fixes (compile-time layer, SS1001–SS1016) | **Not ported, by platform shape** — TypeScript has no Roslyn; models are data definitions validated at `defineModel` time. There is no compile-time enforcement to mirror. |
| `streamscribe` CLI tool | **Not ported as a binary** — its operations (inspect/schema/baseline/handshake) are library functions above; wrap them in your own script/CI step. |
| `IBufferWriter<byte>` / span-pinning fast paths (`SerializeToSpan`, `TrySerializeToSpan`, `Deserialize<T>(ReadOnlySpan)`) | **Adapted** — JS has no caller-owned spans to pin into; `serialize` returns a fresh `Uint8Array`, `deserialize` accepts any `Uint8Array` (including views into larger buffers), and `readBytesMemory` gives zero-copy views. `GetSerializedSize` maps to `serializedSize` (allocates; see above). |
| Legacy reversed string encodings (`WriteStringBigEndian/LittleEndian`, `[Obsolete]` in .NET) | **Not ported** — obsolete upstream; use `writeStringU8/U16/U32`. |
| `Dispose`/`Clone` lifetime model | **Adapted** — no deterministic disposal in JS; `clone()` copies, streams are GC'd. |

Remaining by-platform-shape notes:

- **Brotli** needs a synchronous codec: built-in via `node:zlib` on Node ≥ 22.3 / 20.16
  and Bun; on older Node or in browsers pass one to `makeBrotliConverter(maxArrayLength?, codec)`
  (compressed bytes must be valid Brotli — encoders are not byte-identical across
  implementations, decoders are interoperable both ways).
- **LZ4** compression uses a hash-table match finder; compressed bytes are valid LZ4
  blocks that every StreamScribe decoder reads, but are not byte-identical to the .NET
  encoder's output. (Decoders are byte-exact both ways.)
- **Async framing** is expressed over chunk iterables/callbacks instead of
  `System.IO.Stream` / `System.IO.Pipelines` — same frame format and error semantics,
  adapted to the JS async model.
- Truncated/malformed marker text in `inspect` quotes this port's error messages (the
  .NET dump quotes its own runtime's); float previews use JS number formatting.

## API summary

- **Direct streams**: `WireWriter`, `WireReader`, `MutableStream`, `ImmutableStream`,
  `StreamBuilder`, `createMutableStream`, `createImmutableStream`, `createStreamBuilder`,
  type aliases `IMutableStream`/`IImmutableStream`/`IStreamBuilder`
- **Bit helpers**: `packUInt32`, `packUInt64`, `unpackUInt32`, `unpackUInt64`, `getBits`,
  `getBits64`, `setBits`, `setBits64`, `getSignedBits`, `getSignedBits64`, `setSignedBits`,
  `setSignedBits64`, `maskUInt32`, `maskUInt64`; `clearBit`, `setBit`, `isBitSet`,
  `extractValue`, `insertValue`, `hasFlag`, `setFlag`, `clearFlag`, `hasNoFlag`
- **Chunks & pointer**: `generateChunks`, `generateChunksAsync`, `generateChunksAsyncEnumerable`,
  `MemoryChunk` type, `InteractivePointer` (+ `IInteractivePointer` type)
- **Models**: `defineModel`, `serialize`, `deserialize`, `writeObject`, `readObject`,
  `serializedSize`, `serializeUnion`, `deserializeUnion`
- **Diagnostics**: `dumpLayout`, `layoutHash`, `fingerprint`, `ensureCompatible`,
  `dumpBaseline`, `verifyBaseline`, `baselinesMatch`, `inspect`
- **Schema export**: `toJsonSchema`, `toTypeScript`, `toPython`, `toGo`, `toRust`, `toDart`, `toKotlin`, `toCSharp`, `toProto`, `toTypeScriptModel`, `toPythonModel`, `toGoModel` (annotated model definitions for TypeScript, Python and Go)
- **Low-level codecs**: `crc32`, `crc32c`/`crc32Castagnoli`, `encodeLz4Block`,
  `decodeLz4Block`, `float16FromBits`/`float16ToBits`, `decimalFromBits`/`decimalToBits`,
  `guidToBytes`/`guidFromBytes`, `encodeText`/`decodeText`/`decodeFixedText`,
  `HOST_ENDIAN`/`hostEndian`
- **Framing**: `writeMessageFrame`, `readMessageFrames`, `writeMessageFrameAsync`,
  `readMessageFrameAsync`, `readMessageFramesAsync`, `writeMessageAsync`,
  `readMessageAsync`, `readMessagesAsync`, `writeTagged`, `readTagged`
- **Converters**: `crc32Converter`, `lz4Converter`, `makeLz4Converter`, `brotliConverter`,
  `makeBrotliConverter`, `registerConverter`, `resolveNamedConverter`, `Converter` interface
- **Errors**: `ScribeFormatError` (alias `ScribeSerializationError`), `TruncatedInputError`,
  `PointerOverflowError`, `ContextNullError`, `ScribeHandshakeError`
- **Types**: `ModelDef`, `FieldDef`, `TypeOptions`, `UnionDef`, `UnionValue`, `EnumDef`,
  `Endian`, `LengthPrefix`, `TextEncoding`, `IntFormat`, `ScalarType`, `ScribeOptions`,
  `ConverterContext`

## 3.3.0 additions

- **Frame compression**: `FramingOptions.compression: 'lz4'` wraps each frame
  payload (VarUInt32 original length + VarUInt32 compressed length + LZ4
  block) in the sync and async framing helpers; `compressFramePayload` /
  `decompressFramePayload` are exported. Default remains none.
- **JSON projection**: `serializeJson(model, value, options?)` /
  `deserializeJson(model, json)` for `ModelDef`/`UnionDef` roots (member names,
  `when` omitted when false, `optional` omitted at default, unions as
  `{tag, value}`, base64 bytes, ISO string times/guids; converter members and
  non-finite floats throw).
- **Schema IDL**: `parseIdl(text)` parses the `.scribe` grammar into
  `{ models, enums, unions }` definitions for `serialize` and every exporter.
- **Tagged preservation**: `readAllFields` / `writeAllFields` (+ `TaggedField`)
  round-trip unknown fields in wire order.

## Build and test

```sh
npm install
npm test        # builds with tsc (strict), then runs the test suite against dist/ (node --test)
```

Works with Node ≥ 18 and Bun ≥ 1.1 (zero runtime dependencies either way):

```sh
bun install
bun test test/golden.test.ts   # or: bun run test:bun
bun run build                  # tsc build, same as Node
```

When consumed from a Bun application, the package's `bun` export condition resolves to
the TypeScript sources under `src/` directly — no build step needed on the Bun side.
Node and other runtimes use the `tsc` output in `dist/` as usual. (Commit `bun.lockb`
after the first `bun install` if you want reproducible Bun installs.)

The test suite (`test/golden.test.ts`) decodes the nine frozen vectors in
`fixtures/golden/` (copied from the .NET repo — the source of truth for the format) and
re-encodes them byte-identically, then covers layout hashing, schema export, baselines,
inspection, framing (including 1-byte-chunk async streams), converters, and the direct
stream operations documented above. If a vector ever changes, the protocol changed —
ports never change it independently.

## Project layout

```
src/
  index.ts        barrel export
  types.ts        Endian, LengthPrefix, TextEncoding, ModelDef/FieldDef, HOST_ENDIAN
  errors.ts       ScribeFormatError, TruncatedInputError, PointerOverflowError, ContextNullError, caps
  writer.ts       WireWriter (append-only byte accumulation, all primitive codecs)
  reader.ts       WireReader (sequential bounded reads, cursor movement, try-reads)
  stream.ts       MutableStream / ImmutableStream / StreamBuilder (+ factories)
  primitives.ts   scalar member codecs (formats, defaults)
  text.ts         string encodings (UTF-8/ASCII/Latin-1/UTF-16)
  bitfields.ts    model bit-group packing (wire section 6)
  bitpack.ts      BitPack helpers (pack/unpack/get/set bits, LSB-first)
  bitwise.ts      clearBit/setBit/... helpers (number + bigint)
  chunks.ts       MemoryChunk + generateChunks (+ async streaming)
  pointer.ts      InteractivePointer (bounded cursor)
  typed.ts        typed-value codec (strings/bytes/collections/nested dispatch)
  when.ts         `when` condition evaluation
  unions.ts       union (de)serialization entry points
  model.ts        defineModel + serialize/deserialize/writeObject/readObject walk
  converters.ts   crc32Converter, named registry (+ lz4/brotli in their modules)
  crc32.ts        IEEE CRC-32 and CRC-32C (Castagnoli)
  lz4.ts          LZ4 block codec + converter
  brotli.ts       Brotli converter (node:zlib or injected codec)
  framing.ts      message framing (sync + async chunks) and tagged envelopes
  layout.ts       dumpLayout, layoutHash, fingerprint/handshake
  schema.ts       JSON/TS/Python/Go/Rust/Dart/Kotlin/C#/proto schema export
  debug.ts        baselines + inspect (annotated hex-dump)
  options.ts      ScribeOptions resolution
  bytes.ts, decimal.ts, float16.ts, guid.ts   leaf codecs
test/golden.test.ts
fixtures/golden/*.bin   frozen .NET wire vectors
```

## Part of the StreamScribe family

This is the TypeScript port of [StreamScribe](https://github.com/mar3ksoftware/StreamScribe) (.NET),
developed at [mar3ksoftware/StreamScribe.TypeScript](https://github.com/mar3ksoftware/StreamScribe.TypeScript).
Each language port lives in its own repository: `StreamScribe` is published on NuGet;
this package (`@mar3ksoftware/streamscribe`) is published on npm. The wire format is shared and defined by
the golden vectors; ports never change it independently. Sibling ports: Python
(`streamscribe` on PyPI) and Go ([StreamScribe.Go](https://github.com/mar3ksoftware/StreamScribe.Go),
module `github.com/mar3ksoftware/streamscribe-go/v3`).

## License

GPL-3.0-only — see `LICENSE.txt`. (Same license as the .NET implementation; if that matters for
your project, open an issue to discuss.)

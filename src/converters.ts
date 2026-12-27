// Built-in member converters (WIRE-SPEC section 11).

import { crc32 } from './crc32.js';
import { ScribeFormatError } from './errors.js';
import type { ScribeConverter, ConverterContext } from './types.js';
import type { WireReader } from './reader.js';
import type { WireWriter } from './writer.js';

/** Built-in converter: IEEE CRC32 of all preceding bytes, stored as uint32. */
export const crc32Converter: ScribeConverter = {
  name: 'StreamScribe.Serialization.ScribeCrc32Converter',
  /** Writes the CRC32 of all preceding bytes as a uint32. */
  write(writer: WireWriter, _value: unknown, ctx: ConverterContext): void {
    writer.writeUInt32(crc32(writer.bytesSoFar()), ctx.endian);
  },
  /** Verifies the stored CRC32 against the preceding bytes and returns it (throws `ScribeFormatError` on mismatch). */
  read(reader: WireReader, ctx: ConverterContext): unknown {
    const computed = crc32(reader.bytesSoFar()); // preceding bytes only: before reading the stored value
    const stored = reader.readUInt32(ctx.endian);
    if (stored !== computed) {
      throw new ScribeFormatError(`CRC32 mismatch: stored ${stored}, computed ${computed}.`);
    }
    return stored;
  },
};

// ---------------------------------------------------------------------------
// Named inline converter registry (mirrors ScribeConverters.Register in
// .NET): process-wide name -> converter, referenced from fields with
// `converterName`. Names are case-sensitive; duplicates throw; there is no
// unregister. Registration must happen before the field is first used.

const namedConverters = new Map<string, { converter: ScribeConverter; valueType?: string }>();

/**
 * Registers a converter under a process-wide name for use via
 * `converterName` on fields. `valueType` optionally pins the field type the
 * converter handles (checked at resolve time, like the .NET generic Register).
 */
export function registerConverter(name: string, converter: ScribeConverter, valueType?: string): void {
  if (!name || name.trim() === '') {
    throw new ScribeFormatError('Inline converter name must not be null, empty or whitespace.');
  }
  if (namedConverters.has(name)) {
    throw new ScribeFormatError(
      `Inline converter '${name}' is already registered. ScribeConverter names are process-wide; use a unique name (e.g. with a type prefix).`,
    );
  }
  namedConverters.set(name, { converter, valueType });
}

/** Resolves a registered named converter (used by the typed codec and inspect). */
export function resolveNamedConverter(name: string, fieldType: string | undefined, label: string): ScribeConverter {
  const entry = namedConverters.get(name);
  if (!entry) {
    throw new ScribeFormatError(
      `Member '${label}' names unknown inline converter '${name}'. Register it with registerConverter before serializing.`,
    );
  }
  if (entry.valueType !== undefined && fieldType !== undefined && entry.valueType !== fieldType) {
    throw new ScribeFormatError(
      `Member '${label}' has type '${fieldType}' but inline converter '${name}' handles '${entry.valueType}'. They must match exactly.`,
    );
  }
  return entry.converter;
}

// Bit-packed field groups (WIRE-SPEC section 6): members sharing one order
// pack into a single 8/16/32/64-bit unit at their offsets.

import { ScribeFormatError } from './errors.js';
import { isSignedScalar, toBigIntField, underlyingOf } from './primitives.js';
import { resolveEndian, type FieldDef, type ModelDef } from './types.js';
import type { WireReader } from './reader.js';
import type { WireWriter } from './writer.js';

/** Packs a group of same-order bit fields into one 8/16/32/64-bit unit and writes it, range-checking each member. */
export function writeBitGroup(writer: WireWriter, group: FieldDef[], value: Record<string, unknown>, model: ModelDef): void {
  const endian = resolveEndian(group[0], model);
  let maxEnd = 0;
  for (const f of group) maxEnd = Math.max(maxEnd, (f.bitOffset ?? 0) + (f.bitWidth ?? 0));
  const unitBits = maxEnd <= 8 ? 8 : maxEnd <= 16 ? 16 : maxEnd <= 32 ? 32 : 64;
  let unit = 0n;
  for (const field of group) {
    const width = BigInt(field.bitWidth ?? 0);
    const offset = BigInt(field.bitOffset ?? 0);
    let raw: bigint;
    if (field.type === 'bool') {
      raw = value[field.name] ? 1n : 0n;
    } else {
      const scalar = underlyingOf(field);
      raw = toBigIntField(value[field.name], field.name);
      if (isSignedScalar(scalar)) {
        const min = -(1n << (width - 1n));
        const max = (1n << (width - 1n)) - 1n;
        if (raw < min || raw > max) {
          throw new ScribeFormatError(`Bit field '${field.name}' value ${raw} does not fit in ${width} signed bit(s).`);
        }
      } else {
        const max = (1n << width) - 1n;
        if (raw < 0n || raw > max) {
          throw new ScribeFormatError(`Bit field '${field.name}' value ${raw} does not fit in ${width} unsigned bit(s).`);
        }
      }
    }
    unit |= (raw & ((1n << width) - 1n)) << offset;
  }
  switch (unitBits) {
    case 8: writer.writeUInt8(Number(unit)); return;
    case 16: writer.writeUInt16(Number(unit), endian); return;
    case 32: writer.writeUInt32(Number(unit), endian); return;
    default: writer.writeUInt64(unit, endian); return;
  }
}

/** Reads one packed bit-field unit and distributes its members into `obj`, sign-extending signed members. */
export function readBitGroup(reader: WireReader, group: FieldDef[], model: ModelDef, obj: Record<string, unknown>): void {
  const endian = resolveEndian(group[0], model);
  let maxEnd = 0;
  for (const f of group) maxEnd = Math.max(maxEnd, (f.bitOffset ?? 0) + (f.bitWidth ?? 0));
  const unitBits = maxEnd <= 8 ? 8 : maxEnd <= 16 ? 16 : maxEnd <= 32 ? 32 : 64;
  let unit: bigint;
  switch (unitBits) {
    case 8: unit = BigInt(reader.readUInt8()); break;
    case 16: unit = BigInt(reader.readUInt16(endian)); break;
    case 32: unit = BigInt(reader.readUInt32(endian)); break;
    default: unit = reader.readUInt64(endian); break;
  }
  for (const field of group) {
    const width = BigInt(field.bitWidth ?? 0);
    const offset = BigInt(field.bitOffset ?? 0);
    let raw = (unit >> offset) & ((1n << width) - 1n);
    const scalar = underlyingOf(field);
    if (field.type !== 'bool' && isSignedScalar(scalar) && width >= 1n && raw >= (1n << (width - 1n))) {
      raw -= 1n << width;
    }
    if (field.type === 'bool') {
      obj[field.name] = raw !== 0n;
    } else if (scalar === 'int64' || scalar === 'uint64') {
      obj[field.name] = raw;
    } else {
      obj[field.name] = Number(raw);
    }
  }
}

/** Validates a bit-field member's offset/width and option combination, throwing `ScribeFormatError` when invalid. */
export function validateBitField(field: FieldDef, modelName: string): void {
  const width = field.bitWidth ?? 0;
  const offset = field.bitOffset ?? 0;
  if (width < 1 || offset < 0 || offset + width > 64) {
    throw new ScribeFormatError(
      `Bit field '${field.name}' in model '${modelName}' has invalid offset/width (${offset}+${width}).`,
    );
  }
  if (field.type === 'bool' && width !== 1) {
    throw new ScribeFormatError(`Bit field '${field.name}' in model '${modelName}': bool bit fields are exactly 1 bit.`);
  }
  if (field.optional || field.countFrom !== undefined || field.when !== undefined || (field.padAfter ?? 0) !== 0) {
    throw new ScribeFormatError(`Bit field '${field.name}' in model '${modelName}' takes no optional/CountFrom/When/PadAfter options.`);
  }
}

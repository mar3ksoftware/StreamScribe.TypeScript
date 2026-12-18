// Scalar (fixed-width and formatted-integer) member codecs, including
// ScribeFormat handling (WIRE-SPEC sections 2-3) and CLR-style defaults
// for absent conditional/optional members.

import { ScribeFormatError } from './errors.js';
import type { Endian, ScalarType, TypeOptions } from './types.js';
import type { WireReader } from './reader.js';
import type { WireWriter } from './writer.js';

/** Coerces a `number`/`bigint` field value to a safe-range JS number, throwing `ScribeFormatError` otherwise. */
export function toNumberValue(value: unknown, label: string): number {
  if (typeof value === 'bigint') {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new ScribeFormatError(`${label} value ${value} exceeds the safe integer range for this encoding.`);
    }
    return Number(value);
  }
  if (typeof value !== 'number') {
    throw new ScribeFormatError(`${label} expects a number value, got ${typeof value}.`);
  }
  return value;
}

/** Validates that a 64-bit field value is a `number` or `bigint` and returns it unchanged. */
export function toBigValue(value: unknown, label: string): bigint | number {
  if (typeof value === 'bigint' || typeof value === 'number') return value;
  throw new ScribeFormatError(`${label} expects a number or bigint value, got ${typeof value}.`);
}

const SIGNED_SCALARS: ReadonlySet<string> = new Set(['sbyte', 'int16', 'int32', 'int64']);

/** Whether a scalar type name is one of the signed integer kinds. */
export function isSignedScalar(type: string): boolean {
  return SIGNED_SCALARS.has(type);
}

/** Whether a scalar type name is an integral kind (the only kinds that accept an integer `format`). */
export function isIntegralScalar(type: string): boolean {
  return (
    type === 'byte' || type === 'sbyte' || type === 'int16' || type === 'uint16' ||
    type === 'int32' || type === 'uint32' || type === 'int64' || type === 'uint64'
  );
}

/** The scalar kind a type encodes as (the enum underlying kind for enum types). */
export function underlyingOf(t: TypeOptions): ScalarType {
  return t.type === 'enum' ? (t.enumType?.underlying as ScalarType) : (t.type as ScalarType);
}

// ---------------------------------------------------------------------------
// Primitive write/read (supports ScribeFormat on integral types)
// ---------------------------------------------------------------------------

/** Writes one scalar (or formatted-integer) value according to its type options. */
export function writePrimitive(writer: WireWriter, t: TypeOptions, value: unknown, endian: Endian): void {
  const scalar = underlyingOf(t);
  const format = t.format ?? 'default';
  const label = `member of type ${scalar}`;

  if (format !== 'default') {
    if (!isIntegralScalar(scalar)) {
      throw new ScribeFormatError(`Format '${format}' is only valid on integral members, not '${scalar}'.`);
    }
    const num = toNumberValue(value, label);
    switch (format) {
      case 'uint24': writer.writeUInt24(num, endian); return;
      case 'int24': writer.writeInt24(num, endian); return;
      case 'uint48': writer.writeUInt48(toBigValue(value, label), endian); return;
      case 'int48': writer.writeInt48(toBigValue(value, label), endian); return;
      case 'varUInt32':
        if (num < 0) throw new ScribeFormatError(`VarUInt32 ${label} cannot be negative (${num}).`);
        writer.writeVarUInt32(num);
        return;
      case 'varInt32': writer.writeVarInt32(num); return;
      case 'sevenBit': writer.writeSevenBitEncodedInt(num); return;
      default: break;
    }
  }

  switch (scalar) {
    case 'bool': writer.writeBoolean(Boolean(value)); return;
    case 'byte': writer.writeUInt8(toNumberValue(value, label)); return;
    case 'sbyte': {
      const n = toNumberValue(value, label);
      writer.writeUInt8(n & 0xff);
      return;
    }
    case 'int16': writer.writeInt16(toNumberValue(value, label), endian); return;
    case 'uint16': writer.writeUInt16(toNumberValue(value, label), endian); return;
    case 'char': {
      const unit = typeof value === 'string' && value.length > 0
        ? value.charCodeAt(0)
        : toNumberValue(value, label) & 0xffff;
      writer.writeCharCodeUnit(unit, endian);
      return;
    }
    case 'int32': writer.writeInt32(toNumberValue(value, label), endian); return;
    case 'uint32': writer.writeUInt32(toNumberValue(value, label), endian); return;
    case 'int64': writer.writeInt64(toBigValue(value, label), endian); return;
    case 'uint64': writer.writeUInt64(toBigValue(value, label), endian); return;
    case 'float16': writer.writeFloat16(Number(value), endian); return;
    case 'float32': writer.writeSingle(Number(value), endian); return;
    case 'float64': writer.writeDouble(Number(value), endian); return;
    case 'guid': writer.writeGuid(String(value)); return;
    case 'datetime': {
      let ms: number;
      if (value instanceof Date) ms = value.getTime();
      else if (typeof value === 'number') ms = value;
      else ms = NaN;
      if (!Number.isFinite(ms)) {
        throw new ScribeFormatError(`datetime expects a Date (or Unix-ms number), got ${String(value)}.`);
      }
      writer.writeInt64(BigInt(Math.trunc(ms)), endian);
      return;
    }
    case 'timespan': writer.writeTimeSpan(toBigValue(value, label), endian); return;
    case 'datetimeoffset': {
      const v = value as { ticks: bigint | number; offsetMinutes: number };
      if (!v || typeof v !== 'object') {
        throw new ScribeFormatError('datetimeoffset expects { ticks, offsetMinutes }.');
      }
      writer.writeDateTimeOffset(v, endian);
      return;
    }
    case 'decimal': writer.writeDecimal(String(value), endian); return;
    default:
      throw new ScribeFormatError(`Unsupported scalar type '${scalar}'.`);
  }
}

/** Reads one scalar (or formatted-integer) value written by `writePrimitive`. */
export function readPrimitive(reader: WireReader, t: TypeOptions, endian: Endian): unknown {
  const scalar = underlyingOf(t);
  const format = t.format ?? 'default';

  if (format !== 'default') {
    if (!isIntegralScalar(scalar)) {
      throw new ScribeFormatError(`Format '${format}' is only valid on integral members, not '${scalar}'.`);
    }
    switch (format) {
      case 'uint24': return reader.readUInt24(endian);
      case 'int24': return reader.readInt24(endian);
      case 'uint48': return reader.readUInt48(endian);
      case 'int48': return reader.readInt48(endian);
      case 'varUInt32': return reader.readVarUInt32();
      case 'varInt32': return reader.readVarInt32();
      case 'sevenBit': return reader.readSevenBitEncodedInt();
      default: break;
    }
  }

  switch (scalar) {
    case 'bool': return reader.readBoolean();
    case 'byte': return reader.readUInt8();
    case 'sbyte': { const b = reader.readUInt8(); return b < 128 ? b : b - 256; }
    case 'int16': return reader.readInt16(endian);
    case 'uint16': return reader.readUInt16(endian);
    case 'char': return String.fromCharCode(reader.readCharCodeUnit(endian));
    case 'int32': return reader.readInt32(endian);
    case 'uint32': return reader.readUInt32(endian);
    case 'int64': return reader.readInt64(endian);
    case 'uint64': return reader.readUInt64(endian);
    case 'float16': return reader.readFloat16(endian);
    case 'float32': return reader.readSingle(endian);
    case 'float64': return reader.readDouble(endian);
    case 'guid': return reader.readGuid();
    case 'datetime': return reader.readDateTime(endian);
    case 'timespan': return reader.readTimeSpan(endian);
    case 'datetimeoffset': return reader.readDateTimeOffset(endian);
    case 'decimal': return reader.readDecimal(endian);
    default: throw new ScribeFormatError(`Unsupported scalar type '${scalar}'.`);
  }
}

/** The CLR-style default for a member type, used for absent `when`-gated and trailing optional members. */
export function defaultValueFor(t: TypeOptions): unknown {
  switch (t.type) {
    case 'bool': return false;
    case 'byte':
    case 'sbyte':
    case 'int16':
    case 'uint16':
    case 'int32':
    case 'uint32':
    case 'float16':
    case 'float32':
    case 'float64': return 0;
    case 'int64':
    case 'uint64':
    case 'timespan': return 0n;
    case 'char': return '\0';
    case 'guid': return '00000000-0000-0000-0000-000000000000';
    case 'datetime': return new Date(0);
    case 'datetimeoffset': return { ticks: 0n, offsetMinutes: 0 };
    case 'decimal': return '0';
    case 'string': return '';
    case 'bytes': return new Uint8Array(0);
    case 'array': return [];
    case 'enum': {
      const u = t.enumType?.underlying;
      return u === 'int64' || u === 'uint64' ? 0n : 0;
    }
    default: return t.type === 'custom' ? undefined : null;
  }
}


/** Coerces a bit-field value to `bigint`, throwing `ScribeFormatError` for non-integer values. */
export function toBigIntField(value: unknown, label: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
  throw new ScribeFormatError(`Bit field '${label}' expects an integer value, got ${String(value)}.`);
}

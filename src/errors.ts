// Error types and shared safety limits for the StreamScribe TypeScript port.
// Mirrors ScribeSerializerOptions defaults and the .NET exception split
// (ScribeSerializationException / EndOfStreamException / FormatException).

/** Default cap for a single prefixed read (ScribeSerializerOptions.MaxArrayLength). */
export const DEFAULT_MAX_ARRAY_LENGTH = 1_000_000;

/** Default maximum nested-model depth (ScribeSerializerOptions.MaxDepth). */
export const DEFAULT_MAX_DEPTH = 64;

/** A value does not conform to the wire format (FormatException in .NET). Base class of the other typed errors in this module. */
export class ScribeFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScribeFormatError';
  }
}

/** Input ended before the value was complete (EndOfStreamException in .NET). */
export class ScribeTruncatedInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScribeTruncatedInputError';
  }
}

/** Alias under the .NET exception name (ScribeSerializationException is the same class). */
export { ScribeFormatError as ScribeSerializationError };

/** A required stream context was not provided (ContextNullException in .NET, e.g. StreamBuilder.buildImmutableStream() with no context). */
export class ContextNullError extends ScribeFormatError {
  constructor(message = 'The stream context is null.') {
    super(message);
    this.name = 'ContextNullError';
  }
}

/** A cursor move would leave the stream bounds (PointerOverflowException in .NET). */
export class PointerOverflowError extends ScribeFormatError {
  constructor(message: string) {
    super(message);
    this.name = 'PointerOverflowError';
  }
}

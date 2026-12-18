// Runtime option resolution (mirrors ScribeSerializerOptions defaults).

import { DEFAULT_MAX_ARRAY_LENGTH, DEFAULT_MAX_DEPTH } from './errors.js';
import type { ScribeOptions } from './types.js';

/** Applies defaults: maxArrayLength 1,000,000 and maxDepth 64 (as in .NET). */
export function resolveOptions(options?: ScribeOptions): Required<ScribeOptions> {
  return {
    maxArrayLength: options?.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH,
    maxDepth: options?.maxDepth ?? DEFAULT_MAX_DEPTH,
  };
}

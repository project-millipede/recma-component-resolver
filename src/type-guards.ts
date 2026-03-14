export type Guard<T> = (value: unknown) => value is T;

/**
 * Mapping of JavaScript `typeof` results to corresponding TypeScript types.
 * Used by the {@link is} factory.
 */
type PrimitiveTypeMap = {
  boolean: boolean;
  number: number;
  bigint: bigint;
  string: string;
  symbol: symbol;
  undefined: undefined;
};

/**
 * Creates a guard for a built-in primitive `typeof` check.
 *
 * @template T  One of the keys of {@link PrimitiveTypeMap}.
 * @param type  The primitive type keyword to compare against `typeof value`.
 * @returns     A guard that returns `true` iff `typeof value === type`.
 */
export function is<T extends keyof PrimitiveTypeMap>(
  type: T
): Guard<PrimitiveTypeMap[T]> {
  return (value: unknown): value is PrimitiveTypeMap[T] =>
    typeof value === type;
}

/** Guard verifying the value is a string. */
export const isString = is('string');

/**
 * Map for complex runtime categories to concrete TypeScript types.
 */
type ComplexTypeMap = {
  object: Record<string, unknown>;
  function: (...args: unknown[]) => unknown;
  array: unknown[];
};

/**
 * Creates a guard verifying the given value matches a complex runtime category.
 *
 * Notes:
 * - `"object"` excludes `null` and arrays.
 * - `"array"` uses `Array.isArray`.
 * - `"function"` uses `typeof === "function"`.
 */
export function isComplex<T extends keyof ComplexTypeMap>(
  type: T
): Guard<ComplexTypeMap[T]> {
  return (value: unknown): value is ComplexTypeMap[T] => {
    if (value === null) return false;

    if (type === 'array') {
      return Array.isArray(value);
    }

    if (type === 'object') {
      return typeof value === 'object' && !Array.isArray(value);
    }

    if (type === 'function') {
      return typeof value === 'function';
    }

    return false;
  };
}

/** Guard verifying the value is a function. */
export const isFunction = isComplex('function');

/**
 * Guard verifying the value is a non-empty string.
 *
 * A string is considered non-empty if it has at least one character.
 * This is a common check when validating identifiers, paths, or content.
 *
 * @param value
 *   Candidate runtime value to test.
 * @returns
 *   `true` iff {@link value} is a string and has length greater than 0.
 *
 * Example:
 * ```ts
 * isNonEmptyString('hello')  // true
 * isNonEmptyString('')       // false
 * isNonEmptyString(123)      // false
 * ```
 */
export function isNonEmptyString(value: unknown): value is string {
  return isString(value) && value.length > 0;
}

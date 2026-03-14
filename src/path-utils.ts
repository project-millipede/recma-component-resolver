import path from 'path';

/**
 * Regular expression to match Windows-style backslash path separators.
 *
 * Used to normalize paths to POSIX format (forward slashes) for
 * cross-OS consistency in module identifiers.
 *
 * Note:
 * The double escape `\\` is required because backslash is special in RegExp.
 * The `g` flag ensures all occurrences are replaced.
 */
const BACKSLASH_PATTERN = /\\/g;

/**
 * Normalizes a path to use forward slashes.
 *
 * Converts Windows backslashes to POSIX forward slashes for cross-OS consistency.
 * Works with both absolute and relative paths.
 *
 * @param filePath - Path to normalize
 * @returns Normalized path with forward slashes
 */
export const normalizePath = (filePath: string): string => {
  return path.normalize(filePath).replace(BACKSLASH_PATTERN, '/');
};

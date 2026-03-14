/**
 * Types for compiled module capture and dependency analysis.
 *
 * These types define the data structures used to:
 * - Capture metadata from compiled content modules
 * - Track component dependencies across nested includes
 * - Enable optimized component subset injection
 *
 * ## Module Independence
 *
 * Each source file compiles to an isolated JavaScript module with its own scope.
 * Components captured in one module do not conflict with components in another,
 * even if they have the same names.
 *
 * Example:
 * ```mdx
 * <!-- parent.mdx -->
 * import Intro from './intro.mdx';
 *
 * <Notice />
 * <Intro />
 * ```
 *
 * ```mdx
 * <!-- child.mdx (intro.mdx) -->
 *
 * <Notice />
 * ```
 *
 * Both files render `Notice`, but they are tracked separately:
 * - Parent: `componentNames: ['Notice']`
 * - Child:  `componentNames: ['Notice']`
 *
 * No deduplication occurs between modules. The child receives its own `Notice`
 * through the parent's component forwarding mechanism.
 */

/**
 * Captured metadata for a single compiled content module.
 *
 * This data structure represents the "contract" of a compiled content module:
 * what it imports, what components it uses, and what nested includes it
 * references.
 *
 * Used by:
 * - Capture pass: to emit module metadata
 * - Usage analysis: to build dependency graphs
 * - Rewrite pass: to resolve component requirements
 */
export type CapturedModule = {
  /**
   * Absolute path to the MDX file, used as the canonical module identifier.
   *
   * Example: `/content/page.mdx`
   */
  moduleId: string;

  /**
   * Map of module references by their local import identifiers.
   *
   * Tracks which MDX files are imported and the local variable names bound to them.
   * The key is the import identifier (local binding name); the value is the module
   * reference (the path specifier from the import statement).
   *
   * Example:
   * ```js
   * import Intro from './intro.mdx'
   * import Api from './api.mdx'
   *
   * // Results in: { Intro: './intro.mdx', Api: './api.mdx' }
   * ```
   *
   * Used to identify include boundaries for selective component forwarding.
   */
  moduleReferencesByIdentifier: Record<string, string>;

  /**
   * Component names referenced within the MDX content (excluding intrinsic elements).
   *
   * These are custom components that need to be available at runtime. The list
   * is deduplicated and ordered by first appearance.
   *
   * Example: `['Notice', 'CodeBlock', 'Preview']`
   */
  componentNames: Array<string>;

  /**
   * Source specifiers for nested includes (child modules).
   *
   * These are textual import specifiers that identify nested included modules.
   * They are resolved later when the include dependency graph is built.
   *
   * Example: `['./intro.mdx', './api.mdx']`
   */
  includeSpecifiers: Array<string>;
};

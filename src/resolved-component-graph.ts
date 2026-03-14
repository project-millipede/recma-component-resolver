import path from 'path';

import { normalizePath } from './path-utils';
import type { CapturedModule } from './types';

/**
 * Build-time analysis result for component usage across a nested include graph.
 *
 * This graph bridges the capture phase (AST scanning) and rewrite phase
 * (code generation). It contains the minimum data needed for optimal component
 * subset injection at include boundaries.
 */
export type ResolvedComponentGraph = {
  /**
   * All component names reachable from the entry module, in first-seen order.
   *
   * This global deduplicated list represents the complete set of components
   * that may be rendered anywhere in the reachable include tree.
   *
   * Example:
   * `['Notice', 'Steps', 'CodeBlock', 'Preview']`
   *
   * Used for:
   * - Bundle metadata injection (`Component.__mdxMeta.requiredComponents`)
   * - Debug logging to verify component discovery
   *
   * Boundary:
   * - Only includes components from modules reachable via BFS traversal
   * - Cyclic includes are handled (each module processed once)
   * - Does NOT include bare imports (non-MDX imports)
   */
  usedComponentNames: Array<string>;

  /**
   * Per-boundary component requirements for minimal subset forwarding.
   *
   * Answers: "For this parent module, which components must be forwarded to
   * this specific child import?"
   *
   * Structure: parentModuleId → importIdentifier → componentNames[]
   *
   * Trivial example (`page.mdx` → `intro.mdx`):
   * ```js
   * {
   *   '/content/page.mdx': {
   *     Intro: ['Steps']
   *   },
   *   '/content/intro.mdx': {}
   * }
   * ```
   *
   * - `page.mdx` renders `<Intro />`, so its entry records the components
   *   required by that direct child (`intro.mdx`).
   * - `intro.mdx` has no nested children, so its entry is empty.
   *
   * Nested example (`page.mdx` → `api.mdx` → `examples.mdx`):
   * ```js
   * {
   *   '/content/page.mdx': {
   *     Api: ['CodeBlock', 'Notice']
   *   },
   *   '/content/api.mdx': {
   *     Examples: ['Preview']
   *   },
   *   '/content/examples.mdx': {}
   * }
   * ```
   *
   * - `page.mdx` → `api.mdx` receives only `api.mdx`'s
   *   local requirements (not `examples.mdx`'s).
   * - `api.mdx` → `examples.mdx` is resolved as a separate boundary.
   * - Each child receives ONLY its locally required components.
   *
   * Policy:
   * - Requirements are recorded one boundary at a time
   * - Does NOT include transitive requirements (no grandchild deps)
   * - Each boundary resolved independently by rewrite-pass
   *
   * Ordering:
   * - Top-level parent module entries are emitted in reachable traversal order
   *   (BFS starting at the entry module)
   * - This makes serialized output easier to inspect and reason about
   * - Consumers should access this structure by keyed lookup, not by depending
   *   on top-level key iteration order
   */
  requiredComponentsByImportIdentifier: Record<
    string,
    Record<string, Array<string>>
  >;
};

/**
 * Builds a normalized module registry from captured module data.
 *
 * Phase 1 helper: Normalizes all paths to consistent identifiers.
 */
const buildModuleRegistry = (
  capturedModules: Record<string, CapturedModule>
): Record<string, CapturedModule> => {
  const registry: Record<string, CapturedModule> = {};

  /**
   * Returns a copy of the captured module with normalized moduleId.
   *
   * Ensures the internal moduleId matches the registry key format.
   */
  const normalizeCapturedModule = (
    module: CapturedModule
  ): CapturedModule => ({
    ...module,
    moduleId: normalizePath(module.moduleId)
  });

  // Build registry with consistent normalized paths
  for (const [moduleId, capturedModule] of Object.entries(capturedModules)) {
    const normalizedKey = normalizePath(moduleId);
    const normalizedModule = normalizeCapturedModule(capturedModule);
    registry[normalizedKey] = normalizedModule;
  }

  return registry;
};

/**
 * Creates a component name tracker that maintains first-seen order with deduplication.
 *
 * Used during BFS traversal to collect component names from all reachable modules.
 * Maintains insertion order while ensuring each name appears only once.
 *
 * ## Example
 *
 * ```js
 * const tracker = createComponentTracker();
 *
 * tracker.add(['Notice', 'CodeBlock']);
 * tracker.add(['CodeBlock', 'Steps']);  // 'CodeBlock' already seen, skipped
 * tracker.add(['Preview']);
 *
 * tracker.toArray();
 * // → ['Notice', 'CodeBlock', 'Steps', 'Preview']
 * ```
 *
 * @returns Tracker object with `add` and `toArray` methods
 */
const createComponentTracker = (): {
  add: (names: Array<string>) => void;
  toArray: () => Array<string>;
} => {
  const ordered: Array<string> = [];
  const seen = new Set<string>();

  return {
    /**
     * Adds component names to the tracker.
     *
     * New names are appended in order. Duplicate names are silently ignored,
     * preserving the first-seen position.
     *
     * @param names - Component names to add
     */
    add: (names: Array<string>) => {
      for (const name of names) {
        if (seen.has(name)) continue;
        seen.add(name);
        ordered.push(name);
      }
    },

    /**
     * Returns the deduplicated component names in first-seen order.
     *
     * @returns Array of unique component names
     */
    toArray: () => ordered
  };
};

/**
 * Resolve one captured nested include specifier to the child module id used
 * by the resolved component graph.
 *
 * Capture stores nested includes as textual import specifiers such as
 * `./child.mdx`. The resolved component graph, however, is keyed by normalized
 * absolute module ids. This helper converts from the captured specifier form
 * to that graph-key form.
 *
 * Handled operations:
 *
 * - Relative specifier resolution (`.`)
 *   A specifier starting with `.` is resolved relative to the importing
 *   module's directory.
 *
 *   Example:
 *   - importing module id: `/content/page.mdx`
 *   - captured specifier: `./intro.mdx`
 *   - resolved child module id: `/content/intro.mdx`
 *
 *   Example:
 *   - importing module id: `/content/intro.mdx`
 *   - captured specifier: `./examples.mdx`
 *   - resolved child module id: `/content/examples.mdx`
 *
 * - Absolute path passthrough (`/`)
 *   A specifier starting with `/` is already an absolute filesystem path.
 *   It is not resolved against the parent module. It is only normalized into
 *   the graph's canonical path format.
 *
 *   Example:
 *   - importing module id: `/content/api.mdx`
 *   - captured specifier: `/content/examples.mdx`
 *   - resolved child module id: `/content/examples.mdx`
 *
 * Unsupported here:
 * - bare/package specifiers such as `pkg/child.mdx`
 * - alias-based specifiers such as `@/content/child.mdx`
 *
 * Those forms require higher-level module resolution and are therefore outside
 * this path-only helper.
 *
 * @param moduleId - Canonical absolute module id of the importing file.
 * @param specifier - Captured nested include specifier from that module.
 * @returns Canonical absolute child module id, or an empty string when this
 * helper cannot resolve the specifier.
 */

const resolveIncludeTarget = (moduleId: string, specifier: string): string => {
  if (specifier.startsWith('.')) {
    // Resolve the captured relative include specifier against the importing
    // module's directory to get the child module's absolute path.
    const parentDir = path.dirname(moduleId);
    const childFilePath = path.resolve(parentDir, specifier);
    const childModuleId = normalizePath(childFilePath);
    return childModuleId;
  }

  if (specifier.startsWith('/')) {
    // The include already names the child by absolute path;
    // only normalize it into the canonical module-id form.
    return normalizePath(specifier);
  }

  return '';
};

/**
 * Phase 1: Discovers all reachable modules via BFS (Breadth-First Search).
 *
 * Explores the include graph level by level, starting from the entry.
 * Uses a queue to track modules awaiting processing and a Set to prevent
 * revisiting (handles cycles and shared includes).
 *
 * ## How BFS works here
 *
 * The `queue` stores module IDs to process (FIFO order).
 * Includes are added to the queue as they are discovered.
 * The `visited` Set tracks processed modules to avoid duplicates.
 *
 * ## Example execution
 *
 * Given this include graph:
 * ```
 * page.mdx
 *    |
 *    |-> intro.mdx -> examples.mdx
 *    |
 *    |-> api.mdx ---> examples.mdx (shared)
 * ```
 *
 * With includes:
 * - `page.mdx` → `[intro.mdx, api.mdx]`
 * - `intro.mdx` → `[examples.mdx]`
 * - `api.mdx` → `[examples.mdx]` (shared child)
 * - `examples.mdx` → `[]`
 *
 * Execution trace:
 * ```
 * Step 1: queue = [page.mdx]
 *         Process page.mdx
 *         queue = [intro.mdx, api.mdx]
 *
 * Step 2: queue = [intro.mdx, api.mdx]
 *         Process intro.mdx
 *         queue = [api.mdx, examples.mdx]
 *
 * Step 3: queue = [api.mdx, examples.mdx]
 *         Process api.mdx
 *         queue = [examples.mdx, examples.mdx]  ← duplicate!
 *
 * Step 4: queue = [examples.mdx, examples.mdx]
 *         Process first examples.mdx
 *         Mark visited, queue = [examples.mdx]
 *
 * Step 5: queue = [examples.mdx]
 *         Second examples.mdx already visited → skip
 *
 * Done: visited = {page.mdx, intro.mdx, api.mdx, examples.mdx}
 * ```
 *
 * The duplicate in Step 3 is expected because `examples.mdx` is referenced by
 * two parents. The `visited` Set ensures the shared child is processed only
 * once.
 *
 * @returns Set of all reachable module IDs
 * @throws If a module is missing from the registry
 * @throws If an include specifier cannot be resolved
 */
const discoverReachableModules = (
  entryModuleId: string,
  modules: Record<string, CapturedModule>
): Set<string> => {
  const queue = [entryModuleId];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const moduleId = queue.shift();
    // TypeScript requires this check even though length > 0 guarantees a value
    if (moduleId === undefined) continue;

    if (visited.has(moduleId)) continue;

    visited.add(moduleId);

    const module = modules[moduleId];
    if (!module) {
      throw new Error(
        `[recmaCapture] ${entryModuleId}: Missing module "${moduleId}" in captured usage.`
      );
    }

    for (const specifier of module.includeSpecifiers) {
      const resolved = resolveIncludeTarget(moduleId, specifier);
      if (!resolved || !modules[resolved]) {
        throw new Error(
          `[recmaCapture] ${moduleId}: Could not resolve nested include "${specifier}".`
        );
      }
      queue.push(resolved);
    }
  }

  return visited;
};

/**
 * Phase 2: Collects deduplicated component names from reachable modules.
 *
 * Iterates over all discovered modules and aggregates their component names
 * into a single deduplicated list. Uses a tracker to maintain first-seen
 * order across the entire include graph.
 *
 * Order preservation:
 * Components are collected in the order modules were discovered (BFS order),
 * and within each module, in their original declaration order. The tracker
 * ensures the first occurrence of each name is retained.
 *
 * Example:
 * Given modules discovered in order: `page.mdx`, `intro.mdx`, `api.mdx`, `examples.mdx`
 * - `page.mdx` uses: ['Notice']
 * - `intro.mdx` uses: ['Steps']
 * - `api.mdx` uses: ['CodeBlock', 'Notice']  (`Notice` duplicate, skipped)
 * - `examples.mdx` uses: ['Preview']
 *
 * Result: ['Notice', 'Steps', 'CodeBlock', 'Preview']
 *
 * @param visitedModules - Set of all reachable module IDs from Phase 1
 * @param modules - Registry of captured module data keyed by normalized path
 * @returns Array of unique component names in first-seen order
 *
 * @see {@link createComponentTracker} for deduplication logic
 */
const collectComponentNames = (
  visitedModules: Set<string>,
  modules: Record<string, CapturedModule>
): Array<string> => {
  const tracker = createComponentTracker();

  for (const moduleId of visitedModules) {
    const module = modules[moduleId];
    if (module) {
      tracker.add(module.componentNames);
    }
  }

  return tracker.toArray();
};

/**
 * Creates a resolver for local component requirements.
 *
 * Returns a function that retrieves the component names for a specific module.
 * The capture phase already guarantees deduplication and first-seen order.
 *
 * Policy:
 * - Returns only the module's own component requirements
 * - Does NOT include transitive requirements from nested includes
 *
 * @param modules - Registry of captured module data
 * @returns Function: (moduleId) => componentNames[]
 */
const createLocalRequirementsResolver = (
  modules: Record<string, CapturedModule>
): ((moduleId: string) => Array<string>) => {
  const cache = new Map<string, Array<string>>();

  return (moduleId: string): Array<string> => {
    const cached = cache.get(moduleId);
    if (cached) return cached;

    const module = modules[moduleId];
    const requirements = module?.componentNames ?? [];

    cache.set(moduleId, requirements);
    return requirements;
  };
};

/**
 * Phase 3: Builds the per-boundary component requirement map.
 *
 * For each visited module, resolves its import aliases to child modules and
 * records the components required by each child.
 * Parent-module entries are inserted in reachable traversal order
 * (root first, then nested includes in BFS order).
 *
 * @param visitedModules - Set of all reachable module IDs
 * @param modules - Registry of captured module data
 * @param getLocalRequirements - Resolver for child component requirements
 * @returns Map: parentModuleId → importIdentifier → componentNames[]
 */
const buildRequirementMap = (
  visitedModules: Set<string>,
  modules: Record<string, CapturedModule>,
  getLocalRequirements: (moduleId: string) => Array<string>
): Record<string, Record<string, Array<string>>> => {
  const result: Record<string, Record<string, Array<string>>> = {};

  for (const moduleId of visitedModules) {
    const module = modules[moduleId];
    if (!module) continue;

    const childRequired: Record<string, Array<string>> = {};

    for (const [alias, specifier] of Object.entries(
      module.moduleReferencesByIdentifier
    )) {
      const resolved = resolveIncludeTarget(moduleId, specifier);
      if (!resolved || !modules[resolved]) continue;

      const requirements = getLocalRequirements(resolved);
      childRequired[alias] = requirements;
    }

    result[moduleId] = childRequired;
  }

  return result;
};

/**
 * Builds the resolved component graph for minimal component subset forwarding.
 *
 * Transforms raw capture results in four phases:
 *
 * 1. Normalizes all module paths to a consistent identifier space
 * 2. Discovers reachable includes via BFS (cycles handled)
 * 3. Collects deduplicated component names in first-seen order
 * 4. Computes per-boundary requirements for the rewrite phase
 *
 * **Key insight**:
 * The dual structure enables **minimal subset forwarding**.
 * At each include boundary, the parent passes only the components the child
 * module needs. The `components` prop stays minimal.
 *
 * @param entryPath - Absolute path to the root content module whose reachable
 * include graph should be analyzed.
 *
 * Example:
 * `/content/page.mdx`
 *
 * @param capturedModules - Per-module capture results collected during the
 * recma capture phase, keyed by module identifier. Each entry describes one
 * compiled module's local component usage and nested include references.
 * See {@link CapturedModule} for structure details.
 *
 * Example (parent with one child include):
 * ```js
 * {
 *   '/content/page.mdx': {
 *     moduleId: '/content/page.mdx',
 *     moduleReferencesByIdentifier: { Intro: './intro.mdx' },
 *     componentNames: ['Notice'],
 *     includeSpecifiers: ['./intro.mdx']
 *   },
 *   '/content/intro.mdx': {
 *     moduleId: '/content/intro.mdx',
 *     moduleReferencesByIdentifier: {},
 *     componentNames: ['Steps'],
 *     includeSpecifiers: []
 *   }
 * }
 * ```
 *
 * @returns Resolved component graph. See {@link ResolvedComponentGraph}.
 *
 * @throws If the entry module is not found in `capturedModules`
 *   (capture phase did not process the entry file).
 * @throws If a nested include cannot be resolved to a captured module
 *   (missing file, incorrect path, or not included in build).
 */
export const buildResolvedComponentGraph = (
  entryPath: string,
  capturedModules: Record<string, CapturedModule>
): ResolvedComponentGraph => {
  // Setup
  const entryModuleId = normalizePath(entryPath);
  const modules = buildModuleRegistry(capturedModules);

  if (!modules[entryModuleId]) {
    throw new Error(
      `[recmaCapture] ${entryModuleId}: Root module was not captured during compilation.`
    );
  }

  // Phase 1: Discover reachable modules
  const visitedModules = discoverReachableModules(entryModuleId, modules);

  // Phase 2: Collect component names
  const usedComponentNames = collectComponentNames(visitedModules, modules);

  // Phase 3: Build per-boundary requirement map
  const getLocalRequirements = createLocalRequirementsResolver(modules);
  const requiredComponentsByImportIdentifier = buildRequirementMap(
    visitedModules,
    modules,
    getLocalRequirements
  );

  return {
    usedComponentNames,
    requiredComponentsByImportIdentifier
  };
};

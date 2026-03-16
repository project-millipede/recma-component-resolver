import type { Program } from 'estree';
import { is, traverse } from 'estree-toolkit';
import type { Transformer } from 'unified';

import { createComponentResolver } from './jsx-callsite-resolver';
import { isNonEmptyString } from './type-guards';

import {
  containsMdxContentFunction,
  getSourcePath,
  isInsideCreateMdxContent
} from './mdx-scope-utils';
import type { CapturedModule } from './types';

/**
 * Configuration options for the capture transformer.
 *
 * Defines how captured module metadata is emitted for downstream processing.
 */
export type CaptureOptions = {
  /**
   * Callback invoked when a module's metadata has been captured.
   *
   * This is the primary output mechanism - the transformer analyzes the AST
   * and emits the captured data via this callback for storage or further processing.
   *
   * @param payload - The captured metadata for a single MDX module
   */
  onModuleCapture: (payload: CapturedModule) => void;
};

/**
 * Checks if a component is a built-in HTML element (intrinsic).
 *
 * In JSX:
 * - `<div>` → intrinsic (built-in HTML tag)
 * - `<MyComponent>` → NOT intrinsic (custom component)
 *
 * Intrinsic elements start with lowercase or have hyphens.
 * These are skipped during tracking as they are always available.
 *
 * @param name - Component name captured from a JSX runtime callsite.
 * @returns `true` when the name represents an intrinsic element that should be
 * skipped during component tracking.
 */
const isIntrinsicName = (name: string): boolean => /^[a-z]|-/.test(name);

/**
 * Checks whether a captured component name is a compiler/runtime helper rather
 * than an author-facing MDX component.
 *
 * These names can appear in compiled JSX runtime output, but they should not
 * be forwarded through the loadable component registry.
 *
 * @param name - Component name captured from a JSX runtime callsite.
 * @returns `true` when the name is a compiler helper that should be excluded
 * from captured component usage.
 */
const isCompilerHelperComponentName = (name: string): boolean =>
  name === '_Fragment' || name === 'Fragment';

/**
 * Extracts MDX import mappings from a Program AST.
 *
 * Scans all import declarations and returns a map of local variable names
 * to their MDX source paths.
 *
 * Example:
 * ```js
 * import Intro from './intro.mdx';
 * import Api from './api.mdx';
 * ```
 *
 * Returns: `{ Intro: './intro.mdx', Api: './api.mdx' }`
 *
 * @param root - The ESTree Program node to scan
 * @returns Map of import identifier to source path
 */
const getMdxImports = (root: Program): Record<string, string> => {
  const imports: Record<string, string> = {};

  // Step 1: Iterate over all top-level statements
  for (const node of root.body ?? []) {
    // Step 2: Skip non-import statements
    if (!is.importDeclaration(node)) continue;

    // Step 3: Extract the import source path
    const source = node.source?.value;

    // Step 4: Filter for MDX files only (.mdx or .md)
    if (!isNonEmptyString(source) || !/\.mdx?$/.test(source)) continue;

    // Step 5: Extract import specifiers (default, named, or namespace)
    for (const specifier of node.specifiers ?? []) {
      const local = specifier?.local?.name;

      // Step 6: Record valid import identifiers
      if (isNonEmptyString(local)) {
        imports[local] = source;
      }
    }
  }

  return imports;
};

/**
 * Creates a unified transformer that captures component usage metadata.
 *
 * This transformer analyzes the AST to extract:
 * - MDX import identifiers (e.g., `import Intro from './intro.mdx'`)
 * - Component names used within the MDX content
 * - Include specifiers for nested include dependencies
 *
 * The captured data feeds into the rewrite pass for optimized component subset
 * injection.
 *
 * ## How it works
 *
 * 1. Source identification:
 *    Extract the file path from the VFile
 * 2. Import extraction:
 *    Find all MDX imports in the file
 * 3. AST traversal:
 *    Collect component usage from JSX runtime callsites
 * 4. Deduplication:
 *    Maintain ordered, unique lists of components and includes
 * 5. Reporting:
 *    Emit captured module data via callback
 *
 * ## Collected data example
 *
 * For an MDX file like:
 * ```mdx
 * import Intro from './intro.mdx';
 *
 * <Notice />
 * <Intro />
 * ```
 *
 * Captures:
 * ```js
 * {
 *   moduleId: '/content/page.mdx',
 *   moduleReferencesByIdentifier: { Intro: './intro.mdx' },
 *   componentNames: ['Notice'],
 *   includeSpecifiers: ['./intro.mdx']
 * }
 * ```
 *
 * @param options - Configuration with capture callback
 * @returns Unified transformer for ESTree Programs
 */
export const createCaptureTransformer = (
  options: CaptureOptions
): Transformer<Program> => {
  // Step 1: Extract the capture callback from options
  const onModuleCapture = options.onModuleCapture;

  // Step 2: Create a resolver to identify JSX runtime callsites
  const resolveComponentMatch = createComponentResolver();

  // Return the transformer function that processes each file
  return (root, file) => {
    // Step 3: Identify the current file's source path
    const sourcePath = getSourcePath(file);

    // Step 4: Verify the file has MDX content to analyze
    const hasCreateMdxContent = containsMdxContentFunction(root);

    // Step 5: Extract all MDX imports from the file
    const mdxImports = getMdxImports(root);
    const uniqueImportIdentifiers = new Set(Object.keys(mdxImports));

    // Step 6: Initialize tracking structures for deduplication
    const componentNames: Array<string> = [];
    const includeSpecifiers: Array<string> = [];
    const seenComponentNames = new Set<string>();
    const seenIncludeSpecifiers = new Set<string>();

    /**
     * Step 7: Traverse the AST to collect component usage
     *
     * Only processes calls within `_createMdxContent` to focus on the actual
     * rendered output, ignoring helper functions or other code.
     */
    traverse(root, {
      CallExpression(path) {
        if (!path.node) return;

        // Only process calls inside the MDX content function
        if (!isInsideCreateMdxContent(path)) return;

        // Check if this call matches a JSX runtime pattern
        const match = resolveComponentMatch(path);
        if (!match) return;

        const name = match.componentName;

        /**
         * Step 8: Record MDX include edges
         *
         * Linkage policy: If an imported MDX identifier appears anywhere in the
         * rendered tree, record the include edge regardless of branch reachability.
         */
        if (uniqueImportIdentifiers.has(name)) {
          const specifier = mdxImports[name];
          if (specifier && !seenIncludeSpecifiers.has(specifier)) {
            seenIncludeSpecifiers.add(specifier);
            includeSpecifiers.push(specifier);
          }
          return;
        }

        /**
         * Step 9: Track custom component names
         *
         * Skip intrinsic elements (div, span) as they are always available
         * and do not need to be passed to nested MDX includes.
         */
        if (isIntrinsicName(name)) return;
        if (isCompilerHelperComponentName(name)) return;
        if (seenComponentNames.has(name)) return;
        seenComponentNames.add(name);
        componentNames.push(name);
      }
    });

    // Step 10: Validate that MDX content was found
    if (!hasCreateMdxContent) {
      throw new Error(
        `[recmaCapture] ${sourcePath}: Could not find _createMdxContent return tree.`
      );
    }

    // Step 11: Emit the captured module data
    onModuleCapture({
      moduleId: sourcePath,
      moduleReferencesByIdentifier: mdxImports,
      componentNames,
      includeSpecifiers
    });
  };
};

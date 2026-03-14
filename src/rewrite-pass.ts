import type { Program } from 'estree';
import {
  builders,
  is,
  type NodePath,
  traverse,
  type types
} from 'estree-toolkit';
import { valueToEstree } from 'estree-util-value-to-estree';
import type { Transformer } from 'unified';

import { createComponentResolver } from './jsx-callsite-resolver';
import { getSourcePath, isInsideCreateMdxContent } from './mdx-scope-utils';
import type { CapturedModule } from './types';

/**
 * ARCHITECTURAL OVERVIEW: Build-Time AST Generation vs Runtime Execution
 *
 * This module operates entirely at BUILD TIME on ESTree AST nodes. It transforms
 * the compiled output of MDX files to optimize component forwarding at include
 * boundaries. Understanding the build-time vs runtime distinction is crucial:
 *
 * ┌─────────────────────────────────────────────────────────────────────────────┐
 * │                              BUILD TIME                                     │
 * │  (This code runs during the build process, manipulating AST nodes)          │
 * └─────────────────────────────────────────────────────────────────────────────┘
 *
 *   1. CAPTURE PHASE (see capture-pass.ts)
 *      - Analyzes MDX files to find:
 *        * Import identifiers: `import Intro from './intro.mdx'`
 *        * Component names used in each file: `<Steps />`
 *      - Emits: { moduleId → importIdentifier → componentNames[] }
 *
 *   2. REWRITE PHASE (this file)
 *      - Transforms JSX callsites in parent files
 *      - Generates code that passes minimal component subsets to children
 *      - Injects the `__pickMdxComponents` runtime helper if needed
 *
 *   WHY NATIVE Object.assign CANNOT BE USED AT BUILD TIME:
 *
 *   At build time, the available data consists of AST nodes (code representations),
 *   not actual runtime values:
 *
 *   ```js
 *   // Attempting native Object.assign at build time:
 *   const merged = Object.assign({}, existingProps, newProps);
 *   // Result: Attempts to merge AST node objects → produces invalid output
 *
 *   // Correct approach: Generate code that calls Object.assign at runtime
 *   const callExpr = builders.callExpression(
 *     builders.memberExpression(
 *       builders.identifier('Object'),
 *       builders.identifier('assign')
 *     ),
 *     [builders.objectExpression([]), existingProps, newProps]
 *   );
 *   // Generates: Object.assign({}, props, { components: ... })
 *   // This executes at runtime with actual prop values
 *   ```
 *
 *   Pros of AST-based approach:
 *   - Generates executable code that runs with actual runtime values
 *   - Preserves reactivity - props changes trigger re-renders correctly
 *   - Works with any expression type (identifiers, member access, calls)
 *
 *   Cons of AST-based approach:
 *   - More verbose than native operations
 *   - Requires understanding of ESTree node types
 *   - Cannot validate logic at build time (runtime errors possible)
 *
 *   THE __pickMdxComponents RUNTIME HELPER:
 *
 *   Without a helper function, each include callsite would generate verbose
 *   per-component object literals:
 *
 *   ```js
 *   // Without helper (verbose, duplicated at every include):
 *   {
 *     components: {
 *       CodeBlock: source.CodeBlock,
 *       Notice: source.Notice
 *       // Repeated for each required component
 *     }
 *   }
 *   ```
 *
 *   The helper centralizes this logic and keeps generated code compact:
 *
 *   ```js
 *   // With helper (compact, logic reused):
 *   {
 *     components: __pickMdxComponents(source, [
 *       "CodeBlock",
 *       "Notice"
 *     ])
 *   }
 *   ```
 *
 *   Pros of using a runtime helper:
 *   - Significantly smaller bundle size
 *   - Logic centralized in one place (easy to modify)
 *   - Consistent behavior across all include callsites
 *
 *   Cons of using a runtime helper:
 *   - Small runtime overhead (function call + loop)
 *   - Additional dependency injected into output
 *   - Must ensure helper exists (build-time injection required)
 *
 *   The helper executes at RUNTIME (in the browser):
 *
 *   ```js
 *   function __pickMdxComponents(source, names) {
 *     const picked = {};
 *     for (const name of names) {
 *       picked[name] = source && source[name];
 *     }
 *     return picked;
 *   }
 *   ```
 *
 * ┌─────────────────────────────────────────────────────────────────────────────┐
 * │                              RUNTIME                                        │
 * │  (Generated code executes in the browser with actual prop values)           │
 * └─────────────────────────────────────────────────────────────────────────────┘
 *
 *   At runtime, the generated code executes with real component maps:
 *
 *   ```js
 *   // Before transformation (original MDX output):
 *   _jsx(Api, { components: props.components })
 *
 *   // After transformation (with subset injection):
 *   _jsx(Api, Object.assign(
 *     {},
 *     { components: props.components },
 *     {
 *       components: __pickMdxComponents(
 *         props.__mdxRootComponents || props.components,
 *         ["CodeBlock", "Notice"]
 *       ),
 *       __mdxRootComponents: props.__mdxRootComponents || props.components
 *     }
 *   ))
 *   ```
 *
 *   This ensures each nested child module receives only the components it
 *   actually uses, keeping bundle sizes small and hydration efficient.
 *
 *   ───────────────────────────────────────────────────────────────────────────
 *
 *   AST BUILDER TIERS (from simple to complex):
 *
 *   Functions in this file are organized by dependency level. Lower tiers
 *   are pure AST factories with no internal dependencies. Higher tiers compose
 *   lower tiers to create more complex expressions.
 *
 *   See the section comments below for the tier breakdown.
 */

/**
 * Configuration options for the rewrite transformer.
 *
 * Defines the inputs needed to perform optimized component subset injection
 * at include callsites.
 */
export type RewriteOptions = {
  /**
   * Captured metadata for all modules in the build.
   *
   * Maps module IDs to their captured metadata, providing the full context
   * needed to resolve component dependencies across the entire module graph.
   */
  capturedModules: Record<string, CapturedModule>;

  /**
   * Maps parent modules to their child imports' required components.
   *
   * This structure enables "minimal subset forwarding" - instead of passing the
   * entire component map to nested includes, each parent passes only the
   * components actually used by each specific child module.
   *
   * Structure: parentModuleId → childImportIdentifier → componentNames[]
   *
   * Example:
   * ```js
   * // In /content/page.mdx:
   * import Intro from './intro.mdx'
   * import Api from './api.mdx'
   *
   * // Results in this mapping:
   * {
   *   '/content/page.mdx': {
   *     Intro: ['Steps'],
   *     Api: ['CodeBlock', 'Notice']
   *   }
   * }
   * ```
   *
   * In this example:
   * - `/content/page.mdx` is the parent file
   * - `Intro` and `Api` are local import identifiers bound to child modules
   * - The arrays list which components each child actually renders
   *
   * The transformer uses this to generate optimized `Object.assign()` calls that
   * inject only the required component subsets at each include boundary.
   */
  requiredComponentsByImportIdentifier?: Record<
    string,
    Record<string, Array<string>>
  >;
};

// === 0: Constants ===

/**
 * Runtime helper function name for selecting component subsets.
 *
 * At runtime, `__pickMdxComponents(source, names)` creates an object containing
 * only the specified component names from the source map:
 *
 * ```js
 * __pickMdxComponents(
 *   {
 *     Notice: NoticeComponent,
 *     CodeBlock: CodeBlockComponent,
 *     Preview: PreviewComponent
 *   },
 *   ["Notice", "Preview"]
 * )
 * // Returns: { Notice: NoticeComponent, Preview: PreviewComponent }
 * ```
 *
 * This keeps generated code compact by avoiding large per-name object literals
 * at every include callsite. The `__` prefix indicates an internal utility.
 */
const PICK_HELPER_NAME = '__pickMdxComponents';

// === 1: Prop Access Builders ===
// Build expressions to access props.* values

/**
 * Builds an AST expression for `props.components`.
 *
 * This expression reads the component map available at the current MDX boundary.
 *
 * FLOW OF COMPONENTS THROUGH AN INCLUDE BOUNDARY:
 *
 * Step 1 - PARENT HAS FULL MAP (Runtime):
 * The parent MDX module receives or has access to a full component map:
 * ```js
 * props.components = {
 *   Notice: NoticeComponent,
 *   Steps: StepsComponent,
 *   CodeBlock: CodeBlockComponent,
 *   Preview: PreviewComponent
 * }
 * ```
 *
 * Step 2 - TRANSFORMER INTERVENES (Build time):
 * The transformer modifies the parent's JSX callsite to pass a minimal subset
 * instead of the full map, avoiding prop drilling of unused components.
 *
 * This expression (`props.components`) appears in the generated code as the
 * source of "existing props" to preserve during the merge:
 * ```js
 * Object.assign(
 *   {},
 *   { components: props.components },  // <-- Preserves parent's components
 *   {
 *     components: __pickMdxComponents(
 *       props.__mdxRootComponents || props.components,
 *       ["Steps"]  // Only what the child actually needs
 *     )
 *   }
 * )
 * ```
 *
 * Step 3 - CHILD RECEIVES SUBSET (Runtime):
 * The child MDX module receives the filtered map via props.components:
 * ```js
 * props.components = { Steps: StepsComponent }  // Minimal subset
 * ```
 *
 * The child uses this to resolve JSX tags like `<Steps />` at render time.
 *
 * This function builds the AST for reading `props.components` (used in steps 1
 * and 2 as the source, resulting in step 3 for the child).
 *
 * Generated code:
 * ```js
 * props.components
 * ```
 *
 * @see {@link createRootComponentsPropExpr} for the root variant that carries
 * the original map across nested boundaries
 * @returns MemberExpression node representing `props.components`
 */
const createPropsComponentsExpr = (): types.MemberExpression =>
  builders.memberExpression(
    builders.identifier('props'),
    builders.identifier('components'),
    false
  );

/**
 * Builds an AST expression for `props.__mdxRootComponents`.
 *
 * Generated code:
 * ```js
 * props.__mdxRootComponents
 * ```
 *
 * @see {@link createPropsComponentsExpr} for the components variant
 * @see {@link createRootComponentsExpr} which combines both for fallback
 * @returns MemberExpression node representing `props.__mdxRootComponents`
 */
const createRootComponentsPropExpr = (): types.MemberExpression =>
  builders.memberExpression(
    builders.identifier('props'),
    builders.identifier('__mdxRootComponents'),
    false
  );

// === 2: Object Builders ===
// Build object literals and property nodes

/**
 * Builds an AST expression for an empty object literal.
 *
 * Generated code:
 * ```js
 * {}
 * ```
 *
 * @returns ObjectExpression node representing `{}`
 */
const createEmptyObjectExpr = (): types.ObjectExpression =>
  builders.objectExpression([]);

/**
 * Builds an AST property for `{ components: <expr> }`.
 *
 * Note:
 * The 'init' kind creates a regular initialized property.
 *
 * Generated code:
 * ```js
 * { components: <expr> }
 * ```
 *
 * Example (with a call expression):
 * ```js
 * { components: __pickMdxComponents(...) }
 * ```
 *
 * @see {@link createRootComponentsProperty} for the root components variant
 * @param componentsExpr - Expression for the components value
 * @returns Property node with `components` as key
 */
const createComponentsProperty = (
  componentsExpr: types.Expression
): types.Property =>
  builders.property('init', builders.identifier('components'), componentsExpr);

/**
 * Builds an AST property for `{ __mdxRootComponents: <expr> }`.
 *
 * Note:
 * The 'init' kind creates a regular initialized property.
 *
 * Generated code:
 * ```js
 * { __mdxRootComponents: <expr> }
 * ```
 *
 * Example (with a logical expression):
 * ```js
 * { __mdxRootComponents: props.__mdxRootComponents || props.components }
 * ```
 *
 * @see {@link createComponentsProperty} for the components variant
 * @param rootComponentsExpr - Expression for the root components value
 * @returns Property node with `__mdxRootComponents` as key
 */
const createRootComponentsProperty = (
  rootComponentsExpr: types.Expression
): types.Property =>
  builders.property(
    'init',
    builders.identifier('__mdxRootComponents'),
    rootComponentsExpr
  );

/**
 * Builds an AST call expression for `Object.assign(target, ...sources)`.
 *
 * Note:
 * Source expressions are spread into the argument list at build time.
 * The output is static code with a fixed argument count, not dynamic spread.
 *
 * Generated code:
 * ```js
 * Object.assign(target, source1, source2, ...)
 * ```
 *
 * Example (with empty target and two sources):
 * ```js
 * Object.assign({}, existingProps, { components: ..., __mdxRootComponents: ... })
 * ```
 *
 * @see {@link mergeWithComponents} for the high-level merge pattern that uses this
 * @param target - Target object expression
 * @param sources - Source object expressions to merge
 * @returns CallExpression node for the Object.assign call
 */
const createObjectAssignCall = (
  target: types.Expression,
  ...sources: Array<types.Expression>
): types.CallExpression =>
  builders.callExpression(
    builders.memberExpression(
      builders.identifier('Object'),
      builders.identifier('assign'),
      false
    ),
    [target, ...sources]
  );

// === 3: Component Source Expressions ===
// Build the expressions that resolve which components to pass

/**
 * Builds an AST expression for the component source with fallback.
 *
 * Generated code:
 * ```js
 * props.__mdxRootComponents || props.components
 * ```
 *
 * @see {@link createRootComponentsPropExpr} and {@link createPropsComponentsExpr}
 * @returns LogicalExpression node with the fallback chain
 */
const createRootComponentsExpr = (): types.LogicalExpression =>
  builders.logicalExpression(
    '||',
    createRootComponentsPropExpr(),
    createPropsComponentsExpr()
  );

/**
 * Builds a function declaration for the component picker helper.
 *
 * Generated code:
 * ```js
 * function __pickMdxComponents(source, names) {
 *   const picked = {};
 *   for (const name of names) {
 *     picked[name] = source && source[name];
 *   }
 *   return picked;
 * }
 * ```
 *
 * The helper keeps callsite rewrites compact by avoiding large per-name
 * object literals in the AST.
 *
 * @see {@link ensurePickHelper} for the injection logic
 * @see {@link createSelectedComponentsExpr} for the callsite that uses this helper
 * @returns FunctionDeclaration node for the picker helper
 */
const createPickHelperDeclaration = (): types.FunctionDeclaration =>
  builders.functionDeclaration(
    builders.identifier(PICK_HELPER_NAME),
    [builders.identifier('source'), builders.identifier('names')],
    builders.blockStatement([
      // const picked = {};
      builders.variableDeclaration('const', [
        builders.variableDeclarator(
          builders.identifier('picked'),
          createEmptyObjectExpr()
        )
      ]),
      // for (const name of names) { picked[name] = source && source[name]; }
      builders.forOfStatement(
        builders.variableDeclaration('const', [
          builders.variableDeclarator(builders.identifier('name'), null)
        ]),
        builders.identifier('names'),
        builders.blockStatement([
          builders.expressionStatement(
            builders.assignmentExpression(
              '=',
              builders.memberExpression(
                builders.identifier('picked'),
                builders.identifier('name'),
                true
              ),
              builders.logicalExpression(
                '&&',
                builders.identifier('source'),
                builders.memberExpression(
                  builders.identifier('source'),
                  builders.identifier('name'),
                  true
                )
              )
            )
          )
        ]),
        false
      ),
      // return picked;
      builders.returnStatement(builders.identifier('picked'))
    ])
  );

// === 4: Callsite Assembly ===
// Orchestrate the final props merging and helper injection

/**
 * Builds an AST call expression for the component picker helper.
 *
 * Note:
 * The `names` array is converted to a static array literal at build time
 * using `valueToEstree`. Assumes deduplication is done upstream.
 *
 * Generated code:
 * ```js
 * __pickMdxComponents(
 *   props.__mdxRootComponents || props.components,
 *   names
 * )
 * ```
 *
 * Example (with specific component names):
 * ```js
 * __pickMdxComponents(
 *   props.__mdxRootComponents || props.components,
 *   ["CodeBlock", "Notice"]
 * )
 * ```
 *
 * @see {@link createPickHelperDeclaration} for the helper function definition
 * @see {@link ensurePickHelper} for the injection logic
 * @param names - Array of unique component names to pick from the source
 * @returns CallExpression node for the picker helper call
 */
const createSelectedComponentsExpr = (
  names: Array<string>
): types.CallExpression =>
  builders.callExpression(builders.identifier(PICK_HELPER_NAME), [
    createRootComponentsExpr(),
    valueToEstree(names)
  ]);

/**
 * Ensures the `__pickMdxComponents` helper function exists in the program.
 *
 * Checks if the helper is already declared (function, variable, or import).
 * If not present, injects the helper at the top of the program body.
 *
 * Generated code (when not exists):
 * ```js
 * function __pickMdxComponents(source, names) {
 *   const picked = {};
 *   for (const name of names) {
 *     picked[name] = source && source[name];
 *   }
 *   return picked;
 * }
 * ```
 *
 * @see {@link createPickHelperDeclaration} for the helper function AST
 * @see {@link createSelectedComponentsExpr} for the callsite that requires this helper
 * @param root - The ESTree Program node to check and modify
 */
const ensurePickHelper = (root: Program): void => {
  // Check for existing declaration (function, variable, or import)
  const exists = root.body.some(node => {
    // Function declaration: function __pickMdxComponents(...) {...}
    if (
      node.type === 'FunctionDeclaration' &&
      node.id?.type === 'Identifier' &&
      node.id.name === PICK_HELPER_NAME
    ) {
      return true;
    }

    // Variable declaration: const __pickMdxComponents = ...
    if (node.type === 'VariableDeclaration') {
      return node.declarations.some(
        declaration =>
          declaration.id?.type === 'Identifier' &&
          declaration.id.name === PICK_HELPER_NAME
      );
    }

    // Import declaration: import { __pickMdxComponents } from ...
    if (node.type === 'ImportDeclaration') {
      return node.specifiers.some(
        specifier =>
          specifier.local?.type === 'Identifier' &&
          specifier.local.name === PICK_HELPER_NAME
      );
    }

    return false;
  });

  // Helper already exists, nothing to do
  if (exists) return;

  // Inject the helper at the top of the program
  root.body.unshift(createPickHelperDeclaration());
};

/**
 * Merges component props using Object.assign.
 *
 * Note:
 * 1. AST as transportation layer: The ESTree encoding serves as a neutral
 *    intermediate representation that transports the merge operation from
 *    build time to runtime without executing it prematurely.
 * 2. Deferred execution: By constructing `Object.assign` as AST nodes, the
 *    operation remains uncommitted until serialized to JavaScript and executed
 *    in the browser with actual prop values.
 * 3. Prop preservation: The merge pattern preserves all original props while
 *    overriding `components` with the minimal subset and carrying
 *    `__mdxRootComponents` for nested includes.
 * 4. Build-time limitation: See "WHY NATIVE Object.assign CANNOT BE USED AT
 *    BUILD TIME" in the architectural overview for why AST construction is
 *    required instead of native operations.
 *
 * Generated code:
 * ```js
 * Object.assign(
 *   {},
 *   currentProps,
 *   {
 *     components: componentsExpr,
 *     __mdxRootComponents: rootComponentsExpr
 *   }
 * )
 * ```
 *
 * Example (with picker call and fallback expressions):
 * ```js
 * Object.assign(
 *   {},
 *   existingProps,
 *   {
 *     components: __pickMdxComponents(
 *       props.__mdxRootComponents || props.components,
 *       ["CodeBlock", "Notice"]
 *     ),
 *     __mdxRootComponents: props.__mdxRootComponents || props.components
 *   }
 * )
 * ```
 *
 * @see {@link createObjectAssignCall} for the underlying Object.assign builder
 * @see {@link createComponentsProperty} and {@link createRootComponentsProperty}
 * @param currentProps - Existing props expression or null
 * @param componentsExpr - Expression for the components property
 * @param rootComponentsExpr - Expression for the root components property
 * @returns CallExpression for the merged props
 */
const mergeWithComponents = (
  currentProps: types.Expression | null,
  componentsExpr: types.Expression,
  rootComponentsExpr: types.Expression
): types.Expression => {
  const sourceProps = currentProps ?? createEmptyObjectExpr();
  return createObjectAssignCall(
    createEmptyObjectExpr(),
    sourceProps,
    builders.objectExpression([
      createComponentsProperty(componentsExpr),
      createRootComponentsProperty(rootComponentsExpr)
    ])
  );
};

// === 5: Transformer Factory ===

/**
 * Creates a unified transformer that rewrites include callsites for
 * optimized component subset injection.
 *
 * This transformer operates on the ESTree output from MDX compilation and
 * modifies JSX runtime calls within `_createMdxContent` to inject only the
 * components actually used by nested includes, rather than forwarding
 * the entire component map.
 *
 * How it works
 * 1. Preparation:
 *    Loads captured module metadata and child requirements
 * 2. Validation:
 *    Checks if the current file has MDX import identifiers
 * 3. Helper injection:
 *    Ensures `__pickMdxComponents` helper exists in the AST
 * 4. AST traversal:
 *    Finds JSX runtime callsites within `_createMdxContent`
 * 5. Rewrite:
 *    Deduplicates component names, builds subset expression, and merges props
 *
 * Generated code transformation
 *
 * Before (original MDX output):
 * ```js
 * _jsx(Api, { components: props.components })
 * ```
 *
 * After (with subset requirements ["CodeBlock", "Notice"]):
 * ```js
 * _jsx(Api, Object.assign(
 *   {},
 *   { components: props.components },
 *   {
 *     components: __pickMdxComponents(
 *       props.__mdxRootComponents || props.components,
 *       ["CodeBlock", "Notice"]
 *     ),
 *     __mdxRootComponents: props.__mdxRootComponents || props.components
 *   }
 * ))
 * ```
 *
 * After (no specific requirements - forwards full map):
 * ```js
 * _jsx(Api, Object.assign(
 *   {},
 *   { components: props.components },
 *   {
 *     components: props.__mdxRootComponents || props.components,
 *     __mdxRootComponents: props.__mdxRootComponents || props.components
 *   }
 * ))
 * ```
 *
 * @param options - Configuration with captured modules and child requirements
 * @returns Unified transformer for ESTree Programs
 */
export const createRewriteTransformer = (
  options: RewriteOptions
): Transformer<Program> => {
  // Step 1: Load configuration from the capture pass
  const capturedModules = options.capturedModules ?? {};
  const requiredComponentsByImportIdentifier =
    options.requiredComponentsByImportIdentifier ?? {};

  // Step 2: Create a resolver to identify JSX runtime callsites
  const resolveComponentMatch = createComponentResolver();

  // Return the transformer function that processes each file
  return (root, file) => {
    // Step 3: Identify the current file's source path
    const sourcePath = getSourcePath(file);

    // Step 4: Check if this file was captured in the analysis pass
    const module = capturedModules[sourcePath];
    if (!module) return;

    // Step 5: Check if this file has any MDX import identifiers
    const uniqueImportIdentifiers = new Set(
      Object.keys(module.moduleReferencesByIdentifier)
    );
    if (uniqueImportIdentifiers.size === 0) return;

    // Step 6: Get child component requirements for this file
    const childRequiredByImportId =
      requiredComponentsByImportIdentifier[sourcePath] ?? {};

    // Step 7: Inject the helper function if not already present
    ensurePickHelper(root);

    /**
     * Step 8: Traverse the AST to find and rewrite JSX callsites
     *
     * Only processes calls within `_createMdxContent` to avoid modifying
     * unrelated code, and only targets import identifiers defined in this module.
     */
    traverse(root, {
      CallExpression(path) {
        const callNode = path.node;
        if (!callNode) return;

        // Only process calls inside the MDX content function
        if (!isInsideCreateMdxContent(path)) return;

        // Check if this call matches a JSX runtime pattern that can be rewritten
        const match = resolveComponentMatch(
          path as NodePath<types.CallExpression>
        );
        if (!match) return;

        // Only rewrite MDX import identifiers for this module
        const componentName = match.componentName;
        if (!uniqueImportIdentifiers.has(componentName)) return;

        // Get the component names required by this specific include
        const requiredComponentNames = childRequiredByImportId[componentName];

        // Step 9: Deduplicate component names for clean generated code
        const uniqueComponentNames = requiredComponentNames
          ? Array.from(new Set(requiredComponentNames))
          : [];

        /**
         * Step 10: Build the appropriate components expression
         *
         * Core policy:
         * - If specific components the child needs are known, create a minimal
         *   subset using __pickMdxComponents()
         * - Otherwise, forward the full root component map as fallback
         */
        const componentsExpr =
          uniqueComponentNames.length > 0
            ? createSelectedComponentsExpr(uniqueComponentNames)
            : createRootComponentsExpr();

        // Build expression for the root components (always needed)
        const rootComponentsExpr = createRootComponentsExpr();

        // Step 11: Extract existing props if present
        const existingPropsArg = match.propsExpressionPath?.node ?? null;

        // Step 12: Build the merged props expression
        const nextProps = mergeWithComponents(
          existingPropsArg && is.expression(existingPropsArg)
            ? existingPropsArg
            : null,
          componentsExpr,
          rootComponentsExpr
        );

        // Step 13: Replace the props argument in the JSX call
        callNode.arguments[1] = nextProps;
      }
    });
  };
};

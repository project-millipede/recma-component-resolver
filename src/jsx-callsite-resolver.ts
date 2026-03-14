import type { NodePath, types } from 'estree-toolkit';
import { is } from 'estree-toolkit';

import { getJsxRuntimeCallArgs } from './call-utils';
import { isString } from './type-guards';

/**
 * Data extracted from a JSX runtime callsite that matches a renderable component.
 *
 * Matching rules live on `ResolveComponentMatch`. This type only describes the
 * data returned on success.
 */
export type ComponentMatch = {
  /**
   * Statically resolved component name from the JSX runtime call’s first argument.
   *
   * Examples:
   * - `_jsx(Notice, props)`     -> `"Notice"`
   * - `_jsx("Notice", props)`   -> `"Notice"` (rare but valid)
   */
  componentName: string;

  /**
   * NodePath for the props argument expression in the JSX runtime call.
   *
   * This points at the second argument in calls like:
   *   `_jsx(Component, propsExpr)`
   *
   * It is later used as:
   * - the extraction root (decode static values from the props expression), and
   * - the mutation target (apply leaf-only patches back into the same AST subtree).
   */
  propsExpressionPath: NodePath<types.Expression>;
};

/**
 * Resolves a `ComponentMatch` from a CallExpression path.
 *
 * Returns a match only when ALL of these are true:
 * 1. The node is a CallExpression to a supported JSX factory (`jsx`, `jsxs`, `jsxDEV`),
 *    including common local aliases like `_jsx`.
 * 2. The component argument (arg0) exists and a stable name can be resolved statically
 *    (Identifier or string Literal).
 * 3. The props argument (arg1) exists and is an ESTree Expression.
 *
 * Returns `null` when any check fails (the callsite is skipped).
 *
 * Note:
 * A successful match does NOT guarantee props are statically extractable.
 * That is decided later by extraction policy.
 */
export type ResolveComponentMatch = (
  path: NodePath<types.CallExpression>
) => ComponentMatch | null;

/**
 * Attempts to resolve a stable component name from the JSX runtime factory
 * "component" argument.
 *
 * Accepted forms:
 * - `Identifier`
 *   → `Notice`   in `jsx(Notice, props)`
 * - string literal (`Literal` with `value: string`)
 *   → `"Notice"` in `jsx("Notice", props)` (rare but valid)
 *
 * All other node shapes are treated as unsupported (e.g. `UI.Notice`,
 * `getComp()`) and return `null`.
 *
 * @param node
 *   AST node used as the first argument to the JSX runtime factory call.
 * @returns
 *   The component name if it can be resolved statically; otherwise `null`.
 */
export function extractComponentName(node: types.Node | null): string | null {
  if (!node) return null;

  // `jsx(Notice, props)` → Notice
  if (is.identifier(node)) {
    return node.name;
  }

  // `jsx("Notice", props)` → "Notice"
  if (is.literal(node) && isString(node.value)) {
    return node.value;
  }

  // `jsx(_components.h1, props)` → h1
  if (is.memberExpression(node)) {
    if (!node.computed && is.identifier(node.property)) {
      return node.property.name;
    }

    if (
      node.computed &&
      is.literal(node.property) &&
      isString(node.property.value)
    ) {
      return node.property.value;
    }
  }

  return null;
}

export const isRenderableComponentName = (name: string): boolean =>
  /^[A-Z]/.test(name) && !name.startsWith('_');

/**
 * Creates a `ResolveComponentMatch` function.
 *
 * Match criteria
 * --------------
 * 1. JSX runtime call:
 *    - Detect a supported JSX factory callsite and extract argument NodePaths.
 *    - Must yield a component argument (arg0) and a props argument (arg1),
 *      where arg1 is an ESTree Expression.
 *
 * 2. Component name:
 *    - Resolve a stable component name from the component argument.
 *    - Unsupported shapes (e.g. `UI.Card`, `getComp()`) are skipped.
 *
 * 3. Return extracted callsite data for downstream processing.
 */
export function createComponentResolver(): ResolveComponentMatch {
  return (path: NodePath<types.CallExpression>): ComponentMatch | null => {
    // 1. Match JSX runtime call.
    const args = getJsxRuntimeCallArgs(path);
    if (!args) return null;

    // 2. Resolve component name.
    const componentName = extractComponentName(args.componentPath.node);
    if (!componentName) return null;

    return {
      componentName,
      propsExpressionPath: args.propsPath
    };
  };
}

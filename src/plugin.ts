import type { Program } from 'estree';
import type { Plugin } from 'unified';

import { isFunction } from './type-guards';

import { type CaptureOptions, createCaptureTransformer } from './capture-pass';
import { type RewriteOptions, createRewriteTransformer } from './rewrite-pass';
import type { CapturedModule } from './types';

export {
  type ResolvedComponentGraph,
  buildResolvedComponentGraph
} from './resolved-component-graph';

export type { CapturedModule, RewriteOptions };

/**
 * MDX capture/rewrite strategy
 * --------------------------------
 *
 * This plugin implements 4 key design principles across a 3-phase pipeline:
 *
 * 1) Capture phase (`recmaCapture`)
 *    - Reads compiled JSX runtime callsites inside `_createMdxContent`.
 *    - Emits per-module facts only:
 *      - local renderable component names
 *      - rendered MDX include edges (import identifier -> specifier)
 *    - No code mutation in this phase.
 *
 * 2) Derive phase (`buildResolvedComponentGraph`, exported from `resolved-component-graph.ts`)
 *    - Runs outside recma using captured module facts.
 *    - Builds reachable include graph via BFS.
 *    - Builds lookup table: for each parent->child boundary, tracks only the
 *      child's direct component needs (excludes grandchild requirements).
 *
 * 3) Rewrite phase (`recmaRewrite`)
 *    - Rewrites only MDX include callsites in `_createMdxContent`.
 *    - Injects per-include `components` subsets + hidden root carrier
 *      (`__mdxRootComponents`) so deeper nested includes can pick their own
 *      local subset independently.
 *    - Each child picks its subset directly from root, not through parent's
 *      filtered subset—no prop drilling through intermediate layers.
 *
 * Why this is intentionally more complex than "forward everything once":
 *
 * 1) Minimal per-include subsets
 *    Example:
 *      Parent `A.mdx` renders `<B />` and `<C />`.
 *      If `<B />` is rendered, it should receive only what `B.mdx` needs locally,
 *      not C-only requirements.
 *    Benefit:
 *      avoid over-forwarding large component maps to unrelated child modules.
 *
 * 2) No transitive packing at parent boundaries
 *    Example:
 *      Parent `A.mdx` renders `<B />`; `B.mdx` renders `<C />`.
 *      Parent import identifier `B` is NOT computed as:
 *        local(B) + local(C) + local(C descendants)
 *      Instead:
 *        - A -> B receives local(B) only
 *        - B -> C receives local(C) only
 *      with each boundary resolved independently.
 *
 *      Runtime code:
 *        // Non-goal: A->B receives { B, C, D }
 *        // Actual behavior: A->B receives { B }, B->C receives { C }
 *    Benefit:
 *      parent payloads stay stable and small; descendant growth does not
 *      inflate ancestor identifier subsets.
 *
 * 3) Arbitrary nested MDX depth without `@mdx-js/react` context propagation
 *    Example:
 *      A -> B -> C -> D include chains should work even when the current MDX
 *      compile path does not rely on provider context propagation.
 *      Rewrite keeps a hidden root carrier (`__mdxRootComponents`) so each
 *      boundary can pick a local subset from a stable root source.
 *    Benefit:
 *      deterministic nested behavior without coupling to context-based
 *      runtime provider propagation semantics.
 *
 * 4) Root-direct component access (no prop drilling)
 *    Example:
 *      In an A -> B -> C include chain, C receives components directly from
 *      the root carrier (`__mdxRootComponents`), not through B's subset.
 *      Each boundary independently picks its local requirements from the root.
 *    Benefit:
 *      no prop drilling through intermediate layers; parent payloads remain
 *      minimal and stable regardless of descendant depth or requirements.
 *
 * This module provides minimal orchestration. AST transforms are delegated to
 * capture/rewrite modules; graph computation to `resolved-component-graph.ts`.
 *
 * @see {@link ./resolved-component-graph.ts} for graph construction
 * @see {@link ./rewrite-pass.ts} for AST transform details
 */

/**
 * Recma plugin to capture MDX component usage metadata.
 *
 * Scans compiled MDX output (`_createMdxContent`) to extract:
 * - Component names referenced in JSX
 * - Nested MDX include dependencies
 *
 * Requires `onModuleCapture` callback to receive captured metadata.
 *
 * @param options - Capture configuration with required `onModuleCapture`
 * @returns Unified transformer for Program nodes
 */
export const recmaCapture: Plugin<[CaptureOptions], Program> = options => {
  const onModuleCapture = options?.onModuleCapture;

  if (!isFunction(onModuleCapture)) {
    throw new Error(
      '[recmaCapture] Missing required option "onModuleCapture".'
    );
  }

  return createCaptureTransformer(options);
};

/**
 * Recma plugin to rewrite MDX include callsites with optimized component subsets.
 *
 * Transforms JSX callsites to inject:
 * - `components` property with minimal required subset
 * - `__mdxRootComponents` carrier for nested access
 *
 * Requires captured module data from the capture phase.
 *
 * @param options - Rewrite configuration with captured modules and dependency graph
 * @returns Unified transformer for Program nodes
 */
export const recmaRewrite: Plugin<[RewriteOptions], Program> = options => {
  return createRewriteTransformer(options);
};

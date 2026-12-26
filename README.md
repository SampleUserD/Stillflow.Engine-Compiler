# Stillflow Compiler

**Stillflow Compiler** is a deterministic, data-oriented graph compiler with a pluggable target architecture, built around **IDEF0 / Design by Contract** principles for ultra-fast, Virtual DOM-free UI engines.

Instead of relying on imperative AST passes and hidden traversal state, Stillflow models compilation as a sequence of pure, delta-producing transformations over a single typed graph (`GraphStore`), verified by explicit invariants at every stage boundary.

---

## Key Features

* **Zero Shadow State:** All compilation state—IR nodes, lexical scopes, Use-Def edges, 31-bit `dirty_mask` bitfields, and target metadata—is explicitly materialized in a single serializable graph.
* **Two-Tier Contract Verification (`Invariant` & `Specification`):**
  * Local pre-conditions and post-conditions per transformation rule (`Rule`).
  * Global topological and semantic graph invariants (`Specification`) enforced between lowering phases.
* **5-Phase Lowering Pipeline (`module-graph → hir → mir → lir → codegen`):**
  1. `01-module-graph` — Module dependency graph resolution and barrel re-export collapsing (`export *`).
  2. `02-hir` — High-level IR construction, recursion detection, Zero-Copy + Clone component inlining, taint propagation, and prefix-tree bitmask allocation (`ReactivePathTrie`).
  3. `03-mir` — Static subtree baking into `<template>`, `dirty_mask` computation, container exclusivity analysis, and loop strategy selection.
  4. `04-lir` — Plugin-based lowering into register-machine instructions, Lambda Lifting into flat subprograms (`lir.SubProgram`), and `__dirty` bitmask guard grouping (`GuardDirty`).
  5. `05-codegen` — Monomorphic JS code generation per target backend, shortest-path DOM navigation trie synthesis (`NavTrie`: `firstChild/nextSibling` vs. `lastChild/previousSibling`), and expando event dispatchers (`__sf_*`).
* **Automatic Loop Specialization (SoA vs. AoS):**
  * When a `<for>` loop is the exclusive child of its parent container (`IS_EXCLUSIVE`) and its item template is statically bakeable without control-flow barriers, Stillflow synthesizes an **SoA (Structure of Arrays) driver** featuring flat DOM node columns, unrolled `mountBatch` loops, zero-allocation shifts (`copyWithin`), and direct `insertBefore` swaps.
  * When structural dynamics (`<if>` or polymorphic components) are present inside an item, the loop automatically lowers to **AoS (Array of Structures)** mode with isolated instance lifecycles.
* **Specialized Runtime Helper Synthesis (`stillflow:helpers`):** Tracks exact `ForFlags` and `IfFlags` bitmasks used across the project and emits only the required specialized helpers (e.g., `__for_3`, `__if_2`), eliminating megamorphic adapters and redundant runtime branches.
* **Pluggable Target Backends:** The compiler core is completely platform-agnostic—DOM, Canvas, or custom renderers plug in via `MirFeaturePlugin` and `CodegenPlugin`.

---

## Project Architecture

```text
src/
├── core/                        # Core graph engine (IDEF0 / Design by Contract)
│   ├── graph.ts                 # Node/edge types (child, branch, reads, writes, binds_to...) & GraphView / GraphMutator
│   ├── graph-store.ts           # Graph storage with stable NodeIds & transactional deltas (GraphTransaction)
│   ├── invariant.ts             # Composable predicate invariants (and / or / not) with rich diagnostics
│   ├── rule.ts                  # Atomic rewrite rule with input/output invariant enforcement
│   ├── rule-set.ts              # Rule executor supporting 'once' and bounded 'fixpoint' strategies
│   ├── specification.ts         # Graph-level & node-level invariant verifier per IR tier
│   └── pipeline.ts              # Stage orchestrator (CompilerPipeline)
├── phases/
│   ├── 01-module-graph/         # Module resolution & import graph
│   ├── 02-hir/                  # HIR builder, component inliner, taint analysis & ReactivePathTrie
│   ├── 03-mir/                  # Template folding & dirty bitmask computation
│   ├── 04-lir/                  # Pluggable lowering into LIR instructions & registers
│   └── 05-codegen/              # Code generation (NavTrie, SoA/AoS drivers, dom-plugin, emit-helpers)
├── index.ts                     # Unified compileProject() entry point
└── vite-plugin.ts               # Vite plugin with virtual stillflow:helpers module & HMR support
```

---

## Quick Start

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import { stillflowPlugin } from './src/vite-plugin'
import { DEFAULT_DOM_CODEGEN_PLUGINS } from './src/phases/05-codegen/dom-plugin'

export default defineConfig({
  plugins: [
    stillflowPlugin({
      extensions: ['.sf.tsx', '.sf.ts'],
      domCodegenPlugins: DEFAULT_DOM_CODEGEN_PLUGINS,
    }),
  ],
})
```

## Component Example

```tsx
import { collections } from '@stillflow/engine'

$define(root, rows, collections.Flushable.fenwick())

$(
  <table>
    <tbody>
      <for each={rows} as={row}>
        <tr class={row.selected ? 'danger' : ''}>
          <td>{row.id}</td>
          <td><a>{row.label}</a></td>
        </tr>
      </for>
    </tbody>
  </table>
)

```

During compilation, Stillflow automatically:
1. Bakes the static markup `<tr><td></td><td><a></a></td></tr>` into a `<template>`.
2. Computes optimal DOM traversal paths to dynamic slots (NavTrie).
3. Synthesizes an SoA driver with an unrolled mountBatch loop and field-level bitmask patching (`__masks`).
4. Emits a specialized `__for_3` (`IS_SOA | IS_EXCLUSIVE`) helper into `stillflow:helpers` with zero unused branches.

---

Testing

The compiler is verified with Vitest, covering graph invariants, delta transactions, and live DOM execution in jsdom:

```bash
npm test
```

- tests/compiler-pipeline.test.ts — End-to-end tests for the 5-phase pipeline, component inlining, and SoA/AoS loop selection.
- tests/compiler-edge-cases.test.ts — GraphStore transaction coalescing, RuleSet infinite-loop guards, NavTrie shortest-path selection, circular re-exports, and nested branches.
- tests/compiler-runtime.test.ts — Recursive components and live DOM updates in jsdom.
- tests/compiler-production-runtime.test.ts — Full benchmark operation suite (create, partial update, select, swap, remove, replace, clear) running against the production codegen plugins and specialized helpers.
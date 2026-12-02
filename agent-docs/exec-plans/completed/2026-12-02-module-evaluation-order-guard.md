# Module evaluation-order guard

Status: completed

## Incident

#5545 made `legal/consent.ts` import `clinical-records/apple-revocation.ts`,
which closed an import cycle:

```
legal/consent.ts
  → clinical-records/apple-revocation.ts
  → hosted-execution/runtime-owner.ts
  → hosted-onboarding/member-access.ts
  → legal/consent.ts
```

`member-access.ts` reads `HOSTED_HEALTH_DATA_CONSENT_SCOPE` in a top-level
`const`. When a route's imports reached `consent.ts` before the rest of the
loop, `member-access.ts` evaluated first and threw `ReferenceError: Cannot
access 'S' before initialization`. That happened while the route module loaded,
so those routes returned 500 before any handler ran. Which routes broke
depended on bundle order, and each deploy reshuffled it. #5558 fixed it by moving
the runtime-owner transaction helpers into a leaf module.

Nothing in CI could see it:

- Typecheck and lint accept cycles.
- Vitest loads source modules in its own order, so the route tests passed.
  So did #5558's new regression test, even on the broken commit.
- `verify:workspace-package-cycles` only checks cycles between packages, not
  between files inside one package.
- The release browser smoke builds the production Web dist but visits a few
  routes, and those loaded the cycle from the safe end.

## Design

Two independent layers. Each one alone would have failed #5545.

### 1. Static: `pnpm verify:module-cycles` (no build needed)

`scripts/check-module-cycles.ts`, with per-file parsing in
`scripts/module-cycles/parse.ts` and the graph in
`scripts/module-cycles/analyze.ts`:

- Parses every source file in `apps/*` and `packages/*` with `@babel/parser`.
  That is about 3,700 modules. Tests are left out unless runtime code imports
  them; any file that listed code imports joins the graph, so no edge is dropped.
- Resolves each import with the TypeScript module resolver and the importing
  file's own tsconfig, so `@/…` and `@murphai/…` paths resolve the way the
  bundler resolves them. It falls back to the package `exports` map and maps
  `dist` outputs back to `src`. It uses the TypeScript 5 API installed in
  `apps/web`, because the root TypeScript 7 has no JavaScript API.
- Evaluation edges: value imports, side-effect imports, re-exports,
  `export *`, `import x = require()`, and top-level `require()`. Excluded:
  `import type`, `export type`, and `import()` (which runs later).
  `import { type A } from "x"` still loads `x` under `verbatimModuleSyntax`, so
  it stays an edge.
- Tarjan finds every cycle (strongly connected component).
- A hazard is a read, during evaluation, of a binding declared in a module of
  the reader's own cycle. Re-exports through barrels are followed back to the
  declaring module. "During evaluation" covers:
  - top-level initializers and statements, and `export default <expression>`
  - class `extends`, decorators, computed keys, static fields and static blocks
  - immediately invoked functions
  - local functions that top-level code calls, followed transitively
  - instance fields and constructors of local classes that top-level code
    constructs with `new`
  - callbacks passed to `map`, `filter`, `reduce`, `sort`, `Array.from` and
    similar methods, which run before they return
  - tagged templates and destructuring defaults (`const { a = X } = ...`)
  - namespace member reads (`ns.X`), JSX element names (not attribute names) and `typeof`
- A hoisted `function` declaration is initialized before any module in the
  cycle runs, so referencing one is safe; calling it at top level is a hazard,
  because its body can reach the unfinished module.

Policy:

- Hazards: zero tolerance, and they can't be baselined.
- Cycles: the five existing cycles are recorded in
  `scripts/module-cycles/baseline.json`. A new cycle, or one that grows or
  merges with another, fails. When a baseline cycle shrinks or disappears, the
  check fails until the baseline is rewritten
  (`pnpm verify:module-cycles --write-baseline`), so the list only shrinks.
- Coverage: a workspace import that can't be resolved, or a file that can't be
  parsed, fails the check, because either could hide an edge. Git-ignored
  `*.generated` modules are the only exception.

Runs in:

- CI: the "Release build/typecheck (ubuntu)" job, on every pull request and
  main push, right after install (about 15 to 40 seconds).
- Locally: the workspace boundary step of `scripts/workspace-verify.sh`.

Its tests in `scripts/module-cycles/analyze.test.ts` run with
`pnpm test:repo-tools`. They cover the #5545 shape, function-only cycles,
type-only imports, `import()`, local-function and collection-callback
propagation, hoisted functions, class evaluation, barrels, namespaces, JSX,
self-imports and the baseline ratchet.

### 2. Runtime: `pnpm --dir apps/web routes:load-check` (after the build)

`apps/web/scripts/check-route-module-load.ts` runs as the last step of the
`apps/web` production `build` script, after the existing OG runtime check. It
loads the emitted build as cold production instances do, with plain Node and
`NODE_ENV=production`:

1. Every `route.js` and `page.js` under `server/app`, plus `middleware.js`,
   `proxy.js` and `instrumentation.js` when they exist, as the first module in
   a fresh process. For pages it also runs every loader in the segment tree
   (layouts, page, templates, error and not-found boundaries, metadata), which
   is what a first render evaluates.
2. All entries in one process, in sorted, reverse and two fixed shuffled
   orders, because a warm instance keeps whatever earlier routes left in the
   module cache.

The child sets up Next's server environment first, as `next start` and Vercel's
launcher do (`next/dist/server/node-environment` and `require-hook`). For
route handlers it awaits `routeModule.ensureUserland()`, because Next 16.4
loads the handler module lazily before the first request.

Phase 1 doesn't spend a process per entry. Each worker takes a batch of 30
entries and removes every module of the build from `require.cache` before each
entry, so each entry still evaluates its whole graph first. Next's own runtime
in `node_modules` stays loaded, as it does for every route an instance serves.
`--fresh-process` uses one process per entry instead, and on the pre-fix build
both modes found the same 48 failing loads. The batched mode was about 18
times faster.

Any exception while an entry evaluates fails the build, and so does an
unhandled rejection. Failures are grouped by error. In the single-process
orders, only the first failure counts, because later ones cascade from it. The
seeds are fixed, so a failure reproduces locally. The pool is sized by free
memory as well as cores (1.5 GB per worker), because the Vercel standard build
machine has 8 GB. `--web-root <dir>` checks another checkout's build.

Because it is part of `build`, it runs wherever a production Web artifact is
made:

- the release browser smoke job in CI
- the Temporal production admission build
- the Vercel production build itself

A cycle hazard that somehow passes the static layer still can't reach
production.

## Validation

- The static check on the pre-fix tree (3495872728, before #5558) reports
  exactly the outage line, `member-access.ts:90` reading
  `HOSTED_HEALTH_DATA_CONSENT_SCOPE` from `consent.ts`, with the evaluation
  path. On main it passes: 5 cycles, all in the baseline, and 0 hazards.
- The route load check on a production build of the pre-fix tree fails with
  the exact production error, `ReferenceError: Cannot access 'S' before
  initialization`:
  - Phase 1: 47 routes fail when loaded first. Among them are the device-sync
    and connect-source routes that returned 500 in production.
  - Phase 2: only one of the four single-process orders hits it (shuffle seed
    5558). Loading every route in one process mostly hides the bug, which is
    why phase 1 exists.
  - It used about 107 CPU-seconds in total. That's 30 s of wall time when the
    machine was free, with a peak worker memory of 1.2 GB.

## Not covered

- Calls into modules outside the workspace (`node_modules`) are not followed.
  A dependency can't import our modules, so it can't be part of our cycles.
- A hoisted function from a peer that is passed by reference to something that
  calls it during evaluation, other than the collection methods above, is not
  flagged statically. The runtime layer catches it if any route triggers it.
- Lazy `import()` cycles are reported as edges but never fail: they evaluate
  after the importing module finishes.

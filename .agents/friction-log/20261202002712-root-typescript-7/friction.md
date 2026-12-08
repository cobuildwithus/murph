---
title: 'Root TypeScript 7 package has no JavaScript API for repo tools that resolve modules'
severity: 'minor'
issue: 'cobuildwithus/murph#5664'
---

## Expected Behavior

A repo script that needs TypeScript's module resolution (`ts.resolveModuleName` with each file's tsconfig) can `import ts from "typescript"` from the repo root.

## Current Behavior

The root `typescript` dependency is TypeScript 7 (native), which ships no JavaScript compiler API. `require("typescript").resolveModuleName` is undefined at the root, so tools must borrow the TypeScript 5 that `apps/web` installs, via `createRequire(apps/web/package.json)`.

## Possible Solution

Add an explicit root dev dependency alias (for example `typescript-api` pinned to TypeScript 5.9) for tools that need the JS API, so they stop depending on what `apps/web` happens to install.

## Minimal Reproducible Example

From the repo root: `node -e 'console.log(typeof require("typescript").resolveModuleName)'` prints `undefined`; the same command run with `createRequire("apps/web/package.json")` prints `function`.

## Context

Found while building the module evaluation-order guard (`scripts/module-cycles/analyze.ts`, after the 2026-12-02 TDZ outage). The analyzer needs bundler-faithful resolution of `@/` and `@murphai/*` paths, so it loads apps/web's TypeScript 5.

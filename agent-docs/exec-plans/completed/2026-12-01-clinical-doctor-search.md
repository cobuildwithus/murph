# Clinical doctor lookup backend

Status: completed
Created: 2026-12-01
Updated: 2026-12-01

## Outcome and invariants

Recognize clinicians and show the server-owned portal a member can confirm.
Preserve browser v1–v3 exactly, native provider projections, vendor gates,
and all connection authority. No external endpoint becomes trusted. Typing
searches only the public CMS projection; explicit lookup may use context.dev.

## Ownership and design

Web owns a rebuildable public clinician/practice/address index and a shared,
expiring discovery cache. Reuse directory resolution, display/geography helpers,
and the existing atomic encrypted rate limiter. External work is outside DB
transactions. Cache facts contain no member data or raw search snippets.
CMS affiliations use CCNs; an optional facility catalog resolves these offline.
Unresolved evidence never invents a portal. Schema expansion precedes rollout.

## Tasks and proof

1. Add schema, bounded streaming CSV import and deterministic directory matcher.
2. Implement bounded local ranking, safe on-demand fallback and strict contracts.
3. Wire web/native routes; test old clients, empty indexes, nearby names, disabled
   vendors, unsupported offices, cache hits and external failure/privacy paths.
4. Run Prisma validation/generation, focused clinical tests and Web typecheck.
5. Review diff and update the owner spec; leave changes unstaged and uncommitted.

## Product walkthrough

API-only scope: local supported and unsupported clinicians, ambiguous locations,
legacy browser callers, gated vendors, missing API key, timeouts and capped calls.
Results identify a portal and evidence strength without asserting chart coverage.
UI integration and production data ingestion remain outside this task.

## Evidence

Pending implementation and verification.

## Implementation and review

Completed schema expansion, offline streaming import, local ranking, server-owned
portal projection, optional context.dev discovery, strict client parsers and all
four routes. Legacy browser versions retain their exact response shape. Native
provider projection is unchanged. Unsupported clinicians remain visible, and a
full local result window cannot hide a supported fallback result. Current vendor
flags and existing-source hints are resolved after every shared-cache read.

Candidate review found and fixed an alias/facility cross product in the importer.
Names now share location sets. Runtime fallback reuses the compact athena search
index with at most four practice queries instead of expanding every entry.
Shared athena/Oracle hostnames cannot identify a practice, even in a narrowed
candidate list. Complexity reports no functions above the repository threshold.

API walkthrough: Ready for backend review. Synthetic cases cover supported and
unsupported practices, nearby same-name clinicians, disabled vendors, old browser
versions, auth/CSRF boundaries, cache hits, missing configuration, caps, malformed
responses, excessive bytes and timeout recovery. No production migration, CMS
population or live paid lookup was performed. No changelog entry: current clients
do not yet render doctor results; the new browser contract is opt-in.

## Verification results

- `pnpm --dir apps/web prisma:validate`: passed.
- `pnpm --dir apps/web prisma:generate`: generated the client, then failed because
  the sandbox denies the tsx helper's IPC listener (`EPERM`). Equivalent remaining
  steps passed: `pnpm --dir apps/web exec prisma generate` and
  `node --import tsx apps/web/scripts/ensure-prisma-client-link.ts`.
- `pnpm --dir apps/web typecheck`: blocked by the same tsx IPC restriction in
  prerequisite generation. The same preparation and compiler passed directly:
  `TSX_TSCONFIG_PATH=packages/health-commons/tsconfig.json node --import tsx packages/health-commons/src/build.ts`,
  `node --import tsx apps/web/scripts/generate-changelog-fragments.ts`,
  `node --import tsx scripts/ensure-next-route-type-stubs.ts apps/web`, and
  `node scripts/run-typescript.mjs web -p apps/web/tsconfig.json --pretty false`.
- Full focused command below passed 154 tests in 12 files. After the final
  importer/fallback performance changes, the two affected files passed 28 tests.
  One additional athena fallback case was then added; the final fallback file
  passed all 15 tests. The final inventory is 155 cases across those 12 files.
- Real CLI dry run with one synthetic CSV row and the bundled directories passed:
  one imported/unsupported record, no skipped rows, and no database or HTTP calls.
- Prisma's schema-to-schema migration diff confirmed the two tables and all
  indexes; authored SQL additionally enforces JSON byte/count bounds and statuses.
- Direct oxlint, docs drift, complexity review and `git diff --check` passed.
  `pnpm complexity:diff` required the same IPC workaround:
  `node --import tsx scripts/check-cyclomatic-complexity.ts`.
- Privacy review found no source-message names or local home paths in additions.
  The IPC limitation is sandbox-specific and outside Frog's repository-friction
  scope. All work remains unstaged and uncommitted at the requested boundary.

```sh
pnpm exec vitest run --config apps/web/vitest.config.ts --no-coverage apps/web/test/clinical-records-{doctor-import,doctor-search,doctor-context-dev,doctor-routes,provider-directory,provider-directory-import,provider-display,provider-search-route,shared-portal-search,athena-directory,client-contracts,context-dev-logos}.test.ts
pnpm exec vitest run --config apps/web/vitest.config.ts --no-coverage apps/web/test/clinical-records-doctor-import.test.ts apps/web/test/clinical-records-doctor-context-dev.test.ts
pnpm exec vitest run --config apps/web/vitest.config.ts --no-coverage apps/web/test/clinical-records-doctor-context-dev.test.ts
```
Completed: 2026-12-01

# Clinical doctor office requests

Status: completed
Created: 2026-12-01
Updated: 2026-12-01

## Goal

Persist one unsupported-office request per member and office, notify operations
without making email delivery a condition of success, and restore requested state
on subsequent doctor searches and lookups.

## Success criteria

- Both authenticated routes accept bounded closed inputs and return strict receipts.
- Database uniqueness handles duplicate taps and races without duplicate email.
- The existing durable limiter bounds new requests to 15 per member per day.
- CMS/web provenance survives discovery; requested state stays member-scoped.
- Focused tests, all clinical-records tests, Prisma checks, typecheck, complexity
  and documentation drift checks pass or have explicit evidence of a blocker.

## Scope

- Schema and the existing pending doctor-directory migration, request service,
  browser/companion endpoints, contracts, search hydration, tests and owner docs.
- Web UI, deployment, live alerts and final end-to-end proof belong to the parent.

## Constraints

- Preserve parent directory caches and parallel search reads, and exact web v1–v3 responses.
- No external work in transactions. Persist before email; warn without private
  data on absent configuration, delivery errors or delivery-stamp errors.
- Use synthetic fixtures. Do not commit or stage.

## Risks and mitigations

- Duplicate concurrent requests: unique member/office key and return the winning receipt.
- Shared discovery cache leaking member state: versioned public provenance only;
  hydrate requested dates in a separate bounded member query on every read.
- Latency regression: use cached portal selection and hashes; batch up to 20
  unsupported office keys, concurrently with connection hints.

## Tasks

1. Add schema, contracts, identity key, service and routes.
2. Hydrate results and cover success, duplicate, failed email and invalid-input journeys.
3. Update owner docs, run checks, inspect changes and archive this plan.

## Decisions

- Office identity hashes normalized practice/city/state, falling back to the
  displayed doctor name. Different clinicians at one named office share a request.
- Failed alerts leave an unstamped durable request; duplicate taps never retry email.
- No public changelog for this backend handoff; parent owns the completed UI release.

## Verification

- Prisma validation and direct generation plus link helper passed.
- `pnpm --dir apps/web prisma:validate`: passed.
- `pnpm --dir apps/web exec prisma generate` and
  `node --import tsx apps/web/scripts/ensure-prisma-client-link.ts`: passed.
- `pnpm exec vitest run --config apps/web/vitest.config.ts --no-coverage apps/web/test/clinical-records apps/web/test/hosted-onboarding-privacy-foundation-migration.test.ts`:
  32 files passed, six PostgreSQL suites skipped; 795 tests passed, 117 skipped.
  PostgreSQL opt-in (`MURPH_TEST_POSTGRES_CONCURRENCY=1`) was not configured.
- Final affected rerun:
  `pnpm exec vitest run --config apps/web/vitest.config.ts --no-coverage apps/web/test/clinical-records-doctor-office-requests.test.ts apps/web/test/clinical-records-doctor-search.test.ts apps/web/test/clinical-records-doctor-routes.test.ts`:
  three files and 105 tests passed, including final hostname and contract checks.
- `node scripts/run-typescript.mjs web -p apps/web/tsconfig.json --pretty false`:
  passed after the final TypeScript edits.
- Focused `pnpm exec oxlint` from `apps/web` over the request routes, doctor
  modules/contracts, alert config and changed tests: passed with no warnings.
- `node --import tsx scripts/check-cyclomatic-complexity.ts`: failed only in
  pre-existing parent optimizations, preserved as requested:
  `athena-directory.ts` / `matchOrganization` (32), and
  `provider-directory.ts` / `rankFacilities` (27), `scoreDirectoryEntry` (28).
  Every Pass 2 source file passes the threshold of 20. Parent owns these
  optimization changes and their final review.
- `pnpm docs:drift` and `git diff --check`: passed.
- Parent review: request persistence, exact response shapes, isolation of member
  hydration, email transaction boundary, unknown-key rejection, public URL
  validation, opaque-ID-only alerts, migration uniqueness/cascade and preservation
  of cached directory lookups inspected. New files scanned for local-path leakage.
- Product journeys: backend Ready for first request, duplicate, email unavailable,
  rate-limited, malformed request and repeat search. Parent owns rendered Web UI
  and final end-to-end verification. No live email sent or database migration applied.
- All changes remain unstaged and uncommitted, as requested.
Completed: 2026-12-01

# Member data privacy hardening

This review followed private data through Web responses, companion account
changes, hosted Worker egress, device integrations and operational diagnostics.
The evidence came from repository source, local tests and synthetic records.

## Changes

- Restrict shared image optimization to shipped public assets. Keep the
  calendar auto-download receipt as an event digest in browser session storage.
- Stop provider redirects on the reviewed SDK, messaging and file transports.
  Disable automatic Worker spans that can record credentials in URLs and email
  addresses. Keep structured application diagnostics available.
- Limit device callback and webhook warnings to fixed classifications. Omit
  member identity from alert emails, discard body-bearing JSON parser causes
  and omit database error details from the growth dashboard failure log.
- Check the initiating native session and consent again after wearable SDK
  token issuance. Serialize push address registration across accounts, and
  suppress delivery to ambiguous destinations. The expand migration supports
  the ownership lookup. After older Web writers drain, the contract migration
  clears conflicting enrollments and enforces uniqueness.
- Update affected production dependencies under the existing supply-chain
  policy. Apply overrides only to the relevant package versions or consumers.

## Verification and limits

Focused local tests exercise provider destination selection, Worker WebSockets,
telemetry configuration, error privacy, public assets, calendar receipts and
native authorization. PostgreSQL tests exercise concurrent registrations, stale
session rejection, delivery after an account switch and the actual migration
on synthetic duplicates. Private media and snapshot reads sampled during the
review checked the bound member. Native app storage lives in other repositories.

The production dependency audit reported zero high or critical findings after
the updates. Four moderate findings remain in workflow tooling that uses
glob patterns. The full audit reports 14 high findings in developer tooling.
Thirteen are in the archive reader consumed by Repomix and one is in the
Worker test harness configuration parser. Their consumers need compatibility
work for the patched major versions. The frozen install, dependency policy,
registry integrity checks, Prisma validation and Web stylesheet build passed.

The incremental workspace build and affected Web, Worker and package
typechecks passed. The broader push and game run passed 415 of 416 tests.
The unrelated Home projection test in `game-groups-postgres.test.ts` exhausted
its 60-second budget while inserting 182,500 game entries, including on an
isolated retry. The projection assertions remain unverified locally. The
focused push, migration and concurrent account-switch assertions passed.

Release the Web and Worker changes through their normal deployment paths.
A rollout changes future processing. Previously delivered messages, retained
telemetry, downloaded images and prior browser sessions have separate lifetimes.
Status: completed
Updated: 2026-12-02
Completed: 2026-12-02

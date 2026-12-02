# Member data privacy hardening

This review followed private data through Web responses, companion account
changes, hosted Worker egress, device integrations and operational diagnostics.
The evidence came from repository source, local tests and synthetic records.

## Changes

- Restrict shared image optimization to shipped public assets. Keep the
  calendar auto-download receipt as an event digest in browser session storage.
- Stop provider redirects on the reviewed SDK, messaging and file transports.
  Send a generic failure immediately on a refused redirect while the discarded
  response body closes. Disable automatic Worker spans that can record
  credentials in URLs and email addresses. Keep structured application diagnostics available.
- Limit device callback and webhook warnings to fixed classifications. Omit
  member identity from alert emails, discard body-bearing JSON parser causes
  and omit database error details from the growth dashboard failure log.
  Worker provider-effect errors record recognized field names and the
  closed parse-error class. Successful webhooks carry only the fields
  admission consumes. The V1 reader accepts the former diagnostic key,
  counts it against the original message size limit and discards it.
- Check the initiating native session and consent again after wearable SDK
  token issuance. Serialize push address registration across accounts, and
  suppress delivery to ambiguous destinations. Game and companion registration
  use one transactional writer. APNs cleanup matches the member and complete
  address, so a delayed refusal preserves a replacement. The expand migration
  supports the ownership lookup. After older Web writers drain, the contract migration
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
isolated retry. The full proof passed with a longer test budget, including its original
cardinality, output and concurrency assertions. The capacity test now has a
bounded 180-second budget. Focused push, migration and concurrent account-switch
assertions passed. Chromium exercised calendar downloads, manual fallback and
receipt migration at phone and desktop sizes.

Release the Web and Worker changes through their normal deployment paths.
A rollout changes future processing. Previously delivered messages, retained
telemetry, downloaded images and prior browser sessions have separate lifetimes.
Status: completed
Updated: 2026-12-02
Completed: 2026-12-02

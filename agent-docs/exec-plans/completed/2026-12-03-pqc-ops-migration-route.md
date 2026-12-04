# Hosted Ops post-quantum migration

Status: completed
Created: 2026-12-03

## Outcome

Added an allowlisted Ops route and an authenticated browser-session CLI. The status read projects public configuration metadata and groups PostgreSQL envelope and recipient counts in one repeatable-read snapshot. Operators can run one migration page, resume from an envelope cursor or drain a bounded number of pages.

Provisioning and historical rewraps share the recipient policy. Each rewrap verifies the original signature and KMS context, rebuilds the recipient wraps, verifies the active signature and wipes the plaintext before taking database locks. The member lock precedes the domain lock. Matching status and signed JSON admit the envelope and audit writes in the same transaction.

## Verification

- All 142 focused tests passed across seven suites. The route and CLI tests exercised allowlist and origin enforcement, closed input and output schemas, cursor handling and page limits.
- The database suites used PostgreSQL through PGlite's in-process wire protocol with the repository's envelope migrations and local test keys. The sandbox denied shared memory for a standalone PostgreSQL server. The suites checked the readiness transition, old root bytes under each new recipient, preserved decrypt-only state, lock order, both CAS predicates, environment binding, signature failures and plaintext cleanup.
- The hosted Web typecheck and complexity check passed. The latter found zero functions above its threshold. Their TypeScript entrypoints used the Node tsx loader because the sandbox denied CLI IPC listeners.
- Documentation drift and gardening checks passed. Operator commands and runtime-history limitations are documented in the hosted Web README. This internal Ops change has no member-facing changelog entry.
Updated: 2026-12-03
Completed: 2026-12-03

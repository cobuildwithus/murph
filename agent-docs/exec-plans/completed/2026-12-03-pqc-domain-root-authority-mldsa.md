# Migrate domain-root authority to ML-DSA-65

Deploy the dual-algorithm database constraint and Web and Worker verification before switching the active authority key. Derive signing mode from the configured public key. Keep APNs on its existing digest-signing path.

Re-sign existing envelopes in bounded ID order. Verify the old and new signatures outside the transaction, then compare the stored envelope and timestamp and write the audit entry atomically. Resume a partial run by cursor and repeat the sweep after concurrent changes.

Validate the forward migration, Node and workerd verification, provider checksums, local key persistence, and backfill conflicts. Run focused tests, affected typechecks, and the complexity check.

## Verification

Node 24 and native workerd verified ML-DSA-65 envelopes. The focused runtime-state, Web, Cloudflare and hosted-local suites passed, along with affected typechecks, the runtime-state package build and the complexity guard.

A fresh embedded PostgreSQL 17 database applied the full migration history. A separate database exercise confirmed that concurrent changes skip the audit, a resumed sweep preserves each envelope body, and repeated sweeps are idempotent. The CAS compares the database timestamp as timezone-free text. The migration history and predeploy compatibility guards passed.

The managed shell blocked local database connections and test listeners. The database checks used PGlite, the Worker test ran through the native workerd test handler, and TypeScript verification scripts used the tsx loader directly where its CLI required a listening socket.
Status: completed
Updated: 2026-12-03
Completed: 2026-12-03

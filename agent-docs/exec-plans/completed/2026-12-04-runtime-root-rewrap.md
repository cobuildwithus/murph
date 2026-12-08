# Rewrap decrypt-only runtime roots

Keep historical runtime root bytes in the Worker while migrating a single legacy
automation wrap to the active ML-KEM recipient. Web owns eligibility, signature
verification and the final compare-and-swap. PostgreSQL owns envelope status.

1. Correct the binding admission key echo and ship the Settings export marker.
2. Bind the source digest, recipient pair and expiring capability to a locally
   checked wrap and signed receipt. Verify the receipt before Web signs.
3. Reuse the member-first domain lock and atomic audit write. Expose the
   bounded sweep through the existing Ops route and CLI.
4. Exercise rotation, compatibility, cryptographic continuity, rejection paths
   and concurrent writes. Run scoped package checks and repository guards.

## Verification

The native workerd round trip recovered the original 32 bytes and verified the
ML-DSA receipt. Node tests exercised the complete OIDC route, secondary binding
key, export marker and zeroization on a failed self-check. Prisma executed all
11 migration tests against embedded PostgreSQL 17.5 through an in-memory wire
connection. Tampered receipts and wraps stopped before KMS. Changed status or
envelope bytes produced conflicts and only the successful replacement audited.

The control package, Worker and Web typechecks passed. The socket-restricted
test environment used the tsx Node loader for script entrypoints and workerd's
native test command for the Worker runtime proof.
Status: completed
Updated: 2026-12-04
Completed: 2026-12-04

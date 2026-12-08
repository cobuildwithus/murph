# Retire classical hosted crypto

Status: completed

- Require ML-DSA-65 for callbacks and domain-root authority signatures, including local development and standby keyrings.
- Require ML-KEM-768 for automation, TEE and recovery recipients, queue transport and checkpoint requests. Exercise rotations between two ML-KEM key IDs.
- Enforce the database constraint on readable generations and preserve retired audit signatures.
- Restrict v1 browser sessions to the explicitly marked Settings export after passkey verification. Preserve provider-owned APNs and OIDC algorithms.

Production promotion depends on the four rotations, backfill, Queue and DLQ drain, and Web reader deployment in the [cutover procedure](../../SECURITY.md#hosted-crypto-cutover).

Updated: 2026-12-03
Completed: 2026-12-03

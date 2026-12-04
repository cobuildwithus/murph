# ML-KEM domain-root recipients

Status: completed

Use native ML-KEM-768 for configured AKP recipients on the existing signed envelope schema. Keep legacy recipient keys available by ID during rotation. Browser session keys have a separate contract.

1. Validate recipient material at configuration boundaries and challenge standby keypairs with their configured algorithm.
2. Route provisioning, Worker decryption and the device-webhook transport through the shared recipient implementation. Generate ML-KEM keys for fresh local state.
3. Rotate active ingress and runtime roots with fresh material. Verify the prior envelope and sign the replacement before taking the domain authority lock. Compare and swap the active row, write the replacement and audit in the same transaction.
4. Exercise both algorithms, invalid inputs, rotation conflicts and local state reuse. Run the affected typechecks, workerd test and complexity check.

## Verification

- The focused Web, Worker, runtime-state, device-webhook and local harness suites passed 354 tests. All five affected TypeScript projects and the complexity diff passed.
- The checked-in Worker test passed inside native workerd for active ML-KEM-768 and standby P-256 envelopes. The standalone test runner ran the same test body because the Vitest pool requires a loopback socket.
- An in-memory PostgreSQL check using the envelope migrations confirmed stale-row CAS handling, transaction rollback on audit failure, generation linkage and historical ingress decryption.
- Node 24 caps native HKDF info at 1024 bytes. The implementation uses WebCrypto HMAC for RFC 5869 extract and the single SHA-256 expand block. An independent recipient test checks the full canonical transcript and AES-GCM authentication.
Updated: 2026-12-03
Completed: 2026-12-03

# Checkpoint recovery envelope v2

## Scope and decisions

The Node recovery scripts accept only v2 envelopes sealed to the dedicated
ML-KEM-768 key. The protected job uses its P-256 automation key for runtime
root access. Request expiry, schema validation and the protected execution
boundary apply before any recovery work.

The protected workflow checks out `main` directly and maps step environment
variables explicitly. Before merging the reader, provision the protected
`HOSTED_CRYPTO_CHECKPOINT_RECOVERY_PRIVATE_KEY` secret and land its step env
mapping in the private deployment workflow. The existing `main` safely ignores
the extra variable. Merging the reader first makes `describe-key` and all
recovery modes fail closed. After the rollout, operators use the v2 descriptor
from `describe-key` to re-seal pending v1 requests.

Use a single base64url frame with fixed-width fields and one serialized length
limit at both ends. Bind the schema, recipient fingerprint, version, suite and
KEM ciphertext to the key derivation and the authentication tag. Wipe working
buffers on errors and success.

## Verification

Exercise both request schemas, all authenticated fields, invalid keys, v1
rejection, size boundaries and the assessment, inspection and publication paths.
Measure 12-item requests with maximum-width fields. Run the Cloudflare
typecheck, complexity report, docs checks and whitespace check.

## Results

All 84 checkpoint recovery and mailbox inspection tests passed on Node 24.22.1.
The original P-256 writer and reader round-tripped the synthetic v1 fixture at
the test clock. The v2 reader rejects it with `invalid_recovery_request` even
when given its original recipient key.

With twelve maximum-width selectors and standard ISO timestamps, printable
ASCII, three-byte UTF-8, and six-byte JSON escapes produced 7,009, 7,691,
and 8,715 characters respectively. A valid 10,239-character frame opened.
Sealing and opening both rejected the next possible size of 10,241 characters.

The Cloudflare typecheck and complexity analysis passed. The sandbox blocks
the tsx CLI's IPC socket, so the checks ran their TypeScript entrypoints with
the Node tsx loader. The complexity report found zero functions above 20 in
the changed production files. The docs drift, docs gardening and whitespace
checks passed.
Status: completed
Updated: 2026-12-03
Completed: 2026-12-03

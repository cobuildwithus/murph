# First age estimate text

Status: completed
Created: 2026-11-29
Updated: 2026-11-29

## Goal and success criteria

A member who leaves setup while their age is building can close the app and receive one private text when their first estimate becomes available.

## Scope and constraints

Work in the Web read, control database and existing proactive delivery owners. Preserve the Health You response, existing model semantics, authenticated reads, private routes, message policy and deploy compatibility. Leave the native renderer and scoring engine with their respective owners.

## Tasks and decisions

1. Enroll pending private You reads, including the empty view before the first replica. Use a member-keyed durable control record and a bounded scheduled retry so the member can close the app. Baseline already-ready members silently.
2. Reuse the current authority-checked computation and conditional cache publication. It resolves all accepted input types against the same published data as the age card. Recheck unresolved members on a timer and preserve retry state through transient errors or quiet hours.
3. Queue deterministic short copy through the normal direct assistant notification mailbox, with a member-stable delivery key and an atomic one-time handoff. Keep numbers in the encrypted message or existing view. Reuse current outbound gates. Verify what the provider boundary guarantees for retries.
4. Use the existing iOS connection and records state for setup progress. Keep source-status queries out of the Health read.
5. Run the cron every five minutes. Poll a member every five minutes on day one and hourly afterward. Retire unresolved notices at fourteen days. Preserve the daytime handoff for an estimate that is already ready.

## Risks and mitigations

- A refresh driven only by a foreground read misses the main journey. Exercise background evaluation through its scheduled entry point.
- Reading a stale replica can wake a container on the foreground path. The sweep only reads published data. A missing replica leaves the notice pending until its enrollment deadline.
- Old readers and workers can coexist during rollout. Apply additive storage first and use an existing supported exact-text notification shape. Verify route and delivery authority before handoff.

## Plan review and verification

Mountain rejected the requested architecture review before submission with REVIEW_GPT_RATE_LIMITED. No findings were available to accept or reject. Proceed with focused implementation proof.

## Implementation outcome

The private You read enrolls a member before the first usable replica and silently baselines a previously ready cache. A bounded cron evaluates the same publication, game evidence and sealed view as the card. Lifetime retirement and the encrypted exact-text mailbox append commit together. The existing direct channel handles delivery with a stable idempotency key. Both enqueue and final provider entry enforce the daytime window.

Wearable imports and clinical records syncs run as checkpointed system work. The runtime compares the canonical source hash and publishes a new browser vault reference when it changes. Lab reports arrive through the member's chat. Filing their results changes the event ledger and requests post-checkpoint publication. Web stores the published reference on the workspace. These paths already run on import, so the sweep needs no periodic refresh wake or additional state.

## Verification

- The PostgreSQL journey starts with no replica, computes a building view, then publishes qualifying lab evidence while the app is closed. Overnight delivery waits until daytime across the enrollment deadline. A blocked destination defers. Three overlapping eligible sweeps produce one encrypted mailbox item even when the post-commit wake signal fails.
- A missing replica exercises the five-minute and hourly retry intervals in PostgreSQL. At fourteen days the notice retires, and subsequent sweeps skip it. Neither polling nor retirement sends a refresh request or mailbox signal.
- Runtime tests exercise the bound private Linq route with synthetic provider dispatch, daytime delivery, overnight deferral and model-free execution. Shared time-window tests cover missing zones and the spring transition.
- Verified package builds, Web, hosted-execution and assistant-runtime typechecks, the dependency boundary, privacy inventory, cron registration and the complexity guard. Production handset delivery requires rollout.
Completed: 2026-11-29

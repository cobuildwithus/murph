# Age readiness text and setup source status

Status: completed
Created: 2026-11-29
Updated: 2026-11-29

## Goal and success criteria

A member who leaves setup while their age is building can close the app and receive one private text when their first estimate becomes available. The private Health You response identifies each connected source and whether data is still arriving.

## Scope and constraints

Work in the Web read, control database and existing proactive delivery owners. Preserve optional response fields, existing model semantics, authenticated reads, private routes, message policy and deploy compatibility. Leave the native renderer and scoring engine with their respective owners.

## Tasks and decisions

1. Enroll pending private You reads, including the empty view before the first replica. Use a member-keyed durable control record and a bounded scheduled retry so the member can close the app. Baseline already-ready members silently.
2. Reuse the current authority-checked computation and conditional cache publication. It resolves all accepted input types against the same published data as the age card. Recheck unresolved members on a timer and preserve retry state through transient errors or quiet hours.
3. Queue deterministic short copy through the normal direct assistant notification mailbox, with a member-stable delivery key and an atomic one-time handoff. Keep numbers in the encrypted message or existing view. Reuse current outbound gates. Verify what the provider boundary guarantees for retries.
4. Extend GET /api/game/v1/health/you with optional ageSources rows carrying kind, displayName and state. Derive names and state from member-scoped source lifecycle and clinical grants. Prefer source-specific landing evidence. Allow up to one hour for the first wearable data and recover when late data arrives.
5. Prove pending to ready with the app closed, competing checks, silent legacy members, deferrals and opt-outs, multiple providers and records sources, timeout recovery, and the optional wire shape. Run focused tests, package typecheck, complexity and PR checks. Stop at an open PR.

## Risks and mitigations

- A refresh driven only by a foreground read misses the main journey. Exercise background evaluation through its scheduled entry point.
- A provider webhook and import completion mean different things. Inspect the stored source-level evidence and document the precise rule.
- Old readers and workers can coexist during rollout. Apply additive storage first and use an existing supported exact-text notification shape. Verify route and delivery authority before handoff.

## Plan review and verification

Mountain rejected the requested architecture review before submission with REVIEW_GPT_RATE_LIMITED. No findings were available to accept or reject. Proceed with focused implementation proof.

## Implementation outcome

The private You read enrolls a member before the first usable replica and silently baselines a previously ready cache. A bounded cron evaluates the same publication, game evidence and sealed view as the card. Lifetime retirement and the encrypted exact-text mailbox append commit together. The existing direct channel handles delivery with a stable idempotency key. Both enqueue and final provider entry enforce the daytime window.

The optional ageSources field uses member-scoped connection rows. A historical webhook on its own leaves the wearable arriving during the first hour. A canonical sleep import qualifies immediately. After one hour a source-specific data receipt qualifies, and an empty connection needs attention. Clinical rows use the stored organization name and terminal sync timestamp. The current native app can ignore the field until its renderer ships.

## Verification

- The PostgreSQL journey starts with no replica, computes a building view, then publishes qualifying lab evidence while the app is closed. Overnight delivery and a blocked destination defer. Three overlapping eligible sweeps produce one encrypted mailbox item even when the post-commit wake signal fails.
- A second database journey verifies the organization's name and changes in sleep and records status. The contract accepts older responses and rejects unknown states.
- Runtime tests exercise the bound private Linq route with synthetic provider dispatch, daytime delivery, overnight deferral and model-free execution. Shared time-window tests cover missing zones and the spring transition.
- Verified package builds, Web, hosted-execution and assistant-runtime typechecks, the dependency boundary, privacy inventory, cron registration and the complexity guard. Production handset delivery and native rendering require rollout.
Completed: 2026-11-29

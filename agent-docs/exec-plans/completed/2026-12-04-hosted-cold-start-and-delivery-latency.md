# Reduce hosted cold-start and reply delivery latency

## Goal

Minimize both end-to-end hosted latency legs without weakening any security, ownership, or mixed-version deployment invariant:
1. **Path A (message intake to provider start)**: reduce avoidable Web ingress, Cloudflare start coordination, OpenAI handshake timeout exposure, and post-restore container preparation overhead.
2. **Path B (provider finish to Linq reply acceptance)**: eliminate the worst post-model bottlenecks in the Linq engagement check, KMS lock contention, typing teardown blocking, local transcript/diagnostic persistence, and pre-delivery wake projections.

## Non-Negotiable Constraints

- Keep GCM + dual SHA-256 verification strictly ahead of archive extraction.
- Keep live Web image-generation access enforcement per OpenAI WebSocket handshake without calling upstream OpenAI on denied/unavailable access.
- Keep `prepare_launch` inside `RunnerContainer.startSupervisedInvocation` immediately before durable receipt registration.
- Keep `owner_accepted` synchronous and preserve all Postgres ownership / retirement / preemption invariants.
- Keep all wire/RPC changes backward-compatible for mixed-version Web/Worker/DO/container rollouts.
- Preserve typing start timing (`RELIABILITY.md` contract) and exact first-turn ownership / send-time fences.

## Planned Changes

### Track 1 — Path B (Provider Finish to Reply Delivered)
1. **Web Linq engagement exact-ID-first lookup & KMS prewarm** (`apps/web/src/lib/hosted-onboarding/linq-egress-engagement.ts`, `apps/web/app/api/internal/hosted-runtime/linq-egress/engagement/route.ts`):
   - Prewarm the member's `ingress` domain root inside a request-scoped `runWithHostedDomainRootUnwrapCache` before opening the locked `prisma.$transaction`, keeping GCP KMS calls outside DB locks.
   - In `readMatchingPersistedHostedLinqInbound`, query exact member-scoped live `answeredMailboxItemIds` + their sidecar payloads first; only fall back to the bounded 100-row recent scan on miss.
2. **Web + Runner fast-path turn-commit probe** (`apps/web/app/api/internal/hosted-runtime/linq-egress/engagement/route.ts`, `packages/assistant-runtime/src/hosted-runtime/platform.ts`, `linq-delivery-context.ts`, `callbacks.ts`, `channel-activity.ts`, `workspace-assistant-phase.ts`, `mailbox-conversation-import.ts`):
   - Support an explicit optional `turnCommitProbe?: true` discriminator on direct iMessage turn-commit probes (keeping `deliveryPurpose` omitted so older Web retains exact held-plus-later-message semantics, and leaving scheduled route resolution untouched).
   - When `turnCommitProbe === true` (strictly validated shape), skip send-only policy (game/recap/group-move pre-reads, line health, Ask completion, proactivity pause, dispatch claim) while retaining signed auth, chat/route locks, exact inbound/route proof, and instant-first-turn disposition/CAS.
   - Carry trusted `mailboxItemId` on `HostedAssistantLinqDeliveryContext` and pass `answeredMailboxItemIds` on both the turn-commit probe and typing coverage check; parallelize multi-context commit probes with `Promise.all`.
3. **Typing teardown & post-model handoff** (`packages/assistant-engine/src/assistant/local-service.ts`, `execution-context.ts`, `turn-finalizer.ts`, `runtime-state-service.ts`, `store.ts`, `delivery-service.ts`, `packages/assistant-runtime/src/hosted-runtime/workspace-runner.ts`, `workspace-assistant-phase.ts`):
   - Never block `local-service.ts` `finally` awaiting `stopAssistantChannelTypingIndicator` when delivery supersedes typing (tracking the background cleanup through `scheduleBestEffortDiagnostic` while keeping late-start, failure, abort, and no-reply cleanup intact).
   - Combine ordered transcript appends in `persistAssistantTurnAndSession`, avoid reading/parsing the full transcript inside `appendAssistantTranscriptEntries` when entry refs are not needed, and use a bounded 128 KiB tail read (`listTail`) with full-list fallback in `walkCompletedTurnBookmark`.
   - Move best-effort terminal delivery diagnostics off the `queue-only` foreground reply critical path via `scheduleBestEffortDiagnostic` (preserving local/immediate behavior and owned settling before teardown/checkpoint).

### Track 2 — Path A (Message Intake to Provider Start)
4. **Web ingress & claim enrichment** (`apps/web/src/lib/hosted-onboarding/linq-instant-first-turn.ts`, `apps/web/src/lib/hosted-execution/direct-runtime-wake.ts`, `apps/web/src/lib/hosted-execution/runtime-owner-control.ts`):
   - In `abandonHostedLinqInstantFirstTurn`, when `expectedAttemptedAt === null`, perform a lockless `findUnique` check before opening the chat-locked transaction when no instant-first-turn row exists.
   - Prewarm the shared deduplicated OIDC bearer token cache concurrently with the bounded advisory owner lookup in `direct-runtime-wake.ts` without expanding `CloudflareHostedControlClient`'s public key set.
   - In `readClaimStartInputsBestEffort`, retain an already-completed `workspaceRead` at the 1s enrichment deadline even if `runtimeCryptoContext` is still pending (preserving provisioned/byte-cap checks).
5. **Cloudflare Worker + RunnerContainer DO** (`apps/cloudflare/src/runner-container.ts`, `standby-runner-contract.ts`, `runtime-processing.ts`, `runner-egress-intercept.ts`, `worker/standby-runner-coordinator-durable-object.ts`):
   - Add composite `bindAndEnsureReadyForProcessing` RPC on `RunnerContainer` (one `withLifecycleLock`, preserving wall-clock deadline before lock, retirement cancellation, immutable binding proof, and typed bind/readiness outcomes for in-place recovery), keeping `bindStandbySlot` and `ensureReadyForProcessing` intact and falling back cleanly on RPC-unavailable/older mocks.
   - Cap the WebSocket `GET /v1/responses` image-generation access check timeout (`Math.min(webControlTimeoutMs, 5_000)`) so a stalled Web callback falls back to HTTPS promptly without weakening the no-upstream-on-denial invariant.
   - Pass `{ locationHint: HOSTED_STANDBY_LOCATION_HINT }` on first lookup of unified `RUNNER_CONTAINER` / `NEXT_RUNNER_CONTAINER` standby slots (keeping global naming/eligibility).
6. **Container post-restore JS setup** (`packages/assistant-runtime/src/hosted-runtime.ts`, `context.ts`, `pending-input-index.ts`, `mailbox-conversation-import.ts`, `packages/assistant-engine/src/assistant/follow-ups.ts`, `packages/query/src/automation.ts`):
   - Thread already-resolved bootstrap/default-target into the initial foreground pass (refreshing on config change, promotion, or replay).
   - Pass known image-completion classification into `enqueueHostedPendingAssistantInputId` to avoid re-reading the just-staged event.
   - Add `followUpsOnly?: boolean` to `listAutomations` so `readAssistantPendingFollowUps` skips YAML/schema parsing for non-follow-up automations.
   - Defer unrelated `workspaceSystemWork.recover()` when fresh foreground conversation work is ready, while guaranteeing recovery runs before background/idle/checkpoint/teardown boundaries.

## Verification

- Run focused Vitest suites across `apps/web`, `apps/cloudflare`, `packages/cloudflare-hosted-control`, `packages/assistant-runtime`, `packages/assistant-engine`, and `packages/query`.
- Run affected TypeScript typechecks and `pnpm complexity:diff`.
- Update durable owner docs where protocol/runtime contracts change.
Status: completed
Updated: 2026-12-04
Completed: 2026-12-04

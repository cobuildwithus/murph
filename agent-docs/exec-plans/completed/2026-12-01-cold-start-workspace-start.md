# Cut Cold-Start & Workspace-Start Latency

Status: completed
Created: 2026-12-01
Updated: 2026-12-01
Worktree: `/Users/willhay/.codex-7/worktrees/murph/cold-start-workspace-start` (`perf/cold-start-workspace-start`)

## Goal

Cut cold-start and workspace-start latency across Murph's hosted execution path while prioritizing clean, simple, composable, long-term maintainable architecture with minimal complexity and zero regressions to runtime ownership, rolling-deploy safety, or security invariants.

## Implemented Slices

1. **Fuse `claim` start inputs + merge duplicate `hosted_member` query + overlap target-independent job preparation**:
   - `packages/hosted-execution/src/runtime-owner.ts`: optional `includeWorkspace` / `includeRuntimeCryptoContext` flags on `claim` and optional opaque `workspaceRead` / `runtimeCryptoContext` on `status === "claimed"` (zero static parser bloat: 15.1 KB / 170 inputs).
   - `apps/web/src/lib/hosted-workspace/read-response.ts` + `apps/web/app/api/internal/hosted-workspace/route.ts` + `apps/web/src/lib/hosted-onboarding/assistant-model-preference.ts`: shared `readHostedWorkspaceStartPayload` runs ONE merged `hostedMember.findUnique` alongside `readHostedWorkspace`, with fallback to the narrow usage-only query if the combined projection fails.
   - `apps/web/src/lib/hosted-execution/runtime-owner-control.ts`: best-effort parallel start-input enrichment outside the claim transaction under a 1s soft timeout and 512 KiB / 768 KiB byte guards so enrichment never blocks or drops a committed claim.
   - `apps/cloudflare/src/runtime-owner-client.ts`, `runtime-processing.ts`, `runtime-invocation-preparation.ts`, `user-runner/runner-stores.ts`: request bundled start inputs on fresh `claim` (when remaining budget >= 3s; never reusing upstream caller-supplied admissions), parse `workspaceRead` and verify/unwrap `runtimeCryptoContext` (logging a warning on verification fallback), and immediately start target-independent `readRunnerSecrets`, `deriveHostedWorkspaceSnapshotPathHashSecret`, and `prepareHostedWorkspaceSnapshotRestore` inside `prepareInputs` so they overlap with standby claim, `select_target`, `bindStandbySlot`, and container readiness.

2. **Faster container boot & post-listen restore-prep module preload**:
   - `apps/cloudflare/src/container-entrypoint.ts`: queue optional V8 CPU profiler setup without awaiting so `server.listen` is unblocked while retaining boot/hydration profiling coverage (with safe early-close handling), and preload `container-workspace-restore-preparation.ts` right after `server.listen` via a memoized loader that clears rejected promises while preserving the static boot closure.

3. **Single-pass Codex session sanitization + O(1) pruning + safe parallel vault/mailbox startup**:
   - `packages/runtime-state/src/hosted-bundles.ts`: export shared `readHostedCodexSessionResumeRequirementsFromRecord`, accept `sessionResumeRequirements` in `pruneHostedCodexHomeToSessionReferencedRollouts` (reusing canonical matcher/normalization), and precompute `retainedParentDirectories` for O(1) directory checks.
   - `packages/assistant-runtime/src/hosted-runtime/workspace-restore.ts`: single-pass bounded-concurrency (16) session sanitization using `Promise.allSettled` batch draining, propagating filesystem read errors (`EIO`/`EACCES`) outside the JSON parse catch to abort pruning, and keeping `sanitizeRestoredHostedCodexResumeState` strictly sequential before destructive `recoverCanonicalWriteReceipts`.
   - `packages/assistant-runtime/src/hosted-runtime.ts`: run `prepareHostedVaultForRuntime` and `recoverHostedSystemMailboxClaims` concurrently with `Promise.allSettled` via `prepareHostedVaultAndRecoverSystemMailbox`.

4. **Parallel route-planning reads + interval-union telemetry**:
   - `packages/assistant-engine/src/assistant/codex-turn/planning.ts`: parallelize time + preference reads in `buildCodexTurnExecutionPlan`, parallelize the 6 independent route-planning branches in `resolveAssistantRouteTurnPlan` with `Promise.allSettled`, and compute `routePlanningMeasuredElapsedMs` as merged wall-clock interval union (`<= routePlanningElapsedMs`).

5. **Durable contract documentation**:
   - Updated `agent-docs/references/hosted-postgres-runtime.md` to document optional `claim` start-input bundling, consumer-side verification/fallback, overlapped R2 preparation, and rolling-deploy compatibility.

## Audit Summary

- **Codex CLI (`gpt-6.2-astra`, `xhigh`, read-only — 2 rounds)**:
  - Round 1 caught 4 P1s and 10 P2s (removed speculative `launchSupervisedInvocation` DO RPC to preserve one canonical lifecycle and rolling-deploy safety; sequentialized destructive receipt recovery; propagated `EIO` outside JSON parse catch; kept `workspaceRead` opaque in `runtime-owner.ts` to preserve 15.1 KB bundle size; added enrichment timeout/size guards and `Promise.allSettled` writer draining).
  - Round 2 returned zero P0/P1s and 3 small P2s (all fixed).
- **Fable (`claude --model fable` via `.claude-2`, `high` effort, read-only)**:
  - Verdict: **0 P0/P1 findings**.
  - Accepted P2/missed-win improvements: removed unreachable 5s standby proof transfer in `runner-container.ts`; moved `readRunnerSecrets` + `deriveHostedWorkspaceSnapshotPathHashSecret` + `prepareHostedWorkspaceSnapshotRestore` into `prepareInputs` so bundled `claim` overlaps R2 work with the entire target-allocation/readiness chain; restricted preloaded inputs to fresh canonical `claim` responses (`claim !== ctx.input.admission`); queued CPU profiler non-blocking before `startHostedContainerEntrypoint` to keep boot coverage; cleared rejected restore-prep module memo; logged warning on bundled crypto verification fallback; dropped unreachable crypto-only enrichment branch; cleaned up P3 nits.
Completed: 2026-12-01

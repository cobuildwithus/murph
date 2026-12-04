# Cloudflare Container Churn & Cost Optimization

## Objective

Reduce Cloudflare Container wake churn, thundering-herd capacity exhaustion, and redundant background LLM maintenance turns with the smallest maintainable, composable changes across `packages/assistant-engine` and `apps/web`.

## Problem Statement (Evidence-Backed)

1. **Un-spread overnight maintenance thundering herd:** `overnight-memory-consolidation` (`0 3 * * 1,3,5`) and `group-room-model-consolidation` (`0 4 * * 2,5`) fire every vault on minute `:00`, producing container-allocation exhaustion bursts and Flex capacity failures.
2. **Infinite no-op maintenance runs & idle container wakes:**
   - `overnight-memory-consolidation` and `group-room-model-consolidation` repeatedly wake containers and spend LLM turns on unchanged vaults whenever any memory record or room-model page exists, even when zero new conversation messages or edits occurred since the last completed pass.
   - `automatic-meal-daily-closeout` wakes containers daily at 21:00 local even when no captured meal photos await closeout, despite its work queue being 100% vault-local.
3. **Intraday routine device-sync wake churn:** Routine Junction daily-total webhooks (`activity`, `steps`, `heartrate`, `calories`, `hrv`, etc.) still drive the largest share of background container starts on a 60-minute batching window.

## Design & Scope

### 1. Declarative time-of-day schedule spreading (`packages/assistant-engine`)
- Move `MURPH_AUTOMATIC_MEAL_CLOSEOUT_AUTOMATION_ID`, `MURPH_OVERNIGHT_MEMORY_CONSOLIDATION_AUTOMATION_ID`, and `MURPH_GROUP_ROOM_MODEL_CONSOLIDATION_AUTOMATION_ID` to `managed-automation-ids.ts` (re-exported from `managed-automations.ts`) to keep module dependencies acyclic.
- Replace the Journal-only spread special case in `managed-automations.ts` with a single declarative `MURPH_MANAGED_TIME_SPREADS` table covering:
  - `journal-connected-context-morning` (`08:00`–`08:29`, preserving the exact `murph-journal-morning` hash prefix),
  - `overnight-memory-consolidation` (`<0..59> 3 * * 1,3,5`),
  - `group-room-model-consolidation` (`<0..59> 4 * * 2,5`).
- Generalize `resolveMurphManagedJournalScheduleAnchor` to `resolveMurphManagedTimeSpreadAnchor` so existing active/route-unavailable vaults migrate cleanly without same-day reruns or interrupting pending/running occurrences.

### 2. Unchanged-maintenance skip & idle vault-local wake suppression (`packages/assistant-engine`)
- Expose `latestCreatedAt` on `AssistantMaintenanceConversationEvidence` and optional `compiledAt` on present `AssistantGroupRoomModelReadState`.
- Add read-only `quarantineCorrupt?: boolean` support to `readAssistantCronRuns` so status projection never mutates disk.
- Add `packages/assistant-engine/src/assistant/maintenance-consolidation-eligibility.ts` with `evaluateManagedMaintenanceConsolidationEligibility`:
  - Uses the canonical cron run journal to locate the latest real completed pass (`delivered` or `no_op` excluding `background_maintenance_non_replayable_work`).
  - Fails open on first run (`lastCompletedRun === null`), unreadable files, or missing timestamps.
  - Skips `overnight-memory-consolidation` when no evidence has `createdAt >= lastCompletedRun.startedAt` and no memory timestamp is `> lastCompletedRun.finishedAt`.
  - Skips `group-room-model-consolidation` when no group evidence has `createdAt >= lastCompletedRun.startedAt` and room model `compiledAt <= lastCompletedRun.finishedAt`; sleeps indefinitely if the page is missing, or defers to a 28-day aging cadence when present.
- Wire `evaluateManagedMaintenanceConsolidationEligibility` into `runAssistantCronAutomationPreconditions` (scheduled, non-expired runs only; manual runs untouched).
- Wire vault-local idle wake suppression for `automatic-meal-daily-closeout`, `overnight-memory-consolidation`, and `group-room-model-consolidation` into `getAssistantCronStatus` (both runnable and yield-deferred entries, updating `dueJobs` and `nextRunAt` consistently).
- Fast-forward expired unclaimed occurrences for those three lifecycle-cleanup-free recurring managed automations when `now` is supplied during runnable projection / claim (`resolveCanonicalAssistantCronOccurrenceAt` / `projectCanonicalAssistantCronJob`), preventing stale-occurrence wake loops or skipped current occurrences when an idle vault wakes days later.

### 3. Routine device-sync webhook batching (`apps/web`)
- Raise `HOSTED_DEVICE_SYNC_ROUTINE_WAKE_DEFER_MS` in `apps/web/src/lib/device-sync/quiet-member.ts` from `60 * 60_000` (60m) to `2 * 60 * 60_000` (2h).
- Keep urgent webhooks (`sleep`, `workouts`, `body`, `glucose`, `historical.data.*`) immediate and preserve early drain on foreground turns.
- Update durable control-plane docs (`apps/web/README.md`, `docs/device-sync-hosted-control-plane.md`) and tests.

## Non-Goals (Tracked Separately)
- Lowering Cloudflare `memory_mib` below `6144` (blocked by legacy `default` scheduling policy's 3 GiB/vCPU floor until migrated to `durable_object` scheduling policy).
- Reconfiguring deployed standby slot environment variables.
- Suppressing `journal-connected-context-morning` external wakes (depends on off-vault connected-apps inventory).

## Verification Plan
- Focused Vitest suites in `packages/assistant-engine`, `packages/assistant-runtime`, and `apps/web`.
- Package/app typechecks (`packages/assistant-engine`, `packages/assistant-runtime`, `apps/web`).
- `pnpm complexity:diff` and docs checks (`pnpm docs:drift` / `pnpm docs:gardening`).
- Final ReviewGPT PR review round concurrently with exact-head CI, remediating accepted findings.
Status: completed
Updated: 2026-12-04
Completed: 2026-12-04

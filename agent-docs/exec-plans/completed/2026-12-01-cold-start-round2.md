# Cold-Start & Workspace-Start Latency — Round 2

## Goal

Cut another ~450–550ms from hosted cold-start and first-turn workspace-start latency on top of PR #5525 with minimal complexity, zero new endpoints or state machines, and bidirectional rolling-deploy safety across Web, Worker, and RunnerContainer.

## Proven Production Bottlenecks (from live post-#5525 traces)

1. **Duplicate `/health` probe on every healthy container (`~50–60ms`)**:
   - `isRunnerContainerRunning()` in `apps/cloudflare/src/runner-container.ts` only checks `status === "running"`, omitting `"healthy"` (unlike `retainNativeContainerIfWarm` in the same file).
   - Consequently `ensureContainerReady` clears `recentReadinessProof` inside `invokeHostedExecution` even ~380ms after `ensureReadyForProcessing` proved the exact same healthy container ready.
2. **Synchronous `POST /api/internal/custom-connections/manifest` on Turn 1 (`~405ms`)**:
   - `routePlanning` blocks Turn 1 on a container → Worker → Web round trip to fetch the member's active MCP connections manifest (which `createHostedWebCustomConnectionsPort` already memoizes for the entire invocation).
   - Web already runs one merged `hostedMember.findUnique` inside `readHostedWorkspaceStartPayload` (bundled into `claim`), and `HostedMember` already has the `customConnections` relation indexed on `(member_id, slug)`.
3. **Redundant `hostedAccountGroupMembership.findFirst` query in `readHostedAiUsageGateForMember` (`~35–80ms`)**:
   - `hostedAiUsageMemberSelect` omits active `accountGroupMemberships`, forcing a separate sequential `findFirst` query on Starter, Family, and lapsed workspace start reads (`claim` / `/api/internal/hosted-workspace`) and on `prepareHostedRuntimeLaunch`'s `FOR UPDATE` transaction whenever a non-null frozen beneficiary is rechecked.

## Planned Slices

1. **Slice 1 (`apps/cloudflare/src/runner-container.ts`)**: Treat `"healthy"` as running in `isRunnerContainerRunning()` so `recentReadinessProof` is reused on healthy standby/retained containers across the `ensureReady` → `invoke` handoff, and guard the stopped branch with `shouldSkipWarmHealthForStoppedContainer(status)` so neither stale SDK `"healthy"` (after silent exit) nor stale SDK `"stopped"` (while an invalidated live shell is still running) bypasses the safe path.
2. **Slice 2 (`packages/hosted-execution`, `apps/web`, `apps/cloudflare`)**:
   - Share `EMPTY_APPROVED_CATALOG_DIGEST`, `HOSTED_CUSTOM_CONNECTION_MANIFEST_WHERE`, `HOSTED_CUSTOM_CONNECTION_MANIFEST_ROW_SELECT` (excluding `tools` JSON), and `projectConnectionManifestRows()` from `apps/web/src/lib/custom-connections/catalog.ts` (avoiding `service.ts`'s OAuth/MCP/session module graph and avoiding loading/parsing MCP `tools` JSON on manifest reads).
   - Opt into selecting and projecting active non-empty `customConnections` (`status: "on"`, `catalog != digest([])`, `take: 10`, ordered by `slug`) via `HOSTED_WORKSPACE_CLAIM_START_MEMBER_SELECT` only on fresh committed `claim` reads (`includeCustomConnections: true` from `runtime-owner-control.ts`), with a single fallback to `HOSTED_WORKSPACE_START_MEMBER_SELECT` if the enriched query fails so assistant preferences are preserved, leaving ordinary unfenced `GET /api/internal/hosted-workspace` without `customConnections` and omitting the field on invalid entries or uncertain activation-proof cases so the container falls back to `/api/internal/custom-connections/manifest`.
   - Share dependency-free manifest wire constraints from `packages/hosted-execution/src/runtime-control-values.ts`, add optional `customConnections` to `HostedWorkspaceReadResponse` (parsed with zero-Zod validation in `parsers/runtime-control.ts` while `custom-connections-port.ts` owns final slug sorting), thread it onto `HostedExecutionWorkspaceInvocationJobInput` alongside `preparedSnapshotRestore`, and pass `preloadedManifest` to `createHostedWebCustomConnectionsPort`.
3. **Slice 3 (`apps/web/src/lib/hosted-execution/usage-allowance.ts`, `read-response.ts`)**:
   - Include active `accountGroupMemberships` family-sponsorship billing fields in `hostedAiUsageMemberSelect` (ordered in SQL by `createdAt, id`) and share one pure helper `projectHostedFamilySponsoredBillingRef()` so `resolveHostedAiUsageAllowanceBillingRefForMember` resolves family sponsorship in memory without a second sequential DB query inside `claim` and `prepare_launch`.

## Invariants & Rolling-Deploy Safety

- Bidirectional rolling-deploy safe for every slice:
  - Unknown fields ignored by `parseHostedWorkspaceReadResponse`; absent `customConnections` falls back to `POST /api/internal/custom-connections/manifest`.
  - No new RPCs, endpoints, state machines, or changes to write-fence, lock-order, or preemption invariants.
- Update durable owner docs (`apps/cloudflare/README.md`, `agent-docs/references/hosted-postgres-runtime.md`).

## Verification

- `pnpm --dir apps/web prisma:generate`
- `pnpm --dir packages/hosted-execution typecheck` & focused parser tests
- `pnpm --dir apps/cloudflare typecheck` & focused tests (`runner-container`, `custom-connections`, `runtime-invocation-preparation`, `runner-job-transport`, `runtime-processing-postgres`)
- `pnpm --dir apps/web typecheck` & focused tests (`hosted-runtime-internal-routes`, `hosted-runtime-owner`, `custom-connections`, `usage-allowance`)
- `pnpm docs:drift`
- Codex (`gpt-6.2-astra`, `xhigh`) and Fable (`claude-fable-5-2`) thorough read-only audits + fix accepted findings + re-verify.

Status: completed
Updated: 2026-12-01
Completed: 2026-12-01

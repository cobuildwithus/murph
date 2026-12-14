import { RequestInputError } from "@murphai/hosted-execution/request-input";
import { observeRuntimeProcessingFence, type RuntimeProcessingDiagnostics } from "./user-runner/diagnostics.ts";
import type { HostedRuntimeEnsureProcessingResponse } from "@murphai/hosted-execution/orchestration-control";
import { emitHostedExecutionStructuredLog } from "@murphai/hosted-execution";
import { parseHostedWorkspaceReadResponse } from "@murphai/hosted-execution/parsers";
import { HOSTED_RUNTIME_WORKSPACE_PATH } from "@murphai/hosted-execution/routes";
import { HOSTED_RUNTIME_START_BUDGET_INTERVAL_MS, type HostedRuntimeOwnerCommand, type HostedRuntimeOwnerSnapshot } from "@murphai/hosted-execution/runtime-owner";
import { readHostedExecutionEnvironment } from "./env.ts";
import { asWorkerStringEnvironment } from "./worker-contracts.ts";
import type { WorkerEnvironmentSource } from "./worker-routes/shared.ts";
import { commandHostedRuntimeOwner } from "./runtime-owner-client.ts";
import { recordHostedRuntimeOwnerCompletion } from "./runtime-owner-completion.ts";
import { hasCachedHostedUserCryptoContextEnvelope } from "./hosted-crypto/runtime-user-crypto-context.ts";
import {
  RuntimeInvocationPreparation,
  type FreshStartRuntimeInvocationPreparer,
  type PreparedRuntimeInvocation,
  type RuntimeInvocationPreloadedInputs,
} from "./runtime-invocation-preparation.ts";
import { loadRunnerStores } from "./user-runner/runner-stores.ts";
import type { HostedRuntimeEnsureProcessingRequest } from "@murphai/hosted-execution/orchestration-control";
import type { HostedRuntimeLatencyPhaseBreakdown } from "@murphai/hosted-execution/runtime-control";

import { createRuntimeProcessingCommandBudget, isRuntimeProcessingCommandBudgetTimeout, readRuntimeProcessingCommandStepTimeoutMs, runRuntimeProcessingCommandStep } from "./user-runner/runtime-command-budget.ts";
import { computeHostedRuntimeProcessingRecheckDelayMs } from "./runtime-processing-timing.ts";
import { ensureActiveRuntimeProcessing } from "./user-runner/runtime-container-wake.ts";
import { readRuntimeFenceLivenessBestEffort } from "./user-runner/runtime-fence-liveness.ts";
import type { RunnerWriteFenceToken } from "./runtime-invocation-token.ts";
import { fetchHostedExecutionWebControlPlaneResponse } from "./web-control-plane.ts";
import {
  createHostedRunnerContainerNamespaceRouter, HOSTED_RUNNER_REGION, HOSTED_STANDBY_CLAIM_TIMEOUT_MS,
  HOSTED_STANDBY_LOCATION_HINT, isHostedStandbyClaimId, readHostedStandbyMode, resolveHostedRunnerReleaseId,
  resolveHostedStandbyCoordinatorName, readHostedRunnerTargetIdentity, requireHostedRunnerSlotLifecycle,
  type HostedRunnerSlotBindAndReadyResult, type HostedRunnerSlotBindReadyAndStartResult,
  type HostedStandbySlotBinding,
} from "./standby-runner-contract.ts";

/** Member activation and new inbound work signal orchestration directly, so a
 * member denied admission is rechecked slowly instead of every few seconds. */
export const HOSTED_RUNTIME_ADMISSION_BLOCKED_RETRY_MS = 5 * 60_000;

type RuntimeProcessingInput = HostedRuntimeEnsureProcessingRequest & {
  commandStartedAtEpochMs?: number;
  commandTimeoutMs?: number;
  orchestration?: NonNullable<HostedRuntimeLatencyPhaseBreakdown["orchestration"]> | null;
  userId: string;
};

type RuntimeProcessingSource = Pick<WorkerEnvironmentSource, "BUNDLES" | "RUNNER_CONTAINER" | "NEXT_RUNNER_CONTAINER" | "SMALL_RUNNER_CONTAINER" | "STANDBY_RUNNER_CONTAINER" | "STANDBY_COORDINATOR"> & Readonly<Record<string, unknown>>;
type ProcessingContext = ReturnType<typeof createProcessingContext> & {
  namespace: NonNullable<ReturnType<typeof createProcessingContext>["namespace"]>;
};

type RuntimeProcessingOperation =
  | `owner_${HostedRuntimeOwnerCommand["operation"]}`
  | "retire_target" | "read_retired_binding" | "read_invocation" | "complete_invocation"
  | "container_readiness" | "prepare_invocation" | "start_invocation"
  | "resolve_retained_target" | "bind_target" | "bind_and_readiness" | "bind_ready_and_start" | "claim_standby";

// Cold-path steps whose elapsed time the direct response reports. Input
// preparation overlaps readiness and is itemised by the runner job instead.
const RUNTIME_PROCESSING_STEP_LATENCY_LEAVES: Partial<Record<RuntimeProcessingOperation,
  | "runtimeOwnerClaimElapsedMs" | "standbyClaimElapsedMs" | "runnerTargetSelectElapsedMs"
  | "runnerTargetBindElapsedMs" | "runnerTargetReconcileElapsedMs" | "runnerTargetRetireElapsedMs"
  | "containerReadinessElapsedMs" | "invocationStartElapsedMs">> = {
  owner_claim: "runtimeOwnerClaimElapsedMs",
  claim_standby: "standbyClaimElapsedMs",
  owner_select_target: "runnerTargetSelectElapsedMs",
  bind_target: "runnerTargetBindElapsedMs",
  bind_and_readiness: "containerReadinessElapsedMs",
  bind_ready_and_start: "invocationStartElapsedMs",
  resolve_retained_target: "runnerTargetReconcileElapsedMs",
  owner_retire: "runnerTargetRetireElapsedMs",
  retire_target: "runnerTargetRetireElapsedMs",
  read_retired_binding: "runnerTargetRetireElapsedMs",
  owner_release: "runnerTargetRetireElapsedMs",
  owner_target_retired: "runnerTargetRetireElapsedMs",
  container_readiness: "containerReadinessElapsedMs",
  start_invocation: "invocationStartElapsedMs",
};

/** Postgres owns admission; the immutable native target owns execution evidence. */
export async function ensurePostgresRuntimeProcessing(source: RuntimeProcessingSource, input: RuntimeProcessingInput, diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} }): Promise<HostedRuntimeEnsureProcessingResponse> {
  const context = createProcessingContext(source, input, diagnostics);
  try {
    return await ensureRuntimeProcessing(context);
  } catch (error) {
    // A deadline says nothing about whether the remote operation committed or
    // the process is still live. Reconcile the same owner on the next command.
    if (!isProcessingTimeout(error)) throw error;
    return retryProcessing(context, isRuntimeProcessingCommandBudgetTimeout(error) ? "command_budget_exhausted" : "container_rpc_timeout");
  }
}

function isProcessingTimeout(error: unknown): boolean {
  return isRuntimeProcessingCommandBudgetTimeout(error)
    || (error instanceof Error && error.name === "TimeoutError");
}

async function ensureRuntimeProcessing(context: ReturnType<typeof createProcessingContext>): Promise<HostedRuntimeEnsureProcessingResponse> {
  const { diagnostics } = context;
  if (!context.namespace) return retryProcessing(context, "missing_container_binding");
  const ctx = { ...context, namespace: context.namespace };
  let claim = await readRuntimeAdmission(ctx);
  let previousGeneration: string | undefined;
  // One completed owner, one expired retained target or failed readiness, then its
  // fresh successor. Contention beyond these bounded transitions belongs to the
  // existing retry owner.
  for (let admission = 0; admission < 3; admission += 1) {
    const owner = claim.owner;
    if (claim.blockedReason === "admission") {
      return retryProcessing(ctx, "admission_blocked", Date.now() + HOSTED_RUNTIME_ADMISSION_BLOCKED_RETRY_MS);
    }
    if (claim.blockedReason === "start_budget") {
      const retryAt = Date.parse(claim.retryAt ?? "");
      return retryProcessing(ctx, "start_budget_exhausted",
        Number.isFinite(retryAt) ? retryAt : Date.now() + HOSTED_RUNTIME_START_BUDGET_INTERVAL_MS);
    }
    if (!owner || (claim.status !== "claimed" && claim.status !== "existing")) return retryProcessing(ctx, "claim_blocked");
    if (owner.userId !== ctx.input.userId) {
      const message = "Runtime admission belongs to a different member.";
      throw claim === ctx.input.admission ? new RequestInputError(message) : new TypeError(message);
    }
    if (owner.generation === previousGeneration) return retryProcessing(ctx, "claim_blocked");
    previousGeneration = owner.generation;
    if (owner.attemptId && owner.processingMode) observeRuntimeProcessingFence(diagnostics, {
      attemptId: owner.attemptId, generation: owner.generation, processingMode: owner.processingMode,
    });
    let outcome: HostedRuntimeEnsureProcessingResponse | null;
    if (claim.status === "existing") {
      diagnostics.stage = "liveness";
      // The wake validates the exact live attempt. Read its receipt only for recovery.
      const wake = await wakeExistingRuntime(ctx, owner);
      if (wake?.kind === "runtime_processing_accepted") return wake;
      outcome = await reconcileExistingRuntime(ctx, owner, wake);
    } else {
      outcome = await startClaimedRuntime(
        ctx,
        owner,
        readPreloadedClaimStartInputs(claim, ctx.input.admission),
      );
    }
    if (outcome) return outcome;
    if (admission < 2) claim = await ctx.command(buildClaimCommand(ctx));
  }
  return retryProcessing(ctx, "claim_blocked");
}

function readPreloadedClaimStartInputs(
  claim: Awaited<ReturnType<ProcessingContext["command"]>>,
  suppliedAdmission: RuntimeProcessingInput["admission"],
): RuntimeInvocationPreloadedInputs | undefined {
  // Never reuse start inputs from an upstream supplied admission snapshot;
  // fresh sessions must read current workspace and consent state from Web.
  if (claim === suppliedAdmission) return undefined;
  if (claim.workspaceRead === undefined && claim.runtimeCryptoContext === undefined) return undefined;
  return {
    ...(claim.workspaceRead !== undefined ? { workspaceRead: claim.workspaceRead } : {}),
    ...(claim.runtimeCryptoContext !== undefined ? { runtimeCryptoContext: claim.runtimeCryptoContext } : {}),
  };
}

const HOSTED_RUNTIME_CLAIM_ENRICHMENT_MIN_REMAINING_BUDGET_MS = 3_000;

function buildClaimCommand(ctx: ProcessingContext): Extract<HostedRuntimeOwnerCommand, { operation: "claim" }> {
  const remainingBudgetMs = ctx.budget.deadlineAtMs - Date.now();
  if (remainingBudgetMs < HOSTED_RUNTIME_CLAIM_ENRICHMENT_MIN_REMAINING_BUDGET_MS) {
    return { operation: "claim", processingMode: ctx.mode };
  }
  return {
    operation: "claim",
    processingMode: ctx.mode,
    includeWorkspace: true,
    ...(hasCachedHostedUserCryptoContextEnvelope({
      domain: "runtime",
      environment: ctx.env,
      userId: ctx.input.userId,
    })
      ? {}
      : { includeRuntimeCryptoContext: true }),
  };
}

async function readRuntimeAdmission(ctx: ProcessingContext) {
  const admission = ctx.input.admission;
  // An upstream admission is a snapshot. Refresh an unfinished background
  // owner so the canonical claim can apply foreground priority atomically.
  const refresh = isForegroundBehindBackground(ctx, admission?.owner) && admission?.status === "existing"
    && admission.owner?.userId === ctx.input.userId && admission.owner.phase === "starting"
    && admission.owner.workspaceVersion === null;
  return admission && !refresh ? admission : ctx.command(buildClaimCommand(ctx));
}

function isForegroundBehindBackground(ctx: ProcessingContext, owner: HostedRuntimeOwnerSnapshot | null | undefined): boolean {
  return ctx.mode === "default" && owner?.processingMode === "system_mailbox";
}

function createProcessingContext(source: RuntimeProcessingSource, input: RuntimeProcessingInput, diagnostics: RuntimeProcessingDiagnostics) {
  const env = readHostedExecutionEnvironment(asWorkerStringEnvironment(source));
  const budget = createRuntimeProcessingCommandBudget({ commandTimeoutMs: input.commandTimeoutMs ?? null,
    startedAtMs: input.commandStartedAtEpochMs ?? Date.now() });
  const latency = diagnostics.orchestration ??= {};
  const step = async <T>(operationName: RuntimeProcessingOperation, operation: () => Promise<T>, timeoutMs = budget.deadlineAtMs - Date.now()): Promise<T> => {
    const startedAt = Date.now();
    try {
      return await runRuntimeProcessingCommandStep({ budget, operation, stepTimeoutMs: timeoutMs });
    } catch (error) {
      // Last observed step rejection, including recovered failures. Concurrent
      // siblings may overwrite it; the summary snapshots this scalar.
      diagnostics.details.runtimeProcessingLastObservedFailedOperation = operationName;
      emitHostedExecutionStructuredLog({
        component: "worker", phase: "runtime.starting", level: "warn", error,
        message: "Hosted runtime processing step failed.",
        details: { operationName, elapsedMs: Date.now() - startedAt,
          remainingBudgetMs: Math.max(0, budget.deadlineAtMs - Date.now()),
          processingMode: input.processingMode ?? "default", timeout: isProcessingTimeout(error) },
      });
      throw error;
    } finally {
      const leaf = RUNTIME_PROCESSING_STEP_LATENCY_LEAVES[operationName];
      if (leaf) latency[leaf] = (latency[leaf] ?? 0) + Math.max(0, Date.now() - startedAt);
    }
  };
  const command = (value: HostedRuntimeOwnerCommand) => step(`owner_${value.operation}`, () => commandHostedRuntimeOwner({ source, userId: input.userId, command: value,
    timeoutMs: readRuntimeProcessingCommandStepTimeoutMs({ budget, stepTimeoutMs: env.webControlTimeoutMs }) }), env.webControlTimeoutMs);
  const namespace = createHostedRunnerContainerNamespaceRouter(source);
  return { source, input, env, budget, step, command, namespace, diagnostics, latency, mode: input.processingMode ?? "default" };
}

function retryProcessing(ctx: { diagnostics: RuntimeProcessingDiagnostics }, reason:
  | "missing_container_binding" | "admission_blocked" | "start_budget_exhausted"
  | "claim_blocked" | "retirement_pending" | "completion_unconfirmed" | "starting_fence_preserved"
  | "processing_mode_conflict" | "wake_unconfirmed" | "container_not_ready"
  | "command_budget_exhausted" | "container_rpc_timeout",
  retryAtEpochMs = Date.now() + 3_000,
): HostedRuntimeEnsureProcessingResponse {
  ctx.diagnostics.details.runtimeProcessingRetryReason = reason;
  return { kind: "retry_later", retryAt: new Date(retryAtEpochMs).toISOString() };
}
function acceptedProcessing(ctx: ProcessingContext, owner: HostedRuntimeOwnerSnapshot, action: "started" | "woken" | "already_running"): HostedRuntimeEnsureProcessingResponse {
  return { kind: "runtime_processing_accepted", action, runtimeAttemptId: requireIdentity(owner).attemptId,
    recommendedRecheckAt: new Date(ownerRecheckAtEpochMs(ctx)).toISOString() };
}
function ownerRecheckAtEpochMs(ctx: ProcessingContext): number {
  return Date.now() + computeHostedRuntimeProcessingRecheckDelayMs(ctx.env);
}

async function retireRuntime(ctx: ProcessingContext, owner: HostedRuntimeOwnerSnapshot): Promise<HostedRuntimeEnsureProcessingResponse | null> {
  const identity = requireIdentity(owner);
  if ((await ctx.command({ operation: "retire", ...identity, completed: false })).status !== "updated") return null;
  if (owner.runnerContainerName) {
    const target = owner.runnerContainerName;
    const slot = requireHostedRunnerSlotLifecycle(ctx.namespace.getByName(target));
    await ctx.step("retire_target", () => slot.retireStandbySlot({ ...(owner.allocationId ? { claimId: owner.allocationId } : {}),
      target: { slotName: target, userId: ctx.input.userId } }));
    const binding = await ctx.step("read_retired_binding", () => slot.readStandbySlotBinding());
    if (binding.state !== "retired" || binding.slotName !== target) return retryProcessing(ctx, "retirement_pending");
  }
  await ctx.command({ operation: "release", ...identity, runnerContainerName: owner.runnerContainerName });
  // A competing caller may already have advanced ownership. Re-admit rather
  // than sleep; the generation guard prevents reusing an unreleased owner.
  return null;
}

/** A null result requests fresh canonical admission after settled recovery. */
async function reconcileExistingRuntime(ctx: ProcessingContext, owner: HostedRuntimeOwnerSnapshot, wake: HostedRuntimeEnsureProcessingResponse | null): Promise<HostedRuntimeEnsureProcessingResponse | null> {
  const identity = requireIdentity(owner);
  if (owner.phase === "retiring" && !owner.completedAt) {
    return retireRuntime(ctx, owner);
  }
  const container = owner.runnerContainerName ? ctx.namespace.getByName(owner.runnerContainerName) : null;
  const receipt = container?.readSupervisedInvocation
    ? await ctx.step("read_invocation", () => container.readSupervisedInvocation!({ userId: ctx.input.userId })).catch(() => null) : null;
  if (receipt?.state === "completed" && receipt.attemptId === identity.attemptId && receipt.generation === identity.generation && owner.runnerContainerName) {
    return reconcileCompletedRuntime(ctx, owner, owner.runnerContainerName);
  }
  if (owner.phase === "retiring" || (owner.processingMode === "inbox_media_retention" && ctx.mode !== "inbox_media_retention")) {
    return retireRuntime(ctx, owner);
  }
  if (wake) return wake;
  const startingDeadline = retirementAttemptAtEpochMs(owner.startedAt);
  if (owner.phase === "starting" && startingDeadline > Date.now()) {
    return retryProcessing(ctx, "starting_fence_preserved",
      isForegroundBehindBackground(ctx, owner) ? Math.min(startingDeadline, Date.now() + 1_000) : startingDeadline);
  }
  return retireRuntime(ctx, owner);
}

// Age decides when to attempt retirement; it never proves stoppedness.
function retirementAttemptAtEpochMs(since: string | null): number {
  return since ? Date.parse(since) + 30_000 : 0;
}

// A finished run's container normally proves stopped about a second after
// completion, so recheck quickly at first. One that stays up keeps the normal
// pace, which bounds retries before the retirement deadline.
function completionSettleRetryAtEpochMs(completedAt: string | null): number | undefined {
  const completedAtMs = completedAt ? Date.parse(completedAt) : Number.NaN;
  return Date.now() < completedAtMs + 5_000 ? Date.now() + 500 : undefined;
}

async function reconcileCompletedRuntime(ctx: ProcessingContext, owner: HostedRuntimeOwnerSnapshot, runnerContainerName: string): Promise<HostedRuntimeEnsureProcessingResponse | null> {
  const identity = requireIdentity(owner);
  const live = await readRuntimeFenceLivenessBestEffort({ commandBudget: ctx.budget,
    identity: { ...identity, leaseGeneration: identity.generation, userId: ctx.input.userId },
    runnerContainerName, runnerContainerNamespace: ctx.namespace, stepTimeoutMs: 1_000 });
  if (live.outcome !== "inactive") {
    // Active, mismatched or unknown liveness settles nothing. A completed attempt has no
    // outcome left to preserve, so past the window a confirmed stop is the way through.
    return retirementAttemptAtEpochMs(owner.completedAt ?? owner.startedAt) > Date.now()
      ? retryProcessing(ctx, "completion_unconfirmed", completionSettleRetryAtEpochMs(owner.completedAt))
      : retireRuntime(ctx, owner);
  }
  await ctx.step("complete_invocation", () => recordHostedRuntimeOwnerCompletion({
    source: ctx.source, userId: ctx.input.userId, ...identity,
    settledRunnerContainerName: runnerContainerName,
  }), ctx.env.webControlTimeoutMs);
  // A stale result can mean a concurrent caller already released this owner.
  // Re-admit from Postgres; neither the old snapshot nor the receipt grants launch.
  return null;
}

async function wakeExistingRuntime(ctx: ProcessingContext, owner: HostedRuntimeOwnerSnapshot): Promise<HostedRuntimeEnsureProcessingResponse | null> {
  if (owner.phase === "retiring" || !owner.runnerContainerName || owner.workspaceVersion === null) return null;
  if (owner.processingMode === "inbox_media_retention" && ctx.mode !== "inbox_media_retention") return null;
  const identity = requireIdentity(owner);
  if (ctx.mode === "inbox_media_retention" && owner.processingMode !== ctx.mode) {
    // A mode mismatch protects live work, not a failed invocation's stale owner.
    // Inactive owners still pass through receipt, startup, and retirement proof.
    const live = await readRuntimeFenceLivenessBestEffort({ commandBudget: ctx.budget,
      identity: { ...identity, leaseGeneration: identity.generation, userId: ctx.input.userId },
      runnerContainerName: owner.runnerContainerName, runnerContainerNamespace: ctx.namespace, stepTimeoutMs: 1_000 });
    // Protected work keeps its own recheck horizon; its completion signal admits retention sooner.
    return live.outcome === "inactive" ? null : retryProcessing(ctx, "processing_mode_conflict", ownerRecheckAtEpochMs(ctx));
  }
  ctx.diagnostics.stage = "active_wake";
  const wake = await ensureActiveRuntimeProcessing({ activeRuntime: {
    ...(ctx.input.voiceCallId ? { voiceCallId: ctx.input.voiceCallId } : {}),
    attemptId: identity.attemptId, leaseGeneration: identity.generation, userId: ctx.input.userId,
    processingMode: owner.processingMode, orchestration: ctx.input.orchestration,
    ...(ctx.input.mailboxWakeHighWater ? { mailboxWakeHighWater: ctx.input.mailboxWakeHighWater } : {}),
    ...(owner.processingMode === "system_mailbox" && ctx.mode === "default" ? { requestedProcessingMode: ctx.mode } : {}),
  }, diagnostics: ctx.diagnostics, commandBudget: ctx.budget, env: ctx.env,
    runnerContainerName: owner.runnerContainerName, runnerContainerNamespace: ctx.namespace, runnerRuntimeEnvSource: ctx.source });
  if (wake.kind === "accepted") return acceptedProcessing(ctx, owner, wake.action === "woken" ? "woken" : "already_running");
  return wake.kind === "wake-unconfirmed" ? retryProcessing(ctx, "wake_unconfirmed") : null;
}

const HOSTED_STANDBY_COMBINED_START_PREP_WAIT_MS = 25;

async function startClaimedRuntime(
  ctx: ProcessingContext,
  initialOwner: HostedRuntimeOwnerSnapshot,
  preloaded?: RuntimeInvocationPreloadedInputs,
): Promise<HostedRuntimeEnsureProcessingResponse | null> {
  ctx.diagnostics.stage = "fresh_start";
  observeRuntimeProcessingFence(ctx.diagnostics, { ...requireIdentity(initialOwner), processingMode: ctx.mode });
  const preparation = createInvocationPreparation(ctx);
  const prepare = preparation.prepareForFreshStart({
    commandBudget: ctx.budget,
    input: ctx.input,
    ...(preloaded ? { preloaded } : {}),
  });
  const target = await bindRuntimeTarget(ctx, initialOwner, prepare);
  if (!target) return null;
  const { owner, binding } = target;
  assertBoundRuntimeTarget(ctx, owner, binding);
  // Recover in place only when a rejection is this command's own failure. Foreground
  // priority rejects a background start's readiness on purpose, and a supplied claim
  // can reach a second command that launches meanwhile.
  const ownsStart = ctx.mode === "default" && ctx.input.admission?.owner?.attemptId !== owner.attemptId;
  if (target.compositeResult?.stage === "started") {
    await ctx.command({ operation: "accepted", ...requireIdentity(owner) });
    return acceptedProcessing(ctx, owner, "started");
  }
  const container = ctx.namespace.getByName(binding.slotName);
  if (!container.ensureReadyForProcessing || !container.startSupervisedInvocation) throw new Error("Native runtime supervision is unavailable.");
  const outcome = target.compositeResult !== undefined
    ? await resolveCompositeReadinessOutcome({ binding, composite: target.compositeResult, ctx, owner, ownsStart, prepare, prepared: target.prepared })
    : await resolveTwoStepReadinessOutcome({ binding, container, ctx, owner, ownsStart, prepare, prepared: target.prepared });
  if (outcome.kind === "response") return outcome.response;
  // The slot submits `prepare_launch` itself, immediately before its receipt.
  await ctx.step("start_invocation", () => container.startSupervisedInvocation!({ userId: ctx.input.userId, job: outcome.prepared.job,
    orchestration: outcome.prepared.input.orchestration,
    launch: { providerEgressTokenHash: null, platformAiUsageAllowed: outcome.prepared.platformAiUsageAllowed } }));
  await ctx.command({ operation: "accepted", ...requireIdentity(owner) });
  return acceptedProcessing(ctx, owner, "started");
}

function assertBoundRuntimeTarget(
  ctx: ProcessingContext,
  owner: HostedRuntimeOwnerSnapshot,
  binding: HostedStandbySlotBinding,
): void {
  if (binding.state !== "bound" || binding.userId !== ctx.input.userId || binding.claimId !== owner.allocationId
    || binding.slotName !== owner.runnerContainerName) throw new Error("Hosted runtime target binding mismatch.");
}

async function resolveCompositeReadinessOutcome(input: {
  binding: HostedStandbySlotBinding;
  composite: HostedRunnerSlotBindAndReadyResult;
  ctx: ProcessingContext;
  owner: HostedRuntimeOwnerSnapshot;
  ownsStart: boolean;
  prepare: FreshStartRuntimeInvocationPreparer;
  prepared?: PreparedRuntimeInvocation;
}): Promise<{ kind: "ready"; prepared: PreparedRuntimeInvocation } | { kind: "response"; response: HostedRuntimeEnsureProcessingResponse | null }> {
  if (input.composite.stage === "readiness_failed") {
    if (!input.ownsStart) throw new Error(input.composite.errorMessage);
    return { kind: "response", response: await retireRuntime(input.ctx, input.owner) };
  }
  if (input.composite.stage === "readiness_cleanup_unsettled" || input.composite.readiness.kind !== "ready") {
    return { kind: "response", response: retryProcessing(input.ctx, "container_not_ready") };
  }
  const prepared = input.prepared
    ?? await input.ctx.step("prepare_invocation", () => input.prepare(ownerToken(input.owner), input.binding));
  return { kind: "ready", prepared };
}

async function resolveTwoStepReadinessOutcome(input: {
  binding: HostedStandbySlotBinding;
  container: ReturnType<ProcessingContext["namespace"]["getByName"]>;
  ctx: ProcessingContext;
  owner: HostedRuntimeOwnerSnapshot;
  ownsStart: boolean;
  prepare: FreshStartRuntimeInvocationPreparer;
  prepared?: PreparedRuntimeInvocation;
}): Promise<{ kind: "ready"; prepared: PreparedRuntimeInvocation } | { kind: "response"; response: HostedRuntimeEnsureProcessingResponse | null }> {
  const readiness = input.ctx.step("container_readiness", () => input.container.ensureReadyForProcessing!({
    userId: input.ctx.input.userId,
    orchestrationAttemptId: input.ctx.input.orchestrationAttemptId,
    processingMode: input.ctx.mode,
    timeoutMs: readRuntimeProcessingCommandStepTimeoutMs({ budget: input.ctx.budget, stepTimeoutMs: 15_000 }),
  }), 15_000);
  const [ready, prepared] = await Promise.all([
    // A deadline leaves readiness in flight and keeps the existing recovery.
    !input.ownsStart ? readiness
      : readiness.catch((error: unknown) => { if (isProcessingTimeout(error)) throw error; return null; }),
    input.prepared
      ? Promise.resolve(input.prepared)
      : input.ctx.step("prepare_invocation", () => input.prepare(ownerToken(input.owner), input.binding)),
  ]);
  // Nothing has launched. Prove the exact target stopped now and re-admit, rather
  // than leave the owner to its startup deadline.
  if (!ready) return { kind: "response", response: await retireRuntime(input.ctx, input.owner) };
  if (ready.kind !== "ready") return { kind: "response", response: retryProcessing(input.ctx, "container_not_ready") };
  return { kind: "ready", prepared };
}

function isMissingCompositeRunnerRpcError(error: unknown, methodName: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(methodName)
    && /(does not implement|not a function|no such method|unimplemented)/iu.test(message);
}

async function tryBindReadyAndStartSlot(input: {
  allocationId: string;
  container: ReturnType<ProcessingContext["namespace"]["getByName"]>;
  ctx: ProcessingContext;
  owner: HostedRuntimeOwnerSnapshot;
  prepare: FreshStartRuntimeInvocationPreparer;
  releaseId: string;
  standby: boolean;
  target: string;
}): Promise<
  | { kind: "completed"; result: HostedRunnerSlotBindReadyAndStartResult }
  | { kind: "fallback"; prepared?: PreparedRuntimeInvocation }
> {
  if (!isConversationStart(input.ctx) || typeof input.container.bindReadyAndStartSupervisedInvocation !== "function") {
    return { kind: "fallback" };
  }
  // Never delay a cold boot waiting for inputs. A prepared standby can spare
  // the short grace period to save a second slot round trip.
  const waitMs = input.standby ? HOSTED_STANDBY_COMBINED_START_PREP_WAIT_MS : 0;
  const inputsReady = input.prepare.waitForInputsReadyWithin
    ? await input.prepare.waitForInputsReadyWithin(waitMs)
    : input.standby;
  if (!inputsReady) {
    return { kind: "fallback" };
  }
  const plannedBinding: HostedStandbySlotBinding = {
    claimId: input.allocationId,
    region: HOSTED_RUNNER_REGION,
    releaseId: input.releaseId,
    slotName: input.target,
    state: "bound",
    userId: input.ctx.input.userId,
  };
  const prepared = await input.ctx.step("prepare_invocation", () =>
    input.prepare(ownerToken(input.owner), plannedBinding));
  try {
    // Keep the cold readiness cutoff on the slot while leaving supervised
    // launch the rest of the command budget, as in the two-call path.
    const timeoutMs = readRuntimeProcessingCommandStepTimeoutMs({ budget: input.ctx.budget, stepTimeoutMs: 15_000 });
    const result = await input.ctx.step("bind_ready_and_start", () =>
      input.container.bindReadyAndStartSupervisedInvocation!({
        claimId: input.allocationId,
        job: prepared.job,
        launch: {
          platformAiUsageAllowed: prepared.platformAiUsageAllowed,
          providerEgressTokenHash: null,
        },
        orchestration: prepared.input.orchestration,
        orchestrationAttemptId: input.ctx.input.orchestrationAttemptId,
        processingMode: input.ctx.mode,
        releaseId: input.releaseId,
        region: HOSTED_RUNNER_REGION,
        slotName: input.target,
        ...(input.standby ? {} : { readinessDeadlineAtEpochMs: Date.now() + timeoutMs }),
        timeoutMs,
        userId: input.ctx.input.userId,
      }), input.standby ? 15_000 : undefined);
    return { kind: "completed", result };
  } catch (error) {
    if (!isMissingCompositeRunnerRpcError(error, "bindReadyAndStartSupervisedInvocation")) {
      throw error;
    }
    return { kind: "fallback", prepared };
  }
}

async function tryBindAndReadinessSlot(input: {
  allocationId: string;
  ctx: ProcessingContext;
  releaseId: string;
  slot: ReturnType<typeof requireHostedRunnerSlotLifecycle>;
  target: string;
}): Promise<HostedRunnerSlotBindAndReadyResult | null> {
  if (typeof input.slot.bindAndEnsureReadyForProcessing !== "function") {
    return null;
  }
  try {
    return await input.ctx.step("bind_and_readiness", () =>
      input.slot.bindAndEnsureReadyForProcessing!({
        claimId: input.allocationId,
        orchestrationAttemptId: input.ctx.input.orchestrationAttemptId,
        processingMode: input.ctx.mode,
        releaseId: input.releaseId,
        region: HOSTED_RUNNER_REGION,
        slotName: input.target,
        timeoutMs: readRuntimeProcessingCommandStepTimeoutMs({ budget: input.ctx.budget, stepTimeoutMs: 15_000 }),
        userId: input.ctx.input.userId,
      }), 15_000);
  } catch (error) {
    if (!isMissingCompositeRunnerRpcError(error, "bindAndEnsureReadyForProcessing")) {
      throw error;
    }
    return null;
  }
}

async function bindRuntimeTarget(
  ctx: ProcessingContext,
  owner: HostedRuntimeOwnerSnapshot,
  prepare: FreshStartRuntimeInvocationPreparer,
): Promise<{
  owner: HostedRuntimeOwnerSnapshot;
  binding: HostedStandbySlotBinding;
  compositeResult?: HostedRunnerSlotBindReadyAndStartResult;
  prepared?: PreparedRuntimeInvocation;
} | null> {
  const releaseId = resolveHostedRunnerReleaseId(ctx.source);
  if (owner.runnerContainerName) {
    const target = owner.runnerContainerName;
    const slot = requireHostedRunnerSlotLifecycle(ctx.namespace.getByName(target));
    const binding = await ctx.step("resolve_retained_target", () => slot.resolveRetainedStandbySlot({ currentReleaseId: releaseId,
      region: HOSTED_RUNNER_REGION, slotName: target, userId: ctx.input.userId }));
    ctx.latency.runnerTargetPathKind ??= binding.state === "bound" ? "retained_warm" : "retained_retired";
    // Any other result is this exact slot, retired and asserted under its lifecycle lock.
    if (binding.state !== "bound") { await ctx.command({ operation: "target_retired", runnerContainerName: target }); return null; }
    return { owner, binding };
  }
  if (!isHostedStandbyClaimId(owner.allocationId)) throw new Error("Hosted allocation identity is invalid.");
  const allocationId = owner.allocationId;
  const standby = await claimStandbyTarget(ctx, allocationId, releaseId);
  ctx.latency.runnerTargetPathKind ??= standby ? "standby" : "fallback";
  const candidate = standby ?? `runner--v-${releaseId}--${allocationId.slice("standby-claim-".length).replaceAll("-", "")}`;
  const selected = await ctx.command({ operation: "select_target", ...requireIdentity(owner), runnerContainerName: candidate });
  if (!selected.owner?.runnerContainerName) throw new Error("Hosted runtime target selection lost ownership.");
  const target = selected.owner.runnerContainerName;
  const targetIdentity = readHostedRunnerTargetIdentity(target);
  if (!targetIdentity || targetIdentity.releaseId !== releaseId) throw new Error("Hosted runtime target release mismatch.");
  const container = ctx.namespace.getByName(target);
  const slot = requireHostedRunnerSlotLifecycle(container);
  let prepared: PreparedRuntimeInvocation | undefined;
  if (target === candidate) {
    const combined = await tryBindReadyAndStartSlot({
      allocationId, container, ctx, owner: selected.owner, prepare, releaseId, standby: standby !== null, target,
    });
    if (combined.kind === "completed") {
      return {
        owner: selected.owner,
        binding: { ...combined.result.binding, state: "bound" },
        compositeResult: combined.result,
      };
    }
    prepared = combined.prepared;
  }
  const composite = await tryBindAndReadinessSlot({ allocationId, ctx, releaseId, slot, target });
  if (composite) {
    return {
      owner: selected.owner,
      binding: { ...composite.binding, state: "bound" },
      compositeResult: composite,
      ...(prepared ? { prepared } : {}),
    };
  }
  const bound = await ctx.step("bind_target", () => slot.bindStandbySlot({ claimId: allocationId, releaseId,
    region: HOSTED_RUNNER_REGION, slotName: target, userId: ctx.input.userId }));
  return { owner: selected.owner, binding: { ...bound, state: "bound" }, ...(prepared ? { prepared } : {}) };
}

function isConversationStart(ctx: ProcessingContext): boolean {
  return ctx.mode === "default"
    && (ctx.input.orchestration?.triggeredByWebDirect === true || ctx.input.conversationWorkPending === true);
}

/** A claimed ready standby slot name, or null for the allocation-derived cold fallback. */
async function claimStandbyTarget(ctx: ProcessingContext, allocationId: string, releaseId: string): Promise<string | null> {
  if (!isConversationStart(ctx) || readHostedStandbyMode(ctx.source) !== "allocate" || !ctx.source.STANDBY_COORDINATOR) return null;
  try {
    const standby = await ctx.step("claim_standby", () => ctx.source.STANDBY_COORDINATOR!.getByName(
      resolveHostedStandbyCoordinatorName({ releaseId, region: HOSTED_RUNNER_REGION }),
      { locationHint: HOSTED_STANDBY_LOCATION_HINT },
    ).claimReadyStandby({
      claimId: allocationId, releaseId, region: HOSTED_RUNNER_REGION,
      deadlineAtEpochMs: Math.min(ctx.budget.deadlineAtMs, Date.now() + HOSTED_STANDBY_CLAIM_TIMEOUT_MS),
    }), HOSTED_STANDBY_CLAIM_TIMEOUT_MS);
    return standby.outcome === "claimed" ? standby.slotName : null;
  } catch { return null; } // Unbound inventory retains its own orphan recovery.
}

function createInvocationPreparation(ctx: ProcessingContext) {
  const { env, namespace, source } = ctx;
  return new RuntimeInvocationPreparation({
    env, runnerContainerNamespace: namespace, runnerRuntimeEnvSource: source,
    loadRunnerStores: (userId, options) => loadRunnerStores({ bucket: source.BUNDLES, env, userId, ...options }),
    assertWorkspaceBelongsToRunnerUser(workspace, userId) {
      if (workspace && workspace.userId !== userId) throw new Error("Hosted workspace member mismatch.");
    },
    async readHostedWorkspaceFromWeb(userId, options) {
      const response = await fetchHostedExecutionWebControlPlaneResponse({
        baseUrl: env.hostedWebBaseUrl, allowHttpHosts: env.hostedWebAllowHttpHosts,
        callbackSigning: env.webCallbackSigning, boundUserId: userId,
        method: "GET", path: HOSTED_RUNTIME_WORKSPACE_PATH, timeoutMs: options?.timeoutMs ?? env.webControlTimeoutMs,
      });
      if (!response.ok) throw new Error(`Hosted workspace read returned HTTP ${response.status}.`);
      return parseHostedWorkspaceReadResponse(await response.json());
    },
    async bindInvocation(facts) {
      return { ...facts.token, workspaceVersion: facts.workspaceVersion,
        processingMode: facts.processingMode ?? facts.token.processingMode };
    },
  });

}

function requireIdentity(owner: HostedRuntimeOwnerSnapshot) {
  if (!owner.attemptId) throw new Error("Hosted runtime owner has no active attempt.");
  return { attemptId: owner.attemptId, generation: owner.generation };
}

function ownerToken(owner: HostedRuntimeOwnerSnapshot): RunnerWriteFenceToken {
  if (!owner.startedAt || !owner.processingMode) throw new Error("Hosted runtime invocation facts are incomplete.");
  return { ...requireIdentity(owner), kind: "runtime", processingMode: owner.processingMode,
    runnerContainerName: owner.runnerContainerName, startedAt: owner.startedAt,
    userId: owner.userId, workspaceVersion: owner.workspaceVersion };
}

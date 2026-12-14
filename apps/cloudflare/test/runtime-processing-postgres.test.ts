import { RequestInputError } from "@murphai/hosted-execution/request-input";
import { classifyPublicRouteError } from "../src/worker/errors.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRuntimeProcessingSummaryEntry, type RuntimeProcessingDiagnostics } from "../src/user-runner/diagnostics.ts";
import type { HostedRuntimeEnsureProcessingResponse } from "@murphai/hosted-execution/orchestration-control";
import { HOSTED_RUNTIME_START_BUDGET_INTERVAL_MS, type HostedRuntimeOwnerResponse, type HostedRuntimeOwnerSnapshot } from "@murphai/hosted-execution/runtime-owner";
import { ensurePostgresRuntimeProcessing, HOSTED_RUNTIME_ADMISSION_BLOCKED_RETRY_MS } from "../src/runtime-processing.ts";
import { commandHostedRuntimeOwner } from "../src/runtime-owner-client.ts";
import { recordHostedRuntimeOwnerCompletion } from "../src/runtime-owner-completion.ts";
import { createHostedExecutionTestEnv } from "./hosted-execution-fixtures.ts";
import { MemoryEncryptedR2Bucket } from "./test-helpers.ts";
import type { HostedExecutionContainerStubLike, HostedExecutionContainerSupervisedInvocationRequest } from "../src/runner-container.ts";
import type { RunnerWriteFenceToken } from "../src/runtime-invocation-token.ts";
import type { HostedStandbySlotBinding } from "../src/standby-runner-contract.ts";
import type { RunnerInvocationReceipt } from "../src/runner-invocation-receipt.ts";
import { RuntimeInvocationPreparation } from "../src/runtime-invocation-preparation.ts";
import type { WorkerActiveRuntimeUserFenceResult } from "../src/worker-contracts.ts";

vi.mock("../src/runtime-owner-client.ts", () => ({ commandHostedRuntimeOwner: vi.fn() }));
vi.mock("../src/runtime-owner-completion.ts", () => ({ recordHostedRuntimeOwnerCompletion: vi.fn(async () => ({ completed: true })) }));
const waitForInputsReadyWithin = vi.fn(async (_waitMs: number) => true);
vi.mock("../src/runtime-invocation-preparation.ts", () => ({
  RuntimeInvocationPreparation: class {
    constructor(private readonly input: ConstructorParameters<typeof RuntimeInvocationPreparation>[0]) {}
    prepareForFreshStart() {
      const prepare = async (token: RunnerWriteFenceToken) => {
        const bound = await this.input.bindInvocation({ token, workspaceVersion: "0", platformAiUsageAllowed: true });
        return { platformAiUsageAllowed: true, job: { request: {} }, token: bound, input: {}, workspaceVersion: "0", workspaceCheckpointedAt: null };
      };
      return Object.assign(prepare, { waitForInputsReadyWithin });
    }
  },
}));

const target = `runner--v-release_1--${"1".repeat(32)}`;
const allocationId = "standby-claim-11111111-1111-4111-8111-111111111111";
const request = { userId: "member-a", orchestrationAttemptId: "orchestration-a" };
function owner(patch: Partial<HostedRuntimeOwnerSnapshot> = {}): HostedRuntimeOwnerSnapshot {
  return { userId: request.userId, attemptId: "attempt-a", generation: "1", phase: "active",
    processingMode: "default", allocationId, runnerContainerName: target, workspaceVersion: "0",
    platformAiUsageAllowed: true, startedAt: new Date().toISOString(),
    acceptedAt: null, completedAt: null, failureCount: 0, lastErrorCode: null, ...patch };
}
function response(current: HostedRuntimeOwnerSnapshot | null, status: HostedRuntimeOwnerResponse["status"] = "existing"): HostedRuntimeOwnerResponse {
  return { cutover: "postgres", status, owner: current };
}
function harness() {
  const binding = { state: "bound" as const, slotName: target, releaseId: "release_1", region: "GLOBAL" as const, userId: request.userId, claimId: allocationId };
  const container = {
    destroyInstance: vi.fn(async () => {}), invoke: vi.fn(), smokeHealth: vi.fn(),
    readSupervisedInvocation: vi.fn(async (): Promise<RunnerInvocationReceipt | null> => null),
    readActiveRuntimeUserFence: vi.fn(async (): Promise<WorkerActiveRuntimeUserFenceResult> => ({ active: false, reason: "no_active_runtime" })),
    ensureProcessing: vi.fn(async (): Promise<import("../src/runner-container.ts").RunnerContainerEnsureProcessingResult> => ({ kind: "accepted", action: "woken" })),
    ensureReadyForProcessing: vi.fn(async (): Promise<import("../src/runner-container.ts").RunnerContainerEnsureReadyForProcessingResult> => ({ kind: "ready" })),
    startSupervisedInvocation: vi.fn(async (_input: HostedExecutionContainerSupervisedInvocationRequest) => ({ accepted: true as const })),
    bindStandbySlot: vi.fn(async (input) => ({ ...input, bound: true as const })),
    prepareStandbySlot: vi.fn(),
    readStandbySlotBinding: vi.fn(async (): Promise<HostedStandbySlotBinding> => binding),
    readStandbySlotCoordinatorState: vi.fn(async () => ({ coordinatorOwned: false, releaseId: binding.releaseId, slotName: target, state: binding.state })),
    resolveRetainedStandbySlot: vi.fn(async (): Promise<HostedStandbySlotBinding> => binding),
    retireStandbySlot: vi.fn(async () => ({ retired: true as const })),
  } satisfies HostedExecutionContainerStubLike;
  const unused = async (): Promise<never> => { throw new Error("Unexpected legacy runtime operation."); };
  const source = { USER_RUNNER: { getByName: () => ({ bindUser: unused, deleteHostedUserData: unused,
    publishHostedPrivateMedia: unused, ensureRuntimeProcessingForUser: unused, runnerStatus: unused }) }, ...createHostedExecutionTestEnv(), CF_VERSION_METADATA: { id: "release_1" },
    HOSTED_RUNTIME_POSTGRES_ENABLED: "true", BUNDLES: new MemoryEncryptedR2Bucket(), RUNNER_CONTAINER: { getByName: () => container } };
  return { source, container, binding };
}

describe("Postgres runtime orchestration", () => {
  it.each(["request", "canonical"] as const)("classifies a mismatched %s admission by its source", async sourceKind => {
    const { source, container } = harness();
    const admission = response(owner({ userId: "synthetic-other" }));
    if (sourceKind === "canonical") vi.mocked(commandHostedRuntimeOwner).mockResolvedValueOnce(admission);
    const error = await ensurePostgresRuntimeProcessing(source, {
      ...request, ...(sourceKind === "request" ? { admission } : {}),
    }).then(() => { throw new Error("Expected rejection."); }, error => error);
    expect(error).toBeInstanceOf(sourceKind === "request" ? RequestInputError : TypeError);
    expect(classifyPublicRouteError(error)).toEqual(sourceKind === "request"
      ? { status: 400, error: "Invalid request." }
      : { status: 500, error: "Internal error." });
    expect(commandHostedRuntimeOwner).toHaveBeenCalledTimes(sourceKind === "request" ? 0 : 1);
    expect(container.ensureProcessing).not.toHaveBeenCalled();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
  });

  it("wakes a retained small target without selecting the primary namespace", async () => {
    const h = harness();
    const retainedTarget = `runner-small--v-release_1--${"1".repeat(32)}`;
    const primaryGet = vi.fn(() => { throw new Error("Wrong namespace"); });
    const smallGet = vi.fn(() => h.container);
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(owner({ runnerContainerName: retainedTarget })));
    await expect(ensurePostgresRuntimeProcessing({ ...h.source,
      RUNNER_CONTAINER: { getByName: primaryGet }, SMALL_RUNNER_CONTAINER: { getByName: smallGet },
    }, request)).resolves.toMatchObject({ kind: "runtime_processing_accepted", action: "woken" });
    expect(smallGet).toHaveBeenCalledWith(retainedTarget, { locationHint: "enam" });
    expect(primaryGet).not.toHaveBeenCalled();
    expect(h.container.startSupervisedInvocation).not.toHaveBeenCalled();
    expect(h.container.bindStandbySlot).not.toHaveBeenCalled();
  });

  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    "resolve_retained_target", "prepare_invocation",
    "start_invocation", "owner_accepted",
  ] as const)("summarizes the observed %s rejection without changing the thrown object", async operation => {
    const { source, container } = harness();
    const starting = owner({ phase: "starting", workspaceVersion: null });
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    const privateDetails = {
      name: "SyntheticPrivateName", code: "synthetic-private-code",
      message: "Synthetic failure at https://synthetic.invalid/private",
      payload: "synthetic-private-payload",
    };
    // Cover both frozen Errors and a frozen non-Error rejection.
    const failure = Object.freeze(operation === "prepare_invocation"
      ? privateDetails : Object.assign(new Error(privateDetails.message), privateDetails));
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(starting, "updated"));
    if (operation === "resolve_retained_target") container.resolveRetainedStandbySlot.mockRejectedValueOnce(failure);
    else if (operation === "prepare_invocation") {
      vi.spyOn(RuntimeInvocationPreparation.prototype, "prepareForFreshStart")
        .mockReturnValueOnce(async () => { throw failure; });
    } else if (operation === "start_invocation") container.startSupervisedInvocation.mockRejectedValueOnce(failure);
    else vi.mocked(commandHostedRuntimeOwner).mockRejectedValueOnce(failure);

    const enteredAt = Date.now();
    await expect(ensurePostgresRuntimeProcessing(source, {
      ...request, admission: response(starting, "claimed"),
    }, diagnostics)).rejects.toBe(failure);
    const entry = buildRuntimeProcessingSummaryEntry(diagnostics, undefined, enteredAt);
    // Exact metadata also excludes the error's name, code, message, payload and stack.
    expect(entry.redactedJson).toEqual({
      runtimeProcessingActiveMode: "default",
      runtimeProcessingLastObservedFailedOperation: operation,
      runtimeProcessingStage: "fresh_start",
      runtimeProcessingOutcome: "threw",
      runtimeProcessingElapsedMs: expect.any(Number),
    });
  });

  it.each([false, true])("retains standby recovery and observes a later launch failure (%s)", async failLaunch => {
    const { source, container } = harness();
    const starting = owner({ phase: "starting", runnerContainerName: null, workspaceVersion: null });
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    const standbyFailure = Object.freeze(new Error("Synthetic standby failure"));
    const launchFailure = Object.freeze(new Error("Synthetic launch failure"));
    const claimReadyStandby = vi.fn(async () => { throw standbyFailure; });
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) => response(
      command.operation === "select_target" ? { ...starting, runnerContainerName: command.runnerContainerName } : starting,
      "updated",
    ));
    if (failLaunch) container.startSupervisedInvocation.mockRejectedValueOnce(launchFailure);
    const enteredAt = Date.now();
    const processing = ensurePostgresRuntimeProcessing({
      ...source, HOSTED_EXECUTION_STANDBY_MODE: "allocate",
      STANDBY_COORDINATOR: { getByName: () => ({
        claimReadyStandby, ensureReadyStandby: vi.fn(), reportStandbySlotStopped: vi.fn(),
      }) },
    }, { ...request, conversationWorkPending: true, admission: response(starting, "claimed") }, diagnostics);
    let result: HostedRuntimeEnsureProcessingResponse | undefined;
    if (failLaunch) await expect(processing).rejects.toBe(launchFailure);
    else {
      result = await processing;
      expect(result).toMatchObject({ kind: "runtime_processing_accepted", action: "started" });
    }
    expect(claimReadyStandby).toHaveBeenCalledOnce();
    expect(container.bindStandbySlot).toHaveBeenCalledOnce();
    expect(container.startSupervisedInvocation).toHaveBeenCalledOnce();
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
    expect(buildRuntimeProcessingSummaryEntry(diagnostics, result, enteredAt).redactedJson).toMatchObject({
      runtimeProcessingLastObservedFailedOperation: failLaunch ? "start_invocation" : "claim_standby",
      runtimeProcessingOutcome: failLaunch ? "threw" : "runtime_processing_accepted",
    });
    // Rejected steps still report their elapsed time.
    expect(diagnostics.orchestration).toMatchObject({ runnerTargetPathKind: "fallback",
      standbyClaimElapsedMs: expect.any(Number), invocationStartElapsedMs: expect.any(Number) });
  });

  it.each([
    ["container_readiness", "together"], ["prepare_invocation", "together"],
    ["container_readiness", "after_snapshot"], ["prepare_invocation", "after_snapshot"],
  ] as const)("snapshots parallel rejections (%s first, sibling %s)", async (firstOperation, siblingTiming) => {
    vi.useFakeTimers();
    const { source, container } = harness();
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    let rejectReady!: (error: unknown) => void;
    let rejectPreparation!: (error: unknown) => void;
    const readiness = new Promise<never>((_resolve, reject) => { rejectReady = reject; });
    const preparation = new Promise<never>((_resolve, reject) => { rejectPreparation = reject; });
    const readyEntered = new Promise<void>(resolve => {
      container.ensureReadyForProcessing.mockImplementationOnce(() => { resolve(); return readiness; });
    });
    const preparationEntered = new Promise<void>(resolve => {
      vi.spyOn(RuntimeInvocationPreparation.prototype, "prepareForFreshStart")
        .mockReturnValueOnce(() => { resolve(); return preparation; });
    });
    const firstFailure = Object.freeze(new Error("Synthetic first failure"));
    const secondFailure = Object.freeze(new Error("Synthetic second failure"));
    const enteredAt = Date.now();
    // Capture at command settlement, as the route's finally does.
    // Background work: its readiness rejection still throws, so either sibling can settle first.
    const finished = ensurePostgresRuntimeProcessing(source, {
      ...request, processingMode: "system_mailbox",
      admission: response(owner({ phase: "starting", processingMode: "system_mailbox" }), "claimed"),
    }, diagnostics).then(
      () => { throw new Error("Expected synthetic processing rejection."); },
      error => ({ error, entry: buildRuntimeProcessingSummaryEntry(diagnostics, undefined, enteredAt) }),
    );
    await Promise.all([readyEntered, preparationEntered]);
    const rejectFirst = firstOperation === "container_readiness" ? rejectReady : rejectPreparation;
    const rejectSecond = firstOperation === "container_readiness" ? rejectPreparation : rejectReady;
    const secondOperation = firstOperation === "container_readiness" ? "prepare_invocation" : "container_readiness";
    rejectFirst(firstFailure);
    if (siblingTiming === "together") rejectSecond(secondFailure);
    const { error, entry } = await finished;
    expect(error).toBe(firstFailure);
    const snapshotOperation = siblingTiming === "together" ? secondOperation : firstOperation;
    expect(entry.redactedJson?.runtimeProcessingLastObservedFailedOperation).toBe(snapshotOperation);
    const snapshot = JSON.stringify(entry);
    if (siblingTiming === "after_snapshot") rejectSecond(secondFailure);
    await vi.advanceTimersByTimeAsync(0);
    expect(diagnostics.details.runtimeProcessingLastObservedFailedOperation).toBe(secondOperation);
    expect(JSON.stringify(entry)).toBe(snapshot);
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
  });

  it("keeps observed failures local to concurrent invocations for the same member", async () => {
    const left = harness();
    const right = harness();
    const leftDiagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    const rightDiagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    const leftFailure = Object.freeze(new Error("Synthetic retained-target failure"));
    const rightFailure = Object.freeze(new Error("Synthetic launch failure"));
    left.container.resolveRetainedStandbySlot.mockRejectedValueOnce(leftFailure);
    right.container.startSupervisedInvocation.mockRejectedValueOnce(rightFailure);
    const input = { ...request, admission: response(owner({ phase: "starting" }), "claimed") };
    const results = await Promise.allSettled([
      ensurePostgresRuntimeProcessing(left.source, input, leftDiagnostics),
      ensurePostgresRuntimeProcessing(right.source, input, rightDiagnostics),
    ]);
    expect(results).toEqual([
      { status: "rejected", reason: leftFailure }, { status: "rejected", reason: rightFailure },
    ]);
    expect(leftDiagnostics.details.runtimeProcessingLastObservedFailedOperation).toBe("resolve_retained_target");
    expect(rightDiagnostics.details.runtimeProcessingLastObservedFailedOperation).toBe("start_invocation");
    expect(commandHostedRuntimeOwner).not.toHaveBeenCalled();
  });

  it.each(["off", "allocate"])("cold-starts background without claiming pristine standby capacity (pool %s)", async mode => {
    const { source, container } = harness();
    const starting = owner({ phase: "starting", processingMode: "system_mailbox", runnerContainerName: null, workspaceVersion: null });
    const claimReadyStandby = vi.fn();
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) => {
      if (command.operation === "claim") return response(starting, "claimed");
      return response({ ...starting, runnerContainerName: target }, "updated");
    });
    expect(await ensurePostgresRuntimeProcessing({ ...source, HOSTED_EXECUTION_STANDBY_MODE: mode,
      STANDBY_COORDINATOR: { getByName: () => ({ claimReadyStandby, ensureReadyStandby: vi.fn(), reportStandbySlotStopped: vi.fn() }) },
    }, { ...request, processingMode: "system_mailbox", orchestration: { triggeredByWebDirect: true } })).toMatchObject({ kind: "runtime_processing_accepted", action: "started" });
    expect(claimReadyStandby).not.toHaveBeenCalled();
    expect(container.ensureReadyForProcessing).toHaveBeenCalledOnce();
    expect(container.startSupervisedInvocation).toHaveBeenCalledOnce();
  });

  it.each(["claimed", "empty"] as const)("finishes exact background retirement before foreground allocation (standby %s)", async poolOutcome => {
    const { source, container, binding } = harness();
    const starting = owner({ phase: "starting", processingMode: "system_mailbox", workspaceVersion: null });
    const retiring = { ...starting, phase: "retiring" as const };
    const fresh = owner({ attemptId: "attempt-b", generation: "2", phase: "starting", workspaceVersion: null,
      allocationId: "standby-claim-22222222-2222-4222-8222-222222222222", runnerContainerName: null });
    const standbyTarget = `runner--v-release_1--${"3".repeat(32)}`;
    const coldTarget = `runner--v-release_1--${fresh.allocationId!.slice("standby-claim-".length).replaceAll("-", "")}`;
    const claimReadyStandby = vi.fn(async () => poolOutcome === "claimed"
      ? { outcome: "claimed" as const, slotName: standbyTarget }
      : { outcome: "no_ready_slot" as const });
    let stop: (() => void) | undefined;
    container.retireStandbySlot.mockImplementation(() => new Promise(resolve => { stop = () => resolve({ retired: true }); }));
    container.readStandbySlotBinding.mockResolvedValue({ ...binding, state: "retired", userId: null, claimId: null });
    let released = false;
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) => {
      if (command.operation === "claim") return released ? response(fresh, "claimed") : response(retiring);
      if (command.operation === "release") { released = true; return response(null, "updated"); }
      if (command.operation === "select_target") return response({ ...fresh, runnerContainerName: command.runnerContainerName }, "updated");
      return response(retiring, "updated");
    });
    const result = ensurePostgresRuntimeProcessing({ ...source, HOSTED_EXECUTION_STANDBY_MODE: "allocate",
      STANDBY_COORDINATOR: { getByName: () => ({ claimReadyStandby, ensureReadyStandby: vi.fn(), reportStandbySlotStopped: vi.fn() }) },
    }, { ...request, conversationWorkPending: true, admission: response(starting) });
    await vi.waitFor(() => expect(container.retireStandbySlot).toHaveBeenCalledOnce());
    expect(released).toBe(false);
    expect(claimReadyStandby).not.toHaveBeenCalled();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
    stop!();
    expect(await result).toMatchObject({ kind: "runtime_processing_accepted", action: "started", runtimeAttemptId: "attempt-b" });
    expect(container.retireStandbySlot).toHaveBeenCalledWith({ claimId: allocationId, target: { slotName: target, userId: request.userId } });
    expect(container.bindStandbySlot).toHaveBeenCalledWith(expect.objectContaining({ slotName: poolOutcome === "claimed" ? standbyTarget : coldTarget }));
    expect(claimReadyStandby).toHaveBeenCalledOnce();
    expect(container.startSupervisedInvocation).toHaveBeenCalledOnce();
  });

  it("rechecks starting ownership promptly when an older Web owner cannot prioritize yet", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:05Z"));
    const { source, container } = harness();
    const starting = owner({ phase: "starting", processingMode: "system_mailbox", workspaceVersion: null });
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(starting));
    expect(await ensurePostgresRuntimeProcessing(source, { ...request, admission: response(starting) }))
      .toMatchObject({ kind: "retry_later", retryAt: new Date(Date.now() + 1_000).toISOString() });
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
  });

  it.each(["claimed", "existing"] as const)("continues from completed background ownership to a %s successor without a retry", async status => {
    const { source, container } = harness();
    const completed = owner({ processingMode: "system_mailbox", phase: "retiring", completedAt: new Date().toISOString() });
    const successor = owner({ attemptId: "attempt-b", generation: "2", phase: status === "claimed" ? "starting" : "active" });
    container.readSupervisedInvocation.mockResolvedValue({ attemptId: "attempt-a", generation: "1", state: "completed" });
    // Another completion caller may already have released the old generation.
    vi.mocked(recordHostedRuntimeOwnerCompletion).mockResolvedValueOnce({ completed: false });
    vi.mocked(commandHostedRuntimeOwner)
      .mockResolvedValueOnce(response(completed))
      .mockImplementation(async ({ command }) => command.operation === "claim"
        ? response(successor, status) : response(null, command.operation === "release_completed" ? "stale" : "updated"));
    expect(await ensurePostgresRuntimeProcessing(source, request)).toMatchObject({
      kind: "runtime_processing_accepted", runtimeAttemptId: "attempt-b",
      action: status === "claimed" ? "started" : "woken",
    });
    expect(recordHostedRuntimeOwnerCompletion).toHaveBeenCalledWith(expect.objectContaining({
      attemptId: "attempt-a", generation: "1", settledRunnerContainerName: target,
    }));
    expect(container.startSupervisedInvocation).toHaveBeenCalledTimes(status === "claimed" ? 1 : 0);
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation)).not.toContain("release_completed");
  });

  it("uses the command budget for native readiness while preserving the Web callback timeout", async () => {
    vi.useFakeTimers();
    const { source, container } = harness();
    const starting = owner({ phase: "starting" });
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(starting, "updated"));
    container.ensureReadyForProcessing.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 12_000));
      return { kind: "ready" };
    });
    const result = ensurePostgresRuntimeProcessing({ ...source, HOSTED_EXECUTION_WEB_CONTROL_TIMEOUT_MS: "10000" }, { ...request, admission: response(starting, "claimed") });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await result).toMatchObject({ kind: "runtime_processing_accepted", action: "started" });
    expect(container.startSupervisedInvocation).toHaveBeenCalledOnce();
    expect(commandHostedRuntimeOwner).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 7_000 }));
  });

  it("bounds a Web callback independently of the longer command budget", async () => {
    vi.useFakeTimers();
    const { source, container } = harness();
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(() => new Promise(() => {}));
    const result = ensurePostgresRuntimeProcessing({ ...source, HOSTED_EXECUTION_WEB_CONTROL_TIMEOUT_MS: "10000" }, request, diagnostics);
    await vi.advanceTimersByTimeAsync(10_000);
    const retry = await result;
    expect(retry).toMatchObject({ kind: "retry_later" });
    expect(buildRuntimeProcessingSummaryEntry(diagnostics, retry, Date.now()).redactedJson).toMatchObject({
      runtimeProcessingOutcome: "retry_later", runtimeProcessingLastObservedFailedOperation: "owner_claim",
    });
    expect(commandHostedRuntimeOwner).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 10_000 }));
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
  });

  it.each(["updated", "stale"] as const)("re-admits after exact retirement even when a competing release makes ours %s", async status => {
    const { source, container, binding } = harness();
    const retiring = owner({ phase: "retiring" });
    const successor = owner({ attemptId: "attempt-b", generation: "2" });
    container.readStandbySlotBinding.mockResolvedValue({ ...binding, state: "retired", userId: null, claimId: null });
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) => {
      if (command.operation === "release") return response(null, status);
      if (command.operation === "claim") return response(successor);
      return response(retiring, "updated");
    });
    const result = await ensurePostgresRuntimeProcessing(source, { ...request, admission: response(retiring) });
    expect(result).toMatchObject({ kind: "runtime_processing_accepted", action: "woken", runtimeAttemptId: "attempt-b" });
    expect(container.retireStandbySlot).toHaveBeenCalledOnce();
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation))
      .toEqual(["retire", "release", "claim"]);
  });

  it("re-admits immediately when another request already retired and replaced the background owner", async () => {
    const { source, container } = harness();
    const retiring = owner({ phase: "retiring", processingMode: "system_mailbox", workspaceVersion: null });
    const successor = owner({ attemptId: "attempt-b", generation: "2" });
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) => command.operation === "retire"
      ? response(null, "stale") : response(successor));
    expect(await ensurePostgresRuntimeProcessing(source, { ...request, admission: response(retiring) }))
      .toMatchObject({ kind: "runtime_processing_accepted", action: "woken", runtimeAttemptId: "attempt-b" });
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation)).toEqual(["retire", "claim"]);
  });

  it("does not spin or launch when a stale release leaves the same owner pinned", async () => {
    const { source, container, binding } = harness();
    const retiring = owner({ phase: "retiring", processingMode: "system_mailbox", workspaceVersion: null });
    container.readStandbySlotBinding.mockResolvedValue({ ...binding, state: "retired", userId: null, claimId: null });
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) => response(retiring,
      command.operation === "retire" ? "updated" : command.operation === "release" ? "stale" : "existing"));
    expect(await ensurePostgresRuntimeProcessing(source, { ...request, admission: response(retiring) })).toMatchObject({ kind: "retry_later" });
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation)).toEqual(["retire", "release", "claim"]);
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
  });

  it("keeps foreground fenced when stopping a preempted background container fails", async () => {
    const { source, container } = harness();
    const retiring = owner({ phase: "retiring", processingMode: "system_mailbox", workspaceVersion: null });
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(retiring, "updated"));
    container.retireStandbySlot.mockRejectedValue(new Error("synthetic uncertain stop"));
    await expect(ensurePostgresRuntimeProcessing(source, { ...request, admission: response(retiring) })).rejects.toThrow("synthetic uncertain stop");
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation)).toEqual(["retire"]);
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
  });

  it.each(["updated", "stale"] as const)("replaces a retired retained target in the same request after %s acknowledgment", async status => {
    const { source, container, binding } = harness();
    const completed = owner({ processingMode: "system_mailbox", phase: "retiring", completedAt: new Date().toISOString() });
    const retained = owner({ attemptId: "attempt-b", generation: "2", phase: "starting", workspaceVersion: null });
    const fresh = owner({ attemptId: "attempt-c", generation: "3", phase: "starting", workspaceVersion: null,
      runnerContainerName: null, allocationId: "standby-claim-22222222-2222-4222-8222-222222222222" });
    const claims = [completed, retained, fresh];
    container.readSupervisedInvocation.mockResolvedValue({ attemptId: "attempt-a", generation: "1", state: "completed" });
    const retired = { ...binding, state: "retired" as const, claimId: null, userId: null };
    container.resolveRetainedStandbySlot.mockResolvedValue(retired);
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) => {
      if (command.operation === "claim") {
        const current = claims.shift();
        if (!current) throw new Error("Unexpected extra admission.");
        return response(current, current === completed ? "existing" : "claimed");
      }
      if (command.operation === "select_target") return response({ ...fresh, runnerContainerName: command.runnerContainerName }, "updated");
      if (command.operation === "target_retired") return response(null, status);
      return response(null, "updated");
    });
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    expect(await ensurePostgresRuntimeProcessing(source, request, diagnostics)).toMatchObject({
      kind: "runtime_processing_accepted", runtimeAttemptId: "attempt-c", action: "started",
    });
    // The slot asserted this exact retirement under its lock; no second stop or readback.
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
    expect(container.readStandbySlotBinding).not.toHaveBeenCalled();
    expect(container.startSupervisedInvocation).toHaveBeenCalledOnce();
    const operations = vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation);
    expect(operations).toEqual(["claim", "claim", "target_retired", "claim", "select_target", "accepted"]);
    expect(commandHostedRuntimeOwner).toHaveBeenCalledWith(expect.objectContaining({
      command: { operation: "target_retired", runnerContainerName: target },
    }));
    // The first target decision names the path; the successor shows in select/bind.
    expect(diagnostics.orchestration).toEqual({
      runtimeOwnerClaimElapsedMs: expect.any(Number), runnerTargetPathKind: "retained_retired",
      runnerTargetReconcileElapsedMs: expect.any(Number), runnerTargetRetireElapsedMs: expect.any(Number),
      runnerTargetSelectElapsedMs: expect.any(Number), runnerTargetBindElapsedMs: expect.any(Number),
      containerReadinessElapsedMs: expect.any(Number), invocationStartElapsedMs: expect.any(Number),
    });
  });

  it("retries a lost target-retired response through fresh admission without stopping the successor", async () => {
    const { source, container, binding } = harness();
    const retained = owner({ phase: "starting", workspaceVersion: null });
    const successor = owner({ attemptId: "attempt-b", generation: "2",
      runnerContainerName: `runner--v-release_1--${"2".repeat(32)}` });
    container.resolveRetainedStandbySlot.mockResolvedValue({ ...binding, state: "retired", claimId: null, userId: null });
    vi.mocked(commandHostedRuntimeOwner).mockRejectedValueOnce(new DOMException("Response lost", "TimeoutError"))
      .mockImplementation(async ({ command }) => response(command.operation === "claim" ? successor : null,
        command.operation === "claim" ? "existing" : "stale"));
    const input = { ...request, admission: response(retained, "claimed") };
    expect(await ensurePostgresRuntimeProcessing(source, input)).toMatchObject({ kind: "retry_later" });
    expect(container.ensureProcessing).not.toHaveBeenCalled();
    expect(await ensurePostgresRuntimeProcessing(source, input)).toMatchObject({
      kind: "runtime_processing_accepted", runtimeAttemptId: "attempt-b", action: "woken",
    });
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation))
      .toEqual(["target_retired", "target_retired", "claim"]);
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
  });

  it.each(["unchanged", "blocked", "foreign"] as const)("revalidates %s canonical admission after completed-owner recovery", async state => {
    const { source, container } = harness();
    const completed = owner({ processingMode: "system_mailbox", phase: "retiring", completedAt: new Date().toISOString() });
    container.readSupervisedInvocation.mockResolvedValue({ attemptId: "attempt-a", generation: "1", state: "completed" });
    vi.mocked(recordHostedRuntimeOwnerCompletion).mockResolvedValueOnce({ completed: false });
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValueOnce(response(completed))
      .mockResolvedValue(state === "blocked" ? response(null, "blocked")
        : response(state === "foreign" ? { ...completed, userId: "other-member", generation: "2" } : completed));
    const result = ensurePostgresRuntimeProcessing(source, request);
    if (state === "foreign") await expect(result).rejects.toThrow("different member");
    else await expect(result).resolves.toMatchObject({ kind: "retry_later" });
    expect(commandHostedRuntimeOwner).toHaveBeenCalledTimes(2);
    expect(recordHostedRuntimeOwnerCompletion).toHaveBeenCalledOnce();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
  });

  it("bounds same-request recovery when other callers keep advancing the completed owner", async () => {
    const { source, container } = harness();
    let generation = 0;
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async () => {
      generation += 1;
      return response(owner({ attemptId: `attempt-${generation}`, generation: String(generation),
        phase: "retiring", completedAt: new Date().toISOString() }));
    });
    container.readSupervisedInvocation.mockImplementation(async () => ({ attemptId: `attempt-${generation}`,
      generation: String(generation), state: "completed" }));
    expect(await ensurePostgresRuntimeProcessing(source, request)).toMatchObject({ kind: "retry_later" });
    expect(commandHostedRuntimeOwner).toHaveBeenCalledTimes(3);
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
  });

  it("keeps a retiring target pinned when native retirement is not confirmed", async () => {
    const { source, container, binding } = harness();
    const retiring = owner({ phase: "retiring", workspaceVersion: null });
    // The exact-stop readback does not confirm retirement.
    container.readStandbySlotBinding.mockResolvedValue({ ...binding, state: "retiring" });
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(retiring, "updated"));
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    expect(await ensurePostgresRuntimeProcessing(source, { ...request, admission: response(retiring) }, diagnostics))
      .toMatchObject({ kind: "retry_later" });
    expect(diagnostics.details.runtimeProcessingRetryReason).toBe("retirement_pending");
    expect(container.retireStandbySlot).toHaveBeenCalledOnce();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation)).toEqual(["retire"]);
  });

  it("bounds a completion acknowledgment wait without launching a successor", async () => {
    vi.useFakeTimers();
    const { source, container } = harness();
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(owner({ phase: "retiring", completedAt: new Date().toISOString() })));
    container.readSupervisedInvocation.mockResolvedValue({ attemptId: "attempt-a", generation: "1", state: "completed" });
    let complete!: (value: { completed: true }) => void;
    vi.mocked(recordHostedRuntimeOwnerCompletion).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    const result = ensurePostgresRuntimeProcessing(source, { ...request, commandTimeoutMs: 2_000 }, diagnostics);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await result).toMatchObject({ kind: "retry_later" });
    expect(diagnostics.details.runtimeProcessingRetryReason).toBe("command_budget_exhausted");
    expect(diagnostics.details.runtimeProcessingLastObservedFailedOperation).toBe("complete_invocation");
    complete({ completed: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(commandHostedRuntimeOwner).toHaveBeenCalledOnce();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
  });

  it("returns a retry at command expiry without retiring or launching the uncertain owner", async () => {
    vi.useFakeTimers();
    const { source, container } = harness();
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValueOnce(response(owner({ phase: "starting" }), "claimed"))
      .mockResolvedValue(response(owner({ phase: "starting" }), "updated"));
    let ready!: (value: { kind: "ready" }) => void;
    container.ensureReadyForProcessing.mockImplementation(() => new Promise(resolve => { ready = resolve; }));
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    const result = ensurePostgresRuntimeProcessing(source, { ...request, commandTimeoutMs: 2_000 }, diagnostics);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await result).toMatchObject({ kind: "retry_later" });
    expect(diagnostics.details.runtimeProcessingRetryReason).toBe("command_budget_exhausted");
    expect(diagnostics.details.runtimeProcessingLastObservedFailedOperation).toBe("container_readiness");
    ready({ kind: "ready" });
    await vi.advanceTimersByTimeAsync(0);
    expect(diagnostics.details.runtimeProcessingLastObservedFailedOperation).toBe("container_readiness");
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation))
      .not.toContain("release");
  });

  it("forwards complete mailbox wake coverage to the existing exact runtime", async () => {
    const { source, container } = harness();
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(owner(), "existing"));
    const mailboxWakeHighWater = { conversation: "4", system: "2" };
    expect(await ensurePostgresRuntimeProcessing(source, { ...request, mailboxWakeHighWater }))
      .toMatchObject({ kind: "runtime_processing_accepted", action: "woken" });
    expect(container.ensureProcessing).toHaveBeenCalledWith(expect.objectContaining({
      activeRuntime: expect.objectContaining({ mailboxWakeHighWater }),
    }));
  });

  it("retains an ambiguously accepted launch after execution timeout", async () => {
    const { source, container } = harness();
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValueOnce(response(owner({ phase: "starting" }), "claimed"))
      .mockResolvedValue(response(owner({ phase: "starting" }), "updated"));
    container.startSupervisedInvocation.mockRejectedValue(new DOMException("Synthetic timeout", "TimeoutError"));
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    expect(await ensurePostgresRuntimeProcessing(source, request, diagnostics)).toMatchObject({ kind: "retry_later" });
    expect(diagnostics.details.runtimeProcessingRetryReason).toBe("container_rpc_timeout");
    expect(diagnostics.details.runtimeProcessingLastObservedFailedOperation).toBe("start_invocation");
    expect(container.startSupervisedInvocation).toHaveBeenCalledOnce();
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation))
      .toEqual(["claim"]);
    // The next command observes that exact live owner rather than launching again.
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(owner()));
    const wakeDiagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    expect(await ensurePostgresRuntimeProcessing(source, request, wakeDiagnostics)).toMatchObject({ kind: "runtime_processing_accepted", action: "woken" });
    expect(wakeDiagnostics.details).not.toHaveProperty("runtimeProcessingLastObservedFailedOperation");
    expect(container.startSupervisedInvocation).toHaveBeenCalledOnce();
  });

  it("defers a busy readiness result without launching or retiring the retained target", async () => {
    const { source, container } = harness();
    container.ensureReadyForProcessing.mockResolvedValue({ kind: "cleanup_unsettled" });
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(owner({ phase: "starting" }), "claimed"));
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    await expect(ensurePostgresRuntimeProcessing(source, request, diagnostics)).resolves.toMatchObject({ kind: "retry_later" });
    expect(diagnostics.details.runtimeProcessingRetryReason).toBe("container_not_ready");
    expect(diagnostics.details).not.toHaveProperty("runtimeProcessingLastObservedFailedOperation");
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation)).toEqual(["claim"]);
  });

  it("retires a foreground start whose readiness rejects before launch and starts its successor in the same command", async () => {
    const { source, container, binding } = harness();
    container.ensureReadyForProcessing.mockRejectedValueOnce(new Error("Synthetic readiness failure"));
    container.readStandbySlotBinding.mockResolvedValueOnce({ ...binding, state: "retired", claimId: null, userId: null });
    // Release clears the assignment, so the successor carries a new allocation and no target.
    const successorAllocationId = "standby-claim-22222222-2222-4222-8222-222222222222";
    const successor = owner({ attemptId: "attempt-b", generation: "2", phase: "starting", workspaceVersion: null,
      allocationId: successorAllocationId, runnerContainerName: null });
    let claims = 0;
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) => {
      if (command.operation === "claim") return response((claims += 1) === 1 ? owner({ phase: "starting", workspaceVersion: null }) : successor, "claimed");
      return response(command.operation === "select_target" ? { ...successor, runnerContainerName: command.runnerContainerName } : null, "updated");
    });
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    const enteredAt = Date.now();
    const result = await ensurePostgresRuntimeProcessing(source, request, diagnostics);
    expect(result).toMatchObject({ kind: "runtime_processing_accepted", action: "started", runtimeAttemptId: "attempt-b" });
    // The failed attempt launched nothing; only its exact target is stopped.
    expect(container.retireStandbySlot).toHaveBeenCalledExactlyOnceWith({ claimId: allocationId, target: { slotName: target, userId: request.userId } });
    expect(container.startSupervisedInvocation).toHaveBeenCalledTimes(1);
    const successorTarget = `runner--v-release_1--${successorAllocationId.slice("standby-claim-".length).replaceAll("-", "")}`;
    expect(successorTarget).not.toBe(target);
    expect(container.bindStandbySlot).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ claimId: successorAllocationId, slotName: successorTarget }));
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command))
      .toMatchObject([{ operation: "claim" }, { operation: "retire", attemptId: "attempt-a", generation: "1", completed: false },
        { operation: "release", attemptId: "attempt-a", generation: "1", runnerContainerName: target },
        { operation: "claim" }, { operation: "select_target", attemptId: "attempt-b", runnerContainerName: successorTarget },
        { operation: "accepted", attemptId: "attempt-b", generation: "2" }]);
    expect(buildRuntimeProcessingSummaryEntry(diagnostics, result, enteredAt)).toMatchObject({ level: "info", redactedJson: {
      runtimeProcessingOutcome: "runtime_processing_accepted", runtimeProcessingLastObservedFailedOperation: "container_readiness" } });
  });

  it("keeps a failed foreground start pinned when its target stop is not proven", async () => {
    const { source, container } = harness();
    container.ensureReadyForProcessing.mockRejectedValueOnce(new Error("Synthetic readiness failure"));
    vi.mocked(commandHostedRuntimeOwner)
      .mockResolvedValueOnce(response(owner({ phase: "starting", workspaceVersion: null }), "claimed"))
      .mockResolvedValue(response(null, "updated"));
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    // The harness slot still reads as bound after the retirement request.
    await expect(ensurePostgresRuntimeProcessing(source, request, diagnostics)).resolves.toMatchObject({ kind: "retry_later" });
    expect(diagnostics.details.runtimeProcessingRetryReason).toBe("retirement_pending");
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation)).toEqual(["claim", "retire"]);
  });

  it.each([
    ["a background start, which foreground priority may have rejected", "system_mailbox", "claimed_here", new Error("Synthetic readiness failure")],
    ["a supplied claim, which another command may have launched", "default", "supplied", new Error("Synthetic readiness failure")],
    ["a readiness deadline, which leaves the start in flight", "default", "claimed_here", Object.assign(new Error("Synthetic readiness deadline"), { name: "TimeoutError" })],
  ] as const)("leaves %s to the startup deadline", async (_label, processingMode, admission, failure) => {
    const { source, container } = harness();
    container.ensureReadyForProcessing.mockRejectedValueOnce(failure);
    const claimed = response(owner({ phase: "starting", processingMode, workspaceVersion: null }), "claimed");
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(claimed);
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    const enteredAt = Date.now();
    const settled = await ensurePostgresRuntimeProcessing(source, {
      ...request, processingMode, ...(admission === "supplied" ? { admission: claimed } : {}),
    }, diagnostics).then(result => ({ result }), (error: unknown) => ({ error }));
    if (failure.name === "TimeoutError") {
      expect(settled).toMatchObject({ result: { kind: "retry_later" } });
      expect(diagnostics.details.runtimeProcessingRetryReason).toBe("container_rpc_timeout");
    } else {
      // The thrown object and its redacted summary are unchanged.
      expect(settled).toEqual({ error: failure });
      expect(buildRuntimeProcessingSummaryEntry(diagnostics, undefined, enteredAt).redactedJson).toEqual({
        runtimeProcessingActiveMode: processingMode, runtimeProcessingLastObservedFailedOperation: "container_readiness",
        runtimeProcessingStage: "fresh_start", runtimeProcessingOutcome: "threw", runtimeProcessingElapsedMs: expect.any(Number) });
    }
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation))
      .toEqual(admission === "supplied" ? [] : ["claim"]);
  });

  it("always lets the slot prepare launch, whatever readiness advertises", async () => {
    const { source, container } = harness();
    container.ensureReadyForProcessing.mockResolvedValue({ kind: "ready" });
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) =>
      response(owner({ phase: "starting" }), command.operation === "claim" ? "claimed" : "updated"));
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    expect(await ensurePostgresRuntimeProcessing(source, request, diagnostics)).toMatchObject({ action: "started" });
    expect(diagnostics.details).not.toHaveProperty("runtimeProcessingLastObservedFailedOperation");
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation))
      .toEqual(["claim", "accepted"]);
    expect(container.startSupervisedInvocation).toHaveBeenCalledWith(expect.objectContaining({
      launch: expect.objectContaining({ providerEgressTokenHash: null }),
    }));
    expect(diagnostics.orchestration).toEqual({
      runtimeOwnerClaimElapsedMs: expect.any(Number), runnerTargetPathKind: "retained_warm",
      runnerTargetReconcileElapsedMs: expect.any(Number), containerReadinessElapsedMs: expect.any(Number),
      invocationStartElapsedMs: expect.any(Number),
    });
  });

  it.each([
    ["missing-owner", "claim_blocked"],
    ["uncertain-wake", "wake_unconfirmed"],
  ] as const)("records the actual bounded retry reason for %s", async (scenario, reason) => {
    const { source, container } = harness();
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(scenario === "missing-owner" ? null : owner()));
    if (scenario === "uncertain-wake") container.ensureProcessing.mockRejectedValueOnce(new Error("synthetic transport failure"));
    await expect(ensurePostgresRuntimeProcessing(source, request, diagnostics)).resolves.toMatchObject({ kind: "retry_later" });
    expect(diagnostics.details.runtimeProcessingRetryReason).toBe(reason);
    if (scenario === "uncertain-wake") expect(diagnostics).toMatchObject({ attemptId: "attempt-a", leaseGeneration: "1", stage: "active_wake" });
  });

  it.each([
    ["2026-01-01T00:01:05.000Z", 60_000],
    [undefined, HOSTED_RUNTIME_START_BUDGET_INTERVAL_MS],
    ["unreadable", HOSTED_RUNTIME_START_BUDGET_INTERVAL_MS],
  ] as const)("defers an exhausted start budget (%s)", async (retryAt, delayMs) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:05Z"));
    const { source, container } = harness();
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue({
      ...response(null, "blocked"), blockedReason: "start_budget", retryAt,
    });
    await expect(ensurePostgresRuntimeProcessing(source, request, diagnostics)).resolves.toEqual({
      kind: "retry_later", retryAt: new Date(Date.now() + delayMs).toISOString(),
    });
    expect(diagnostics.details.runtimeProcessingRetryReason).toBe("start_budget_exhausted");
    expect(commandHostedRuntimeOwner).toHaveBeenCalledOnce();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
    expect(container.bindStandbySlot).not.toHaveBeenCalled();
  });

  it.each([
    ["admission", "admission_blocked", HOSTED_RUNTIME_ADMISSION_BLOCKED_RETRY_MS],
    [undefined, "claim_blocked", 3_000],
  ] as const)("spaces a blocked claim by its Web reason (%s)", async (blockedReason, reason, delayMs) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:05Z"));
    const { source, container } = harness();
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue({
      ...response(null, "blocked"), ...(blockedReason ? { blockedReason } : {}),
    });
    await expect(ensurePostgresRuntimeProcessing(source, request, diagnostics)).resolves.toEqual({
      kind: "retry_later", retryAt: new Date(Date.now() + delayMs).toISOString(),
    });
    expect(diagnostics.details.runtimeProcessingRetryReason).toBe(reason);
    expect(commandHostedRuntimeOwner).toHaveBeenCalledOnce();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
  });

  it.each([undefined, "false", "true"])("starts a new Postgres member without the retired deployment flag (%s)", async flag => {
    const { source, container } = harness();
    const legacy = vi.fn(() => { throw new Error("Legacy namespace must not be accessed."); });
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) =>
      response(owner({ phase: "starting", workspaceVersion: null }), command.operation === "claim" ? "claimed" : "updated"));
    expect(await ensurePostgresRuntimeProcessing({ ...source, HOSTED_RUNTIME_POSTGRES_ENABLED: flag,
      USER_RUNNER: { getByName: legacy } }, request))
      .toMatchObject({ kind: "runtime_processing_accepted", action: "started" });
    expect(legacy).not.toHaveBeenCalled();
    expect(container.startSupervisedInvocation).toHaveBeenCalledOnce();
  });

  it("wakes the exact live owner and forwards foreground promotion in place", async () => {
    const { source, container } = harness();
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(owner({ processingMode: "system_mailbox" })));
    expect(await ensurePostgresRuntimeProcessing(source, { ...request, voiceCallId: "call-synthetic" })).toMatchObject({ kind: "runtime_processing_accepted", action: "woken", runtimeAttemptId: "attempt-a" });
    expect(container.ensureProcessing).toHaveBeenCalledWith(expect.objectContaining({ activeRuntime: expect.objectContaining({ attemptId: "attempt-a", leaseGeneration: "1", requestedProcessingMode: "default", voiceCallId: "call-synthetic" }) }));
    expect(container.readSupervisedInvocation).not.toHaveBeenCalled();
    expect(container.readActiveRuntimeUserFence).not.toHaveBeenCalled();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
  });

  it("still preempts retention when foreground work requests processing", async () => {
    const { source, container, binding } = harness();
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValueOnce(response(owner({ processingMode: "inbox_media_retention" })))
      .mockResolvedValue(response(null, "updated"));
    container.readStandbySlotBinding.mockResolvedValue({ ...binding, state: "retired", claimId: null, userId: null });
    expect(await ensurePostgresRuntimeProcessing(source, request)).toMatchObject({ kind: "retry_later" });
    expect(container.ensureProcessing).not.toHaveBeenCalled();
    expect(container.retireStandbySlot).toHaveBeenCalledOnce();
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation)).toEqual(["claim", "retire", "release", "claim"]);
  });

  it.each(["default", "system_mailbox"] as const)("recovers an inactive %s owner before admitting retention", async processingMode => {
    const { source, container, binding } = harness();
    const failed = owner({ processingMode, lastErrorCode: "runtime_error" });
    const successor = owner({ attemptId: "attempt-b", generation: "2", processingMode: "inbox_media_retention", phase: "starting" });
    container.readSupervisedInvocation.mockResolvedValue({ attemptId: "attempt-a", generation: "1", state: "registered" });
    container.readStandbySlotBinding.mockResolvedValue({ ...binding, state: "retired", claimId: null, userId: null });
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) =>
      command.operation === "claim" ? response(successor, "claimed") : response(successor, "updated"));

    expect(await ensurePostgresRuntimeProcessing(source, { ...request, processingMode: "inbox_media_retention", admission: response(failed) }))
      .toMatchObject({ kind: "runtime_processing_accepted", action: "started", runtimeAttemptId: "attempt-b" });
    expect(container.readActiveRuntimeUserFence).toHaveBeenCalledOnce();
    expect(container.ensureProcessing).not.toHaveBeenCalled();
    expect(container.retireStandbySlot).toHaveBeenCalledOnce();
    expect(container.startSupervisedInvocation).toHaveBeenCalledOnce();
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation))
      .toEqual(["retire", "release", "claim", "accepted"]);
    expect(commandHostedRuntimeOwner).toHaveBeenCalledWith(expect.objectContaining({
      command: { operation: "retire", attemptId: "attempt-a", generation: "1", completed: false },
    }));
  });

  it.each(["active", "mismatch", "unavailable", "starting"] as const)("preserves the owner during conflicting retention admission (%s)", async scenario => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:05Z"));
    const { source, container } = harness();
    const current = owner({ processingMode: "system_mailbox", ...(scenario === "starting" ? { phase: "starting" } : {}) });
    if (scenario === "active" || scenario === "mismatch") {
      container.readActiveRuntimeUserFence.mockResolvedValue({ active: true, userId: request.userId,
        attemptId: scenario === "active" ? "attempt-a" : "attempt-b", leaseGeneration: "1" });
    } else if (scenario === "unavailable") {
      container.readActiveRuntimeUserFence.mockRejectedValue(new Error("synthetic liveness unavailable"));
    }
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };

    const retry = await ensurePostgresRuntimeProcessing(source, { ...request, processingMode: "inbox_media_retention", admission: response(current) }, diagnostics);
    expect(retry).toMatchObject({ kind: "retry_later" });
    expect(container.readActiveRuntimeUserFence).toHaveBeenCalledOnce();
    expect(diagnostics.details.runtimeProcessingRetryReason).toBe(scenario === "starting" ? "starting_fence_preserved" : "processing_mode_conflict");
    expect(commandHostedRuntimeOwner).not.toHaveBeenCalled();
    expect(container.ensureProcessing).not.toHaveBeenCalled();
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
    if (scenario === "starting") {
      expect(retry).toEqual({ kind: "retry_later", retryAt: new Date(Date.now() + 30_000).toISOString() });
    } else {
      // Retention waits as long as an accepted wake of the protected owner would.
      expect(await ensurePostgresRuntimeProcessing(source, { ...request, processingMode: "system_mailbox", admission: response(current) }))
        .toMatchObject({ kind: "runtime_processing_accepted", recommendedRecheckAt: retry.kind === "retry_later" ? retry.retryAt : null });
    }
  });

  it("does not discard authority when a wake acknowledgement is unknown", async () => {
    const { source, container } = harness();
    container.ensureProcessing.mockRejectedValue(new Error("synthetic lost acknowledgment"));
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(owner()));
    expect(await ensurePostgresRuntimeProcessing(source, request)).toMatchObject({ kind: "retry_later" });
    expect(commandHostedRuntimeOwner).toHaveBeenCalledTimes(1);
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
  });

  it("wakes a Web-admitted owner without a Web claim or native receipt round trip", async () => {
    const { source, container } = harness();
    const admission = response(owner({ processingMode: "system_mailbox" }));
    expect(await ensurePostgresRuntimeProcessing(source, { ...request, admission }))
      .toMatchObject({ kind: "runtime_processing_accepted", action: "woken" });
    expect(commandHostedRuntimeOwner).not.toHaveBeenCalled();
    expect(container.readSupervisedInvocation).not.toHaveBeenCalled();
    expect(container.ensureProcessing).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      activeRuntime: expect.objectContaining({ attemptId: "attempt-a", leaseGeneration: "1", requestedProcessingMode: "default" }),
    }));
  });

  it("launches a Web-created claim using the existing fenced startup path", async () => {
    const { source, container } = harness();
    const admission = response(owner({ phase: "starting", workspaceVersion: null }), "claimed");
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(owner(), "updated"));
    expect(await ensurePostgresRuntimeProcessing(source, { ...request, admission }))
      .toMatchObject({ kind: "runtime_processing_accepted", action: "started" });
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation)).toEqual(["accepted"]);
    expect(container.startSupervisedInvocation).toHaveBeenCalledOnce();
  });

  it("rejects another member's supplied admission before container work", async () => {
    const { source, container } = harness();
    await expect(ensurePostgresRuntimeProcessing(source, {
      ...request, admission: response(owner({ userId: "member-other" })),
    })).rejects.toThrow("different member");
    expect(commandHostedRuntimeOwner).not.toHaveBeenCalled();
    expect(container.ensureProcessing).not.toHaveBeenCalled();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
  });

  it("does not retire or replace a successor when supplied admission is stale", async () => {
    const { source, container } = harness();
    container.ensureProcessing.mockResolvedValue({ kind: "start-required", reason: "no-active-child" });
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(null, "stale"));
    expect(await ensurePostgresRuntimeProcessing(source, { ...request, admission: response(owner()) }))
      .toMatchObject({ kind: "retry_later" });
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command)).toEqual([
      { operation: "retire", attemptId: "attempt-a", generation: "1", completed: false },
      { operation: "claim", processingMode: "default", includeWorkspace: true, includeRuntimeCryptoContext: true },
    ]);
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
  });

  it("re-claims after a stale supplied snapshot and wakes the canonical successor", async () => {
    const { source, container } = harness();
    container.ensureProcessing.mockResolvedValueOnce({ kind: "start-required", reason: "no-active-child" });
    const successor = owner({ generation: "2", attemptId: "attempt-b" });
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) => {
      if (command.operation === "retire") return response(null, "stale");
      if (command.operation === "claim") return response(successor);
      throw new Error("Unexpected owner command.");
    });
    expect(await ensurePostgresRuntimeProcessing(source, { ...request, admission: response(owner()) }))
      .toMatchObject({ kind: "runtime_processing_accepted", action: "woken", runtimeAttemptId: "attempt-b" });
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([value]) => value.command)).toEqual([
      { operation: "retire", attemptId: "attempt-a", generation: "1", completed: false },
      { operation: "claim", processingMode: "default", includeWorkspace: true, includeRuntimeCryptoContext: true },
    ]);
    expect(container.ensureProcessing).toHaveBeenNthCalledWith(1, expect.objectContaining({
      activeRuntime: expect.objectContaining({ attemptId: "attempt-a", leaseGeneration: "1" }),
    }));
    expect(container.ensureProcessing).toHaveBeenNthCalledWith(2, expect.objectContaining({
      activeRuntime: expect.objectContaining({ attemptId: "attempt-b", leaseGeneration: "2" }),
    }));
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
  });

  it("does not reconcile a completed receipt while liveness is unknown", async () => {
    const { source, container } = harness();
    container.ensureProcessing.mockResolvedValue({ kind: "wake-unconfirmed", reason: "active-child-rejected" });
    container.readSupervisedInvocation.mockResolvedValue({ attemptId: "attempt-a", generation: "1", state: "completed" });
    container.readActiveRuntimeUserFence.mockRejectedValue(new Error("synthetic unavailable liveness"));
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(owner()));
    expect(await ensurePostgresRuntimeProcessing(source, request)).toMatchObject({ kind: "retry_later" });
    expect(commandHostedRuntimeOwner).toHaveBeenCalledTimes(1);
    expect(recordHostedRuntimeOwnerCompletion).not.toHaveBeenCalled();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
  });

  it("retains recovery when the settled completion command rejects the old owner", async () => {
    const { source, container } = harness();
    container.ensureProcessing.mockResolvedValue({ kind: "start-required", reason: "no-active-child" });
    container.readSupervisedInvocation.mockResolvedValue({ attemptId: "attempt-a", generation: "1", state: "completed" });
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(owner()));
    vi.mocked(recordHostedRuntimeOwnerCompletion).mockResolvedValueOnce({ completed: false });
    expect(await ensurePostgresRuntimeProcessing(source, request)).toMatchObject({ kind: "retry_later" });
    expect(commandHostedRuntimeOwner).toHaveBeenCalledTimes(2);
    expect(recordHostedRuntimeOwnerCompletion).toHaveBeenCalledOnce();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
  });

  it("retires retention work before replacing it with foreground work", async () => {
    const { source, container, binding } = harness();
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValueOnce(response(owner({ processingMode: "inbox_media_retention" })))
      .mockResolvedValue(response(null, "updated"));
    container.readStandbySlotBinding.mockResolvedValue({ ...binding, state: "retired", claimId: null, userId: null });
    expect(await ensurePostgresRuntimeProcessing(source, request)).toMatchObject({ kind: "retry_later" });
    expect(container.ensureProcessing).not.toHaveBeenCalled();
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation))
      .toEqual(["claim", "retire", "release", "claim"]);
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
  });

  it("does not wake foreground work in response to a retention request", async () => {
    const { source, container } = harness();
    container.readActiveRuntimeUserFence.mockResolvedValue({ active: true, userId: request.userId,
      attemptId: "attempt-a", leaseGeneration: "1" });
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(owner()));
    expect(await ensurePostgresRuntimeProcessing(source, { ...request, processingMode: "inbox_media_retention" }))
      .toMatchObject({ kind: "retry_later" });
    expect(container.ensureProcessing).not.toHaveBeenCalled();
    expect(commandHostedRuntimeOwner).toHaveBeenCalledTimes(1);
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
  });

  it("preserves the foreground-owned startup deadline and accepts an earlier ready wake", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:05Z"));
    const { source, container } = harness();
    const starting = owner({ phase: "starting", workspaceVersion: null, startedAt: "2026-01-01T00:00:00Z" });
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(starting));
    expect(await ensurePostgresRuntimeProcessing(source, request)).toEqual({
      kind: "retry_later", retryAt: "2026-01-01T00:00:30.000Z",
    });
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
    vi.setSystemTime(new Date("2026-01-01T00:00:12Z"));
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValue(response(owner()));
    expect(await ensurePostgresRuntimeProcessing(source, request)).toMatchObject({ kind: "runtime_processing_accepted", action: "woken" });
    expect(container.ensureProcessing).toHaveBeenCalledOnce();
  });

  it("fences an expired unacknowledged launch through exact native retirement before releasing it", async () => {
    const { source, container, binding } = harness();
    // The original bind might never have initialized its reserved target.
    container.readSupervisedInvocation.mockRejectedValue(new Error("synthetic uninitialized slot"));
    container.readStandbySlotBinding.mockResolvedValue({ ...binding, state: "retired", claimId: null, userId: null });
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValueOnce(response(owner({ phase: "starting", workspaceVersion: null, startedAt: "2020-01-01T00:00:00Z" })))
      .mockResolvedValue(response(null, "updated"));
    await ensurePostgresRuntimeProcessing(source, request);
    expect(container.retireStandbySlot).toHaveBeenCalledWith({ claimId: allocationId, target: { slotName: target, userId: request.userId } });
    const operations = vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation);
    expect(operations).toEqual(["claim", "retire", "release", "claim"]);
    expect(container.startSupervisedInvocation).not.toHaveBeenCalled();
  });

  it("keeps an uncertain native stop pinned", async () => {
    const { source, container } = harness();
    container.retireStandbySlot.mockRejectedValue(new Error("synthetic stop uncertainty"));
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValueOnce(response(owner({ phase: "retiring" }))).mockResolvedValue(response(null, "updated"));
    await expect(ensurePostgresRuntimeProcessing(source, request)).rejects.toThrow("stop uncertainty");
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation)).toEqual(["claim", "retire"]);
  });

  it.each(["stopped", "unknown", "retiring", "web-admitted"] as const)("reconciles a lost completion acknowledgment and starts the successor in the retained warm shell (%s)", async state => {
    const { source, container } = harness();
    container.ensureProcessing.mockResolvedValue(state === "unknown"
      ? { kind: "wake-unconfirmed", reason: "active-child-rejected" }
      : { kind: "start-required", reason: "no-active-child" });
    container.readSupervisedInvocation.mockResolvedValue({ attemptId: "attempt-a", generation: "1", state: "completed" });
    const admission = response(owner(state === "retiring" ? { phase: "retiring", completedAt: new Date().toISOString() } : {}));
    if (state !== "web-admitted") vi.mocked(commandHostedRuntimeOwner).mockResolvedValueOnce(admission);
    vi.mocked(commandHostedRuntimeOwner).mockResolvedValueOnce(response(owner({ attemptId: "attempt-b", generation: "2", phase: "starting", workspaceVersion: null }), "claimed"))
      .mockResolvedValue(response(owner({ attemptId: "attempt-b", generation: "2" }), "updated"));
    expect(await ensurePostgresRuntimeProcessing(source, { ...request, ...(state === "web-admitted" ? { admission } : {}) })).toMatchObject({ kind: "runtime_processing_accepted", runtimeAttemptId: "attempt-b" });
    expect(recordHostedRuntimeOwnerCompletion).toHaveBeenCalledWith({ source, userId: request.userId, attemptId: "attempt-a", generation: "1", settledRunnerContainerName: target });
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.some(([input]) => input.command.operation === "release_completed")).toBe(false);
    expect(container.resolveRetainedStandbySlot).toHaveBeenCalled();
    expect(container.bindStandbySlot).not.toHaveBeenCalled();
    expect(container.retireStandbySlot).not.toHaveBeenCalled();
    expect(container.ensureProcessing).toHaveBeenCalledTimes(state === "retiring" ? 0 : 1);
    expect(container.startSupervisedInvocation).toHaveBeenCalledTimes(1);
    expect(container.startSupervisedInvocation).toHaveBeenCalledWith(expect.objectContaining({
      launch: expect.objectContaining({ providerEgressTokenHash: null }),
    }));
    expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation))
      .toEqual([...(state === "web-admitted" ? [] : ["claim"]), "claim", "accepted"]);
  });
});

describe("completed demand recovery deadline", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  async function completedHarness(input: { age: number; phase?: "active" | "retiring"; fence?: "active" | "unknown" | "mismatch" | "inactive" }) {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));
    const h = harness();
    const current = owner({ phase: input.phase ?? "retiring", startedAt: new Date(Date.now() - input.age).toISOString(),
      completedAt: input.phase === "active" ? null : new Date(Date.now() - input.age).toISOString() });
    const commands: import("@murphai/hosted-execution/runtime-owner").HostedRuntimeOwnerCommand[] = [];
    const events: string[] = [];
    let retired = false;
    const stop = { outcome: "retired" as "retired" | "reject" | "unconfirmed" };
    h.container.ensureProcessing.mockResolvedValue({ kind: "start-required", reason: "no-active-child" });
    h.container.readSupervisedInvocation.mockResolvedValue({ state: "completed", attemptId: "attempt-a", generation: "1" });
    h.container.readActiveRuntimeUserFence.mockImplementation(async () => {
      if (input.fence === "unknown") throw new Error("synthetic unavailable fence");
      return input.fence === "inactive" ? { active: false, reason: "no_active_runtime" }
        : { active: true, userId: request.userId, attemptId: input.fence === "mismatch" ? "another-attempt" : "attempt-a", leaseGeneration: "1" };
    });
    h.container.retireStandbySlot.mockImplementation(async () => {
      events.push("stop");
      if (stop.outcome === "reject") throw new Error("synthetic unconfirmed stop");
      retired = stop.outcome === "retired";
      return { retired: true };
    });
    h.container.readStandbySlotBinding.mockImplementation(async () => {
      events.push("binding");
      return retired ? { ...h.binding, state: "retired", userId: null, claimId: null } : h.binding;
    });
    const completion = await vi.importActual<typeof import("../src/runtime-owner-completion.ts")>("../src/runtime-owner-completion.ts");
    vi.mocked(recordHostedRuntimeOwnerCompletion).mockImplementation(completion.recordHostedRuntimeOwnerCompletion);
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) => {
      commands.push(command);
      events.push(command.operation);
      const reply = (status: HostedRuntimeOwnerResponse["status"]) => response({ ...current }, status);
      const idle = (clear: boolean) => Object.assign(current, { phase: "idle", attemptId: null, processingMode: null, workspaceVersion: null,
        ...(clear ? { runnerContainerName: null, allocationId: null } : {}) });
      if (command.operation === "claim") {
        if (current.phase !== "idle") return reply("existing");
        Object.assign(current, { phase: "starting", attemptId: "attempt-b", generation: "2", processingMode: "default",
          allocationId: current.allocationId ?? "standby-claim-22222222-2222-4222-8222-222222222222", startedAt: new Date().toISOString(), completedAt: null });
        return reply("claimed");
      }
      if (!("attemptId" in command) || command.attemptId !== current.attemptId || command.generation !== current.generation) return reply("stale");
      if (command.operation === "complete") {
        if (command.settledRunnerContainerName !== current.runnerContainerName || current.phase === "idle"
          || current.phase === "retiring" && current.completedAt === null) return reply("stale");
        current.completedAt ??= new Date().toISOString();
        idle(false);
        return reply("updated");
      }
      if (command.operation === "retire" && current.phase !== "idle") {
        expect(command.completed).toBe(false);
        current.phase = "retiring";
        current.completedAt = null;
        return reply("updated");
      }
      if (command.operation === "release" && current.phase === "retiring" && command.runnerContainerName === current.runnerContainerName) {
        expect(retired).toBe(true);
        idle(true);
        return reply("updated");
      }
      if (command.operation === "select_target" && current.phase === "starting" && current.runnerContainerName === null) {
        current.runnerContainerName = command.runnerContainerName;
        return reply("updated");
      }
      if (command.operation === "accepted" && current.phase === "starting") {
        current.phase = "active";
        return reply("updated");
      }
      throw new Error(`Unexpected command: ${command.operation}`);
    });
    return { ...h, current, commands, events, stop };
  }

  it.each(["active", "unknown", "mismatch"] as const)("preserves warm completion inside the deadline with %s liveness", async fence => {
    const h = await completedHarness({ age: 10_000, fence });
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    expect(await ensurePostgresRuntimeProcessing(h.source, request, diagnostics)).toMatchObject({ kind: "retry_later" });
    expect(diagnostics.details.runtimeProcessingRetryReason).toBe("completion_unconfirmed");
    expect(h.commands.map(c => c.operation)).toEqual(["claim"]);
    expect(h.container.retireStandbySlot).not.toHaveBeenCalled();
    expect(h.container.ensureProcessing).not.toHaveBeenCalled();
  });

  it.each([
    { age: 1_000, phase: "retiring", delayMs: 500 },
    { age: 4_999, phase: "retiring", delayMs: 500 },
    { age: 5_000, phase: "retiring", delayMs: 3_000 },
    { age: 1_000, phase: "active", delayMs: 3_000 },
  ] as const)("rechecks an unsettled completion after $delayMs ms at age $age ($phase)", async ({ age, phase, delayMs }) => {
    const h = await completedHarness({ age, phase });
    const diagnostics: RuntimeProcessingDiagnostics = { stage: "admission", details: {} };
    expect(await ensurePostgresRuntimeProcessing(h.source, request, diagnostics))
      .toEqual({ kind: "retry_later", retryAt: new Date(Date.now() + delayMs).toISOString() });
    expect(diagnostics.details.runtimeProcessingRetryReason).toBe("completion_unconfirmed");
    expect(h.container.retireStandbySlot).not.toHaveBeenCalled();
  });

  it.each(["active", "unknown", "mismatch"] as const)("retires warm completion past the deadline with %s liveness before fresh admission", async fence => {
    const h = await completedHarness({ age: 40_000, fence });
    expect(await ensurePostgresRuntimeProcessing(h.source, request)).toMatchObject({ kind: "runtime_processing_accepted", runtimeAttemptId: "attempt-b" });
    expect(h.events.slice(0, 6)).toEqual(["claim", "retire", "stop", "binding", "release", "claim"]);
    expect(h.commands.filter(c => c.operation === "retire")).toEqual([{ operation: "retire", attemptId: "attempt-a", generation: "1", completed: false }]);
    expect(h.commands.some(c => c.operation === "complete")).toBe(false);
    expect(h.container.retireStandbySlot).toHaveBeenCalledExactlyOnceWith({ claimId: allocationId, target: { slotName: target, userId: request.userId } });
    expect(h.container.startSupervisedInvocation).toHaveBeenCalledOnce();
    expect(h.container.bindStandbySlot).toHaveBeenCalledWith(expect.objectContaining({ slotName: expect.not.stringMatching(target) }));
  });

  it.each(["reject", "unconfirmed"] as const)("keeps an unconfirmed stop cold and retries it on the next ensure: %s", async outcome => {
    const h = await completedHarness({ age: 40_000 });
    h.stop.outcome = outcome;
    if (outcome === "reject") await expect(ensurePostgresRuntimeProcessing(h.source, request)).rejects.toThrow("unconfirmed stop");
    else expect(await ensurePostgresRuntimeProcessing(h.source, request)).toMatchObject({ kind: "retry_later" });
    expect(h.current).toMatchObject({ phase: "retiring", completedAt: null, runnerContainerName: target });
    expect(h.commands.some(c => c.operation === "release" || c.operation === "complete")).toBe(false);
    h.events.length = 0;
    h.stop.outcome = "retired";
    expect(await ensurePostgresRuntimeProcessing(h.source, request)).toMatchObject({ kind: "runtime_processing_accepted", runtimeAttemptId: "attempt-b" });
    expect(h.events.slice(0, 6)).toEqual(["claim", "retire", "stop", "binding", "release", "claim"]);
    expect(h.commands.some(c => c.operation === "complete")).toBe(false);
  });

  it.each([10_000, 40_000])("uses startedAt for an active row with no completedAt: age=%s", async age => {
    const h = await completedHarness({ age, phase: "active" });
    expect(await ensurePostgresRuntimeProcessing(h.source, request)).toMatchObject({ kind: age < 30_000 ? "retry_later" : "runtime_processing_accepted" });
    expect(h.container.retireStandbySlot).toHaveBeenCalledTimes(age < 30_000 ? 0 : 1);
    expect(h.commands.some(c => c.operation === "complete")).toBe(false);
  });

  it("settles an inactive exact completed fence through complete without retirement", async () => {
    const h = await completedHarness({ age: 40_000, fence: "inactive" });
    expect(await ensurePostgresRuntimeProcessing(h.source, request)).toMatchObject({ kind: "runtime_processing_accepted", runtimeAttemptId: "attempt-b" });
    expect(h.commands.filter(c => c.operation === "complete")).toEqual([{ operation: "complete", attemptId: "attempt-a", generation: "1", settledRunnerContainerName: target, immediateRecheckRequested: false }]);
    expect(h.commands.some(c => c.operation === "retire" || c.operation === "release")).toBe(false);
    expect(h.container.retireStandbySlot).not.toHaveBeenCalled();
  });

  it("uses composite bindAndEnsureReadyForProcessing in one RPC for fresh slots", async () => {
    const h = harness();
    const freshSlot = `runner--v-release_1--${"1".repeat(32)}`;
    const bindAndEnsureReadyForProcessing = vi.fn(async (input) => ({
      binding: {
        bound: true as const,
        claimId: input.claimId,
        region: input.region,
        releaseId: input.releaseId,
        slotName: input.slotName,
        userId: input.userId,
      },
      readiness: { kind: "ready" as const },
      stage: "ready" as const,
    }));
    const compositeContainer = {
      ...h.container,
      bindAndEnsureReadyForProcessing,
    } satisfies HostedExecutionContainerStubLike;
    const source = { ...h.source, RUNNER_CONTAINER: { getByName: () => compositeContainer } };
    const startingUnassigned = owner({ phase: "starting", runnerContainerName: null, workspaceVersion: null });
    const startingSelected = owner({ phase: "starting", runnerContainerName: freshSlot, workspaceVersion: null });
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) => {
      if (command.operation === "claim") return response(startingUnassigned, "claimed");
      if (command.operation === "select_target") return response(startingSelected, "updated");
      if (command.operation === "accepted") return response({ ...startingSelected, phase: "active" }, "updated");
      throw new Error(`Unexpected command: ${command.operation}`);
    });

    await expect(ensurePostgresRuntimeProcessing(source, request)).resolves.toMatchObject({
      kind: "runtime_processing_accepted",
      action: "started",
    });
    expect(bindAndEnsureReadyForProcessing).toHaveBeenCalledOnce();
    expect(h.container.bindStandbySlot).not.toHaveBeenCalled();
    expect(h.container.ensureReadyForProcessing).not.toHaveBeenCalled();
    expect(h.container.startSupervisedInvocation).toHaveBeenCalledOnce();
  });

  it("retires in place on composite readiness_failed for an owned start and retries on unsettled cleanup", async () => {
    for (const stage of ["readiness_failed", "readiness_cleanup_unsettled"] as const) {
      vi.clearAllMocks();
      const h = harness();
      const freshSlot = `runner--v-release_1--${"1".repeat(32)}`;
      const bindAndEnsureReadyForProcessing = vi.fn(async (input) => (
        stage === "readiness_failed"
          ? {
              binding: {
                bound: true as const,
                claimId: input.claimId,
                region: input.region,
                releaseId: input.releaseId,
                slotName: input.slotName,
                userId: input.userId,
              },
              errorMessage: "synthetic container boot failure",
              stage: "readiness_failed" as const,
            }
          : {
              binding: {
                bound: true as const,
                claimId: input.claimId,
                region: input.region,
                releaseId: input.releaseId,
                slotName: input.slotName,
                userId: input.userId,
              },
              stage: "readiness_cleanup_unsettled" as const,
            }
      ));
      const compositeContainer = {
        ...h.container,
        bindAndEnsureReadyForProcessing,
        readStandbySlotBinding: vi.fn(async () => ({ ...h.binding, state: "retired" as const, userId: null, claimId: null })),
      } satisfies HostedExecutionContainerStubLike;
      const source = { ...h.source, RUNNER_CONTAINER: { getByName: () => compositeContainer } };
      const startingUnassigned = owner({ phase: "starting", runnerContainerName: null, workspaceVersion: null });
      const startingSelected = owner({ phase: "starting", runnerContainerName: freshSlot, workspaceVersion: null });
      const operations: string[] = [];
      let claims = 0;
      vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) => {
        operations.push(command.operation);
        if (command.operation === "claim") {
          claims += 1;
          return claims === 1
            ? response(startingUnassigned, "claimed")
            : response(owner({ phase: "active", runnerContainerName: freshSlot }), "existing");
        }
        if (command.operation === "select_target") return response(startingSelected, "updated");
        if (command.operation === "retire") return response({ ...startingSelected, phase: "retiring" }, "updated");
        if (command.operation === "release") return response(null, "updated");
        throw new Error(`Unexpected command: ${command.operation}`);
      });

      const result = await ensurePostgresRuntimeProcessing(source, request);
      if (stage === "readiness_failed") {
        expect(operations).toEqual(["claim", "select_target", "retire", "release", "claim"]);
        expect(compositeContainer.retireStandbySlot).toHaveBeenCalledOnce();
      } else {
        expect(result).toMatchObject({ kind: "retry_later" });
        expect(operations).toEqual(["claim", "select_target"]);
        expect(compositeContainer.retireStandbySlot).not.toHaveBeenCalled();
      }
      expect(compositeContainer.startSupervisedInvocation).not.toHaveBeenCalled();
    }
  });

  it("falls back to bindStandbySlot and ensureReadyForProcessing when composite RPC is missing during rollout", async () => {
    const h = harness();
    const freshSlot = `runner--v-release_1--${"1".repeat(32)}`;
    const bindAndEnsureReadyForProcessing = vi.fn(async () => {
      throw new Error("The Durable Object does not implement method bindAndEnsureReadyForProcessing.");
    });
    const mixedVersionContainer = {
      ...h.container,
      bindAndEnsureReadyForProcessing,
    } satisfies HostedExecutionContainerStubLike;
    const source = { ...h.source, RUNNER_CONTAINER: { getByName: () => mixedVersionContainer } };
    const startingUnassigned = owner({ phase: "starting", runnerContainerName: null, workspaceVersion: null });
    const startingSelected = owner({ phase: "starting", runnerContainerName: freshSlot, workspaceVersion: null });
    vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) => {
      if (command.operation === "claim") return response(startingUnassigned, "claimed");
      if (command.operation === "select_target") return response(startingSelected, "updated");
      if (command.operation === "accepted") return response({ ...startingSelected, phase: "active" }, "updated");
      throw new Error(`Unexpected command: ${command.operation}`);
    });

    await expect(ensurePostgresRuntimeProcessing(source, request)).resolves.toMatchObject({
      kind: "runtime_processing_accepted",
      action: "started",
    });
    expect(bindAndEnsureReadyForProcessing).toHaveBeenCalledOnce();
    expect(h.container.bindStandbySlot).toHaveBeenCalledOnce();
    expect(h.container.ensureReadyForProcessing).toHaveBeenCalledOnce();
    expect(h.container.startSupervisedInvocation).toHaveBeenCalledOnce();
  });

  describe.each(["standby", "cold"] as const)("%s conversation launch", (kind) => {
    const cases = ["one_rpc", "pending_inputs", "missing_method_fallback", "target_changed", "timeout"] as const;
    it.each(cases)("starts only once with the appropriate slot calls (%s)", async (mode) => {
      vi.useFakeTimers();
      waitForInputsReadyWithin.mockResolvedValue(mode !== "pending_inputs");
      const h = harness();
      const candidate = kind === "standby"
        ? `runner--v-release_1--${"2".repeat(32)}`
        : `runner--v-release_1--${allocationId.slice("standby-claim-".length).replaceAll("-", "")}`;
      const claimReadyStandby = vi.fn(async () => kind === "standby"
        ? { outcome: "claimed" as const, slotName: candidate }
        : { outcome: "no_ready_slot" as const });
      const coordinatorGetByName = vi.fn(() => ({
        claimReadyStandby,
        ensureReadyStandby: vi.fn(async () => ({ accepted: true as const })),
        reportStandbySlotStopped: vi.fn(async () => undefined),
      }));
      const bindReadyAndStartSupervisedInvocation = vi.fn(async (input) => {
        if (kind === "cold" && mode === "one_rpc") {
          // Readiness can finish just inside 15 s. The subsequent launch
          // still owns the remaining command budget.
          await new Promise((resolve) => setTimeout(resolve, 15_100));
        }
        if (mode === "timeout") throw new DOMException("Synthetic timeout", "TimeoutError");
        if (mode === "missing_method_fallback") {
          throw new Error("The Durable Object does not implement method bindReadyAndStartSupervisedInvocation.");
        }
        return {
          accepted: true as const,
          binding: {
            bound: true as const,
            claimId: input.claimId,
            region: input.region,
            releaseId: input.releaseId,
            slotName: input.slotName,
            userId: input.userId,
          },
          readiness: { action: "already_warm" as const, kind: "ready" as const, preparesSupervisedLaunch: true as const },
          stage: "started" as const,
        };
      });
      const bindAndEnsureReadyForProcessing = vi.fn(async (input) => ({
        binding: {
          bound: true as const,
          claimId: input.claimId,
          region: input.region,
          releaseId: input.releaseId,
          slotName: input.slotName,
          userId: input.userId,
        },
        readiness: { action: "already_warm" as const, kind: "ready" as const, preparesSupervisedLaunch: true as const },
        stage: "ready" as const,
      }));
      const standbyContainer = {
        ...h.container,
        bindAndEnsureReadyForProcessing,
        bindReadyAndStartSupervisedInvocation,
      } satisfies HostedExecutionContainerStubLike;
      const source = {
        ...h.source,
        HOSTED_EXECUTION_STANDBY_MODE: "allocate",
        RUNNER_CONTAINER: { getByName: () => standbyContainer },
        STANDBY_COORDINATOR: { getByName: coordinatorGetByName },
      };
      const startingUnassigned = owner({ phase: "starting", runnerContainerName: null, workspaceVersion: null });
      const startingSelected = owner({ phase: "starting",
        runnerContainerName: mode === "target_changed" ? target : candidate, workspaceVersion: null });
      vi.mocked(commandHostedRuntimeOwner).mockImplementation(async ({ command }) => {
        if (command.operation === "claim") return response(startingUnassigned, "claimed");
        if (command.operation === "select_target") return response(startingSelected, "updated");
        if (command.operation === "accepted") return response({ ...startingSelected, phase: "active" }, "updated");
        throw new Error(`Unexpected command: ${command.operation}`);
      });

      const startedAt = Date.now();
      const outcome = ensurePostgresRuntimeProcessing(source, { ...request, conversationWorkPending: true });
      if (kind === "cold" && mode === "one_rpc") await vi.advanceTimersByTimeAsync(15_100);
      if (mode === "timeout") {
        expect(await outcome).toMatchObject({ kind: "retry_later" });
        expect(h.container.retireStandbySlot).not.toHaveBeenCalled();
        expect(vi.mocked(commandHostedRuntimeOwner).mock.calls.map(([input]) => input.command.operation))
          .toEqual(["claim", "select_target"]);
      } else {
        expect(await outcome).toMatchObject({ kind: "runtime_processing_accepted", action: "started" });
      }
      expect(coordinatorGetByName).toHaveBeenCalledWith(
        "standby-coordinator--v-release_1--r-global",
        { locationHint: "enam" },
      );
      if (mode === "target_changed") {
        expect(waitForInputsReadyWithin).not.toHaveBeenCalled();
      } else {
        expect(waitForInputsReadyWithin).toHaveBeenCalledWith(kind === "standby" ? 25 : 0);
      }
      const combined = mode !== "pending_inputs" && mode !== "target_changed";
      expect(bindReadyAndStartSupervisedInvocation).toHaveBeenCalledTimes(combined ? 1 : 0);
      if (combined && kind === "cold") {
        expect(bindReadyAndStartSupervisedInvocation).toHaveBeenCalledWith(expect.objectContaining({
          readinessDeadlineAtEpochMs: startedAt + 15_000,
          slotName: candidate,
          timeoutMs: 15_000,
        }));
      }
      if (mode === "one_rpc" || mode === "timeout") {
        expect(bindAndEnsureReadyForProcessing).not.toHaveBeenCalled();
        expect(h.container.bindStandbySlot).not.toHaveBeenCalled();
        expect(h.container.ensureReadyForProcessing).not.toHaveBeenCalled();
        expect(h.container.startSupervisedInvocation).not.toHaveBeenCalled();
      } else {
        expect(bindAndEnsureReadyForProcessing).toHaveBeenCalledOnce();
        expect(h.container.startSupervisedInvocation).toHaveBeenCalledOnce();
      }
    });
  });
});

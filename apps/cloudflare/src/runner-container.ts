import { deployAdmissionProbes, type DeployAdmissionTier } from "./deploy-smoke-live-model.ts";
import { ContractValidationError } from "@murphai/contracts/validation-error";
import { HOSTED_EXECUTION_DEFAULT_RUNNER_IDLE_TTL_MS } from "@murphai/hosted-execution/contracts";
import type { HostedRuntimeOwnerCommand } from "@murphai/hosted-execution/runtime-owner";
import type { HostedWorkspaceInvocationResult } from "@murphai/hosted-execution/runtime-control";
import { hostedRunnerImageMatches, readHostedRunnerDeployment, scopeHostedRunnerReleaseEnvironment, type HostedRunnerBank } from "./hosted-runner-release.ts";
import { Container, type StopParams } from "@cloudflare/containers";
import {
  buildHostedExecutionSafeErrorDiagnostics,
  deriveHostedExecutionErrorCode,
  emitHostedExecutionStructuredLog,
  sanitizeHostedExecutionStructuredLogDetails,
  sanitizeHostedExecutionStructuredLogText,
  summarizeHostedExecutionErrorCode,
  type HostedExecutionStructuredLogDetails,
  type HostedExecutionStructuredLogDetailValue,
} from "@murphai/hosted-execution";
import {
  HOSTED_RUNTIME_FAILURE_PHASE_CODE_DETAIL_KEY,
  isHostedRuntimeFailurePhaseCode,
  type HostedRuntimeFailurePhaseCode,
  type HostedWorkspaceInvocationProcessingMode,
} from "@murphai/hosted-execution/runtime-control";
import { methodNotAllowed } from "./json.ts";
import {
  HOSTED_RUNNER_OUTBOUND_BY_HOST,
} from "./runner-egress-intercept.ts";
import {
  HOSTED_RUNTIME_ARCHITECTURE_VERSION,
} from "./hosted-runtime-architecture.ts";
import {
  buildHostedRunnerContainerCaEnv,
} from "./runner-container-ca-env.ts";
import {
  isHostedRunnerSlotName,
  isHostedSmallRunnerSlotName,
  isHostedRunnerTargetName,
  isHostedStandbySlotName,
  readHostedStandbyReleaseId,
  readHostedRunnerTargetIdentity,
  resolveHostedRunnerReleaseId,
  resolveHostedStandbyCoordinatorName,
  isSupportedHostedRunnerRelease,
  type HostedRunnerRegion,
  type HostedRunnerSlotLifecycle,
  type HostedStandbySlotBinding,
  HOSTED_STANDBY_LOCATION_HINT,
  type HostedStandbySlotCoordinatorState,
  type HostedStandbyCoordinatorNamespaceLike,
} from "./standby-runner-contract.js";
import {
  RunnerSlotBindingStore,
  assertRetainedRunnerBinding,
  assertRetiredRunnerBinding,
  requireRetainedRunnerRequest,
  requireRunnerSlotUserId,
} from "./runner-slot-binding.js";
import {
  classifyRunnerContainerColdWaitDirectCause,
  HOSTED_RUNNER_SHUTTING_DOWN_ERROR_CODE,
  type RunnerContainerColdWaitDirectCause,
} from "./runner-container-error-codes.ts";
import {
  resolveHostedExecutionRunnerContainerName as resolveHostedExecutionRunnerContainerNameFromIdentity,
  type HostedRunnerContainerIdentitySource,
} from "./hosted-runner-container-identity.js";
import {
  assertHostedExecutionRunnerJobResult,
  parseHostedExecutionRunnerJobInput,
  readHostedExecutionRunnerJobUserId,
  type HostedExecutionRunnerJobInput,
  type HostedExecutionRunnerJobResult,
} from "./runner-job-transport.ts";
import {
  buildHostedRuntimeOrchestrationLatencyHeaders,
  sanitizeHostedRuntimeOrchestrationLatencyDiagnostics,
  type HostedRuntimeOrchestrationLatencyDiagnostics,
} from "./orchestration-latency-diagnostics.ts";
import type {
  WorkerActiveRuntimeUserFenceResult,
} from "./worker-contracts.ts";
import { recordHostedRuntimeOwnerCompletion } from "./runtime-owner-completion.ts";
import type { HostedRuntimeCompletionReceipt } from "./runtime-completion-receipt.ts";
import { commandHostedRuntimeOwner } from "./runtime-owner-client.ts";
import { HOSTED_CONTAINER_RUNTIME_COMPLETION_TIMEOUT_MS } from "./container-runtime-completion.ts";

import { RunnerInvocationReceiptStore, type RunnerInvocationReceipt, type RunnerProviderAuthority } from "./runner-invocation-receipt.ts";

const RUNNER_PORT = 8080;
const RUNNER_PING_ENDPOINT = "container/health";
const RUNNER_HEALTH_URL = "http://container/health";
const RUNNER_HEALTH_WARM_CODEX_HEADER = "x-murph-warm-codex";
const HOSTED_CONTAINER_CPU_PROFILER_ENABLED_ENV = "HOSTED_CONTAINER_CPU_PROFILER_ENABLED";
const RUNNER_EXECUTE_URL = "http://container/internal/workspace-invocation";
const RUNNER_ABORT_WORKSPACE_INVOCATION_URL =
  "http://container/internal/workspace-invocation/abort";
const RUNNER_CODEX_SHELL_SMOKE_URL =
  "http://container/internal/deploy-codex-shell-smoke";
const RUNNER_LIVE_MODEL_TURN_SMOKE_URL =
  "http://container/internal/deploy-live-model-turn-smoke";
const RUNNER_DIRECT_R2_PRESIGNED_PUT_SMOKE_URL =
  "http://container/internal/direct-r2-presigned-put-smoke";
// Covers the container-side 45s app-server probe plus request/response margin.
// This diagnostic grew beyond the ordinary member-runtime readiness budget;
// keeping the budgets separate avoids changing hot-path admission semantics.
const RUNNER_CODEX_SHELL_SMOKE_MIN_TIMEOUT_MS = 60_000;
// Covers the container-side 60s codex exec budget plus boot/dispatch margin.
const RUNNER_LIVE_MODEL_TURN_SMOKE_MIN_TIMEOUT_MS = 90_000;
const RUNNER_RUNTIME_WAKE_URL = "http://container/internal/runtime-wake";
const RUNNER_WAIT_INTERVAL_MS = 250;
// Per attempt only; the outer readiness budget and strict /health gate remain authoritative.
const RUNNER_PORT_PROBE_TIMEOUT_MS = 1_500;
const RUNNER_STOPPED_REQUEST_SETTLE_MS = 1_000;
const RUNNER_DESTROY_SETTLE_TIMEOUT_MS = 5_000;
const DEFAULT_RUNNER_READY_TIMEOUT_MS = 20_000;
const DEFAULT_RUNNER_ABORT_WORKSPACE_INVOCATION_TIMEOUT_MS = 1_000;
const DEFAULT_RUNNER_ACTIVE_LIVENESS_TIMEOUT_MS = 1_000;
const DEFAULT_RUNNER_RUNTIME_WAKE_TIMEOUT_MS = 5_000;
const RUNNER_RECENT_READINESS_PROOF_MAX_AGE_MS = 5_000;
// Media forwards one recap may make: four scenes and up to three takes of its song.
const RECAP_MEDIA_REQUESTS = 7;
const RUNNER_READINESS_ABORT_SETTLEMENT_TIMEOUT_MS = 5_000;
export const RUNNER_CONTAINER_STARTUP_FAILURE_ELAPSED_MAX_MS = 60_000;
const RUNNER_METADATA_RESPONSE_BODY_MAX_BYTES = 64 * 1024;
const RUNNER_METADATA_RESPONSE_BODY_DRAIN_TIMEOUT_MS = 5_000;
const RUNNER_TRANSPORT_FAILURE_DETAIL_MAX_CHARS = 1_024;
const HOSTED_RUNNER_CONTAINER_SAFE_ERROR_MESSAGES = new Set([
  "Hosted bundle archive validation failed.",
  "Hosted execution authorization failed.",
  "Hosted execution configuration is invalid.",
  "Hosted execution rejected an invalid request.",
  "Hosted execution runtime failed.",
  "Hosted execution timed out.",
  "Hosted runner is shutting down.",
  "Invalid request.",
  "Request body too large.",
]);
const MIN_RUNNER_IDLE_TTL_MS = 1_000;
const MIN_RUNNER_LIFECYCLE_REEVALUATION_MS = 1_000;
const WORKSPACE_INVOCATION_PREEMPTED_ABORT_MESSAGE = "workspace invocation preempted";
const BASE_RUNNER_CONTAINER_ENV_VARS = {
  ...buildHostedRunnerContainerCaEnv(),
  PORT: String(RUNNER_PORT),
} as const;

class HostedRunnerContainerArchitectureMismatchError extends Error {
  readonly actualVersion: string | null;
  readonly expectedVersion: string;

  constructor(input: { actualVersion: string | null; expectedVersion: string }) {
    super("Hosted runner container architecture version mismatch.");
    this.name = "HostedRunnerContainerArchitectureMismatchError";
    this.actualVersion = input.actualVersion;
    this.expectedVersion = input.expectedVersion;
  }
}

class HostedRunnerContainerBundleMismatchError extends Error {
  constructor() {
    super("Hosted runner container bundle fingerprint mismatch.");
    this.name = "HostedRunnerContainerBundleMismatchError";
  }
}

class HostedRunnerContainerPoisonedError extends Error {
  readonly lastCleanupStatus: string | null;

  constructor(input: { lastCleanupStatus: string | null }) {
    super("Hosted runner container is poisoned.");
    this.name = "HostedRunnerContainerPoisonedError";
    this.lastCleanupStatus = input.lastCleanupStatus;
  }
}

class HostedRunnerContainerMetadataResponseError extends Error {
  readonly code = "runner_http_error";
  readonly details: HostedExecutionStructuredLogDetails;
  readonly statusCode: number;

  constructor(input: {
    details: HostedExecutionStructuredLogDetails;
    statusCode: number;
  }) {
    super(`Hosted runner container returned HTTP ${input.statusCode} with non-JSON metadata response.`);
    this.name = "HostedRunnerContainerMetadataResponseError";
    this.details = input.details;
    this.statusCode = input.statusCode;
  }
}

export class HostedExecutionConfigurationError extends Error {
  readonly code: string | null;
  readonly details: HostedExecutionStructuredLogDetails | null;
  readonly statusCode: number | null;

  constructor(
    message: string,
    code: string | null = null,
    options: {
      details?: HostedExecutionStructuredLogDetails | null;
      statusCode?: number | null;
    } = {},
  ) {
    super(message);
    this.code = code;
    this.details = options.details ?? null;
    this.name = "HostedExecutionConfigurationError";
    this.statusCode = options.statusCode ?? null;
  }
}

class HostedRunnerContainerShuttingDownError extends Error {
  readonly code = HOSTED_RUNNER_SHUTTING_DOWN_ERROR_CODE;
  readonly details: HostedExecutionStructuredLogDetails | null;
  readonly statusCode: number;

  constructor(input: {
    details: HostedExecutionStructuredLogDetails | null;
    message: string;
    statusCode: number;
  }) {
    super(input.message);
    this.details = input.details;
    this.name = "HostedRunnerContainerShuttingDownError";
    this.statusCode = input.statusCode;
  }
}

class RunnerContainerCleanupUnsettledError extends Error {
  constructor(cause: unknown) {
    super("Hosted runner container cleanup did not settle before its deadline.", { cause });
    this.name = "RunnerContainerCleanupUnsettledError";
  }
}

export interface HostedExecutionContainerInvokeRequest {
  job: HostedExecutionRunnerJobInput;
  orchestration?: HostedRuntimeOrchestrationLatencyDiagnostics | null;
  timeoutMs?: number | null;
  userId: string;
}

/** The slot submits these launch facts as `prepare_launch` before its receipt. */
export interface HostedExecutionContainerSupervisedInvocationRequest extends HostedExecutionContainerInvokeRequest {
  launch: Pick<Extract<HostedRuntimeOwnerCommand, { operation: "prepare_launch" }>,
    "providerEgressTokenHash" | "platformAiUsageAllowed">;
}

type HostedExecutionContainerInvokeInput = HostedExecutionContainerInvokeRequest;

export interface RunnerContainerEnsureReadyForProcessingInput {
  orchestrationAttemptId?: string;
  processingMode?: HostedWorkspaceInvocationProcessingMode | null;
  timeoutMs: number;
  userId: string;
}

export type RunnerContainerStartupFailureStage =
  | "caller_deadline"
  | "cold_health_or_finalization"
  | "cold_start_or_ports"
  | "lifecycle_lock_or_state_read"
  | "rpc_unattributed"
  | "warm_health_or_cleanup";

type RunnerContainerLocalStartupFailureStage = Exclude<
  RunnerContainerStartupFailureStage,
  "caller_deadline" | "rpc_unattributed"
>;

interface RunnerContainerStartupFailureObservation {
  coldWaitDirectCause?: RunnerContainerColdWaitDirectCause;
  coldWaitFailure?: "instance_start_aborted" | "port_wait_aborted" | "unclassified";
  coldWaitNativeRunning?: boolean | "unavailable";
  stage: RunnerContainerLocalStartupFailureStage;
}

export type RunnerContainerEnsureReadyForProcessingResult =
  | {
      action?: "already_warm" | "started";
      kind: "ready";
      // Constant since #3532. Workers before this release read it to send
      // `launch`; delete once the rollback floor passes this release.
      preparesSupervisedLaunch?: true;
    }
  | {
      action?: never;
      kind: "cleanup_unsettled";
    };

type RunnerContainerEnsureReadyResult = {
  action: "already_warm" | "started";
  runnerBusy: boolean;
};

export interface RunnerContainerRuntimeCompletionRecordedInput {
  attemptId: string;
  leaseGeneration: string;
  userId: string;
}

export interface HostedExecutionContainerStubLike extends Partial<HostedRunnerSlotLifecycle> {
  abortWorkspaceInvocation?(input: {
    attemptId: string;
    leaseGeneration: string;
    userId: string;
  }): Promise<RunnerWorkspaceInvocationAbortStatus>;
  destroyInstance(): Promise<void>;
  ensureReadyForProcessing?(
    input: RunnerContainerEnsureReadyForProcessingInput,
  ): Promise<RunnerContainerEnsureReadyForProcessingResult>;
  ensureProcessing?(input: RunnerContainerEnsureProcessingInput): Promise<RunnerContainerEnsureProcessingResult>;
  invoke(input: HostedExecutionContainerInvokeRequest): Promise<HostedExecutionRunnerJobResult>;
  bindReadyAndStartSupervisedInvocation?(input: {
    claimId: string;
    job: HostedExecutionContainerSupervisedInvocationRequest["job"];
    launch: HostedExecutionContainerSupervisedInvocationRequest["launch"];
    orchestration?: HostedExecutionContainerSupervisedInvocationRequest["orchestration"];
    orchestrationAttemptId: string;
    processingMode?: HostedWorkspaceInvocationProcessingMode | null;
    releaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
    timeoutMs: number;
    userId: string;
  }): Promise<import("./standby-runner-contract.ts").HostedRunnerSlotBindReadyAndStartResult>;
  startSupervisedInvocation?(input: HostedExecutionContainerSupervisedInvocationRequest): Promise<{ accepted: true }>;
  // Keep result: older controllers read input.result, and the outbound route still validates it.
  recordSupervisedRuntimeCompletion?(input: { userId: string; attemptId: string; generation: string; result: HostedWorkspaceInvocationResult }): Promise<HostedRuntimeCompletionReceipt>;
  readSupervisedInvocation?(input: { userId: string }): Promise<RunnerInvocationReceipt | null>;
  beginRuntimeUsageSettlement?(input: { userId: string; attemptId: string; generation: string; reportId: string }): Promise<boolean>;
  finishRuntimeUsageSettlement?(input: { userId: string; attemptId: string; generation: string; reportId: string; allowed: boolean }): Promise<void>;
  readProviderAuthority?(): Promise<RunnerProviderAuthority | null>;
  setRecapMediaScope?(input: { userId: string; attemptId: string; generation: string; eventId: string | null }): Promise<void>;
  consumeRecapMediaRequest?(input: { userId: string; attemptId: string; generation: string }): Promise<boolean>;

  runtimeUsageSettlementAllowsProviders?(input: { userId: string; attemptId: string; generation: string }): Promise<boolean>;
  onRuntimeCompletionRecorded?(
    input: RunnerContainerRuntimeCompletionRecordedInput,
  ): Promise<void>;
  readActiveRuntimeUserFence?(): Promise<WorkerActiveRuntimeUserFenceResult>;
  smokeHealth(input?: HostedExecutionContainerSmokeHealthInput): Promise<HostedExecutionContainerSmokeHealthResult>;
}

export interface HostedExecutionContainerNamespaceLike {
  get?(id: unknown): HostedExecutionContainerStubLike;
  getByName(
    name: string,
    options?: import("./standby-runner-contract.ts").HostedStandbyNamespaceLocationOptions,
  ): HostedExecutionContainerStubLike;
  idFromString?(id: string): unknown;
}

type RunnerContainerEnvironmentSource = Readonly<Record<string, unknown>> & {
  STANDBY_COORDINATOR?: HostedStandbyCoordinatorNamespaceLike;
};
type RunnerContainerNameSource = HostedRunnerContainerIdentitySource;

interface RunnerContainerLogContext {
  userId: string;
}

interface RunnerContainerReadinessProof {
  checkedAtMs: number;
  currentStart: RunnerContainerCurrentStart;
  userId: string;
}

type RunnerContainerReadinessObservation =
  | "cold-start-ready"
  | "deploy-smoke-ready";

type RunnerContainerCleanupOwnership =
  | "ambiguous"
  | "current"
  | "superseded";

interface RunnerContainerCurrentStart {
  pendingOnStartObservation: boolean;
  pendingUntilMs: number | null;
  readyObservedBy: RunnerContainerReadinessObservation | null;
  startedAtMs: number;
}

export type RunnerWorkspaceInvocationAbortStatus =
  | "accepted"
  | "failed"
  | "inactive"
  | "queued"
  | "stale";

type RunnerWorkspaceInvocationAbortPostStatus =
  Exclude<RunnerWorkspaceInvocationAbortStatus, "inactive">;

type RunnerContainerDestroyReason =
  | "activity-expired"
  | "cold-start-failure"
  | "deploy-smoke-cleanup"
  | "deploy-smoke-recycle"
  | "destroy-instance"
  | "invoke-completed"
  | "invoke-failure"
  | "readiness-failure"
  | "warm-health-failed"
  | "warm-invalidated";

interface RunnerContainerDestroyRequestRecord {
  failClosed: boolean;
  reason: RunnerContainerDestroyReason;
  requestedAtMs: number;
  statusBeforeDestroy: string | null;
}

interface HostedExecutionContainerSmokeHealthResult {
  codexShell?: {
    cliSurfaceContractBytes: number | null;
    cliSurfaceHotPathProofCount: number | null;
    client: string | null;
    healthCommonsCliGoalProofCount: number | null;
    noteAddBytes: number | null;
    stderrBytes: number | null;
    vaultCliLlmsBytes: number | null;
    vaultCliPathBytes: number | null;
    vaultShowBytes: number | null;
  } | null;
  directR2PresignedPut?: {
    byteLength: number | null;
    durationMs: number | null;
    ok: boolean;
    payloadSha256: string | null;
    responseBodyBytes: number | null;
    status: number | null;
  } | null;
  liveModelTurn?: {
    durationMs: number | null;
    egressGrantConsumed: boolean | null;
    serviceTier?: DeployAdmissionTier;
    model: string | null;
    stdoutBytes: number | null;
  } | null;
  admissionDigest?: string;
  webModelTurns?: NonNullable<HostedExecutionContainerSmokeHealthResult["liveModelTurn"]>[];
  liveModelTurnFailure?: string;
  ok: boolean;
  runnerBundle: {
    buildSkipped?: boolean;
    bundleFingerprint?: string;
    generatedAt?: string;
    releaseSha?: string;
    schemaVersion?: number;
    sourceFingerprint?: string;
  } | null;
  service: string | null;
  status: number;
}

interface HostedExecutionContainerSmokeHealthInput {
  directR2PresignedPut?: {
    byteLength?: number;
    presignedPutUrl: string;
    tlsCaCertificatePem?: string;
  };
  liveModelTurn?: { model: string } | { webModelAdmission: true; previousDigest?: string; measure?: boolean };
}

interface RunnerContainerHealth {
  activeJobCount: number;
  conversationActivityReceivedAtEpochMs: number | null;
}

interface RunnerContainerPendingCompletionCleanup
  extends RunnerContainerRuntimeCompletionRecordedInput {
  expectedInteractionGeneration: number;
}

type RunnerRetiredSlotNotice = { userId: string; runnerContainerName: string };

interface RunnerContainerLifecycleEvaluationInput {
  expectedInteractionGeneration: number;
  trigger: "activity-expired" | "invoke-completed";
  userId?: string;
}

function runnerCompletionCleanupMatches(
  pending: RunnerContainerPendingCompletionCleanup,
  input: RunnerContainerRuntimeCompletionRecordedInput,
): boolean {
  return pending.attemptId === input.attemptId
    && pending.leaseGeneration === input.leaseGeneration
    && pending.userId === input.userId;
}

interface RunnerWorkspaceInvocationOperation {
  abortController: AbortController;
  abortEndpointReady: boolean;
  abortResult: Promise<RunnerWorkspaceInvocationAbortStatus> | null;
  attemptId: string;
  leaseGeneration: string;
  processingMode: RunnerRuntimeProcessingMode;
  requiresFailClosedStopReason:
    | "cleanup_failed"
    | "transport_uncertain"
    | null;
  result: Promise<HostedExecutionRunnerJobResult> | null;
  userId: string;
}

interface RunnerWorkspaceInvocationNoPointerAbort {
  attemptId: string;
  leaseGeneration: string;
  result: Promise<RunnerWorkspaceInvocationAbortStatus>;
  userId: string;
}

type RunnerRuntimeProcessingMode = HostedWorkspaceInvocationProcessingMode;

function createRunnerWorkspaceInvocationOperation(
  input: HostedExecutionContainerInvokeInput,
): RunnerWorkspaceInvocationOperation {
  return {
    abortController: new AbortController(),
    abortEndpointReady: false,
    abortResult: null,
    attemptId: input.job.request.attemptId,
    leaseGeneration: input.job.request.leaseGeneration,
    processingMode:
      normalizeRunnerRuntimeProcessingMode(input.job.request.processingMode),
    requiresFailClosedStopReason: null,
    result: null,
    userId: readHostedExecutionRunnerJobUserId(input.job),
  };
}

function runnerWorkspaceInvocationOperationMatches(
  operation: {
    attemptId: string;
    leaseGeneration: string;
    userId: string;
  },
  input: {
    attemptId: string;
    leaseGeneration: string;
  },
  userId: string,
): boolean {
  return operation.attemptId === input.attemptId
    && operation.leaseGeneration === input.leaseGeneration
    && operation.userId === userId;
}

function runnerWorkspaceInvocationMatchesWake(
  operation: RunnerWorkspaceInvocationOperation,
  input: RunnerRuntimeWakeInput,
): boolean {
  return runnerWorkspaceInvocationOperationMatches(operation, input, input.userId)
    && (input.processingMode === undefined
      || operation.processingMode === normalizeRunnerRuntimeProcessingMode(input.processingMode));
}

function createActiveRuntimeUserFence(
  operation: {
    attemptId: string;
    leaseGeneration: string;
    userId: string;
  },
): WorkerActiveRuntimeUserFenceResult {
  return {
    active: true,
    attemptId: operation.attemptId,
    leaseGeneration: operation.leaseGeneration,
    userId: operation.userId,
  };
}

// Internal RPC metadata, not an acknowledgement or a new processing authority.
export interface RunnerRuntimeWakeDiagnostics {
  wakeStage: "admission" | "dispatch" | "drain" | "acknowledgement" | "legacy_health" | "exiting_owner";
  wakeEnteredAtEpochMs: number;
  wakeFinishedAtEpochMs?: number;
  wakeDispatchAtEpochMs?: number;
  wakeResponseAtEpochMs?: number;
  wakeDrainFinishedAtEpochMs?: number;
  wakeHandlerReceivedAtEpochMs?: number;
  wakeHandlerAcceptedAtEpochMs?: number;
  wakeStatus?: number;
  wakeAccepted?: boolean;
  wakePending?: boolean;
  wakeIdentityChecked?: boolean;
  wakeAbsent?: boolean;
  wakeMismatch?: boolean;
  wakeSignalAborted?: boolean;
  wakeActivePointerPresent?: boolean;
  wakeLifecyclePendingCount?: number;
}

export interface RunnerRuntimeWakeInput {
  voiceCallId?: string;
  mailboxWakeHighWater?: import("@murphai/hosted-execution/runtime-control").HostedMailboxWakeHighWater;
  attemptId: string;
  leaseGeneration: string;
  orchestration?: HostedRuntimeOrchestrationLatencyDiagnostics | null;
  processingMode?: RunnerRuntimeProcessingMode | null;
  requestedProcessingMode?: RunnerRuntimeProcessingMode | null;
  userId: string;
}

export type RunnerRuntimeWakeResult = (
  | { action: "already_running" | "woken"; kind: "accepted" }
  | {
      kind: "not-wakeable";
      reason: "no-active-child";
    }
  | {
      kind: "unknown";
      reason:
        | "active-child-rejected"
        | "container-rpc-error"
        | "container-rpc-timeout"
        | "missing-container-binding"
        | "missing-wake-method";
    }
) & { wakeDiagnostics?: RunnerRuntimeWakeDiagnostics };

export interface RunnerContainerEnsureProcessingInput {
  activeRuntime?: RunnerRuntimeWakeInput | null;
  invoke?: HostedExecutionContainerInvokeRequest | null;
  userId: string;
}

// Durable Object RPC does not preserve custom own properties on thrown Errors,
// so phase-bearing generic failures cross this seam as an explicitly bounded value.
export interface RunnerContainerProcessingFailure {
  errorCodeDetail: string | null;
  runtimeFailurePhaseCode: HostedRuntimeFailurePhaseCode;
  status: number | null;
}

export type RunnerContainerEnsureProcessingResult = (
  | {
      action: "already_running" | "restarted" | "started" | "woken";
      kind: "accepted";
      result?: HostedExecutionRunnerJobResult;
    }
  | {
      failure: RunnerContainerProcessingFailure;
      kind: "failed";
    }
  | {
      kind: "start-required";
      reason: "no-active-child";
    }
  | {
      kind: "wake-unconfirmed";
      reason: Extract<RunnerRuntimeWakeResult, { kind: "unknown" }>["reason"];
    }
) & { wakeDiagnostics?: RunnerRuntimeWakeDiagnostics };

export class RunnerContainer extends Container {
  defaultPort = RUNNER_PORT;
  enableInternet = true;
  envVars: Record<string, string> = { ...BASE_RUNNER_CONTAINER_ENV_VARS };
  interceptHttps = true;
  requiredPorts = [RUNNER_PORT];
  pingEndpoint = RUNNER_PING_ENDPOINT;

  protected readonly environment: RunnerContainerEnvironmentSource;
  // This discriminator is namespace identity, not a second lifecycle owner.
  protected readonly slotNamespace: "runner" | "standby" | "small" = "runner";
  private slotStore: RunnerSlotBindingStore | null = null;
  private recapMedia: { attemptId: string; generation: string; eventId: string; active: boolean; count: number } | null = null;
  private invocationReceipts: RunnerInvocationReceiptStore | null = null;
  private readonly durableObjectName: string | null;
  private lifecycleLock: Promise<void> = Promise.resolve();
  private lifecycleLockPendingCount = 0;
  private currentContainerStart: RunnerContainerCurrentStart | null = null;
  private currentLogContext: RunnerContainerLogContext | null = null;
  private lastActivityExpiryAtMs: number | null = null;
  private lastActivityObservedAtMs: number | null = null;
  private lastActivityObservedStage: string | null = null;
  private lastDestroyRequest: RunnerContainerDestroyRequestRecord | null = null;
  // Native destroy can settle before the SDK delivers onStop. Diagnostics only;
  // lifecycle and wake fencing still clear at the native stop receipt.
  private stoppedDestroyRequest: RunnerContainerDestroyRequestRecord | null = null;
  private recentReadinessProof: RunnerContainerReadinessProof | null = null;
  private stopGeneration = 0;
  private warmShellInvalidatedByUnsettledDestroy = false;
  private pointerlessWakeBlockingLifecycleCount = 0;
  private pendingCompletionCleanup: RunnerContainerPendingCompletionCleanup | null = null;
  private recordedCompletionCleanup: RunnerContainerRuntimeCompletionRecordedInput | null = null;
  private workspaceInvocationOperations: RunnerWorkspaceInvocationOperation[] = [];
  private readonly readinessOperations = new Set<AbortController>();
  private workspaceInvocationNoPointerAbort:
    RunnerWorkspaceInvocationNoPointerAbort | null = null;
  private containerInteractionGeneration = 0;

  constructor(
    state: unknown,
    source: RunnerContainerEnvironmentSource,
    target: HostedRunnerBank | "candidate" = "primary",
  ) {
    const env = scopeHostedRunnerReleaseEnvironment(source, target);
    super(state as never, env as never);
    this.environment = env;
    this.durableObjectName = readRunnerDurableObjectName(state);
    this.envVars = buildRunnerContainerEnvVars(env);
    const releaseId = readHostedStandbyReleaseId(env);
    if (releaseId) this.envVars.HOSTED_EXECUTION_WORKER_RELEASE_ID = releaseId;
    // Keep fail-fast validation now that the two defaults are independent.
    readRunnerContainerIdleTtlMs(env);
    this.sleepAfter = formatRunnerSleepAfter(
      readRunnerContainerLifecycleReevaluationMs(env),
    );
  }

  async prepareStandbySlot(input: {
    releaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
    timeoutMs: number;
    recheck?: true;
  }): Promise<{
    prepared: true;
    runnerImage: { bundleFingerprint: string; sourceFingerprint: string; clinicalNoticeRevision?: number };
    releaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
  }> {
    this.assertRunnerSlotAllocationIdentity(input);
    if (this.slotNamespace !== "runner") {
      throw new Error("Legacy runner inventory is drain-only.");
    }
    if (readHostedRunnerDeployment(this.environment)?.previous?.id === input.releaseId) {
      throw new Error("Previous runner inventory is drain-only.");
    }
    const timeoutMs = requireRunnerSlotTimeout(input.timeoutMs);
    const deadlineAtEpochMs = Date.now() + timeoutMs;
    const signal = AbortSignal.timeout(timeoutMs);
    if (input.recheck) {
      // Observation must neither join the binding lock nor use SDK auto-start.
      // A racing claim owns the slot; the coordinator discards its late result.
      const binding = this.requireRunnerSlotStore().read();
      if (binding.state !== "unbound" || this.isPlatformContainerDefinitelyStopped()
        || this.warmShellInvalidatedByUnsettledDestroy) {
        throw new Error("Hosted standby slot is not eligible for recheck.");
      }
      this.renewPlatformActivityTimeout("standby-recheck");
      const health = await this.readStandbyHealth(deadlineAtEpochMs);
      const runnerImage = this.assertPristineStandbyHealth(health, input);
      return { prepared: true, runnerImage, releaseId: binding.releaseId,
        region: binding.region, slotName: binding.slotName };
    }
    return await this.withLifecycleLock(async () => {
      throwIfRunnerContainerOperationAborted(signal);
      const store = this.requireRunnerSlotStore();
      store.initialize(input);
      if (store.read().state !== "unbound") {
        throw new Error("Hosted standby slot is not eligible for preparation.");
      }
      await this.ensureContainerReady({
        timeoutMs: requireRunnerSlotRemainingTime(deadlineAtEpochMs),
        userId: "standby-unbound",
      }, signal, { surfaceCleanupUnsettled: true, warmCodex: true });
      const health = await this.readStandbyHealth(deadlineAtEpochMs);
      const runnerImage = this.assertPristineStandbyHealth(health, input);
      const after = store.read();
      if (after.state !== "unbound") {
        throw new Error("Hosted standby slot binding changed during preparation.");
      }
      return {
        prepared: true,
        runnerImage,
        releaseId: after.releaseId,
        region: after.region,
        slotName: after.slotName,
      };
    });
  }

  private bindStandbySlotLocked(input: {
    claimId: string;
    releaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
    userId: string;
  }): {
    bound: true;
    claimId: string;
    releaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
    userId: string;
  } {
    const store = this.requireRunnerSlotStore();
    if (this.slotNamespace !== "runner" && store.readOptional()?.state !== "bound") {
      throw new Error("Legacy runner allocation is drain-only.");
    }
    const deployment = readHostedRunnerDeployment(this.environment);
    if (deployment && input.releaseId !== deployment.active.id && store.readOptional()?.state !== "bound") {
      throw new Error("Only the active runner release admits new member bindings.");
    }
    // Cold allocation is initialize-and-bind, not a pristine warm preflight.
    // The immutable row is also the owner used by prepared inventory.
    store.initialize(input);
    const binding = store.bind(input);
    return {
      bound: true,
      claimId: binding.claimId,
      releaseId: binding.releaseId,
      region: binding.region,
      slotName: binding.slotName,
      userId: binding.userId,
    };
  }

  async bindStandbySlot(input: {
    claimId: string;
    releaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
    userId: string;
  }): Promise<{
    bound: true;
    claimId: string;
    releaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
    userId: string;
  }> {
    this.assertRunnerSlotAllocationIdentity(input);
    return await this.withLifecycleLock(async () => this.bindStandbySlotLocked(input));
  }

  async bindReadyAndStartSupervisedInvocation(input: {
    claimId: string;
    job: HostedExecutionContainerSupervisedInvocationRequest["job"];
    launch: HostedExecutionContainerSupervisedInvocationRequest["launch"];
    orchestration?: HostedExecutionContainerSupervisedInvocationRequest["orchestration"];
    orchestrationAttemptId: string;
    processingMode?: HostedWorkspaceInvocationProcessingMode | null;
    releaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
    timeoutMs: number;
    userId: string;
  }): Promise<import("./standby-runner-contract.ts").HostedRunnerSlotBindReadyAndStartResult> {
    const bound = await this.bindAndEnsureReadyForProcessing({
      claimId: input.claimId,
      orchestrationAttemptId: input.orchestrationAttemptId,
      processingMode: input.processingMode,
      releaseId: input.releaseId,
      region: input.region,
      slotName: input.slotName,
      timeoutMs: input.timeoutMs,
      userId: input.userId,
    });
    if (bound.stage !== "ready" || bound.readiness.kind !== "ready") {
      return bound;
    }
    const started = await this.startSupervisedInvocation({
      job: input.job,
      launch: input.launch,
      orchestration: input.orchestration,
      userId: input.userId,
    });
    return {
      accepted: started.accepted,
      binding: bound.binding,
      readiness: bound.readiness,
      stage: "started",
    };
  }

  async bindAndEnsureReadyForProcessing(input: {
    claimId: string;
    orchestrationAttemptId: string;
    processingMode?: HostedWorkspaceInvocationProcessingMode | null;
    releaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
    timeoutMs: number;
    userId: string;
  }): Promise<import("./standby-runner-contract.ts").HostedRunnerSlotBindAndReadyResult> {
    this.assertRunnerSlotAllocationIdentity(input);
    this.noteContainerInteraction();
    const readinessInput = parseRunnerContainerEnsureReadyForProcessingInput({
      orchestrationAttemptId: input.orchestrationAttemptId,
      processingMode: input.processingMode,
      timeoutMs: input.timeoutMs,
      userId: input.userId,
    });
    const readinessRequestedAtEpochMs = Date.now();
    // Start the wall-clock deadline before lifecycle-lock admission so queued
    // requests do not receive a fresh timeout after the caller's guard elapses.
    const readinessAbort = new AbortController();
    this.readinessOperations.add(readinessAbort);
    const readinessSignal = combineRunnerContainerAbortSignals(
      readinessAbort.signal,
      AbortSignal.timeout(readinessInput.timeoutMs),
    );
    let lifecycleLockAcquired = false;
    let cleanupSettlementTimedOut = false;
    let committedBinding: {
      bound: true;
      claimId: string;
      releaseId: string;
      region: HostedRunnerRegion;
      slotName: string;
      userId: string;
    } | null = null;
    const startupFailureObservation: RunnerContainerStartupFailureObservation = {
      stage: "lifecycle_lock_or_state_read",
    };
    const operation = this.withLifecycleLock(async () => {
      lifecycleLockAcquired = true;
      throwIfRunnerContainerOperationAborted(readinessSignal);
      const binding = this.bindStandbySlotLocked(input);
      committedBinding = binding;
      this.authorizeBoundUser(readinessInput.userId);
      throwIfRunnerContainerOperationAborted(readinessSignal);
      const logContext: RunnerContainerLogContext = {
        userId: readinessInput.userId,
      };
      this.currentLogContext = logContext;
      try {
        let readinessResult: RunnerContainerEnsureReadyResult;
        try {
          readinessResult = await this.ensureContainerReady(
            readinessInput,
            readinessSignal,
            {
              startupFailureObservation,
              surfaceCleanupUnsettled: true,
              warmCodex: normalizeRunnerRuntimeProcessingMode(readinessInput.processingMode) === "default",
            },
          );
        } catch (error) {
          if (error instanceof RunnerContainerCleanupUnsettledError) {
            return {
              binding,
              stage: "readiness_cleanup_unsettled" as const,
            };
          }
          if (readinessSignal.aborted) {
            throw error;
          }
          return {
            binding,
            errorMessage: error instanceof Error ? error.message : String(error),
            stage: "readiness_failed" as const,
          };
        }
        if (readinessResult.runnerBusy) {
          return {
            binding,
            stage: "readiness_cleanup_unsettled" as const,
          };
        }
        return {
          binding,
          readiness: {
            action: readinessResult.action,
            kind: "ready" as const,
            preparesSupervisedLaunch: true as const,
          },
          stage: "ready" as const,
        };
      } finally {
        if (this.currentLogContext === logContext) {
          this.currentLogContext = null;
        }
      }
    });
    try {
      const result = await raceRunnerContainerOperationAbort(
        operation,
        readinessSignal,
        async () => {
          if (!lifecycleLockAcquired) {
            return;
          }
          const settled = await waitForRunnerContainerOperationSettlement(
            operation,
            RUNNER_READINESS_ABORT_SETTLEMENT_TIMEOUT_MS,
          );
          cleanupSettlementTimedOut = !settled;
          return settled ? "use_operation_outcome" : undefined;
        },
      );
      if (result.stage === "readiness_cleanup_unsettled") {
        emitRunnerContainerStartupFailureObservation({
          cleanupUnsettled: true,
          orchestrationAttemptId: readinessInput.orchestrationAttemptId,
          readinessRequestedAtEpochMs,
          ...startupFailureObservation,
          timeoutMs: readinessInput.timeoutMs,
        });
      }
      return result;
    } catch (error) {
      emitRunnerContainerStartupFailureObservation({
        cleanupUnsettled: cleanupSettlementTimedOut,
        orchestrationAttemptId: readinessInput.orchestrationAttemptId,
        readinessRequestedAtEpochMs,
        ...startupFailureObservation,
        timeoutMs: readinessInput.timeoutMs,
      });
      if (cleanupSettlementTimedOut && committedBinding) {
        return {
          binding: committedBinding,
          stage: "readiness_cleanup_unsettled",
        };
      }
      throw error;
    } finally {
      void operation.then(
        () => this.readinessOperations.delete(readinessAbort),
        () => this.readinessOperations.delete(readinessAbort),
      );
    }
  }

  async readStandbySlotBinding(): Promise<HostedStandbySlotBinding> {
    return this.requireRunnerSlotStore().read();
  }

  async readStandbySlotCoordinatorState(): Promise<HostedStandbySlotCoordinatorState> {
    const store = this.requireRunnerSlotStore();
    if (!store.readOptional() && this.durableObjectName !== null) {
      this.assertRunnerSlotNamespace(this.durableObjectName);
      const identity = readHostedRunnerTargetIdentity(this.durableObjectName);
      if (!identity) throw new Error("Hosted runner coordinator target is invalid.");
      // A prepare RPC may never have arrived. The addressed name is enough to
      // establish pristine identity so exact orphan retirement can fence late work.
      store.initialize({ ...identity, slotName: this.durableObjectName });
    }
    const binding = store.read();
    return {
      coordinatorOwned: binding.userId === null,
      releaseId: binding.releaseId,
      slotName: binding.slotName,
      state: binding.state,
    };
  }

  async resolveRetainedStandbySlot(input: {
    currentReleaseId: string;
    region: HostedRunnerRegion;
    slotName: string;
    userId: string;
  }): Promise<HostedStandbySlotBinding> {
    this.assertRunnerSlotNamespace(input.slotName);
    const identity = readHostedRunnerTargetIdentity(input.slotName);
    if (
      !identity || identity.region !== input.region
      || !isSupportedHostedRunnerRelease(this.environment, input.currentReleaseId)
    ) {
      throw new Error("Hosted runner retained-slot identity or release authority is stale.");
    }
    const store = this.requireRunnerSlotStore();
    // A lost bind RPC may never have initialized the reserved target. Establish
    // only its content-free identity so a late bind cannot race its retirement.
    store.initialize({ ...identity, slotName: input.slotName });
    const binding = store.read();
    const request = requireRetainedRunnerRequest(this.environment, binding, input);
    if (binding.state === "bound" && isSupportedHostedRunnerRelease(this.environment, binding.releaseId)) {
      const liveness = await this.retainNativeContainerIfWarm("standby-retained-handoff");
      if (liveness === "unsettled") {
        throw new Error("Hosted standby retained-slot native liveness is unsettled.");
      }
      if (liveness === "warm") {
        const retained = store.read();
        assertRetainedRunnerBinding(retained, binding, request);
        return retained;
      }
    }
    if (binding.state !== "retired") {
      await this.retireStandbySlot(binding.claimId === null ? {} : { claimId: binding.claimId });
    }
    const retired = store.read();
    assertRetiredRunnerBinding(retired, request);
    return retired;
  }

  async retireStandbySlot(
    input: Parameters<HostedRunnerSlotLifecycle["retireStandbySlot"]>[0],
  ): Promise<{ retired: true }> {
    const store = this.requireRunnerSlotStore();
    let claimId = input.claimId;
    if (input.target) {
      this.assertRunnerSlotNamespace(input.target.slotName);
      const identity = readHostedRunnerTargetIdentity(input.target.slotName);
      if (!identity) throw new Error("Hosted runner retirement target is invalid.");
      const userId = requireRunnerSlotUserId(input.target.userId);
      // Initialize identity only, then retire: a delayed bind cannot resurrect
      // a reservation whose bind RPC never reached this Durable Object.
      store.initialize({ ...identity, slotName: input.target.slotName });
      const binding = store.read();
      if (binding.userId !== null && binding.userId !== userId) {
        throw new Error("Hosted runner retirement target belongs to another member.");
      }
      // A selected allocation can outlive a bind RPC that never committed.
      // Retire an unbound target without inventing a persisted claim; bound
      // targets still validate the caller's claim below. No await may separate
      // this read from the retirement fence.
      claimId = binding.claimId === null ? undefined : claimId ?? binding.claimId;
    }
    // Fence new member admissions synchronously, before the stop joins the
    // lifecycle queue. A failed/unknown native stop leaves this durable row retiring.
    if (store.beginRetirement(claimId === undefined ? {} : { claimId }) === "retired") {
      return { retired: true };
    }
    await this.destroyRunnerInstance();
    store.finishRetirement();
    return { retired: true };
  }

  private requireRunnerSlotStore(): RunnerSlotBindingStore {
    if (!this.slotStore) {
      if (!this.ctx.storage.sql) {
        throw new Error("Hosted runner slot requires Durable Object SQLite storage.");
      }
      this.slotStore = new RunnerSlotBindingStore(this.ctx.storage.sql);
    }
    this.envVars.HOSTED_EXECUTION_WORKER_RELEASE_ID = resolveHostedRunnerReleaseId(this.environment);
    return this.slotStore;
  }

  private readRunnerSlotBindingOptional(): HostedStandbySlotBinding | null {
    return this.ctx.storage.sql ? this.requireRunnerSlotStore().readOptional() : null;
  }

  private authorizeBoundUser(userId: string): void {
    const binding = this.readRunnerSlotBindingOptional();
    if (!binding && this.slotNamespace === "runner" && !isHostedRunnerTargetName(this.durableObjectName)) {
      // Old exact-member instances have no slot row and are drain-only callers.
      return;
    }
    if (binding?.state !== "bound" || binding.userId !== requireRunnerSlotUserId(userId)) {
      throw new Error("Hosted standby slot is not bound to the runtime user.");
    }
  }

  private assertRunnerSlotNamespace(slotName: string): void {
    const valid = this.slotNamespace === "standby"
      ? isHostedStandbySlotName(slotName)
      : this.slotNamespace === "small" ? isHostedSmallRunnerSlotName(slotName)
        : isHostedRunnerSlotName(slotName) && !isHostedSmallRunnerSlotName(slotName);
    if (!valid) throw new Error("Hosted runner slot belongs to a different namespace.");
    if (this.durableObjectName !== null && this.durableObjectName !== slotName) {
      throw new Error("Hosted runner slot does not match the addressed Durable Object.");
    }
  }

  private assertRunnerSlotAllocationIdentity(input: { releaseId: string; slotName: string }): void {
    this.assertRunnerSlotNamespace(input.slotName);
    if (input.releaseId !== resolveHostedRunnerReleaseId(this.environment)) {
      throw new Error("Hosted runner slot allocation release is stale.");
    }
  }

  private async readStandbyHealth(
    deadlineAtEpochMs: number,
  ): Promise<Record<string, unknown>> {
    // Observe only: SDK containerFetch may start a stopped process.
    const response = await this.ctx.container!.getTcpPort(RUNNER_PORT).fetch(RUNNER_HEALTH_URL, {
      method: "GET",
      signal: AbortSignal.timeout(requireRunnerSlotRemainingTime(deadlineAtEpochMs)),
    });
    const payload: unknown = await response.json();
    if (!response.ok || !isRunnerSlotHealthRecord(payload)) {
      throw new Error("Hosted standby health proof was unavailable.");
    }
    return payload;
  }

  private assertPristineStandbyHealth(
    payload: Record<string, unknown>,
    input: {
      releaseId: string;
      region: HostedRunnerRegion;
    },
  ): { bundleFingerprint: string; sourceFingerprint: string; clinicalNoticeRevision?: number } {
    // Pristine inventory still requires configured image identity. Admission of
    // complete image pairs belongs to the same owner as ordinary runner health.
    readRunnerSlotRequiredEnvironmentString(
      this.environment.HOSTED_EXECUTION_RUNNER_BUNDLE_FINGERPRINT,
      "HOSTED_EXECUTION_RUNNER_BUNDLE_FINGERPRINT",
    );
    readRunnerSlotRequiredEnvironmentString(
      this.environment.HOSTED_EXECUTION_RUNNER_SOURCE_FINGERPRINT,
      "HOSTED_EXECUTION_RUNNER_SOURCE_FINGERPRINT",
    );
    const runnerBundle = isRunnerSlotHealthRecord(payload.runnerBundle) ? payload.runnerBundle : null;
    const bundleFingerprint = runnerBundle?.bundleFingerprint;
    const sourceFingerprint = runnerBundle?.sourceFingerprint;
    if (typeof bundleFingerprint !== "string" || typeof sourceFingerprint !== "string") {
      throw new Error("Hosted standby slot failed pristine readiness proof: runner_image_fingerprints.");
    }
    const failedChecks: string[] = [];
    if (payload.activeJobCount !== 0) failedChecks.push("active_job_count");
    if (payload.hostedRuntimeArchitectureVersion !== HOSTED_RUNTIME_ARCHITECTURE_VERSION) {
      failedChecks.push("hosted_runtime_architecture_version");
    }
    if (payload.hostedWorkerReleaseId !== input.releaseId) {
      failedChecks.push("hosted_worker_release_id");
    }
    if (payload.poisoned !== false) failedChecks.push("poisoned");
    if (payload.workspaceInvocationAcceptedCount !== 0) {
      failedChecks.push("workspace_invocation_accepted_count");
    }
    if (!hostedRunnerImageMatches(
      this.environment, bundleFingerprint, sourceFingerprint,
    )) {
      failedChecks.push("runner_image_fingerprints");
    }
    if (failedChecks.length > 0) {
      throw new Error(
        `Hosted standby slot failed pristine readiness proof: ${failedChecks.join(", ")}.`,
      );
    }
    return { bundleFingerprint, sourceFingerprint, ...(typeof payload.clinicalNoticeRevision === "number" ? { clinicalNoticeRevision: payload.clinicalNoticeRevision } : {}) };
  }

  private async recordRuntimeFailureBeforeStop(request: { userId: string; attemptId: string; leaseGeneration: string }, error: unknown): Promise<void> {
    const phaseCode = readRunnerContainerErrorDetails(error)?.[HOSTED_RUNTIME_FAILURE_PHASE_CODE_DETAIL_KEY];
    await commandHostedRuntimeOwner({ source: this.environment, userId: request.userId, timeoutMs: 1_000,
      command: { operation: "record_failure", attemptId: request.attemptId, generation: request.leaseGeneration,
        errorCode: isHostedRuntimeFailurePhaseCode(phaseCode) ? phaseCode : "runtime_error" },
    }).catch(() => undefined);
  }

  async startSupervisedInvocation(
    payload: HostedExecutionContainerSupervisedInvocationRequest,
  ): Promise<{ accepted: true }> {
    this.authorizeBoundUser(payload.userId);
    const parsed = parseHostedExecutionContainerInvokeInput(payload);
    const request = parsed.job.request;
    if (request.userId !== payload.userId) throw new Error("Hosted runtime member mismatch.");
    const target = this.requireRunnerSlotStore().read();
    if (target.state !== "bound") throw new Error("Hosted runtime slot is not bound.");
    const identity = { attemptId: request.attemptId, generation: request.leaseGeneration };
    const authority = await commandHostedRuntimeOwner({
      source: this.environment, userId: payload.userId,
      command: { ...payload.launch, operation: "prepare_launch", ...identity,
        runnerContainerName: target.slotName, workspaceVersion: request.workspaceVersion,
        processingMode: request.processingMode ?? "default" },
    });
    if (authority.status !== "updated" || authority.owner?.workspaceVersion !== request.workspaceVersion) {
      throw new Error("Hosted runtime launch authority is stale.");
    }
    const receipts = this.requireInvocationReceiptStore();
    // Reserve durably before launch. Retrying after eviction never reexecutes
    // an ambiguous invocation; reconciliation inspects this exact target.
    if (receipts.register(identity, { workspaceVersion: request.workspaceVersion,
      platformAiUsageAllowed: authority.owner.platformAiUsageAllowed }) === "existing") return { accepted: true };
    const result = this.invoke(payload);
    this.ctx.waitUntil(result.then(async () => {
      if (!receipts.complete(identity)) return;
      const recorded = await recordHostedRuntimeOwnerCompletion({
        source: this.environment,
        userId: payload.userId,
        attemptId: payload.job.request.attemptId,
        generation: payload.job.request.leaseGeneration,
        settledRunnerContainerName: target.slotName,
      });
      if (recorded.completed) await this.onRuntimeCompletionRecorded({
        attemptId: payload.job.request.attemptId,
        leaseGeneration: payload.job.request.leaseGeneration,
        userId: payload.userId,
      });
    }).catch((error: unknown) => {
      // Transport loss is not stoppedness. Keep the exact target and native
      // liveness evidence for the existing ensure/reconciliation path.
      emitHostedExecutionStructuredLog({
        component: "container", level: "warn", phase: "checkpoint",
        message: "Hosted runtime supervision needs reconciliation.",
        userId: payload.userId,
        details: { ...buildHostedExecutionSafeErrorDiagnostics(error), workspaceAttemptId: payload.job.request.attemptId },
      });
    }));
    return { accepted: true };
  }

  async recordSupervisedRuntimeCompletion(input: { userId: string; attemptId: string; generation: string; result: HostedWorkspaceInvocationResult }): Promise<HostedRuntimeCompletionReceipt> {
    this.authorizeBoundUser(input.userId);
    if (!this.requireInvocationReceiptStore().complete(input)) return { completed: false, reason: "native_receipt_mismatch" };
    const completed = await recordHostedRuntimeOwnerCompletion({
      source: this.environment, userId: input.userId, attemptId: input.attemptId, generation: input.generation,
    });
    if (completed.completed) await this.onRuntimeCompletionRecorded({ userId: input.userId, attemptId: input.attemptId, leaseGeneration: input.generation });
    return completed;
  }

  async readSupervisedInvocation(input: { userId: string }): Promise<RunnerInvocationReceipt | null> {
    this.authorizeBoundUser(input.userId);
    return this.requireInvocationReceiptStore().read();
  }

  async beginRuntimeUsageSettlement(input: { userId: string; attemptId: string; generation: string; reportId: string }): Promise<boolean> {
    this.authorizeBoundUser(input.userId);
    return this.requireInvocationReceiptStore().beginUsageSettlement(input, input.reportId);
  }

  async finishRuntimeUsageSettlement(input: { userId: string; attemptId: string; generation: string; reportId: string; allowed: boolean }): Promise<void> {
    this.authorizeBoundUser(input.userId);
    this.requireInvocationReceiptStore().finishUsageSettlement(input, input.reportId, input.allowed);
  }

  // Existing Workers may finish requests across controller deployment.
  async runtimeUsageSettlementAllowsProviders(input: { userId: string; attemptId: string; generation: string }): Promise<boolean> {
    this.authorizeBoundUser(input.userId);
    return this.requireInvocationReceiptStore().usageSettlementAllowsProviders(input);
  }

  /** Only the Worker calls this after an authenticated Web authorization response. */
  async setRecapMediaScope(input: { userId: string; attemptId: string; generation: string; eventId: string | null }): Promise<void> {
    this.authorizeBoundUser(input.userId);
    const invocation = this.requireInvocationReceiptStore().readProviderInvocation();
    if (!invocation || invocation.attemptId !== input.attemptId || invocation.generation !== input.generation) return;
    if (input.eventId === null) {
      if (this.recapMedia?.attemptId === input.attemptId && this.recapMedia.generation === input.generation) this.recapMedia.active = false;
    } else this.recapMedia = { attemptId: input.attemptId, generation: input.generation, eventId: input.eventId, active: true,
      count: this.recapMedia?.eventId === input.eventId ? this.recapMedia.count : 0 };
  }

  async consumeRecapMediaRequest(input: { userId: string; attemptId: string; generation: string }): Promise<boolean> {
    this.authorizeBoundUser(input.userId);
    const invocation = this.requireInvocationReceiptStore().readProviderInvocation();
    const scope = this.recapMedia;
    if (!invocation || !scope?.active || invocation.attemptId !== input.attemptId || invocation.generation !== input.generation
      || scope.attemptId !== input.attemptId || scope.generation !== input.generation || scope.count >= RECAP_MEDIA_REQUESTS) return false;
    scope.count += 1;
    return true;
  }

  private hasRecapMediaScope(invocation: { attemptId: string; generation: string }): boolean {
    return this.recapMedia?.active === true && this.recapMedia.attemptId === invocation.attemptId && this.recapMedia.generation === invocation.generation;
  }

  async readProviderAuthority(): Promise<RunnerProviderAuthority | null> {
    const binding = this.readRunnerSlotBindingOptional();
    if (!binding?.userId || (binding.state !== "bound" && binding.state !== "retiring")) return null;
    const receipts = this.requireInvocationReceiptStore();
    let invocation = receipts.readProviderInvocation();
    if (!invocation) return null;
    // Rolling deploy: old registered invocations have no native provider context.
    // Import it once; fresh launches persist it before any container execution.
    if (!invocation.context) {
      const { owner } = await commandHostedRuntimeOwner({ source: this.environment,
        userId: binding.userId, command: { operation: "reconcile" } });
      if (!owner || owner.attemptId !== invocation.attemptId || owner.generation !== invocation.generation
        || owner.runnerContainerName !== binding.slotName || owner.workspaceVersion === null
        || !["starting", "active", "retiring"].includes(owner.phase)) return null;
      receipts.restoreProviderContext(invocation, { workspaceVersion: owner.workspaceVersion,
        platformAiUsageAllowed: owner.platformAiUsageAllowed });
      invocation = receipts.readProviderInvocation();
    }
    const state = this.readRunnerSlotBindingOptional()?.state;
    if (state !== "bound" && state !== "retiring") return null;
    return invocation?.context ? { retiring: state === "retiring", userId: binding.userId, attemptId: invocation.attemptId,
      generation: invocation.generation, ...invocation.context, recapMediaScoped: this.hasRecapMediaScope(invocation), settlementPending: invocation.settlementPending } : null;
  }

  private requireInvocationReceiptStore(): RunnerInvocationReceiptStore {
    if (!this.ctx.storage.sql) throw new Error("Native invocation receipts require SQLite storage.");
    return this.invocationReceipts ??= new RunnerInvocationReceiptStore(this.ctx.storage.sql);
  }

  async invoke(
    payload: HostedExecutionContainerInvokeRequest,
  ): Promise<HostedExecutionRunnerJobResult> {
    this.authorizeBoundUser(payload.userId);
    this.noteContainerInteraction();
    const invocationInteractionGeneration = this.containerInteractionGeneration;
    const input = parseHostedExecutionContainerInvokeInput(payload);
    const routeUserId = readHostedExecutionRunnerJobUserId(input.job);
    if (
      this.workspaceInvocationNoPointerAbort
      && runnerWorkspaceInvocationOperationMatches(
        this.workspaceInvocationNoPointerAbort,
        input.job.request,
        routeUserId,
      )
    ) {
      throw new Error(WORKSPACE_INVOCATION_PREEMPTED_ABORT_MESSAGE);
    }
    const existingOperation = this.workspaceInvocationOperations.find((operation) =>
      runnerWorkspaceInvocationOperationMatches(
        operation,
        input.job.request,
        routeUserId,
      )
    );
    if (existingOperation) {
      if (!existingOperation.result) {
        throw new Error("Hosted runner invocation result was not registered.");
      }
      return await existingOperation.result;
    }
    const operation = createRunnerWorkspaceInvocationOperation(input);
    const currentOperation = this.readWorkspaceInvocationOperation();
    if (
      currentOperation?.abortResult
      || currentOperation?.abortController.signal.aborted
    ) {
      operation.abortController.abort(
        new Error(WORKSPACE_INVOCATION_PREEMPTED_ABORT_MESSAGE),
      );
    }
    const result = this.withLifecycleLock(async () => {
      if (operation.abortController.signal.aborted) {
        this.removeWorkspaceInvocationOperation(operation);
        throwIfRunnerContainerOperationAborted(
          operation.abortController.signal,
        );
      }
      if (this.readWorkspaceInvocationOperation() !== operation) {
        this.removeWorkspaceInvocationOperation(operation);
        throw new Error(
          "Hosted runner container still has an active workspace invocation.",
        );
      }
      this.authorizeBoundUser(routeUserId);
      return await this.invokeHostedExecution(input, operation);
    }, {
      // The exact operation is registered synchronously before lifecycle
      // admission, so pointerless blocking is reserved for lifecycle work
      // that has no invocation owner.
      blockPointerlessWake: false,
    });
    operation.result = result;
    this.workspaceInvocationOperations.push(operation);
    const completedResult = await result;
    if (this.readWorkspaceInvocationOperation() !== operation) {
      const pending: RunnerContainerPendingCompletionCleanup = {
        attemptId: input.job.request.attemptId,
        expectedInteractionGeneration: invocationInteractionGeneration,
        leaseGeneration: input.job.request.leaseGeneration,
        userId: routeUserId,
      };
      const cleanupRecorded = await this.withLifecycleLock(async () => {
        if (this.readWorkspaceInvocationOperation() === operation) {
          return false;
        }
        const recorded = this.recordedCompletionCleanup;
        if (recorded && runnerCompletionCleanupMatches(pending, recorded)) {
          this.pendingCompletionCleanup = null;
          this.recordedCompletionCleanup = null;
          return true;
        }
        this.pendingCompletionCleanup = pending;
        return false;
      }, { blockPointerlessWake: false });
      if (cleanupRecorded) await this.evaluateWarmContainerLifecycle({
        expectedInteractionGeneration: pending.expectedInteractionGeneration,
        trigger: "invoke-completed",
        userId: pending.userId,
      });
    }
    return completedResult;
  }

  async onRuntimeCompletionRecorded(
    input: RunnerContainerRuntimeCompletionRecordedInput,
  ): Promise<void> {
    this.authorizeBoundUser(input.userId);
    if (this.recapMedia?.attemptId === input.attemptId && this.recapMedia.generation === input.leaseGeneration) this.recapMedia.active = false;
    const pending = await this.withLifecycleLock(async () => {
      this.authorizeBoundUser(input.userId);
      const pending = this.pendingCompletionCleanup;
      if (!pending || !runnerCompletionCleanupMatches(pending, input)) {
        this.recordedCompletionCleanup = { ...input };
        return;
      }
      this.pendingCompletionCleanup = null;
      this.recordedCompletionCleanup = null;
      return pending;
    }, { blockPointerlessWake: false });
    if (pending) await this.evaluateWarmContainerLifecycle({
      expectedInteractionGeneration: pending.expectedInteractionGeneration,
      trigger: "invoke-completed",
      userId: pending.userId,
    });
  }

  async destroyInstance(): Promise<void> {
    const binding = this.readRunnerSlotBindingOptional();
    if (binding) {
      await this.retireStandbySlot(binding.claimId === null ? {} : { claimId: binding.claimId });
      return;
    }
    await this.destroyRunnerInstance();
  }

  private async destroyRunnerInstance(): Promise<void> {
    this.noteContainerInteraction();
    this.pendingCompletionCleanup = null;
    this.recordedCompletionCleanup = null;
    // Retirement must interrupt preparation before queuing behind its lifecycle
    // lock. A normal Error forces cold-start cleanup instead of preserving the
    // startup window used for retryable readiness timeouts.
    for (const readiness of this.readinessOperations) {
      readiness.abort(new Error("runner preparation retired"));
    }
    const operationsAtDestroy = [...this.workspaceInvocationOperations];
    for (const operation of operationsAtDestroy) {
      if (!operation.abortController.signal.aborted) {
        operation.abortController.abort(
          new Error("workspace invocation container destroyed"),
        );
      }
    }
    try {
      await this.withLifecycleLock(async () =>
        this.stopWarmContainer({
          reason: "destroy-instance",
        })
      );
    } catch (error) {
      for (const operation of operationsAtDestroy) {
        if (this.workspaceInvocationOperations.includes(operation)) {
          operation.requiresFailClosedStopReason = "cleanup_failed";
        }
      }
      throw error;
    }
    for (const operation of operationsAtDestroy) {
      this.removeWorkspaceInvocationOperation(operation);
    }
  }

  async readActiveRuntimeUserFence(): Promise<WorkerActiveRuntimeUserFenceResult> {
    const abortInProgress = this.workspaceInvocationNoPointerAbort;
    const active = this.readWorkspaceInvocationOperation();
    if (active && !abortInProgress && !active.abortResult && !active.requiresFailClosedStopReason) {
      // Observing the registered owner admits no work and performs no I/O.
      // Preserve its completion generation; actual arrivals still invalidate it.
      return createActiveRuntimeUserFence(active);
    }
    this.noteContainerInteraction();
    if (abortInProgress) {
      return createActiveRuntimeUserFence(abortInProgress);
    }
    if (!active) {
      const stopped = this.statusProvesRunnerStopped(await readRunnerContainerStatus(this));
      if (this.warmShellInvalidatedByUnsettledDestroy && !stopped) {
        throw new Error(
          "Hosted runner container has an unsettled fail-closed stop.",
        );
      }
      if (stopped) {
        this.warmShellInvalidatedByUnsettledDestroy = false;
      } else {
        const activeInContainer = await this.readWorkspaceInvocationActiveFromHealth();
        if (activeInContainer) {
          throw new Error("Hosted runner container health still reports active workspace work.");
        }
      }
      return this.finishInactiveRuntimeFenceRead();
    }

    if (active.abortResult) {
      return createActiveRuntimeUserFence(active);
    }
    if (active.requiresFailClosedStopReason === "cleanup_failed") {
      const status = await readRunnerContainerStatus(this);
      if (this.workspaceInvocationPriorityOwnerChanged(active)) {
        return this.finishInactiveRuntimeFenceRead();
      }
      if (this.statusProvesRunnerStopped(status)) {
        this.warmShellInvalidatedByUnsettledDestroy = false;
        this.clearPreservedWorkspaceInvocationActiveOperation(active);
        return this.finishInactiveRuntimeFenceRead();
      }
      return createActiveRuntimeUserFence(active);
    }
    if (active.requiresFailClosedStopReason === "transport_uncertain") {
      const status = await readRunnerContainerStatus(this);
      if (this.workspaceInvocationPriorityOwnerChanged(active)) {
        return this.finishInactiveRuntimeFenceRead();
      }
      if (this.statusProvesRunnerStopped(status)) {
        this.warmShellInvalidatedByUnsettledDestroy = false;
        this.clearPreservedWorkspaceInvocationActiveOperation(active);
        return this.finishInactiveRuntimeFenceRead();
      }
    }

    return createActiveRuntimeUserFence(active);
  }

  async ensureReadyForProcessing(
    payload: RunnerContainerEnsureReadyForProcessingInput,
  ): Promise<RunnerContainerEnsureReadyForProcessingResult> {
    this.authorizeBoundUser(payload.userId);
    this.noteContainerInteraction();
    const input = parseRunnerContainerEnsureReadyForProcessingInput(payload);
    const readinessRequestedAtEpochMs = Date.now();
    // Start the wall-clock deadline before lifecycle-lock admission. A queued
    // readiness request must not receive a fresh timeout after its caller-side
    // guard has already elapsed.
    const readinessAbort = new AbortController();
    this.readinessOperations.add(readinessAbort);
    const readinessSignal = combineRunnerContainerAbortSignals(
      readinessAbort.signal, AbortSignal.timeout(input.timeoutMs),
    );
    let lifecycleLockAcquired = false;
    let cleanupSettlementTimedOut = false;
    const startupFailureObservation: RunnerContainerStartupFailureObservation = {
      stage: "lifecycle_lock_or_state_read",
    };
    const readiness = this.withLifecycleLock(async () => {
      this.authorizeBoundUser(input.userId);
      lifecycleLockAcquired = true;
      throwIfRunnerContainerOperationAborted(readinessSignal);
      const logContext: RunnerContainerLogContext = {
        userId: input.userId,
      };
      this.currentLogContext = logContext;
      try {
        let readinessResult: RunnerContainerEnsureReadyResult;
        try {
          readinessResult = await this.ensureContainerReady(
            input,
            readinessSignal,
            {
              startupFailureObservation,
              surfaceCleanupUnsettled: true,
              warmCodex: normalizeRunnerRuntimeProcessingMode(input.processingMode) === "default",
            },
          );
        } catch (error) {
          if (error instanceof RunnerContainerCleanupUnsettledError) {
            return { kind: "cleanup_unsettled" as const };
          }
          throw error;
        }
        if (readinessResult.runnerBusy) {
          return { kind: "cleanup_unsettled" as const };
        }
        return {
          action: readinessResult.action,
          kind: "ready" as const,
          preparesSupervisedLaunch: true as const,
        };
      } finally {
        if (this.currentLogContext === logContext) {
          this.currentLogContext = null;
        }
      }
    });
    try {
      const result = await raceRunnerContainerOperationAbort(
        readiness,
        readinessSignal,
        async () => {
          if (!lifecycleLockAcquired) {
            return;
          }
          // Once lifecycle work starts, ensureContainerReady owns any
          // fail-closed stop it initiated. Give that bounded stop time to
          // settle before the caller decides whether the write fence can be
          // cleared or preserved.
          const settled = await waitForRunnerContainerOperationSettlement(
            readiness,
            RUNNER_READINESS_ABORT_SETTLEMENT_TIMEOUT_MS,
          );
          cleanupSettlementTimedOut = !settled;
          return settled ? "use_operation_outcome" : undefined;
        },
      );
      if (result.kind === "cleanup_unsettled") {
        emitRunnerContainerStartupFailureObservation({
          cleanupUnsettled: true,
          orchestrationAttemptId: input.orchestrationAttemptId,
          readinessRequestedAtEpochMs,
          ...startupFailureObservation,
          timeoutMs: input.timeoutMs,
        });
      }
      return result;
    } catch (error) {
      emitRunnerContainerStartupFailureObservation({
        cleanupUnsettled: cleanupSettlementTimedOut,
        orchestrationAttemptId: input.orchestrationAttemptId,
        readinessRequestedAtEpochMs,
        ...startupFailureObservation,
        timeoutMs: input.timeoutMs,
      });
      if (cleanupSettlementTimedOut) {
        return { kind: "cleanup_unsettled" };
      }
      throw error;
    } finally {
      // The caller's timeout can precede native cleanup. Keep cancellation
      // registered until the actual lifecycle operation settles.
      void readiness.then(
        () => this.readinessOperations.delete(readinessAbort),
        () => this.readinessOperations.delete(readinessAbort),
      );
    }
  }

  async abortWorkspaceInvocation(input: {
    attemptId: string;
    leaseGeneration: string;
    userId: string;
  }): Promise<RunnerWorkspaceInvocationAbortStatus> {
    this.authorizeBoundUser(input.userId);
    this.noteContainerInteraction();
    const existingAbort = this.workspaceInvocationNoPointerAbort;
    if (existingAbort) {
      if (
        runnerWorkspaceInvocationOperationMatches(
          existingAbort,
          input,
          input.userId,
        )
      ) {
        return await existingAbort.result;
      }
      return "stale";
    }
    const active = this.readWorkspaceInvocationOperation();
    if (!active) {
      const result = this.abortWorkspaceInvocationWithoutLocalPointer(input);
      const abortOperation: RunnerWorkspaceInvocationNoPointerAbort = {
        ...input,
        result,
      };
      this.workspaceInvocationNoPointerAbort = abortOperation;
      try {
        return await result;
      } finally {
        if (this.workspaceInvocationNoPointerAbort === abortOperation) {
          this.workspaceInvocationNoPointerAbort = null;
        }
      }
    }
    if (
      !runnerWorkspaceInvocationOperationMatches(active, input, input.userId)
    ) {
      return "stale";
    }
    if (active.abortResult) {
      return await active.abortResult;
    }
    for (const queuedOperation of this.workspaceInvocationOperations.slice(1)) {
      if (!queuedOperation.abortController.signal.aborted) {
        queuedOperation.abortController.abort(
          new Error(WORKSPACE_INVOCATION_PREEMPTED_ABORT_MESSAGE),
        );
      }
    }
    const abortResult = this.abortRegisteredWorkspaceInvocation(active, input);
    active.abortResult = abortResult;
    const result = await abortResult;
    if (
      result === "failed"
      && active.abortResult === abortResult
    ) {
      active.abortResult = null;
    }
    return result;
  }

  private async abortRegisteredWorkspaceInvocation(
    active: RunnerWorkspaceInvocationOperation,
    input: {
      attemptId: string;
      leaseGeneration: string;
      userId: string;
    },
  ): Promise<RunnerWorkspaceInvocationAbortStatus> {
    const retryingCleanupFailure =
      active.requiresFailClosedStopReason === "cleanup_failed";
    const childAbortStatus = active.abortEndpointReady
      ? await this.postWorkspaceInvocationAbort(input)
      : "failed";
    const childOwnsSettlement =
      childAbortStatus === "accepted"
      || childAbortStatus === "queued";
    if (
      !childOwnsSettlement
      && !active.abortController.signal.aborted
    ) {
      active.abortController.abort(
        new Error(WORKSPACE_INVOCATION_PREEMPTED_ABORT_MESSAGE),
      );
    }
    if (!active.result) {
      return "failed";
    }
    await active.result.catch(() => undefined);
    if (this.readWorkspaceInvocationOperation() !== active) {
      return "accepted";
    }
    if (
      active.requiresFailClosedStopReason === "cleanup_failed"
      && !retryingCleanupFailure
    ) {
      return "failed";
    }
    if (active.requiresFailClosedStopReason) {
      try {
        await this.withLifecycleLock(async () =>
          await this.stopWarmContainer({
            failClosed: true,
            reason: "invoke-failure",
          })
        );
      } catch {
        active.requiresFailClosedStopReason = "cleanup_failed";
        return "failed";
      }
    }
    if (this.warmShellInvalidatedByUnsettledDestroy) {
      active.requiresFailClosedStopReason = "cleanup_failed";
      return "failed";
    }
    this.workspaceInvocationOperations =
      this.workspaceInvocationOperations.filter((operation) =>
        operation !== active
        && !operation.abortController.signal.aborted
      );
    return "accepted";
  }

  async ensureProcessing(input: RunnerContainerEnsureProcessingInput): Promise<RunnerContainerEnsureProcessingResult> {
    assertRunnerContainerEnsureProcessingUserIds(input);
    let startAction: Extract<RunnerContainerEnsureProcessingResult, { kind: "accepted" }>["action"] = "started";
    if (input.activeRuntime) {
      const wake = await this.wakeRuntime(input.activeRuntime);
      if (wake.kind === "accepted") {
        return {
          wakeDiagnostics: wake.wakeDiagnostics,
          action: wake.action,
          kind: "accepted",
        };
      }

      if (wake.kind === "unknown") {
        return {
          wakeDiagnostics: wake.wakeDiagnostics,
          kind: "wake-unconfirmed",
          reason: wake.reason,
        };
      }

      if (!input.invoke) {
        return {
          wakeDiagnostics: wake.wakeDiagnostics,
          kind: "start-required",
          reason: "no-active-child",
        };
      }
      startAction = "restarted";
    }

    this.authorizeBoundUser(input.userId);
    this.noteContainerInteraction();
    if (!input.invoke) {
      return {
        kind: "start-required",
        reason: "no-active-child",
      };
    }

    try {
      return {
        action: startAction,
        kind: "accepted",
        result: await this.invoke(input.invoke),
      };
    } catch (error) {
      if (error instanceof HostedRunnerContainerShuttingDownError) {
        return {
          kind: "start-required",
          reason: "no-active-child",
        };
      }
      const failure = buildRunnerContainerProcessingFailure(error);
      if (failure) {
        return {
          failure,
          kind: "failed",
        };
      }
      throw error;
    }
  }

  async wakeRuntime(input: RunnerRuntimeWakeInput): Promise<
    RunnerRuntimeWakeResult & { wakeDiagnostics: RunnerRuntimeWakeDiagnostics }
  > {
    const diagnostics: RunnerRuntimeWakeDiagnostics = {
      wakeEnteredAtEpochMs: Date.now(), wakeStage: "admission",
    };
    const result = await this.wakeRuntimeObserved(input, diagnostics);
    return { ...result, wakeDiagnostics: { ...diagnostics, wakeFinishedAtEpochMs: Date.now() } };
  }

  private async wakeRuntimeObserved(
    input: RunnerRuntimeWakeInput,
    diagnostics: RunnerRuntimeWakeDiagnostics,
  ): Promise<RunnerRuntimeWakeResult> {
    this.authorizeBoundUser(input.userId);
    this.noteContainerInteraction();
    const destroyRequestAtWakeStart = this.lastDestroyRequest;
    const stopGenerationAtWakeStart = this.stopGeneration;
    if (this.workspaceInvocationNoPointerAbort) {
      return { kind: "unknown", reason: "active-child-rejected" };
    }
    const active = this.readWorkspaceInvocationOperation();
    diagnostics.wakeActivePointerPresent = active !== null;
    diagnostics.wakeLifecyclePendingCount = this.lifecycleLockPendingCount;
    if (active && !runnerWorkspaceInvocationMatchesWake(active, input)) {
      return { kind: "unknown", reason: "active-child-rejected" };
    }

    if (
      active
      && (
        active.abortResult
        || (
          active.abortController.signal.aborted
          && active.requiresFailClosedStopReason !== "cleanup_failed"
        )
      )
    ) {
      return { kind: "unknown", reason: "active-child-rejected" };
    }

    if (
      this.warmShellInvalidatedByUnsettledDestroy
      && active?.requiresFailClosedStopReason !== "cleanup_failed"
    ) {
      return { kind: "unknown", reason: "active-child-rejected" };
    }

    if (active?.requiresFailClosedStopReason === "cleanup_failed") {
      const status = await readRunnerContainerStatus(this);
      if (
        this.workspaceInvocationPriorityOwnerChanged(active)
      ) {
        return { kind: "unknown", reason: "active-child-rejected" };
      }
      if (this.statusProvesRunnerStopped(status)) {
        this.warmShellInvalidatedByUnsettledDestroy = false;
        this.clearPreservedWorkspaceInvocationActiveOperation(active);
        if (this.workspaceInvocationCoordinationChanged(null)) {
          return { kind: "unknown", reason: "active-child-rejected" };
        }
        return { kind: "not-wakeable", reason: "no-active-child" };
      }
      if (await this.settleExactWorkspaceInvocationForWake(input)) {
        return { kind: "not-wakeable", reason: "no-active-child" };
      }
      return { kind: "unknown", reason: "active-child-rejected" };
    }

    if (active?.requiresFailClosedStopReason === "transport_uncertain") {
      const status = await readRunnerContainerStatus(this);
      if (
        this.workspaceInvocationCoordinationChanged(active)
      ) {
        return { kind: "unknown", reason: "active-child-rejected" };
      }
      if (this.statusProvesRunnerStopped(status)) {
        this.warmShellInvalidatedByUnsettledDestroy = false;
        this.clearPreservedWorkspaceInvocationActiveOperation(active);
        if (this.workspaceInvocationCoordinationChanged(null)) {
          return { kind: "unknown", reason: "active-child-rejected" };
        }
        return { kind: "not-wakeable", reason: "no-active-child" };
      }
    }

    if (active && !active.abortEndpointReady) {
      return { kind: "unknown", reason: "active-child-rejected" };
    }

    if (!active && this.pointerlessWakeBlockingLifecycleCount > 0) {
      return { kind: "unknown", reason: "active-child-rejected" };
    }

    if (!active && this.isPlatformContainerDefinitelyStopped()) {
      return { kind: "not-wakeable", reason: "no-active-child" };
    }

    if (
      active
      && input.processingMode === "inbox_media_retention"
      && !active.requiresFailClosedStopReason
    ) {
      // Finite retention work treats a wake as foreground preemption, which
      // interrupts its checkpoint. The exact healthy operation already proves
      // admission; same-mode rechecks must not interrupt it. Recovery and
      // pointerless probes keep the existing paths above and below.
      return { action: "already_running", kind: "accepted" };
    }

    this.noteRunnerActivity("runtime-wake");
    const runtimeWakeSignal = AbortSignal.timeout(DEFAULT_RUNNER_RUNTIME_WAKE_TIMEOUT_MS);
    try {
      diagnostics.wakeStage = "dispatch";
      diagnostics.wakeDispatchAtEpochMs = Date.now();
      // A wake probes an existing child; SDK proxying can read stale lifecycle
      // state and enter startup before sending. Cold starts have a separate owner.
      const response = await this.ctx.container!.getTcpPort(RUNNER_PORT).fetch(
        RUNNER_RUNTIME_WAKE_URL,
        {
          body: JSON.stringify(input),
          headers: {
            "content-type": "application/json; charset=utf-8",
          },
          method: "POST",
          signal: runtimeWakeSignal,
        },
      );
      diagnostics.wakeResponseAtEpochMs = Date.now();
      diagnostics.wakeStatus = response.status;
      copyRuntimeWakeHandlerTiming(response.headers, diagnostics);
      const acceptedHeader = response.headers.get("x-runtime-wake-accepted");
      const accepted = acceptedHeader === "1";
      const explicitlyRejected = acceptedHeader === "0";
      const absent = response.headers.get("x-runtime-wake-absent") === "1";
      const identityChecked =
        response.headers.get("x-runtime-wake-identity-checked") === "1";
      const mismatch = response.headers.get("x-runtime-wake-mismatch") === "1";
      const pending = response.headers.get("x-runtime-wake-pending") === "1";
      diagnostics.wakeStage = "drain";
      diagnostics.wakeAccepted = accepted;
      diagnostics.wakePending = pending;
      diagnostics.wakeIdentityChecked = identityChecked;
      diagnostics.wakeAbsent = absent;
      diagnostics.wakeMismatch = mismatch;
      await drainRunnerContainerMetadataResponseBody(response, {
        signal: runtimeWakeSignal,
      });
      diagnostics.wakeDrainFinishedAtEpochMs = Date.now();
      diagnostics.wakeStage = "acknowledgement";
      const acceptedWithoutIdentityProof =
        response.ok && accepted && !active && !identityChecked;
      let legacyNoActiveChild = false;
      if (
        response.ok
        && !active
        && explicitlyRejected
        && !accepted
        && !absent
        && !identityChecked
        && !mismatch
      ) {
        try {
          diagnostics.wakeStage = "legacy_health";
          legacyNoActiveChild = !(await this.readWorkspaceInvocationActiveFromHealth());
        } catch {
          legacyNoActiveChild = false;
        }
      }
      if (!response.ok || !accepted || acceptedWithoutIdentityProof) {
        emitHostedExecutionStructuredLog({
          component: "container",
          details: {
            runtimeWakeAccepted: accepted,
            runtimeWakeAbsent: absent,
            runtimeWakeIdentityChecked: identityChecked,
            runtimeWakeLegacyNoActiveChild: legacyNoActiveChild,
            runtimeWakeMismatch: mismatch,
            runtimeWakeStatus: response.status,
            workspaceAttemptId: input.attemptId,
          },
          level: "warn",
          message: "Hosted execution container runtime wake was not accepted by a verified active child.",
          phase: "scheduled",
          userId: input.userId,
        });
      }
      if (acceptedWithoutIdentityProof) {
        return { kind: "unknown", reason: "container-rpc-error" };
      }
      if (
        (
          !active
          && (
            this.lastDestroyRequest !== destroyRequestAtWakeStart
            || this.stopGeneration !== stopGenerationAtWakeStart
          )
        )
        || this.workspaceInvocationCoordinationChanged(active)
      ) {
        return { kind: "unknown", reason: "active-child-rejected" };
      }
      if (response.ok && accepted) {
        if (!active) {
          this.noteContainerInteraction();
        }
        return { action: pending ? "already_running" : "woken", kind: "accepted" };
      }
      if (response.ok && (absent || legacyNoActiveChild)) {
        if (active) {
          if (
            absent
            && active.requiresFailClosedStopReason === "transport_uncertain"
          ) {
            if (await this.settleExactWorkspaceInvocationForWake(input)) {
              return { kind: "not-wakeable", reason: "no-active-child" };
            }
          }
          return { kind: "unknown", reason: "active-child-rejected" };
        }
        return { kind: "not-wakeable", reason: "no-active-child" };
      }
      if (
        response.ok
        && active
        && explicitlyRejected
        && !absent
        && !mismatch
        && active.result
      ) {
        diagnostics.wakeStage = "exiting_owner";
        await active.result.catch(() => undefined);
        if (
          this.pointerlessWakeBlockingLifecycleCount > 0
          || this.workspaceInvocationCoordinationChanged(null)
        ) {
          return { kind: "unknown", reason: "active-child-rejected" };
        }
        return { kind: "not-wakeable", reason: "no-active-child" };
      }
      return { kind: "unknown", reason: "active-child-rejected" };
    } catch (error) {
      emitHostedExecutionStructuredLog({
        component: "container",
        details: {
          workspaceAttemptId: input.attemptId,
        },
        error,
        level: "warn",
        message: "Hosted execution container runtime wake failed best-effort.",
        phase: "scheduled",
        userId: input.userId,
      });
      if (
        error instanceof DOMException
        && error.name === "TimeoutError"
      ) {
        return { kind: "unknown", reason: "container-rpc-timeout" };
      }
      return { kind: "unknown", reason: "container-rpc-error" };
    } finally {
      diagnostics.wakeSignalAborted = runtimeWakeSignal.aborted;
    }
  }

  protected async retainNativeContainerIfWarm(
    stage: string,
  ): Promise<"stopped" | "unsettled" | "warm"> {
    // Keep the native status proof and activity renewal under one lifecycle
    // lock so idle expiry cannot stop the container between them.
    return await this.withLifecycleLock(async () => {
      if (this.isPlatformContainerDefinitelyStopped()) return "stopped";
      const status = await readRunnerContainerStatus(this);
      if (isRunnerContainerStopped(status)) {
        return "stopped";
      }
      if (
        this.warmShellInvalidatedByUnsettledDestroy
        || (status !== "running" && status !== "healthy")
      ) {
        return "unsettled";
      }
      return this.noteRunnerActivity(stage) ? "warm" : "unsettled";
    });
  }

  private isPlatformContainerDefinitelyStopped(): boolean {
    return this.ctx.container?.running === false;
  }

  private isPlatformContainerDefinitelyRunning(): boolean {
    return this.ctx.container?.running === true;
  }

  /** SDK status can lag the platform, which overrides a stale stopped status. */
  private statusProvesRunnerStopped(status: string | null): boolean {
    return isRunnerContainerStopped(status) && !this.isPlatformContainerDefinitelyRunning();
  }

  private shouldSkipWarmHealthForStoppedContainer(status: string | null): boolean {
    if (isRunnerContainerStopped(status)) {
      return !(this.warmShellInvalidatedByUnsettledDestroy && this.isPlatformContainerDefinitelyRunning());
    }
    return this.isPlatformContainerDefinitelyStopped();
  }

  async smokeHealth(input: HostedExecutionContainerSmokeHealthInput = {}): Promise<HostedExecutionContainerSmokeHealthResult> {
    this.noteContainerInteraction();
    return await this.withLifecycleLock(async () => {
      const readyTimeoutMs = readRunnerReadyTimeoutMs(this.environment);
      let smokeStartAttempted = false;
      let destroyAlreadyRequestedForRecycle = false;

      try {
        const destroyRequestBeforeRecycle = this.lastDestroyRequest;
        const containerSettledForSmoke = await this.stopWarmContainer({
          failClosed: false,
          reason: "deploy-smoke-recycle",
        });
        destroyAlreadyRequestedForRecycle = destroyRequestBeforeRecycle !== null
          || this.lastDestroyRequest !== destroyRequestBeforeRecycle;
        if (!containerSettledForSmoke) {
          // If recycle failed before it could request destroy, make one
          // cleanup attempt. If destroy was already requested, avoid issuing a
          // duplicate destroy while the platform may still be settling it.
          if (!destroyAlreadyRequestedForRecycle) {
            await this.stopWarmContainer({
              failClosed: false,
              reason: "deploy-smoke-cleanup",
            });
          }
          throw new Error("Hosted runner container smoke could not recycle the existing shell.");
        }
        smokeStartAttempted = true;
        await this.ensureSmokeContainerReady(readyTimeoutMs, {
          forceColdStart: true,
        });
        const smokeSignal = AbortSignal.timeout(readyTimeoutMs);
        const response = await this.containerFetch(
          RUNNER_HEALTH_URL,
          {
            signal: smokeSignal,
          },
        );
        const payload = await readRunnerContainerMetadataJsonObject(response, {
          signal: smokeSignal,
        });

        if (!response.ok || payload.ok !== true) {
          throw new Error(`Hosted runner container smoke health failed with HTTP ${response.status}.`);
        }
        const architectureVersion = typeof payload.hostedRuntimeArchitectureVersion === "string"
          ? payload.hostedRuntimeArchitectureVersion
          : null;
        if (architectureVersion !== HOSTED_RUNTIME_ARCHITECTURE_VERSION) {
          throw new HostedRunnerContainerArchitectureMismatchError({
            actualVersion: architectureVersion,
            expectedVersion: HOSTED_RUNTIME_ARCHITECTURE_VERSION,
          });
        }
        if (payload.poisoned === true) {
          throw new HostedRunnerContainerPoisonedError({
            lastCleanupStatus: typeof payload.lastCleanupStatus === "string"
              ? payload.lastCleanupStatus
              : null,
          });
        }
        const runnerBundle = parseRunnerContainerSmokeBundle(payload.runnerBundle);

        const codexShell = await this.smokeCodexShell(readyTimeoutMs);
        const directR2PresignedPut = input.directR2PresignedPut
          ? await this.smokeDirectR2PresignedPut(readyTimeoutMs, input.directR2PresignedPut)
          : undefined;
        const modelSmoke = await this.runRequestedModelSmoke(readyTimeoutMs, input.liveModelTurn);

        return {
          codexShell,
          ...(directR2PresignedPut === undefined ? {} : { directR2PresignedPut }),
          ...modelSmoke,
          ok: modelSmoke.liveModelTurnFailure === undefined,
          runnerBundle,
          service: typeof payload.service === "string" ? payload.service : null,
          status: response.status,
        };
      } finally {
        if (smokeStartAttempted) {
          await this.stopWarmContainer({
            failClosed: false,
            reason: "deploy-smoke-cleanup",
          });
        }
      }
    });
  }

  private async smokeCodexShell(
    readyTimeoutMs: number,
  ): Promise<NonNullable<HostedExecutionContainerSmokeHealthResult["codexShell"]>> {
    const smokeSignal = AbortSignal.timeout(Math.max(
      readyTimeoutMs,
      RUNNER_CODEX_SHELL_SMOKE_MIN_TIMEOUT_MS,
    ));
    const response = await this.containerFetch(
      RUNNER_CODEX_SHELL_SMOKE_URL,
      {
        method: "POST",
        signal: smokeSignal,
      },
    );
    const payload = await readRunnerContainerMetadataJsonObject(response, {
      signal: smokeSignal,
    });
    if (!response.ok || payload.ok !== true) {
      // The container reports content-free smoke diagnostics; carry them so
      // deploy failures stay debuggable through the worker layer.
      const smokeErrorMessage = typeof payload.smokeErrorMessage === "string"
        ? ` ${payload.smokeErrorMessage.slice(0, 512)}`
        : "";
      throw new Error(
        `Hosted runner container Codex shell smoke failed with HTTP ${response.status}.${smokeErrorMessage}`,
      );
    }
    const result = readRunnerContainerMetadataRecordProperty(payload.codexShell);
    return {
      cliSurfaceContractBytes: typeof result.cliSurfaceContractBytes === "number"
        ? result.cliSurfaceContractBytes
        : null,
      cliSurfaceHotPathProofCount: typeof result.cliSurfaceHotPathProofCount === "number"
        ? result.cliSurfaceHotPathProofCount
        : null,
      client: typeof result.client === "string" ? result.client : null,
      healthCommonsCliGoalProofCount: typeof result.healthCommonsCliGoalProofCount === "number"
        ? result.healthCommonsCliGoalProofCount
        : null,
      noteAddBytes: typeof result.noteAddBytes === "number" ? result.noteAddBytes : null,
      stderrBytes: typeof result.stderrBytes === "number" ? result.stderrBytes : null,
      vaultCliLlmsBytes: typeof result.vaultCliLlmsBytes === "number" ? result.vaultCliLlmsBytes : null,
      vaultCliPathBytes: typeof result.vaultCliPathBytes === "number" ? result.vaultCliPathBytes : null,
      vaultShowBytes: typeof result.vaultShowBytes === "number" ? result.vaultShowBytes : null,
    };
  }

  private async runRequestedModelSmoke(
    readyTimeoutMs: number,
    input: HostedExecutionContainerSmokeHealthInput["liveModelTurn"],
  ): Promise<Pick<HostedExecutionContainerSmokeHealthResult, "liveModelTurn" | "webModelTurns" | "admissionDigest" | "liveModelTurnFailure">> {
    if (!input) return {};
    try {
      if ("model" in input) return { liveModelTurn: await this.smokeLiveModelTurn(readyTimeoutMs, input) };
      const admissionDigest = input.measure ? await this.measureAdmissionDigest(readyTimeoutMs) : null;
      const webModelTurns = [];
      // Serial by design. Each model gets its own single-use egress fence.
      for (const probe of deployAdmissionProbes(Boolean(admissionDigest && admissionDigest === input.previousDigest))) {
        webModelTurns.push(await this.smokeLiveModelTurn(readyTimeoutMs, probe));
      }
      return { webModelTurns, ...(admissionDigest ? { admissionDigest } : {}) };
    } catch (error) {
      // Startup and version skew are retryable. A failed turn on the expected
      // candidate is terminal and must arrive with its bundle provenance.
      return { liveModelTurnFailure: error instanceof Error ? error.message : String(error) };
    }
  }

  private async measureAdmissionDigest(readyTimeoutMs: number): Promise<string | null> {
    try {
      const signal = AbortSignal.timeout(Math.max(readyTimeoutMs, RUNNER_LIVE_MODEL_TURN_SMOKE_MIN_TIMEOUT_MS));
      const response = await this.containerFetch(RUNNER_LIVE_MODEL_TURN_SMOKE_URL, {
        method: "POST", headers: { "x-murph-smoke-contract": "measure" }, signal,
      });
      const result = await readRunnerContainerMetadataJsonObject(response, { signal });
      if (response.ok && typeof result.digest === "string" && /^[a-f0-9]{64}$/u.test(result.digest)) return result.digest;
    } catch { /* Unavailable evidence requires every live probe. */ }
    return null;
  }

  protected async smokeLiveModelTurn(
    _readyTimeoutMs: number,
    _input: { model: string; serviceTier?: DeployAdmissionTier },
  ): Promise<NonNullable<HostedExecutionContainerSmokeHealthResult["liveModelTurn"]>> {
    throw new Error(
      "Hosted runner live model turn smoke is only supported by deploy smoke containers.",
    );
  }

  private async smokeDirectR2PresignedPut(
    readyTimeoutMs: number,
    input: NonNullable<HostedExecutionContainerSmokeHealthInput["directR2PresignedPut"]>,
  ): Promise<NonNullable<HostedExecutionContainerSmokeHealthResult["directR2PresignedPut"]>> {
    const smokeSignal = AbortSignal.timeout(Math.max(
      readyTimeoutMs,
      300_000,
    ));
    const response = await this.containerFetch(
      RUNNER_DIRECT_R2_PRESIGNED_PUT_SMOKE_URL,
      {
        body: JSON.stringify({
          ...(typeof input.byteLength === "number" ? { byteLength: input.byteLength } : {}),
          presignedPutUrl: input.presignedPutUrl,
          ...(typeof input.tlsCaCertificatePem === "string"
            ? { tlsCaCertificatePem: input.tlsCaCertificatePem }
            : {}),
        }),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
        signal: smokeSignal,
      },
    );
    const payload = await readRunnerContainerMetadataJsonObject(response, {
      signal: smokeSignal,
    });

    if (!response.ok || payload.ok !== true) {
      throw new Error(`Hosted runner direct R2 presigned PUT smoke failed with HTTP ${response.status}.`);
    }

    const result = readRunnerContainerMetadataRecordProperty(payload.directR2PresignedPut);
    return {
      byteLength: typeof result.byteLength === "number" ? result.byteLength : null,
      durationMs: typeof result.durationMs === "number" ? result.durationMs : null,
      ok: result.ok === true,
      payloadSha256: typeof result.payloadSha256 === "string" ? result.payloadSha256 : null,
      responseBodyBytes: typeof result.responseBodyBytes === "number"
        ? result.responseBodyBytes
        : null,
      status: typeof result.status === "number" ? result.status : null,
    };
  }

  override async onActivityExpired(notice?: RunnerRetiredSlotNotice | null): Promise<void> {
    // Routing grants nothing: it only addresses this slot's own durable retirement.
    // Old empty schedules, and notices for any other slot, run the ordinary check.
    const binding = this.readRunnerSlotBindingOptional();
    if (notice && binding?.state === "retired" && binding.slotName === notice.runnerContainerName) {
      await this.scheduleLifecycleCheck(Date.now() + readRunnerContainerLifecycleReevaluationMs(this.environment), notice);
      await this.notifyMemberSlotRetired(notice);
      return;
    }
    await this.evaluateWarmContainerLifecycle({
      expectedInteractionGeneration: this.containerInteractionGeneration,
      trigger: "activity-expired",
    });
  }

  private async evaluateWarmContainerLifecycle(
    input: RunnerContainerLifecycleEvaluationInput,
  ): Promise<void> {
    if (this.readRunnerSlotBindingOptional()?.state === "unbound") {
      this.renewPlatformActivityTimeout("standby-unbound-ready");
      return;
    }
    // Rearm before external reads and before waiting for the lifecycle lock:
    // invoke() holds that lock for the full lifetime of the child invocation.
    // An active invocation must let the SDK finish and service its next alarm.
    await this.scheduleLifecycleCheck(
      Date.now() + (input.trigger === "invoke-completed"
        ? HOSTED_CONTAINER_RUNTIME_COMPLETION_TIMEOUT_MS
        : readRunnerContainerLifecycleReevaluationMs(this.environment)),
    );
    const lifecycleObservedAtMs = Date.now();
    const lifecycleStagePrefix = input.trigger;
    const preserved = this.readWorkspaceInvocationOperation();
    if (preserved?.requiresFailClosedStopReason) await this.settlePreservedInvocation(preserved);
    const activeOperation = this.readWorkspaceInvocationOperation();
    if (activeOperation) {
      if (input.trigger === "activity-expired") {
        this.lastActivityExpiryAtMs = lifecycleObservedAtMs;
      }
      emitHostedExecutionStructuredLog({
        component: "container",
        details: {
          activeOperationKind: "workspace-invocation",
          ...this.buildLifecycleDiagnosticDetails(),
          lifecycleStage: `${lifecycleStagePrefix}-active-operation`,
          workspaceAttemptId: activeOperation.attemptId,
        },
        message: input.trigger === "activity-expired"
          ? "Hosted execution container activity expiry yielded to active runner operation."
          : "Hosted execution container completion cleanup yielded to active runner operation.",
        phase: "container.ready",
        userId: activeOperation.userId,
      });
      return;
    }

    // A completed native receipt does not prove canonical completion. Preserve
    // owner reconciliation (and its short retry) even while the shell is warm.
    // Otherwise local vetoes can avoid Web without suppressing that recovery.
    const hasCompletedNativeReceipt = this.readRunnerSlotBindingOptional()?.state === "bound"
      && this.requireInvocationReceiptStore().read()?.state === "completed";
    if (!hasCompletedNativeReceipt && !await this.canStopWarmContainer({
      expectedInteractionGeneration: input.expectedInteractionGeneration,
      lifecycleStagePrefix,
      userId: input.userId,
    })) return;

    // Control-plane latency must not hold the native lifecycle lock ahead of
    // an arriving message. Only destructive evaluation needs the lock; it
    // rechecks interaction ownership after this external read.
    if (this.containerInteractionGeneration !== input.expectedInteractionGeneration
      || !await this.runtimeOwnerAllowsIdleCleanup()) return;
    await this.withLifecycleLock(
      () => this.evaluateWarmContainerLifecycleLocked(input),
      { blockPointerlessWake: false },
    );
  }

  /** Preserved uncertainty clears only on a stop. An exact completed receipt
   * leaves no outcome to preserve, so the alarm may perform that stop itself;
   * otherwise it only observes one. Admission cannot overtake a child that ran. */
  private async settlePreservedInvocation(preserved: RunnerWorkspaceInvocationOperation): Promise<void> {
    try {
      const receipt = this.readRunnerSlotBindingOptional()?.state === "bound"
        ? this.requireInvocationReceiptStore().read() : null;
      if (receipt?.state === "completed" && receipt.attemptId === preserved.attemptId
        && receipt.generation === preserved.leaseGeneration) {
        await this.settleExactWorkspaceInvocationForWake(preserved);
      } else {
        await this.readActiveRuntimeUserFence();
      }
    } catch (error) {
      this.logLifecycleCleanupFailure("Hosted execution container could not settle its preserved invocation.", error, preserved.userId);
    }
  }

  private async evaluateWarmContainerLifecycleLocked(
    input: RunnerContainerLifecycleEvaluationInput,
  ): Promise<void> {
    const lifecycleStagePrefix = input.trigger;
    if (this.lifecycleInteractionChanged(input.expectedInteractionGeneration)) {
      return;
    }
    if (input.trigger === "activity-expired") {
      this.lastActivityExpiryAtMs = Date.now();
    }

    if (!await this.canStopWarmContainer({
      expectedInteractionGeneration: input.expectedInteractionGeneration,
      lifecycleStagePrefix,
      userId: input.userId,
    })) {
      return;
    }

    emitHostedExecutionStructuredLog({
      component: "container",
      details: {
        ...this.buildLifecycleDiagnosticDetails(),
        lifecycleStage: `${lifecycleStagePrefix}-cleanup`,
      },
      message: input.trigger === "activity-expired"
        ? "Hosted execution container activity expired; running cleanup."
        : "Hosted execution container invocation completed without retained warmth; running cleanup.",
      phase: "container.ready",
      userId: input.userId ?? this.currentLogContext?.userId,
    });
    const destroyed = await this.stopWarmContainer({
      expectedInteractionGeneration: input.expectedInteractionGeneration,
      failClosed: false,
      reason: input.trigger,
    });
    if (
      !destroyed
      || this.containerInteractionGeneration !== input.expectedInteractionGeneration
    ) {
      return;
    }
    await this.retireStoppedMemberSlot();
  }

  private async scheduleLifecycleCheck(atEpochMs: number, notice: RunnerRetiredSlotNotice | null = null): Promise<void> {
    this.deleteSchedules("onActivityExpired");
    // The SDK stores whole seconds. Round up so a receipt deadline cannot fire
    // early; generic RPC settlement only moves the SDK activity timeout, not
    // this persisted schedule. Never override alarm() or write its alarm here.
    await this.schedule(
      new Date(Math.ceil(atEpochMs / 1_000) * 1_000),
      "onActivityExpired",
      notice,
    );
  }

  private async retireStoppedMemberSlot(): Promise<void> {
    const binding = this.readRunnerSlotBindingOptional();
    if (binding?.state !== "bound") {
      this.deleteSchedules("onActivityExpired");
      return;
    }
    // finishRetirement clears the member, so arm the only way to redeliver first.
    const notice = { userId: binding.userId, runnerContainerName: binding.slotName };
    await this.scheduleLifecycleCheck(Date.now() + readRunnerContainerLifecycleReevaluationMs(this.environment), notice);
    // The caller holds the lifecycle lock and has proved native destruction
    // without a newer interaction. Fence late admissions before notifying the
    // user owner; this immutable target can never be restarted or rebound.
    const store = this.requireRunnerSlotStore();
    store.beginRetirement({ claimId: binding.claimId });
    store.finishRetirement();
    // Never await the user owner's consent lock from the slot lifecycle lock:
    // an arriving ensure may already hold it while reading this exact slot.
    this.ctx.waitUntil(this.notifyMemberSlotRetired(notice));
  }

  private async notifyMemberSlotRetired(notice: RunnerRetiredSlotNotice): Promise<void> {
    try {
      await commandHostedRuntimeOwner({ source: this.environment, userId: notice.userId, command: { operation: "target_retired", runnerContainerName: notice.runnerContainerName } });
      // Updated settled the owner; stale proves its assignment already changed.
      this.deleteSchedules("onActivityExpired");
    } catch {
      emitHostedExecutionStructuredLog({
        component: "container",
        level: "warn",
        message: "Hosted runner retirement notification failed; routed retry remains armed.",
        phase: "container.ready",
        userId: notice.userId,
      });
    }
  }

  private lifecycleInteractionChanged(expectedInteractionGeneration: number): boolean {
    return this.lifecycleLockPendingCount > 1
      || this.containerInteractionGeneration !== expectedInteractionGeneration;
  }

  private async canStopWarmContainer(input: {
    expectedInteractionGeneration: number;
    lifecycleStagePrefix: RunnerContainerLifecycleEvaluationInput["trigger"];
    userId?: string;
  }): Promise<boolean> {
    let status: string | null;
    try {
      status = await readRunnerContainerStatusWithTimeout(
        this,
        RUNNER_DESTROY_SETTLE_TIMEOUT_MS,
      );
    } catch (error) {
      this.logLifecycleCleanupFailure(
        `Hosted execution container could not verify lifecycle state during ${input.lifecycleStagePrefix}.`,
        error,
        input.userId,
      );
      return false;
    }
    if (this.lifecycleInteractionChanged(input.expectedInteractionGeneration)) {
      return false;
    }
    if (this.isPlatformContainerDefinitelyStopped() || isRunnerContainerStopped(status)) {
      // A registered receipt outlived its process, so its owner still needs this alarm.
      if (this.readRunnerSlotBindingOptional()?.state === "bound"
        && this.requireInvocationReceiptStore().read()?.state === "registered") return true;
      this.deleteSchedules("onActivityExpired");
      return false;
    }
    if (status !== "running" && status !== "healthy") {
      return false;
    }

    let health: RunnerContainerHealth;
    try {
      health = await this.readWorkspaceInvocationHealth();
    } catch (error) {
      this.logLifecycleCleanupFailure(
        `Hosted execution container could not verify runner health during ${input.lifecycleStagePrefix}.`,
        error,
        input.userId,
      );
      return false;
    }
    if (health.activeJobCount > 0) {
      return false;
    }
    if (this.lifecycleInteractionChanged(input.expectedInteractionGeneration)) {
      return false;
    }
    const receivedAtEpochMs = health.conversationActivityReceivedAtEpochMs;
    if (receivedAtEpochMs !== null) {
      const deadlineAtEpochMs = receivedAtEpochMs
        + readRunnerContainerIdleTtlMs(this.environment);
      if (deadlineAtEpochMs > Date.now()) {
        await this.scheduleLifecycleCheck(deadlineAtEpochMs);
        return false;
      }
    }
    return true;
  }

  private async isRunnerProcessStopped(): Promise<boolean> {
    return this.isPlatformContainerDefinitelyStopped()
      || this.statusProvesRunnerStopped(await readRunnerContainerStatusWithTimeout(this, RUNNER_DESTROY_SETTLE_TIMEOUT_MS));
  }

  private async runtimeOwnerAllowsIdleCleanup(): Promise<boolean> {
    const binding = this.readRunnerSlotBindingOptional();
    if (binding?.state !== "bound") return true;
    try {
      // Claim precedes binding, readiness and native launch. An empty child
      // cannot prove idle while that durable owner is handing work to this slot,
      // including after DO eviction. Explicit retirement owns uncertain work.
      const { status, owner } = await commandHostedRuntimeOwner({
        source: this.environment,
        userId: binding.userId,
        command: { operation: "reconcile" },
        timeoutMs: RUNNER_DESTROY_SETTLE_TIMEOUT_MS,
      });
      if (status !== "observed") return false;
      if (owner?.runnerContainerName !== binding.slotName || owner.phase === "idle") return true;
      const receipt = this.requireInvocationReceiptStore().read();
      if (!receipt || receipt.attemptId !== owner.attemptId || receipt.generation !== owner.generation) return false;
      // A failed invocation never gets a completed receipt; only a positive stop can settle it.
      if (receipt.state === "registered") return await this.isRunnerProcessStopped();
      // Cold retirement belongs to its stop owner. Completion can no longer make it reusable.
      if (owner.phase === "retiring" && owner.completedAt === null) return false;
      if (!(await this.readActiveRuntimeUserFence()).active) {
        await recordHostedRuntimeOwnerCompletion({
          source: this.environment, userId: binding.userId,
          attemptId: receipt.attemptId, generation: receipt.generation,
          settledRunnerContainerName: binding.slotName,
        });
      }
      // Re-read canonical ownership on the already-scheduled next lifecycle
      // pass before destruction; a concurrent successor may now own this slot.
      return false;
    } catch (error) {
      this.logLifecycleCleanupFailure(
        "Hosted execution container could not verify runtime ownership during idle cleanup.",
        error,
        binding.userId,
      );
      return false;
    }
  }

  override onStart(): void {
    this.recordContainerStartObserved(
      Date.now(),
      readRunnerReadyTimeoutMs(this.environment),
    );
    const context = this.currentLogContext;
    emitHostedExecutionStructuredLog({
      component: "container",
      details: {
        lifecycleStage: "onStart",
        runnerPort: RUNNER_PORT,
        sleepAfter: String(this.sleepAfter),
      },
      message: "Hosted execution container lifecycle hook reported start.",
      phase: "container.ready",
      userId: context?.userId,
    });
  }

  override onStop(params: StopParams): void {
    this.reportStandbySlotStopped();
    const context = this.currentLogContext;
    const cleanExit = params.exitCode === 0;
    const lifecycleDetails = this.buildLifecycleDiagnosticDetails(
      this.lastDestroyRequest ?? this.stoppedDestroyRequest,
    );
    const stopClassification = classifyRunnerContainerStop({
      activeWorkspaceInvocationPresent: this.workspaceInvocationOperations.length > 0,
      cleanExit,
      destroyRequestPresent: lifecycleDetails.destroyRequestPresent === true,
      idleTtlDeltaMs: readNullableNumber(lifecycleDetails.idleTtlDeltaMs),
    });
    // onStop has no start identity. Preserve a bounded replacement start until
    // its onStart hook or readiness deadline resolves which generation owns it.
    const pendingReplacementStart =
      this.currentContainerStart?.pendingOnStartObservation === true;
    const stopAppliedToCurrentGeneration = !pendingReplacementStart && !(
      this.isPlatformContainerDefinitelyRunning()
      && this.currentContainerStart !== null
    )
      && this.recordCurrentContainerStopped();
    this.stoppedDestroyRequest = null;
    const expectedStop = cleanExit || (
      params.exitCode === 137
      && stopClassification === "requested-nonzero-stop"
      && (lifecycleDetails.destroyRequestReason === "invoke-completed"
        || lifecycleDetails.destroyRequestReason === "activity-expired")
    );
    emitHostedExecutionStructuredLog({
      component: "container",
      details: {
        ...lifecycleDetails,
        exitCode: params.exitCode,
        lifecycleStage: "onStop",
        runnerPort: RUNNER_PORT,
        stopAppliedToCurrentGeneration,
        stopClassification,
        stopReason: params.reason,
      },
      level: expectedStop ? "info" : "warn",
      message: expectedStop
        ? "Hosted execution container lifecycle hook reported stop."
        : "Hosted execution container lifecycle hook reported non-zero stop.",
      phase: expectedStop ? "container.ready" : "failed",
      userId: context?.userId,
    });
  }

  override onError(error: unknown): never {
    this.reportStandbySlotStopped();
    const context = this.currentLogContext;
    this.clearRecentReadinessProof();
    emitHostedExecutionStructuredLog({
      component: "container",
      details: {
        activeWorkspaceInvocationPresent: this.workspaceInvocationOperations.length > 0,
        lifecycleStage: "onError",
        runnerPort: RUNNER_PORT,
      },
      error,
      message: "Hosted execution container lifecycle hook reported an error.",
      phase: "failed",
      userId: context?.userId,
    });
    throw error;
  }

  private reportStandbySlotStopped(): void {
    this.ctx.waitUntil((async () => {
      if (this.slotNamespace !== "runner") return;
      const binding = this.readRunnerSlotBindingOptional();
      const namespace = this.environment.STANDBY_COORDINATOR;
      if (!namespace || binding?.state !== "unbound" || binding.userId !== null) return;
      await namespace.getByName(resolveHostedStandbyCoordinatorName(binding), {
        locationHint: HOSTED_STANDBY_LOCATION_HINT,
      })
        .reportStandbySlotStopped({
          releaseId: binding.releaseId,
          region: binding.region,
          slotName: binding.slotName,
        });
    })().catch(() => {
      // Best effort; periodic reproof remains the backstop for silent loss.
    }));
  }

  override async fetch(_request: Request): Promise<Response> {
    return methodNotAllowed();
  }

  private async invokeHostedExecution(
    input: HostedExecutionContainerInvokeInput,
    operation: RunnerWorkspaceInvocationOperation,
  ): Promise<HostedExecutionRunnerJobResult> {
    // Dispatch latency stamps (epoch ms, this DO's clock). Sent as headers on
    // the runner POST so the latency trace can split DO dispatch work from
    // Cloudflare container scheduling inside the temporal->runner-accept gap.
    const dispatchInvokeReceivedAtEpochMs = Date.now();
    const routeUserId = operation.userId;
    const logContext: RunnerContainerLogContext = {
      userId: routeUserId,
    };
    let preserveWarmContainer = false;
    this.currentLogContext = logContext;
    let activeOperationAcquired = false;
    let cleanupWarmContainerOnFailure = false;
    let invokeFailure: unknown = null;
    let preserveActiveOperationAfterTransportFailure = false;
    const operationAbortController = operation.abortController;
    operation.abortEndpointReady = false;
    operation.requiresFailClosedStopReason = null;

    try {
      throwIfRunnerContainerOperationAborted(operationAbortController.signal);
      emitHostedExecutionStructuredLog({
        component: "container",
        details: {
          readyTimeoutMs: readRunnerReadyTimeoutMs(this.environment),
          workspaceAttemptId: input.job.request.attemptId,
          workspaceLeaseGeneration: input.job.request.leaseGeneration,
          workspaceVersion: input.job.request.workspaceVersion,
          runnerIdleTtlMs: readRunnerContainerIdleTtlMs(this.environment),
          runnerPort: RUNNER_PORT,
          readinessTimeoutMs: input.timeoutMs ?? null,
        },
        message: "Hosted execution container invocation received.",
        phase: "container.starting",
        userId: routeUserId,
      });
      const dispatchContainerEnsureReadyStartedAtEpochMs = Date.now();
      await this.ensureContainerReady(input, operationAbortController.signal);
      this.clearRecentReadinessProof();
      cleanupWarmContainerOnFailure = true;
      this.noteRunnerActivity("container-ready");
      throwIfRunnerContainerOperationAborted(operationAbortController.signal);

      activeOperationAcquired = true;
      operation.abortEndpointReady = true;
      this.noteRunnerActivity("invoke-started");
      this.noteRunnerActivity("runner-request-starting");
      emitHostedExecutionStructuredLog({
        component: "container",
        message: "Hosted execution container sending runner request.",
        phase: "container.ready",
        userId: routeUserId,
      });
      const runnerRequest = this.containerFetch(
        RUNNER_EXECUTE_URL,
        {
          body: JSON.stringify({
            hostedRuntimeArchitectureVersion: HOSTED_RUNTIME_ARCHITECTURE_VERSION,
            job: input.job,
          }),
          headers: {
            "content-type": "application/json; charset=utf-8",
            ...buildHostedRuntimeOrchestrationLatencyHeaders(input.orchestration),
            "x-dispatch-invoke-received-at-ms": String(dispatchInvokeReceivedAtEpochMs),
            "x-dispatch-container-ensure-ready-started-at-ms": String(
              dispatchContainerEnsureReadyStartedAtEpochMs,
            ),
          },
          method: "POST",
          signal: operationAbortController.signal,
        },
      );
      const stopWatcherAbortController = new AbortController();
      const stoppedContainer = watchWorkspaceRequestContainerStop({
        container: this,
        operationAbortController,
        signal: stopWatcherAbortController.signal,
        userId: routeUserId,
      });
      let response: Response;
      try {
        response = await raceRunnerContainerOperationAbort(
          Promise.race([runnerRequest, stoppedContainer]),
          operationAbortController.signal,
        );
      } catch (error) {
        if (!operationAbortController.signal.aborted) {
          preserveActiveOperationAfterTransportFailure = true;
        }
        throw error;
      } finally {
        stopWatcherAbortController.abort();
        void stoppedContainer.catch(() => undefined);
      }
      this.noteRunnerActivity("runner-response-received");

      if (response.status === 204 && operation.abortResult) {
        preserveWarmContainer = true;
        throw new Error(WORKSPACE_INVOCATION_PREEMPTED_ABORT_MESSAGE);
      }

      if (!response.ok) {
        const runnerError = await classifyHostedRunnerContainerErrorResponse(response);
        emitHostedExecutionStructuredLog({
          component: "container",
          details: {
            responseOk: false,
            responseStatus: response.status,
            ...buildRunnerContainerMetadataOnlyErrorDetails(runnerError),
          },
          message: "Hosted execution container received runner response.",
          phase: "container.ready",
          userId: routeUserId,
        });
        throw runnerError;
      }

      emitHostedExecutionStructuredLog({
        component: "container",
        details: {
          responseOk: true,
          responseStatus: response.status,
        },
        message: "Hosted execution container received runner response.",
        phase: "container.ready",
        userId: routeUserId,
      });

      let responsePayload: unknown;
      try {
        responsePayload = await response.json();
      } catch (error) {
        if (!operationAbortController.signal.aborted) {
          preserveActiveOperationAfterTransportFailure = true;
        }
        throw error;
      }
      const result = assertHostedExecutionRunnerJobResult(responsePayload, input.job);
      preserveWarmContainer = true;
      return result;
    } catch (error) {
      invokeFailure = error;
      emitHostedExecutionStructuredLog({
        component: "container",
        details: {
          activeOperationAcquired,
          runnerFailureKind: preserveActiveOperationAfterTransportFailure
            ? "runner_transport_failure"
            : operationAbortController.signal.aborted
              ? "operation_abort"
              : "runner_error",
          runnerOperationAbortSignalAborted: operationAbortController.signal.aborted,
          runnerTransportFailurePreservedActiveOperation:
            preserveActiveOperationAfterTransportFailure,
          workspaceAttemptId: input.job.request.attemptId,
          workspaceLeaseGeneration: input.job.request.leaseGeneration,
          ...this.buildLifecycleDiagnosticDetails(),
          ...buildRunnerContainerTransportFailureDetails(
            error,
            preserveActiveOperationAfterTransportFailure,
          ),
          ...buildRunnerContainerMetadataOnlyErrorDetails(error),
        },
        level: "warn",
        message: "Hosted execution container failed.",
        phase: "failed",
        userId: routeUserId,
      });
      await this.recordRuntimeFailureBeforeStop(input.job.request, error);
      throw error;
    } finally {
      let cleanupSettled = false;
      try {
        if (activeOperationAcquired) {
          if (!preserveWarmContainer) {
            if (!preserveActiveOperationAfterTransportFailure) {
              await this.stopWarmContainer({
                failClosed: !(invokeFailure instanceof HostedRunnerContainerShuttingDownError),
                reason: "invoke-failure",
              });
            }
          }
        } else if (cleanupWarmContainerOnFailure) {
          await this.stopWarmContainer({
            failClosed: true,
            reason: "readiness-failure",
          });
        }
        cleanupSettled = true;
      } finally {
        this.noteRunnerActivity("invoke-finished");
        if (this.currentLogContext === logContext) {
          this.currentLogContext = null;
        }
        if (preserveActiveOperationAfterTransportFailure) {
          operation.requiresFailClosedStopReason = "transport_uncertain";
        } else if (!cleanupSettled) {
          operation.requiresFailClosedStopReason = "cleanup_failed";
        } else {
          operation.abortEndpointReady = false;
          operation.requiresFailClosedStopReason = null;
          if (!operation.abortResult) {
            this.removeWorkspaceInvocationOperation(operation);
          }
        }
      }
    }
  }

  private async readWorkspaceInvocationActiveFromHealth(): Promise<boolean> {
    return (await this.readWorkspaceInvocationHealth()).activeJobCount > 0;
  }

  private async readWorkspaceInvocationHealth(): Promise<RunnerContainerHealth> {
    const signal = AbortSignal.timeout(DEFAULT_RUNNER_ACTIVE_LIVENESS_TIMEOUT_MS);
    // Health observes an existing process. SDK proxying can start a stopped
    // container when its cached lifecycle state has not caught up.
    const response = await this.ctx.container!.getTcpPort(RUNNER_PORT).fetch(RUNNER_HEALTH_URL, {
      method: "GET",
      signal,
    });
    const payload = await readRunnerContainerMetadataJsonObject(response, { signal });
    if (!response.ok) {
      throw new Error(`Hosted runner container health returned HTTP ${response.status}.`);
    }
    if (
      typeof payload.activeJobCount !== "number"
      || !Number.isFinite(payload.activeJobCount)
      || payload.activeJobCount < 0
    ) {
      throw new Error("Hosted runner container health did not include a valid active job count.");
    }
    // Consumer-first rollout: old children still expose activeJobCount, but no
    // authoritative receipt. Drain active work; do not award unknown warmth.
    const conversationActivityReceivedAtEpochMs =
      payload.conversationActivityReceivedAtEpochMs ?? null;
    if (
      conversationActivityReceivedAtEpochMs !== null
      && (
        typeof conversationActivityReceivedAtEpochMs !== "number"
        || !Number.isSafeInteger(conversationActivityReceivedAtEpochMs)
        || conversationActivityReceivedAtEpochMs < 0
        || conversationActivityReceivedAtEpochMs > Date.now()
      )
    ) {
      throw new Error(
        "Hosted runner container health did not include a valid conversation warm activity watermark.",
      );
    }
    return {
      activeJobCount: payload.activeJobCount,
      conversationActivityReceivedAtEpochMs,
    };
  }

  private readWorkspaceInvocationOperation():
    RunnerWorkspaceInvocationOperation | null {
    return this.workspaceInvocationOperations[0] ?? null;
  }

  private readWorkspaceInvocationCoordination(): {
    attemptId: string;
    leaseGeneration: string;
    userId: string;
  } | null {
    return this.workspaceInvocationNoPointerAbort
      ?? this.readWorkspaceInvocationOperation();
  }

  private finishInactiveRuntimeFenceRead():
    WorkerActiveRuntimeUserFenceResult {
    const coordination = this.readWorkspaceInvocationCoordination();
    if (coordination) {
      return createActiveRuntimeUserFence(coordination);
    }
    if (this.warmShellInvalidatedByUnsettledDestroy) {
      throw new Error(
        "Hosted runner container has an unsettled fail-closed stop.",
      );
    }
    return { active: false, reason: "no_active_runtime" };
  }

  private workspaceInvocationCoordinationChanged(
    observedOperation: RunnerWorkspaceInvocationOperation | null,
  ): boolean {
    return this.workspaceInvocationNoPointerAbort !== null
      || this.warmShellInvalidatedByUnsettledDestroy
      || this.readWorkspaceInvocationOperation() !== observedOperation
      || (
        observedOperation !== null
        && (
          observedOperation.abortResult !== null
          || observedOperation.abortController.signal.aborted
        )
      );
  }

  private workspaceInvocationPriorityOwnerChanged(
    observedOperation: RunnerWorkspaceInvocationOperation,
  ): boolean {
    return this.workspaceInvocationNoPointerAbort !== null
      || this.readWorkspaceInvocationOperation() !== observedOperation;
  }

  private removeWorkspaceInvocationOperation(
    operation: RunnerWorkspaceInvocationOperation,
  ): void {
    const operationIndex = this.workspaceInvocationOperations.indexOf(operation);
    if (operationIndex >= 0) {
      this.workspaceInvocationOperations.splice(operationIndex, 1);
    }
  }

  private clearPreservedWorkspaceInvocationActiveOperation(
    active: RunnerWorkspaceInvocationOperation,
  ): void {
    if (
      this.readWorkspaceInvocationOperation() !== active
      || active.abortResult
    ) {
      return;
    }
    active.abortEndpointReady = false;
    active.requiresFailClosedStopReason = null;
    this.removeWorkspaceInvocationOperation(active);
  }

  private async abortWorkspaceInvocationWithoutLocalPointer(input: {
    attemptId: string;
    leaseGeneration: string;
    userId: string;
  }): Promise<RunnerWorkspaceInvocationAbortStatus> {
    return await this.withLifecycleLock(async () => {
      const abortStatus = await this.postWorkspaceInvocationAbort(input);
      if (abortStatus === "stale") {
        return "stale";
      }
      await this.stopWarmContainer({
        failClosed: true,
        reason: "invoke-failure",
      });
      return "accepted";
    });
  }

  private async settleExactWorkspaceInvocationForWake(input: {
    attemptId: string;
    leaseGeneration: string;
    userId: string;
  }): Promise<boolean> {
    const abortStatus = await this.abortWorkspaceInvocation(input);
    return (
      abortStatus === "accepted"
      || abortStatus === "inactive"
    ) && !this.workspaceInvocationCoordinationChanged(null);
  }

  private async postWorkspaceInvocationAbort(input: {
    attemptId: string;
    leaseGeneration: string;
    userId: string;
  }): Promise<RunnerWorkspaceInvocationAbortPostStatus> {
    try {
      const response = await this.containerFetch(
        RUNNER_ABORT_WORKSPACE_INVOCATION_URL,
        {
          body: JSON.stringify(input),
          headers: {
            "content-type": "application/json; charset=utf-8",
          },
          method: "POST",
          signal: AbortSignal.timeout(DEFAULT_RUNNER_ABORT_WORKSPACE_INVOCATION_TIMEOUT_MS),
        },
      );
      await drainRunnerContainerMetadataResponseBody(response).catch(() => undefined);
      if (!response.ok) {
        emitHostedExecutionStructuredLog({
          component: "container",
          details: {
            abortStatus: response.status,
            workspaceAttemptId: input.attemptId,
            workspaceLeaseGeneration: input.leaseGeneration,
          },
          level: "warn",
          message: "Hosted execution container rejected the workspace invocation abort request.",
          phase: "failed",
          userId: input.userId,
        });
        return "failed";
      }
      const abortStatus = response.headers.get("x-workspace-invocation-abort-status");
      if (
        abortStatus === "accepted"
        || abortStatus === "queued"
        || abortStatus === "stale"
      ) {
        return abortStatus;
      }
      return "accepted";
    } catch (error) {
      emitHostedExecutionStructuredLog({
        component: "container",
        details: {
          workspaceAttemptId: input.attemptId,
          workspaceLeaseGeneration: input.leaseGeneration,
        },
        error,
        level: "warn",
        message: "Hosted execution container failed to post workspace invocation abort request.",
        phase: "failed",
        userId: input.userId,
      });
      return "failed";
    }
  }

  private async ensureContainerReady(
    input: Pick<HostedExecutionContainerInvokeInput, "timeoutMs" | "userId">,
    operationAbortSignal: AbortSignal,
    options: {
      startupFailureObservation?: RunnerContainerStartupFailureObservation;
      surfaceCleanupUnsettled?: boolean;
      warmCodex?: boolean;
    } = {},
  ): Promise<RunnerContainerEnsureReadyResult> {
    const readinessStartedAt = Date.now();
    if ((await this.listSchedules("onActivityExpired")).length === 0) {
      await this.scheduleLifecycleCheck(
        readinessStartedAt + readRunnerContainerLifecycleReevaluationMs(this.environment),
      );
    }
    const initialState = await this.getState();
    const status = readContainerStatus(initialState);
    const readyTimeoutMs = readRunnerReadyTimeoutMs(this.environment);
    const readinessBudgetMs = input.timeoutMs ?? readyTimeoutMs;
    throwIfRunnerContainerOperationAborted(operationAbortSignal);

    if (this.shouldSkipWarmHealthForStoppedContainer(status)) {
      this.recordCurrentContainerStopped();
      this.warmShellInvalidatedByUnsettledDestroy = false;
    } else if (this.warmShellInvalidatedByUnsettledDestroy) {
      if (options.startupFailureObservation) {
        options.startupFailureObservation.stage = "warm_health_or_cleanup";
      }
      const invalidatedStart = this.currentContainerStart;
      this.clearRecentReadinessProof();
      emitHostedExecutionStructuredLog({
        component: "container",
        details: {
          readinessLatencyMs: Date.now() - readinessStartedAt,
          startMode: "warm",
          statusBeforeStart: status,
        },
        level: "warn",
        message: "Hosted execution container warm shell was invalidated; destroying before reuse.",
        phase: "container.starting",
        userId: input.userId,
      });
      if (options.surfaceCleanupUnsettled) {
        await this.stopWarmContainerForReadiness({
          cause: new Error("Hosted runner warm shell was invalidated by unsettled cleanup."),
          expectedStart: invalidatedStart,
          failClosed: true,
          reason: "warm-invalidated",
        });
      } else {
        await this.stopWarmContainer({
          expectedStart: invalidatedStart,
          failClosed: true,
          reason: "warm-invalidated",
        });
      }
    } else {
      if (options.startupFailureObservation) {
        options.startupFailureObservation.stage = "warm_health_or_cleanup";
      }
      const observedStart = this.observeRecentPlatformStart(
        initialState,
        readyTimeoutMs,
      );
      if (isRunnerContainerRunning(status)) {
        const recentReadinessProof = this.readRecentReadinessProof(
          Date.now(),
          input.userId,
          observedStart,
        );
        if (recentReadinessProof) {
          emitHostedExecutionStructuredLog({
            component: "container",
            details: {
              readinessLatencyMs: Date.now() - readinessStartedAt,
              readinessProofAgeMs: recentReadinessProof.ageMs,
              readinessProofMaxAgeMs: RUNNER_RECENT_READINESS_PROOF_MAX_AGE_MS,
              readinessProofReused: true,
              startMode: "warm",
              statusBeforeStart: status,
            },
            message: "Hosted execution container is ready.",
            phase: "container.ready",
            userId: input.userId,
          });
          return { action: "already_warm", runnerBusy: false };
        }
      } else {
        this.clearRecentReadinessProof();
      }
      const readinessTimeoutMs = Math.min(readinessBudgetMs, readyTimeoutMs);
      try {
        const health = await assertRunnerHealthy(
          this,
          readinessTimeoutMs,
          this.environment,
          operationAbortSignal,
          { warmCodex: options.warmCodex === true },
        );
        const readyStart = this.recordContainerReady(
          "cold-start-ready",
          initialState,
          observedStart,
        );
        if (!readyStart) {
          throw new Error(
            "Hosted runner container changed while warm readiness was recorded.",
          );
        }
        this.recordRecentReadinessProof(input.userId, readyStart, health.runnerBusy);
        emitHostedExecutionStructuredLog({
          component: "container",
          details: {
            readinessLatencyMs: Date.now() - readinessStartedAt,
            readinessTimeoutMs,
            runnerBusy: health.runnerBusy,
            startMode: "warm",
            statusBeforeStart: status,
          },
          message: "Hosted execution container is ready.",
          phase: "container.ready",
          userId: input.userId,
        });
        return { action: "already_warm", runnerBusy: health.runnerBusy };
      } catch (error) {
        if (this.currentContainerStart !== observedStart) {
          throw error;
        }
        const pendingColdStart = this.readPendingColdStart({
          error,
          expectedStart: observedStart,
          maxAgeMs: readyTimeoutMs,
          operationAbortSignal,
          state: initialState,
        });
        if (pendingColdStart) {
          this.logPendingColdStart({
            ageMs: pendingColdStart.ageMs,
            maxAgeMs: readyTimeoutMs,
            readinessStartedAtMs: readinessStartedAt,
            readinessTimeoutMs,
            statusBeforeStart: status,
            userId: input.userId,
          });
          throw error;
        }
        this.clearContainerPendingWindow(observedStart);
        emitHostedExecutionStructuredLog({
          component: "container",
          details: {
            readinessLatencyMs: Date.now() - readinessStartedAt,
            readinessTimeoutMs,
            startMode: "warm",
            statusBeforeStart: status,
          },
          error,
          level: "warn",
          message: "Hosted execution container warm health check failed; restarting shell.",
          phase: "container.starting",
          userId: input.userId,
        });
        if (options.surfaceCleanupUnsettled) {
          await this.stopWarmContainerForReadiness({
            cause: error,
            expectedStart: observedStart,
            failClosed: true,
            reason: "warm-health-failed",
          });
        } else {
          await this.stopWarmContainer({
            expectedStart: observedStart,
            reason: "warm-health-failed",
          });
        }
      }
    }
    throwIfRunnerContainerOperationAborted(operationAbortSignal);
    if (readHostedRunnerDeployment(this.environment)?.previous?.id === resolveHostedRunnerReleaseId(this.environment)) {
      throw new Error("Previous runner release cannot start a new container.");
    }
    if (options.startupFailureObservation) {
      options.startupFailureObservation.stage = "cold_start_or_ports";
    }

    emitHostedExecutionStructuredLog({
      component: "container",
      details: {
        readinessPollIntervalMs: RUNNER_WAIT_INTERVAL_MS,
        readinessTimeoutMs: Math.min(
          Math.max(1, readinessBudgetMs - (Date.now() - readinessStartedAt)),
          readyTimeoutMs,
        ),
        runnerPort: RUNNER_PORT,
        startMode: "cold",
        statusBeforeStart: status,
      },
      message: "Hosted execution container starting.",
      phase: "container.starting",
      userId: input.userId,
    });

    const readinessTimeoutMs = Math.min(
      Math.max(1, readinessBudgetMs - (Date.now() - readinessStartedAt)),
      readyTimeoutMs,
    );
    let runnerBusy = false;
    const coldStartWaitStartedAtMs = Date.now();
    const startupAbortSignal = combineRunnerContainerAbortSignals(
      operationAbortSignal,
      AbortSignal.timeout(readinessTimeoutMs),
    );
    const currentStart = this.recordContainerStartIssued(
      coldStartWaitStartedAtMs,
      readyTimeoutMs,
    );
    try {
      await this.startAndWaitForPorts({
        cancellationOptions: {
          abort: startupAbortSignal,
          instanceGetTimeoutMS: readinessTimeoutMs,
          portReadyTimeoutMS: readinessTimeoutMs,
          waitInterval: RUNNER_WAIT_INTERVAL_MS,
          portProbeTimeoutMS: RUNNER_PORT_PROBE_TIMEOUT_MS,
        },
      }).catch((error: unknown) => {
        if (options.startupFailureObservation) {
          options.startupFailureObservation.coldWaitFailure = "unclassified";
          try {
            // Pinned SDK wait boundaries, not allocation/process root causes.
            const message = error instanceof Error ? error.message : undefined;
            options.startupFailureObservation.coldWaitFailure =
              message === "Aborted waiting for container to start as we received a cancellation signal"
                ? "instance_start_aborted"
                : message === "Container request aborted."
                  ? "port_wait_aborted"
                  : "unclassified";
          } catch {
            // An unreadable diagnostic must not replace the caller's failure.
          }
          options.startupFailureObservation.coldWaitDirectCause =
            classifyRunnerContainerColdWaitDirectCause(error);
          options.startupFailureObservation.coldWaitNativeRunning = "unavailable";
          try {
            // Synchronous native flag at the catch, not proof of health or listening.
            const running = this.ctx.container?.running;
            if (typeof running === "boolean") {
              options.startupFailureObservation.coldWaitNativeRunning = running;
            }
          } catch {
            // An unavailable native diagnostic must not replace the startup failure.
          }
        }
        // The SDK can replace a cancellation reason with a plain Error.
        throwIfRunnerContainerOperationAborted(startupAbortSignal);
        throw error;
      });
      if (options.startupFailureObservation) {
        options.startupFailureObservation.stage = "cold_health_or_finalization";
      }
      const health = await assertRunnerHealthy(
        this,
        readinessTimeoutMs,
        this.environment,
        operationAbortSignal,
        { warmCodex: options.warmCodex === true },
      );
      const readyStart = this.recordContainerReady(
        "cold-start-ready",
        undefined,
        currentStart,
      );
      if (!readyStart) {
        throw new Error(
          "Hosted runner container changed while cold readiness was recorded.",
        );
      }
      runnerBusy = health.runnerBusy;
      this.recordRecentReadinessProof(input.userId, readyStart, runnerBusy);
    } catch (error) {
      if (this.currentContainerStart !== currentStart) {
        throw error;
      }
      const pendingColdStart = this.readPendingColdStart({
        error,
        expectedStart: currentStart,
        maxAgeMs: readyTimeoutMs,
        operationAbortSignal,
        state: {
          lastChange: currentStart.startedAtMs,
          status: "running",
        },
      });
      if (pendingColdStart) {
        this.logPendingColdStart({
          ageMs: pendingColdStart.ageMs,
          maxAgeMs: readyTimeoutMs,
          readinessStartedAtMs: readinessStartedAt,
          readinessTimeoutMs,
          statusBeforeStart: status,
          userId: input.userId,
        });
        throw error;
      }
      this.clearContainerPendingWindow(currentStart);
      emitHostedExecutionStructuredLog({
        component: "container",
        details: {
          readinessLatencyMs: Date.now() - readinessStartedAt,
          readinessPollIntervalMs: RUNNER_WAIT_INTERVAL_MS,
          readinessTimeoutMs,
          runnerPort: RUNNER_PORT,
          startMode: "cold",
          statusBeforeStart: status,
        },
        error,
        level: "error",
        message: "Hosted execution container failed to start or listen.",
        phase: "container.starting",
        userId: input.userId,
      });
      if (options.surfaceCleanupUnsettled) {
        await this.stopWarmContainerForReadiness({
          cause: error,
          expectedStart: currentStart,
          failClosed: false,
          reason: "cold-start-failure",
        });
      } else {
        await this.stopWarmContainer({
          expectedStart: currentStart,
          failClosed: false,
          reason: "cold-start-failure",
        }).catch(() => false);
      }
      throw error;
    }

    emitHostedExecutionStructuredLog({
      component: "container",
      details: {
        readinessLatencyMs: Date.now() - readinessStartedAt,
        readinessPollIntervalMs: RUNNER_WAIT_INTERVAL_MS,
        readinessTimeoutMs,
        runnerPort: RUNNER_PORT,
        runnerBusy,
        startMode: "cold",
        statusBeforeStart: status,
      },
      message: "Hosted execution container is ready.",
      phase: "container.ready",
      userId: input.userId,
    });

    return {
      action: "started",
      runnerBusy,
    };
  }

  private readPendingColdStart(input: {
    error: unknown;
    expectedStart: RunnerContainerCurrentStart | null;
    maxAgeMs: number;
    operationAbortSignal: AbortSignal;
    state: unknown;
  }): { ageMs: number } | null {
    const currentStart = input.expectedStart;
    if (
      isRunnerContainerFatalReadinessError(input.error)
      || currentStart === null
      || this.currentContainerStart !== currentStart
      || currentStart.readyObservedBy !== null
      || currentStart.pendingUntilMs === null
      || (
        input.operationAbortSignal.aborted
        && !isRunnerContainerAbortHardTimeout(input.operationAbortSignal.reason)
      )
    ) {
      return null;
    }
    const nowMs = Date.now();
    const recentStart = readRecentContainerStart(
      input.state,
      nowMs,
      input.maxAgeMs,
    );
    if (!recentStart) {
      return null;
    }
    if (nowMs > currentStart.pendingUntilMs) {
      return null;
    }
    return {
      ageMs: Math.max(0, nowMs - currentStart.startedAtMs),
    };
  }

  private logPendingColdStart(input: {
    ageMs: number;
    maxAgeMs: number;
    readinessStartedAtMs: number;
    readinessTimeoutMs: number;
    statusBeforeStart: string | null;
    userId: string;
  }): void {
    emitHostedExecutionStructuredLog({
      component: "container",
      details: {
        pendingColdStartAgeMs: input.ageMs,
        pendingColdStartMaxAgeMs: input.maxAgeMs,
        readinessLatencyMs: Date.now() - input.readinessStartedAtMs,
        readinessPollIntervalMs: RUNNER_WAIT_INTERVAL_MS,
        readinessTimeoutMs: input.readinessTimeoutMs,
        runnerPort: RUNNER_PORT,
        startMode: "cold-pending",
        statusBeforeStart: input.statusBeforeStart,
      },
      level: "warn",
      message: "Hosted execution container cold start is still pending after the caller readiness budget.",
      phase: "container.starting",
      userId: input.userId,
    });
  }

  private async ensureSmokeContainerReady(
    timeoutMs: number,
    options: {
      forceColdStart?: boolean;
    } = {},
  ): Promise<void> {
    if (!options.forceColdStart) {
      const state = await this.getState();
      const status = readContainerStatus(state);
      if (!isRunnerContainerStopped(status)) {
        const observedStart = this.observeRecentPlatformStart(state, timeoutMs);
        await assertRunnerHealthy(this, timeoutMs, this.environment);
        if (!this.recordContainerReady(
          "deploy-smoke-ready",
          state,
          observedStart,
        )) {
          throw new Error(
            "Hosted runner container changed while smoke readiness was checked.",
          );
        }
        return;
      }
      this.recordCurrentContainerStopped();
    }

    const currentStart = this.recordContainerStartIssued(
      Date.now(),
      timeoutMs,
    );
    await this.startAndWaitForPorts({
      cancellationOptions: {
        abort: AbortSignal.timeout(timeoutMs),
        instanceGetTimeoutMS: timeoutMs,
        portReadyTimeoutMS: timeoutMs,
        waitInterval: RUNNER_WAIT_INTERVAL_MS,
        portProbeTimeoutMS: RUNNER_PORT_PROBE_TIMEOUT_MS,
      },
    });
    if (!this.recordContainerReady(
      "deploy-smoke-ready",
      undefined,
      currentStart,
    )) {
      throw new Error(
        "Hosted runner container changed while smoke readiness was recorded.",
      );
    }
  }

  private async destroyIfRunning(input: {
    cleanupDeadlineAtMs?: number;
    expectedInteractionGeneration?: number;
    expectedStart?: RunnerContainerCurrentStart | null;
    failClosed?: boolean;
    reason: RunnerContainerDestroyReason;
  }): Promise<boolean> {
    if (this.isPlatformContainerDefinitelyStopped()) {
      if (this.readContainerCleanupOwnership(input.expectedStart) === "current") {
        this.recordCurrentContainerStopped();
      }
      return true;
    }
    const failClosed = Boolean(input.failClosed);
    const context = this.currentLogContext;
    const statusDeadlineAtMs = input.cleanupDeadlineAtMs
      ?? Date.now() + RUNNER_DESTROY_SETTLE_TIMEOUT_MS;
    let stateBeforeDestroy: unknown = null;
    let statusBeforeDestroy: string | null = null;

    try {
      stateBeforeDestroy = await readRunnerContainerStateWithTimeout(
        this,
        Math.max(1, statusDeadlineAtMs - Date.now()),
      );
      statusBeforeDestroy = readContainerStatus(stateBeforeDestroy);
      const ownershipAfterStatus = this.readContainerCleanupOwnership(
        input.expectedStart,
        stateBeforeDestroy,
      );
      if (ownershipAfterStatus !== "current") {
        return ownershipAfterStatus === "superseded";
      }
      if (this.statusProvesRunnerStopped(statusBeforeDestroy)) {
        this.recordCurrentContainerStopped();
        return true;
      }
    } catch (error) {
      if (this.readContainerCleanupOwnership(input.expectedStart) === "superseded") {
        return true;
      }
      emitRunnerContainerLifecycleFailure({
        destroyLatencyMs: null,
        error,
        failClosed,
        context,
        message: "Hosted execution container failed while checking its lifecycle state.",
        statusBeforeDestroy,
        stage: "status",
      });
      if (failClosed) {
        throw new Error("Hosted runner container failed to destroy cleanly.", { cause: error });
      }
      return false;
    }

    if (
      input.expectedInteractionGeneration !== undefined
      && this.containerInteractionGeneration !== input.expectedInteractionGeneration
    ) {
      return true;
    }
    const destroyStartedAt = Date.now();
    this.lastDestroyRequest = {
      failClosed,
      reason: input.reason,
      requestedAtMs: destroyStartedAt,
      statusBeforeDestroy,
    };
    emitHostedExecutionStructuredLog({
      component: "container",
      details: {
        failClosed,
        ...this.buildLifecycleDiagnosticDetails(),
        lifecycleStage: "destroy-requested",
        statusBeforeDestroy,
      },
      message: "Hosted execution container destroy requested.",
      phase: "container.ready",
      userId: context?.userId,
    });

    this.pointerlessWakeBlockingLifecycleCount += 1;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      // The SDK delegates to native destroy(), whose promise is the stop receipt.
      // Cached getState()/onStop bookkeeping may lag it and is not a second gate.
      await Promise.race([
        this.destroy(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            reject(new Error("Hosted runner container destruction timed out."));
          }, Math.max(1, (input.cleanupDeadlineAtMs
            ?? destroyStartedAt + RUNNER_DESTROY_SETTLE_TIMEOUT_MS) - Date.now()));
        }),
      ]);
      if (this.readContainerCleanupOwnership(input.expectedStart) === "superseded") {
        return true;
      }
      this.recordCurrentContainerStopped();
      emitHostedExecutionStructuredLog({
        component: "container",
        details: {
          destroyLatencyMs: Date.now() - destroyStartedAt,
          failClosed,
          lifecycleStage: "destroyed",
          statusBeforeDestroy,
        },
        message: "Hosted execution container destroy completed.",
        phase: "container.ready",
        userId: context?.userId,
      });
      return true;
    } catch (error) {
      if (this.readContainerCleanupOwnership(input.expectedStart) === "superseded") {
        return true;
      }
      if (isMissingRunnerContainerError(error)) {
        this.recordCurrentContainerStopped();
        return true;
      }
      emitRunnerContainerLifecycleFailure({
        destroyLatencyMs: Date.now() - destroyStartedAt,
        error,
        failClosed,
        context,
        message: "Hosted execution container destroy request failed.",
        statusBeforeDestroy,
        stage: "destroy",
      });
      if (failClosed) {
        throw new Error("Hosted runner container failed to destroy cleanly.", { cause: error });
      }
      return false;
    } finally {
      clearTimeout(timeout);
      this.pointerlessWakeBlockingLifecycleCount -= 1;
    }
  }

  private async stopWarmContainer(input?: {
    cleanupDeadlineAtMs?: number;
    expectedInteractionGeneration?: number;
    expectedStart?: RunnerContainerCurrentStart | null;
    failClosed?: boolean;
    reason?: RunnerContainerDestroyReason;
  }): Promise<boolean> {
    if (this.readContainerCleanupOwnership(input?.expectedStart) === "superseded") {
      return true;
    }
    this.clearRecentReadinessProof();
    const failClosed = input?.failClosed ?? true;
    const reason = input?.reason ?? "destroy-instance";
    let destroyed: boolean;
    try {
      destroyed = await this.destroyIfRunning({
        ...(input?.cleanupDeadlineAtMs === undefined
          ? {}
          : { cleanupDeadlineAtMs: input.cleanupDeadlineAtMs }),
        ...(input?.expectedInteractionGeneration === undefined
          ? {}
          : { expectedInteractionGeneration: input.expectedInteractionGeneration }),
        ...(input?.expectedStart === undefined
          ? {}
          : { expectedStart: input.expectedStart }),
        failClosed,
        reason,
      });
    } catch (error) {
      if (this.readContainerCleanupOwnership(input?.expectedStart) === "superseded") {
        return true;
      }
      this.warmShellInvalidatedByUnsettledDestroy = true;
      throw error;
    }
    if (this.readContainerCleanupOwnership(input?.expectedStart) === "superseded") {
      return true;
    }
    if (destroyed) {
      this.warmShellInvalidatedByUnsettledDestroy = false;
    } else {
      this.warmShellInvalidatedByUnsettledDestroy = true;
    }
    return destroyed;
  }

  private async stopWarmContainerForReadiness(input: {
    cause: unknown;
    expectedStart: RunnerContainerCurrentStart | null;
    failClosed: boolean;
    reason: RunnerContainerDestroyReason;
  }): Promise<void> {
    const cleanupDeadlineAtMs = Date.now() + RUNNER_DESTROY_SETTLE_TIMEOUT_MS;
    try {
      const settled = await this.stopWarmContainer({
        cleanupDeadlineAtMs,
        expectedStart: input.expectedStart,
        failClosed: input.failClosed,
        reason: input.reason,
      });
      if (settled) {
        return;
      }
    } catch (error) {
      if (error instanceof RunnerContainerCleanupUnsettledError) {
        throw error;
      }
      throw new RunnerContainerCleanupUnsettledError(error);
    }
    throw new RunnerContainerCleanupUnsettledError(input.cause);
  }

  protected noteRunnerActivity(stage: string): boolean {
    if (!this.renewPlatformActivityTimeout(stage)) {
      return false;
    }

    this.recordContainerActivityObserved(stage);
    return true;
  }

  protected renewPlatformActivityTimeout(stage = "platform-activity"): boolean {
    try {
      this.renewActivityTimeout();
      return true;
    } catch (error) {
      emitHostedExecutionStructuredLog({
        component: "container",
        details: {
          activityStage: stage,
        },
        error,
        level: "warn",
        message: "Hosted execution container failed to renew activity timeout.",
        phase: "container.ready",
        userId: this.currentLogContext?.userId,
      });
      return false;
    }
  }

  private observeRecentPlatformStart(
    state: unknown,
    maxAgeMs: number,
  ): RunnerContainerCurrentStart | null {
    const existing = this.currentContainerStart;
    if (existing) {
      return existing;
    }
    const recentStart = readRecentContainerStart(state, Date.now(), maxAgeMs);
    const startedAtMs = readContainerLastChangeMs(state);
    if (!recentStart || startedAtMs === null) {
      return null;
    }
    return this.replaceCurrentContainerStart(startedAtMs, maxAgeMs, false);
  }

  private readContainerCleanupOwnership(
    expectedStart: RunnerContainerCurrentStart | null | undefined,
    state?: unknown,
  ): RunnerContainerCleanupOwnership {
    if (expectedStart === undefined) {
      return "current";
    }
    if (this.currentContainerStart !== expectedStart) {
      return "superseded";
    }
    if (
      expectedStart !== null
      && state !== undefined
      && isRunnerContainerRunning(readContainerStatus(state))
    ) {
      const startedAtMs = readContainerLastChangeMs(state);
      if (
        startedAtMs !== null
        && startedAtMs > expectedStart.startedAtMs
      ) {
        return "ambiguous";
      }
    }
    return "current";
  }

  private recordContainerStartIssued(
    startedAtMs: number,
    maxAgeMs: number,
  ): RunnerContainerCurrentStart {
    const existing = this.currentContainerStart;
    if (existing?.readyObservedBy === null) {
      return existing;
    }
    return this.replaceCurrentContainerStart(startedAtMs, maxAgeMs, true);
  }

  private recordContainerStartObserved(
    startedAtMs: number,
    maxAgeMs: number,
  ): RunnerContainerCurrentStart {
    const existing = this.currentContainerStart;
    if (existing?.pendingOnStartObservation) {
      existing.pendingOnStartObservation = false;
      existing.startedAtMs = startedAtMs;
      if (existing.pendingUntilMs !== null) {
        existing.pendingUntilMs = startedAtMs + maxAgeMs;
      }
      this.recordContainerActivityObserved("onStart");
      this.lastActivityExpiryAtMs = null;
      this.lastDestroyRequest = null;
      this.stoppedDestroyRequest = null;
      return existing;
    }
    return this.replaceCurrentContainerStart(startedAtMs, maxAgeMs, false);
  }

  private replaceCurrentContainerStart(
    startedAtMs: number,
    maxAgeMs: number,
    pendingOnStartObservation: boolean,
  ): RunnerContainerCurrentStart {
    const currentStart: RunnerContainerCurrentStart = {
      pendingOnStartObservation,
      pendingUntilMs: startedAtMs + maxAgeMs,
      readyObservedBy: null,
      startedAtMs,
    };
    this.currentContainerStart = currentStart;
    this.warmShellInvalidatedByUnsettledDestroy = false;
    this.clearRecentReadinessProof();
    this.recordContainerActivityObserved("onStart");
    this.lastActivityExpiryAtMs = null;
    this.lastDestroyRequest = null;
    this.stoppedDestroyRequest = null;
    return currentStart;
  }

  private recordContainerReady(
    observedBy: RunnerContainerReadinessObservation,
    state: unknown,
    expectedStart: RunnerContainerCurrentStart | null,
  ): RunnerContainerCurrentStart | null {
    if (this.currentContainerStart !== expectedStart) {
      return null;
    }
    const currentStart: RunnerContainerCurrentStart = expectedStart ?? {
      pendingOnStartObservation: false,
      pendingUntilMs: null,
      readyObservedBy: null,
      startedAtMs: readContainerLastChangeMs(state) ?? Date.now(),
    };
    currentStart.pendingUntilMs = null;
    currentStart.readyObservedBy = observedBy;
    this.currentContainerStart = currentStart;
    this.recordContainerActivityObserved(observedBy);
    this.lastActivityExpiryAtMs = null;
    this.lastDestroyRequest = null;
    this.stoppedDestroyRequest = null;
    return currentStart;
  }

  private clearContainerPendingWindow(
    expectedStart: RunnerContainerCurrentStart | null,
  ): void {
    if (
      expectedStart === null
      || this.currentContainerStart !== expectedStart
    ) {
      return;
    }
    expectedStart.pendingUntilMs = null;
  }

  private recordCurrentContainerStopped(): boolean {
    const currentGenerationObserved = this.currentContainerStart !== null
      || this.recentReadinessProof !== null
      || this.lastDestroyRequest !== null;
    if (!currentGenerationObserved) {
      return false;
    }
    this.stopGeneration += 1;
    this.currentContainerStart = null;
    this.clearRecentReadinessProof();
    this.warmShellInvalidatedByUnsettledDestroy = false;
    this.lastActivityExpiryAtMs = null;
    this.lastActivityObservedAtMs = null;
    this.lastActivityObservedStage = null;
    this.stoppedDestroyRequest = this.lastDestroyRequest;
    this.lastDestroyRequest = null;
    return true;
  }

  private recordContainerActivityObserved(stage: string): void {
    this.lastActivityObservedAtMs = Date.now();
    this.lastActivityObservedStage = stage;
  }

  private noteContainerInteraction(): void {
    this.containerInteractionGeneration += 1;
  }

  private logLifecycleCleanupFailure(
    message: string,
    error: unknown,
    userId?: string,
  ): void {
    emitHostedExecutionStructuredLog({
      component: "container",
      error,
      level: "warn",
      message,
      phase: "container.ready",
      userId: userId ?? this.currentLogContext?.userId,
    });
  }

  private buildLifecycleDiagnosticDetails(
    destroyRequest = this.lastDestroyRequest,
  ): HostedExecutionStructuredLogDetails {
    const nowMs = Date.now();
    const runnerIdleTtlMs = readRunnerContainerIdleTtlMs(this.environment);
    const containerUptimeMs = readElapsedMs(
      this.currentContainerStart?.startedAtMs ?? null,
      nowMs,
    );
    const destroyRequestAgeMs = readElapsedMs(destroyRequest?.requestedAtMs ?? null, nowMs);
    const lastActivityExpiryAgeMs = readElapsedMs(this.lastActivityExpiryAtMs, nowMs);
    const lastActivityObservedAgeMs = readElapsedMs(this.lastActivityObservedAtMs, nowMs);

    return {
      activeWorkspaceInvocationPresent: this.workspaceInvocationOperations.length > 0,
      containerStartObservedBy: this.currentContainerStart?.readyObservedBy
        ?? (this.currentContainerStart ? "onStart" : null),
      containerUptimeMs,
      destroyRequestAgeMs,
      destroyRequestFailClosed: destroyRequest?.failClosed ?? null,
      destroyRequestPresent: destroyRequest !== null,
      destroyRequestReason: destroyRequest?.reason ?? null,
      destroyRequestStatusBeforeDestroy: destroyRequest?.statusBeforeDestroy ?? null,
      idleTtlDeltaMs: lastActivityObservedAgeMs === null ? null : lastActivityObservedAgeMs - runnerIdleTtlMs,
      lastActivityExpiryAgeMs,
      lastActivityObservedAgeMs,
      lastActivityObservedStage: this.lastActivityObservedStage,
      runnerIdleTtlMs,
      sleepAfter: String(this.sleepAfter),
      warmShellInvalidatedByUnsettledDestroy: this.warmShellInvalidatedByUnsettledDestroy,
    };
  }

  private async withLifecycleLock<T>(
    work: () => Promise<T>,
    options: {
      blockPointerlessWake?: boolean;
    } = {},
  ): Promise<T> {
    const blockPointerlessWake = options.blockPointerlessWake ?? true;
    this.lifecycleLockPendingCount += 1;
    if (blockPointerlessWake) {
      this.pointerlessWakeBlockingLifecycleCount += 1;
    }
    const run = async (): Promise<T> => {
      try {
        return await work();
      } finally {
        this.lifecycleLockPendingCount -= 1;
        if (blockPointerlessWake) {
          this.pointerlessWakeBlockingLifecycleCount -= 1;
        }
      }
    };
    const next = this.lifecycleLock.then(run, run);
    this.lifecycleLock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private recordRecentReadinessProof(
    userId: string,
    currentStart: RunnerContainerCurrentStart,
    runnerBusy: boolean,
  ): void {
    if (runnerBusy) {
      this.clearRecentReadinessProof();
      return;
    }
    if (this.currentContainerStart !== currentStart) {
      return;
    }
    this.recentReadinessProof = {
      checkedAtMs: Date.now(),
      currentStart,
      userId,
    };
  }

  private clearRecentReadinessProof(): void {
    this.recentReadinessProof = null;
  }

  private readRecentReadinessProof(
    nowMs: number,
    userId: string,
    currentStart: RunnerContainerCurrentStart | null,
  ): { ageMs: number } | null {
    const proof = this.recentReadinessProof;
    if (
      !proof
      || currentStart === null
      || proof.currentStart !== currentStart
      || this.currentContainerStart !== currentStart
      || proof.userId !== userId
    ) {
      this.clearRecentReadinessProof();
      return null;
    }

    const ageMs = nowMs - proof.checkedAtMs;
    if (ageMs < 0 || ageMs > RUNNER_RECENT_READINESS_PROOF_MAX_AGE_MS) {
      this.clearRecentReadinessProof();
      return null;
    }

    return { ageMs };
  }
}

function readElapsedMs(startedAtMs: number | null, nowMs: number): number | null {
  return startedAtMs === null ? null : Math.max(0, nowMs - startedAtMs);
}

function readNullableNumber(value: HostedExecutionStructuredLogDetailValue | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function classifyRunnerContainerStop(input: {
  activeWorkspaceInvocationPresent: boolean;
  cleanExit: boolean;
  destroyRequestPresent: boolean;
  idleTtlDeltaMs: number | null;
}): string {
  if (input.activeWorkspaceInvocationPresent) {
    return input.cleanExit ? "active-operation-clean-stop" : "active-operation-nonzero-stop";
  }

  if (input.destroyRequestPresent) {
    return input.cleanExit ? "requested-clean-stop" : "requested-nonzero-stop";
  }

  if (input.idleTtlDeltaMs !== null && Math.abs(input.idleTtlDeltaMs) <= 15_000) {
    return input.cleanExit
      ? "unrequested-near-idle-ttl-clean-stop"
      : "unrequested-near-idle-ttl-nonzero-stop";
  }

  return input.cleanExit ? "unrequested-clean-stop" : "unrequested-nonzero-stop";
}

export class NextRunnerContainer extends RunnerContainer {
  constructor(state: unknown, env: RunnerContainerEnvironmentSource) {
    super(state, env, "next");
  }
}

export class DeploySmokeRunnerContainer extends RunnerContainer {
  constructor(state: unknown, env: RunnerContainerEnvironmentSource) {
    super(state, env, "candidate");
  }

  private liveModelTurnSmokeFence: {
    expiresAtMs: number;
    model: string;
    remainingRequests: number;
    serviceTier?: DeployAdmissionTier;
  } | null = null;

  // Worker-side half of the deploy-smoke live model turn. The container runs
  // `codex exec` with the injected-credential placeholder; while the fence
  // below is open, the Worker egress intercept authorizes this container's
  // api.openai.com egress and injects the real Worker-owned OPENAI_API_KEY.
  // The raw key never travels to the container and never appears in logs.
  protected override async smokeLiveModelTurn(
    readyTimeoutMs: number,
    input: { model: string; serviceTier?: DeployAdmissionTier },
  ): Promise<NonNullable<HostedExecutionContainerSmokeHealthResult["liveModelTurn"]>> {
    const apiKey = this.environment.OPENAI_API_KEY;
    if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
      throw new Error(
        "Hosted runner live model turn smoke requires the OPENAI_API_KEY Worker secret.",
      );
    }
    const smokeTimeoutMs = Math.max(
      readyTimeoutMs,
      RUNNER_LIVE_MODEL_TURN_SMOKE_MIN_TIMEOUT_MS,
    );
    const smokeSignal = AbortSignal.timeout(smokeTimeoutMs);
    this.liveModelTurnSmokeFence = {
      expiresAtMs: Date.now() + smokeTimeoutMs,
      model: input.model,
      serviceTier: input.serviceTier,
      remainingRequests: 1,
    };
    try {
      const response = await this.containerFetch(
        RUNNER_LIVE_MODEL_TURN_SMOKE_URL,
        {
          headers: {
            "x-murph-smoke-model": input.model,
            ...(input.serviceTier ? { "x-murph-smoke-service-tier": input.serviceTier } : {}),
          },
          method: "POST",
          signal: smokeSignal,
        },
      );
      const payload = await readRunnerContainerMetadataJsonObject(response, {
        signal: smokeSignal,
      });
      if (!response.ok || payload.ok !== true) {
        // The container reports content-free smoke diagnostics; carry them so
        // deploy failures stay debuggable through the worker layer.
        const smokeErrorMessage = typeof payload.smokeErrorMessage === "string"
          ? ` ${payload.smokeErrorMessage.slice(0, 512)}`
          : "";
        throw new Error(
          `Hosted runner container live model turn smoke failed with HTTP ${response.status}.${smokeErrorMessage}`,
        );
      }
      const result = readRunnerContainerMetadataRecordProperty(payload.liveModelTurn);
      const egressGrantConsumed = this.liveModelTurnSmokeFence?.remainingRequests === 0;
      if (!egressGrantConsumed) {
        throw new Error(
          "Hosted runner container live model turn smoke did not consume the Worker egress grant.",
        );
      }
      return {
        durationMs: typeof result.durationMs === "number" ? result.durationMs : null,
        egressGrantConsumed,
        ...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
        model: typeof result.model === "string" ? result.model : null,
        stdoutBytes: typeof result.stdoutBytes === "number" ? result.stdoutBytes : null,
      };
    } catch (error) {
      if (!input.serviceTier) throw error;
      const reason = error instanceof Error ? error.message : "unknown error";
      throw new Error(`Candidate model admission failed for ${input.model}/${input.serviceTier}: ${reason}`, { cause: error });
    } finally {
      this.liveModelTurnSmokeFence = null;
    }
  }

  // Queried by the Worker egress intercept to authorize exactly one
  // deploy-smoke OpenAI request while smokeLiveModelTurn is in flight, with an
  // expiry bound in case the smoke request hangs. The active read consumes the
  // fence so loops or unexpected retries cannot keep using the Worker key.
  async readDeploySmokeLiveModelTurnFence(): Promise<{
    active: boolean;
    serviceTier?: DeployAdmissionTier;
    model?: string;
  }> {
    const fence = this.liveModelTurnSmokeFence;
    if (
      !fence
      || Date.now() >= fence.expiresAtMs
      || fence.remainingRequests <= 0
    ) {
      return {
        active: false,
      };
    }
    fence.remainingRequests -= 1;
    return {
      active: true,
      model: fence.model,
      ...(fence.serviceTier ? { serviceTier: fence.serviceTier } : {}),
    };
  }
}

// A static catch-all outbound handler makes Cloudflare Containers intercept all
// HTTPS destinations. Keep interception host-specific so direct R2 uploads stay
// on the container's internet path instead of the Worker request body path.
RunnerContainer.outboundByHost = HOSTED_RUNNER_OUTBOUND_BY_HOST;
NextRunnerContainer.outboundByHost = HOSTED_RUNNER_OUTBOUND_BY_HOST;
DeploySmokeRunnerContainer.outboundByHost = HOSTED_RUNNER_OUTBOUND_BY_HOST;

async function raceRunnerContainerOperationAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  onOperationAbort?: () => Promise<"use_operation_outcome" | undefined | void>,
): Promise<T> {
  if (signal.aborted) {
    const abortDisposition = await onOperationAbort?.().catch(() => undefined);
    if (abortDisposition === "use_operation_outcome") {
      return await operation;
    }
    throwIfRunnerContainerOperationAborted(signal);
  }

  let removeAbortListener: () => void = () => undefined;
  const abortCleanup: {
    promise: Promise<"use_operation_outcome" | undefined | void> | null;
  } = {
    promise: null,
  };
  const abort = new Promise<never>((_, reject) => {
    const onAbort = () => {
      abortCleanup.promise = onOperationAbort?.() ?? null;
      reject(signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    removeAbortListener = () => signal.removeEventListener("abort", onAbort);
  });

  try {
    return await Promise.race([operation, abort]);
  } catch (error) {
    if (signal.aborted) {
      const abortDisposition = await abortCleanup.promise?.catch(() => undefined);
      if (abortDisposition === "use_operation_outcome") {
        return await operation;
      }
      void operation.catch(() => undefined);
    }
    throw error;
  } finally {
    removeAbortListener();
  }
}

async function waitForRunnerContainerOperationSettlement(
  operation: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<false>((resolve) => {
    timeoutId = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([
      operation.then(
        () => true as const,
        () => true as const,
      ),
      timeout,
    ]);
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  }
}

function isRunnerContainerAbortHardTimeout(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === "TimeoutError";
}

function isRunnerContainerFatalReadinessError(error: unknown): boolean {
  return error instanceof HostedRunnerContainerArchitectureMismatchError
    || error instanceof HostedRunnerContainerBundleMismatchError
    || error instanceof HostedRunnerContainerPoisonedError;
}

function throwIfRunnerContainerOperationAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The operation was aborted.", "AbortError");
  }
}

function combineRunnerContainerAbortSignals(
  first: AbortSignal,
  second: AbortSignal,
): AbortSignal {
  if (first.aborted) {
    return first;
  }
  if (second.aborted) {
    return second;
  }

  const controller = new AbortController();
  const abort = (signal: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(signal.reason);
    }
  };
  first.addEventListener("abort", () => abort(first), { once: true });
  second.addEventListener("abort", () => abort(second), { once: true });
  return controller.signal;
}

async function classifyHostedRunnerContainerErrorResponse(
  response: Response,
): Promise<Error> {
  let payload: {
    code?: unknown;
    details?: unknown;
    error?: unknown;
    errorName?: unknown;
  } | null = null;
  let responseJsonParseFailed = false;

  try {
    payload = await response.clone().json() as {
      code?: unknown;
      error?: unknown;
    };
  } catch {
    payload = null;
    responseJsonParseFailed = true;
  }

  const code = typeof payload?.code === "string" && payload.code.trim().length > 0
    ? payload.code
    : null;
  const responseMetadata = payload
    ? {}
    : buildHostedRunnerContainerNonJsonResponseMetadata(response);
  const details = sanitizeHostedExecutionStructuredLogDetails({
    ...buildHostedRunnerContainerPayloadDetailsMetadata(payload?.details),
    ...(responseJsonParseFailed ? { responseJsonParseFailed } : {}),
    ...responseMetadata,
  });
  const safePayloadMessage = readHostedRunnerContainerSafePayloadMessage(payload?.error)
    ?? summarizeHostedRunnerContainerErrorCode(code);
  const message = safePayloadMessage
    ? formatHostedRunnerContainerErrorMessage({
        code,
        details,
        message: safePayloadMessage,
        status: response.status,
      })
    : `Hosted runner container returned HTTP ${response.status}.`;
  const payloadErrorName = typeof payload?.errorName === "string" && payload.errorName.trim().length > 0
    ? payload.errorName.trim()
    : null;
  const codeErrorName = readHostedExecutionErrorNameForCode(code);
  const errorName = codeErrorName && (!payloadErrorName || payloadErrorName === "Error")
    ? codeErrorName
    : payloadErrorName ?? codeErrorName;

  if (response.status === 503 && code === HOSTED_RUNNER_SHUTTING_DOWN_ERROR_CODE) {
    return new HostedRunnerContainerShuttingDownError({
      details,
      message,
      statusCode: response.status,
    });
  }

  if (response.status === 503) {
    return new HostedExecutionConfigurationError(message, code, {
      details,
      statusCode: response.status,
    });
  }

  const error = new Error(message) as Error & {
    code?: string | null;
    details?: HostedExecutionStructuredLogDetails | null;
    status?: number;
    statusCode?: number;
  };
  if (code) {
    error.code = code;
  }
  if (details) {
    error.details = details;
  }
  if (errorName) {
    error.name = errorName;
  }
  error.status = response.status;
  error.statusCode = response.status;
  return error;
}

function buildHostedRunnerContainerPayloadDetailsMetadata(
  details: unknown,
): HostedExecutionStructuredLogDetails {
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return {};
  }

  const record = details as Record<string, unknown>;
  const metadata: HostedExecutionStructuredLogDetails = {
    payloadDetailsPresent: true,
  };
  const errorCodeDetail = readHostedRunnerContainerSafeCode(record.errorCodeDetail);
  if (errorCodeDetail) {
    metadata.errorCodeDetail = errorCodeDetail;
  }
  const runtimeFailurePhaseCode =
    record[HOSTED_RUNTIME_FAILURE_PHASE_CODE_DETAIL_KEY];
  if (isHostedRuntimeFailurePhaseCode(runtimeFailurePhaseCode)) {
    metadata[HOSTED_RUNTIME_FAILURE_PHASE_CODE_DETAIL_KEY] =
      runtimeFailurePhaseCode;
  }
  if (hasNonEmptyHostedRunnerContainerString(record.errorDetail)) {
    metadata.errorDetailPresent = true;
  }
  if (hasNonEmptyHostedRunnerContainerString(record.errorCause)) {
    metadata.errorCausePresent = true;
  }
  if (Array.isArray(record.stackPreview) && record.stackPreview.length > 0) {
    metadata.stackPreviewPresent = true;
  }

  const errorStatus = record.errorStatus;
  if (
    typeof errorStatus === "number"
    && Number.isInteger(errorStatus)
    && errorStatus >= 100
    && errorStatus <= 599
  ) {
    metadata.errorStatus = errorStatus;
  }

  for (const [key, value] of Object.entries(readHostedRunnerContainerResponseMetadata(record))) {
    metadata[key] = value;
  }

  return metadata;
}

function readHostedRunnerContainerResponseMetadata(
  record: Record<string, unknown>,
): HostedExecutionStructuredLogDetails {
  const metadata: HostedExecutionStructuredLogDetails = {};
  if (typeof record.responseJsonParseFailed === "boolean") {
    metadata.responseJsonParseFailed = record.responseJsonParseFailed;
  }
  if (typeof record.responseBodyPreviewOmitted === "boolean") {
    metadata.responseBodyPreviewOmitted = record.responseBodyPreviewOmitted;
  }
  if (typeof record.responseBodyPresent === "boolean") {
    metadata.responseBodyPresent = record.responseBodyPresent;
  }
  if (typeof record.responseContentLengthBytes === "number" && Number.isSafeInteger(record.responseContentLengthBytes)) {
    metadata.responseContentLengthBytes = record.responseContentLengthBytes;
  }
  const responseContentType = readHostedRunnerContainerSafeContentType(record.responseContentType);
  if (responseContentType) {
    metadata.responseContentType = responseContentType;
  }

  return metadata;
}

function readHostedRunnerContainerSafePayloadMessage(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim();
  return HOSTED_RUNNER_CONTAINER_SAFE_ERROR_MESSAGES.has(normalized)
    ? normalized
    : null;
}

function summarizeHostedRunnerContainerErrorCode(code: string | null): string | null {
  return code === "HOSTED_ASSISTANT_CONFIG_REQUIRED"
    ? summarizeHostedExecutionErrorCode("configuration_error")
    : summarizeHostedExecutionErrorCode(code);
}

function readHostedRunnerContainerSafeCode(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u.test(normalized) ? normalized : null;
}

function readHostedRunnerContainerSafeContentType(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/u
    .test(normalized)
    ? normalized
    : null;
}

function hasNonEmptyHostedRunnerContainerString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function buildHostedRunnerContainerNonJsonResponseMetadata(
  response: Response,
): HostedExecutionStructuredLogDetails {
  const metadata: HostedExecutionStructuredLogDetails = {
    responseBodyPreviewOmitted: true,
  };
  const contentLengthBytes = readHostedRunnerContainerContentLengthBytes(response);
  if (contentLengthBytes !== null) {
    metadata.responseContentLengthBytes = contentLengthBytes;
    metadata.responseBodyPresent = contentLengthBytes > 0;
  }

  const contentType = readHostedRunnerContainerContentType(response);
  if (contentType) {
    metadata.responseContentType = contentType;
  }

  return metadata;
}

function readHostedRunnerContainerContentLengthBytes(response: Response): number | null {
  const raw = response.headers.get("content-length")?.trim();
  if (!raw) {
    return null;
  }

  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function readHostedRunnerContainerContentType(response: Response): string | null {
  const raw = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (!raw) {
    return null;
  }

  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/u
    .test(raw)
    ? raw
    : null;
}

function formatHostedRunnerContainerErrorMessage(input: {
  code: string | null;
  details: HostedExecutionStructuredLogDetails | null;
  message: string;
  status: number;
}): string {
  const fragments = [input.message];
  const detail = readHostedRunnerContainerDiagnosticFragment(input.details?.errorDetail, {
    redactEnvKeys: true,
  });
  const cause = readHostedRunnerContainerDiagnosticFragment(input.details?.errorCause, {
    redactEnvKeys: true,
  });
  const transportedCodeDetail = input.details?.errorCodeDetail;
  const code = readHostedRunnerContainerDiagnosticFragment(
    isHostedRuntimeFailurePhaseCode(transportedCodeDetail)
      ? input.code ?? undefined
      : transportedCodeDetail ?? input.code ?? undefined,
    { redactEnvKeys: false },
  );

  if (detail) {
    fragments.push(`Detail: ${detail}`);
  }
  if (cause) {
    fragments.push(`Cause: ${cause}`);
  }
  if (code) {
    fragments.push(`Code: ${code}`);
  }
  fragments.push(`Status: ${readHostedRunnerContainerDiagnosticStatus(input.details) ?? input.status}`);

  return joinHostedRunnerContainerErrorFragments(fragments);
}

function readHostedRunnerContainerDiagnosticFragment(
  value: HostedExecutionStructuredLogDetailValue | undefined,
  options: {
    redactEnvKeys: boolean;
  },
): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const sanitized = sanitizeHostedExecutionStructuredLogText(value);
  return sanitized && options.redactEnvKeys
    ? redactHostedRunnerContainerInlineEnvKeys(sanitized)
    : sanitized;
}

function readHostedRunnerContainerDiagnosticStatus(
  details: HostedExecutionStructuredLogDetails | null,
): number | null {
  const status = details?.errorStatus;
  return typeof status === "number"
    && Number.isInteger(status)
    && status >= 100
    && status <= 599
    ? status
    : null;
}

function joinHostedRunnerContainerErrorFragments(
  fragments: readonly string[],
): string {
  const joined: string[] = [];

  for (const fragment of fragments) {
    const normalized = sanitizeHostedExecutionStructuredLogText(fragment);
    if (!normalized) {
      continue;
    }

    const fragmentWithPeriod = normalized.endsWith(".") ? normalized : `${normalized}.`;
    if (joined.some((existing) => hostedRunnerContainerFragmentsOverlap(existing, fragmentWithPeriod))) {
      continue;
    }

    joined.push(fragmentWithPeriod);
  }

  return joined.join(" ");
}

function redactHostedRunnerContainerInlineEnvKeys(value: string): string {
  return value
    .replace(
      /\bruntime\.(userEnv|forwardedEnv|platformEnv)\.[A-Z][A-Z0-9_]{1,127}\b/gu,
      "runtime.$1.[redacted-env-key]",
    )
    .replace(
      /\b[A-Z][A-Z0-9_]{0,127}(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSCODE|COOKIE|SET_COOKIE|ENCRYPTION_KEY)\b/gu,
      "[redacted-env-key]",
    );
}

function hostedRunnerContainerFragmentsOverlap(left: string, right: string): boolean {
  const normalizedLeft = left.trim().toLowerCase();
  const normalizedRight = right.trim().toLowerCase();

  return normalizedLeft.length > 0
    && normalizedRight.length > 0
    && (normalizedLeft.includes(normalizedRight) || normalizedRight.includes(normalizedLeft));
}

function emitRunnerContainerStartupFailureObservation(input: RunnerContainerStartupFailureObservation & {
  cleanupUnsettled: boolean;
  orchestrationAttemptId?: string;
  readinessRequestedAtEpochMs: number;
  timeoutMs: number;
}): void {
  try {
    const rawElapsedMs = Date.now() - input.readinessRequestedAtEpochMs;
    const elapsedMs = Number.isFinite(rawElapsedMs) && rawElapsedMs > 0
      ? Math.min(
          Math.floor(rawElapsedMs),
          RUNNER_CONTAINER_STARTUP_FAILURE_ELAPSED_MAX_MS,
        )
      : 0;
    emitHostedExecutionStructuredLog({
      component: "container",
      details: {
        ...(input.orchestrationAttemptId === undefined
          ? {}
          : { orchestrationAttemptId: input.orchestrationAttemptId }),
        ...(input.coldWaitFailure === undefined
          ? {}
          : { runtimeStartupColdWaitFailure: input.coldWaitFailure }),
        ...(input.coldWaitDirectCause === undefined
          ? {}
          : { runtimeStartupColdWaitDirectCause: input.coldWaitDirectCause }),
        ...(input.coldWaitNativeRunning === undefined
          ? {}
          : { runtimeStartupColdWaitNativeRunning: input.coldWaitNativeRunning }),
        runtimeStartupConfirmTimeoutMs: input.timeoutMs,
        runtimeStartupCleanupUnsettled: input.cleanupUnsettled,
        runtimeStartupFailureElapsedMs: elapsedMs,
        runtimeStartupFailureStage: input.stage,
      },
      level: "warn",
      message: "Hosted execution container startup confirmation failed.",
      phase: "container.starting",
    });
  } catch {
    // Telemetry must not replace or mutate the startup failure returned to the caller.
  }
}

function emitRunnerContainerLifecycleFailure(input: {
  context: RunnerContainerLogContext | null;
  destroyLatencyMs: number | null;
  error: unknown;
  failClosed: boolean;
  message: string;
  statusBeforeDestroy: string | null;
  stage: "destroy" | "status";
}): void {
  emitHostedExecutionStructuredLog({
    component: "container",
    details: {
      destroyLatencyMs: input.destroyLatencyMs,
      failClosed: input.failClosed,
      lifecycleStage: input.stage,
      statusBeforeDestroy: input.statusBeforeDestroy,
    },
    error: input.error,
    level: input.failClosed ? "error" : "warn",
    message: input.message,
    phase: "failed",
    userId: input.context?.userId,
  });
}

export async function destroyHostedExecutionContainer(input: {
  runnerContainerName?: string;
  runnerContainerNamespace: HostedExecutionContainerNamespaceLike | null;
  userId: string;
}): Promise<{
  attempted: boolean;
  errorCode: string | null;
  ok: boolean;
}> {
  if (!input.runnerContainerNamespace) {
    return {
      attempted: false,
      errorCode: null,
      ok: true,
    };
  }

  try {
    const runnerContainerName = input.runnerContainerName ?? input.userId;
    const container = input.runnerContainerNamespace.getByName(runnerContainerName);
    if (isHostedRunnerTargetName(runnerContainerName)) {
      if (!container.retireStandbySlot) {
        throw new Error("Hosted standby runner cleanup RPC is unavailable.");
      }
      // The addressed owner validates member/slot authority and acknowledges
      // only after native destruction and durable retirement have completed.
      const receipt = await container.retireStandbySlot({
        target: { slotName: runnerContainerName, userId: input.userId },
      });
      if (receipt?.retired !== true) {
        throw new Error("Hosted runner cleanup did not acknowledge terminal retirement.");
      }
    } else {
      await container.destroyInstance();
    }
    return {
      attempted: true,
      errorCode: null,
      ok: true,
    };
  } catch (error) {
    // best-effort cleanup only
    return {
      attempted: true,
      errorCode: error instanceof Error && error.name ? error.name : "UnknownError",
      ok: false,
    };
  }
}

export function resolveHostedExecutionRunnerContainerName(input: {
  source: RunnerContainerNameSource;
  userId: string;
}): string {
  return resolveHostedExecutionRunnerContainerNameFromIdentity(input);
}

function assertRunnerContainerEnsureProcessingUserIds(
  input: RunnerContainerEnsureProcessingInput,
): void {
  if (input.activeRuntime && input.activeRuntime.userId !== input.userId) {
    throw new ContractValidationError("Hosted runner container ensureProcessing activeRuntime userId must match input userId.");
  }

  if (!input.invoke) {
    return;
  }

  if (input.invoke.userId !== input.userId) {
    throw new ContractValidationError("Hosted runner container ensureProcessing invoke userId must match input userId.");
  }

  const jobUserId = readHostedExecutionRunnerJobUserId(input.invoke.job);
  if (jobUserId !== input.userId) {
    throw new ContractValidationError("Hosted runner container ensureProcessing job userId must match input userId.");
  }
}

function normalizeRunnerRuntimeProcessingMode(
  value: unknown,
): RunnerRuntimeProcessingMode {
  return value === "inbox_media_retention"
      || value === "system_mailbox"
    ? value
    : "default";
}

function parseRunnerContainerEnsureReadyForProcessingInput(
  payload: RunnerContainerEnsureReadyForProcessingInput,
): RunnerContainerEnsureReadyForProcessingInput {
  return {
    ...(payload.orchestrationAttemptId === undefined
      ? {}
      : {
          orchestrationAttemptId: requireString(
            payload.orchestrationAttemptId,
            "payload.orchestrationAttemptId",
          ),
        }),
    ...(payload.processingMode === undefined || payload.processingMode === null
      ? {}
      : {
          processingMode: normalizeRunnerRuntimeProcessingMode(payload.processingMode),
        }),
    timeoutMs: readTimeoutMs(payload.timeoutMs, DEFAULT_RUNNER_READY_TIMEOUT_MS),
    userId: requireString(payload.userId, "payload.userId"),
  };
}

function parseHostedExecutionContainerInvokeInput(
  payload: {
    job?: unknown;
    orchestration?: unknown;
    timeoutMs?: unknown;
    userId?: unknown;
  },
): HostedExecutionContainerInvokeInput {
  const job = parseHostedExecutionRunnerJobInput(payload.job);
  const userId = requireString(payload.userId, "payload.userId");
  const jobUserId = readHostedExecutionRunnerJobUserId(job);

  if (userId !== jobUserId) {
    throw new ContractValidationError("Hosted runner container invoke userId must match workspace job userId.");
  }

  return {
    job,
    orchestration: sanitizeHostedRuntimeOrchestrationLatencyDiagnostics(payload.orchestration),
    timeoutMs: readOptionalTimeoutMs(payload.timeoutMs),
    userId,
  };
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ContractValidationError(`${label} must be a non-empty string.`);
  }

  return value;
}

function readTimeoutMs(value: unknown, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }

  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    throw new ContractValidationError("timeoutMs must be a positive number.");
  }

  return Math.trunc(value);
}

function readOptionalTimeoutMs(value: unknown): number | null {
  if (value === undefined || value === null) {
    return null;
  }

  return readTimeoutMs(value, DEFAULT_RUNNER_READY_TIMEOUT_MS);
}

async function assertRunnerHealthy(
  container: RunnerContainer,
  timeoutMs: number,
  environment: RunnerContainerEnvironmentSource,
  signal?: AbortSignal,
  options: { warmCodex?: boolean } = {},
): Promise<RunnerContainerHealthMetadata> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const abortSignal = signal
    ? combineRunnerContainerAbortSignals(signal, timeoutSignal)
    : timeoutSignal;
  let response: Response;
  try {
    response = await container.containerFetch(RUNNER_HEALTH_URL, {
      ...(options.warmCodex ? { headers: { [RUNNER_HEALTH_WARM_CODEX_HEADER]: "1" } } : {}),
      method: "GET",
      signal: abortSignal,
    });
  } catch (error) {
    throwIfRunnerContainerOperationAborted(abortSignal);
    throw error;
  }

  const responseOk = response.ok;
  const payload = await readRunnerContainerMetadataJsonObject(response, {
    signal: abortSignal,
  });

  if (!responseOk) {
    throw new Error(`Hosted runner container health check returned HTTP ${response.status}.`);
  }
  const actualVersion = typeof payload.hostedRuntimeArchitectureVersion === "string"
    ? payload.hostedRuntimeArchitectureVersion
    : null;
  if (actualVersion !== HOSTED_RUNTIME_ARCHITECTURE_VERSION) {
    throw new HostedRunnerContainerArchitectureMismatchError({
      actualVersion,
      expectedVersion: HOSTED_RUNTIME_ARCHITECTURE_VERSION,
    });
  }
  const expectedBundleIdentity = readHostedRunnerExpectedBundleIdentity(environment);
  const runnerBundle = readRunnerContainerMetadataRecordProperty(payload.runnerBundle);
  if (
    expectedBundleIdentity
    && !hostedRunnerImageMatches(environment, runnerBundle.bundleFingerprint, runnerBundle.sourceFingerprint)
  ) {
    throw new HostedRunnerContainerBundleMismatchError();
  }
  if (payload.poisoned === true) {
    throw new HostedRunnerContainerPoisonedError({
      lastCleanupStatus: typeof payload.lastCleanupStatus === "string"
        ? payload.lastCleanupStatus
        : null,
    });
  }

  return { runnerBusy: readRunnerContainerAdmissionBusy(payload) };
}

interface RunnerContainerHealthMetadata {
  runnerBusy: boolean;
}

// activeJobCount includes finished jobs whose completion callback is still
// settling. Children that report that subset let a new job in alongside it;
// older children keep the total-only check, and a malformed pair stays busy.
function readRunnerContainerAdmissionBusy(payload: Record<string, unknown>): boolean {
  const total = payload.activeJobCount;
  if (!("settlingCompletionCallbackCount" in payload)) {
    return typeof total === "number" && total > 0;
  }
  const settling = payload.settlingCompletionCallbackCount;
  if (!isRunnerContainerCount(total) || !isRunnerContainerCount(settling) || settling > total) {
    return true;
  }
  return total - settling > 0;
}

function isRunnerContainerCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function readHostedRunnerExpectedBundleIdentity(
  environment: RunnerContainerEnvironmentSource,
): { bundleFingerprint: string; sourceFingerprint: string; clinicalNoticeRevision?: number } | null {
  const bundleFingerprint = readOptionalEnvironmentString(
    environment.HOSTED_EXECUTION_RUNNER_BUNDLE_FINGERPRINT,
  );
  const sourceFingerprint = readOptionalEnvironmentString(
    environment.HOSTED_EXECUTION_RUNNER_SOURCE_FINGERPRINT,
  );
  if (!bundleFingerprint && !sourceFingerprint) {
    return null;
  }
  if (!bundleFingerprint || !sourceFingerprint) {
    throw new TypeError(
      "Hosted runner bundle and source fingerprints must be configured together.",
    );
  }
  return { bundleFingerprint, sourceFingerprint };
}

function readOptionalEnvironmentString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

async function readRunnerContainerMetadataJsonObject(
  response: Response,
  options: { signal?: AbortSignal } = {},
): Promise<Record<string, unknown>> {
  const text = await readRunnerContainerMetadataResponseText(response, options);
  if (!text.trim()) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new HostedRunnerContainerMetadataResponseError({
      details: sanitizeHostedExecutionStructuredLogDetails({
        errorStatus: response.status,
        responseJsonParseFailed: true,
        responseStatus: response.status,
        ...buildHostedRunnerContainerNonJsonResponseMetadata(response),
      }) ?? {
        errorStatus: response.status,
        responseJsonParseFailed: true,
        responseStatus: response.status,
      },
      statusCode: response.status,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError("Runner container metadata response body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function readRunnerContainerMetadataRecordProperty(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

async function readRunnerContainerMetadataResponseText(
  response: Response,
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  const body = response.body;
  if (body === null || response.bodyUsed) {
    return "";
  }

  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  const drainTimeoutSignal = AbortSignal.timeout(RUNNER_METADATA_RESPONSE_BODY_DRAIN_TIMEOUT_MS);
  const drainSignal = options.signal
    ? combineRunnerContainerAbortSignals(options.signal, drainTimeoutSignal)
    : drainTimeoutSignal;
  await body.pipeTo(new WritableStream<Uint8Array>({
    write(chunk) {
      bytesRead += chunk.byteLength;
      if (bytesRead > RUNNER_METADATA_RESPONSE_BODY_MAX_BYTES) {
        throw new Error("Runner container metadata response body exceeded the drain limit.");
      }
      chunks.push(chunk);
    },
  }), {
    signal: drainSignal,
  });
  return new TextDecoder().decode(concatRunnerContainerMetadataChunks(chunks, bytesRead));
}

function concatRunnerContainerMetadataChunks(chunks: readonly Uint8Array[], byteLength: number): Uint8Array {
  const output = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function drainRunnerContainerMetadataResponseBody(
  response: Response,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const body = response.body;
  if (body === null || response.bodyUsed) {
    return;
  }

  // Cloudflare Containers decrements containerFetch in-flight activity after small metadata bodies are drained.
  let bytesRead = 0;
  const drainTimeoutSignal = AbortSignal.timeout(RUNNER_METADATA_RESPONSE_BODY_DRAIN_TIMEOUT_MS);
  const drainSignal = options.signal
    ? combineRunnerContainerAbortSignals(options.signal, drainTimeoutSignal)
    : drainTimeoutSignal;
  await body.pipeTo(new WritableStream<Uint8Array>({
    write(chunk) {
      bytesRead += chunk.byteLength;
      if (bytesRead > RUNNER_METADATA_RESPONSE_BODY_MAX_BYTES) {
        throw new Error("Runner container metadata response body exceeded the drain limit.");
      }
    },
  }), {
    signal: drainSignal,
  });
}

function readContainerStatus(state: unknown): string | null {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    return null;
  }

  const status = (state as { status?: unknown }).status;
  return typeof status === "string" ? status : null;
}

function readContainerLastChangeMs(state: unknown): number | null {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    return null;
  }

  const lastChange = (state as { lastChange?: unknown }).lastChange;
  return typeof lastChange === "number" && Number.isFinite(lastChange)
    ? lastChange
    : null;
}

function readRecentContainerStart(
  state: unknown,
  nowMs: number,
  maxAgeMs: number,
): { ageMs: number } | null {
  const status = readContainerStatus(state);
  if (status !== "running" && status !== "healthy") {
    return null;
  }
  const lastChangeMs = readContainerLastChangeMs(state);
  if (lastChangeMs === null) {
    return null;
  }
  const ageMs = nowMs - lastChangeMs;
  return ageMs >= 0 && ageMs <= maxAgeMs ? { ageMs } : null;
}

function isRunnerContainerStopped(status: string | null): boolean {
  return status === "stopped" || status === "stopped_with_code";
}

function isRunnerContainerRunning(status: string | null): boolean {
  return status === "running" || status === "healthy";
}

async function watchWorkspaceRequestContainerStop(input: {
  container: RunnerContainer;
  operationAbortController: AbortController;
  signal: AbortSignal;
  userId: string;
}): Promise<never> {
  const observedStatuses: string[] = [];
  let stoppedFirstObservedAt: number | null = null;
  let stoppedStatus: string | null = null;
  let statusReadFailureLogged = false;
  while (!input.signal.aborted && !input.operationAbortController.signal.aborted) {
    await sleep(RUNNER_WAIT_INTERVAL_MS);
    if (input.signal.aborted || input.operationAbortController.signal.aborted) {
      break;
    }

    let status: string | null;
    try {
      status = await readRunnerContainerStatus(input.container);
    } catch (error) {
      if (!statusReadFailureLogged) {
        statusReadFailureLogged = true;
        emitHostedExecutionStructuredLog({
          component: "container",
          error,
          level: "warn",
          message: "Hosted execution container could not poll active request lifecycle status.",
          phase: "container.ready",
          userId: input.userId,
        });
      }
      continue;
    }

    appendObservedRunnerContainerStatus(observedStatuses, status);
    const stopped = isRunnerContainerStopped(status);
    if (!stopped) {
      stoppedFirstObservedAt = null;
      stoppedStatus = null;
      continue;
    }

    const now = Date.now();
    stoppedFirstObservedAt ??= now;
    stoppedStatus ??= status;
    if ((now - stoppedFirstObservedAt) < RUNNER_STOPPED_REQUEST_SETTLE_MS) {
      continue;
    }

    const error = new Error(`workspace invocation container stopped during active work (${stoppedStatus})`);
    input.operationAbortController.abort(error);
    emitHostedExecutionStructuredLog({
      component: "container",
      details: {
        lifecycleStage: "active-request-status-watch",
        observedStatuses,
        statusAfterStop: stoppedStatus,
        stoppedSettleMs: now - stoppedFirstObservedAt,
        stoppedSettleThresholdMs: RUNNER_STOPPED_REQUEST_SETTLE_MS,
      },
      error,
      level: "warn",
      message: "Hosted execution container stopped before workspace request settled.",
      phase: "failed",
      userId: input.userId,
    });
    throw error;
  }

  throw new DOMException("The container status watch was aborted.", "AbortError");
}

function appendObservedRunnerContainerStatus(
  statuses: string[],
  status: string | null,
): void {
  const normalized = status ?? "unknown";
  if (statuses.at(-1) === normalized) {
    return;
  }

  statuses.push(normalized);
}

async function readRunnerContainerStatus(
  container: RunnerContainer,
): Promise<string | null> {
  try {
    return readContainerStatus(await container.getState());
  } catch (error) {
    if (isMissingRunnerContainerError(error)) {
      return "stopped";
    }
    throw error;
  }
}

async function readRunnerContainerStatusWithTimeout(
  container: RunnerContainer,
  timeoutMs: number,
): Promise<string | null> {
  return readContainerStatus(
    await readRunnerContainerStateWithTimeout(container, timeoutMs),
  );
}

async function readRunnerContainerStateWithTimeout(
  container: RunnerContainer,
  timeoutMs: number,
): Promise<unknown> {
  const stateRead = container.getState().catch((error: unknown) => {
    if (isMissingRunnerContainerError(error)) {
      return { status: "stopped" };
    }
    throw error;
  });
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      stateRead,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error("Hosted runner container status read timed out."));
        }, Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
    void stateRead.catch(() => undefined);
  }
}

function readRunnerContainerIdleTtlMs(source: RunnerContainerEnvironmentSource): number {
  const raw = source.HOSTED_EXECUTION_RUNNER_IDLE_TTL_MS;

  if (raw === undefined || raw === null || raw === "") {
    return HOSTED_EXECUTION_DEFAULT_RUNNER_IDLE_TTL_MS;
  }

  if (typeof raw !== "string") {
    throw new TypeError("HOSTED_EXECUTION_RUNNER_IDLE_TTL_MS must be a string when configured.");
  }

  const parsed = readStrictPositiveIntegerEnv(raw);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_RUNNER_IDLE_TTL_MS) {
    throw new TypeError(
      `HOSTED_EXECUTION_RUNNER_IDLE_TTL_MS must be an integer greater than or equal to ${MIN_RUNNER_IDLE_TTL_MS}.`,
    );
  }

  return parsed;
}

function readRunnerContainerLifecycleReevaluationMs(
  source: RunnerContainerEnvironmentSource,
): number {
  const raw = source.HOSTED_EXECUTION_RUNNER_LIFECYCLE_REEVALUATION_MS;
  if (raw === undefined || raw === null || raw === "") {
    return 60_000;
  }
  if (typeof raw !== "string") {
    throw new TypeError(
      "HOSTED_EXECUTION_RUNNER_LIFECYCLE_REEVALUATION_MS must be a string when configured.",
    );
  }
  const parsed = readStrictPositiveIntegerEnv(raw);
  if (
    !Number.isSafeInteger(parsed)
    || parsed < MIN_RUNNER_LIFECYCLE_REEVALUATION_MS
  ) {
    throw new TypeError(
      "HOSTED_EXECUTION_RUNNER_LIFECYCLE_REEVALUATION_MS must be an integer "
      + `greater than or equal to ${MIN_RUNNER_LIFECYCLE_REEVALUATION_MS}.`,
    );
  }
  return parsed;
}

function buildRunnerContainerMetadataOnlyErrorDetails(error: unknown): HostedExecutionStructuredLogDetails {
  const diagnostics = buildHostedExecutionSafeErrorDiagnostics(error);
  if (!diagnostics) {
    return {};
  }

  return {
    detailsKeys: Object.keys(diagnostics).sort(),
    ...buildRunnerContainerResponseMetadataDetails(error),
    ...(typeof diagnostics.errorCode === "string" ? { errorCode: diagnostics.errorCode } : {}),
    ...(typeof diagnostics.errorCodeDetail === "string"
      ? { errorCodeDetail: diagnostics.errorCodeDetail }
      : {}),
    errorDetailPresent: typeof diagnostics.errorDetail === "string",
    ...(typeof diagnostics.errorMessage === "string" ? { errorMessage: diagnostics.errorMessage } : {}),
    ...(typeof diagnostics.errorName === "string" ? { errorName: diagnostics.errorName } : {}),
    ...(typeof diagnostics.errorStatus === "number" ? { errorStatus: diagnostics.errorStatus } : {}),
  };
}

function buildRunnerContainerTransportFailureDetails(
  error: unknown,
  preservedActiveOperation: boolean,
): HostedExecutionStructuredLogDetails {
  if (!preservedActiveOperation) {
    return {};
  }

  const diagnostics = buildHostedExecutionSafeErrorDiagnostics(error);
  const diagnosticText = readHostedRunnerContainerDiagnosticFragment(
    diagnostics?.errorDetail ?? diagnostics?.errorMessage,
    { redactEnvKeys: true },
  );
  if (!diagnosticText) {
    return {
      runnerTransportFailureErrorDetailPresent: false,
    };
  }

  return {
    runnerTransportFailureErrorDetail:
      diagnosticText.slice(0, RUNNER_TRANSPORT_FAILURE_DETAIL_MAX_CHARS),
    runnerTransportFailureErrorDetailPresent: true,
    runnerTransportFailureErrorDetailTruncated:
      diagnosticText.length > RUNNER_TRANSPORT_FAILURE_DETAIL_MAX_CHARS,
  };
}

function buildRunnerContainerResponseMetadataDetails(error: unknown): HostedExecutionStructuredLogDetails {
  const details = readRunnerContainerErrorDetails(error);
  if (!details) {
    return {};
  }

  return {
    runnerResponseDetailsKeys: Object.keys(details).sort(),
  };
}

function readRunnerContainerErrorDetails(error: unknown): HostedExecutionStructuredLogDetails | null {
  if (!(error instanceof Error) || !("details" in error)) {
    return null;
  }

  return sanitizeHostedExecutionStructuredLogDetails(
    (error as { details?: unknown }).details as HostedExecutionStructuredLogDetails | null | undefined,
  );
}

function buildRunnerContainerProcessingFailure(
  error: unknown,
): RunnerContainerProcessingFailure | null {
  const code = deriveHostedExecutionErrorCode(error);
  const diagnostics = buildHostedExecutionSafeErrorDiagnostics(error);
  const details = readRunnerContainerErrorDetails(error);
  const transportedCodeDetail = readHostedRunnerContainerSafeCode(
    details?.errorCodeDetail,
  );
  const explicitPhase =
    details?.[HOSTED_RUNTIME_FAILURE_PHASE_CODE_DETAIL_KEY];
  const runtimeFailurePhaseCode = isHostedRuntimeFailurePhaseCode(explicitPhase)
    ? explicitPhase
    : isHostedRuntimeFailurePhaseCode(transportedCodeDetail)
    ? transportedCodeDetail
    : null;
  if (code !== "runtime_error" || !runtimeFailurePhaseCode) {
    return null;
  }
  const errorCodeDetail = transportedCodeDetail
    && !isHostedRuntimeFailurePhaseCode(transportedCodeDetail)
    ? transportedCodeDetail
    : null;
  return {
    errorCodeDetail,
    runtimeFailurePhaseCode,
    status: readHostedRunnerContainerDiagnosticStatus(diagnostics),
  };
}

function buildRunnerContainerEnvVars(
  env?: RunnerContainerEnvironmentSource,
): Record<string, string> {
  const profilerRaw = env?.[HOSTED_CONTAINER_CPU_PROFILER_ENABLED_ENV];
  const profilerEnabled = typeof profilerRaw === "string" && profilerRaw.trim() === "1";
  return {
    ...BASE_RUNNER_CONTAINER_ENV_VARS,
    ...(profilerEnabled ? { [HOSTED_CONTAINER_CPU_PROFILER_ENABLED_ENV]: "1" } : {}),
  };
}

function readRunnerReadyTimeoutMs(source: RunnerContainerEnvironmentSource): number {
  const raw = source.HOSTED_EXECUTION_RUNNER_READY_TIMEOUT_MS;

  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_RUNNER_READY_TIMEOUT_MS;
  }

  if (typeof raw !== "string") {
    throw new TypeError("HOSTED_EXECUTION_RUNNER_READY_TIMEOUT_MS must be a string when configured.");
  }

  const parsed = readStrictPositiveIntegerEnv(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new TypeError("HOSTED_EXECUTION_RUNNER_READY_TIMEOUT_MS must be a positive integer.");
  }

  return parsed;
}

function readStrictPositiveIntegerEnv(raw: string): number {
  if (!/^[0-9]+$/u.test(raw)) {
    return Number.NaN;
  }

  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : Number.NaN;
}

function isMissingRunnerContainerError(error: unknown): boolean {
  const message = readErrorMessage(error);
  return message !== null && message.includes("No such container");
}

function readErrorMessage(error: unknown): string | null {
  if (typeof error === "string") {
    const message = error.trim();
    return message.length > 0 ? message : null;
  }

  if (error && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") {
      const normalized = message.trim();
      return normalized.length > 0 ? normalized : null;
    }
  }

  if (error instanceof Error) {
    const message = error.message.trim();
    return message.length > 0 ? message : null;
  }

  return null;
}

function parseRunnerContainerSmokeBundle(
  value: unknown,
): HostedExecutionContainerSmokeHealthResult["runnerBundle"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const record = value as Record<string, unknown>;

  return {
    ...(typeof record.buildSkipped === "boolean" ? { buildSkipped: record.buildSkipped } : {}),
    ...(typeof record.bundleFingerprint === "string" ? { bundleFingerprint: record.bundleFingerprint } : {}),
    ...(typeof record.generatedAt === "string" ? { generatedAt: record.generatedAt } : {}),
    ...(typeof record.releaseSha === "string" ? { releaseSha: record.releaseSha } : {}),
    ...(typeof record.schemaVersion === "number" ? { schemaVersion: record.schemaVersion } : {}),
    ...(typeof record.sourceFingerprint === "string" ? { sourceFingerprint: record.sourceFingerprint } : {}),
  };
}

function formatRunnerSleepAfter(idleTtlMs: number): `${number}s` {
  return `${Math.max(1, Math.ceil(idleTtlMs / 1_000))}s`;
}

function sleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function readHostedExecutionErrorNameForCode(code: string | null): string | null {
  switch (code) {
    case "bundle_archive_validation_error":
      return "HostedBundleArchiveValidationError";
    case "configuration_error":
      return "HostedExecutionConfigurationError";
    case "range_error":
      return "RangeError";
    case "reference_error":
      return "ReferenceError";
    case "syntax_error":
      return "SyntaxError";
    case "type_error":
      return "TypeError";
    case "uri_error":
      return "URIError";
    default:
      return null;
  }
}

function requireRunnerSlotTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 120_000) {
    throw new ContractValidationError("Hosted standby readiness timeout is invalid.");
  }
  return value;
}

function requireRunnerSlotRemainingTime(deadlineAtEpochMs: number): number {
  const remainingMs = deadlineAtEpochMs - Date.now();
  if (remainingMs <= 0) {
    throw new DOMException("Hosted standby readiness timed out.", "TimeoutError");
  }
  return remainingMs;
}

function readRunnerSlotRequiredEnvironmentString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${name} is required for hosted standby readiness.`);
  }
  return value.trim();
}

function isRunnerSlotHealthRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRunnerDurableObjectName(state: unknown): string | null {
  if (typeof state !== "object" || state === null || !("id" in state)) return null;
  const id = state.id;
  return typeof id === "object" && id !== null && "name" in id && typeof id.name === "string"
    ? id.name : null;
}

function copyRuntimeWakeHandlerTiming(
  headers: Headers,
  diagnostics: RunnerRuntimeWakeDiagnostics,
): void {
  for (const [header, key] of [
    ["x-runtime-wake-received-at-ms", "wakeHandlerReceivedAtEpochMs"],
    ["x-runtime-wake-accepted-at-ms", "wakeHandlerAcceptedAtEpochMs"],
  ] as const) {
    const value = Number(headers.get(header));
    if (Number.isSafeInteger(value) && value > 0) diagnostics[key] = value;
  }
}

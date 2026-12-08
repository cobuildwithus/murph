import { ContractValidationError } from "@murphai/contracts/validation-error";
import { isHostedRuntimeFailurePhaseCode, HOSTED_WORKSPACE_INVOCATION_PROCESSING_MODES, type HostedWorkspaceInvocationProcessingMode } from "./runtime-control.ts";
import { parseAllowedString, readNullableString, requireBoolean, requireNonNegativeBigIntString, requireNonNegativeInteger, requireObject, requireString } from "./parsers/assertions.ts";

export const HOSTED_RUNTIME_OWNER_PATH = "/api/internal/hosted-runtime/owner";
export const HOSTED_RUNTIME_OWNER_PHASES = ["idle", "starting", "active", "retiring"] as const;
// Terminal wire field retained for deployed Worker readers. No backend selection.
export const HOSTED_RUNTIME_CUTOVER_PHASES = ["postgres"] as const;
/** `admission`: inactive, suspended or consent withdrawn; `start_budget`: fresh attempt budget exhausted. */
export const HOSTED_RUNTIME_OWNER_BLOCKED_REASONS = ["admission", "start_budget"] as const;
export const HOSTED_RUNTIME_START_BUDGET_INTERVAL_MS = 3 * 60_000;
export const HOSTED_RUNTIME_START_BUDGET_BURST = 12;

export interface HostedRuntimeOwnerIdentity {
  attemptId: string;
  generation: string;
}

export interface HostedRuntimeOwnerSnapshot {
  userId: string;
  generation: string;
  attemptId: string | null;
  phase: (typeof HOSTED_RUNTIME_OWNER_PHASES)[number];
  processingMode: HostedWorkspaceInvocationProcessingMode | null;
  allocationId: string | null;
  runnerContainerName: string | null;
  workspaceVersion: string | null;
  platformAiUsageAllowed: boolean;
  startedAt: string | null;
  acceptedAt: string | null;
  completedAt: string | null;
  failureCount: number;
  lastErrorCode: string | null;
}

export type HostedRuntimeOwnerCommand =
  | { operation: "reconcile" }
  | { operation: "deletion_ready" }
  | { operation: "target_retired"; runnerContainerName: string }
  | { operation: "authorize_provider"; runnerContainerName: string | null; providerEgressTokenHash: string | null; providerKind: string }
  | { operation: "claim"; processingMode: HostedWorkspaceInvocationProcessingMode;
      includeWorkspace?: boolean; includeRuntimeCryptoContext?: boolean }
  | ({ operation: "select_target"; runnerContainerName: string } & HostedRuntimeOwnerIdentity)
  | ({ operation: "prepare_launch"; runnerContainerName: string; workspaceVersion: string;
      providerEgressTokenHash: string | null;
      platformAiUsageAllowed: boolean; processingMode: HostedWorkspaceInvocationProcessingMode } & HostedRuntimeOwnerIdentity)
  | ({ operation: "accepted" | "revoke_ai_usage" } & HostedRuntimeOwnerIdentity)
  | ({ operation: "record_failure"; errorCode: string } & HostedRuntimeOwnerIdentity)
  | ({ operation: "complete"; settledRunnerContainerName: string | null; immediateRecheckRequested: boolean } & HostedRuntimeOwnerIdentity)
  | ({ operation: "retire"; completed: boolean } & HostedRuntimeOwnerIdentity)
  | ({ operation: "release"; runnerContainerName: string | null } & HostedRuntimeOwnerIdentity)
  | ({ operation: "release_completed"; runnerContainerName: string } & HostedRuntimeOwnerIdentity)
  | ({ operation: "authorize_effect"; runnerContainerName: string | null; managedAi: boolean } & HostedRuntimeOwnerIdentity);

export interface HostedRuntimeOwnerResponse {
  cutover: (typeof HOSTED_RUNTIME_CUTOVER_PHASES)[number];
  status: "claimed" | "existing" | "blocked" | "updated" | "stale" | "observed" | "authorized";
  owner: HostedRuntimeOwnerSnapshot | null;
  /** Advisory claim detail; absent from older Web releases and other commands. */
  blockedReason?: (typeof HOSTED_RUNTIME_OWNER_BLOCKED_REASONS)[number];
  /** ISO retry time for a blocked start_budget claim; unreadable values are omitted. */
  retryAt?: string;
  /** Optional read-only workspace snapshot bundled with a fresh claim; parsed at consumer. */
  workspaceRead?: Record<string, unknown>;
  /** Optional signed runtime crypto context bundled with a fresh claim on cache miss. */
  runtimeCryptoContext?: Record<string, unknown>;
}

export function isHostedStandbyClaimId(value: unknown): value is string {
  return typeof value === "string"
    && /^standby-claim-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

export function parseHostedRuntimeOwnerCommand(value: unknown): HostedRuntimeOwnerCommand {
  const r = requireObject(value, "Runtime ownership command");
  const operation = requireString(r.operation, "Runtime ownership operation");
  if (operation === "reconcile" || operation === "deletion_ready") return { operation };
  if (operation === "target_retired") return { operation, runnerContainerName: requireString(r.runnerContainerName, "Retired target") };
  if (operation === "claim") return {
    operation,
    processingMode: parseAllowedString(r.processingMode, "Runtime processing mode", HOSTED_WORKSPACE_INVOCATION_PROCESSING_MODES),
    ...(r.includeWorkspace === undefined ? {} : { includeWorkspace: requireBoolean(r.includeWorkspace, "Runtime claim workspace inclusion") }),
    ...(r.includeRuntimeCryptoContext === undefined ? {} : { includeRuntimeCryptoContext: requireBoolean(r.includeRuntimeCryptoContext, "Runtime claim crypto context inclusion") }),
  };
  if (operation === "authorize_provider") return parseProviderAuthorization(r);
  return parseInvocationCommand(r, operation);
}

function parseProviderAuthorization(r: Record<string, unknown>): HostedRuntimeOwnerCommand {
    const runnerContainerName = readNullableString(r.runnerContainerName, "Runtime target");
    const providerEgressTokenHash = readNullableString(r.providerEgressTokenHash, "Provider token hash");
    if (Boolean(runnerContainerName) === Boolean(providerEgressTokenHash)) throw new ContractValidationError("Provider authorization requires exactly one credential identity.");
    if (providerEgressTokenHash && !/^[a-f0-9]{64}$/u.test(providerEgressTokenHash)) throw new ContractValidationError("Provider token hash is invalid.");
    const providerKind = requireString(r.providerKind, "Provider kind");
    if (!/^[a-z][a-z0-9_]{0,63}$/u.test(providerKind)) throw new ContractValidationError("Provider kind is invalid.");
    return { operation: "authorize_provider", runnerContainerName, providerEgressTokenHash, providerKind };
}

function parseInvocationCommand(r: Record<string, unknown>, operation: string): HostedRuntimeOwnerCommand {
  const identity = parseHostedRuntimeOwnerIdentity(r);
  switch (operation) {
    case "select_target": return { operation, ...identity, runnerContainerName: requireString(r.runnerContainerName, "Runtime target") };
    case "prepare_launch": return {
      operation, ...identity,
      runnerContainerName: requireString(r.runnerContainerName, "Runtime target"),
      workspaceVersion: requireNonNegativeBigIntString(r.workspaceVersion, "Workspace version"),
      providerEgressTokenHash: readNullableString(r.providerEgressTokenHash, "Provider token hash"),
      platformAiUsageAllowed: requireBoolean(r.platformAiUsageAllowed, "Managed AI admission"),
      processingMode: parseAllowedString(r.processingMode, "Runtime processing mode", HOSTED_WORKSPACE_INVOCATION_PROCESSING_MODES),
    };
    case "accepted":
    case "revoke_ai_usage": return { operation, ...identity };
    case "record_failure": {
      if (r.errorCode !== "runtime_error" && !isHostedRuntimeFailurePhaseCode(r.errorCode)) throw new ContractValidationError("Unsupported runtime failure code.");
      return { operation, ...identity, errorCode: r.errorCode };
    }
    case "complete": return { operation, ...identity,
      settledRunnerContainerName: readNullableString(r.settledRunnerContainerName, "Settled target"),
      immediateRecheckRequested: requireBoolean(r.immediateRecheckRequested, "Immediate runtime recheck") };
    case "retire": return { operation, ...identity, completed: requireBoolean(r.completed, "Runtime completion") };
    case "release": return { operation, ...identity, runnerContainerName: readNullableString(r.runnerContainerName, "Retired target") };
    case "release_completed": return { operation, ...identity, runnerContainerName: requireString(r.runnerContainerName, "Completed target") };
    case "authorize_effect": {
      const runnerContainerName = readNullableString(r.runnerContainerName, "Runtime target");
      const managedAi = requireBoolean(r.managedAi, "Managed AI effect");
      if (managedAi && !runnerContainerName) throw new ContractValidationError("Managed AI authorization requires a native target.");
      return { operation, ...identity, runnerContainerName, managedAi };
    }
    default: throw new ContractValidationError("Unsupported runtime ownership operation.");
  }
}

export function parseHostedRuntimeOwnerResponse(value: unknown): HostedRuntimeOwnerResponse {
  const r = requireObject(value, "Runtime ownership response");
  const owner = r.owner === null ? null : parseOwner(r.owner);
  const status = parseAllowedString(r.status, "Runtime ownership status", ["claimed", "existing", "blocked", "updated", "stale", "observed", "authorized"] as const);
  // Unknown reasons are dropped, not rejected: a newer Web must not break claims.
  const blockedReason = status === "blocked"
    ? HOSTED_RUNTIME_OWNER_BLOCKED_REASONS.find((reason) => reason === r.blockedReason)
    : undefined;
  const workspaceRead = status === "claimed" && isPlainRecord(r.workspaceRead)
    ? r.workspaceRead
    : undefined;
  const runtimeCryptoContext = status === "claimed" && isPlainRecord(r.runtimeCryptoContext)
    ? r.runtimeCryptoContext
    : undefined;
  return {
    cutover: parseAllowedString(r.cutover, "Runtime cutover phase", HOSTED_RUNTIME_CUTOVER_PHASES),
    status,
    owner,
    ...(blockedReason ? { blockedReason } : {}),
    ...(blockedReason === "start_budget" && typeof r.retryAt === "string" && Number.isFinite(Date.parse(r.retryAt))
      ? { retryAt: r.retryAt } : {}),
    ...(workspaceRead ? { workspaceRead } : {}),
    ...(runtimeCryptoContext ? { runtimeCryptoContext } : {}),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseHostedRuntimeOwnerIdentity(value: unknown): HostedRuntimeOwnerIdentity {
  const record = requireObject(value, "Runtime identity");
  const attemptId = requireString(record.attemptId, "Runtime attempt");
  const generation = requireNonNegativeBigIntString(record.generation, "Runtime generation");
  if (!/^[A-Za-z0-9._:-]{1,200}$/u.test(attemptId) || BigInt(generation) > 9_223_372_036_854_775_807n) {
    throw new ContractValidationError("Runtime ownership identity is invalid.");
  }
  return { attemptId, generation };
}

function parseOwner(value: unknown): HostedRuntimeOwnerSnapshot {
  const r = requireObject(value, "Runtime owner");
  const owner = {
    userId: requireString(r.userId, "Runtime member"),
    generation: requireNonNegativeBigIntString(r.generation, "Runtime generation"),
    attemptId: readNullableString(r.attemptId, "Runtime attempt"),
    phase: parseAllowedString(r.phase, "Runtime phase", HOSTED_RUNTIME_OWNER_PHASES),
    processingMode: r.processingMode === null ? null : parseAllowedString(r.processingMode, "Runtime processing mode", HOSTED_WORKSPACE_INVOCATION_PROCESSING_MODES),
    allocationId: readNullableString(r.allocationId, "Runtime allocation"),
    runnerContainerName: readNullableString(r.runnerContainerName, "Runtime target"),
    workspaceVersion: r.workspaceVersion === null ? null : requireNonNegativeBigIntString(r.workspaceVersion, "Workspace version"),
    platformAiUsageAllowed: requireBoolean(r.platformAiUsageAllowed, "Managed AI admission"),
    startedAt: readNullableString(r.startedAt, "Runtime start"),
    acceptedAt: readNullableString(r.acceptedAt, "Runtime acceptance"),
    completedAt: readNullableString(r.completedAt, "Runtime completion"),
    failureCount: requireNonNegativeInteger(r.failureCount, "Runtime failure count"),
    lastErrorCode: readNullableString(r.lastErrorCode, "Runtime error code"),
  };
  if (owner.phase !== "idle" && (!owner.attemptId || !owner.allocationId || !owner.processingMode)) {
    throw new ContractValidationError("Claimed runtime ownership is incomplete.");
  }
  return owner;
}

import { projectHostedRuntimeOwner } from "./runtime-owner-snapshot";
import type { PrismaClient } from "@prisma/client";
import type { HostedRuntimeOwner } from "./runtime-owner";
import { parseHostedRuntimeOwnerResponse, type HostedRuntimeOwnerCommand, type HostedRuntimeOwnerResponse } from "@murphai/hosted-execution/runtime-owner";
import {
  recordHostedRuntimeFailure, isHostedRuntimeDeletionReady, recordHostedRuntimeTargetRetired, authorizeHostedRuntimeProvider,
  claimHostedRuntime, completeHostedRuntime, prepareHostedRuntimeLaunch, recordHostedRuntimeAccepted,
  releaseHostedRuntimeAfterRetirement, authorizeHostedRuntimeEffect, retireHostedRuntime,
  revokeHostedRuntimeAiUsageTx, selectHostedRuntimeTarget, releaseHostedRuntimeAfterCompletion,
} from "./runtime-owner";

type CommandInput = { prisma: PrismaClient; userId: string; command: HostedRuntimeOwnerCommand };
type CommandResult = { cutover?: HostedRuntimeOwnerResponse["cutover"]; status: HostedRuntimeOwnerResponse["status"]; owner: HostedRuntimeOwner | null;
  blockedReason?: HostedRuntimeOwnerResponse["blockedReason"]; retryAt?: string;
  workspaceRead?: HostedRuntimeOwnerResponse["workspaceRead"];
  runtimeCryptoContext?: HostedRuntimeOwnerResponse["runtimeCryptoContext"] };
type IdentityCommand = Exclude<Extract<HostedRuntimeOwnerCommand, { attemptId: string }>, { operation: "authorize_effect" }>;

/** Durable ownership commands. The HTTP boundary owns advisory completion hints. */
export async function executeHostedRuntimeOwnerCommand(input: CommandInput): Promise<HostedRuntimeOwnerResponse> {
  if (input.command.operation === "authorize_provider" || input.command.operation === "authorize_effect") {
    const result = input.command.operation === "authorize_provider"
      ? await authorizeHostedRuntimeProvider({ ...input.command, prisma: input.prisma, userId: input.userId })
      : await authorizeHostedRuntimeEffect({ ...input.command, prisma: input.prisma, userId: input.userId });
    return parseHostedRuntimeOwnerResponse({ cutover: result.cutover,
      status: result.owner ? "authorized" : "blocked", owner: projectHostedRuntimeOwner(result.owner) });
  }
  const result = await executeCommand({ ...input, command: input.command });
  const cutover = "postgres";
  return parseHostedRuntimeOwnerResponse({ cutover, status: result.status, owner: projectHostedRuntimeOwner(result.owner),
    blockedReason: result.blockedReason, retryAt: result.retryAt,
    ...(result.workspaceRead ? { workspaceRead: result.workspaceRead } : {}),
    ...(result.runtimeCryptoContext ? { runtimeCryptoContext: result.runtimeCryptoContext } : {}) });
}

async function executeCommand(input: Omit<CommandInput, "command"> & { command: Exclude<HostedRuntimeOwnerCommand, { operation: "authorize_provider" | "authorize_effect" }> }): Promise<CommandResult> {
  const { prisma, userId, command } = input;
  switch (command.operation) {
    case "reconcile":
      return { status: "observed", owner: await prisma.hostedRuntimeOwner.findUnique({ where: { userId } }) };
    case "deletion_ready": {
      const { reconcileHostedRuntimeUploads } = await import("./runtime-upload-recovery");
      await reconcileHostedRuntimeUploads({ prisma, now: new Date(), deadlineAtMs: Date.now() + 5_000, deletedUserId: userId });
      return authorized(await isHostedRuntimeDeletionReady(input));
    }
    case "claim": {
      const result = await claimHostedRuntime({ prisma, userId, processingMode: command.processingMode });
      if (result.status === "blocked") {
        return { cutover: result.cutover, status: result.status, owner: null, blockedReason: result.reason,
          ...(result.reason === "start_budget" ? { retryAt: result.retryAt } : {}) };
      }
      if (result.status === "claimed" && (command.includeWorkspace === true || command.includeRuntimeCryptoContext === true)) {
        const bundled = await readClaimStartInputsBestEffort({
          includeRuntimeCryptoContext: command.includeRuntimeCryptoContext === true,
          includeWorkspace: command.includeWorkspace === true,
          prisma,
          userId,
        });
        return { cutover: result.cutover, status: result.status, owner: result.owner, ...bundled };
      }
      return { cutover: result.cutover, status: result.status, owner: result.owner };
    }
    case "target_retired":
      return mutated(await recordHostedRuntimeTargetRetired({ ...command, prisma, userId }));
    default:
      return executeIdentityCommand({ ...input, command });
  }
}

async function executeIdentityCommand(input: Omit<CommandInput, "command"> & { command: IdentityCommand }): Promise<CommandResult> {
  const { prisma, userId, command } = input;
  const identity = { userId, attemptId: command.attemptId, generation: command.generation };
  switch (command.operation) {
    case "select_target":
      return { cutover: "postgres", status: "updated", owner: await selectHostedRuntimeTarget({ prisma, identity, runnerContainerName: command.runnerContainerName }) };
    case "prepare_launch":
      return { cutover: "postgres", status: "updated", owner: await prepareHostedRuntimeLaunch({ ...command, prisma, identity }) };
    case "accepted":
      return mutated(await recordHostedRuntimeAccepted({ prisma, identity }));
    case "record_failure":
      return mutated(await recordHostedRuntimeFailure({ prisma, identity, errorCode: command.errorCode }));
    case "complete": {
      const result = await completeHostedRuntime({ prisma, identity, settledRunnerContainerName: command.settledRunnerContainerName });
      return { ...mutated(result.applied), owner: result.owner };
    }
    case "retire":
      return mutated(await retireHostedRuntime({ prisma, identity, completed: command.completed }));
    case "release":
      return mutated(await releaseHostedRuntimeAfterRetirement({ prisma, identity, runnerContainerName: command.runnerContainerName }));
    case "release_completed":
      return mutated(await releaseHostedRuntimeAfterCompletion({ prisma, identity, runnerContainerName: command.runnerContainerName }));
    case "revoke_ai_usage":
      await prisma.$transaction((tx) => revokeHostedRuntimeAiUsageTx(tx, identity));
      return mutated(true);
  }
}

function mutated(applied: boolean): CommandResult {
  return { status: applied ? "updated" : "stale", owner: null };
}
function authorized(allowed: boolean): CommandResult {
  return { status: allowed ? "authorized" : "blocked", owner: null };
}

const HOSTED_RUNTIME_CLAIM_ENRICHMENT_TIMEOUT_MS = 1_000;
const HOSTED_RUNTIME_CLAIM_ENRICHMENT_MAX_BYTES = 512 * 1024;
const HOSTED_RUNTIME_CLAIM_ENRICHMENT_TOTAL_MAX_BYTES = 768 * 1024;

/**
 * Best-effort read-only start inputs bundled onto a committed `claim` response.
 * Any failure, timeout, or oversized payload omits the optional extension so the
 * committed claim always returns promptly and the Worker falls back cleanly.
 */
async function readClaimStartInputsBestEffort(input: {
  includeRuntimeCryptoContext: boolean;
  includeWorkspace: boolean;
  prisma: PrismaClient;
  userId: string;
}): Promise<Pick<CommandResult, "runtimeCryptoContext" | "workspaceRead">> {
  if (!input.includeWorkspace) {
    return {};
  }
  const workspacePromise = import("../hosted-workspace/read-response")
    .then(({ readHostedWorkspaceStartPayload }) =>
      readHostedWorkspaceStartPayload({
        includeCustomConnections: true,
        prisma: input.prisma,
        userId: input.userId,
      }),
    )
    .catch(() => null);

  const cryptoPromise = input.includeRuntimeCryptoContext
    ? import("../hosted-crypto/domain-root-store")
        .then(({ readHostedRuntimeCryptoContextForWorker }) =>
          readHostedRuntimeCryptoContextForWorker({ prisma: input.prisma, userId: input.userId }),
        )
        .then((context): Record<string, unknown> => ({ ...context, fetchedAt: new Date().toISOString() }))
        .catch(() => undefined)
    : Promise.resolve(undefined);

  let workspaceResult: Awaited<typeof workspacePromise> | undefined;
  let runtimeCryptoContext: Awaited<typeof cryptoPromise>;
  const trackedWorkspacePromise = workspacePromise.then((value) => {
    workspaceResult = value;
  });
  const trackedCryptoPromise = cryptoPromise.then((value) => {
    runtimeCryptoContext = value;
  });

  // Never let slow optional enrichment delay or time out a committed claim.
  // If workspaceRead already finished when the deadline fires, keep it even if
  // runtimeCryptoContext is still pending.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all([trackedWorkspacePromise, trackedCryptoPromise]),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, HOSTED_RUNTIME_CLAIM_ENRICHMENT_TIMEOUT_MS);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);

  const workspaceProvisioned = workspaceResult?.workspace !== null && workspaceResult !== undefined && workspaceResult !== null;
  const candidateWorkspace = workspaceResult?.workspaceRead;
  const candidateCrypto = workspaceProvisioned ? runtimeCryptoContext : undefined;
  const workspaceBytes = candidateWorkspace ? measureSerializedUtf8Bytes(candidateWorkspace) : null;
  const cryptoBytes = candidateCrypto ? measureSerializedUtf8Bytes(candidateCrypto) : null;
  const includeWorkspace = workspaceBytes !== null && workspaceBytes <= HOSTED_RUNTIME_CLAIM_ENRICHMENT_MAX_BYTES;
  const includeCrypto = cryptoBytes !== null
    && cryptoBytes <= HOSTED_RUNTIME_CLAIM_ENRICHMENT_MAX_BYTES
    && (includeWorkspace ? workspaceBytes + cryptoBytes : cryptoBytes) <= HOSTED_RUNTIME_CLAIM_ENRICHMENT_TOTAL_MAX_BYTES;
  return {
    ...(includeWorkspace && candidateWorkspace ? { workspaceRead: { ...candidateWorkspace } } : {}),
    ...(includeCrypto && candidateCrypto ? { runtimeCryptoContext: candidateCrypto } : {}),
  };
}

function measureSerializedUtf8Bytes(value: unknown): number | null {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return null;
  }
}

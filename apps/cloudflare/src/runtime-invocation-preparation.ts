import {
  deriveHostedExecutionErrorCode,
  emitHostedExecutionStructuredLog,
} from "@murphai/hosted-execution";

import type {
  HostedAssistantModelOverride,
  HostedAssistantReasoningEffortOverride,
} from "@murphai/hosted-execution/assistant-model";
import {
  HOSTED_RUNTIME_SUBAGENT_MODEL_OVERRIDES_ALLOWED_ENV,
} from "@murphai/hosted-execution/env";
import { MURPH_NATIVE_SLEEP_CARD_ENABLED_ENV } from "@murphai/assistant-runtime/hosted-runtime-contracts";
import {
  HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON,
} from "@murphai/hosted-execution/orchestration-control";
import { isHostedWorkspaceSnapshotV2Ref, parseHostedWorkspaceReadResponse } from "@murphai/hosted-execution/parsers";

import type {
  HostedRuntimeLatencyPhaseBreakdown,
  HostedWorkspaceInvocationProcessingMode,
  HostedWorkspaceReadResponse,
  HostedWorkspaceState,
} from "@murphai/hosted-execution/runtime-control";

import type {
  HostedExecutionEnvironment,
} from "./env.js";
import {
  hasHostedRunnerModelCredential,
  readHostedRunnerAllowedSecretKeys,
  isHostedRunnerOpenAiProvider,
} from "./hosted-env-policy.ts";
import {
  buildHostedRunnerContainerEnv,
  buildHostedRunnerJobRuntimeConfig,
} from "./runner-env.ts";
import {
  type HostedExecutionContainerNamespaceLike,
} from "./runner-container.js";
import {
  readHostedRunnerContainerIdentity,
} from "./hosted-runner-container-identity.js";
import {
  hostedRunnerSlotBindingMatchesTarget,
  isHostedRunnerTargetName,
  isHostedStandbyClaimId,
  requireHostedRunnerSlotLifecycle,
  isSupportedHostedRunnerRelease,
  type HostedStandbySlotBinding,
} from "./standby-runner-contract.js";
import {
  HOSTED_CLOUDFLARE_INJECTED_CREDENTIAL,
} from "./runner-injected-credential.ts";
import {
  HOSTED_EXECUTION_WORKSPACE_INVOCATION_JOB_KIND,
  type HostedExecutionWorkspaceInvocationJobInput,
} from "./runner-job-transport.js";
import {
  prepareHostedWorkspaceSnapshotRestore,
  type HostedWorkspaceSnapshotPreparedRestore,
} from "./workspace-snapshot-restore-preparation.ts";

import type {
  RuntimeProcessingCommandBudget,
} from "./user-runner/runtime-command-budget.js";
import {
  isRuntimeProcessingCommandBudgetTimeout,
  readRuntimeProcessingCommandStepTimeoutMs,
  runRuntimeProcessingCommandStep,
} from "./user-runner/runtime-command-budget.js";

import type {
  RunnerWriteFenceToken,
} from "./runtime-invocation-token.js";

import { toStringEnvSource, type StringEnvSource } from "./string-env.ts";
import type { RunnerUserStores } from "./user-runner/runner-stores.js";

const HOSTED_RUNNER_NATIVE_PROVIDER_EGRESS_ENV = [
  "MAPBOX_ACCESS_TOKEN", "MURPH_DATA_API_KEY", "OPENAI_API_KEY",
] as const;

const WORKSPACE_SNAPSHOT_PATH_HASH_SECRET_CONTEXT =
  "murph.hosted.workspace-snapshot-path-hash.v1";
const WORKSPACE_SNAPSHOT_PATH_HASH_SECRET_TEXT_ENCODER = new TextEncoder();

export type RuntimeInvocationInput = {
  voiceCallId?: string;
  assistantExecutionBlocked?: true;
  orchestration?: NonNullable<HostedRuntimeLatencyPhaseBreakdown["orchestration"]> | null;
  orchestrationAttemptId: string;
  processingMode?: HostedWorkspaceInvocationProcessingMode | null;
  userId: string;
};

interface RuntimeInvocationPreparationInputs {
  configSource: StringEnvSource;
  preparedSnapshotRestore: Promise<{
    result: Awaited<ReturnType<typeof runHostedWorkspaceSnapshotRestorePreparationWithinBudget>>;
    unavailableErrors: unknown[];
  }>;
  runnerSecrets: Promise<Record<string, string>>;
  workspaceRead: HostedWorkspaceReadResponse;
  workspaceReadElapsedMs: number;
  workspaceSnapshotPathHashSecret: Promise<string | null>;
  runtimeStoreEnsureElapsedMs: number;
}

export interface PreparedRuntimeInvocation {
  platformAiUsageAllowed: boolean;
  input: RuntimeInvocationInput;
  job: HostedExecutionWorkspaceInvocationJobInput;
  runnerContainerName: string;
  token: RunnerWriteFenceToken;
  workspaceCheckpointedAt: string | null;
  workspaceVersion: string;
}

export interface RuntimeInvocationPreloadedInputs {
  runtimeCryptoContext?: Record<string, unknown>;
  workspaceRead?: Record<string, unknown>;
}

export type FreshStartRuntimeInvocationPreparer = ((
  token: RunnerWriteFenceToken,
  verifiedSlotBinding?: HostedStandbySlotBinding,
) => Promise<PreparedRuntimeInvocation>) & {
  waitForInputsReadyWithin?: (waitMs: number) => Promise<boolean>;
};

export class RuntimeInvocationPreparation {
  constructor(private readonly input: {
    env: HostedExecutionEnvironment;
    runnerContainerNamespace: HostedExecutionContainerNamespaceLike | null;
    runnerRuntimeEnvSource: Readonly<Record<string, unknown>>;
    loadRunnerStores(userId: string, options: { runtimeCryptoContext?: unknown; webControlTimeoutMs: number }): Promise<RunnerUserStores>;
    assertWorkspaceBelongsToRunnerUser(workspace: HostedWorkspaceState | null, userId: string): void;
    readHostedWorkspaceFromWeb(userId: string, input?: { timeoutMs?: number }): Promise<HostedWorkspaceReadResponse>;
    bindInvocation(input: {
      platformAiUsageAllowed: boolean | null;
      processingMode?: HostedWorkspaceInvocationProcessingMode | null;
      token: RunnerWriteFenceToken;
      workspaceVersion: string;
    }): Promise<RunnerWriteFenceToken>;
  }) {}

  prepareForFreshStart(input: {
    commandBudget?: RuntimeProcessingCommandBudget;
    input: RuntimeInvocationInput;
    preloaded?: RuntimeInvocationPreloadedInputs;
  }): FreshStartRuntimeInvocationPreparer {
    const preparationInputs = this.prepareInputs(input);
    let inputsSettled = false;
    // The outer promise starts these reads. A combined standby start also
    // needs their results. While they are pending, let the slot bind and
    // check readiness in parallel instead of waiting to issue the first RPC.
    const settled = preparationInputs.then((inputs) => Promise.all([
      inputs.preparedSnapshotRestore,
      inputs.runnerSecrets,
      inputs.workspaceSnapshotPathHashSecret,
    ])).then(
      () => { inputsSettled = true; },
      () => { inputsSettled = true; },
    );
    const prepare: FreshStartRuntimeInvocationPreparer = (token, verifiedSlotBinding) =>
      this.prepareWithInputs({ ...input, token }, preparationInputs, verifiedSlotBinding);
    prepare.waitForInputsReadyWithin = async (waitMs: number): Promise<boolean> => {
      if (inputsSettled) return true;
      if (waitMs <= 0) return false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        return await Promise.race([
          settled.then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), waitMs);
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    };
    return prepare;
  }

  private async prepareInputs(input: {
    commandBudget?: RuntimeProcessingCommandBudget;
    input: RuntimeInvocationInput;
    preloaded?: RuntimeInvocationPreloadedInputs;
  }): Promise<RuntimeInvocationPreparationInputs> {
    const timeoutMs = input.commandBudget
      ? readRuntimeProcessingCommandStepTimeoutMs({
          budget: input.commandBudget,
          stepTimeoutMs: this.input.env.webControlTimeoutMs,
        })
      : this.input.env.webControlTimeoutMs;
    const startedAtMs = Date.now();
    let workspaceReadElapsedMs = 0;
    let runtimeStoreEnsureElapsedMs = 0;
    let preloadedWorkspaceRead: HostedWorkspaceReadResponse | undefined;
    if (input.preloaded?.workspaceRead !== undefined) {
      try {
        preloadedWorkspaceRead = parseHostedWorkspaceReadResponse(input.preloaded.workspaceRead);
      } catch {
        // Malformed optional preloaded workspace data falls back to the standalone Web GET.
        preloadedWorkspaceRead = undefined;
      }
    }
    const preloadedRuntimeCryptoContext = input.preloaded?.runtimeCryptoContext;
    const configSource: StringEnvSource = {
      ...toStringEnvSource(this.input.runnerRuntimeEnvSource),
      HOSTED_EXECUTION_ALLOWED_RUNNER_SECRET_KEYS:
        this.input.env.allowedRunnerSecretKeys ?? undefined,
    };
    const workspace = preloadedWorkspaceRead
      ? Promise.resolve(preloadedWorkspaceRead)
      : this.input.readHostedWorkspaceFromWeb(input.input.userId, { timeoutMs })
          .finally(() => { workspaceReadElapsedMs = Date.now() - startedAtMs; });
    const loadStores = () => {
      const storeStartedAt = Date.now();
      return this.input.loadRunnerStores(input.input.userId, {
        ...(preloadedRuntimeCryptoContext !== undefined ? { runtimeCryptoContext: preloadedRuntimeCryptoContext } : {}),
        webControlTimeoutMs: timeoutMs,
      }).finally(() => { runtimeStoreEnsureElapsedMs = Date.now() - storeStartedAt; });
    };
    const needsSecrets = readHostedRunnerAllowedSecretKeys(configSource).size > 0;
    const [workspaceRead, stores] = await Promise.all([
      workspace,
      needsSecrets ? loadStores() : workspace.then(({ workspace }) =>
        isHostedWorkspaceSnapshotV2Ref(workspace?.snapshotRef ?? null) ? loadStores() : null),
    ]);
    this.input.assertWorkspaceBelongsToRunnerUser(workspaceRead.workspace, input.input.userId);
    if (stores && stores.userId !== input.input.userId) {
      throw new Error("Hosted runtime preparation stores belong to another user.");
    }
    const readRunnerSecrets = async () => needsSecrets && stores ? stores.readRunnerSecrets() : {};
    const runnerSecrets = input.commandBudget
      ? runRuntimeProcessingCommandStep({
          budget: input.commandBudget,
          operation: readRunnerSecrets,
          stepTimeoutMs: this.input.env.webControlTimeoutMs,
        })
      : readRunnerSecrets();
    const workspaceSnapshotPathHashSecret =
      deriveHostedWorkspaceSnapshotPathHashSecret(configSource);
    const unavailableErrors: unknown[] = [];
    const recordUnavailableError = (error: unknown): void => {
      unavailableErrors.push(error);
    };
    const preparedSnapshotRestore = runHostedWorkspaceSnapshotRestorePreparationWithinBudget({
      budget: input.commandBudget ?? null,
      onBudgetTimeout: recordUnavailableError,
      operation: async () =>
        stores ? await prepareHostedWorkspaceSnapshotRestore({
          configSource,
          crypto: stores.crypto,
          onPreparationUnavailable: recordUnavailableError,
          userId: input.input.userId,
          workspace: workspaceRead.workspace,
        }) : null,
      stepTimeoutMs: this.input.env.webControlTimeoutMs,
    }).then((result) => ({ result, unavailableErrors }));
    // Allocation can fail before prepareWithInputs awaits these promises; observe
    // rejections so they never surface as unhandled while keeping original rejections.
    void runnerSecrets.catch(() => undefined);
    void workspaceSnapshotPathHashSecret.catch(() => undefined);
    void preparedSnapshotRestore.catch(() => undefined);
    return {
      configSource,
      preparedSnapshotRestore,
      runnerSecrets,
      workspaceRead,
      workspaceReadElapsedMs,
      workspaceSnapshotPathHashSecret,
      runtimeStoreEnsureElapsedMs,
    };
  }

  async prepareWithFence(input: {
    commandBudget?: RuntimeProcessingCommandBudget;
    input: RuntimeInvocationInput;
    token: RunnerWriteFenceToken;
  }): Promise<PreparedRuntimeInvocation> {
    return this.prepareWithInputs(input, this.prepareInputs(input));
  }

  private async prepareWithInputs(
    input: Parameters<RuntimeInvocationPreparation["prepareWithFence"]>[0],
    preparationInputs: Promise<RuntimeInvocationPreparationInputs>,
    verifiedSlotBinding?: HostedStandbySlotBinding,
  ): Promise<PreparedRuntimeInvocation> {
    const preparationStartedAtMs = Date.now();
    const preparation = await preparationInputs;
    const inputsReadyAtMs = Date.now();
    if (input.commandBudget) {
      readRuntimeProcessingCommandStepTimeoutMs({
        budget: input.commandBudget,
        stepTimeoutMs: this.input.env.webControlTimeoutMs,
      });
    }
    const { workspaceRead, workspaceReadElapsedMs, runtimeStoreEnsureElapsedMs } = preparation;
    const workspaceVersion = workspaceRead.workspace?.version ?? "0";
    const { platformAiUsageAllowed, assistantExecutionBlocked, invocationProcessingMode } =
      resolveInvocationAdmission(workspaceRead, input.input);
    const admissionFinishedAtMs = Date.now();
    const token = await this.input.bindInvocation({
      platformAiUsageAllowed,
      processingMode: invocationProcessingMode,
      token: input.token,
      workspaceVersion,
    });
    const fenceBoundAtMs = Date.now();
    const workspaceRunnerInvocation = await this.prepareWorkspaceRunnerInvocation({
      voiceCallId: input.input.voiceCallId,
      configSource: preparation.configSource,
      ...(workspaceRead.customConnections === undefined
        ? {}
        : { customConnections: workspaceRead.customConnections }),
      preparedSnapshotRestore: preparation.preparedSnapshotRestore,
      runnerSecrets: preparation.runnerSecrets,
      workspaceSnapshotPathHashSecret: preparation.workspaceSnapshotPathHashSecret,
      verifiedSlotBinding,
      commandBudget: input.commandBudget,
      hostedAssistantPriorityUntil: workspaceRead.hostedAssistantPriorityUntil,
      hostedAssistantModelOverride:
        workspaceRead.hostedAssistantModelOverride ?? null,
      hostedAssistantReasoningEffortOverride:
        workspaceRead.hostedAssistantReasoningEffortOverride ?? null,
      hostedAssistantSubagentModelOverridesAllowed:
        workspaceRead.hostedAssistantSubagentModelOverridesAllowed === true,
      assistantExecutionBlocked,
      processingMode: invocationProcessingMode,
      token,
      userId: input.input.userId,
      workspace: workspaceRead.workspace,
      workspaceVersion,
    });
    const preparedAtMs = Date.now();

    return {
      platformAiUsageAllowed: platformAiUsageAllowed !== false,
      input: {
        ...input.input,
        orchestration: {
          ...(input.input.orchestration ?? {}),
          runtimeInvocationPreparationElapsedMs:
            Math.max(0, preparedAtMs - preparationStartedAtMs),
          runtimeInvocationInputsWaitElapsedMs:
            Math.max(0, inputsReadyAtMs - preparationStartedAtMs),
          runtimeInvocationAdmissionElapsedMs:
            Math.max(0, admissionFinishedAtMs - inputsReadyAtMs),
          runtimeInvocationFenceBindElapsedMs:
            Math.max(0, fenceBoundAtMs - admissionFinishedAtMs),
          runtimeInvocationJobPrepareElapsedMs:
            Math.max(0, preparedAtMs - fenceBoundAtMs),
          runtimeStoreEnsureElapsedMs,
          workspaceReadElapsedMs,
        },
      },
      ...workspaceRunnerInvocation,
      token,
      workspaceCheckpointedAt:
        workspaceRead.workspace?.checkpointedAt ?? null,
      workspaceVersion,
    };
  }

  private async prepareWorkspaceRunnerInvocation(input: {
    voiceCallId?: string;
    assistantExecutionBlocked: boolean;
    commandBudget?: RuntimeProcessingCommandBudget;
    configSource: StringEnvSource;
    customConnections?: HostedWorkspaceReadResponse["customConnections"];
    hostedAssistantPriorityUntil?: string;
    hostedAssistantModelOverride: HostedAssistantModelOverride | null;
    hostedAssistantReasoningEffortOverride:
      HostedAssistantReasoningEffortOverride | null;
    hostedAssistantSubagentModelOverridesAllowed: boolean;
    preparedSnapshotRestore: RuntimeInvocationPreparationInputs["preparedSnapshotRestore"];
    processingMode?: HostedWorkspaceInvocationProcessingMode | null;
    runnerSecrets: RuntimeInvocationPreparationInputs["runnerSecrets"];
    verifiedSlotBinding?: HostedStandbySlotBinding;
    token: RunnerWriteFenceToken;
    userId: string;
    workspace: HostedWorkspaceState | null;
    workspaceSnapshotPathHashSecret: RuntimeInvocationPreparationInputs["workspaceSnapshotPathHashSecret"];
    workspaceVersion: string;
  }): Promise<{
    job: HostedExecutionWorkspaceInvocationJobInput;
    runnerContainerName: string;
  }> {
    if (!this.input.runnerContainerNamespace) {
      throw new Error("Native hosted execution requires a RunnerContainer binding.");
    }

    const forwardedEnv = buildHostedRunnerContainerEnv(
      this.input.runnerRuntimeEnvSource,
    );
    forwardedEnv[HOSTED_RUNTIME_SUBAGENT_MODEL_OVERRIDES_ALLOWED_ENV] =
      input.hostedAssistantSubagentModelOverridesAllowed ? "1" : "0";
    if (input.hostedAssistantModelOverride !== null) {
      forwardedEnv.HOSTED_ASSISTANT_MODEL = input.hostedAssistantModelOverride;
    }
    if (input.hostedAssistantReasoningEffortOverride !== null) {
      forwardedEnv.HOSTED_ASSISTANT_REASONING_EFFORT =
        input.hostedAssistantReasoningEffortOverride;
    }
    const { configSource } = input;
    // Worker-only allowlist: only the per-member boolean reaches the runner.
    if (configSource.MURPH_NATIVE_SLEEP_CARD_MEMBER_IDS
      ?.split(",").some((memberId) => memberId.trim() === input.userId)) {
      forwardedEnv[MURPH_NATIVE_SLEEP_CARD_ENABLED_ENV] = "1";
    }
    const [runnerSecrets, workspaceSnapshotPathHashSecret, snapshotRestoreOutcome, runnerContainerName] =
      await Promise.all([
        input.runnerSecrets,
        input.workspaceSnapshotPathHashSecret,
        input.preparedSnapshotRestore,
        this.resolveInvocationRunnerContainerName({
          verifiedSlotBinding: input.verifiedSlotBinding,
          commandBudget: input.commandBudget ?? null,
          runnerContainerName: input.token.runnerContainerName,
          userId: input.userId,
        }),
      ]);
    for (const error of snapshotRestoreOutcome.unavailableErrors) {
      emitHostedExecutionStructuredLog({
        component: "runner",
        details: {
          runtimeSnapshotRestorePreparationFailureCode:
            deriveHostedExecutionErrorCode(error),
          workspaceAttemptId: input.token.attemptId,
          workspaceVersion: input.workspaceVersion,
        },
        level: "warn",
        message: "Hosted workspace snapshot restore preparation unavailable.",
        phase: "wake.running",
        userId: input.userId,
      });
    }
    const preparedSnapshotRestore = snapshotRestoreOutcome.result;
    for (const envKey of HOSTED_RUNNER_NATIVE_PROVIDER_EGRESS_ENV) {
      if (forwardedEnv[envKey]) forwardedEnv[envKey] = HOSTED_CLOUDFLARE_INJECTED_CREDENTIAL;
    }
    const runtimeConfig = buildHostedRunnerJobRuntimeConfig({
      configSource,
      forwardedEnv,
      providerEgressCredentials: {
        workersAiTranscribe: HOSTED_CLOUDFLARE_INJECTED_CREDENTIAL,
      },
      rewritePlatformUrlsForContainer: true,
      runnerSecrets,
    });
    const userEnv = runtimeConfig.userEnv ?? {};
    const job: HostedExecutionWorkspaceInvocationJobInput = {
      ...(input.customConnections === undefined
        ? {}
        : { customConnections: input.customConnections }),
      ...(workspaceSnapshotPathHashSecret
        ? {
            diagnostics: {
              workspaceSnapshotPathHashSecret,
            },
          }
        : {}),
      kind: HOSTED_EXECUTION_WORKSPACE_INVOCATION_JOB_KIND,
      ...(preparedSnapshotRestore ? { preparedSnapshotRestore } : {}),
      request: {
        voiceCallId: input.voiceCallId,
        hostedAssistantPriorityUntil: input.hostedAssistantPriorityUntil,
        ...(input.assistantExecutionBlocked
          ? { assistantExecutionBlocked: true as const }
          : {}),
        attemptId: input.token.attemptId,
        runnerIdleTtlMs: this.input.env.runnerIdleTtlMs,
        leaseGeneration: input.token.generation,
        ...(input.processingMode
          ? { processingMode: input.processingMode }
          : {}),
        userId: input.userId,
        workspace: input.workspace,
        workspaceVersion: input.workspaceVersion,
      },
      runtime: runtimeConfig,
    };

    emitHostedExecutionStructuredLog({
      component: "runner",
      details: {
        assistantExecutionBlocked: input.assistantExecutionBlocked,
        forwardedEnvKeyCount: Object.keys(forwardedEnv).length,
        hostedAssistantProviderConfigured:
          typeof forwardedEnv.HOSTED_ASSISTANT_PROVIDER === "string"
          && forwardedEnv.HOSTED_ASSISTANT_PROVIDER.length > 0,
        hostedAssistantOpenAiConfigured:
          isHostedRunnerOpenAiProvider(forwardedEnv.HOSTED_ASSISTANT_PROVIDER),
        modelCredentialConfigured:
          hasHostedRunnerModelCredential({
            forwardedEnv,
            userEnv,
          }),
        preparedSnapshotRestorePresent: preparedSnapshotRestore !== null,
        processingMode: nullableRunnerValue(input.processingMode),
        runnerContainerWorkerVersionPresent: runnerContainerName !== input.userId,
        workspaceAttemptId: input.token.attemptId,
        workspaceWriteFenceGeneration: input.token.generation,
        workspaceVersion: input.workspaceVersion,
      },
      message: "Hosted runner prepared workspace invocation.",
      phase: "wake.running",
      userId: input.userId,
    });

    return {
      job,
      runnerContainerName,
    };
  }

  private async resolveInvocationRunnerContainerName(input: {
    verifiedSlotBinding?: HostedStandbySlotBinding;
    commandBudget: RuntimeProcessingCommandBudget | null;
    runnerContainerName: string | null;
    userId: string;
  }): Promise<string> {
    if (
      typeof input.runnerContainerName === "string"
      && isHostedRunnerTargetName(input.runnerContainerName)
    ) {
      const runnerContainerName = input.runnerContainerName;
      const namespace = this.input.runnerContainerNamespace;
      if (!namespace) {
        throw new Error("Hosted standby invocation binding is unavailable.");
      }
      const readBinding = async () =>
        await requireHostedRunnerSlotLifecycle(namespace.getByName(runnerContainerName)).readStandbySlotBinding();
      // Allocation or retained-slot resolution already checked this binding.
      // Reuse that request-local receipt; direct starts without one still read it.
      // The container independently authorizes its live binding at launch.
      const binding = input.verifiedSlotBinding ?? (input.commandBudget
        ? await runRuntimeProcessingCommandStep({
            budget: input.commandBudget,
            operation: readBinding,
            stepTimeoutMs: this.input.env.webControlTimeoutMs,
          })
        : await readBinding());
      if (
        !hostedRunnerSlotBindingMatchesTarget(binding, runnerContainerName)
        || binding.state !== "bound"
        || binding.userId !== input.userId
        || !isHostedStandbyClaimId(binding.claimId)
        || !isSupportedHostedRunnerRelease(this.input.runnerRuntimeEnvSource, binding.releaseId)
      ) {
        throw new Error("Hosted standby slot binding did not match the runtime invocation user.");
      }
      return binding.slotName;
    }

    const runnerContainerIdentity = readHostedRunnerContainerIdentity({
      containerName: input.runnerContainerName,
      source: this.input.runnerRuntimeEnvSource,
    });
    if (!runnerContainerIdentity || runnerContainerIdentity.userId !== input.userId) {
      throw new Error("Hosted runner container identity did not match the runtime invocation user.");
    }
    return runnerContainerIdentity.runnerContainerName;
  }

}

function nullableRunnerValue<T>(value: T | undefined): T | null {
  return value ?? null;
}

function isDueHostedAssistantDeliveryWake(
  workspace: HostedWorkspaceState | null,
  nowMs: number,
): boolean {
  if (
    workspace?.nextWakeReason !== HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON
    || typeof workspace.nextWakeAt !== "string"
  ) {
    return false;
  }
  const nextWakeAtMs = Date.parse(workspace.nextWakeAt);
  return Number.isFinite(nextWakeAtMs) && nextWakeAtMs <= nowMs;
}

// Budget-aware wrapper for `prepareHostedWorkspaceSnapshotRestore`. A
// control-plane stall that exceeds the per-command budget must not clear the
// runner write fence: warm-clean checkpoint markers can restore without R2
// access, key unwrap, or a prepared URL. The fenced cold path still fails
// closed because it re-attempts the same reads under the fence. Runner-secret
// preparation intentionally stays fatal — the container cannot start without
// it — so this wrapper is snapshot-prep specific.
export async function runHostedWorkspaceSnapshotRestorePreparationWithinBudget(input: {
  budget: RuntimeProcessingCommandBudget | null;
  onBudgetTimeout: (error: unknown) => void;
  operation: () => Promise<HostedWorkspaceSnapshotPreparedRestore | null>;
  stepTimeoutMs: number;
}): Promise<HostedWorkspaceSnapshotPreparedRestore | null> {
  if (!input.budget) {
    return await input.operation();
  }
  try {
    return await runRuntimeProcessingCommandStep({
      budget: input.budget,
      operation: input.operation,
      stepTimeoutMs: input.stepTimeoutMs,
    });
  } catch (error) {
    if (isRuntimeProcessingCommandBudgetTimeout(error)) {
      input.onBudgetTimeout(error);
      return null;
    }
    throw error;
  }
}

export async function deriveHostedWorkspaceSnapshotPathHashSecret(
  source: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const rawSecret = normalizeHostedRunnerStringEnvValue(
    source.HOSTED_LOG_FINGERPRINT_SECRET,
  );
  if (!rawSecret) {
    return null;
  }

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      WORKSPACE_SNAPSHOT_PATH_HASH_SECRET_TEXT_ENCODER.encode(rawSecret),
      { hash: "SHA-256", name: "HMAC" },
      false,
      ["sign"],
    );
    const signature = new Uint8Array(await crypto.subtle.sign(
      "HMAC",
      key,
      WORKSPACE_SNAPSHOT_PATH_HASH_SECRET_TEXT_ENCODER.encode(
        WORKSPACE_SNAPSHOT_PATH_HASH_SECRET_CONTEXT,
      ),
    ));
    return Array.from(signature)
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}

export function normalizeHostedRunnerStringEnvValue(value: string | undefined): string | null {
  const normalized = value?.trim() ?? "";
  return normalized.length > 0 ? normalized : null;
}

function resolveInvocationAdmission(
  workspaceRead: HostedWorkspaceReadResponse,
  runtimeInput: RuntimeInvocationInput,
) {
  let platformAiUsageAllowed: boolean | null = null;
  let assistantExecutionBlocked = runtimeInput.assistantExecutionBlocked === true;
  let invocationProcessingMode = runtimeInput.processingMode ?? null;
  if (workspaceRead.platformAiUsageAllowed === false) {
    // A payloadless direct wake can win the race with Temporal's usage-block
    // reconciliation. Keep that expected product block out of transport
    // failure state and keep restored assistant work out of provider-failure
    // handling. A due delivery-only wake must retain the default assistant
    // phase because that phase owns outbox delivery, while the bound fence
    // still rejects every metered provider egress if one is reached
    // unexpectedly. Other default work remains narrowed to system-mailbox
    // processing, and explicit retention-only work can proceed without a
    // model call.
    platformAiUsageAllowed = false;
    const isDefaultDeliveryOnlyWake =
      (invocationProcessingMode ?? "default") === "default"
      && isDueHostedAssistantDeliveryWake(
        workspaceRead.workspace,
        Date.now(),
      );
    assistantExecutionBlocked = !isDefaultDeliveryOnlyWake;
    if (
      !isDefaultDeliveryOnlyWake
      && (invocationProcessingMode ?? "default") === "default"
    ) {
      invocationProcessingMode = "system_mailbox";
    }
  }
  return { platformAiUsageAllowed, assistantExecutionBlocked, invocationProcessingMode };
}

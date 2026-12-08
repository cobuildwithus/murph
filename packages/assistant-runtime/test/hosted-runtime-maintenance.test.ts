import { snapshotHostedWorkspaceFixture, restoreHostedWorkspaceFixture } from "./hosted-workspace-snapshot-fixture.ts";
import assert from "node:assert/strict";

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HOSTED_RUNTIME_LOG_REQUEST_MAX_ENTRIES,
  type HostedRuntimeLogRequest,
} from "@murphai/hosted-execution/runtime-control";
import { parseHostedRuntimeLogRequest } from "@murphai/hosted-execution/parsers";
import { SqliteDeviceSyncStore } from "@murphai/device-syncd/service";
import { sanitizeHostedExecutionStructuredLogDetails } from "@murphai/hosted-execution";
import { DEVICE_SYNC_DB_RELATIVE_PATH } from "@murphai/runtime-state/node/runtime-paths";

import {
  createHostedAssistantChannelTypingDependencies,
  startHostedLinqInputTyping,
} from "../src/hosted-runtime/channel-activity.ts";

const mocks = vi.hoisted(() => ({
  closeHostedRuntimeDeviceSyncService: vi.fn(),
  createConfiguredDeviceSyncProvidersFromConfigs: vi.fn(),
  createDeviceSyncRegistry: vi.fn(),
  createHostedAssistantInputSource: vi.fn(),
  createHostedRuntimeDeviceSyncService: vi.fn(),
  createIntegratedInboxServices: vi.fn(),
  createIntegratedVaultServices: vi.fn(),
  detectWearableStorageMigrationCandidates: vi.fn(),
  emitHostedExecutionStructuredLog: vi.fn(),
  fetchCompleteHostedDeviceSyncRuntimeSnapshot: vi.fn(),
  hydrateHostedDeviceSyncControlPlaneState: vi.fn(),
  applyHostedPendingDirtyDeviceSyncStateForWake: vi.fn(),
  initInboxRuntime: vi.fn(),
  persistHostedRuntimeStateAtCanonicalBoundary: vi.fn(),
  readConfiguredJunctionDeviceSyncProviderConfig: vi.fn(),
  readHostedAssistantRuntimeState: vi.fn(),
  requireHostedRuntimeDeviceSyncStore: vi.fn(),
  reconcileHostedDeviceSyncControlPlaneState: vi.fn(),
  resolveHostedDeviceSyncSchedulerAccountId: vi.fn(),
  resolveHostedDeviceSyncWakeLocalAccountId: vi.fn(),
  resolveHostedDeviceSyncWakeRecovery: vi.fn(),
  runAssistantAutomationPass: vi.fn(),
  selectHostedAssistantInputIds: vi.fn(),
  pruneWearableDenseRawTimeseries: vi.fn(),
  promoteHostedCompletedDirtyPayloadAcks: vi.fn(),
  syncHostedDeviceSyncControlPlaneState: vi.fn(),
}));

vi.mock("@murphai/device-syncd/config", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@murphai/device-syncd/config")
  >();
  return {
    ...actual,
    createConfiguredDeviceSyncProvidersFromConfigs:
      mocks.createConfiguredDeviceSyncProvidersFromConfigs,
    readConfiguredJunctionDeviceSyncProviderConfig:
      mocks.readConfiguredJunctionDeviceSyncProviderConfig,
  };
});

vi.mock("@murphai/device-syncd/registry", () => ({
  createDeviceSyncRegistry: mocks.createDeviceSyncRegistry,
}));

vi.mock("../src/device-sync-service.ts", () => ({
  closeHostedRuntimeDeviceSyncService: mocks.closeHostedRuntimeDeviceSyncService,
  createHostedRuntimeDeviceSyncService: mocks.createHostedRuntimeDeviceSyncService,
  requireHostedRuntimeDeviceSyncStore: mocks.requireHostedRuntimeDeviceSyncStore,
}));

vi.mock("@murphai/assistant-engine", async () => ({
  // The real finite reason list, so the row builder is tested against its owner.
  ASSISTANT_INPUT_EXACT_LOOKUP_EXCLUSION_REASONS: (await vi.importActual<
    typeof import("@murphai/assistant-engine/assistant-automation")
  >("@murphai/assistant-engine/assistant-automation")).ASSISTANT_INPUT_EXACT_LOOKUP_EXCLUSION_REASONS,
  DEFAULT_ASSISTANT_AUTOMATION_SCAN_LIMIT: 50,
  HOSTED_ASSISTANT_CONTEXT_DIAGNOSTICS_SCHEMA:
    "murph.assistant-context-diagnostics.v1",
  HOSTED_ASSISTANT_CONTEXT_DIAGNOSTICS_TYPE: "assistant.context.diagnostics",
  HOSTED_ASSISTANT_PERSISTENCE_TIMING_FIELDS: (await vi.importActual<
    typeof import("@murphai/assistant-engine/assistant-runtime")
  >("@murphai/assistant-engine/assistant-runtime")).HOSTED_ASSISTANT_PERSISTENCE_TIMING_FIELDS,
  HOSTED_ASSISTANT_TURN_TIMING_SCHEMA: "murph.assistant-turn-timing.v1",
  HOSTED_ASSISTANT_TURN_TIMING_TYPE: "assistant.turn.timing",
  runAssistantAutomationPass: mocks.runAssistantAutomationPass,
  stampAssistantProviderStartCriticalPath: (
    context: Record<string, number> | null | undefined,
    boundary: string,
  ) => context ? { ...context, [boundary]: 0 } : null,
}));

vi.mock("@murphai/inbox-services", () => ({
  createIntegratedInboxServices: mocks.createIntegratedInboxServices,
}));

vi.mock("@murphai/vault-usecases/vault-services", () => ({
  createIntegratedVaultServices: mocks.createIntegratedVaultServices,
}));

vi.mock("@murphai/core", () => ({
  detectWearableStorageMigrationCandidates:
    mocks.detectWearableStorageMigrationCandidates,
  persistHostedRuntimeStateAtCanonicalBoundary:
    mocks.persistHostedRuntimeStateAtCanonicalBoundary,
  pruneWearableDenseRawTimeseries: mocks.pruneWearableDenseRawTimeseries,
}));

vi.mock("../src/hosted-device-sync-runtime.ts", () => ({
  applyHostedPendingDirtyDeviceSyncStateForWake:
    mocks.applyHostedPendingDirtyDeviceSyncStateForWake,
  fetchCompleteHostedDeviceSyncRuntimeSnapshot:
    mocks.fetchCompleteHostedDeviceSyncRuntimeSnapshot,
  hydrateHostedDeviceSyncControlPlaneState:
    mocks.hydrateHostedDeviceSyncControlPlaneState,
  isHostedDeviceSyncCompletionFenceWake: (wake: {
    hint?: { jobs?: unknown[]; reason?: string | null };
    kind: string;
  }) => wake.kind === "device-sync.wake"
    && wake.hint?.reason === "retained_completion_fence"
    && (wake.hint.jobs?.length ?? 0) === 0,
  promoteHostedCompletedDirtyPayloadAcks:
    mocks.promoteHostedCompletedDirtyPayloadAcks,
  reconcileHostedDeviceSyncControlPlaneState:
    mocks.reconcileHostedDeviceSyncControlPlaneState,
  resolveHostedDeviceSyncSchedulerAccountId:
    mocks.resolveHostedDeviceSyncSchedulerAccountId,
  resolveHostedDeviceSyncWakeLocalAccountId:
    mocks.resolveHostedDeviceSyncWakeLocalAccountId,
  resolveHostedDeviceSyncWakeRecovery:
    mocks.resolveHostedDeviceSyncWakeRecovery,
  syncHostedDeviceSyncControlPlaneState: mocks.syncHostedDeviceSyncControlPlaneState,
}));

vi.mock("../src/hosted-runtime/context.ts", () => ({
  readHostedAssistantRuntimeState: mocks.readHostedAssistantRuntimeState,
}));

vi.mock("../src/hosted-runtime/turn-input.ts", () => ({
  createHostedAssistantInputSource: mocks.createHostedAssistantInputSource,
  selectHostedAssistantInputIds: mocks.selectHostedAssistantInputIds,
}));

vi.mock("@murphai/hosted-execution", async () => {
  const actual = await vi.importActual<typeof import("@murphai/hosted-execution")>(
    "@murphai/hosted-execution",
  );
  return {
    ...actual,
    emitHostedExecutionStructuredLog: mocks.emitHostedExecutionStructuredLog,
  };
});

import {
  runHostedAssistantAutomation,
  runHostedAssistantAutomationLane,
} from "../src/hosted-runtime/maintenance.ts";
import {
  buildHostedDeviceSyncFailureJobLineage,
  buildHostedDeviceSyncPassLineageDiagnostics,
  runHostedDeviceSyncPass,
  runHostedDeviceSyncWakeLane,
} from "../src/hosted-runtime/device-sync-maintenance.ts";
import { resolveHostedDeviceSyncNextWakeAt } from "../src/hosted-runtime/device-sync-wake-projection.ts";
import {
  drainHostedRuntimeLogWritesBestEffort,
} from "../src/hosted-runtime/runtime-logs.ts";
import {
  createHostedBackgroundMaintenanceCancellation,
} from "../src/hosted-runtime/background-maintenance-cancellation.ts";
import {
  HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT,
} from "../src/hosted-device-sync-limits.ts";
import { HOSTED_DEVICE_SYNC_PASS_TIMEOUT_MS } from "../src/hosted-runtime/device-sync-maintenance-limits.ts";
import {
  readHostedSystemMailboxState,
} from "../src/hosted-runtime/system-mailbox-state.ts";

function createMaintenanceDeviceSyncPortStub() {
  return {
    ackDirtyStateProcessed: vi.fn(),
    applyUpdates: vi.fn(),
    createConnectLink: vi.fn(),
    fetchDirtyStates: vi.fn(async () => ({
      hasMore: false,
      items: [],
      nextWakeAt: null,
      userId: "member_123",
    })),
    fetchSnapshot: vi.fn(),
  };
}

async function withHostedMaintenanceNow<T>(
  now: string,
  callback: () => Promise<T>,
): Promise<T> {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date(now));
    return await callback();
  } finally {
    vi.useRealTimers();
  }
}

async function flushHostedRuntimeLogMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve();
  }
}

type InboxServices = import("@murphai/inbox-services").InboxServices;
type RunAssistantAutomationPassInput = Parameters<
  typeof import("@murphai/assistant-engine").runAssistantAutomationPass
>[0];
type AssistantAutomationOperationScope =
  import("@murphai/assistant-engine").AssistantAutomationOperationScope;
type HostedTimerRuntime = Parameters<typeof runHostedAssistantAutomationLane>[0]["runtime"];

const DEVICE_SYNC_CONFIG = {
  providerConfigs: { junction: { environment: "sandbox", region: "us" } },
  publicBaseUrl: "https://device-sync.example.test",
  secret: "secret_123",
} as const;
let maintenanceVaultRoot: string;
const DENSE_RAW_RETENTION_MAILBOX_DEDUPE_KEY = "device-sync.wake:dense-raw-retention";

async function readDenseRawRetentionMailboxItem(vaultRoot = maintenanceVaultRoot) {
  const state = await readHostedSystemMailboxState(vaultRoot);
  return state.pending.find((item) =>
    item.mailboxDedupeKey === DENSE_RAW_RETENTION_MAILBOX_DEDUPE_KEY
    && item.status === "pending"
  ) ?? null;
}

async function expectDenseRawRetentionMailboxWakeAt(
  nextWakeAt: string | null,
  vaultRoot = maintenanceVaultRoot,
): Promise<void> {
  const item = await readDenseRawRetentionMailboxItem(vaultRoot);
  if (!nextWakeAt) {
    assert.equal(item, null);
    return;
  }

  assert.ok(item);
  assert.equal(item.nextAttemptAt, nextWakeAt);
  assert.equal(item.routeAction, "run-device-sync-wake");
  if (item.wake.kind !== "device-sync.wake") {
    assert.fail(`expected device-sync.wake, got ${item.wake.kind}`);
  }
  assert.equal(item.wake.reason, "reconcile_due");
}

function createHostedAutomationRuntime(input: {
  deviceSync?: HostedTimerRuntime["resolvedConfig"]["deviceSync"];
  platform?: Partial<HostedTimerRuntime["platform"]>;
} = {}): HostedTimerRuntime {
  return {
    commitTimeoutMs: 45_000,
    forwardedEnv: {},
    platform: {
      artifactStore: {
        get: vi.fn(async () => null),
        put: vi.fn(async () => undefined),
      },
      effectsPort: {
        readRawEmailMessage: vi.fn(async () => null),
        sendEmail: vi.fn(async () => undefined),
      },
      ...input.platform,
    },
    platformEnv: {},
    resolvedConfig: {
      channelCapabilities: {
        emailSendReady: false,
        telegramBotConfigured: false,
      },
      deviceSync: input.deviceSync ?? null,
    },
  };
}

afterEach(async () => {
  await rm(maintenanceVaultRoot, { force: true, recursive: true });
});

beforeEach(async () => {
  vi.resetAllMocks();
  maintenanceVaultRoot = await mkdtemp(path.join(tmpdir(), "maintenance-vault-"));
  mocks.closeHostedRuntimeDeviceSyncService.mockImplementation((service: { close?: () => void }) => {
    service.close?.();
  });
  mocks.fetchCompleteHostedDeviceSyncRuntimeSnapshot.mockImplementation(async (input: {
    deviceSyncPort: ReturnType<typeof createMaintenanceDeviceSyncPortStub>;
    signal: AbortSignal | null;
  }) => input.deviceSyncPort.fetchSnapshot({
    includeCredentialMaterial: true,
    signal: input.signal,
  }));
  mocks.initInboxRuntime.mockResolvedValue({
    configPath: ".runtime/operations/inbox/config.json",
    createdPaths: [],
    databasePath: ".runtime/projections/inboxd.sqlite",
    rebuiltCaptures: 0,
    runtimeDirectory: ".runtime/operations/inbox",
    vault: maintenanceVaultRoot,
  });
  mocks.createIntegratedInboxServices.mockReturnValue({
    init: mocks.initInboxRuntime,
  });
  mocks.createHostedAssistantInputSource.mockImplementation((input) => ({
    listInputCandidates: vi.fn(async (query) => ({
      inputs: [],
      nextCursor: query.afterCursor ?? null,
    })),
    listNewConversationInputs: vi.fn(async (query) => ({
      inputs: [],
      nextCursor: query.afterCursor ?? null,
    })),
    readObservedInputIds: vi.fn(() => [
      ...new Set([
        ...(input.initialPendingInputIds ?? []),
        ...(input.selectedInputIds ?? []),
      ]),
    ]),
    readSelectedInputIds: vi.fn(() => [...(input.selectedInputIds ?? [])]),
    refresh: vi.fn(async () => ({
      progressed: false,
      reason: "no_new_input",
    })),
  }));
  mocks.selectHostedAssistantInputIds.mockImplementation(async (input) => {
    if (input.mode === "foreground") {
      const freshInputIds = [...new Set(input.freshAssistantInputIds ?? [])];
      return {
        freshInputIds,
        inputIds: freshInputIds,
        mode: "foreground",
        pendingInputIds: [],
      };
    }
    return {
      inputIds: [],
      mode: "background",
      pendingInputIds: [],
    };
  });
  mocks.createIntegratedVaultServices.mockReturnValue(Symbol("vault-services"));
  mocks.readHostedAssistantRuntimeState.mockResolvedValue({
    assistantActiveProfileId: null,
    assistantActiveProfileManagedBy: null,
    assistantActiveProfileReady: false,
    assistantConfigInvalid: false,
    assistantConfigPresent: true,
    assistantConfigStatus: "saved",
    assistantConfigured: true,
    assistantProvider: "codex-cli",
  });
  mocks.runAssistantAutomationPass.mockResolvedValue({
    nextWakeAt: "2026-04-08T01:00:00.000Z",
    progressed: false,
  });
  mocks.detectWearableStorageMigrationCandidates.mockResolvedValue({
    denseProviderRawTimeseriesCount: 0,
    denseProviderSampleShardCount: 0,
    hasWork: false,
    legacyCanonicalArtifactCount: 0,
    legacyReceiptPayloadCount: 0,
    retentionEligibleDenseProviderRawTimeseriesBytes: 0,
    retentionEligibleDenseProviderRawTimeseriesCount: 0,
    suspectedBytes: 0,
  });
  mocks.pruneWearableDenseRawTimeseries.mockResolvedValue({
    bytesAfter: 0,
    bytesBefore: 0,
    bytesFreed: 0,
    compactedReceiptCount: 0,
    denseRawBytesAfter: 0,
    denseRawBytesBefore: 0,
    denseRawBytesFreed: 0,
    hasMore: false,
    mutated: false,
    skippedCount: 0,
    tombstonedCanonicalArtifactCount: 0,
    tombstonedDenseRawArtifactCount: 0,
    touchedPaths: [],
  });
  mocks.createConfiguredDeviceSyncProvidersFromConfigs.mockReturnValue(["oura"]);
  mocks.readConfiguredJunctionDeviceSyncProviderConfig.mockReturnValue(null);
  mocks.createDeviceSyncRegistry.mockReturnValue({
    list: () => ["oura"],
  });
  mocks.requireHostedRuntimeDeviceSyncStore.mockReturnValue({
    readNextJobWakeAtForAccount: () => null,
  });
  mocks.resolveHostedDeviceSyncWakeRecovery.mockReturnValue(null);
  mocks.resolveHostedDeviceSyncSchedulerAccountId.mockReturnValue("local_scheduled_account");
  mocks.resolveHostedDeviceSyncWakeLocalAccountId.mockReturnValue("local_scheduled_account");
  mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValue({
    hostedToLocalAccountIds: new Map(),
    localToHostedAccountIds: new Map(),
    observedTokenVersions: new Map(),
    pendingDirtyAcks: [],
    pendingDirtyPayloadJobs: [],
    snapshot: null,
  });
  mocks.reconcileHostedDeviceSyncControlPlaneState.mockResolvedValue(true);
});

describe("runHostedAssistantAutomation", () => {
  it("persists safe raw reply failure messages and structured failure context", async () => {
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      input.onEvent?.({
        errorCode: "ASSISTANT_CODEX_FAILED",
        failureContext: {
          codexAbortRequested: false,
          codexDiagnosticsPresent: true,
          codexErrorInfoPresent: true,
          codexErrorInfo: "internalServerError",
          codexErrorHttpStatusCode: 503,
          codexExitCode: 1,
          codexExitSignal: "SIGKILL",
          codexLifecycleStage: "turn_running",
          codexLiveTurnOpen: true,
          codexPendingRpcCount: 1,
          codexPendingRpcMethod: "turn/start",
          codexProcessGroupPresent: true,
          codexProcessLifetimeMs: 2041,
          codexProviderRequestStarted: true,
          codexShutdownRequested: false,
          codexTerminationSignalSent: null,
          retryable: false,
        },
        safeDetails: "assistant provider failed (ASSISTANT_CODEX_FAILED)",
        safeErrorMessage:
          "Codex app-server failed. connection refused by local bridge.",
        type: "input.reply-failed",
      });
      return {
        nextWakeAt: null,
        progressed: true,
      };
    });

    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_failure_log",
      {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      {
        eventId: "evt_failure_log",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
    );

    expect(result.redactedLogEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: "Hosted assistant automation event: input.reply-failed.",
          redacted: expect.objectContaining({
            errorCode: "ASSISTANT_CODEX_FAILED",
            failureCodexAbortRequested: false,
            failureCodexDiagnosticsPresent: true,
            failureCodexErrorInfoPresent: true,
            failureCodexErrorInfo: "internalServerError",
            failureCodexErrorHttpStatusCode: 503,
            failureCodexExitCode: 1,
            failureCodexExitSignal: "SIGKILL",
            failureCodexLifecycleStage: "turn_running",
            failureCodexLiveTurnOpen: true,
            failureCodexPendingRpcCount: 1,
            failureCodexPendingRpcMethod: "turn/start",
            failureCodexProcessGroupPresent: true,
            failureCodexProcessLifetimeMs: 2041,
            failureCodexProviderRequestStarted: true,
            failureCodexShutdownRequested: false,
            failureCodexTerminationSignalSent: null,
            failureFieldsPresent: true,
            failureRetryable: false,
            safeErrorLength:
              "Codex app-server failed. connection refused by local bridge.".length,
            safeErrorMessage:
              "Codex app-server failed. connection refused by local bridge.",
            safeErrorPresent: true,
            type: "input.reply-failed",
          }),
        }),
      ]),
    );
    const failureEntry = result.redactedLogEntries.find(
      (entry) => entry.redacted?.type === "input.reply-failed",
    );
    assert.ok(failureEntry);
    const parsed = parseHostedRuntimeLogRequest({
      entries: [{
        at: "2026-04-08T00:00:00.000Z",
        component: "assistant",
        eventCode: "assistant.automation_detail",
        level: failureEntry.level,
        phase: "invoke",
        redactedJson: failureEntry.redacted,
      }],
    });
    expect(sanitizeHostedExecutionStructuredLogDetails(parsed.entries[0]?.redactedJson)).toMatchObject({
      failureCodexErrorInfoPresent: true,
      failureCodexErrorInfo: "internalServerError",
      failureCodexErrorHttpStatusCode: 503,
      failureRetryable: false,
    });
  });

  it("retains safe skip categories without copying private event details", async () => {
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      input.onEvent?.({
        type: "input.reply-skipped",
        details: "private synthetic diagnostic: confidential-context",
        safeDetails: "reply_skip:unclassified",
      });
      return { nextWakeAt: null, progressed: true };
    });
    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot, "req_skip_category",
      { hosted: { memberId: "member_123", userEnvKeys: [] } },
      {
        eventId: "evt_skip_category", kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer", userId: "member_123",
      },
    );
    expect(result.redactedLogEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        redacted: expect.objectContaining({
          type: "input.reply-skipped", safeDetails: "reply_skip:unclassified",
        }),
      }),
    ]));
    expect(JSON.stringify(result.redactedLogEntries)).not.toContain("confidential-context");
  });

  it("persists reply failure events after the ordinary automation event cap", async () => {
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      for (let index = 0; index < 13; index += 1) {
        input.onEvent?.({
          safeDetails: "scan_started",
          type: "scan.started",
        });
      }
      input.onEvent?.({
        errorCode: "ASSISTANT_PROVIDER_EMPTY_RESPONSE",
        safeDetails:
          "assistant provider failed (ASSISTANT_PROVIDER_EMPTY_RESPONSE)",
        safeErrorMessage:
          "Assistant provider completed without a final response. Use finish_without_reply for an intentional no-reply turn.",
        type: "input.reply-failed",
      });
      return {
        nextWakeAt: null,
        progressed: true,
      };
    });

    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_failure_cap",
      {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      {
        eventId: "evt_failure_cap",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
    );

    expect(result.redactedLogEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: "Hosted assistant automation event: input.reply-failed.",
          redacted: expect.objectContaining({
            errorCode: "ASSISTANT_PROVIDER_EMPTY_RESPONSE",
            safeErrorMessage:
              "Assistant provider completed without a final response. Use finish_without_reply for an intentional no-reply turn.",
            type: "input.reply-failed",
          }),
        }),
      ]),
    );
  });

  it("retains the structured error code and safe summary on failed automation logs", async () => {
    const actualHostedExecution = await vi.importActual<
      typeof import("@murphai/hosted-execution")
    >("@murphai/hosted-execution");
    mocks.emitHostedExecutionStructuredLog.mockImplementation(
      actualHostedExecution.emitHostedExecutionStructuredLog,
    );
    const failure = Object.assign(
      new Error("Linq egress target does not match the runtime user's Linq route."),
      {
        code: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
        status: 403,
      },
    );
    mocks.runAssistantAutomationPass.mockRejectedValueOnce(failure);

    await expect(
      runHostedAssistantAutomation(
        maintenanceVaultRoot,
        "req_route_authority_failure",
        {
          hosted: {
            memberId: "member_123",
            userEnvKeys: [],
          },
        },
        {
          eventId: "evt_route_authority_failure",
          kind: "runtime.timer",
          occurredAt: "2026-07-13T23:19:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
      ),
    ).rejects.toBe(failure);
    mocks.emitHostedExecutionStructuredLog.mockReset();

    const attachedLogEntries = (
      failure as Error & {
        hostedAssistantAutomationRedactedLogEntries?: unknown;
      }
    ).hostedAssistantAutomationRedactedLogEntries;
    expect(attachedLogEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        level: "error",
        message: expect.stringContaining("Hosted assistant automation pass failed."),
        redacted: expect.objectContaining({
          errorCode: "authorization_error",
          errorCodeDetail: "HOSTED_LINQ_EGRESS_ROUTE_AUTHORITY_MISMATCH",
          safeErrorMessage: "Hosted execution authorization failed.",
        }),
      }),
    ]));
  });

  it.each(["h1", "cd1"])("persists %s cron delivery reconciliations after the ordinary automation log cap", async (scheme) => {
    const statuses = ["sent", "failed", "abandoned", "missing"] as const;
    const fingerprint = `${scheme}_${"a".repeat(24)}`;
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      for (let index = 0; index < 13; index += 1) {
        input.onEvent?.({ type: "cron.scan.job" });
      }
      for (const deliveryStatus of statuses) {
        input.onEvent?.({
          type: "cron.delivery.reconciled",
          details: "Synthetic private job and recipient details",
          safeDetails: "cron_delivery_reconciled",
          providerKind: "status",
          providerState: "completed",
          failureContext: {
            deliveryStatus,
            deliveryFingerprint: fingerprint,
            runOutcome: deliveryStatus === "sent" ? "delivered" : "failed",
          },
        });
      }
      return { nextWakeAt: null, progressed: true };
    });
    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_synthetic_reconciliation",
      { hosted: { memberId: "member_123", userEnvKeys: [] } },
      {
        eventId: "evt_synthetic_reconciliation",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
    );
    const rows = result.redactedLogEntries.filter(
      (entry) => entry.redacted?.type === "cron.delivery.reconciled",
    );
    expect(rows).toHaveLength(statuses.length);
    const parsed = parseHostedRuntimeLogRequest({
      entries: rows.map((entry) => ({
        at: "2026-04-08T00:00:00.000Z",
        component: "assistant",
        eventCode: "assistant.automation_detail",
        level: entry.level,
        phase: "invoke",
        redactedJson: entry.redacted,
      })),
    });
    expect(parsed.entries.map((entry) =>
      sanitizeHostedExecutionStructuredLogDetails(entry.redactedJson)
    )).toEqual(statuses.map((deliveryStatus) => expect.objectContaining({
      type: "cron.delivery.reconciled",
      failureDeliveryStatus: deliveryStatus,
      failureDeliveryFingerprint: fingerprint,
      failureRunOutcome: deliveryStatus === "sent" ? "delivered" : "failed",
    })));
    expect(JSON.stringify(rows)).not.toContain("Synthetic private");
  });

  it("persists the typed cron failure code from cron.job.completed events", async () => {
    // June 2026 quota incident: provider quota failures on scheduled
    // reminders must land queryable in hosted_runtime_log.
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      input.onEvent?.({
        failureContext: {
          automationSlug: "synthetic-daily-check",
          errorCode: "ASSISTANT_CODEX_USAGE_LIMIT",
          errorPresent: true,
          occurrenceAt: "2026-04-08T13:00:00.000Z",
          retryScheduled: true,
          routeConfigured: true,
          runStatus: "failed",
          scheduleKind: "at",
          sourceKind: "automation",
        },
        safeDetails: "cron_job_enqueue_failed",
        safeErrorMessage: "Codex app-server failed before producing a reply.",
        type: "cron.job.completed",
      });
      return {
        nextWakeAt: null,
        progressed: true,
      };
    });

    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_cron_error_code",
      {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      {
        eventId: "evt_cron_error_code",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
    );

    expect(result.redactedLogEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: "Hosted assistant automation event: cron.job.completed.",
          redacted: expect.objectContaining({
            failureErrorCode: "ASSISTANT_CODEX_USAGE_LIMIT",
            failureErrorPresent: true,
            failureAutomationSlug: "synthetic-daily-check",
            failureOccurrenceAt: "2026-04-08T13:00:00.000Z",
            failureRetryScheduled: true,
            failureRunStatus: "failed",
            failureScheduleKind: "at",
            safeDetails: "cron_job_enqueue_failed",
            safeErrorLength:
              "Codex app-server failed before producing a reply.".length,
            safeErrorMessage:
              "Codex app-server failed before producing a reply.",
            safeErrorPresent: true,
            type: "cron.job.completed",
          }),
        }),
      ]),
    );
  });

  it("preserves ordinary cron provider classification through hosted log redaction and parsing", async () => {
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      input.onEvent?.({
        type: "cron.job.completed",
        details: "synthetic private provider detail",
        safeDetails: "cron_job_enqueue_failed",
        failureContext: {
          errorCode: "ASSISTANT_CODEX_FAILED",
          runOutcome: "failed",
          retryScheduled: true,
          codexErrorInfoPresent: true,
          codexErrorInfo: "serverOverloaded",
          codexErrorHttpStatusCode: 503,
        },
      });
      return { nextWakeAt: null, progressed: true };
    });
    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_cron_provider_evidence",
      { hosted: { memberId: "member_123", userEnvKeys: [] } },
      {
        eventId: "evt_cron_provider_evidence",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
    );
    const completion = result.redactedLogEntries.find(
      (entry) => entry.redacted?.type === "cron.job.completed",
    );
    assert.ok(completion);
    const parsed = parseHostedRuntimeLogRequest({
      entries: [{
        at: "2026-04-08T00:00:00.000Z",
        component: "assistant",
        eventCode: "assistant.automation_detail",
        level: completion.level,
        phase: "invoke",
        redactedJson: completion.redacted,
      }],
    });
    const diagnostic = sanitizeHostedExecutionStructuredLogDetails(
      parsed.entries[0]?.redactedJson,
    );
    expect(diagnostic).toMatchObject({
      failureErrorCode: "ASSISTANT_CODEX_FAILED",
      failureRunOutcome: "failed",
      failureRetryScheduled: true,
      failureCodexErrorInfoPresent: true,
      failureCodexErrorInfo: "serverOverloaded",
      failureCodexErrorHttpStatusCode: 503,
    });
    expect(diagnostic).not.toHaveProperty("failureMaintenanceReplayBarrier");
    expect(JSON.stringify(result.redactedLogEntries)).not.toContain(
      "synthetic private provider detail",
    );
  });

  it("preserves maintenance failure evidence through hosted log redaction and parsing", async () => {
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      input.onEvent?.({
        type: "cron.job.completed",
        safeDetails: "cron_job_no_op",
        failureContext: {
          errorCode: "ASSISTANT_CODEX_CONNECTION_LOST",
          runOutcome: "no_op",
          retryScheduled: false,
          maintenanceReplayBarrier: "provider_admitted",
          codexErrorInfo: "serverOverloaded",
          codexErrorHttpStatusCode: 503,
        },
      });
      return { nextWakeAt: null, progressed: true };
    });
    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_maintenance_evidence",
      { hosted: { memberId: "member_123", userEnvKeys: [] } },
      {
        eventId: "evt_maintenance_evidence",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
    );
    const completion = result.redactedLogEntries.find(
      (entry) => entry.redacted?.type === "cron.job.completed",
    );
    assert.ok(completion);
    const parsed = parseHostedRuntimeLogRequest({
      entries: [{
        at: "2026-04-08T00:00:00.000Z",
        component: "assistant",
        eventCode: "assistant.automation_detail",
        level: completion.level,
        phase: "invoke",
        redactedJson: completion.redacted,
      }],
    });
    expect(parsed.entries[0]?.redactedJson).toMatchObject({
      failureErrorCode: "ASSISTANT_CODEX_CONNECTION_LOST",
      failureRunOutcome: "no_op",
      failureRetryScheduled: false,
      failureMaintenanceReplayBarrier: "provider_admitted",
      failureCodexErrorInfo: "serverOverloaded",
      failureCodexErrorHttpStatusCode: 503,
    });
  });

  it("applies the ordinary event cap to every scheduled automation slug", async () => {
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      for (let index = 0; index < 13; index += 1) {
        input.onEvent?.({
          safeDetails: "scan_started",
          type: "scan.started",
        });
      }
      input.onEvent?.({
        failureContext: {
          // The retired Personal Patterns slug no longer bypasses the cap.
          automationSlug: "personal-patterns-update",
          errorCode: "ASSISTANT_CODEX_USAGE_LIMIT",
          errorPresent: true,
          occurrenceAt: "2026-04-08T13:00:00.000Z",
          runOutcome: "failed",
          scheduleKind: "cron",
          sourceKind: "automation",
        },
        safeDetails: "cron_job_enqueue_failed",
        type: "cron.job.completed",
      });
      return {
        nextWakeAt: null,
        progressed: true,
      };
    });

    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_patterns_failure_cap",
      {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      {
        eventId: "evt_patterns_failure_cap",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
    );

    expect(result.redactedLogEntries).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          redacted: expect.objectContaining({
            type: "cron.job.completed",
          }),
        }),
      ]),
    );
  });

  it("persists metadata-only onboarding follow-up decisions", async () => {
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      input.onEvent?.({
        failureContext: {
          activeUntil: "2026-04-11T15:00:00.000Z",
          authorityGate: "initial",
          notificationDecisionKind: "skip",
          notificationDeliveryOutcomeKind: null,
          onboardingStateCreatedAt: null,
          onboardingStateReadError: null,
          onboardingStateSource: "default_missing",
          onboardingStateStatus: "open",
          onboardingStateUpdatedAt: null,
          occurrenceAt: "2026-04-09T13:30:00.000Z",
          runOutcome: "skipped",
          runReason: "notification_skip",
          scheduleKind: "dailyLocal",
        },
        safeDetails: "onboarding_followup_completed",
        type: "onboarding.followup.completed",
      });
      return {
        nextWakeAt: "2026-04-10T13:30:00.000Z",
        progressed: true,
      };
    });

    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_onboarding_followup",
      {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      {
        eventId: "evt_onboarding_followup",
        kind: "runtime.timer",
        occurredAt: "2026-04-09T13:30:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
    );

    expect(result.redactedLogEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message:
            "Hosted assistant automation event: onboarding.followup.completed.",
          redacted: expect.objectContaining({
            failureActiveUntil: "2026-04-11T15:00:00.000Z",
            failureAuthorityGate: "initial",
            failureNotificationDecisionKind: "skip",
            failureNotificationDeliveryOutcomeKind: null,
            failureOnboardingStateSource: "default_missing",
            failureOnboardingStateStatus: "open",
            failureOccurrenceAt: "2026-04-09T13:30:00.000Z",
            failureRunOutcome: "skipped",
            failureRunReason: "notification_skip",
            failureScheduleKind: "dailyLocal",
            safeDetails: "onboarding_followup_completed",
            type: "onboarding.followup.completed",
          }),
        }),
      ]),
    );
  });

  it("reports active-turn ingestion when automation reads staged conversation input", async () => {
    const listNewConversationInputs = vi.fn(async (query) => ({
      inputs: [
        {
          acceptedInput: {
            id: "request-1",
            source: "assistant-input",
          },
          event: {
            inputId: "request-1",
          },
        },
      ],
      nextCursor: query.afterCursor ?? null,
    }));
    mocks.createHostedAssistantInputSource.mockReturnValueOnce({
      listInputCandidates: vi.fn(async (query) => ({
        inputs: [],
        nextCursor: query.afterCursor ?? null,
      })),
      listNewConversationInputs,
      readObservedInputIds: vi.fn(() => []),
      readSelectedInputIds: vi.fn(() => []),
      refresh: vi.fn(async () => ({
        progressed: false,
        reason: "no_new_input",
      })),
    });
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      await input.inputSource?.listNewConversationInputs({
        conversation: {
          accountId: "acct_1",
          actorId: "actor_1",
          actorIsSelf: false,
          source: "linq",
          threadId: "thread_1",
          threadIsDirect: true,
        },
        knownInputIds: ["input_previous_should_not_log"],
        knownProjectionCaptureIds: ["cap_previous_should_not_log"],
        limit: 2,
      });
      return {
        nextWakeAt: null,
        progressed: true,
      };
    });

    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_turn_input",
      {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      {
        eventId: "evt_automation_turn_input",
        kind: "runtime.timer",
        occurredAt: "2026-04-23T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
    );

    expect(result).toEqual(expect.objectContaining({
      nextWakeAt: null,
      progressed: true,
      redactedLogEntries: expect.any(Array),
      timings: expect.objectContaining({
        activeTurnInputIngested: true,
      }),
    }));
    expect(result.redactedLogEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: "Hosted assistant new conversation input query finished.",
        redacted: expect.objectContaining({
          candidateCount: 1,
          conversationActorIsSelf: false,
          conversationDirect: true,
          conversationSource: "linq",
          knownInputIdCount: 1,
          knownProjectionCaptureIdCount: 1,
          limit: 2,
          nextCursorPresent: false,
          type: "assistant.new_conversation_inputs.listed",
        }),
      }),
    ]));
    const conversationLog = result.redactedLogEntries.find((entry) =>
      entry.message === "Hosted assistant new conversation input query finished."
    );
    expect(conversationLog?.redacted).not.toHaveProperty("requestId");
    expect(JSON.stringify(conversationLog?.redacted)).not.toContain("request-1");
    expect(JSON.stringify(conversationLog?.redacted))
      .not.toContain("input_previous_should_not_log");
    expect(JSON.stringify(conversationLog?.redacted))
      .not.toContain("cap_previous_should_not_log");

    expect(listNewConversationInputs).toHaveBeenCalledTimes(1);
    expect(mocks.runAssistantAutomationPass).toHaveBeenCalledWith(
      expect.objectContaining({
        inputSource: expect.any(Object),
      }),
    );
    expect(mocks.initInboxRuntime).not.toHaveBeenCalled();
  });

  it("binds input acquired after background selection at the provider boundary", async () => {
    const callOrder: string[] = [];
    const beforeProviderAcceptedInputs = vi.fn(async ({ acceptedInputs }) => {
      expect(acceptedInputs.map((item: { id: string }) => item.id)).toEqual([
        "input_after_selection",
      ]);
      callOrder.push("provider-bound");
    });
    mocks.selectHostedAssistantInputIds.mockImplementationOnce(async () => {
      callOrder.push("selected-empty");
      return {
        inputIds: [],
        mode: "background",
        pendingInputIds: [],
      };
    });
    mocks.createHostedAssistantInputSource.mockReturnValueOnce({
      listInputCandidates: vi.fn(async (query) => ({
        inputs: [],
        nextCursor: query.afterCursor ?? null,
      })),
      listNewConversationInputs: vi.fn(async (query) => ({
        inputs: [],
        nextCursor: query.afterCursor ?? null,
      })),
      readObservedInputIds: vi.fn(() => ["input_after_selection"]),
      readSelectedInputIds: vi.fn(() => ["input_after_selection"]),
      refresh: vi.fn(async () => {
        callOrder.push("refreshed-input");
        return {
          progressed: true,
          reason: "ingested_input",
        };
      }),
    });
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      await input.inputSource?.refresh({});
      expect(beforeProviderAcceptedInputs).not.toHaveBeenCalled();
      await input.beforeProviderAcceptedInputs?.({
        acceptedInputs: [
          {
            id: "input_after_selection",
            source: "assistant-input",
          },
        ],
      });
      return {
        nextWakeAt: null,
        progressed: true,
      };
    });

    await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_provider_bound_input",
      {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      {
        eventId: "evt_provider_bound_input",
        kind: "runtime.timer",
        occurredAt: "2026-04-23T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      undefined,
      undefined,
      undefined,
      { beforeProviderAcceptedInputs },
    );

    expect(callOrder).toEqual([
      "selected-empty",
      "refreshed-input",
      "provider-bound",
    ]);
    expect(mocks.createHostedAssistantInputSource).toHaveBeenCalledWith(
      expect.objectContaining({ pendingInputRefreshMode: "compact" }),
    );
  });

  it("passes a lazy background dynamic context builder for background-only passes", async () => {
    const buildBackgroundDynamicContextPrompt = vi.fn(async () =>
      "Background wearable reconnect context."
    );
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      expect(input.buildDynamicContextPrompt).toBe(buildBackgroundDynamicContextPrompt);
      expect(input).not.toHaveProperty("inputSourceAlreadyRefreshed");
      expect(input.executionContext?.hosted?.dynamicContextPrompts).toBeUndefined();
      return {
        currentTurnDeliveryIntentIds: [],
        nextWakeAt: "2026-04-23T00:00:30.000Z",
        progressed: true,
        replies: {
          considered: 1,
          failed: 0,
          replied: 0,
          skipped: 1,
        },
      };
    });

    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_background_dynamic_context",
      {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      {
        eventId: "evt_dynamic_context_active_turn_input",
        kind: "runtime.timer",
        occurredAt: "2026-04-23T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      undefined,
      undefined,
      undefined,
      {
        buildBackgroundDynamicContextPrompt,
      },
    );

    expect(result.currentTurnDeliveryIntentIds).toEqual([]);
    expect(result.timings?.activeTurnInputIngested).toBe(false);
    expect(buildBackgroundDynamicContextPrompt).not.toHaveBeenCalled();
  });

  it("skips background dynamic context when background selection already owns pending input", async () => {
    const buildBackgroundDynamicContextPrompt = vi.fn(async () =>
      "Background wearable reconnect context."
    );
    mocks.selectHostedAssistantInputIds.mockResolvedValueOnce({
      inputIds: ["pending-input-1"],
      mode: "background",
      pendingInputIds: ["pending-input-1"],
    });
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      expect(input).not.toHaveProperty("buildDynamicContextPrompt");
      expect(input).not.toHaveProperty("inputSourceAlreadyRefreshed");
      expect(input.executionContext?.hosted?.dynamicContextPrompts).toBeUndefined();
      return {
        currentTurnDeliveryIntentIds: ["foreground-intent"],
        nextWakeAt: null,
        progressed: true,
      };
    });

    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_dynamic_context_existing_pending_input",
      {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      {
        eventId: "evt_dynamic_context_existing_pending_input",
        kind: "runtime.timer",
        occurredAt: "2026-04-23T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      undefined,
      undefined,
      undefined,
      {
        buildBackgroundDynamicContextPrompt,
      },
    );

    expect(result.currentTurnDeliveryIntentIds).toEqual(["foreground-intent"]);
    expect(buildBackgroundDynamicContextPrompt).not.toHaveBeenCalled();
  });

  it("records metadata-only candidate query diagnostics for scanner misses", async () => {
    const candidate = {
      acceptedInput: {
        id: "input_candidate",
        source: "assistant-input",
      },
      event: {
        attachmentCount: 0,
        attachmentDescriptors: [],
        attachmentEvidence: {
          attachments: [],
          optionalInboxCaptureId: null,
          reasonCode: null,
          source: null,
          status: "not_attempted",
          updatedAt: null,
        },
        conversation: {
          accountId: "acct_1",
          actorId: "actor_1",
          actorIsSelf: false,
          source: "linq",
          threadId: "thread_1",
          threadIsDirect: true,
        },
        cursor: {
          createdAt: "2026-05-18T15:10:38.000Z",
          inputId: "input_candidate",
          occurredAt: "2026-05-18T15:10:38.000Z",
          sourceKind: "hosted-mailbox",
          sourcePosition: "conversation:00000000000000000042:input_candidate",
        },
        inputId: "input_candidate",
        occurredAt: "2026-05-18T15:10:38.000Z",
        receivedAt: "2026-05-18T15:10:39.000Z",
        replyTarget: {
          channel: "linq",
          messageId: "msg_candidate",
          threadId: "thread_1",
        },
        source: "linq",
        sourceMetadata: null,
        sourceRef: {
          kind: "hosted-mailbox",
          lane: "conversation",
          laneSeq: "42",
          source: "hosted-mailbox",
        },
        text: "hello",
        transcriptText: "hello",
        userMessageContent: [
          {
            text: "hello",
            type: "text",
          },
        ],
      },
      projection: {
        captureId: null,
        reasonCode: null,
        status: "not_attempted",
      },
    };
    mocks.createHostedAssistantInputSource.mockReturnValueOnce({
      listInputCandidates: vi.fn(async () => ({
        inputs: [candidate],
        nextCursor: candidate.event.cursor,
      })),
      listNewConversationInputs: vi.fn(async (query) => ({
        inputs: [],
        nextCursor: query.afterCursor ?? null,
      })),
      readObservedInputIds: vi.fn(() => []),
      readSelectedInputIds: vi.fn(() => []),
      refresh: vi.fn(async () => ({
        progressed: false,
        reason: "no_new_input",
      })),
    });
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      await input.inputSource?.listInputCandidates({
        limit: 1,
        sourceId: "linq",
      });
      // Admission route queries carry their own exact-lookup observation.
      await input.inputSource?.listInputCandidates({
        exactLookupObservation: {
          called: true,
          exclusionReasonCounts: { not_grouped_with_anchor: 1, missing_event: 2 },
          requestedCount: 3,
          returnedCount: 0,
        },
        limit: 1,
        sourceId: "linq",
      });
      await input.inputSource?.listInputCandidates({
        exactLookupObservation: { called: false, requestedCount: 0, returnedCount: null },
        limit: 1,
        sourceId: "linq",
      });
      // Malformed reason data from a source must not read as a clean result.
      for (const exclusionReasonCounts of [
        { "Synthetic Unknown Reason": 1 },
        { missing_event: "1" },
        { missing_event: -1 },
        { missing_event: 1.5 },
        { missing_event: Number.NaN },
        { missing_event: Number.MAX_SAFE_INTEGER + 1 },
        { missing_event: 4 },
        {},
        { missing_event: 0 },
      ]) {
        await input.inputSource?.listInputCandidates({
          exactLookupObservation: {
            called: true,
            exclusionReasonCounts: exclusionReasonCounts as never,
            requestedCount: 3,
            returnedCount: 0,
          },
          limit: 1,
          sourceId: "linq",
        });
      }
      return {
        nextWakeAt: null,
        progressed: false,
      };
    });
    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_candidate_query",
      {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      {
        eventId: "evt_candidate_query",
        kind: "runtime.timer",
        occurredAt: "2026-05-18T15:10:38.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      [],
    );

    expect(result.timings).toEqual(expect.objectContaining({
      inputCandidateListed: true,
      inputCandidateQueryCount: 12,
    }));
    expect(result.redactedLogEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: "Hosted assistant input candidate query finished.",
        redacted: expect.objectContaining({
          candidateConversationCount: 1,
          candidateCount: 1,
          candidateProjectionStatusSummary: "not_attempted:1",
          candidateReplyTargetPresentCount: 1,
          candidateSelfAuthoredCount: 0,
          candidateSourceSummary: "linq:1",
          knownInputIdCount: 0,
          nextCursorPresent: true,
          sourceId: "linq",
          sourceIdPresent: true,
          type: "assistant.input_candidates.listed",
        }),
      }),
    ]));
    const candidateLog = result.redactedLogEntries.find((entry) =>
      entry.message === "Hosted assistant input candidate query finished."
    );
    expect(candidateLog?.redacted).not.toHaveProperty("requestId");
    const candidateLogs = result.redactedLogEntries.filter((entry) =>
      entry.message === "Hosted assistant input candidate query finished."
    );
    // Rows without an admission observation carry no exact-lookup fields.
    expect(candidateLogs[0]?.redacted).not.toHaveProperty("exactLookupCalled");
    expect(candidateLogs[1]?.redacted).toMatchObject({
      exactLookupCalled: true,
      exactLookupExclusionSummary: "missing_event:2,not_grouped_with_anchor:1",
      exactLookupRequestedCount: 3,
      exactLookupReturnedCount: 0,
    });
    // A skipped lookup is not a reported zero, and unreported reasons stay unknown.
    expect(candidateLogs[2]?.redacted).toMatchObject({
      exactLookupCalled: false,
      exactLookupExclusionSummary: null,
      exactLookupRequestedCount: 0,
      exactLookupReturnedCount: null,
    });
    expect(candidateLogs.slice(3).map((entry) => entry.redacted?.exactLookupExclusionSummary)).toEqual([
      "invalid", "invalid", "invalid", "invalid", "invalid", "invalid",
      // A total above the requested inputs is invalid too.
      "invalid",
      // An empty or all-zero report is a clean "none".
      "none", "none",
    ]);
    for (const entry of candidateLogs) {
      expect(() => parseHostedRuntimeLogRequest({
        entries: [{
          at: "2026-05-18T15:10:39.000Z",
          component: "assistant",
          eventCode: "assistant.automation_detail",
          level: "info",
          phase: "invoke",
          redactedJson: entry.redacted,
        }],
      })).not.toThrow();
    }
  });

  it("runs hosted assistant automation through the queue-only scanner path", async () => {
    mocks.runAssistantAutomationPass.mockResolvedValueOnce({
      nextWakeAt: "2026-05-07T00:00:01.000Z",
      progressed: true,
    });

    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_queue_only_scanner",
      {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      {
        eventId: "evt_queue_only_scanner",
        kind: "runtime.timer",
        occurredAt: "2026-05-07T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      [],
    );

    expect(result).toEqual(expect.objectContaining({
      nextWakeAt: "2026-05-07T00:00:01.000Z",
    }));
    expect(mocks.runAssistantAutomationPass).toHaveBeenCalledWith(
      expect.objectContaining({
        deliveryDispatchMode: "queue-only",
      }),
    );
  });

  it("runs hosted automation even when inbox init would fail", async () => {
    mocks.initInboxRuntime.mockRejectedValueOnce(new Error("inbox init failed"));

    await expect(
      runHostedAssistantAutomation(
        maintenanceVaultRoot,
        "req_bootstrap",
        {
          hosted: {
            memberId: "member_123",
            userEnvKeys: [],
          },
        },
        {
          eventId: "evt_automation_bootstrap",
          kind: "runtime.timer",
        occurredAt: "2026-04-29T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
    ),
    ).resolves.toEqual(expect.objectContaining({
      nextWakeAt: null,
      progressed: false,
      redactedLogEntries: expect.any(Array),
    }));

    expect(mocks.initInboxRuntime).not.toHaveBeenCalled();
    expect(mocks.runAssistantAutomationPass).toHaveBeenCalledTimes(1);
  });

  it("passes normal hosted inbox projection services to automation", async () => {
    const list = vi.fn<InboxServices["list"]>(async (input) => ({
      vault: input.vault,
      filters: {
        limit: input.limit ?? 50,
        afterCreatedAt: input.afterCreatedAt ?? null,
        afterOccurredAt: input.afterOccurredAt ?? null,
        afterCaptureId: input.afterCaptureId ?? null,
        oldestFirst: input.oldestFirst ?? false,
      },
      items: [],
    }));
    const show = vi.fn<InboxServices["show"]>(async (input) => ({
      vault: input.vault,
      capture: {
        accountId: "acct_1",
        actorId: "actor_1",
        actorIsSelf: false,
        actorName: null,
        attachmentCount: 0,
        attachments: [],
        captureId: input.captureId,
        createdAt: "2026-04-29T00:00:03.000Z",
        sourceDirectory: "raw/inbox/linq/acct_1/2026/04/cap_projection",
        eventId: "evt_projection",
        externalId: "linq:msg_projection",
        occurredAt: "2026-04-29T00:00:02.000Z",
        promotions: [],
        receivedAt: "2026-04-29T00:00:02.500Z",
        source: "linq",
        text: "projected hosted input",
        threadId: "thread_1",
        threadIsDirect: true,
        threadTitle: null,
      },
    }));
    const inboxServices = {
      init: mocks.initInboxRuntime,
      list,
      show,
    } satisfies Pick<InboxServices, "init" | "list" | "show">;
    mocks.createIntegratedInboxServices.mockReturnValueOnce(inboxServices);
    mocks.runAssistantAutomationPass.mockImplementationOnce(
      async (input: RunAssistantAutomationPassInput) => {
        const passInboxServices = input.inboxServices;
        if (!passInboxServices) {
          throw new Error("Expected hosted automation inbox services.");
        }

        await passInboxServices.list({
          limit: 1,
          requestId: "req_projection_show",
          vault: maintenanceVaultRoot,
        });
        await passInboxServices.show({
          captureId: "cap_projection",
          requestId: "req_projection_show",
          vault: maintenanceVaultRoot,
        });

        return {
          nextWakeAt: null,
          progressed: true,
        };
      },
    );

    await expect(
      runHostedAssistantAutomation(
        maintenanceVaultRoot,
        "req_projection_show",
        {
          hosted: {
            memberId: "member_123",
            userEnvKeys: [],
          },
        },
        {
          eventId: "evt_projection_show",
          kind: "runtime.timer",
        occurredAt: "2026-04-29T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
    ),
    ).resolves.toEqual(expect.objectContaining({
      nextWakeAt: null,
      progressed: true,
      redactedLogEntries: expect.any(Array),
    }));

    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({
        captureId: "cap_projection",
      }),
    );
  });

  it("logs automation events emitted during the hosted pass", async () => {
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      input.onEvent?.({
        inputId: "ain_123",
        details: "telegram -> real_thread_id",
        safeDetails: "reply_sent",
        type: "input.replied",
      });
      return {
        nextWakeAt: "2026-04-08T01:15:00.000Z",
        progressed: true,
      };
    });

    const result = await runHostedAssistantAutomation(
      maintenanceVaultRoot,
      "req_123",
      {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      {
        eventId: "evt_automation_event",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
    );

    expect(result).toEqual(expect.objectContaining({
      nextWakeAt: "2026-04-08T01:15:00.000Z",
      progressed: true,
      redactedLogEntries: [
        expect.objectContaining({
          message: "Hosted assistant automation pass starting.",
        }),
        expect.objectContaining({
          message: "Hosted assistant automation event: input.replied.",
          redacted: expect.objectContaining({
            inputIdPresent: true,
            safeDetails: "reply_sent",
            type: "input.replied",
          }),
        }),
        expect.objectContaining({
          message: "Hosted assistant automation pass finished.",
          redacted: expect.objectContaining({
            automationEventCount0: 1,
            automationEventType0: "input.replied",
            automationEventTypeCount: 1,
            progressed: true,
            requestId: "req_123",
          }),
        }),
      ],
    }));
    expect(JSON.stringify(result.redactedLogEntries)).not.toContain(
      "real_thread_id",
    );

    expect(mocks.emitHostedExecutionStructuredLog).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Hosted assistant automation pass finished.",
      }),
    );
    expect(mocks.emitHostedExecutionStructuredLog).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({
          inputIdPresent: true,
          safeDetails: "reply_sent",
          type: "input.replied",
        }),
        message: "Hosted assistant automation event: input.replied.",
      }),
    );
    expect(
      JSON.stringify(mocks.emitHostedExecutionStructuredLog.mock.calls),
    ).not.toContain("real_thread_id");
    expect(
      JSON.stringify(mocks.emitHostedExecutionStructuredLog.mock.calls),
    ).not.toContain("autoReplyEligibleAfterSummary");
  });

  it("treats missing inbox runtime state as a non-fatal bootstrap gap", async () => {
    mocks.runAssistantAutomationPass.mockRejectedValue({
      code: "INBOX_NOT_INITIALIZED",
    });

    const runWithInputIds = (freshAssistantInputIds: readonly string[] = []) =>
      runHostedAssistantAutomation(
        maintenanceVaultRoot,
        "req_123",
        {
          hosted: {
            memberId: "member_123",
            userEnvKeys: [],
          },
        },
        {
          eventId: "evt_automation_gap",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        freshAssistantInputIds,
      );

    const backgroundResult = await runWithInputIds();

    expect(backgroundResult).toEqual(expect.objectContaining({
      nextWakeAt: expect.any(String),
      progressed: true,
      redactedLogEntries: [
        expect.objectContaining({
          message: "Hosted assistant automation pass starting.",
        }),
        expect.objectContaining({
          message: "Hosted assistant automation could not run because the inbox runtime is not initialized yet; scheduling a retry.",
        }),
      ],
    }));
    expect(backgroundResult.selectedInputWakeAt).toBeNull();

    const foregroundResult = await runWithInputIds(["ain_bootstrap_gap"]);
    expect(foregroundResult.selectedInputWakeAt).toBe(foregroundResult.nextWakeAt);
  });

  it("rethrows unexpected automation failures", async () => {
    const failure = new Error("automation failed");
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      input.onTraceEvent?.({
        codexThreadId: null,
        rawEvent: {
          deliveryIntentPresent: true,
          deliveryOutcomeKind: "queued",
          finalReplySelected: true,
          providerRequestOrdinal: 0,
          schema: "murph.assistant-turn-timing.v1",
          type: "assistant.turn.timing",
          turnTimingElapsedMs: 17,
          turnTimingDeliveryIntentId: "intent_timing_123",
          turnTimingProviderRequestElapsedMs: 12,
          turnTimingSinceProviderResultMs: 5,
          turnTimingOutboxLockWaitMs: 1.5,
          turnTimingStage: "reply-dispatched",
        },
        updates: [],
      });
      throw failure;
    });

    await expect(
      runHostedAssistantAutomation(
        maintenanceVaultRoot,
        "req_123",
        {
          hosted: {
            memberId: "member_123",
            userEnvKeys: [],
          },
        },
        {
          eventId: "evt_automation_failure",
          kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
    ),
    ).rejects.toThrow("automation failed");

    const attachedLogEntries =
      (failure as {
        hostedAssistantAutomationRedactedLogEntries?: unknown;
      }).hostedAssistantAutomationRedactedLogEntries;
    expect(Array.isArray(attachedLogEntries)).toBe(true);
    expect(attachedLogEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: "Hosted assistant turn timing milestone captured.",
        redacted: expect.objectContaining({
          schema: "murph.assistant-turn-timing.v1",
          turnTimingElapsedMs: 17,
          turnTimingDeliveryIntentId: "intent_timing_123",
          turnTimingProviderRequestElapsedMs: 12,
          turnTimingSinceProviderResultMs: 5,
          turnTimingOutboxLockWaitMs: 1.5,
          turnTimingStage: "reply-dispatched",
        }),
      }),
      expect.objectContaining({
        message: "Hosted assistant automation pass failed.",
      }),
    ]));
    expect(Object.keys(failure)).not.toContain(
      "hostedAssistantAutomationRedactedLogEntries",
    );
  });
});

describe("resolveHostedDeviceSyncNextWakeAt", () => {
  it("projects job retries without projecting provider cadence or constructing providers", async () => {
    const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-device-sync-wake-read-"));
    const store = new SqliteDeviceSyncStore(
      path.join(vaultRoot, DEVICE_SYNC_DB_RELATIVE_PATH),
    );

    try {
      const account = store.hydrateHostedAccount({
        connection: {
          provider: "junction",
          externalAccountId: "junction-account",
          connectedAt: "2026-04-08T00:00:00.000Z",
          displayName: "Junction Account",
          scopes: ["offline"],
          metadata: {},
          status: "active",
          updatedAt: "2026-04-08T00:00:00.000Z",
        },
        tokens: {
          accessToken: "access-token",
          accessTokenEncrypted: "enc:access-token",
        },
        hostedObservedUpdatedAt: null,
        hostedObservedTokenVersion: null,
        localState: {
          lastErrorCode: null, lastErrorMessage: null, lastSyncCompletedAt: null,
          lastSyncErrorAt: null, lastSyncStartedAt: null, lastWebhookAt: null,
          nextReconcileAt: "2026-04-08T01:00:00.000Z",
        },
      });
      assert.ok(account);

      const deviceSyncConfig: NonNullable<
        Parameters<typeof resolveHostedDeviceSyncNextWakeAt>[0]["deviceSyncConfig"]
      > = {
        providerConfigs: {
          junction: {
            environment: "sandbox",
            providerFilter: ["fitbit"],
            region: "us",
          },
        },
        publicBaseUrl: "https://device-sync.example.test",
        secret: "secret_123",
      };
      const futureCadenceWakeAt = await withHostedMaintenanceNow(
        "2026-04-08T00:00:00.000Z",
        async () => resolveHostedDeviceSyncNextWakeAt({
          deviceSyncConfig,
          vaultRoot,
        }),
      );
      assert.equal(futureCadenceWakeAt, null);

      const dueCadenceWakeAt = await withHostedMaintenanceNow(
        "2026-04-08T01:00:00.000Z",
        async () => resolveHostedDeviceSyncNextWakeAt({
          deviceSyncConfig,
          vaultRoot,
        }),
      );
      assert.equal(dueCadenceWakeAt, null);

      store.enqueueJob({
        accountId: account.id,
        availableAt: "2026-04-08T00:30:00.000Z",
        kind: "reconcile",
        payload: {},
        provider: account.provider,
      });
      store.patchAccount(account.id, { nextReconcileAt: "2026-04-08T00:15:00.000Z" });
      const futureJobWakeAt = await withHostedMaintenanceNow(
        "2026-04-08T00:00:00.000Z",
        async () => resolveHostedDeviceSyncNextWakeAt({ deviceSyncConfig, vaultRoot }),
      );
      assert.equal(futureJobWakeAt, "2026-04-08T00:30:00.000Z");

      const dueJobWakeAt = await withHostedMaintenanceNow(
        "2026-04-08T01:00:00.000Z",
        async () => resolveHostedDeviceSyncNextWakeAt({
          deviceSyncConfig: {
            providerConfigs: {},
            publicBaseUrl: "https://device-sync.example.test",
            secret: "secret_123",
          },
          vaultRoot,
        }),
      );
      assert.equal(dueJobWakeAt, "2026-04-08T00:30:00.000Z");
      expect(mocks.readConfiguredJunctionDeviceSyncProviderConfig).not.toHaveBeenCalled();
      expect(mocks.createConfiguredDeviceSyncProvidersFromConfigs).not.toHaveBeenCalled();
      expect(mocks.createHostedRuntimeDeviceSyncService).not.toHaveBeenCalled();
    } finally {
      store.close();
      await rm(vaultRoot, {
        force: true,
        recursive: true,
      });
    }
  });

  it("falls back to a bounded retry when the durable store wake cannot be read", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "murph-device-sync-wake-read-failed-"));
    const vaultRoot = path.join(tempRoot, "vault-as-file");
    await writeFile(vaultRoot, "not a directory");
    const logPort = {
      write: vi.fn(async (request: HostedRuntimeLogRequest) => ({
        loggedCount: request.entries.length,
      })),
    };

    try {
      const wakeAt = await withHostedMaintenanceNow(
        "2026-04-08T00:00:00.000Z",
        async () => resolveHostedDeviceSyncNextWakeAt({
          deviceSyncConfig: {
            providerConfigs: { junction: { environment: "sandbox", region: "us" } },
            publicBaseUrl: "https://device-sync.example.test",
            secret: "secret_123",
          },
          platform: { logPort },
          vaultRoot,
        }),
      );

      assert.equal(wakeAt, "2026-04-08T00:00:30.000Z");
      expect(logPort.write).toHaveBeenCalledWith({
        entries: [
          expect.objectContaining({
            component: "device-sync",
            eventCode: "device-sync.wake_projection_failed",
            level: "warn",
            phase: "invoke",
          }),
        ],
      });
    } finally {
      await rm(tempRoot, {
        force: true,
        recursive: true,
      });
    }
  });
});

describe("runHostedDeviceSyncPass", () => {
  it("skips device sync entirely when no providers are configured", async () => {
    mocks.createDeviceSyncRegistry.mockReturnValue({
      list: () => [],
    });

    const result = await runHostedDeviceSyncPass(
      {
        eventId: "evt_skip",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      null,
      null,
      45_000,
    );

    assert.deepEqual(result, {
      nextWakeAt: null,
      postCheckpointRecord: null,
      processedJobs: 0,
      skipped: true,
    });
    expect(mocks.createHostedRuntimeDeviceSyncService).not.toHaveBeenCalled();
  });

  it("skips device sync when the resolved registry has no providers", async () => {
    mocks.createDeviceSyncRegistry.mockReturnValue({
      list: () => [],
    });

    const result = await runHostedDeviceSyncPass(
      {
        eventId: "evt_empty_registry",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      null,
      45_000,
    );

    assert.deepEqual(result, {
      nextWakeAt: null,
      postCheckpointRecord: null,
      processedJobs: 0,
      skipped: true,
    });
    expect(mocks.createHostedRuntimeDeviceSyncService).not.toHaveBeenCalled();
  });

  it("does not instantiate Junction from serializable hosted runtime hints", async () => {
    mocks.createConfiguredDeviceSyncProvidersFromConfigs.mockReturnValue([]);
    mocks.createDeviceSyncRegistry.mockReturnValue({
      list: () => [],
    });

    const result = await runHostedDeviceSyncPass(
      {
        eventId: "evt_junction_serializable_hints",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      {
        providerConfigs: {
          junction: {
            environment: "sandbox",
            providerFilter: ["fitbit"],
            region: "us",
          },
        },
        publicBaseUrl: "https://device-sync.example.test",
        secret: "secret_123",
      },
      null,
      45_000,
    );

    assert.deepEqual(result, {
      nextWakeAt: null,
      postCheckpointRecord: null,
      processedJobs: 0,
      skipped: true,
    });
    expect(mocks.createConfiguredDeviceSyncProvidersFromConfigs).toHaveBeenCalledWith({});
    expect(mocks.readConfiguredJunctionDeviceSyncProviderConfig).not.toHaveBeenCalled();
    expect(mocks.createHostedRuntimeDeviceSyncService).not.toHaveBeenCalled();
  });

  it("fetches authoritative dirty state once after hydration and preserves staged acks", async () => {
    const close = vi.fn();
    const deviceSyncPort = createMaintenanceDeviceSyncPortStub();
    const service = {
      close,
      drainWorker: vi.fn(async () => 0),
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce: vi.fn(async () => undefined),
    };
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue(service);

    await runHostedDeviceSyncPass(
      {
        eventId: "evt_staged_dirty_ack_overlay",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      deviceSyncPort,
      45_000,
      {
        stagedDirtyAcks: [
          {
            connectionId: "dsc_123",
            processedDirtyPayloadIds: ["dsp_1"],
            processedRevision: "7",
          },
        ],
      },
    );

    expect(mocks.persistHostedRuntimeStateAtCanonicalBoundary).toHaveBeenCalledTimes(1);
    expect(
      mocks.persistHostedRuntimeStateAtCanonicalBoundary.mock.invocationCallOrder[0],
    ).toBeLessThan(
      mocks.syncHostedDeviceSyncControlPlaneState.mock.invocationCallOrder[0],
    );
    expect(mocks.syncHostedDeviceSyncControlPlaneState).toHaveBeenCalledWith(
      expect.objectContaining({
        skipDirtyPendingFetch: true,
        stagedDirtyAcks: [
          {
            connectionId: "dsc_123",
            processedDirtyPayloadIds: ["dsp_1"],
            processedRevision: "7",
          },
        ],
      }),
    );
    expect(mocks.syncHostedDeviceSyncControlPlaneState).toHaveBeenCalledTimes(1);
    expect(mocks.applyHostedPendingDirtyDeviceSyncStateForWake).toHaveBeenCalledTimes(1);
    expect(mocks.applyHostedPendingDirtyDeviceSyncStateForWake).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceSyncPort,
        stagedDirtyAcks: [
          {
            connectionId: "dsc_123",
            processedDirtyPayloadIds: ["dsp_1"],
            processedRevision: "7",
          },
        ],
      }),
    );
  });

  it("rehydrates without readmitting work and carries current-pass cadence before retrying reconciliation", async () => {
    const service = {
      close: vi.fn(),
      drainWorker: vi.fn(async () => 0),
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      listAccounts: vi.fn(() => []),
      listJobFailureDiagnostics: vi.fn(() => []),
      runSchedulerOnce: vi.fn(async () => undefined),
    };
    const completionWake = {
      connectionId: "hosted_connection_version_retry",
      eventId: "device-sync.wake:version-retry",
      expectedConnectedAt: "2026-04-08T00:00:00.000Z",
      hint: {
        jobs: [],
        nextReconcileAt: "2026-04-08T06:00:00.000Z",
        reason: "retained_completion_fence",
      },
      kind: "device-sync.wake" as const,
      occurredAt: "2026-04-08T00:01:00.000Z",
      provider: "oura",
      reason: "reconcile_due" as const,
      userId: "member_123",
    };
    const pendingDirtyAcks = [{
      completedImports: [{
        dirtyPayloadId: "dirty_payload_completed",
        importCompletedAt: "2026-04-08T00:00:30.000Z",
        resource: "sleep",
        sourceProviderSlug: "oura",
      }],
      connectionId: completionWake.connectionId,
      nextWakeAt: null,
      processedDirtyPayloadIds: ["dirty_payload_completed"],
      processedRevision: "7",
    }];
    const initialState = {
      dirtyWorkRemaining: false,
      hostedToLocalAccountIds: new Map([[completionWake.connectionId, "local_account"]]),
      localToHostedAccountIds: new Map([["local_account", completionWake.connectionId]]),
      observedTokenVersions: new Map([[completionWake.connectionId, 3]]),
      pendingDirtyAcks,
      pendingDirtyPayloadJobs: [],
      snapshot: { connections: [] },
    };
    const refreshedState = {
      dirtyWorkRemaining: false,
      hostedToLocalAccountIds: initialState.hostedToLocalAccountIds,
      localToHostedAccountIds: initialState.localToHostedAccountIds,
      observedTokenVersions: new Map([[completionWake.connectionId, 4]]),
      pendingDirtyAcks: [],
      pendingDirtyPayloadJobs: [],
      snapshot: { connections: [] },
    };
    const currentPassNextReconcileAt = "2026-04-08T06:00:00.000Z";
    const canonicalNextReconcileAt = "2026-04-08T00:00:00.000Z";
    const localAccount = {
      connectedAt: completionWake.expectedConnectedAt,
      id: "local_account",
      nextReconcileAt: currentPassNextReconcileAt,
      status: "active",
    };
    const patchAccount = vi.fn((accountId: string, patch: {
      nextReconcileAt: string | null;
    }) => {
      expect(accountId).toBe(localAccount.id);
      localAccount.nextReconcileAt = patch.nextReconcileAt ?? canonicalNextReconcileAt;
      return localAccount;
    });
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue(service);
    mocks.requireHostedRuntimeDeviceSyncStore.mockReturnValue({
      getAccountById: vi.fn(() => localAccount),
      patchAccount,
    });
    mocks.resolveHostedDeviceSyncWakeLocalAccountId.mockReturnValue(localAccount.id);
    mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValueOnce(initialState);
    mocks.hydrateHostedDeviceSyncControlPlaneState.mockImplementationOnce(async () => {
      localAccount.nextReconcileAt = canonicalNextReconcileAt;
      return refreshedState;
    });
    mocks.resolveHostedDeviceSyncWakeRecovery.mockReturnValue({
      retryAt: "2026-04-08T00:01:30.000Z",
      wake: completionWake,
    });
    mocks.reconcileHostedDeviceSyncControlPlaneState
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const result = await runHostedDeviceSyncPass(
      completionWake,
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      createMaintenanceDeviceSyncPortStub(),
      45_000,
    );

    expect(mocks.syncHostedDeviceSyncControlPlaneState).toHaveBeenCalledTimes(1);
    expect(mocks.hydrateHostedDeviceSyncControlPlaneState).toHaveBeenCalledTimes(1);
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).toHaveBeenCalledTimes(2);
    expect(
      mocks.reconcileHostedDeviceSyncControlPlaneState.mock.calls[1]?.[0].state,
    ).toBe(refreshedState);
    expect(refreshedState.pendingDirtyAcks).toBe(pendingDirtyAcks);
    expect(patchAccount).toHaveBeenCalledWith(localAccount.id, {
      nextReconcileAt: currentPassNextReconcileAt,
    });
    expect(localAccount.nextReconcileAt).toBe(currentPassNextReconcileAt);
    expect(result.postCheckpointRecord).toEqual(expect.objectContaining({
      kind: "device-sync.dirty-processed-batch",
      retainedWake: completionWake,
    }));
  });

  it("keeps a yielded completion wake outside same-admission completion", async () => {
    let yielded = false;
    const service = {
      close: vi.fn(),
      drainWorker: vi.fn(async () => {
        yielded = true;
        return 0;
      }),
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => "2026-04-08T06:00:00.000Z",
      listAccounts: vi.fn(() => []),
      listJobFailureDiagnostics: vi.fn(() => []),
      runSchedulerOnce: vi.fn(async () => undefined),
    };
    const completionWake = {
      connectionId: "hosted_connection_yielded_completion",
      eventId: "device-sync.wake:yielded-completion",
      expectedConnectedAt: "2026-04-08T00:00:00.000Z",
      hint: {
        jobs: [],
        nextReconcileAt: "2026-04-08T06:00:00.000Z",
        reason: "retained_completion_fence",
      },
      kind: "device-sync.wake" as const,
      occurredAt: "2026-04-08T00:00:00.000Z",
      provider: "oura",
      reason: "reconcile_due" as const,
      userId: "member_123",
    };
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue(service);
    mocks.resolveHostedDeviceSyncSchedulerAccountId.mockReturnValue(null);
    mocks.resolveHostedDeviceSyncWakeRecovery.mockReturnValue({
      retryAt: "2026-04-08T00:00:30.000Z",
      wake: completionWake,
    });

    const result = await withHostedMaintenanceNow(
      "2026-04-08T00:00:00.000Z",
      () => runHostedDeviceSyncPass(
        completionWake,
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
        { shouldYield: () => yielded },
      ),
    );

    expect(result.postCheckpointRecord).toEqual(expect.objectContaining({
      retainedWake: expect.objectContaining({
        hint: expect.objectContaining({
          reason: "yielded_before_reconciliation",
        }),
      }),
    }));
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).not.toHaveBeenCalled();
  });

  it("completes a ready active Fitbit cutover only after scheduled imports are drained and published", async () => {
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => 0);
    const service = {
      close: vi.fn(),
      drainWorker,
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    };
    const completeFitbitMigration = vi.fn(async () => ({
      connectionId: "hosted_fitbit",
      status: "complete" as const,
    }));
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue(service);
    mocks.requireHostedRuntimeDeviceSyncStore.mockReturnValue({
      listConnectionSources: vi.fn(() => [
        {
          resourceAvailabilitySummary: {
            activity: true,
            canonicalCoverageBoundary_activity: "2026-08-11",
            canonicalCoverageFinalizedAt_activity: "2026-08-12T04:00:01.000Z",
            historicalBackfillCompletedAt: "2026-08-12T03:59:00.000Z",
          },
          sourceProviderSlug: "fitbit",
          status: "connected",
        },
        {
          firstSeenAt: "2026-08-11T10:00:00.000Z",
          lastDataAt: "2026-08-12T04:00:01.000Z",
          resourceAvailabilitySummary: {
            activity: true,
            historicalBackfillCompletedAt: "2026-08-12T03:59:00.000Z",
          },
          sourceProviderSlug: "google_health",
          status: "connected",
        },
      ]),
    });
    mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValueOnce({
      hostedToLocalAccountIds: new Map([["hosted_fitbit", "local_fitbit"]]),
      localToHostedAccountIds: new Map([["local_fitbit", "hosted_fitbit"]]),
      observedTokenVersions: new Map(),
      pendingDirtyAcks: [],
      pendingDirtyPayloadJobs: [],
      snapshot: { connections: [] },
    });

    const result = await withHostedMaintenanceNow(
      "2026-08-12T04:00:01.000Z",
      () => runHostedDeviceSyncPass(
        {
          eventId: "evt_active_fitbit_cutover",
          kind: "runtime.timer",
          occurredAt: "2026-08-12T04:00:01.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        {
          ...createMaintenanceDeviceSyncPortStub(),
          completeFitbitMigration,
        },
        45_000,
      ),
    );

    expect(completeFitbitMigration).toHaveBeenCalledWith({
      connectionId: "hosted_fitbit",
      signal: null,
    });
    expect(runSchedulerOnce).toHaveBeenCalledTimes(1);
    expect(drainWorker).toHaveBeenCalledTimes(1);
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).toHaveBeenCalledTimes(1);
    expect(runSchedulerOnce.mock.invocationCallOrder[0]).toBeLessThan(
      drainWorker.mock.invocationCallOrder[0]!,
    );
    expect(drainWorker.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.reconcileHostedDeviceSyncControlPlaneState.mock.invocationCallOrder[0]!,
    );
    expect(
      mocks.reconcileHostedDeviceSyncControlPlaneState.mock.invocationCallOrder[0],
    ).toBeLessThan(completeFitbitMigration.mock.invocationCallOrder[0]!);
    expect(result).toEqual({
      nextWakeAt: null,
      postCheckpointRecord: null,
      processedJobs: 0,
      skipped: false,
    });
  });

  it.each(["failed", "pending"])("keeps an automatic Fitbit cutover %s retry outside provider cadence", async (outcome) => {
    const account = {
      id: "local_fitbit",
      nextReconcileAt: null as string | null,
      status: "active",
    };
    const service = {
      close: vi.fn(),
      drainWorker: vi.fn(async () => 0),
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => account.nextReconcileAt,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce: vi.fn(async () => undefined),
    };
    const completeFitbitMigration = vi.fn(async () => {
      if (outcome === "failed") throw new Error("provider unavailable");
      return { connectionId: "hosted_fitbit", status: "pending" as const };
    });
    const patchAccount = vi.fn((_: string, patch: { nextReconcileAt: string | null }) => {
      account.nextReconcileAt = patch.nextReconcileAt;
      return account;
    });
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue(service);
    mocks.requireHostedRuntimeDeviceSyncStore.mockReturnValue({
      getAccountById: vi.fn(() => account),
      listConnectionSources: vi.fn(() => [
        {
          resourceAvailabilitySummary: {
            canonicalCoverageBoundary_sleep: "2026-08-11T10:05:00.000Z",
            historicalBackfillCompletedAt: "2026-08-11T10:04:00.000Z",
            sleep: true,
          },
          sourceProviderSlug: "fitbit",
          status: "connected",
        },
        {
          firstSeenAt: "2026-08-11T10:00:00.000Z",
          lastDataAt: "2026-08-11T10:05:00.000Z",
          resourceAvailabilitySummary: {
            historicalBackfillCompletedAt: "2026-08-11T10:04:00.000Z",
            sleep: true,
          },
          sourceProviderSlug: "google_health",
          status: "connected",
        },
      ]),
      patchAccount,
    });
    mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValueOnce({
      hostedToLocalAccountIds: new Map([["hosted_fitbit", "local_fitbit"]]),
      localToHostedAccountIds: new Map([["local_fitbit", "hosted_fitbit"]]),
      observedTokenVersions: new Map(),
      pendingDirtyAcks: [],
      pendingDirtyPayloadJobs: [],
      snapshot: { connections: [] },
    });

    const result = await withHostedMaintenanceNow(
      "2026-08-11T10:05:00.000Z",
      () => runHostedDeviceSyncPass(
        {
          eventId: "evt_fitbit_cutover_retry",
          kind: "runtime.timer",
          occurredAt: "2026-08-11T10:05:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        {
          ...createMaintenanceDeviceSyncPortStub(),
          completeFitbitMigration,
        },
        45_000,
      ),
    );

    expect(patchAccount).not.toHaveBeenCalled();
    expect(account.nextReconcileAt).toBeNull();
    expect(completeFitbitMigration).toHaveBeenCalledTimes(1);
    expect(service.runSchedulerOnce).toHaveBeenCalledTimes(1);
    expect(result.nextWakeAt).toBe("2026-08-11T10:05:30.000Z");
    // The independent mailbox successor survives completion/dirty acknowledgement
    // and uses the same snapshot-restored maintenance owner as retention.
    await expectDenseRawRetentionMailboxWakeAt("2026-08-11T10:05:30.000Z");
  });

  it("logs stage-specific wearable import latency after successful dirty payload work", async () => {
    const service = {
      close: vi.fn(),
      drainWorker: vi.fn(async () => 1),
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce: vi.fn(async () => undefined),
    };
    const logPort = {
      write: vi.fn(async (request: HostedRuntimeLogRequest) => ({
        loggedCount: request.entries.length,
      })),
    };
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue(service);
    mocks.promoteHostedCompletedDirtyPayloadAcks.mockReturnValueOnce([{
      eventToProviderSendBucket: "under_5_minutes",
      firstWebhookReceivedAt: "2026-04-08T00:04:00.000Z",
      importCompletedAt: "2026-04-08T00:06:00.000Z",
      importExecutionStartedAt: "2026-04-08T00:05:00.000Z",
      jobCreatedAt: "2026-04-08T00:04:30.000Z",
      jobKind: "resource",
      provider: "junction",
      providerSendToWebhookMs: 60_000,
      sourceProvider: "garmin",
    }, {
      eventToProviderSendBucket: "5_to_30_minutes",
      firstWebhookReceivedAt: "2026-04-08T00:03:00.000Z",
      importCompletedAt: "2026-04-08T00:06:00.000Z",
      importExecutionStartedAt: null,
      jobCreatedAt: "2026-04-08T00:07:00.000Z",
      jobKind: "resource",
      provider: "strava",
      providerSendToWebhookMs: null,
      sourceProvider: "strava",
    }, {
      eventToProviderSendBucket: "under_5_minutes",
      firstWebhookReceivedAt: "2026-04-08T00:04:00.000Z",
      importCompletedAt: "2026-04-08T00:06:00.000Z",
      importExecutionStartedAt: "2026-04-08T00:05:00.000Z",
      jobCreatedAt: "2026-04-08T00:04:30.000Z",
      jobKind: "reconcile",
      provider: "junction",
      providerSendToWebhookMs: 60_000,
      sourceProvider: null,
    }]);

    await runHostedDeviceSyncPass(
      {
        eventId: "evt_import_timing",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:06:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      createMaintenanceDeviceSyncPortStub(),
      45_000,
      {
        runtimeLogPlatform: { logPort },
      },
    );
    await drainHostedRuntimeLogWritesBestEffort();

    await vi.waitFor(() => {
      expect(logPort.write).toHaveBeenCalled();
    });
    const requests = logPort.write.mock.calls.map(([request]) => request);
    const entry = requests
      .flatMap((request) => request.entries)
      .find((candidate) => candidate.eventCode === "device-sync.import_completed");
    assert.ok(entry);
    expect(entry).toEqual({
      at: "2026-04-08T00:06:00.000Z",
      component: "device-sync",
      eventCode: "device-sync.import_completed",
      level: "info",
      phase: "invoke",
      redactedJson: {
        eventToProviderSendBucket: "under_5_minutes",
        importExecutionMs: 60_000,
        jobKind: "resource",
        provider: "junction",
        providerSendToWebhookMs: 60_000,
        runtimeQueueMs: 30_000,
        sourceProvider: "garmin",
        webhookToImportMs: 120_000,
      },
    });
    const skewedEntry = requests
      .flatMap((request) => request.entries)
      .find((candidate) => candidate.redactedJson?.provider === "strava");
    assert.ok(skewedEntry);
    expect(skewedEntry.redactedJson).toMatchObject({
      eventToProviderSendBucket: "5_to_30_minutes",
      provider: "strava",
      sourceProvider: "strava",
      webhookToImportMs: 180_000,
    });
    expect(skewedEntry.redactedJson).not.toHaveProperty("providerSendToWebhookMs");
    expect(skewedEntry.redactedJson).not.toHaveProperty("runtimeQueueMs");
    expect(skewedEntry.redactedJson).not.toHaveProperty("importExecutionMs");
    const mixedSourceEntry = requests
      .flatMap((request) => request.entries)
      .find((candidate) => candidate.redactedJson?.jobKind === "reconcile");
    assert.ok(mixedSourceEntry);
    expect(mixedSourceEntry.redactedJson).not.toHaveProperty("sourceProvider");
    for (const privateField of [
      "connectionId",
      "deviceId",
      "eventCount",
      "eventToImportMs",
      "eventToProviderSendMs",
      "eventType",
      "externalAccountId",
      "healthValue",
      "importCompletedAt",
      "importExecutionStartedAt",
      "jobCreatedAt",
      "memberId",
      "oldestEventOccurredAt",
      "oldestProviderSentAt",
      "oldestWebhookReceivedAt",
      "resource",
      "resourceCategory",
      "sourceProviderSlug",
      "userId",
      "webhookBody",
    ]) {
      expect(entry.redactedJson).not.toHaveProperty(privateField);
      expect(skewedEntry.redactedJson).not.toHaveProperty(privateField);
      expect(mixedSourceEntry.redactedJson).not.toHaveProperty(privateField);
    }
  });

  it("stops a superseded connection wake after hydration without running device-sync work", async () => {
    const close = vi.fn();
    const drainWorker = vi.fn(async () => 0);
    const runSchedulerOnce = vi.fn(async () => undefined);
    const service = {
      close,
      drainWorker,
      getNextJobWakeAt: () => "2026-04-08T01:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T01:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    };
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue(service);
    mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValueOnce({
      hostedToLocalAccountIds: new Map([["conn_replacement", "local_replacement"]]),
      localToHostedAccountIds: new Map([["local_replacement", "conn_replacement"]]),
      observedTokenVersions: new Map([["conn_replacement", 9]]),
      pendingDirtyAcks: [],
      pendingDirtyPayloadJobs: [],
      snapshot: null,
      wakeSuperseded: true,
    });

    const result = await runHostedDeviceSyncPass(
      {
        connectionId: "conn_replacement",
        eventId: "evt_stale_disconnect",
        expectedConnectedAt: "2026-04-08T00:00:00.000Z",
        kind: "device-sync.wake",
        occurredAt: "2026-04-08T00:30:00.000Z",
        reason: "disconnected",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      createMaintenanceDeviceSyncPortStub(),
      45_000,
      {
        stagedDirtyAcks: [{
          connectionId: "conn_dirty_pending",
          processedRevision: "7",
        }],
      },
    );

    assert.deepEqual(result, {
      nextWakeAt: "2026-04-08T01:00:00.000Z",
      postCheckpointRecord: null,
      processedJobs: 0,
      skipped: false,
      stagedDirtyAcks: [{
        connectionId: "conn_dirty_pending",
        processedRevision: "7",
      }],
    });
    expect(runSchedulerOnce).not.toHaveBeenCalled();
    expect(drainWorker).not.toHaveBeenCalled();
    expect(mocks.promoteHostedCompletedDirtyPayloadAcks).not.toHaveBeenCalled();
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).not.toHaveBeenCalled();
    expect(mocks.pruneWearableDenseRawTimeseries).not.toHaveBeenCalled();
    await expectDenseRawRetentionMailboxWakeAt(null);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("reschedules idle device sync when its abort signal fires during control-plane sync", async () => {
    await withHostedMaintenanceNow("2026-04-08T00:00:00.000Z", async () => {
      const controller = new AbortController();
      const close = vi.fn();
      const service = {
        close,
        drainWorker: vi.fn(async () => 0),
        getNextJobWakeAt: () => null,
        getNextWakeAt: () => null,
        listJobFailureDiagnostics: vi.fn(() => []),
        listAccounts: vi.fn(() => []),
        runSchedulerOnce: vi.fn(async () => undefined),
      };
      mocks.createHostedRuntimeDeviceSyncService.mockReturnValue(service);
      mocks.syncHostedDeviceSyncControlPlaneState.mockImplementationOnce(async () => {
        controller.abort(new DOMException("foreground input arrived", "AbortError"));
        throw controller.signal.reason;
      });

      const result = await runHostedDeviceSyncPass(
        {
          eventId: "evt_idle_preempt",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
        {
          signal: controller.signal,
        },
      );

      expect(result).toEqual({
        nextWakeAt: "2026-04-08T00:00:30.000Z",
        postCheckpointRecord: null,
        processedJobs: 0,
        skipped: true,
      });
      expect(service.runSchedulerOnce).not.toHaveBeenCalled();
      await expectDenseRawRetentionMailboxWakeAt("2026-04-08T00:00:30.000Z");
      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  it("hydrates Junction provider config without emitting retired environment telemetry", async () => {
    const logRequests: HostedRuntimeLogRequest[] = [];
    const close = vi.fn();
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => 0);
    const platformEnv = {
      JUNCTION_API_KEY: "junction-api-key",
      JUNCTION_CLIENT_USER_ID_SECRET: "junction-client-user-id-secret",
      JUNCTION_ENV: "sandbox",
      JUNCTION_REGION: "us",
    };
    const junctionConfig = {
      apiKey: "junction-api-key",
      clientUserIdSecret: "junction-client-user-id-secret",
      environment: "sandbox",
      region: "us",
    };

    mocks.readConfiguredJunctionDeviceSyncProviderConfig.mockReturnValue(junctionConfig);
    mocks.createConfiguredDeviceSyncProvidersFromConfigs.mockReturnValue(["junction"]);
    mocks.createDeviceSyncRegistry.mockReturnValue({
      list: () => ["junction"],
    });
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });

    const result = await runHostedDeviceSyncPass(
      {
        eventId: "evt_junction_platform_env",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      {
        providerConfigs: {
          junction: {
            environment: "sandbox",
            providerFilter: ["garmin"],
            region: "us",
          },
        },
        publicBaseUrl: "https://device-sync.example.test",
        secret: "secret_123",
      },
      createMaintenanceDeviceSyncPortStub(),
      45_000,
      {
        platformEnv,
        runtimeLogPlatform: {
          logPort: {
            async write(request) {
              logRequests.push(request);
              return { loggedCount: request.entries.length };
            },
          },
        },
      },
    );
    await drainHostedRuntimeLogWritesBestEffort();

    assert.deepEqual(result, {
      nextWakeAt: null,
      postCheckpointRecord: null,
      processedJobs: 0,
      skipped: false,
    });
    expect(mocks.readConfiguredJunctionDeviceSyncProviderConfig).toHaveBeenCalledWith(platformEnv);
    expect(mocks.createConfiguredDeviceSyncProvidersFromConfigs).toHaveBeenCalledWith({
      junction: junctionConfig,
    });
    expect(mocks.createHostedRuntimeDeviceSyncService).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceSyncPort: expect.anything(),
        registry: expect.anything(),
      }),
    );
    expect(
      logRequests.flatMap((request) => request.entries).map((entry) => entry.eventCode),
    ).not.toContain("device-sync.legacy_platform_env_present");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("skips device sync when the hosted runtime resolved config disables device sync", async () => {
    const result = await runHostedDeviceSyncPass(
      {
        eventId: "evt_missing_env",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      null,
      null,
      45_000,
    );

    assert.deepEqual(result, {
      nextWakeAt: null,
      postCheckpointRecord: null,
      processedJobs: 0,
      skipped: true,
    });
    expect(mocks.createHostedRuntimeDeviceSyncService).not.toHaveBeenCalled();
  });

  it("fails closed on control-plane sync failures when hosted device sync is configured", async () => {
    const close = vi.fn();
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => 3);

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });
    mocks.syncHostedDeviceSyncControlPlaneState.mockRejectedValue(
      new Error("sync failed"),
    );

    await expect(
      runHostedDeviceSyncPass(
        {
          eventId: "evt_continue",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
      ),
    ).rejects.toThrow("sync failed");

    expect(runSchedulerOnce).not.toHaveBeenCalled();
    expect(drainWorker).not.toHaveBeenCalled();
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([null, "2026-04-08T02:00:00.000Z"])(
    "leaves provider cadence to the global reconciler after a completed pass (job retry: %s)",
    async (nextJobWakeAt) => {
      const service = {
        close: vi.fn(),
        drainWorker: vi.fn(async () => 1),
        getNextJobWakeAt: () => nextJobWakeAt,
        getNextWakeAt: () => "2026-04-08T01:00:00.000Z",
        listJobFailureDiagnostics: vi.fn(() => []),
        listAccounts: vi.fn(() => []),
        runSchedulerOnce: vi.fn(async () => undefined),
      };
      mocks.createHostedRuntimeDeviceSyncService.mockReturnValue(service);
      const result = await withHostedMaintenanceNow("2026-04-08T00:00:00.000Z", () =>
        runHostedDeviceSyncPass(
          {
            connectionId: "connection_scheduled",
            eventId: "event_scheduled",
            kind: "device-sync.wake",
            occurredAt: "2026-04-08T00:00:00.000Z",
            reason: "reconcile_due",
            userId: "member_123",
          },
          maintenanceVaultRoot,
          DEVICE_SYNC_CONFIG,
          createMaintenanceDeviceSyncPortStub(),
          45_000,
          { retainFollowUpWakeUntilCheckpoint: true },
        )
      );
      expect(result.processedJobs).toBe(1);
      expect(result.skipped).toBe(false);
      expect(result.nextWakeAt).toBe(nextJobWakeAt);
      expect(result.postCheckpointRecord).toEqual(nextJobWakeAt
        ? { kind: "device-sync.dirty-processed-batch", nextWakeAt: nextJobWakeAt, records: [] }
        : null);
      expect(service.runSchedulerOnce).toHaveBeenCalledWith("local_scheduled_account");
    },
  );

  it("does not turn due provider cadence into a runtime-timer wake loop", async () => {
    await withHostedMaintenanceNow("2026-04-08T00:00:00.000Z", async () => {
      const runSchedulerOnce = vi.fn(async () => undefined);
      const service = {
        close: vi.fn(),
        drainWorker: vi.fn(async () => 0),
        getNextJobWakeAt: () => null,
        getNextWakeAt: () => "2026-04-08T00:00:00.000Z",
        listJobFailureDiagnostics: vi.fn(() => []),
        listAccounts: vi.fn(() => []),
        runSchedulerOnce,
      };
      mocks.createHostedRuntimeDeviceSyncService.mockReturnValue(service);
      mocks.resolveHostedDeviceSyncSchedulerAccountId.mockReturnValueOnce(null);
      mocks.resolveHostedDeviceSyncWakeLocalAccountId.mockReturnValueOnce(null);

      const result = await runHostedDeviceSyncPass(
        {
          eventId: "evt_due_provider_cadence_timer",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
      );

      assert.equal(result.nextWakeAt, null);
      expect(runSchedulerOnce).not.toHaveBeenCalled();
      expect(service.drainWorker).not.toHaveBeenCalled();
      expect(service.close).toHaveBeenCalledTimes(1);
    });
  });

  it("fails closed on control-plane reconcile failures when hosted device sync is configured", async () => {
    const close = vi.fn();
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => 3);

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });
    mocks.reconcileHostedDeviceSyncControlPlaneState.mockRejectedValue(
      new Error("reconcile failed"),
    );

    await expect(
      runHostedDeviceSyncPass(
        {
          eventId: "evt_reconcile_continue",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
      ),
    ).rejects.toThrow("reconcile failed");

    expect(runSchedulerOnce).toHaveBeenCalledTimes(1);
    expect(drainWorker).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("drains up to 100 device-sync jobs per pass when foreground yielding is unavailable", async () => {
    const close = vi.fn();
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => 100);

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => "2026-04-08T02:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T02:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });

    const result = await runHostedDeviceSyncPass(
      {
        eventId: "evt_device_sync_drain_cap",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      createMaintenanceDeviceSyncPortStub(),
      45_000,
    );

    assert.deepEqual(result, {
      nextWakeAt: "2026-04-08T02:00:00.000Z",
      postCheckpointRecord: null,
      processedJobs: 100,
      skipped: false,
    });
    expect(runSchedulerOnce).toHaveBeenCalledTimes(1);
    expect(drainWorker).toHaveBeenCalledTimes(1);
    expect(drainWorker).toHaveBeenCalledWith(
      100,
      "local_scheduled_account",
      expect.any(Object),
    );
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("reports a push-primary source that silently stopped delivering", async () => {
    const logRequests: HostedRuntimeLogRequest[] = [];

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close: vi.fn(),
      drainWorker: vi.fn(async () => 0),
      getNextJobWakeAt: () => "2026-04-08T02:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T02:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => [
        {
          id: "dsc_stalled",
          provider: "aggregator",
          status: "active",
          sources: [
            // The aggregator still reports this source connected and every
            // resource available; only the arrival gap shows it is dead.
            {
              displayName: null,
              firstSeenAt: "2026-04-01T00:00:00.000Z",
              lastDataAt: "2026-04-01T00:00:00.000Z",
              lastErrorCode: null,
              lastErrorMessage: null,
              lastSeenAt: "2026-04-08T00:00:00.000Z",
              resourceCount: 20,
              sourceProviderSlug: "garmin",
              status: "connected",
            },
            {
              displayName: null,
              firstSeenAt: "2026-04-01T00:00:00.000Z",
              lastDataAt: "2026-04-01T00:00:00.000Z",
              lastErrorCode: null,
              lastErrorMessage: null,
              lastSeenAt: "2026-04-08T00:00:00.000Z",
              resourceCount: 5,
              sourceProviderSlug: "oura",
              status: "connected",
            },
          ],
        },
      ]),
      runSchedulerOnce: vi.fn(async () => undefined),
    });

    await withHostedMaintenanceNow("2026-04-08T00:00:00.000Z", async () =>
      runHostedDeviceSyncPass(
        {
          eventId: "evt_device_sync_source_stalled",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
        {
          runtimeLogPlatform: {
            logPort: {
              async write(request) {
                logRequests.push(request);
                return { loggedCount: request.entries.length };
              },
            },
          },
        },
      )
    );

    const stalledEntries = logRequests
      .flatMap((request) => request.entries)
      .filter((entry) => entry.eventCode === "device-sync.source_stalled");

    assert.equal(stalledEntries.length, 1, "only the push-primary source is reported");
    const entry = stalledEntries[0];
    assert.ok(entry);
    assert.equal(entry.component, "device-sync");
    assert.equal(entry.level, "warn");
    assert.deepEqual(entry.redactedJson, {
      lastDataAt: "2026-04-01T00:00:00.000Z",
      provider: "aggregator",
      reason: "stopped_delivering",
      silentHours: 168,
      silentSinceAt: "2026-04-01T00:00:00.000Z",
      sourceProviderSlug: "garmin",
      thresholdHours: 36,
    });
  });

  it("completes the device-sync pass when source staleness reporting fails", async () => {
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close: vi.fn(),
      drainWorker: vi.fn(async () => 3),
      getNextJobWakeAt: () => "2026-04-08T02:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T02:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => {
        throw new Error("account projection unavailable");
      }),
      runSchedulerOnce: vi.fn(async () => undefined),
    });

    const result = await runHostedDeviceSyncPass(
      {
        eventId: "evt_device_sync_source_stalled_failure",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      createMaintenanceDeviceSyncPortStub(),
      45_000,
      {
        runtimeLogPlatform: {
          logPort: {
            async write(request) {
              return { loggedCount: request.entries.length };
            },
          },
        },
      },
    );

    // Observability must never cost the member their sync pass.
    assert.equal(result.skipped, false);
    assert.equal(result.processedJobs, 3);
  });

  it.each([
    { elapsedMs: 40_000, passTimeoutMs: 90_000, retentionBudgetMs: 45_000 },
    { elapsedMs: 60_000, passTimeoutMs: 90_000, retentionBudgetMs: 30_000 },
    { elapsedMs: 60_000, passTimeoutMs: 300_000, retentionBudgetMs: 45_000 },
    { elapsedMs: 60_000, passTimeoutMs: null, retentionBudgetMs: 45_000 },
  ])("runs bounded dense raw retention with the remaining pass budget: %j", async ({ elapsedMs, passTimeoutMs, retentionBudgetMs }) => {
    const close = vi.fn();
    const logRequests: HostedRuntimeLogRequest[] = [];
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => {
      vi.advanceTimersByTime(elapsedMs);
      return 2;
    });

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => "2026-04-08T02:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T02:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });
    mocks.pruneWearableDenseRawTimeseries.mockResolvedValueOnce({
      bytesAfter: 500,
      bytesBefore: 9_000,
      bytesFreed: 8_500,
      compactedReceiptCount: 0,
      denseRawBytesAfter: 500,
      denseRawBytesBefore: 9_000,
      denseRawBytesFreed: 8_500,
      hasMore: false,
      mutated: true,
      skippedCount: 1,
      tombstonedCanonicalArtifactCount: 0,
      tombstonedDenseRawArtifactCount: 2,
      touchedPaths: ["raw/integrations/wearable-provider/2026/04/import/01.json"],
    });

    const result = await withHostedMaintenanceNow("2026-04-08T00:00:00.000Z", async () =>
      runHostedDeviceSyncPass(
        {
          eventId: "evt_device_sync_dense_raw_retention",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        passTimeoutMs,
        {
          runtimeLogPlatform: {
            logPort: {
              async write(request) {
                logRequests.push(request);
                return {
                  loggedCount: request.entries.length,
                };
              },
            },
          },
        },
      )
    );

    assert.deepEqual(result, {
      nextWakeAt: "2026-04-08T02:00:00.000Z",
      postCheckpointRecord: null,
      processedJobs: 2,
      skipped: false,
    });
    await expectDenseRawRetentionMailboxWakeAt(null);
    expect(mocks.detectWearableStorageMigrationCandidates).not.toHaveBeenCalled();
    expect(mocks.pruneWearableDenseRawTimeseries).toHaveBeenCalledWith(expect.objectContaining({
      maxBytes: 512 * 1024 * 1024,
      maxFiles: 25,
      vaultRoot: maintenanceVaultRoot,
    }));
    assert.equal(
      mocks.pruneWearableDenseRawTimeseries.mock.calls[0]?.[0]?.deadlineMs,
      retentionBudgetMs,
    );

    await drainHostedRuntimeLogWritesBestEffort();
    assert.equal(logRequests.length, 1);
    const entry = logRequests[0]?.entries[0];
    assert.ok(entry);
    assert.equal(entry.component, "device-sync");
    assert.equal(entry.eventCode, "device-sync.dense_raw_retention");
    assert.equal(entry.level, "info");
    assert.equal(entry.phase, "invoke");
    assert.deepEqual(entry.redactedJson, {
      denseRawAfterBytes: 500,
      denseRawBeforeBytes: 9_000,
      denseRawFreedBytes: 8_500,
      hasMore: false,
      processedJobs: 2,
      skippedCount: 1,
      tombstonedDenseRawArtifactCount: 2,
    });
    assert.equal(JSON.stringify(entry).includes(maintenanceVaultRoot), false);
    assert.equal(JSON.stringify(entry).includes("sampleValues"), false);
  });

  it("schedules a near-term continuation when dense raw retention has more work", async () => {
    const close = vi.fn();
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => 0);

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });
    mocks.pruneWearableDenseRawTimeseries.mockResolvedValueOnce({
      bytesAfter: 1_000,
      bytesBefore: 10_000,
      bytesFreed: 9_000,
      compactedReceiptCount: 0,
      denseRawBytesAfter: 1_000,
      denseRawBytesBefore: 10_000,
      denseRawBytesFreed: 9_000,
      hasMore: true,
      mutated: true,
      skippedCount: 0,
      tombstonedCanonicalArtifactCount: 0,
      tombstonedDenseRawArtifactCount: 25,
      touchedPaths: ["raw/integrations/wearable-provider/2026/04/import/01.json"],
    });

    const result = await withHostedMaintenanceNow("2026-04-08T00:00:00.000Z", async () =>
      runHostedDeviceSyncPass(
        {
          eventId: "evt_device_sync_dense_raw_retention_more",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
      )
    );

    assert.equal(result.nextWakeAt, "2026-04-08T00:00:30.000Z");
    await expectDenseRawRetentionMailboxWakeAt("2026-04-08T00:00:30.000Z");
    expect(mocks.pruneWearableDenseRawTimeseries).toHaveBeenCalledWith(expect.objectContaining({
      maxBytes: 512 * 1024 * 1024,
      maxFiles: 25,
      vaultRoot: maintenanceVaultRoot,
    }));
  });

  it("keeps dense raw retention continuation across a hosted snapshot restore", async () => {
    const parentRoot = await mkdtemp(path.join(tmpdir(), "murph-dense-retention-snapshot-"));
    const vaultRoot = path.join(parentRoot, "vault");
    const operatorHomeRoot = path.join(parentRoot, "operator-home");
    const restoredWorkspaceRoot = path.join(parentRoot, "restored");

    try {
      await mkdir(operatorHomeRoot, { recursive: true });
      const close = vi.fn();
      mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
        close,
        drainWorker: vi.fn(async () => 0),
        getNextJobWakeAt: () => null,
        getNextWakeAt: () => null,
        listJobFailureDiagnostics: vi.fn(() => []),
        listAccounts: vi.fn(() => []),
        runSchedulerOnce: vi.fn(async () => undefined),
      });
      mocks.pruneWearableDenseRawTimeseries.mockResolvedValueOnce({
        bytesAfter: 1_000,
        bytesBefore: 10_000,
        bytesFreed: 9_000,
        compactedReceiptCount: 0,
        denseRawBytesAfter: 1_000,
        denseRawBytesBefore: 10_000,
        denseRawBytesFreed: 9_000,
        hasMore: true,
        mutated: true,
        skippedCount: 0,
        tombstonedCanonicalArtifactCount: 0,
        tombstonedDenseRawArtifactCount: 25,
        touchedPaths: ["raw/integrations/wearable-provider/2026/04/import/01.json"],
      });

      const result = await withHostedMaintenanceNow("2026-04-08T00:00:00.000Z", async () =>
        runHostedDeviceSyncPass(
          {
            eventId: "evt_device_sync_dense_raw_retention_snapshot",
            kind: "runtime.timer",
            occurredAt: "2026-04-08T00:00:00.000Z",
            triggerKind: "runtime_timer",
            userId: "member_123",
          },
          vaultRoot,
          DEVICE_SYNC_CONFIG,
          createMaintenanceDeviceSyncPortStub(),
          45_000,
        )
      );
      assert.equal(result.nextWakeAt, "2026-04-08T00:00:30.000Z");
      await expectDenseRawRetentionMailboxWakeAt("2026-04-08T00:00:30.000Z", vaultRoot);

      const snapshot = await snapshotHostedWorkspaceFixture({
        operatorHomeRoot,
        vaultRoot,
      });
      const restored = await restoreHostedWorkspaceFixture({
        bundle: snapshot.bundle,
        workspaceRoot: restoredWorkspaceRoot,
      });

      await expectDenseRawRetentionMailboxWakeAt(
        "2026-04-08T00:00:30.000Z",
        restored.vaultRoot,
      );
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      await rm(parentRoot, {
        force: true,
        recursive: true,
      });
    }
  });

  it("keeps the prearmed dense raw retention continuation when yielding after retention reports more work", async () => {
    const close = vi.fn();
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => 0);
    let shouldYieldNow = false;

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });
    mocks.pruneWearableDenseRawTimeseries.mockImplementationOnce(async (input: {
      shouldYield?: () => boolean;
    }) => {
      assert.equal(input.shouldYield?.(), false);
      shouldYieldNow = true;
      assert.equal(input.shouldYield?.(), true);
      return {
        bytesAfter: 1_000,
        bytesBefore: 10_000,
        bytesFreed: 9_000,
        compactedReceiptCount: 0,
        denseRawBytesAfter: 1_000,
        denseRawBytesBefore: 10_000,
        denseRawBytesFreed: 9_000,
        hasMore: true,
        mutated: true,
        skippedCount: 0,
        tombstonedCanonicalArtifactCount: 0,
        tombstonedDenseRawArtifactCount: 25,
        touchedPaths: ["raw/integrations/wearable-provider/2026/04/import/01.json"],
      };
    });

    const result = await withHostedMaintenanceNow("2026-04-08T00:00:00.000Z", async () =>
      runHostedDeviceSyncPass(
        {
          eventId: "evt_device_sync_dense_raw_retention_more_yield",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
        {
          shouldYield: () => shouldYieldNow,
        },
      )
    );

    assert.deepEqual(result, {
      nextWakeAt: "2026-04-08T00:00:30.000Z",
      postCheckpointRecord: null,
      processedJobs: 0,
      skipped: true,
    });
    await expectDenseRawRetentionMailboxWakeAt("2026-04-08T00:00:30.000Z");
  });

  it("clears the prearmed retry fence when a connection wake yields with retained continuation jobs", async () => {
    const close = vi.fn();
    let shouldYieldNow = false;
    const wake = {
      connectionId: "conn_yield_clear",
      eventId: "evt_device_sync_yield_clear_fence",
      kind: "device-sync.wake" as const,
      occurredAt: "2026-04-08T00:00:00.000Z",
      provider: "junction",
      reason: "reconcile_due" as const,
      userId: "member_123",
    };

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker: vi.fn(async () => {
        vi.advanceTimersByTime(300_000);
        shouldYieldNow = true;
        return 10;
      }),
      getNextJobWakeAt: () => "2026-04-08T00:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T00:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce: vi.fn(async () => undefined),
    });
    mocks.resolveHostedDeviceSyncWakeRecovery.mockReturnValue({
      retryAt: "2026-04-08T00:00:00.000Z",
      wake: {
        ...wake,
        hint: {
          jobs: [{
            availableAt: "2026-04-08T00:00:00.000Z",
            dedupeKey: "synthetic-remaining-job",
            kind: "resource",
            maxAttempts: 2,
            priority: 30,
          }],
        },
      },
    });

    const result = await withHostedMaintenanceNow("2026-04-08T00:00:00.000Z", async () =>
      runHostedDeviceSyncPass(
        wake,
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        HOSTED_DEVICE_SYNC_PASS_TIMEOUT_MS,
        {
          retainFollowUpWakeUntilCheckpoint: true,
          shouldYield: () => shouldYieldNow,
        },
      )
    );

    assert.equal(result.skipped, true);
    assert.equal(result.processedJobs, 10);
    assert.equal(result.nextWakeAt, "2026-04-08T00:05:30.000Z");
    assert.equal(result.postCheckpointRecord?.kind, "device-sync.dirty-processed-batch");
    if (result.postCheckpointRecord?.kind !== "device-sync.dirty-processed-batch") {
      throw new Error("Expected retained continuation postCheckpointRecord.");
    }
    assert.equal(result.postCheckpointRecord.retainMailboxItemUntil, "2026-04-08T00:05:30.000Z");
    await expectDenseRawRetentionMailboxWakeAt(null);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each(["runtime_timer", "dense_raw_retention_more"] as const)(
    "refreshes the prearmed retry fence on yield when follow-up maintenance still owns retry: %s",
    async (scenario) => {
      const close = vi.fn();
      let shouldYieldNow = false;

      mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
        close,
        drainWorker: vi.fn(async () => {
          if (scenario === "runtime_timer") {
            vi.advanceTimersByTime(300_000);
            shouldYieldNow = true;
          }
          return 0;
        }),
        getNextJobWakeAt: () => null,
        getNextWakeAt: () => null,
        listJobFailureDiagnostics: vi.fn(() => []),
        listAccounts: vi.fn(() => []),
        runSchedulerOnce: vi.fn(async () => undefined),
      });
      if (scenario === "dense_raw_retention_more") {
        mocks.pruneWearableDenseRawTimeseries.mockImplementationOnce(async () => {
          vi.advanceTimersByTime(300_000);
          shouldYieldNow = true;
          return {
            bytesAfter: 1_000,
            bytesBefore: 10_000,
            bytesFreed: 9_000,
            compactedReceiptCount: 0,
            denseRawBytesAfter: 1_000,
            denseRawBytesBefore: 10_000,
            denseRawBytesFreed: 9_000,
            hasMore: true,
            mutated: true,
            skippedCount: 0,
            tombstonedCanonicalArtifactCount: 0,
            tombstonedDenseRawArtifactCount: 5,
            touchedPaths: [],
          };
        });
      }

      const result = await withHostedMaintenanceNow("2026-04-08T00:00:00.000Z", async () =>
        runHostedDeviceSyncPass(
          scenario === "runtime_timer"
            ? {
                eventId: "evt_device_sync_timer_yield_refresh_fence",
                kind: "runtime.timer",
                occurredAt: "2026-04-08T00:00:00.000Z",
                triggerKind: "runtime_timer",
                userId: "member_123",
              }
            : {
                connectionId: "conn_yield_retention",
                eventId: "evt_device_sync_retention_yield_refresh_fence",
                kind: "device-sync.wake",
                occurredAt: "2026-04-08T00:00:00.000Z",
                provider: "junction",
                reason: "reconcile_due",
                userId: "member_123",
              },
          maintenanceVaultRoot,
          DEVICE_SYNC_CONFIG,
          createMaintenanceDeviceSyncPortStub(),
          HOSTED_DEVICE_SYNC_PASS_TIMEOUT_MS,
          {
            shouldYield: () => shouldYieldNow,
          },
        )
      );

      assert.equal(result.skipped, true);
      assert.equal(result.nextWakeAt, "2026-04-08T00:05:30.000Z");
      await expectDenseRawRetentionMailboxWakeAt("2026-04-08T00:05:30.000Z");
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it("does not start dense raw retention when the maintenance deadline is exhausted", async () => {
    const close = vi.fn();
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => {
      vi.advanceTimersByTime(90_000);
      return 0;
    });

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });

    const result = await withHostedMaintenanceNow("2026-04-08T00:00:00.000Z", async () =>
      runHostedDeviceSyncPass(
        {
          eventId: "evt_device_sync_dense_raw_retention_deadline",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        90_000,
      )
    );

    assert.deepEqual(result, {
      nextWakeAt: "2026-04-08T00:02:00.000Z",
      postCheckpointRecord: null,
      processedJobs: 0,
      skipped: false,
    });
    await expectDenseRawRetentionMailboxWakeAt("2026-04-08T00:02:00.000Z");
    expect(mocks.pruneWearableDenseRawTimeseries).not.toHaveBeenCalled();
    expect(mocks.detectWearableStorageMigrationCandidates).not.toHaveBeenCalled();
  });

  it("logs dense raw retention failures without blocking device-sync reconcile", async () => {
    const close = vi.fn();
    const logRequests: HostedRuntimeLogRequest[] = [];
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => 1);

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => "2026-04-08T02:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T02:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });
    mocks.pruneWearableDenseRawTimeseries.mockRejectedValueOnce(
      new Error(`repair failed for ${maintenanceVaultRoot}/raw/provider.json`),
    );

    const result = await withHostedMaintenanceNow("2026-04-08T00:00:00.000Z", async () =>
      runHostedDeviceSyncPass(
        {
          eventId: "evt_device_sync_dense_raw_retention_failure",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
        {
          runtimeLogPlatform: {
            logPort: {
              async write(request) {
                logRequests.push(request);
                return {
                  loggedCount: request.entries.length,
                };
              },
            },
          },
        },
      )
    );

    assert.deepEqual(result, {
      nextWakeAt: "2026-04-08T00:00:30.000Z",
      postCheckpointRecord: null,
      processedJobs: 1,
      skipped: false,
    });
    await expectDenseRawRetentionMailboxWakeAt("2026-04-08T00:00:30.000Z");
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).toHaveBeenCalledTimes(1);
    assert.equal(logRequests.length, 1);
    const entry = logRequests[0]?.entries[0];
    assert.ok(entry);
    assert.equal(entry.eventCode, "device-sync.dense_raw_retention");
    assert.equal(entry.level, "warn");
    assert.equal(JSON.stringify(entry).includes(maintenanceVaultRoot), false);
    assert.deepEqual(entry.redactedJson, {
      errorSummary: "repair failed for <redacted-path>",
      failed: true,
      hasMore: true,
      processedJobs: 1,
    });
  });

  it("returns a bounded batch dirty ack post-checkpoint record when multiple dirty states are handed off", async () => {
    const close = vi.fn();
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => 0);

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });
    mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValueOnce({
      hostedToLocalAccountIds: new Map(),
      localToHostedAccountIds: new Map(),
      observedTokenVersions: new Map(),
      pendingDirtyAcks: [
        {
          completedImports: [{
            dirtyPayloadId: "dsp_1",
            importCompletedAt: "2026-08-20T09:00:00.000Z",
            resource: "steps",
            sourceProviderSlug: "apple_health_kit",
          }],
          connectionId: "dsc_dirty_batch_1",
          nextWakeAt: "2026-04-08T00:05:00.000Z",
          processedDirtyPayloadIds: ["dsp_1"],
          processedRevision: "11",
        },
        {
          connectionId: "dsc_dirty_batch_2",
          nextWakeAt: "2026-04-08T00:03:00.000Z",
          processedDirtyPayloadIds: ["dsp_2", "dsp_3"],
          processedRevision: "12",
        },
      ],
      pendingDirtyPayloadJobs: [],
      snapshot: {
        connections: [],
        schema: "murph.hosted-device-sync-runtime-snapshot.v1",
      },
    });

    const result = await runHostedDeviceSyncPass(
      {
        eventId: "evt_device_sync_dirty_batch_ack",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      createMaintenanceDeviceSyncPortStub(),
      45_000,
    );

    assert.deepEqual(result.postCheckpointRecord, {
      kind: "device-sync.dirty-processed-batch",
      nextWakeAt: "2026-04-08T00:03:00.000Z",
      records: [
        {
          completedImports: [{
            dirtyPayloadId: "dsp_1",
            importCompletedAt: "2026-08-20T09:00:00.000Z",
            resource: "steps",
            sourceProviderSlug: "apple_health_kit",
          }],
          connectionId: "dsc_dirty_batch_1",
          nextWakeAt: "2026-04-08T00:05:00.000Z",
          processedDirtyPayloadIds: ["dsp_1"],
          processedRevision: "11",
        },
        {
          connectionId: "dsc_dirty_batch_2",
          nextWakeAt: "2026-04-08T00:03:00.000Z",
          processedDirtyPayloadIds: ["dsp_2", "dsp_3"],
          processedRevision: "12",
        },
      ],
    });
    assert.deepEqual(result.stagedDirtyAcks, [
      {
        completedImports: [{
          dirtyPayloadId: "dsp_1",
          importCompletedAt: "2026-08-20T09:00:00.000Z",
          resource: "steps",
          sourceProviderSlug: "apple_health_kit",
        }],
        connectionId: "dsc_dirty_batch_1",
        nextWakeAt: "2026-04-08T00:05:00.000Z",
        processedDirtyPayloadIds: ["dsp_1"],
        processedRevision: "11",
      },
      {
        connectionId: "dsc_dirty_batch_2",
        nextWakeAt: "2026-04-08T00:03:00.000Z",
        processedDirtyPayloadIds: ["dsp_2", "dsp_3"],
        processedRevision: "12",
      },
    ]);
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("carries the local retry wake into a retained dirty payload acknowledgement", async () => {
    // A generic runtime timer has no connection-scoped scheduler authority.
    mocks.resolveHostedDeviceSyncSchedulerAccountId.mockReturnValue(null);
    mocks.resolveHostedDeviceSyncWakeLocalAccountId.mockReturnValue(null);
    const close = vi.fn();
    const retryAt = "2026-04-08T00:05:00.000Z";
    const service = {
      close,
      drainWorker: vi.fn(async () => 0),
      getNextJobWakeAt: () => retryAt,
      getNextWakeAt: () => retryAt,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce: vi.fn(async () => undefined),
    };
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue(service);
    mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValueOnce({
      hostedToLocalAccountIds: new Map(),
      localToHostedAccountIds: new Map(),
      observedTokenVersions: new Map(),
      pendingDirtyAcks: [{
        connectionId: "dsc_retry_pending",
        nextWakeAt: null,
        processedRevision: "13",
      }],
      pendingDirtyPayloadJobs: [{
        connectionId: "dsc_retry_pending",
        dirtyPayloadId: "dsp_retry_pending",
        jobId: "dsj_retry_pending",
        processedRevision: "13",
      }],
      snapshot: {
        connections: [],
        schema: "murph.hosted-device-sync-runtime-snapshot.v1",
      },
    });

    const result = await runHostedDeviceSyncPass(
      {
        eventId: "evt_device_sync_retry_pending",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      createMaintenanceDeviceSyncPortStub(),
      45_000,
    );

    assert.deepEqual(result, {
      nextWakeAt: retryAt,
      postCheckpointRecord: {
        connectionId: "dsc_retry_pending",
        kind: "device-sync.dirty-processed",
        nextWakeAt: retryAt,
        processedRevision: "13",
      },
      processedJobs: 0,
      skipped: false,
      stagedDirtyAcks: [{
        connectionId: "dsc_retry_pending",
        nextWakeAt: retryAt,
        processedRevision: "13",
      }],
    });
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).toHaveBeenCalledTimes(1);
    expect(service.runSchedulerOnce).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("retains an exact connection wake while that connection has local retry work", async () => {
    const retryAt = "2026-04-08T00:05:00.000Z";
    const service = {
      close: vi.fn(),
      drainWorker: vi.fn(async () => 1),
      getNextJobWakeAt: () => retryAt,
      getNextWakeAt: () => retryAt,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce: vi.fn(async () => undefined),
    };
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue(service);
    mocks.requireHostedRuntimeDeviceSyncStore.mockReturnValue({
      getAccountById: (accountId: string) =>
        accountId === "local_retry_account" ? { provider: "oura" } : null,
      listPendingJobsForAccount: () => [{
              accountId: "local_retry_account",
              attempts: 1,
              availableAt: retryAt,
              createdAt: "2026-04-08T00:00:00.000Z",
              dedupeKey: "initial-history",
              finishedAt: null,
              id: "job_exact_retry",
              kind: "resource",
              lastErrorCode: "PROVIDER_RETRYABLE",
              lastErrorMessage: "retryable",
              leaseExpiresAt: null,
              leaseOwner: null,
              maxAttempts: 5,
              payload: {
                windowEnd: "2026-04-08T00:00:00.000Z",
                windowStart: "2025-10-10T00:00:00.000Z",
              },
              priority: 0,
              provider: "oura",
              startedAt: "2026-04-08T00:00:00.000Z",
              status: "queued",
              updatedAt: retryAt,
            }],
      readNextJobWakeAtForAccount: (accountId: string) =>
        accountId === "local_retry_account" ? retryAt : null,
    });
    mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValueOnce({
      hostedToLocalAccountIds: new Map([
        ["hosted_retry_connection", "local_retry_account"],
      ]),
      localToHostedAccountIds: new Map([
        ["local_retry_account", "hosted_retry_connection"],
      ]),
      observedTokenVersions: new Map(),
      pendingDirtyAcks: [],
      pendingDirtyPayloadJobs: [],
      snapshot: null,
    });
    mocks.resolveHostedDeviceSyncWakeRecovery.mockReturnValue({
      retryAt,
      wake: {
        connectionId: "hosted_retry_connection",
        eventId: "evt_device_sync_exact_retry",
        expectedConnectedAt: "2026-04-08T00:00:00.000Z",
        hint: {
          jobs: [{
            availableAt: retryAt,
            dedupeKey: "initial-history",
            kind: "resource",
            maxAttempts: 4,
            payload: {
              windowEnd: "2026-04-08T00:00:00.000Z",
              windowStart: "2025-10-10T00:00:00.000Z",
            },
          }],
        },
        kind: "device-sync.wake",
        occurredAt: "2026-04-08T00:00:00.000Z",
        provider: "oura",
        reason: "connected",
        userId: "member_123",
      },
    });

    const result = await runHostedDeviceSyncPass(
      {
        connectionId: "hosted_retry_connection",
        eventId: "evt_device_sync_exact_retry",
        expectedConnectedAt: "2026-04-08T00:00:00.000Z",
        hint: {
          jobs: [{
            dedupeKey: "initial-history",
            kind: "resource",
            payload: {
              windowEnd: "2026-04-08T00:00:00.000Z",
              windowStart: "2025-10-10T00:00:00.000Z",
            },
          }],
        },
        kind: "device-sync.wake",
        occurredAt: "2026-04-08T00:00:00.000Z",
        provider: "oura",
        reason: "connected",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      createMaintenanceDeviceSyncPortStub(),
      45_000,
    );

    assert.deepEqual(result.postCheckpointRecord, {
      kind: "device-sync.dirty-processed-batch",
      records: [],
      retainMailboxItemUntil: retryAt,
      retainedWake: {
        connectionId: "hosted_retry_connection",
        eventId: "evt_device_sync_exact_retry",
        expectedConnectedAt: "2026-04-08T00:00:00.000Z",
        hint: {
          jobs: [{
            availableAt: retryAt,
            dedupeKey: "initial-history",
            kind: "resource",
            maxAttempts: 4,
            payload: {
              windowEnd: "2026-04-08T00:00:00.000Z",
              windowStart: "2025-10-10T00:00:00.000Z",
            },
          }],
        },
        kind: "device-sync.wake",
        occurredAt: "2026-04-08T00:00:00.000Z",
        provider: "oura",
        reason: "connected",
        userId: "member_123",
      },
    });
    assert.equal(result.nextWakeAt, retryAt);
  });

  it("yields before dirty control-plane fetch when foreground input is waiting", async () => {
    const close = vi.fn();
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => 0);
    const shouldYield = vi.fn(() => true);

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });

    const result = await withHostedMaintenanceNow(
      "2026-04-08T00:00:00.000Z",
      () => runHostedDeviceSyncPass(
        {
          eventId: "evt_yield_before_dirty_fetch",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
        { shouldYield },
      ),
    );

    assert.deepEqual(result, {
      nextWakeAt: "2026-04-08T00:00:30.000Z",
      postCheckpointRecord: null,
      processedJobs: 0,
      skipped: true,
    });
    expect(mocks.syncHostedDeviceSyncControlPlaneState).not.toHaveBeenCalled();
    expect(runSchedulerOnce).not.toHaveBeenCalled();
    expect(drainWorker).not.toHaveBeenCalled();
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).not.toHaveBeenCalled();
    await expectDenseRawRetentionMailboxWakeAt(null);
    expect(close).not.toHaveBeenCalled();
  });

  it("carries staged dirty acks when foreground input arrives after dirty fetch", async () => {
    const close = vi.fn();
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => 0);
    const shouldYield = vi.fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockReturnValue(true);

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => "2026-04-08T02:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T02:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });
    mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValueOnce({
      hostedToLocalAccountIds: new Map(),
      localToHostedAccountIds: new Map(),
      observedTokenVersions: new Map(),
      pendingDirtyAcks: [{
        connectionId: "dsc_yield_after_fetch",
        nextWakeAt: null,
        processedRevision: "41",
      }],
      pendingDirtyPayloadJobs: [{
        connectionId: "dsc_yield_after_fetch",
        dirtyPayloadId: "dsp_yield_after_fetch",
        jobId: "dsj_yield_after_fetch",
        processedRevision: "41",
      }],
      snapshot: {
        connections: [],
        schema: "murph.hosted-device-sync-runtime-snapshot.v1",
      },
    });

    const result = await withHostedMaintenanceNow(
      "2026-04-08T00:00:00.000Z",
      () => runHostedDeviceSyncPass(
        {
          eventId: "evt_yield_after_dirty_fetch",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
        { shouldYield },
      ),
    );

    assert.deepEqual(result, {
      nextWakeAt: "2026-04-08T00:00:30.000Z",
      postCheckpointRecord: {
        connectionId: "dsc_yield_after_fetch",
        kind: "device-sync.dirty-processed",
        nextWakeAt: "2026-04-08T00:00:30.000Z",
        processedRevision: "41",
      },
      processedJobs: 0,
      skipped: true,
      stagedDirtyAcks: [{
        connectionId: "dsc_yield_after_fetch",
        nextWakeAt: "2026-04-08T00:00:30.000Z",
        processedRevision: "41",
      }],
    });
    expect(mocks.syncHostedDeviceSyncControlPlaneState).toHaveBeenCalledTimes(1);
    expect(runSchedulerOnce).not.toHaveBeenCalled();
    expect(drainWorker).not.toHaveBeenCalled();
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("carries staged dirty acks when foreground input arrives after scheduler work", async () => {
    const close = vi.fn();
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => 0);
    const shouldYield = vi.fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockReturnValue(true);

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => "2026-04-08T02:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T02:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });
    mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValueOnce({
      hostedToLocalAccountIds: new Map(),
      localToHostedAccountIds: new Map(),
      observedTokenVersions: new Map(),
      pendingDirtyAcks: [{
        connectionId: "dsc_yield_after_scheduler",
        nextWakeAt: "2026-04-08T00:06:00.000Z",
        processedDirtyPayloadIds: ["dsp_scheduler"],
        processedRevision: "42",
      }],
      pendingDirtyPayloadJobs: [],
      snapshot: {
        connections: [],
        schema: "murph.hosted-device-sync-runtime-snapshot.v1",
      },
    });

    const result = await withHostedMaintenanceNow(
      "2026-04-08T00:00:00.000Z",
      () => runHostedDeviceSyncPass(
        {
          eventId: "evt_yield_after_scheduler",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
        { shouldYield },
      ),
    );

    assert.deepEqual(result, {
      nextWakeAt: "2026-04-08T00:00:30.000Z",
      postCheckpointRecord: {
        connectionId: "dsc_yield_after_scheduler",
        kind: "device-sync.dirty-processed",
        nextWakeAt: "2026-04-08T00:06:00.000Z",
        processedDirtyPayloadIds: ["dsp_scheduler"],
        processedRevision: "42",
      },
      processedJobs: 0,
      skipped: true,
      stagedDirtyAcks: [{
        connectionId: "dsc_yield_after_scheduler",
        nextWakeAt: "2026-04-08T00:06:00.000Z",
        processedDirtyPayloadIds: ["dsp_scheduler"],
        processedRevision: "42",
      }],
    });
    expect(mocks.syncHostedDeviceSyncControlPlaneState).toHaveBeenCalledTimes(1);
    expect(runSchedulerOnce).toHaveBeenCalledTimes(1);
    expect(drainWorker).not.toHaveBeenCalled();
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("yields device-sync worker draining between jobs when requested", async () => {
    const close = vi.fn();
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn()
      .mockResolvedValueOnce(1)
      .mockResolvedValue(0);
    const shouldYield = vi.fn(() => drainWorker.mock.calls.length > 0);

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => "2026-04-08T02:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T02:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });

    const result = await withHostedMaintenanceNow(
      "2026-04-08T00:00:00.000Z",
      () => runHostedDeviceSyncPass(
        {
          eventId: "evt_yield_device_sync",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
        {
          shouldYield,
        },
      ),
    );

    assert.deepEqual(result, {
      nextWakeAt: "2026-04-08T00:00:30.000Z",
      postCheckpointRecord: null,
      processedJobs: 1,
      skipped: true,
    });
    expect(runSchedulerOnce).toHaveBeenCalledTimes(1);
    expect(drainWorker).toHaveBeenCalledTimes(1);
    expect(drainWorker).toHaveBeenCalledWith(
      HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT,
      "local_scheduled_account",
      expect.any(Object),
    );
    expect(shouldYield).toHaveBeenCalled();
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("reports completed rows before a later bounded drain failure", async () => {
    const close = vi.fn();
    const observedProgress: number[] = [];
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async (
      _limit: number,
      _accountId?: string,
      options?: { onProcessedJobRows?: (processedJobRows: number) => void },
    ) => {
      options?.onProcessedJobRows?.(1);
      throw new Error("synthetic bounded drain failure");
    });

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => "2026-04-08T02:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T02:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });

    await expect(runHostedDeviceSyncPass(
      {
        eventId: "evt_device_sync_partial_progress_failure",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      createMaintenanceDeviceSyncPortStub(),
      45_000,
      {
        onProcessedJobs: (processedJobs) => observedProgress.push(processedJobs),
      },
    )).rejects.toThrow("synthetic bounded drain failure");

    expect(drainWorker).toHaveBeenCalledWith(
      HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT,
      "local_scheduled_account",
      expect.any(Object),
    );
    expect(observedProgress).toEqual([1]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("caps the yield-aware device-sync drain path in one bounded service call", async () => {
    const close = vi.fn();
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn(async () => HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT);
    const shouldYield = vi.fn(() => false);

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      listJobFailureDiagnostics: vi.fn(() => []),
      listAccounts: vi.fn(() => []),
      runSchedulerOnce,
    });

    const result = await runHostedDeviceSyncPass(
      {
        eventId: "evt_yield_device_sync_drain_cap",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      createMaintenanceDeviceSyncPortStub(),
      45_000,
      {
        shouldYield,
      },
    );

    assert.deepEqual(result, {
      nextWakeAt: null,
      postCheckpointRecord: null,
      processedJobs: 100,
      skipped: false,
    });
    expect(runSchedulerOnce).toHaveBeenCalledTimes(1);
    expect(drainWorker).toHaveBeenCalledTimes(1);
    expect(drainWorker).toHaveBeenCalledWith(
      HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT,
      "local_scheduled_account",
      expect.any(Object),
    );
    expect(shouldYield).toHaveBeenCalled();
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("keeps the yielded device-sync retry delay when released jobs are immediately due", async () => {
    const close = vi.fn();
    const runSchedulerOnce = vi.fn(async () => undefined);
    const drainWorker = vi.fn()
      .mockResolvedValueOnce(1)
      .mockResolvedValue(0);
    const shouldYield = vi.fn(() => drainWorker.mock.calls.length > 0);

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => "2026-04-08T00:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T00:00:00.000Z",
      runSchedulerOnce,
    });

    const result = await withHostedMaintenanceNow(
      "2026-04-08T00:01:00.000Z",
      () => runHostedDeviceSyncPass(
        {
          eventId: "evt_yield_device_sync_due_now",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
        {
          shouldYield,
        },
      ),
    );

    assert.deepEqual(result, {
      nextWakeAt: "2026-04-08T00:01:30.000Z",
      postCheckpointRecord: null,
      processedJobs: 1,
      skipped: true,
    });
    expect(runSchedulerOnce).toHaveBeenCalledTimes(1);
    expect(drainWorker).toHaveBeenCalledTimes(1);
    expect(mocks.reconcileHostedDeviceSyncControlPlaneState).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  const timeoutDetails = {
    providerRequestTimeoutMs: 12_000,
    providerRequestElapsedMs: 12_004,
    providerRequestAttempt: 1,
    providerRequestStage: "response_body",
    providerResponseHeadersPresent: true,
  };
  // Optional request metadata must not displace the finite timeout evidence.
  const requestDetails = {
    providerRequestAuthKind: "provider_config_api_key_header",
    providerRequestAuthPlacement: "headers",
    providerRequestBodyFieldNames: "none",
    providerRequestBodyKind: "none",
    providerRequestCandidateAliasSource: "id",
    providerRequestContentType: "none",
    providerRequestEndpointKind: "junction_user_providers",
    providerRequestMethod: "GET",
    providerRequestQueryParameterNames: "none",
    providerResponseErrorCode: "temporarily_unavailable",
    providerResponseShapeKind: "json_object",
  };

  it.each<{
    code: string;
    expectedReason?: string;
    exhausted?: boolean;
    label: string;
    reason?: unknown;
    extraDetails?: Record<string, unknown>;
    expectedExtra?: Record<string, unknown>;
  }>([
    { label: "ordinary failure", code: "SYNC_JOB_FAILED" },
    {
      label: "timeout evidence survives request metadata",
      code: "JUNCTION_API_REQUEST_TIMEOUT",
      extraDetails: { ...requestDetails, ...timeoutDetails },
      expectedExtra: { ...requestDetails, ...timeoutDetails },
    },
    {
      label: "unbounded timeout evidence is rejected",
      code: "JUNCTION_API_REQUEST_TIMEOUT",
      extraDetails: { ...requestDetails,
        providerRequestTimeoutMs: 300_001, providerRequestElapsedMs: Infinity,
        providerRequestAttempt: 101, providerRequestStage: "synthetic-private-stage",
        providerResponseHeadersPresent: "true" },
      expectedExtra: requestDetails,
    },
    {
      label: "malformed timeout evidence is rejected",
      code: "JUNCTION_API_REQUEST_TIMEOUT",
      extraDetails: { ...requestDetails,
        providerRequestTimeoutMs: "12000", providerRequestElapsedMs: NaN,
        providerRequestAttempt: 1.5, providerRequestStage: ["response_body"],
        providerResponseHeadersPresent: 1 },
      expectedExtra: requestDetails,
    },
    {
      label: "timeout evidence on another failure is rejected",
      code: "SYNC_JOB_FAILED",
      extraDetails: { ...requestDetails, ...timeoutDetails },
      expectedExtra: requestDetails,
    },
    ...[false, true].map((shape) => ({
      label: `calendar record shape ${shape}`, code: "JUNCTION_CALENDAR_REFRESH_INCOMPLETE_NORMALIZATION",
      extraDetails: { normalizationRecordExpanded: shape }, expectedExtra: { normalizationRecordExpanded: shape },
    })),
    ...["explicit_calendar", "timestamp_calendar", "source_offset", "vault_timezone", "utc", "missing"].map((basis) => ({
      label: `calendar day basis ${basis}`, code: "JUNCTION_CALENDAR_REFRESH_INCOMPLETE_NORMALIZATION",
      extraDetails: { normalizationDayBasis: basis }, expectedExtra: { normalizationDayBasis: basis },
    })),
    ...["before", "equal", "after", "missing"].map((relation) => ({
      label: `calendar day relation ${relation}`, code: "JUNCTION_CALENDAR_REFRESH_INCOMPLETE_NORMALIZATION",
      extraDetails: { normalizationUtcDayRelation: relation, normalizationResolvedDayRelation: relation },
      expectedExtra: { normalizationUtcDayRelation: relation, normalizationResolvedDayRelation: relation },
    })),
    {
      label: "private calendar details are omitted", code: "JUNCTION_CALENDAR_REFRESH_INCOMPLETE_NORMALIZATION",
      extraDetails: { normalizationRecordExpanded: "synthetic-private-shape", normalizationDayBasis: "synthetic-private-timezone", normalizationUtcDayRelation: "2026-04-21", normalizationResolvedDayRelation: -14400 },
    },
    {
      label: "calendar details on another failure are omitted", code: "SYNC_JOB_FAILED",
      extraDetails: { normalizationRecordExpanded: true, normalizationDayBasis: "source_offset", normalizationUtcDayRelation: "equal", normalizationResolvedDayRelation: "before" },
    },
    {
      label: "oxygen classification", code: "JUNCTION_CALENDAR_REFRESH_INCOMPLETE_NORMALIZATION",
      extraDetails: { normalizationValueKind: "number", normalizationValueRange: "zero", normalizationUnitKind: "percent", validationRetryDelayMs: 1_800_000 },
      expectedExtra: { normalizationValueKind: "number", normalizationValueRange: "zero", normalizationUnitKind: "percent", validationRetryDelayMs: 1_800_000 },
    },
    ...["below_range", "above_range_up_to_10x", "above_range_10x_to_1000x", "above_range_over_1000x"].map((range) => ({
      label: `sparse interval magnitude ${range}`, code: "JUNCTION_CALENDAR_REFRESH_INCOMPLETE_NORMALIZATION",
      extraDetails: { normalizationFailureReason: "sparse_interval.value_out_of_range", normalizationValueKind: "number", normalizationValueRange: range, normalizationUnitKind: "mg", validationRetryDelayMs: 1_800_000 },
      expectedExtra: { normalizationFailureReason: "sparse_interval.value_out_of_range", normalizationValueKind: "number", normalizationValueRange: range, normalizationUnitKind: "mg", validationRetryDelayMs: 1_800_000 },
    })),
    ...["g", "ml", "l", "min", "s"].map((unit) => ({
      label: `sparse interval unit ${unit}`, code: "JUNCTION_CALENDAR_REFRESH_INCOMPLETE_NORMALIZATION",
      extraDetails: { normalizationUnitKind: unit },
      expectedExtra: { normalizationUnitKind: unit },
    })),
    {
      label: "unsafe oxygen classification", code: "JUNCTION_CALENDAR_REFRESH_INCOMPLETE_NORMALIZATION",
      extraDetails: { normalizationValueKind: "synthetic-private-value", normalizationValueRange: 150, normalizationUnitKind: { raw: "synthetic-private-unit" }, validationRetryDelayMs: -1 },
    },
    ...[
      { label: "valid queued reason", reason: "sample_count_mismatch", expectedReason: "sample_count_mismatch" },
      { label: "valid exhausted reason", reason: "summary_identity_incomplete", expectedReason: "summary_identity_incomplete", exhausted: true },
      { label: "ECG matching counts", reason: "voltage_source_mismatch", expectedReason: "voltage_source_mismatch",
        extraDetails: { junctionEcgPageCount: 2, junctionEcgGroupCount: 3, junctionEcgProviderMatchGroupCount: 3,
          junctionEcgInstanceMatchGroupCount: 0, junctionEcgMatchedGroupCount: 0, validationRetryDelayMs: 1_800_000 },
        expectedExtra: { junctionEcgPageCount: 2, junctionEcgGroupCount: 3, junctionEcgProviderMatchGroupCount: 3,
          junctionEcgInstanceMatchGroupCount: 0, junctionEcgMatchedGroupCount: 0, validationRetryDelayMs: 1_800_000 } },
      { label: "invalid ECG counts", reason: "voltage_source_mismatch", expectedReason: "voltage_source_mismatch",
        extraDetails: { junctionEcgPageCount: -1, junctionEcgGroupCount: 100_002,
          junctionEcgProviderMatchGroupCount: "3", junctionEcgInstanceMatchGroupCount: 0.5, junctionEcgMatchedGroupCount: null } },
      // "ECG matching counts" above models an older producer: the missing-instance field stays absent.
      { label: "ECG absent-instance count", reason: "voltage_source_mismatch", expectedReason: "voltage_source_mismatch",
        extraDetails: { junctionEcgProviderMatchGroupCount: 3, junctionEcgInstanceMatchGroupCount: 0,
          junctionEcgInstanceMissingGroupCount: 2 },
        expectedExtra: { junctionEcgProviderMatchGroupCount: 3, junctionEcgInstanceMatchGroupCount: 0,
          junctionEcgInstanceMissingGroupCount: 2 } },
      ...[100_002, -1, 0.5, Infinity, "2", "synthetic-private-ecg-device", null].map((value) => ({
        label: `invalid ECG absent-instance count ${String(value)}`,
        reason: "voltage_source_mismatch", expectedReason: "voltage_source_mismatch",
        extraDetails: { junctionEcgInstanceMissingGroupCount: value } })),
      { label: "missing reason" },
      { label: "unknown token", reason: "unknown_binding_reason" },
      { label: "freeform reason", reason: "synthetic-private-ecg detail" },
      { label: "padded reason", reason: " sample_count_mismatch " },
      { label: "null reason", reason: null },
      { label: "numeric reason", reason: 123 },
      { label: "array reason", reason: ["sample_count_mismatch"] },
      { label: "object reason", reason: { reason: "sample_count_mismatch" } },
    ].map((entry) => ({ ...entry, code: "JUNCTION_ECG_RECORDING_BINDING_INCOMPLETE" })),
    { label: "reason on another failure", code: "SYNC_JOB_FAILED", reason: "sample_count_mismatch" },
  ])("emits exactly one sanitized job-failed event: $label", async ({ code, expectedReason, exhausted = false, reason, extraDetails = {}, expectedExtra = {} }) => {
    const ecgFailure = code === "JUNCTION_ECG_RECORDING_BINDING_INCOMPLETE";
    const provider = ecgFailure || code === "JUNCTION_CALENDAR_REFRESH_INCOMPLETE_NORMALIZATION"
      || code === "JUNCTION_API_REQUEST_TIMEOUT" ? "junction" : "whoop";
    const sensitiveEcgDetails = {
      junctionEcgActualRecordingCount: 987_001,
      junctionEcgActualSampleCount: 987_002,
      junctionEcgExpectedRecordingCount: 987_003,
      junctionEcgExpectedSampleCount: 987_004,
      junctionEcgMaxRecordingCount: 987_005,
      junctionEcgMaxSampleCount: 987_006,
      recordingId: "synthetic-private-ecg-recording",
      sampleId: "synthetic-private-ecg-sample",
      rawError: "synthetic-private-ecg-error",
      url: "https://example.test/synthetic-private-ecg",
      path: "/tmp/synthetic-private-ecg",
      payload: { voltage: "synthetic-private-ecg-payload" },
    };
    const close = vi.fn();
    const drainWorker = vi.fn(async () => 1);
    const runSchedulerOnce = vi.fn(async () => undefined);
    const logRequests: HostedRuntimeLogRequest[] = [];

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => "2026-04-08T02:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T02:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => [
        {
          accountId: "local_account_sensitive",
          accountStatus: null,
          attempts: exhausted ? 5 : 1,
          code,
          provider,
          details: {
            ...sensitiveEcgDetails,
            ...(reason === undefined ? {} : { junctionEcgBindingReason: reason }),
            ...extraDetails,
            failureCauseCode: "UND_ERR_CONNECT_TIMEOUT",
            failureErrorCause: "Connect Timeout Error",
            failureErrorName: "TypeError",
            junctionWorkoutStreamMaxTimestampCount: 100_000,
            junctionWorkoutStreamTimestampCardinalityKind: "over_limit",
            junctionWorkoutStreamTimestampCount: 100_127,
            normalizationFailureReason: extraDetails.normalizationFailureReason ?? "temporal.timestamp_invalid",
            normalizationRowOrdinal: 3,
            normalizationSourceProvider: "garmin",
            normalizationTimestampKind: "invalid",
            normalizationTimestampSemantics: "unknown",
            providerHttpStatus: 503,
            providerResponseErrorDescription: "Provider temporarily unavailable.",
          },
          jobDisposition: exhausted ? "dead" : "queued",
          jobKind: "reconcile",
          maxAttempts: 5,
          remainingAttempts: exhausted ? 0 : 4,
          retryable: true,
        },
      ]),
      listAccounts: vi.fn(() => [
        {
          id: "local_account_sensitive",
          lastErrorCode: code,
          lastErrorMessage:
            "Importer failed reading file://<fixture-path> for owner@example.test with access_token=<fixture-secret>.",
          lastSyncCompletedAt: null,
          lastSyncErrorAt: "2026-04-08T00:00:03.000Z",
          lastSyncStartedAt: "2026-04-08T00:00:01.000Z",
          nextReconcileAt: "2026-04-08T02:00:00.000Z",
          provider,
          setupPhase: null,
          status: "active",
        },
      ]),
      runSchedulerOnce,
    });
    mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValue({
      hostedToLocalAccountIds: new Map([
        ["hosted_connection_sensitive", "local_account_sensitive"],
      ]),
      localToHostedAccountIds: new Map([
        ["local_account_sensitive", "hosted_connection_sensitive"],
      ]),
      observedTokenVersions: new Map(),
      pendingDirtyAcks: [],
      pendingDirtyPayloadJobs: [],
      snapshot: {
        connections: [
          {
            connection: {
              id: "hosted_connection_sensitive",
            },
            localState: {
              lastErrorCode: null,
              lastErrorMessage: null,
              lastSyncCompletedAt: null,
              lastSyncErrorAt: null,
              lastSyncStartedAt: null,
            },
          },
        ],
      },
    });

    const result = await runHostedDeviceSyncPass(
      {
        eventId: "evt_device_sync_failure_log",
        hint: null,
        kind: "device-sync.wake",
        occurredAt: "2026-04-08T00:00:00.000Z",
        reason: "webhook_hint",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      createMaintenanceDeviceSyncPortStub(),
      45_000,
      {
        runtimeLogPlatform: {
          logPort: {
            async write(request) {
              logRequests.push(parseHostedRuntimeLogRequest(request));
              return {
                loggedCount: request.entries.length,
              };
            },
          },
        },
      },
    );

    assert.deepEqual(result, {
      nextWakeAt: "2026-04-08T02:00:00.000Z",
      postCheckpointRecord: null,
      processedJobs: 1,
      skipped: false,
    });
    const jobFailureEntries = logRequests
      .flatMap((request) => request.entries)
      .filter((entry) => entry.eventCode === "device-sync.job_failed");
    assert.equal(jobFailureEntries.length, 1);
    const entry = jobFailureEntries[0];
    assert.ok(entry);
    assert.equal(entry.component, "device-sync");
    assert.equal(entry.errorCode, code);
    assert.equal(entry.eventCode, "device-sync.job_failed");
    assert.equal(entry.level, "warn");
    assert.equal(entry.phase, "invoke");
    assert.deepEqual(entry.redactedJson, {
      failureCode: code,
      failureDisposition: exhausted ? "dead" : "queued",
      failureEventOrigin: "worker_attempt",
      failureJobAttempts: exhausted ? 5 : 1,
      failureJobKind: "reconcile",
      failureJobMaxAttempts: 5,
      failureJobRemainingAttempts: exhausted ? 0 : 4,
      failureSummary:
        "Importer failed reading <redacted-path> for <redacted-email> with",
      failureCauseCode: "UND_ERR_CONNECT_TIMEOUT",
      failureErrorCause: "Connect Timeout Error",
      failureErrorName: "TypeError",
      junctionWorkoutStreamMaxTimestampCount: 100_000,
      junctionWorkoutStreamTimestampCardinalityKind: "over_limit",
      junctionWorkoutStreamTimestampCount: 100_127,
      normalizationFailureReason: "temporal.timestamp_invalid",
      normalizationRowOrdinal: 3,
      normalizationSourceProvider: "garmin",
      normalizationTimestampKind: "invalid",
      normalizationTimestampSemantics: "unknown",
      failureRetryable: true,
      ...(expectedReason ? { junctionEcgBindingReason: expectedReason, providerHttpStatusSource: "local_validation" } : {}),
      ...expectedExtra,
      hadPriorFailure: false,
      hadPriorSuccess: false,
      hostedConnectionKnown: true,
      nextReconcileAt: "2026-04-08T02:00:00.000Z",
      processedJobs: 1,
      providerHttpStatus: 503,
      providerResponseErrorDescription: "Provider temporarily unavailable.",
      provider,
      setupPhase: null,
      status: "active",
      syncCompletedAt: null,
      syncFailedAt: "2026-04-08T00:00:03.000Z",
      syncStartedAt: "2026-04-08T00:00:01.000Z",
      wakeKind: "device-sync.wake",
      wakeReason: "webhook_hint",
      failureJobLineage: null,
      failureJobLineageTruncated: null,
    });
    assert.ok(entry.redactedJson);
    // Exercise the shared bounded sanitizer with the fully populated diagnostic.
    expect(Object.keys(entry.redactedJson).length).toBeGreaterThan(32);
    const sharedDetails = sanitizeHostedExecutionStructuredLogDetails(entry.redactedJson);
    expect(Object.keys(sharedDetails ?? {}).length).toBeLessThanOrEqual(64);
    for (const field of Object.keys(timeoutDetails)) {
      if (field in expectedExtra) {
        expect(entry.redactedJson).toHaveProperty(field, expectedExtra[field]);
      } else {
        expect(entry.redactedJson).not.toHaveProperty(field);
      }
      expect(sharedDetails?.[field]).toEqual(expectedExtra[field]);
    }
    expect(sharedDetails?.junctionEcgBindingReason).toBe(expectedReason);
    for (const [field, value] of Object.entries(expectedExtra)) {
      expect(sharedDetails?.[field]).toEqual(value);
    }
    for (const field of Object.keys(sensitiveEcgDetails)) {
      expect(entry.redactedJson).not.toHaveProperty(field);
      expect(sharedDetails).not.toHaveProperty(field);
    }
    const serialized = JSON.stringify(logRequests);
    expect(serialized).not.toContain("synthetic-private-ecg");
    expect(serialized).not.toContain("synthetic-private-stage");
    expect(serialized).not.toContain("local_account_sensitive");
    expect(serialized).not.toContain("hosted_connection_sensitive");
    expect(serialized).not.toContain("file://");
    expect(serialized).not.toContain("owner@example.test");
    expect(serialized).not.toContain("<fixture-secret>");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("routes both failure summary sources and reason fields through shared diagnostic redaction", async () => {
    const close = vi.fn();
    const drainWorker = vi.fn(async () => 3);
    const runSchedulerOnce = vi.fn(async () => undefined);
    const logRequests: HostedRuntimeLogRequest[] = [];
    const failureDiagnostics = [
      {
        accountId: "local_summary_source",
        accountStatus: null,
        code: "SUMMARY_SOURCE_FAILED",
        details: {
          failureErrorCause:
            "Connection refused for user user_654321 at 198.51.100.9 requestId=req_123456",
        },
        retryable: true,
        summary:
          "Provider failed for account member_123456 from 192.0.2.44 details [connectionId=conn_abcdef123456, email=owner@example.test]",
      },
      {
        accountId: "local_account_fallback",
        accountStatus: null,
        code: "ACCOUNT_FALLBACK_FAILED",
        details: {
          providerHttpStatusText:
            "Request rejected for owner owner_987654 from 203.0.113.7 traceId=trace_123456",
        },
        retryable: false,
      },
      {
        accountId: "local_unsafe_fallback",
        accountStatus: null,
        code: "UNSAFE_FALLBACK_FAILED",
        details: {
          providerResponseErrorDescription: '{"accountId":"member_unsafe_123456"}',
        },
        retryable: true,
      },
    ];

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => "2026-04-08T02:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T02:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => failureDiagnostics),
      listAccounts: vi.fn(() => [
        {
          id: "local_summary_source",
          lastErrorCode: "SUMMARY_SOURCE_FAILED",
          lastErrorMessage: "unused account fallback",
          lastSyncCompletedAt: null,
          lastSyncErrorAt: "2026-04-08T00:00:03.000Z",
          lastSyncStartedAt: "2026-04-08T00:00:01.000Z",
          nextReconcileAt: "2026-04-08T02:00:00.000Z",
          provider: "demo",
          setupPhase: null,
          status: "active",
        },
        {
          id: "local_account_fallback",
          lastErrorCode: "ACCOUNT_FALLBACK_FAILED",
          lastErrorMessage:
            "Provider failed for member: member_abcdef123456, email=owner@example.test",
          lastSyncCompletedAt: null,
          lastSyncErrorAt: "2026-04-08T00:00:04.000Z",
          lastSyncStartedAt: "2026-04-08T00:00:02.000Z",
          nextReconcileAt: "2026-04-08T02:00:00.000Z",
          provider: "demo",
          setupPhase: null,
          status: "active",
        },
        {
          id: "local_unsafe_fallback",
          lastErrorCode: "UNSAFE_FALLBACK_FAILED",
          lastErrorMessage: '{"accountId":"member_unsafe_123456"}',
          lastSyncCompletedAt: null,
          lastSyncErrorAt: "2026-04-08T00:00:05.000Z",
          lastSyncStartedAt: "2026-04-08T00:00:03.000Z",
          nextReconcileAt: "2026-04-08T02:00:00.000Z",
          provider: "demo",
          setupPhase: null,
          status: "active",
        },
      ]),
      runSchedulerOnce,
    });

    await runHostedDeviceSyncPass(
      {
        eventId: "evt_device_sync_shared_diagnostic_redaction",
        hint: null,
        kind: "device-sync.wake",
        occurredAt: "2026-04-08T00:00:00.000Z",
        reason: "webhook_hint",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      createMaintenanceDeviceSyncPortStub(),
      45_000,
      {
        runtimeLogPlatform: {
          logPort: {
            async write(request) {
              logRequests.push(request);
              return {
                loggedCount: request.entries.length,
              };
            },
          },
        },
      },
    );

    const entriesByCode = new Map(
      logRequests
        .flatMap((request) => request.entries)
        .filter((entry) => entry.eventCode === "device-sync.job_failed")
        .map((entry) => [entry.errorCode, entry]),
    );
    const summarySourceEntry = entriesByCode.get("SUMMARY_SOURCE_FAILED");
    assert.ok(summarySourceEntry?.redactedJson);
    assert.equal(
      summarySourceEntry.redactedJson.failureSummary,
      "Provider failed for account <redacted-id> from <redacted-ip> details",
    );
    assert.equal(
      summarySourceEntry.redactedJson.failureErrorCause,
      "Connection refused for user <redacted-id> at <redacted-ip>",
    );

    const accountFallbackEntry = entriesByCode.get("ACCOUNT_FALLBACK_FAILED");
    assert.ok(accountFallbackEntry?.redactedJson);
    assert.equal(
      accountFallbackEntry.redactedJson.failureSummary,
      "Provider failed for member: <redacted-id>",
    );
    assert.equal(
      accountFallbackEntry.redactedJson.providerHttpStatusText,
      "Request rejected for owner <redacted-id> from <redacted-ip>",
    );

    const unsafeFallbackEntry = entriesByCode.get("UNSAFE_FALLBACK_FAILED");
    assert.ok(unsafeFallbackEntry?.redactedJson);
    assert.equal(
      unsafeFallbackEntry.redactedJson.failureSummary,
      "Hosted device-sync job failed.",
    );
    assert.equal(
      unsafeFallbackEntry.redactedJson.providerResponseErrorDescription,
      "Hosted device-sync job failed.",
    );

    const serialized = JSON.stringify(logRequests);
    for (const sensitiveValue of [
      "member_123456",
      "user_654321",
      "192.0.2.44",
      "198.51.100.9",
      "req_123456",
      "member_abcdef123456",
      "owner_987654",
      "203.0.113.7",
      "trace_123456",
      "owner@example.test",
      "member_unsafe_123456",
    ]) {
      expect(serialized).not.toContain(sensitiveValue);
    }
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("emits every failed-attempt event at the full hosted pass limit", async () => {
    const close = vi.fn();
    const drainWorker = vi.fn(async () => HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT);
    const runSchedulerOnce = vi.fn(async () => undefined);
    const logRequests: HostedRuntimeLogRequest[] = [];
    const operationOrder: string[] = [];
    const failureDiagnostics = Array.from(
      { length: HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT },
      (_, index) => ({
        accountId: "local_account_full_failure_pass",
        accountStatus: null,
        code: `SYNTHETIC_JOB_FAILURE_${index}`,
        details: {},
        retryable: true,
      }),
    );

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => "2026-04-08T02:00:00.000Z",
      getNextWakeAt: () => "2026-04-08T02:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => failureDiagnostics),
      listAccounts: vi.fn(() => [
        {
          id: "local_account_full_failure_pass",
          lastErrorCode: "SYNTHETIC_JOB_FAILURE_99",
          lastErrorMessage: "Synthetic device-sync job failure.",
          lastSyncCompletedAt: null,
          lastSyncErrorAt: "2026-04-08T00:00:03.000Z",
          lastSyncStartedAt: "2026-04-08T00:00:01.000Z",
          nextReconcileAt: "2026-04-08T02:00:00.000Z",
          provider: "demo",
          setupPhase: null,
          status: "active",
        },
      ]),
      runSchedulerOnce,
    });
    mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValue({
      hostedToLocalAccountIds: new Map([
        ["hosted_connection_full_failure_pass", "local_account_full_failure_pass"],
      ]),
      localToHostedAccountIds: new Map([
        ["local_account_full_failure_pass", "hosted_connection_full_failure_pass"],
      ]),
      observedTokenVersions: new Map(),
      pendingDirtyAcks: [],
      pendingDirtyPayloadJobs: [],
      snapshot: {
        connections: [
          {
            connection: {
              id: "hosted_connection_full_failure_pass",
            },
            localState: {
              lastErrorCode: null,
              lastErrorMessage: null,
              lastSyncCompletedAt: null,
              lastSyncErrorAt: null,
              lastSyncStartedAt: null,
            },
          },
        ],
      },
    });
    mocks.reconcileHostedDeviceSyncControlPlaneState.mockImplementationOnce(async () => {
      operationOrder.push("reconcile");
      return true;
    });

    const result = await runHostedDeviceSyncPass(
      {
        eventId: "evt_device_sync_full_failure_pass",
        hint: null,
        kind: "device-sync.wake",
        occurredAt: "2026-04-08T00:00:00.000Z",
        reason: "webhook_hint",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      createMaintenanceDeviceSyncPortStub(),
      45_000,
      {
        runtimeLogPlatform: {
          logPort: {
            async write(request) {
              logRequests.push(request);
              operationOrder.push(`log:${request.entries.length}`);
              return {
                loggedCount: request.entries.length,
              };
            },
          },
        },
      },
    );

    assert.equal(result.processedJobs, HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT);
    assert.equal(logRequests.length, 2);
    for (const request of logRequests) {
      assert.ok(request.entries.length <= HOSTED_RUNTIME_LOG_REQUEST_MAX_ENTRIES);
      assert.ok(JSON.stringify(request).length <= 64 * 1024);
    }
    assert.deepEqual(operationOrder, ["log:50", "log:50", "reconcile"]);
    const jobFailureEntries = logRequests
      .flatMap((request) => request.entries)
      .filter((entry) => entry.eventCode === "device-sync.job_failed");
    assert.equal(jobFailureEntries.length, HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT);
    assert.deepEqual(
      jobFailureEntries.map((entry) => entry.errorCode),
      failureDiagnostics.map((diagnostic) => diagnostic.code),
    );
    expect(drainWorker).toHaveBeenCalledWith(
      HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT,
      "local_scheduled_account",
      expect.any(Object),
    );
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("retains the full failed-attempt suffix when foreground preempts a slow log write", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let resolveFirstWrite: (() => void) | null = null;
    try {
      const close = vi.fn();
      const drainWorker = vi.fn(async () => HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT);
      const runSchedulerOnce = vi.fn(async () => undefined);
      const logRequests: HostedRuntimeLogRequest[] = [];
      const failureDiagnostics = Array.from(
        { length: HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT },
        (_, index) => ({
          accountId: "local_account_preempted_failure_pass",
          accountStatus: null,
          code: `PREEMPTED_JOB_FAILURE_${index}`,
          details: {},
          retryable: true,
        }),
      );
      let foregroundWaiting = false;
      let markFirstWriteStarted: (() => void) | null = null;
      const firstWriteStarted = new Promise<void>((resolve) => {
        markFirstWriteStarted = resolve;
      });

      mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
        close,
        drainWorker,
        getNextJobWakeAt: () => "2026-04-08T02:00:00.000Z",
        getNextWakeAt: () => "2026-04-08T02:00:00.000Z",
        listJobFailureDiagnostics: vi.fn(() => failureDiagnostics),
        listAccounts: vi.fn(() => [
          {
            id: "local_account_preempted_failure_pass",
            lastErrorCode: "PREEMPTED_JOB_FAILURE_99",
            lastErrorMessage: "Synthetic device-sync job failure.",
            lastSyncCompletedAt: null,
            lastSyncErrorAt: "2026-04-08T00:00:03.000Z",
            lastSyncStartedAt: "2026-04-08T00:00:01.000Z",
            nextReconcileAt: "2026-04-08T02:00:00.000Z",
            provider: "demo",
            setupPhase: null,
            status: "active",
          },
        ]),
        runSchedulerOnce,
      });
      mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValue({
        hostedToLocalAccountIds: new Map([
          ["hosted_connection_preempted_failure_pass", "local_account_preempted_failure_pass"],
        ]),
        localToHostedAccountIds: new Map([
          ["local_account_preempted_failure_pass", "hosted_connection_preempted_failure_pass"],
        ]),
        observedTokenVersions: new Map(),
        pendingDirtyAcks: [],
        pendingDirtyPayloadJobs: [],
        snapshot: {
          connections: [
            {
              connection: {
                id: "hosted_connection_preempted_failure_pass",
              },
              localState: {
                lastErrorCode: null,
                lastErrorMessage: null,
                lastSyncCompletedAt: null,
                lastSyncErrorAt: null,
                lastSyncStartedAt: null,
              },
            },
          ],
        },
      });

      const passPromise = runHostedDeviceSyncPass(
        {
          eventId: "evt_device_sync_preempted_failure_pass",
          hint: null,
          kind: "device-sync.wake",
          occurredAt: "2026-04-08T00:00:00.000Z",
          reason: "webhook_hint",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
        {
          runtimeLogPlatform: {
            logPort: {
              async write(request) {
                logRequests.push(request);
                if (logRequests.length === 1) {
                  markFirstWriteStarted?.();
                  return await new Promise((resolve) => {
                    resolveFirstWrite = () => resolve({
                      loggedCount: request.entries.length,
                    });
                  });
                }
                return {
                  loggedCount: request.entries.length,
                };
              },
            },
          },
          shouldYield: () => foregroundWaiting,
        },
      );
      let passSettled = false;
      void passPromise.then(
        () => {
          passSettled = true;
        },
        () => {
          passSettled = true;
        },
      );

      await firstWriteStarted;
      foregroundWaiting = true;
      await vi.advanceTimersByTimeAsync(25);
      await flushHostedRuntimeLogMicrotasks();

      const settledBeforeLogRelease = await Promise.race([
        passPromise.then(() => true),
        new Promise<boolean>((resolve) => {
          setTimeout(() => resolve(false), 1_000);
        }),
      ]);
      assert.equal(settledBeforeLogRelease, true);
      assert.equal(passSettled, true);
      const result = await passPromise;
      assert.equal(result.processedJobs, HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT);
      assert.equal(result.skipped, true);
      assert.equal(typeof result.nextWakeAt, "string");
      assert.equal(logRequests.length, 1);
      assert.equal(
        logRequests[0]?.entries.length,
        HOSTED_RUNTIME_LOG_REQUEST_MAX_ENTRIES,
      );
      expect(close).toHaveBeenCalledTimes(1);
      expect(mocks.reconcileHostedDeviceSyncControlPlaneState).not.toHaveBeenCalled();

      (resolveFirstWrite as (() => void) | null)?.();
      resolveFirstWrite = null;
      await flushHostedRuntimeLogMicrotasks();
      await drainHostedRuntimeLogWritesBestEffort();

      assert.deepEqual(
        logRequests.map((request) => request.entries.length),
        [HOSTED_RUNTIME_LOG_REQUEST_MAX_ENTRIES, HOSTED_RUNTIME_LOG_REQUEST_MAX_ENTRIES],
      );
      for (const request of logRequests) {
        assert.ok(JSON.stringify(request).length <= 64 * 1024);
      }
      const jobFailureEntries = logRequests
        .flatMap((request) => request.entries)
        .filter((entry) => entry.eventCode === "device-sync.job_failed");
      assert.deepEqual(
        jobFailureEntries.map((entry) => entry.errorCode),
        failureDiagnostics.map((diagnostic) => diagnostic.code),
      );
    } finally {
      (resolveFirstWrite as (() => void) | null)?.();
      await flushHostedRuntimeLogMicrotasks();
      await drainHostedRuntimeLogWritesBestEffort({ timeoutMs: 50 });
      vi.useRealTimers();
    }
  });

  it("logs an exhausted retryable workout-stream attempt as dead with bounded safe candidate context", async () => {
    const close = vi.fn();
    const drainWorker = vi.fn(async () => 2);
    const runSchedulerOnce = vi.fn(async () => undefined);
    const logRequests: HostedRuntimeLogRequest[] = [];

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker,
      getNextJobWakeAt: () => "2026-06-08T03:00:00.000Z",
      getNextWakeAt: () => "2026-06-08T03:00:00.000Z",
      listJobFailureDiagnostics: vi.fn(() => [
        {
          accountId: "local_account_sleep_sensitive",
          accountStatus: null,
          at: "2026-06-08T02:00:02.000Z",
          attempts: 5,
          code: "JUNCTION_API_REQUEST_FAILED",
          details: {
            providerHttpStatus: 500,
            providerRequestCandidateAliasSource: "id",
            providerRequestCandidateCount: 8,
            providerRequestCandidateOrdinal: 3,
            providerRequestEndpointKind: "junction_workout_stream",
            providerRequestMethod: "GET",
            providerResponseRequestId: "private-provider-request-id-must-not-escape",
            rawProviderPayload: "private-provider-payload-must-not-escape",
            rawRequestUrl: "https://junction.example/private-workout-id-must-not-escape",
            rawWorkoutId: "private-workout-id-must-not-escape",
          },
          jobDisposition: "dead",
          jobKind: "reconcile",
          maxAttempts: 5,
          provider: "junction",
          remainingAttempts: 0,
          resource: "workout_stream",
          retryable: true,
          summary: "Junction workout stream request failed with an ambiguous provider error.",
        },
      ]),
      listAccounts: vi.fn(() => [
        {
          id: "local_account_sleep_sensitive",
          lastErrorCode: null,
          lastErrorMessage: null,
          lastSyncCompletedAt: "2026-06-08T02:00:03.000Z",
          lastSyncErrorAt: null,
          lastSyncStartedAt: "2026-06-08T02:00:01.000Z",
          nextReconcileAt: "2026-06-08T03:00:00.000Z",
          provider: "junction",
          setupPhase: null,
          status: "active",
        },
      ]),
      runSchedulerOnce,
    });
    mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValue({
      hostedToLocalAccountIds: new Map([
        ["hosted_connection_sleep_sensitive", "local_account_sleep_sensitive"],
      ]),
      localToHostedAccountIds: new Map([
        ["local_account_sleep_sensitive", "hosted_connection_sleep_sensitive"],
      ]),
      observedTokenVersions: new Map(),
      pendingDirtyAcks: [],
      pendingDirtyPayloadJobs: [],
      snapshot: {
        connections: [
          {
            connection: {
              id: "hosted_connection_sleep_sensitive",
            },
            localState: {
              lastErrorCode: null,
              lastErrorMessage: null,
              lastSyncCompletedAt: "2026-06-07T02:00:00.000Z",
              lastSyncErrorAt: null,
              lastSyncStartedAt: null,
            },
          },
        ],
      },
    });

    await runHostedDeviceSyncPass(
      {
        eventId: "evt_device_sync_webhook_failure_log",
        hint: null,
        kind: "device-sync.wake",
        occurredAt: "2026-06-08T02:00:00.000Z",
        reason: "webhook_hint",
        userId: "member_123",
      },
      maintenanceVaultRoot,
      DEVICE_SYNC_CONFIG,
      createMaintenanceDeviceSyncPortStub(),
      45_000,
      {
        runtimeLogPlatform: {
          logPort: {
            async write(request) {
              logRequests.push(request);
              return {
                loggedCount: request.entries.length,
              };
            },
          },
        },
      },
    );

    const jobFailureEntries = logRequests
      .flatMap((request) => request.entries)
      .filter((entry) => entry.eventCode === "device-sync.job_failed");
    assert.equal(jobFailureEntries.length, 1);
    const entry = jobFailureEntries[0];
    assert.ok(entry);
    assert.equal(entry.at, "2026-06-08T02:00:02.000Z");
    assert.equal(entry.component, "device-sync");
    assert.equal(entry.errorCode, "JUNCTION_API_REQUEST_FAILED");
    assert.equal(entry.eventCode, "device-sync.job_failed");
    assert.equal(entry.level, "warn");
    assert.equal(entry.phase, "invoke");
    assert.deepEqual(entry.redactedJson, {
      failureCode: "JUNCTION_API_REQUEST_FAILED",
      failureDisposition: "dead",
      failureEventOrigin: "worker_attempt",
      failureJobAttempts: 5,
      failureJobKind: "reconcile",
      failureJobMaxAttempts: 5,
      failureJobRemainingAttempts: 0,
      failureResource: "workout_stream",
      failureSummary: "Junction workout stream request failed with an ambiguous provider error.",
      failureRetryable: true,
      hadPriorFailure: false,
      hadPriorSuccess: true,
      hostedConnectionKnown: true,
      nextReconcileAt: "2026-06-08T03:00:00.000Z",
      processedJobs: 2,
      provider: "junction",
      providerHttpStatus: 500,
      providerRequestCandidateAliasSource: "id",
      providerRequestCandidateCount: 8,
      providerRequestCandidateOrdinal: 3,
      providerRequestEndpointKind: "junction_workout_stream",
      providerRequestMethod: "GET",
      setupPhase: null,
      status: "active",
      syncCompletedAt: "2026-06-08T02:00:03.000Z",
      syncFailedAt: null,
      syncStartedAt: "2026-06-08T02:00:01.000Z",
      wakeKind: "device-sync.wake",
      wakeReason: "webhook_hint",
      failureJobLineage: null,
      failureJobLineageTruncated: null,
    });
    const serializedWebhookFailureLogs = JSON.stringify(logRequests);
    expect(serializedWebhookFailureLogs).not.toContain("local_account_sleep_sensitive");
    expect(serializedWebhookFailureLogs).not.toContain("hosted_connection_sleep_sensitive");
    expect(serializedWebhookFailureLogs).not.toContain("private-workout-id-must-not-escape");
    expect(serializedWebhookFailureLogs).not.toContain("private-provider-payload-must-not-escape");
    expect(serializedWebhookFailureLogs).not.toContain("private-provider-request-id-must-not-escape");
    expect(serializedWebhookFailureLogs).not.toContain("junction.example");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("fails closed on control-plane sync errors during device-sync wake handling", async () => {
    const close = vi.fn();

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker: vi.fn(),
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      runSchedulerOnce: vi.fn(),
    });
    mocks.syncHostedDeviceSyncControlPlaneState.mockRejectedValue(
      new Error("sync failed"),
    );

    await expect(
      runHostedDeviceSyncPass(
        {
          eventId: "evt_wake",
          hint: null,
          kind: "device-sync.wake",
          occurredAt: "2026-04-08T00:00:00.000Z",
          reason: "webhook_hint",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
      ),
    ).rejects.toThrow("sync failed");

    expect(close).toHaveBeenCalledTimes(1);
  });

  it("fails closed on control-plane reconcile errors during device-sync wake handling", async () => {
    const close = vi.fn();

    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close,
      drainWorker: vi.fn(async () => 1),
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      runSchedulerOnce: vi.fn(async () => undefined),
    });
    mocks.reconcileHostedDeviceSyncControlPlaneState.mockRejectedValue(
      new Error("reconcile failed"),
    );

    await expect(
      runHostedDeviceSyncPass(
        {
          eventId: "evt_wake_reconcile",
          hint: null,
          kind: "device-sync.wake",
          occurredAt: "2026-04-08T00:00:00.000Z",
          reason: "webhook_hint",
          userId: "member_123",
        },
        maintenanceVaultRoot,
        DEVICE_SYNC_CONFIG,
        createMaintenanceDeviceSyncPortStub(),
        45_000,
      ),
    ).rejects.toThrow("reconcile failed");

    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe("runHostedAssistantAutomationLane", () => {
  it("releases input typing when automation commits a silent skip", async () => {
    const providerFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    const context = {
      directRecipientPhoneNumber: null, fromPhoneNumber: null,
      replyToMessageId: "synthetic_skipped_input", routeAuthority: null,
      service: "iMessage", target: "synthetic_skipped_chat", threadIsDirect: true,
    };
    const typingInput = {
      inputId: "synthetic_skipped_input", runtimeAttemptId: "synthetic_skip_attempt",
      forwardedEnv: { LINQ_API_TOKEN: "synthetic-token" }, userEnv: {}, providerFetch,
      latencyTraceContext: {
        assistantInputIds: ["synthetic_skipped_input"], runtimeAttemptId: "synthetic_skip_attempt",
        source: "linq" as const, latencyTracePort: null,
      },
      linqDeliveryContext: context,
    };
    const cancel = startHostedLinqInputTyping(typingInput);
    try {
      await vi.waitFor(() => expect(providerFetch).toHaveBeenCalledOnce());
      mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
        input.onTerminalNonReplyCommitted?.({
          inputIds: ["synthetic_skipped_input"], recordedAt: new Date().toISOString(), source: "linq",
        });
        return { nextWakeAt: null, progressed: true };
      });
      await runHostedAssistantAutomationLane({
        wake: { eventId: "synthetic_skip", kind: "runtime.timer", occurredAt: new Date().toISOString(), triggerKind: "runtime_timer", userId: "synthetic_member" },
        requestId: "synthetic_skip_request", runtime: createHostedAutomationRuntime(),
        executionContext: { hosted: { memberId: "synthetic_member", userEnvKeys: [] } },
        runtimeAttemptId: "synthetic_skip_attempt", vaultRoot: "/tmp/synthetic-vault",
      });
      await vi.waitFor(() => expect(providerFetch.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "DELETE"]));
      const next = await createHostedAssistantChannelTypingDependencies({
        ...typingInput, linqDeliveryContexts: [context],
      }).startLinqTyping?.({ target: context.target });
      assert.ok(next);
      expect(providerFetch.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "DELETE", "POST"]);
      await next.stop({ providerStop: false });
    } finally {
      cancel?.();
    }
  });

  it.each(["linq", "telegram", "email"] as const)("projects committed terminal non-replies into the existing latency trace", async (source) => {
    const latencyTraceRecord = vi.fn(async () => ({
      matchedCount: 2,
      recorded: true,
      unmatchedCount: 0,
    }));
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      input.onTerminalNonReplyCommitted?.({
        inputIds: ["input_group_1", "input_group_2"],
        recordedAt: "2026-04-08T00:00:02.000Z",
        source,
      });
      return {
        nextWakeAt: null,
        progressed: true,
        replies: {
          considered: 2,
          failed: 0,
          nextWakeAt: null,
          replied: 0,
          skipped: 2,
        },
      };
    });

    await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_assistant_terminal_non_reply",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      runnerIdleTtlMs: 180_000,
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      requestId: "req_terminal_non_reply",
      runtime: createHostedAutomationRuntime({
        platform: {
          latencyTracePort: {
            record: latencyTraceRecord,
          },
        },
      }),
      runtimeAttemptId: "attempt_terminal_non_reply",
      vaultRoot: maintenanceVaultRoot,
    });

    await vi.waitFor(() => {
      expect(latencyTraceRecord).toHaveBeenCalledWith({
        event: {
          assistantInputIds: ["input_group_1", "input_group_2"],
          at: "2026-04-08T00:00:02.000Z",
          checkpointPublicationExpectedBy: "2026-04-08T00:27:47.000Z",
          milestone: "terminal_non_reply_committed",
          runtimeAttemptId: "attempt_terminal_non_reply",
          source,
          type: "assistant_milestone",
        },
      });
    });
  });

  it("runs assistant automation without sweeping parser or device-sync work", async () => {
    const latencyTraceRecord = vi.fn(async () => ({
      matchedCount: 1,
      recorded: true,
      unmatchedCount: 0,
    }));
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      input.onTraceEvent?.({
        providerSessionId: null,
        rawEvent: {
          schema: "murph.assistant-context-diagnostics.v1",
          type: "assistant.context.diagnostics",
          stage: "assistant-session-resolved",
          source: "assistant-message",
          fingerprintReady: true,
          channel: "linq",
          actorFingerprint: "h1_111111111111111111111111",
          sessionFingerprint: "h1_222222222222222222222222",
          primaryConversationScope: "thread",
          sessionResolutionCreated: false,
          sessionTurnCount: 1,
        },
        updates: [],
      });
      return {
        nextWakeAt: "2026-04-08T01:00:00.000Z",
        outboxOnlyNextWakeAt: "2026-04-08T01:00:00.000Z",
        progressed: false,
      };
    });

    const result = await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_assistant_lane",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      requestId: "req_123",
      runtime: createHostedAutomationRuntime({
        platform: {
          latencyTracePort: {
            record: latencyTraceRecord,
          },
        },
      }),
      runtimeAttemptId: "attempt_123",
      preProviderPhase: {
        workspaceAssistantPreAutomationMs: 11,
      },
      providerStartCriticalPath: {
        mailboxImportDoneAtMonotonicMs: 0,
      },
      vaultRoot: maintenanceVaultRoot,
    });

    expect(result).toMatchObject({
      assistantAutomationOutboxOnlyNextWakeAt:
        "2026-04-08T01:00:00.000Z",
      nextWakeAt: "2026-04-08T01:00:00.000Z",
      redactedLogEntries: [
        expect.objectContaining({
          message: "Hosted assistant automation pass starting.",
        }),
        expect.objectContaining({
          component: "runtime.context",
          message: "Hosted assistant context fingerprints captured.",
          redacted: expect.objectContaining({
            actorFingerprint: "h1_111111111111111111111111",
            channel: "linq",
            sessionFingerprint: "h1_222222222222222222222222",
            source: "assistant-message",
            stage: "assistant-session-resolved",
          }),
        }),
        expect.objectContaining({
          message: "Hosted assistant automation pass finished.",
        }),
      ],
    });
    expect(result).not.toHaveProperty("deviceSyncProcessed");
    expect(result).not.toHaveProperty("deviceSyncSkipped");
    expect(result).not.toHaveProperty("parserProcessed");
    expect(mocks.runAssistantAutomationPass).toHaveBeenCalledWith({
      deliveryDispatchMode: "queue-only",
      drainOutbox: false,
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      inboxServices: expect.anything(),
      inputSource: expect.any(Object),
      maxPerScan: 50,
      onEvent: expect.any(Function),
      onProviderEvent: expect.any(Function),
      onProviderRequestStarted: expect.any(Function),
      onTerminalNonReplyCommitted: expect.any(Function),
      onTraceEvent: expect.any(Function),
      providerStartCriticalPath: {
        automationInputSelectionDoneAtMonotonicMs: 0,
        automationLaneStartedAtMonotonicMs: 0,
        automationReadinessDoneAtMonotonicMs: 0,
        mailboxImportDoneAtMonotonicMs: 0,
      },
      requestId: "req_123",
      shouldDeferCron: expect.any(Function),
      shouldYieldBackgroundMaintenance: null,
      signal: undefined,
      turnEnvironment: {
        currentWorkingDirectory: null,
        env: {
          MURPH_HOSTED_RUNTIME_PROCESS: "1",
          VAULT: maintenanceVaultRoot,
        },
      },
      vault: maintenanceVaultRoot,
      vaultServices: expect.anything(),
    });
    const automationPassInput =
      mocks.runAssistantAutomationPass.mock.calls[0]?.[0] as RunAssistantAutomationPassInput;
    automationPassInput.onProviderRequestStarted?.({
      autoReplyHistory: {
        outboxScanBytesRead: 8_192,
        outboxScanElapsedMs: 23,
        outboxScanFilesRead: 10,
        outboxScanPerformed: true,
        receiptScanBytesRead: 4_096,
        receiptScanElapsedMs: 19,
        receiptScanFilesRead: 12,
        receiptScanLockWaitMs: 3,
        receiptScanPerformed: true,
      },
      assistantInputIds: ["input_1"],
      codexAppServerInitializeMs: 7,
      codexAppServerPreProviderMs: 17,
      codexAppServerSpawnReadyMs: 1,
      codexAppServerThreadResumeMs: 9,
      codexAppServerWarmReuseMs: 0,
      providerStartCriticalPath: {
        assistantPhaseCallbackToAssistantPhaseMs: 6,
        assistantServicePreLockMs: 5,
        automationCandidateScanMs: 1,
        automationCrossSessionContextMs: 0,
        automationGroupAndOperationScopeMs: 1,
        automationInputSelectionMs: 1,
        automationLaneToAssistantServiceMs: 7,
        automationPassSetupMs: 1,
        automationPromptPreparationMs: 0,
        automationReadinessMs: 1,
        automationServiceHandoffMs: 0,
        automationSessionPreflightMs: 1,
        automationTerminalEvidenceMs: 1,
        codexAppServerPreProviderMs: 19,
        codexProcessPreparationMs: 3,
        foregroundPassToWorkspaceForegroundPassMs: 7,
        mailboxImportDoneToAssistantPhaseMs: 29,
        mailboxImportDoneToForegroundPassMs: 5,
        preProviderSetupMs: 11,
        providerPlanAndGateMs: 13,
        turnLockWaitMs: 2,
        workspaceForegroundPassToAssistantPhaseCallbackMs: 11,
        workspaceAssistantPreAutomationMs: 17,
      },
      providerRequestOrdinal: 0,
      source: "linq",
      startedAt: "2026-04-08T00:00:01.000Z",
    });
    expect(mocks.emitHostedExecutionStructuredLog).toHaveBeenCalledWith(expect.objectContaining({
      message: "Hosted assistant provider-start critical path timing.",
      details: expect.objectContaining({
        automationGroupAndOperationScopeMs: 1, automationTerminalEvidenceMs: 1,
        automationSessionPreflightMs: 1, automationCrossSessionContextMs: 0,
        automationPromptPreparationMs: 0,
      }),
    }));
    await Promise.resolve();
    expect(latencyTraceRecord).toHaveBeenCalledWith({
      event: {
        assistantInputIds: ["input_1"],
        at: "2026-04-08T00:00:01.000Z",
        phaseBreakdown: {
          preProvider: {
            assistantPhaseCallbackToAssistantPhaseMs: 6,
            automationCandidateScanMs: 1,
            automationCrossSessionContextMs: 0,
            automationGroupAndOperationScopeMs: 1,
            automationInputSelectionMs: 1,
            outboxScanBytesRead: 8_192,
            outboxScanElapsedMs: 23,
            outboxScanFilesRead: 10,
            outboxScanPerformed: true,
            receiptScanBytesRead: 4_096,
            receiptScanElapsedMs: 19,
            receiptScanFilesRead: 12,
            receiptScanLockWaitMs: 3,
            receiptScanPerformed: true,
            automationLaneToAssistantServiceMs: 7,
            automationPassSetupMs: 1,
            automationPromptPreparationMs: 0,
            automationReadinessMs: 1,
            automationServiceHandoffMs: 0,
            automationSessionPreflightMs: 1,
            automationTerminalEvidenceMs: 1,
            foregroundPassToWorkspaceForegroundPassMs: 7,
            mailboxImportDoneToAssistantPhaseMs: 29,
            mailboxImportDoneToForegroundPassMs: 5,
            workspaceForegroundPassToAssistantPhaseCallbackMs: 11,
            workspaceAssistantPreAutomationMs: 17,
          },
          provider: {
            assistantServicePreLockMs: 5,
            codexAppServerInitializeMs: 7,
            codexAppServerPreProviderMs: 19,
            codexAppServerSpawnReadyMs: 1,
            codexAppServerThreadResumeMs: 9,
            codexAppServerWarmReuseMs: 0,
            codexProcessPreparationMs: 3,
            preProviderSetupMs: 11,
            providerPlanAndGateMs: 13,
            turnLockWaitMs: 2,
          },
          schemaVersion: 1,
        },
        providerRequestOrdinal: 0,
        runtimeAttemptId: "attempt_123",
        source: "linq",
        type: "provider_started",
      },
    });
    automationPassInput.onProviderEvent?.({
      id: "reasoning_1",
      kind: "reasoning",
      rawEvent: { sensitive: "must-not-leave-runtime" },
      state: "running",
      text: "private reasoning text",
    });
    await vi.waitFor(() => {
      expect(latencyTraceRecord).toHaveBeenCalledTimes(2);
    });
    expect(latencyTraceRecord).toHaveBeenLastCalledWith({
      event: expect.objectContaining({
        assistantInputIds: ["input_1"],
        milestone: "first_codex_output_observed",
        runtimeAttemptId: "attempt_123",
        source: "linq",
        type: "assistant_milestone",
      }),
    });
    automationPassInput.onProviderEvent?.({
      id: "message_1",
      kind: "message",
      rawEvent: { sensitive: "must-not-leave-runtime" },
      state: "running",
      text: "private response text",
    });
    await vi.waitFor(() => {
      expect(latencyTraceRecord).toHaveBeenCalledTimes(3);
    });
    expect(latencyTraceRecord).toHaveBeenLastCalledWith({
      event: expect.objectContaining({
        assistantInputIds: ["input_1"],
        milestone: "first_codex_text_observed",
        runtimeAttemptId: "attempt_123",
        source: "linq",
        type: "assistant_milestone",
      }),
    });
    expect(JSON.stringify(latencyTraceRecord.mock.calls)).not.toContain("private reasoning text");
    expect(JSON.stringify(latencyTraceRecord.mock.calls)).not.toContain("private response text");
    expect(JSON.stringify(latencyTraceRecord.mock.calls)).not.toContain("must-not-leave-runtime");
    automationPassInput.onProviderRequestStarted?.({
      assistantInputIds: ["input_2"],
      providerRequestOrdinal: 0,
      source: "telegram",
      startedAt: "2026-04-08T00:00:02.000Z",
    });
    await Promise.resolve();
    expect(latencyTraceRecord).toHaveBeenCalledTimes(4);
    expect(latencyTraceRecord).toHaveBeenLastCalledWith({
      event: {
        assistantInputIds: ["input_2"],
        at: "2026-04-08T00:00:02.000Z",
        phaseBreakdown: {
          preProvider: {
            workspaceAssistantPreAutomationMs: 11,
          },
          schemaVersion: 1,
        },
        providerRequestOrdinal: 0,
        runtimeAttemptId: "attempt_123",
        source: "telegram",
        type: "provider_started",
      },
    });
    const canonicalCriticalPath = {
      assistantServicePreLockMs: 5,
      automationLaneToAssistantServiceMs: 7,
      codexAppServerPreProviderMs: 19,
      codexProcessPreparationMs: 3,
      mailboxImportDoneToAssistantPhaseMs: 29,
      preProviderSetupMs: 11,
      providerPlanAndGateMs: 13,
      turnLockWaitMs: 2,
      workspaceAssistantPreAutomationMs: 17,
    };
    automationPassInput.onProviderRequestStarted?.({
      assistantInputIds: ["input_partial_subdivision"],
      providerRequestOrdinal: 1,
      providerStartCriticalPath: {
        ...canonicalCriticalPath,
        automationReadinessMs: 7,
      },
      source: "linq",
      startedAt: "2026-04-08T00:00:03.000Z",
    });
    await Promise.resolve();
    expect(latencyTraceRecord).toHaveBeenCalledTimes(5);
    expect(latencyTraceRecord).toHaveBeenLastCalledWith({
      event: expect.objectContaining({
        phaseBreakdown: expect.objectContaining({
          preProvider: {
            automationLaneToAssistantServiceMs: 7,
            mailboxImportDoneToAssistantPhaseMs: 29,
            workspaceAssistantPreAutomationMs: 17,
          },
        }),
      }),
    });
    automationPassInput.onProviderRequestStarted?.({
      assistantInputIds: ["input_mismatched_subdivision"],
      providerRequestOrdinal: 2,
      providerStartCriticalPath: {
        ...canonicalCriticalPath,
        automationCandidateScanMs: 1,
        automationCrossSessionContextMs: 0,
        automationGroupAndOperationScopeMs: 1,
        automationInputSelectionMs: 1,
        automationPassSetupMs: 1,
        automationPromptPreparationMs: 0,
        automationReadinessMs: 2,
        automationServiceHandoffMs: 0,
        automationSessionPreflightMs: 1,
        automationTerminalEvidenceMs: 1,
      },
      source: "linq",
      startedAt: "2026-04-08T00:00:04.000Z",
    });
    await Promise.resolve();
    expect(latencyTraceRecord).toHaveBeenCalledTimes(6);
    expect(latencyTraceRecord).toHaveBeenLastCalledWith({
      event: expect.objectContaining({
        phaseBreakdown: expect.objectContaining({
          preProvider: {
            automationLaneToAssistantServiceMs: 7,
            mailboxImportDoneToAssistantPhaseMs: 29,
            workspaceAssistantPreAutomationMs: 17,
          },
        }),
      }),
    });
    automationPassInput.onProviderRequestStarted?.({
      assistantInputIds: ["input_partial_mailbox_subdivision"],
      providerRequestOrdinal: 3,
      providerStartCriticalPath: {
        ...canonicalCriticalPath,
        mailboxImportDoneToForegroundPassMs: 29,
      },
      source: "linq",
      startedAt: "2026-04-08T00:00:05.000Z",
    });
    await Promise.resolve();
    expect(latencyTraceRecord).toHaveBeenCalledTimes(7);
    expect(latencyTraceRecord).toHaveBeenLastCalledWith({
      event: expect.objectContaining({
        phaseBreakdown: expect.objectContaining({
          preProvider: {
            automationLaneToAssistantServiceMs: 7,
            mailboxImportDoneToAssistantPhaseMs: 29,
            workspaceAssistantPreAutomationMs: 17,
          },
        }),
      }),
    });
    expect(mocks.createHostedRuntimeDeviceSyncService).not.toHaveBeenCalled();
  });

  it("signals concurrent ingestion from the actual provider-start hook while the model pass is held", async () => {
    let releaseModel!: () => void;
    const modelHeld = new Promise<void>((resolve) => { releaseModel = resolve; });
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    let modelFinished = false;
    const onProviderRequestStarted = vi.fn(() => signalStarted());
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input: RunAssistantAutomationPassInput) => {
      await input.onProviderRequestStarted?.({
        assistantInputIds: [],
        providerRequestOrdinal: 0,
        source: "linq",
        startedAt: "2026-04-08T00:00:00.000Z",
      });
      await modelHeld;
      modelFinished = true;
      return { nextWakeAt: null, progressed: false };
    });
    const running = runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_synthetic_concurrent_provider",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_synthetic_concurrent",
      },
      executionContext: { hosted: { memberId: "member_synthetic_concurrent", userEnvKeys: [] } },
      onProviderRequestStarted,
      requestId: "request_synthetic_concurrent",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
    });
    try {
      await started;
      expect(modelFinished).toBe(false);
      expect(onProviderRequestStarted).toHaveBeenCalledTimes(1);
    } finally {
      releaseModel();
      await running;
    }
    expect(modelFinished).toBe(true);
  }, 5_000);

  it("passes the background-yield signal into hosted cron deferral", async () => {
    const shouldYieldBackgroundMaintenance = vi.fn().mockReturnValue(true);
    mocks.runAssistantAutomationPass.mockResolvedValueOnce({
      nextWakeAt: "2026-04-08T01:00:00.000Z",
      progressed: false,
    });

    await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_assistant_lane_yield",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      requestId: "req_yield",
      runtime: createHostedAutomationRuntime(),
      shouldYieldBackgroundMaintenance,
      vaultRoot: maintenanceVaultRoot,
    });

    const automationPassInput =
      mocks.runAssistantAutomationPass.mock.calls[0]?.[0] as RunAssistantAutomationPassInput;
    expect(automationPassInput.requestId).toBe("req_yield");
    expect(automationPassInput.shouldDeferCron?.()).toBe(true);
    expect(automationPassInput.shouldYieldBackgroundMaintenance)
      .toBe(shouldYieldBackgroundMaintenance);
  });

  it("forwards provider-bound input and operation scope through the lane", async () => {
    const now = new Date("2026-04-08T00:00:00.000Z");
    const beforeProviderAcceptedInputs = vi.fn(async () => undefined);
    const operationScope: AssistantAutomationOperationScope = {
      async runAutoReplyGroup({ executionContext, operation, turnEnvironment }) {
        return await operation(executionContext, turnEnvironment);
      },
    };
    await runHostedAssistantAutomationLane({
      assistantRuntimeState: {
        assistantActiveProfileId: "platform-default",
        assistantActiveProfileManagedBy: "platform",
        assistantActiveProfileReady: true,
        assistantConfigInvalid: false,
        assistantConfigPresent: true,
        assistantConfigStatus: "hosted-env",
        assistantConfigured: true,
        assistantProvider: "codex-cli",
      },
      beforeProviderAcceptedInputs,
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      now,
      operationScope,
      requestId: "req_integrated_lane_bindings",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
      wake: {
        eventId: "evt_integrated_lane_bindings",
        kind: "runtime.timer",
        occurredAt: now.toISOString(),
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
    });

    expect(mocks.runAssistantAutomationPass).toHaveBeenCalledWith(
      expect.objectContaining({
        beforeProviderAcceptedInputs,
        operationScope,
      }),
    );
  });

  it("defers hosted cron when the current pass selected fresh foreground input", async () => {
    const callOrder: string[] = [];
    let shouldDeferCronDuringPass: boolean | null = null;
    mocks.selectHostedAssistantInputIds.mockResolvedValueOnce({
      freshInputIds: ["ain_current_foreground"],
      inputIds: ["ain_current_foreground"],
      mode: "foreground",
      pendingInputIds: ["ain_transition_proof"],
    });
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      callOrder.push("provider");
      input.onProviderRequestStarted?.({
        assistantInputIds: ["ain_current_foreground"],
        providerRequestOrdinal: 0,
        source: "linq",
        startedAt: "2026-04-08T00:00:01.000Z",
      });
      callOrder.push("cron-check");
      shouldDeferCronDuringPass = input.shouldDeferCron?.() ?? null;
      return {
        cronProcessed: shouldDeferCronDuringPass ? 0 : 1,
        nextWakeAt: shouldDeferCronDuringPass ? "2026-04-08T00:00:30.000Z" : null,
        passTiming: {
          cronStatusDeferred: true,
          cronStatusElapsedMs: null,
          postScanTailElapsedMs: 4,
          scanElapsedMs: 12,
        },
        progressed: false,
        replies: {
          considered: 1,
          failed: 0,
          replied: 0,
          skipped: 1,
        },
        routing: {
          considered: 0,
          failed: 0,
          noAction: 0,
          routed: 0,
          skipped: 0,
        },
      };
    });

    const result = await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_assistant_lane_current_foreground",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      freshAssistantInputIds: ["ain_current_foreground"],
      now: new Date("2026-04-08T00:00:00.000Z"),
      requestId: "req_current_foreground",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
    });

    expect(shouldDeferCronDuringPass).toBe(true);
    expect(callOrder).toEqual(["provider", "cron-check"]);
    expect(result.assistantAutomationCronProcessed).toBe(0);
    expect(result.assistantAutomationCronStatusDeferred).toBe(true);
    expect(result.assistantAutomationCronStatusElapsedMs).toBeNull();
    expect(result.assistantAutomationPostScanTailElapsedMs).toBe(4);
    expect(result.assistantAutomationScanElapsedMs).toBe(12);
    const automationPassInput =
      mocks.runAssistantAutomationPass.mock.calls[0]?.[0] as RunAssistantAutomationPassInput;
    expect(automationPassInput.shouldYieldBackgroundMaintenance).toBeNull();
    expect(mocks.selectHostedAssistantInputIds).toHaveBeenCalledWith(
      expect.objectContaining({
        freshAssistantInputIds: ["ain_current_foreground"],
        mode: "foreground",
      }),
    );
    expect(mocks.createHostedAssistantInputSource).toHaveBeenCalledWith(
      expect.objectContaining({ pendingInputRefreshMode: "none" }),
    );
  });

  it("records provider trace diagnostics from the maintenance automation lane", async () => {
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      input.onTraceEvent?.({
        providerSessionId: "raw-provider-session-id",
        rawEvent: {
          schema: "murph.assistant-provider-plan-diagnostics.v1",
          type: "assistant.provider.plan",
          codexContinuation: "provider-state-optimization",
          messageTargetDynamicToolsAvailable: true,
          messageTargetingAvailable: true,
          providerRequestOrdinal: 0,
          resumeCodexThreadIdPresent: true,
          routePlanningElapsedMs: 42,
          routePlanningRawPath: "/tmp/raw-provider-path",
          prompt: "raw prompt text should not persist",
          workingDirectoryKind: "hosted-stable-proc-cwd",
        },
        updates: [],
      });
      return {
        nextWakeAt: null,
        progressed: false,
      };
    });

    const result = await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_assistant_provider_trace",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      requestId: "req_provider_trace",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
    });

    const providerLog = (result.redactedLogEntries ?? []).find((entry) =>
      entry.component === "runtime.provider"
    );
    expect(providerLog).toEqual(expect.objectContaining({
      component: "runtime.provider",
      eventId: "evt_assistant_provider_trace",
      level: "info",
      message: "Hosted assistant provider plan captured.",
      phase: "wake.running",
      redacted: expect.objectContaining({
        codexContinuation: "provider-state-optimization",
        messageTargetDynamicToolsAvailable: true,
        messageTargetingAvailable: true,
        providerPlanKind: "provider.plan",
        providerRequestOrdinal: 0,
        requestId: "req_provider_trace",
        resumeCodexThreadIdPresent: true,
        routePlanningElapsedMs: 42,
        workingDirectoryKind: "hosted-stable-proc-cwd",
      }),
    }));
    expect(providerLog?.redacted).not.toHaveProperty("providerSessionId");
    expect(providerLog?.redacted).not.toHaveProperty("routePlanningRawPath");
    expect(providerLog?.redacted).not.toHaveProperty("prompt");
    expect(JSON.stringify(providerLog?.redacted)).not.toContain("raw-provider-session-id");
    expect(JSON.stringify(providerLog?.redacted)).not.toContain("/tmp/raw-provider-path");
    expect(JSON.stringify(providerLog?.redacted)).not.toContain("raw prompt text");
    expect(mocks.emitHostedExecutionStructuredLog).toHaveBeenCalledWith(
      expect.objectContaining({
        component: "runtime.provider",
        details: expect.objectContaining({
          codexContinuation: "provider-state-optimization",
          providerPlanKind: "provider.plan",
          requestId: "req_provider_trace",
        }),
        message: "Hosted assistant provider plan captured.",
        phase: "wake.running",
      }),
    );
  });

  it("uses prepared hosted assistant readiness without re-reading ambient config", async () => {
    const result = await runHostedAssistantAutomationLane({
      assistantRuntimeState: {
        assistantActiveProfileId: "platform-default",
        assistantActiveProfileManagedBy: "platform",
        assistantActiveProfileReady: true,
        assistantConfigInvalid: false,
        assistantConfigPresent: true,
        assistantConfigStatus: "hosted-env",
        assistantConfigured: true,
        assistantProvider: "codex-cli",
      },
      wake: {
        eventId: "evt_prepared_assistant_state",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      requestId: "req_prepared_assistant_state",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
    });

    expect(mocks.readHostedAssistantRuntimeState).not.toHaveBeenCalled();
    expect(mocks.runAssistantAutomationPass).toHaveBeenCalledTimes(1);
    expect(result.nextWakeAt).toBe("2026-04-08T01:00:00.000Z");
  });

  it("falls back to the restored operator home when readiness is not supplied", async () => {
    const operatorHomeRoot = "/tmp/murph-hosted-operator-home";

    await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_direct_assistant_state",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      operatorHomeRoot,
      requestId: "req_direct_assistant_state",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
    });

    expect(mocks.readHostedAssistantRuntimeState).toHaveBeenCalledWith({
      homeDirectory: operatorHomeRoot,
    });
    expect(mocks.runAssistantAutomationPass).toHaveBeenCalledTimes(1);
  });

  it("retries provider-start latency traces when staged rows have not landed yet", async () => {
    const latencyTraceRecord = vi.fn()
      .mockResolvedValueOnce({
        matchedCount: 0,
        recorded: false,
        unmatchedCount: 1,
      })
      .mockResolvedValueOnce({
        matchedCount: 1,
        recorded: true,
        unmatchedCount: 0,
      });
    mocks.runAssistantAutomationPass.mockResolvedValueOnce({
      nextWakeAt: null,
      progressed: false,
    });

    await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_assistant_latency_retry",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      requestId: "req_123",
      runtime: createHostedAutomationRuntime({
        platform: {
          latencyTracePort: {
            record: latencyTraceRecord,
          },
        },
      }),
      runtimeAttemptId: "attempt_123",
      vaultRoot: maintenanceVaultRoot,
    });

    const automationPassInput =
      mocks.runAssistantAutomationPass.mock.calls[0]?.[0] as RunAssistantAutomationPassInput;

    vi.useFakeTimers();
    try {
      automationPassInput.onProviderRequestStarted?.({
        assistantInputIds: ["input_1"],
        providerRequestOrdinal: 0,
        source: "linq",
        startedAt: "2026-04-08T00:00:01.000Z",
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(latencyTraceRecord).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(250);

      expect(latencyTraceRecord).toHaveBeenCalledTimes(2);
      expect(latencyTraceRecord).toHaveBeenLastCalledWith({
        event: {
          assistantInputIds: ["input_1"],
          at: "2026-04-08T00:00:01.000Z",
          providerRequestOrdinal: 0,
          runtimeAttemptId: "attempt_123",
          source: "linq",
          type: "provider_started",
        },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(latencyTraceRecord).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps device-sync out of the assistant automation lane even when configured", async () => {
    const nextWakeAt = "2026-04-08T00:30:00.000Z";
    mocks.runAssistantAutomationPass.mockResolvedValueOnce({
      nextWakeAt,
      progressed: false,
    });

    const result = await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_tied_device_sync_wake",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      requestId: "req_tied_device_sync_wake",
      runtime: createHostedAutomationRuntime({
        deviceSync: DEVICE_SYNC_CONFIG,
      }),
      vaultRoot: maintenanceVaultRoot,
    });

    expect(result).toMatchObject({ nextWakeAt });
    expect(result).not.toHaveProperty("deviceSyncProcessed");
    expect(result).not.toHaveProperty("deviceSyncSkipped");
    expect(mocks.createHostedRuntimeDeviceSyncService).not.toHaveBeenCalled();
  });

  it("reserves bounded pass capacity for input discovered during pre-scan refresh", async () => {
    const selectedInputIds: string[] = [];
    mocks.createHostedAssistantInputSource.mockReturnValueOnce({
      listInputCandidates: vi.fn(async (query) => ({
        inputs: [],
        nextCursor: query.afterCursor ?? null,
      })),
      listNewConversationInputs: vi.fn(async (query) => ({
        inputs: [],
        nextCursor: query.afterCursor ?? null,
      })),
      readObservedInputIds: vi.fn(() => [...selectedInputIds]),
      readSelectedInputIds: vi.fn(() => [...selectedInputIds]),
      refresh: vi.fn(async () => {
        selectedInputIds.push(
          "ain_refresh_batch_000000000000000001",
          "ain_refresh_batch_000000000000000002",
          "ain_refresh_batch_000000000000000003",
        );
        return {
          progressed: true,
          reason: "ingested_input" as const,
        };
      }),
    });
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      await input.inputSource?.refresh();
      expect(input.maxPerScan).toBe(50);
      expect(input.shouldDeferCron?.()).toBe(true);
      return {
        nextWakeAt: null,
        progressed: true,
        replies: {
          considered: 3,
          failed: 0,
          nextWakeAt: null,
          replied: 1,
          skipped: 0,
        },
      };
    });

    const result = await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_background_scan_limit",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      requestId: "req_background_scan_limit",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
    });

    expect(mocks.runAssistantAutomationPass.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        maxPerScan: 50,
      }),
    );
    expect(result).toMatchObject({
      activeTurnInputIngested: true,
      assistantAutomationSelectedInputIds: selectedInputIds,
      nextWakeAt: "2026-04-08T00:00:00.000Z",
    });
  });

  it("processes multiple already-due cron automations in one inputless background pass", async () => {
    const dueAutomationIds = [
      "older-due-automation",
      "later-exact-time-reminder",
    ];
    const processedAutomationIds: string[] = [];
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      const limit = input.maxPerScan ?? Number.POSITIVE_INFINITY;
      processedAutomationIds.push(...dueAutomationIds.slice(0, limit));
      expect(input.shouldDeferCron?.()).toBe(false);
      return {
        cronProcessed: processedAutomationIds.length,
        nextWakeAt: processedAutomationIds.length === dueAutomationIds.length
          ? null
          : "2026-04-08T00:08:00.000Z",
        progressed: processedAutomationIds.length > 0,
      };
    });

    const result = await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_multiple_due_cron",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:05:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      runnerIdleTtlMs: 180_000,
      requestId: "req_multiple_due_cron",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
    });

    expect(mocks.runAssistantAutomationPass.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ maxPerScan: 50 }),
    );
    expect(processedAutomationIds).toEqual(dueAutomationIds);
    expect(result.assistantAutomationCronProcessed).toBe(2);
    expect(result.nextWakeAt).toBeNull();
  });

  it("selects a background causal batch once after readiness and sizes the scan to it", async () => {
    const callOrder: string[] = [];
    const selectedInputIds = [
      "ain_background_batch_000000000000000001",
      "ain_background_batch_000000000000000002",
    ];
    mocks.readHostedAssistantRuntimeState.mockImplementationOnce(async () => {
      callOrder.push("readiness");
      return {
        assistantActiveProfileId: null,
        assistantActiveProfileManagedBy: null,
        assistantActiveProfileReady: false,
        assistantConfigInvalid: false,
        assistantConfigPresent: true,
        assistantConfigStatus: "saved",
        assistantConfigured: true,
        assistantProvider: "codex-cli",
      };
    });
    mocks.selectHostedAssistantInputIds.mockImplementationOnce(async () => {
      callOrder.push("selection");
      return {
        inputIds: selectedInputIds,
        mode: "background",
        pendingInputIds: selectedInputIds,
      };
    });
    mocks.runAssistantAutomationPass.mockImplementationOnce(async (input) => {
      callOrder.push("automation");
      expect(input.shouldDeferCron?.()).toBe(true);
      return {
        nextWakeAt: null,
        progressed: true,
      };
    });

    await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_background_causal_batch",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      requestId: "req_background_causal_batch",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
    });

    expect(mocks.runAssistantAutomationPass.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        maxPerScan: selectedInputIds.length,
      }),
    );
    expect(callOrder).toEqual(["readiness", "selection", "automation"]);
    expect(mocks.selectHostedAssistantInputIds).toHaveBeenCalledOnce();
  });

  it("does not synthesize a wake when assistant work progressed without a due time", async () => {
    vi.useFakeTimers();

    try {
      vi.setSystemTime(new Date("2026-04-08T00:00:00.000Z"));
      mocks.runAssistantAutomationPass.mockResolvedValueOnce({
        nextWakeAt: null,
        progressed: true,
      });

      const result = await runHostedAssistantAutomationLane({
        wake: {
          eventId: "evt_assistant_progress",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        executionContext: {
          hosted: {
            memberId: "member_123",
            userEnvKeys: [],
          },
        },
        requestId: "req_123",
        runtime: createHostedAutomationRuntime(),
        vaultRoot: maintenanceVaultRoot,
      });

      expect(result).toMatchObject({
        nextWakeAt: null,
        redactedLogEntries: [
          expect.objectContaining({
            message: "Hosted assistant automation pass starting.",
          }),
          expect.objectContaining({
            message: "Hosted assistant automation pass finished.",
          }),
        ],
      });
      expect(result).not.toHaveProperty("deviceSyncProcessed");
      expect(result).not.toHaveProperty("deviceSyncSkipped");
      expect(result).not.toHaveProperty("parserProcessed");
      expect(mocks.runAssistantAutomationPass).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("schedules an immediate wake when the normal assistant scan saturates its limit", async () => {
    vi.useFakeTimers();

    try {
      vi.setSystemTime(new Date("2026-04-08T00:00:00.000Z"));
      mocks.runAssistantAutomationPass.mockResolvedValueOnce({
        nextWakeAt: null,
        progressed: true,
        replies: {
          considered: 50,
          failed: 0,
          nextWakeAt: null,
          replied: 50,
          skipped: 0,
        },
        routing: {
          considered: 0,
          failed: 0,
          nextWakeAt: null,
          noAction: 0,
          routed: 0,
          skipped: 0,
        },
      });

      const result = await runHostedAssistantAutomationLane({
        wake: {
          eventId: "evt_assistant_backlog",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        executionContext: {
          hosted: {
            memberId: "member_123",
            userEnvKeys: [],
          },
        },
        requestId: "req_assistant_backlog",
        runtime: createHostedAutomationRuntime(),
        vaultRoot: maintenanceVaultRoot,
      });

      expect(result.nextWakeAt).toBe("2026-04-08T00:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not infer backlog when an exact foreground scan reaches its input count", async () => {
    mocks.runAssistantAutomationPass.mockResolvedValueOnce({
      nextWakeAt: null,
      progressed: true,
      replies: {
        considered: 1,
        failed: 0,
        nextWakeAt: null,
        replied: 1,
        skipped: 0,
      },
      routing: {
        considered: 0,
        failed: 0,
        nextWakeAt: null,
        noAction: 0,
        routed: 0,
        skipped: 0,
      },
    });

    const result = await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_exact_foreground_scan",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      freshAssistantInputIds: ["ain_exact_foreground"],
      requestId: "req_exact_foreground_scan",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
    });

    expect(mocks.runAssistantAutomationPass.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        maxPerScan: 1,
      }),
    );
    expect(result.nextWakeAt).toBeNull();
  });

  it("keeps an aggregate reminder out of foreground input wake provenance", async () => {
    const reminderWakeAt = "2026-04-08T06:00:00.000Z";
    mocks.runAssistantAutomationPass.mockResolvedValueOnce({
      cronProcessed: 0,
      nextWakeAt: reminderWakeAt,
      progressed: false,
      replies: {
        considered: 1,
        failed: 0,
        nextWakeAt: null,
        replied: 0,
        skipped: 1,
      },
      routing: {
        considered: 0,
        failed: 0,
        nextWakeAt: null,
        noAction: 0,
        routed: 0,
        skipped: 0,
      },
    });

    const result = await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_foreground_with_reminder",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      freshAssistantInputIds: ["ain_foreground_with_reminder"],
      requestId: "req_foreground_with_reminder",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
    });

    expect(result).toEqual(expect.objectContaining({
      assistantAutomationSelectedInputWakeAt: null,
      nextWakeAt: reminderWakeAt,
    }));
  });

  it.each(["foreground", "background"] as const)("exposes a %s input retry before aggregate wake ownership is lost", async (mode) => {
    if (mode === "background") mocks.selectHostedAssistantInputIds.mockResolvedValueOnce({
      inputIds: ["ain_existing_retry"], mode, pendingInputIds: ["ain_existing_retry"],
    });
    const retryWakeAt = "2026-04-08T00:00:30.000Z";
    mocks.runAssistantAutomationPass.mockResolvedValueOnce({
      cronProcessed: 0,
      nextWakeAt: retryWakeAt,
      progressed: false,
      replies: {
        considered: 1,
        failed: 0,
        nextWakeAt: retryWakeAt,
        replied: 0,
        skipped: 1,
      },
      routing: {
        considered: 0,
        failed: 0,
        nextWakeAt: null,
        noAction: 0,
        routed: 0,
        skipped: 0,
      },
    });

    const result = await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_foreground_retry",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      freshAssistantInputIds: mode === "foreground" ? ["ain_foreground_retry"] : [],
      requestId: "req_foreground_retry",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
    });

    expect(result).toEqual(expect.objectContaining({
      assistantAutomationSelectedInputWakeAt: retryWakeAt,
      nextWakeAt: retryWakeAt,
    }));
  });

  it("schedules an immediate wake when the capped background scan saturates", async () => {
    vi.useFakeTimers();

    try {
      vi.setSystemTime(new Date("2026-04-08T00:00:00.000Z"));
      mocks.runAssistantAutomationPass.mockResolvedValueOnce({
        nextWakeAt: null,
        progressed: true,
        replies: {
          considered: 1,
          failed: 0,
          nextWakeAt: null,
          replied: 1,
          skipped: 0,
        },
        routing: {
          considered: 0,
          failed: 0,
          nextWakeAt: null,
          noAction: 0,
          routed: 0,
          skipped: 0,
        },
      });

      const result = await runHostedAssistantAutomationLane({
        wake: {
          eventId: "evt_assistant_capped_backlog",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        executionContext: {
          hosted: {
            memberId: "member_123",
            userEnvKeys: [],
          },
        },
        requestId: "req_assistant_capped_backlog",
        runtime: createHostedAutomationRuntime(),
        vaultRoot: maintenanceVaultRoot,
      });

      expect(mocks.runAssistantAutomationPass.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          maxPerScan: 50,
        }),
      );
      expect(result.nextWakeAt).toBe("2026-04-08T00:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves a deferred retry when the capped background scan saturates on the same candidate", async () => {
    vi.useFakeTimers();

    try {
      vi.setSystemTime(new Date("2026-04-08T00:00:00.000Z"));
      mocks.runAssistantAutomationPass.mockResolvedValueOnce({
        nextWakeAt: "2026-04-08T00:00:30.000Z",
        progressed: false,
        replies: {
          considered: 1,
          failed: 0,
          nextWakeAt: "2026-04-08T00:00:30.000Z",
          replied: 0,
          skipped: 1,
        },
        routing: {
          considered: 0,
          failed: 0,
          nextWakeAt: null,
          noAction: 0,
          routed: 0,
          skipped: 0,
        },
      });

      const result = await runHostedAssistantAutomationLane({
        wake: {
          eventId: "evt_assistant_capped_retry",
          kind: "runtime.timer",
          occurredAt: "2026-04-08T00:00:00.000Z",
          triggerKind: "runtime_timer",
          userId: "member_123",
        },
        executionContext: {
          hosted: {
            memberId: "member_123",
            userEnvKeys: [],
          },
        },
        requestId: "req_assistant_capped_retry",
        runtime: createHostedAutomationRuntime(),
        vaultRoot: maintenanceVaultRoot,
      });

      expect(result.nextWakeAt).toBe("2026-04-08T00:00:30.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips assistant automation without warning when the caller explicitly disables it", async () => {
    const result = await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_skip_requested",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      requestId: "req_123",
      runtime: createHostedAutomationRuntime(),
      skipAssistantAutomation: true,
      vaultRoot: maintenanceVaultRoot,
    });

    assert.deepEqual({ nextWakeAt: result.nextWakeAt }, { nextWakeAt: null });
    expect(result).not.toHaveProperty("deviceSyncProcessed");
    expect(result).not.toHaveProperty("deviceSyncSkipped");
    expect(result).not.toHaveProperty("parserProcessed");
    expect(result).not.toHaveProperty("postCheckpointRecord");
    assert.equal(typeof result.totalElapsedMs, "number");
    expect(mocks.runAssistantAutomationPass).not.toHaveBeenCalled();
    expect(mocks.selectHostedAssistantInputIds).not.toHaveBeenCalled();
    expect(mocks.emitHostedExecutionStructuredLog).not.toHaveBeenCalled();
  });

  it("does not expose device-sync metrics from the assistant automation lane", async () => {
    const service = {
      close: vi.fn(),
      drainWorker: vi.fn(async () => 1),
      getNextJobWakeAt: () => "2026-04-08T00:30:00.000Z",
      getNextWakeAt: () => "2026-04-08T00:30:00.000Z",
      runSchedulerOnce: vi.fn(async () => undefined),
    };
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue(service);

    const result = await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_skip_device_sync",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      requestId: "req_123",
      runtime: createHostedAutomationRuntime({
        deviceSync: DEVICE_SYNC_CONFIG,
      }),
      vaultRoot: maintenanceVaultRoot,
    });

    expect(result).not.toHaveProperty("deviceSyncProcessed");
    expect(result).not.toHaveProperty("deviceSyncSkipped");
    expect(service.runSchedulerOnce).not.toHaveBeenCalled();
    expect(service.drainWorker).not.toHaveBeenCalled();
  });

  it("logs skipped automation when the hosted assistant is not configured", async () => {
    mocks.readHostedAssistantRuntimeState.mockResolvedValue({
      assistantConfigStatus: "missing",
      assistantConfigured: false,
      assistantProvider: null,
    });

    const result = await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_skip_automation",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      requestId: "req_123",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
    });

    expect(result).toMatchObject({
      nextWakeAt: null,
      redactedLogEntries: [
        expect.objectContaining({
          message:
            "Hosted assistant automation skipped because no explicit hosted assistant profile is configured.",
        }),
      ],
    });
    expect(mocks.runAssistantAutomationPass).not.toHaveBeenCalled();
    expect(mocks.selectHostedAssistantInputIds).not.toHaveBeenCalled();
    expect(mocks.emitHostedExecutionStructuredLog).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message:
          "Hosted assistant automation skipped because no explicit hosted assistant profile is configured.",
      }),
    );
  });

  it("reports invalid hosted assistant configs when automation is skipped", async () => {
    mocks.readHostedAssistantRuntimeState.mockResolvedValue({
      assistantActiveProfileId: null,
      assistantActiveProfileManagedBy: null,
      assistantActiveProfileReady: false,
      assistantConfigInvalid: true,
      assistantConfigPresent: false,
      assistantConfigStatus: "invalid",
      assistantConfigured: false,
      assistantProvider: null,
    });

    await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_invalid_automation",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      requestId: "req_123",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
    });

    expect(mocks.emitHostedExecutionStructuredLog).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message:
          "Hosted assistant automation skipped because the saved hosted assistant config is invalid.",
      }),
    );
  });

  it("logs bounded continuation progress without retained provider payloads", async () => {
    const logRequests: HostedRuntimeLogRequest[] = [];
    const at = "2026-04-08T00:00:00.000Z";
    const nextAt = "2026-04-08T00:30:00.000Z";
    const incomingJobs = [{ kind: "resource", dedupeKey: "synthetic-job", payload: {
      resource: "steps", windowStart: "2026-04-01T00:00:00Z", windowEnd: at,
      webhookDataJson: "PRIVATE_FIXTURE_MUST_NOT_BE_LOGGED",
    } }];
    const wake = { eventId: "evt_progress", kind: "device-sync.wake" as const, connectionId: "dsc_synthetic_progress",
      occurredAt: at, reason: "webhook_hint" as const, userId: "member_123",
      hint: { jobs: incomingJobs } };
    const outgoingWake = { ...wake, hint: { jobs: [{ ...incomingJobs[0]!,
      payload: { ...incomingJobs[0]!.payload, windowStart: "2026-04-03T00:00:00Z" },
    }] } };
    mocks.resolveHostedDeviceSyncWakeRecovery.mockReturnValue({ retryAt: nextAt, wake: outgoingWake });
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      drainWorker: vi.fn(async () => 1), getNextJobWakeAt: () => nextAt,
      getNextWakeAt: () => nextAt, listAccounts: () => [],
      listJobFailureDiagnostics: () => [], listJobTimingDiagnostics: () => [],
      runSchedulerOnce: async () => undefined,
    });
    const platform = { logPort: { async write(request: HostedRuntimeLogRequest) {
      const parsed = parseHostedRuntimeLogRequest(request);
      logRequests.push(parsed); return { loggedCount: parsed.entries.length };
    } } };
    await runHostedDeviceSyncWakeLane({ wake, deviceSyncPort: createMaintenanceDeviceSyncPortStub(),
      resolvedConfig: { deviceSync: DEVICE_SYNC_CONFIG }, retainFollowUpWakeUntilCheckpoint: true,
      runtimeLogPlatform: platform, timeoutMs: null, vaultRoot: maintenanceVaultRoot });
    await drainHostedRuntimeLogWritesBestEffort();
    const first = logRequests.flatMap((r) => r.entries).find((e) => e.eventCode === "device-sync.pass_finished")?.redactedJson;
    expect(first).toMatchObject({ incomingRetainedJobCount: 1, outgoingRetainedJobCount: 1,
      stagedDirtyPayloadAckCount: 0, retainedMailboxOwnerPresent: true });
    expect(first?.incomingRetainedProgressFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(first?.deviceSyncConnectionKey).toMatch(/^[a-f0-9]{64}$/);
    expect(first?.outgoingRetainedProgressFingerprint).not.toBe(first?.incomingRetainedProgressFingerprint);
    logRequests.length = 0;
    await runHostedDeviceSyncWakeLane({ wake: outgoingWake, deviceSyncPort: createMaintenanceDeviceSyncPortStub(),
      resolvedConfig: { deviceSync: DEVICE_SYNC_CONFIG }, retainFollowUpWakeUntilCheckpoint: true,
      runtimeLogPlatform: platform, timeoutMs: null, vaultRoot: maintenanceVaultRoot });
    await drainHostedRuntimeLogWritesBestEffort();
    const second = logRequests.flatMap((r) => r.entries).find((e) => e.eventCode === "device-sync.pass_finished")?.redactedJson;
    expect(second?.incomingRetainedProgressFingerprint).toBe(first?.outgoingRetainedProgressFingerprint);
    expect(second?.deviceSyncConnectionKey).toBe(first?.deviceSyncConnectionKey);
    for (const changedWake of [
      { ...wake, connectionId: "dsc_other_connection" },
      { ...wake, userId: "member_other" },
      { ...wake, connectionId: undefined },
    ]) {
      logRequests.length = 0;
      await runHostedDeviceSyncWakeLane({ wake: changedWake, deviceSyncPort: createMaintenanceDeviceSyncPortStub(),
        resolvedConfig: { deviceSync: DEVICE_SYNC_CONFIG }, retainFollowUpWakeUntilCheckpoint: true,
        runtimeLogPlatform: platform, timeoutMs: null, vaultRoot: maintenanceVaultRoot });
      await drainHostedRuntimeLogWritesBestEffort();
      const pass = logRequests.flatMap(r => r.entries).find(e => e.eventCode === "device-sync.pass_finished")?.redactedJson;
      expect(pass?.deviceSyncConnectionKey).not.toBe(first?.deviceSyncConnectionKey);
      if (!changedWake.connectionId) expect(pass?.deviceSyncConnectionKey).toBeNull();
      expect(JSON.stringify(pass)).not.toContain("dsc_");
      expect(JSON.stringify(pass)).not.toContain("member_");
    }
    expect(JSON.stringify([first, second])).not.toContain("dsc_synthetic_progress");
    expect(JSON.stringify([first, second])).not.toContain("PRIVATE_FIXTURE");
    expect(JSON.stringify([first, second])).not.toContain("synthetic-job");
    expect(JSON.stringify([first, second])).not.toContain("2026-04-03");
  });

  it("reports unready hosted assistant profiles with the active provider label", async () => {
    mocks.readHostedAssistantRuntimeState.mockResolvedValue({
      assistantActiveProfileId: "platform-default",
      assistantActiveProfileManagedBy: "platform",
      assistantActiveProfileReady: false,
      assistantConfigInvalid: false,
      assistantConfigPresent: true,
      assistantConfigStatus: "hosted-env",
      assistantConfigured: false,
      assistantProvider: "codex-cli",
    });

    await runHostedAssistantAutomationLane({
      wake: {
        eventId: "evt_unready_automation",
        kind: "runtime.timer",
        occurredAt: "2026-04-08T00:00:00.000Z",
        triggerKind: "runtime_timer",
        userId: "member_123",
      },
      executionContext: {
        hosted: {
          memberId: "member_123",
          userEnvKeys: [],
        },
      },
      requestId: "req_123",
      runtime: createHostedAutomationRuntime(),
      vaultRoot: maintenanceVaultRoot,
    });

    expect(mocks.emitHostedExecutionStructuredLog).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message:
          "Hosted assistant automation skipped because the active hosted assistant profile (codex-cli) is not ready.",
      }),
    );
  });
});

describe("runHostedDeviceSyncWakeLane", () => {
  it.each([
    { name: "future", availableAt: "2999-01-01T00:00:00Z", status: "queued", expected: 0 },
    { name: "due", availableAt: "2000-01-01T00:00:00Z", status: "queued", expected: 1 },
    { name: "missing", availableAt: undefined, status: "queued", expected: 1 },
    { name: "invalid", availableAt: "invalid", status: "queued", expected: 1 },
    { name: "running", availableAt: "2999-01-01T00:00:00Z", status: "running", expected: 1 },
  ])("derives runnable queue and continuation counts for $name jobs", async ({ availableAt, status, expected }) => {
    const logRequests: HostedRuntimeLogRequest[] = [];
    const wake = { eventId: "evt_availability", kind: "device-sync.wake" as const,
      connectionId: "dsc_synthetic", occurredAt: "2026-04-08T00:00:00Z",
      reason: "reconcile_due" as const, userId: "synthetic-member" };
    mocks.requireHostedRuntimeDeviceSyncStore.mockReturnValue({
      listPendingJobsForAccount: () => [{ availableAt, status, attempts: 0,
        createdAt: wake.occurredAt, kind: "resource" }],
    });
    mocks.resolveHostedDeviceSyncWakeRecovery.mockReturnValue({
      retryAt: "2999-01-01T00:00:00Z",
      wake: { ...wake, hint: { jobs: [{ kind: "resource", availableAt }] } },
    });
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      drainWorker: async () => 0, getNextJobWakeAt: () => null,
      getNextWakeAt: () => null, listAccounts: () => [],
      listJobFailureDiagnostics: () => [], listJobTimingDiagnostics: () => [],
      runSchedulerOnce: async () => undefined,
    });
    await runHostedDeviceSyncWakeLane({ wake, deviceSyncPort: createMaintenanceDeviceSyncPortStub(),
      resolvedConfig: { deviceSync: DEVICE_SYNC_CONFIG }, retainFollowUpWakeUntilCheckpoint: true,
      runtimeLogPlatform: { logPort: { async write(request) {
        const parsed = parseHostedRuntimeLogRequest(request);
        logRequests.push(parsed); return { loggedCount: parsed.entries.length };
      } } }, timeoutMs: null, vaultRoot: maintenanceVaultRoot });
    await drainHostedRuntimeLogWritesBestEffort();
    const pass = logRequests.flatMap(request => request.entries)
      .find(entry => entry.eventCode === "device-sync.pass_finished")?.redactedJson;
    expect(pass).toMatchObject({ pendingJobCountAfter: 1, outgoingRetainedJobCount: 1,
      pendingRunnableJobCountAfter: expected,
      outgoingRetainedRunnableJobCount: status === "running" ? 0 : expected });
  });

  it("runs only the hosted device-sync lane", async () => {
    const logRequests: HostedRuntimeLogRequest[] = [];
    const queueJobKinds = [
      "backfill",
      "deauthorization",
      "deauthorize",
      "delete",
      "push_source_recovery",
      "reconcile",
      "resource",
      "authorization",
    ] as const;
    const drainWorker = vi.fn()
      .mockResolvedValueOnce(1)
      .mockResolvedValue(0);
    const listPendingJobsForAccount = vi.fn()
      .mockReturnValueOnce(Array.from(
        { length: HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT + 1 },
        (_, index) => ({
          attempts: index % 4,
          createdAt: "2026-04-07T23:58:00.000Z",
          kind: queueJobKinds[index % queueJobKinds.length],
          status: index === 0 ? "running" : "queued",
        }),
      ))
      .mockReturnValueOnce([
        {
          attempts: 3,
          createdAt: "2026-04-07T23:58:00.000Z",
          kind: "resource",
          status: "queued",
        },
      ]);
    mocks.requireHostedRuntimeDeviceSyncStore.mockReturnValue({
      listPendingJobsForAccount,
    });
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close: vi.fn(),
      drainWorker,
      getNextJobWakeAt: () => "2026-04-08T00:30:00.000Z",
      getNextWakeAt: () => "2026-04-08T00:30:00.000Z",
      listAccounts: vi.fn(() => []),
      listJobFailureDiagnostics: vi.fn(() => []),
      listJobTimingDiagnostics: vi.fn(() => [{
        at: "2026-04-08T00:00:45.000Z",
        attempts: 1,
        connectionSourceReadCount: 1,
        connectionSourceReadElapsedMs: 250,
        credentialRefreshCount: 0,
        credentialRefreshElapsedMs: 0,
        durableProgressCommitted: false,
        elapsedMs: 45_000,
        jobCount: 1,
        jobKind: "resource",
        outcome: "yielded",
        provider: "junction",
        providerExecutionElapsedMs: 44_900,
        providerInventoryRequestCount: 1,
        providerInventoryRequestElapsedMs: 34_000,
        providerResourceRequestCount: 1,
        providerResourceRequestElapsedMs: 6_000,
        providerUnattributedElapsedMs: 4_650,
        resource: "sleep",
        snapshotImportCount: 0,
        snapshotImportOutcomes: { applied: 0, noop: 0, failed: 0, unknown: 0 },
        completeSourceDayImportOutcomes: { applied: 0, noop: 0, failed: 0, unknown: 0 },
        snapshotImportElapsedMs: 0,
        snapshotCanonicalCoreElapsedMs: 0,
        snapshotCanonicalWriteElapsedMs: 0,
        snapshotEventIdentityIndexCacheHitCount: 0,
        snapshotEventIdentityIndexElapsedMs: 0,
        snapshotIngestInspectionElapsedMs: 125,
        snapshotIngestInventoryCacheHitCount: 1,
        snapshotNormalizationElapsedMs: 0,
      }]),
      runSchedulerOnce: vi.fn(async () => undefined),
    });
    const shouldYieldDeviceSync = vi.fn(() => false);

    const result = await runHostedDeviceSyncWakeLane({
      deviceSyncPort: {
        ackDirtyStateProcessed: vi.fn(),
        applyUpdates: vi.fn(),
        createConnectLink: vi.fn(),
        fetchDirtyStates: vi.fn(async () => ({
          hasMore: false,
          items: [],
          nextWakeAt: null,
          userId: "member_123",
        })),
        fetchSnapshot: vi.fn(),
      },
      wake: {
        eventId: "evt_device_sync_lane",
        kind: "device-sync.wake",
        occurredAt: "2026-04-08T00:00:00.000Z",
        reason: "connected",
        userId: "member_123",
      },
      resolvedConfig: {
        deviceSync: DEVICE_SYNC_CONFIG,
      },
      runtimeLogContext: {
        attemptId: "attempt_device_sync_lane",
        leaseGeneration: "7",
        workspaceVersion: "8",
      },
      runtimeLogPlatform: {
        logPort: {
          async write(request) {
            const parsed = parseHostedRuntimeLogRequest(request);
            logRequests.push(parsed);
            return { loggedCount: parsed.entries.length };
          },
        },
      },
      shouldYieldDeviceSync,
      timeoutMs: 45_000,
      vaultRoot: maintenanceVaultRoot,
    });
    await drainHostedRuntimeLogWritesBestEffort();

    assert.deepEqual(result, {
      deviceSyncProcessed: 1,
      deviceSyncSkipped: false,
      nextWakeAt: "2026-04-08T00:30:00.000Z",
      nextWakeReason: "device-sync.reconcile",
      parserProcessed: 0,
      postCheckpointRecord: null,
    });
    assert.equal(Object.hasOwn(result, "systemProgressed"), false);
    expect(drainWorker).toHaveBeenCalledWith(
      HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT,
      "local_scheduled_account",
      expect.any(Object),
    );
    expect(listPendingJobsForAccount).toHaveBeenNthCalledWith(
      1,
      "local_scheduled_account",
      HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT + 1,
    );
    expect(listPendingJobsForAccount).toHaveBeenNthCalledWith(
      2,
      "local_scheduled_account",
      HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT + 1,
    );
    expect(shouldYieldDeviceSync).toHaveBeenCalled();
    expect(mocks.runAssistantAutomationPass).not.toHaveBeenCalled();
    const lifecycleEntries = logRequests
      .flatMap((request) => request.entries)
      .filter((entry) => entry.eventCode.startsWith("device-sync.pass_"));
    expect(lifecycleEntries).toEqual([
      expect.objectContaining({
        attemptId: "attempt_device_sync_lane",
        eventCode: "device-sync.pass_started",
        leaseGeneration: "7",
        redactedJson: expect.objectContaining({
          lifecycle: "started",
          passStage: "starting",
          wakeKind: "device-sync.wake",
        }),
        workspaceVersion: "8",
      }),
      expect.objectContaining({
        attemptId: "attempt_device_sync_lane",
        eventCode: "device-sync.pass_finished",
        leaseGeneration: "7",
        redactedJson: expect.objectContaining({
          nextWakeAtPresent: true,
          outcome: "completed",
          passStage: "completed",
          postCheckpointRecordPresent: false,
          processedJobs: 1,
          deviceSyncJobTimingCount: 1,
          deviceSyncJobTimingSampleLimit: 16,
          deviceSyncJobTimingSummaries: [{
            attempts: 1,
            connectionSourceReadCount: 1,
            connectionSourceReadElapsedMs: 250,
            credentialRefreshCount: 0,
            credentialRefreshElapsedMs: 0,
            durableProgressCommitted: false,
            elapsedMs: 45_000,
            jobCount: 1,
            jobKind: "resource",
            outcome: "yielded",
            provider: "junction",
            providerExecutionElapsedMs: 44_900,
            providerInventoryRequestCount: 1,
            providerInventoryRequestElapsedMs: 34_000,
            providerResourceRequestCount: 1,
            providerResourceRequestElapsedMs: 6_000,
            providerUnattributedElapsedMs: 4_650,
            resource: "sleep",
            snapshotImportCount: 0,
            snapshotImportElapsedMs: 0,
            snapshotCanonicalCoreElapsedMs: 0,
            snapshotCanonicalWriteElapsedMs: 0,
            snapshotEventIdentityIndexCacheHitCount: 0,
            snapshotEventIdentityIndexElapsedMs: 0,
            snapshotIngestInspectionElapsedMs: 125,
            snapshotIngestInventoryCacheHitCount: 1,
            snapshotNormalizationElapsedMs: 0,
          }],
          deviceSyncJobTimingTruncated: false,
          pendingJobCountAfter: 1,
          pendingJobCountAfterTruncated: false,
          pendingJobCountBefore: HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT,
          pendingJobCountBeforeTruncated: true,
          pendingJobKindCountsAfter: ["resource=1"],
          pendingJobKindCountsBefore: [
            "backfill=13",
            "deauth=26",
            "delete=13",
            "other=12",
            "push_source_recovery=12",
            "reconcile=12",
            "resource=12",
          ],
          pendingJobMaxAttemptsAfter: 3,
          pendingJobMaxAttemptsBefore: 3,
          pendingJobOldestAgeMsAfter: expect.any(Number),
          pendingJobOldestAgeMsBefore: expect.any(Number),
          pendingJobQueueSampleLimit: HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT,
          pendingQueuedJobCountAfter: 1,
          pendingQueuedJobCountBefore: 99,
          pendingRunningJobCountAfter: 0,
          pendingRunningJobCountBefore: 1,
          queueSnapshotAfterPresent: true,
          queueSnapshotBeforePresent: true,
          skipped: false,
          workerJobLimitReached: false,
          yieldReason: null,
        }),
        workspaceVersion: "8",
      }),
    ]);
  });

  it("totals all source reads and committed continuation progress while emitting only the 16 slowest job timings", async () => {
    const logRequests: HostedRuntimeLogRequest[] = [];
    const elapsedMsByClaim = [
      3_000,
      18_000,
      1_000,
      17_000,
      5_000,
      16_000,
      7_000,
      15_000,
      9_000,
      14_000,
      11_000,
      13_000,
      2_000,
      12_000,
      4_000,
      10_000,
      6_000,
      8_000,
    ];
    mocks.requireHostedRuntimeDeviceSyncStore.mockReturnValue({
      listPendingJobsForAccount: vi.fn(() => []),
    });
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close: vi.fn(),
      drainWorker: vi.fn().mockResolvedValue(0),
      getNextJobWakeAt: () => "2026-04-08T00:30:00.000Z",
      getNextWakeAt: () => "2026-04-08T00:30:00.000Z",
      listAccounts: vi.fn(() => []),
      listJobFailureDiagnostics: vi.fn(() => []),
      listJobTimingDiagnostics: vi.fn(() => elapsedMsByClaim.map((elapsedMs) => ({
        at: "2026-04-08T00:00:45.000Z",
        attempts: 1,
        canonicalProgressCommitted: true as const,
        ...(elapsedMs <= 2_000 ? { continuationProgressCommitted: true as const } : {}),
        connectionSourceReadCount: elapsedMs / 1_000,
        connectionSourceReadElapsedMs: 0,
        credentialRefreshCount: 0,
        credentialRefreshElapsedMs: 0,
        durableProgressCommitted: true,
        elapsedMs,
        historicalPullReadiness: "pending",
        scheduledJobCount: 1,
        nextScheduledJobDelayMs: 86_400_000,
        jobCount: 1,
        jobKind: "resource",
        outcome: "completed",
        provider: "junction",
        providerExecutionElapsedMs: elapsedMs,
        providerInventoryRequestCount: 0,
        providerInventoryRequestElapsedMs: 0,
        providerResourceRequestCount: 0,
        providerResourceRequestElapsedMs: 0,
        providerUnattributedElapsedMs: elapsedMs,
        resource: elapsedMs === 1_000 ? "blood_oxygen"
          : elapsedMs === 2_000 ? "electrocardiogram_voltage" : "sleep",
        snapshotImportCount: 4,
        snapshotImportOutcomes: elapsedMs === 8_000
          ? { applied: 0, noop: 4, failed: 0, unknown: 0 }
          : { applied: 1, noop: 1, failed: 1, unknown: 1 },
        completeSourceDayImportOutcomes: { applied: 0, noop: 1, failed: 1, unknown: 0 },
        snapshotImportElapsedMs: 0,
        snapshotCanonicalCoreElapsedMs: 0,
        snapshotCanonicalWriteElapsedMs: 0,
        snapshotEventIdentityIndexCacheHitCount: 0,
        snapshotEventIdentityIndexElapsedMs: 0,
        snapshotIngestInspectionElapsedMs: 0,
        snapshotIngestInventoryCacheHitCount: 0,
        snapshotNormalizationElapsedMs: 0,
      }))),
      runSchedulerOnce: vi.fn(async () => undefined),
    });

    const result = await runHostedDeviceSyncWakeLane({
      deviceSyncPort: createMaintenanceDeviceSyncPortStub(),
      resolvedConfig: {
        deviceSync: DEVICE_SYNC_CONFIG,
      },
      runtimeLogPlatform: {
        logPort: {
          async write(request) {
            const parsed = parseHostedRuntimeLogRequest(request);
            logRequests.push(parsed);
            return { loggedCount: parsed.entries.length };
          },
        },
      },
      timeoutMs: 45_000,
      vaultRoot: maintenanceVaultRoot,
      wake: {
        eventId: "evt_device_sync_timing_sample",
        kind: "device-sync.wake",
        occurredAt: "2026-04-08T00:00:00.000Z",
        reason: "reconcile_due",
        userId: "member_123",
      },
    });
    await drainHostedRuntimeLogWritesBestEffort();

    assert.equal(result.systemProgressed, true);

    const finishedEntry = logRequests
      .flatMap((request) => request.entries)
      .find((entry) => entry.eventCode === "device-sync.pass_finished");
    const timingSummaries = finishedEntry?.redactedJson
      ?.deviceSyncJobTimingSummaries;
    assert(finishedEntry);
    assert.ok(Object.keys(finishedEntry.redactedJson ?? {}).length > 96);
    assert.ok(Object.keys(finishedEntry.redactedJson ?? {}).length <= 128);
    assert(Array.isArray(timingSummaries));
    const timingSummaryObjects = timingSummaries as Array<
      Record<string, boolean | number | string | null>
    >;
    expect(finishedEntry?.redactedJson).toEqual(expect.objectContaining({
      deviceSyncStageIdentityIndexCount: 72,
      deviceSyncStageIdentityIndexTotalMs: 0,
      deviceSyncStageNormalizationCount: 72,
      deviceSyncStageProviderFetchCount: 0,
      deviceSyncAppliedJobRowCount: 17,
      deviceSyncNoopJobRowCount: 1,
      deviceSyncFailedJobRowCount: 0,
      deviceSyncOtherJobRowCount: 0,
      deviceSyncNoopJobRowTotalMs: 8_000,
      deviceSyncNoopImportTotalMs: 0,
      deviceSyncConnectionSourceReadCount: 171,
      deviceSyncContinuationProgressCommittedCount: 2,
      deviceSyncImportAppliedCount: 17,
      deviceSyncImportNoopCount: 21,
      deviceSyncImportFailedCount: 17,
      deviceSyncImportUnknownCount: 17,
      deviceSyncCompleteSourceDayImportAppliedCount: 0,
      deviceSyncCompleteSourceDayImportNoopCount: 18,
      deviceSyncCompleteSourceDayImportFailedCount: 18,
      deviceSyncCompleteSourceDayImportUnknownCount: 0,
      deviceSyncJobTimingCount: 18,
      deviceSyncBloodOxygenCompletedJobCount: 1,
      deviceSyncBloodOxygenFailedJobCount: 0,
      deviceSyncBloodOxygenImportAppliedCount: 1,
      deviceSyncBloodOxygenImportNoopCount: 1,
      deviceSyncBloodOxygenImportFailedCount: 1,
      deviceSyncBloodOxygenImportUnknownCount: 1,
      deviceSyncEcgCompletedJobCount: 1,
      deviceSyncEcgFailedJobCount: 0,
      deviceSyncEcgImportAppliedCount: 1,
      deviceSyncEcgImportNoopCount: 1,
      deviceSyncEcgImportFailedCount: 1,
      deviceSyncEcgImportUnknownCount: 1,
      deviceSyncJobTimingSampleLimit: 16,
      deviceSyncJobTimingTruncated: true,
    }));
    const sharedDetails = sanitizeHostedExecutionStructuredLogDetails({
      deviceSyncContinuationProgressCommittedCount:
        finishedEntry.redactedJson?.deviceSyncContinuationProgressCommittedCount ?? null,
      deviceSyncBloodOxygenCompletedJobCount:
        finishedEntry.redactedJson?.deviceSyncBloodOxygenCompletedJobCount ?? null,
      deviceSyncBloodOxygenImportAppliedCount:
        finishedEntry.redactedJson?.deviceSyncBloodOxygenImportAppliedCount ?? null,
      deviceSyncEcgCompletedJobCount:
        finishedEntry.redactedJson?.deviceSyncEcgCompletedJobCount ?? null,
      deviceSyncEcgImportAppliedCount:
        finishedEntry.redactedJson?.deviceSyncEcgImportAppliedCount ?? null,
    });
    expect(sharedDetails).toMatchObject({
      deviceSyncContinuationProgressCommittedCount: 2,
      deviceSyncBloodOxygenCompletedJobCount: 1,
      deviceSyncBloodOxygenImportAppliedCount: 1,
      deviceSyncEcgCompletedJobCount: 1,
      deviceSyncEcgImportAppliedCount: 1,
    });
    expect(timingSummaryObjects).toHaveLength(16);
    expect(timingSummaryObjects[0]).toMatchObject({
      historicalPullReadiness: "pending",
      scheduledJobCount: 1,
      nextScheduledJobDelayMs: 86_400_000,
    });
    expect(timingSummaryObjects.map((summary) => summary.elapsedMs)).toEqual(
      Array.from({ length: 16 }, (_, index) => 18_000 - index * 1_000),
    );
    expect(timingSummaryObjects).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ elapsedMs: 1_000 }),
        expect.objectContaining({ elapsedMs: 2_000 }),
      ]),
    );
    expect(() => parseHostedRuntimeLogRequest({
      entries: [finishedEntry],
    })).not.toThrow();
  });

  const lineageAccountId = "local_lineage_account";
  const lineageConnectionId = "dsc_synthetic_lineage";
  const lineageIdentity = (index: number, accountId = lineageAccountId) => ({
    accountId, dedupeKey: `synthetic-lineage-window-${index}`, jobId: `synthetic_job_${index}`,
  });
  const lineageTiming = (input: {
    durableProgressCommitted?: boolean;
    identities?: ReturnType<typeof lineageIdentity>[];
    imports?: Partial<{ applied: number; failed: number; noop: number; unknown: number }>;
    outcome: "cancelled" | "completed" | "deferred" | "failed" | "yielded";
    scheduledJobCount?: number;
  }) => ({
    at: "2026-04-08T00:00:45.000Z", attempts: 1,
    connectionSourceReadCount: 0, connectionSourceReadElapsedMs: 0,
    credentialRefreshCount: 0, credentialRefreshElapsedMs: 0,
    durableProgressCommitted: input.durableProgressCommitted ?? input.outcome === "completed",
    elapsedMs: 1,
    ...(input.scheduledJobCount === undefined ? {} : { scheduledJobCount: input.scheduledJobCount }),
    jobCount: input.identities?.length ?? 1,
    ...(input.identities ? { jobIdentities: input.identities } : {}),
    jobKind: "resource", outcome: input.outcome, provider: "demo",
    providerExecutionElapsedMs: 1, providerInventoryRequestCount: 0, providerInventoryRequestElapsedMs: 0,
    providerResourceRequestCount: 0, providerResourceRequestElapsedMs: 0, providerUnattributedElapsedMs: 1,
    snapshotImportCount: 0,
    snapshotImportOutcomes: { applied: 0, failed: 0, noop: 0, unknown: 0, ...input.imports },
    completeSourceDayImportOutcomes: { applied: 0, failed: 0, noop: 0, unknown: 0 },
    snapshotImportElapsedMs: 0, snapshotCanonicalCoreElapsedMs: 0, snapshotCanonicalWriteElapsedMs: 0,
    snapshotEventIdentityIndexCacheHitCount: 0, snapshotEventIdentityIndexElapsedMs: 0,
    snapshotIngestInspectionElapsedMs: 0, snapshotIngestInventoryCacheHitCount: 0,
    snapshotNormalizationElapsedMs: 0,
  });
  const runLineageLane = async (input: {
    connectionId?: string;
    failures?: unknown[];
    hintJobs: Array<{ dedupeKey?: string; kind: string }>;
    processedJobs: number;
    retainedHintJobs: Array<{ dedupeKey?: string; kind: string }>;
    timings: ReturnType<typeof lineageTiming>[];
  }) => {
    const logRequests: HostedRuntimeLogRequest[] = [];
    const wake = {
      eventId: "evt_lineage", kind: "device-sync.wake" as const,
      ...(input.connectionId ? { connectionId: input.connectionId } : {}),
      hint: { jobs: input.hintJobs }, occurredAt: "2026-04-08T00:00:00.000Z",
      reason: "reconcile_due" as const, userId: "synthetic-lineage-member",
    };
    mocks.resolveHostedDeviceSyncWakeLocalAccountId.mockReturnValue(lineageAccountId);
    mocks.syncHostedDeviceSyncControlPlaneState.mockResolvedValue({
      hostedToLocalAccountIds: new Map([[lineageConnectionId, lineageAccountId]]),
      localToHostedAccountIds: new Map([[lineageAccountId, lineageConnectionId]]),
      observedTokenVersions: new Map(), pendingDirtyAcks: [], pendingDirtyPayloadJobs: [], snapshot: null,
    });
    mocks.resolveHostedDeviceSyncWakeRecovery.mockReturnValue({
      retryAt: "2026-04-08T00:30:00.000Z",
      wake: { ...wake, connectionId: lineageConnectionId, hint: { jobs: input.retainedHintJobs } },
    });
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close: vi.fn(), drainWorker: vi.fn(async () => input.processedJobs),
      getNextJobWakeAt: () => "2026-04-08T00:30:00.000Z", getNextWakeAt: () => "2026-04-08T00:30:00.000Z",
      listAccounts: vi.fn(() => []), listJobFailureDiagnostics: vi.fn(() => input.failures ?? []),
      listJobTimingDiagnostics: vi.fn(() => input.timings), runSchedulerOnce: vi.fn(async () => undefined),
    });
    await runHostedDeviceSyncWakeLane({
      deviceSyncPort: createMaintenanceDeviceSyncPortStub(),
      resolvedConfig: { deviceSync: DEVICE_SYNC_CONFIG },
      retainFollowUpWakeUntilCheckpoint: true,
      runtimeLogContext: { attemptId: "attempt_lineage", leaseGeneration: "3", workspaceVersion: "4" },
      runtimeLogPlatform: { logPort: { async write(request) {
        const parsed = parseHostedRuntimeLogRequest(request);
        logRequests.push(parsed);
        return { loggedCount: parsed.entries.length };
      } } },
      timeoutMs: 45_000,
      vaultRoot: maintenanceVaultRoot,
      wake,
    });
    await drainHostedRuntimeLogWritesBestEffort();
    const entries = logRequests.flatMap((request) => request.entries);
    return {
      failed: entries.find((entry) => entry.eventCode === "device-sync.job_failed"),
      finished: entries.find((entry) => entry.eventCode === "device-sync.pass_finished"),
      serialized: JSON.stringify(logRequests),
    };
  };
  const splitLineage = (value: unknown): string[] => {
    assert.ok(Array.isArray(value));
    return value.flatMap((chunk) => String(chunk).split(","));
  };

  it("emits opaque job lineage that separates attempts, imports, handoff, and unknown coverage", async () => {
    const { failed, finished, serialized } = await runLineageLane({
      connectionId: lineageConnectionId,
      failures: [{
        accountId: lineageAccountId, accountStatus: null, attempts: 1,
        code: "SYNTHETIC_PROVIDER_UNAVAILABLE", details: {}, jobDisposition: "queued",
        jobIdentities: [lineageIdentity(6)], jobKind: "resource", maxAttempts: 5,
        provider: "demo", remainingAttempts: 4, retryable: true,
        summary: "Synthetic provider outage.",
      }],
      hintJobs: [{ dedupeKey: "synthetic-lineage-window-6", kind: "resource" }, { kind: "resource" }],
      // The diagnostics below observe 11 rows; a twelfth processed row models
      // buffer eviction. Unknown = other connection + legacy row + evicted row.
      processedJobs: 12,
      retainedHintJobs: [{ dedupeKey: "synthetic-lineage-window-6", kind: "resource" }],
      timings: [
        lineageTiming({ identities: [lineageIdentity(1), lineageIdentity(2)], imports: { applied: 1, noop: 1 }, outcome: "completed" }),
        lineageTiming({ identities: [lineageIdentity(3)], imports: { noop: 2 }, outcome: "completed" }),
        lineageTiming({ identities: [lineageIdentity(4)], outcome: "completed", scheduledJobCount: 1 }),
        lineageTiming({ durableProgressCommitted: true, identities: [lineageIdentity(5)], imports: { applied: 1, failed: 1 }, outcome: "failed" }),
        lineageTiming({ identities: [lineageIdentity(6)], imports: { unknown: 1 }, outcome: "failed" }),
        lineageTiming({ identities: [lineageIdentity(7)], outcome: "deferred" }),
        lineageTiming({ identities: [lineageIdentity(8)], outcome: "yielded" }),
        lineageTiming({ identities: [lineageIdentity(9)], outcome: "cancelled" }),
        // Another connection's row and a legacy diagnostic without identity.
        lineageTiming({ identities: [lineageIdentity(10, "local_lineage_other_account")], outcome: "completed" }),
        lineageTiming({ outcome: "completed" }),
      ],
    });

    // Failure, pass, and the attempt's checkpoint share typed invocation context.
    for (const entry of [failed, finished]) {
      expect(entry).toMatchObject({ attemptId: "attempt_lineage", leaseGeneration: "3", workspaceVersion: "4" });
    }
    const [failedFingerprint, ...otherFailed] = splitLineage(failed?.redactedJson?.failureJobLineage);
    expect(otherFailed).toEqual([]);
    expect(failedFingerprint).toMatch(/^[a-f0-9]{16}$/u);
    expect(failed?.redactedJson?.failureJobLineageTruncated).toBe(false);

    const pass = finished?.redactedJson;
    const executed = splitLineage(pass?.deviceSyncJobLineage);
    expect(executed.map((item) => item.slice(17))).toEqual([
      "cab", "cab", "cns", "h0s", "pes", "fus", "d0s", "y0s", "x0s",
    ]);
    expect(executed).toContain(`${failedFingerprint}:fus`);
    expect(pass).toMatchObject({
      deviceSyncJobLineageCount: 9,
      deviceSyncJobLineageTruncated: false,
      deviceSyncJobLineageUnknownCount: 3,
      incomingRetainedJobLineageTruncated: false,
      outgoingRetainedJobLineage: [failedFingerprint],
      outgoingRetainedJobLineageTruncated: false,
    });
    const incoming = splitLineage(pass?.incomingRetainedJobLineage);
    expect(incoming).toHaveLength(2);
    expect(incoming).toContain(failedFingerprint);
    for (const raw of ["synthetic-lineage-window", "synthetic_job_", lineageAccountId,
      "local_lineage_other_account", lineageConnectionId, "synthetic-lineage-member"]) {
      expect(serialized).not.toContain(raw);
    }
  });

  it("bounds lineage at the pass job limit and reports missing wake context as unknown", async () => {
    const overLimit = HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT + 5;
    const { finished } = await runLineageLane({
      hintJobs: [{ dedupeKey: "synthetic-lineage-window-1", kind: "resource" }],
      processedJobs: overLimit,
      retainedHintJobs: Array.from({ length: overLimit }, (_, index) => ({
        dedupeKey: `synthetic-lineage-window-${index}`, kind: "resource",
      })),
      timings: Array.from({ length: overLimit }, (_, index) =>
        lineageTiming({ identities: [lineageIdentity(index)], outcome: "completed" })),
    });

    const pass = finished?.redactedJson;
    expect(pass).toMatchObject({
      deviceSyncJobLineageCount: overLimit,
      deviceSyncJobLineageTruncated: true,
      deviceSyncJobLineageUnknownCount: 0,
      // A hinted wake without hosted connection identity cannot be digested.
      incomingRetainedJobLineage: null,
      incomingRetainedJobLineageTruncated: null,
      outgoingRetainedJobLineageTruncated: true,
    });
    for (const key of ["deviceSyncJobLineage", "outgoingRetainedJobLineage"]) {
      const chunks = pass?.[key];
      assert.ok(Array.isArray(chunks));
      expect(chunks.length).toBeLessThanOrEqual(16);
      expect(chunks.every((chunk) => String(chunk).length <= 2_048)).toBe(true);
      expect(splitLineage(chunks)).toHaveLength(HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT);
    }
  });

  it("reads and digests only the bounded prefix of large queues, executions, and failed batches", () => {
    const size = 1_000;
    const limit = HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT;
    let keyReads = 0;
    // Each getter read is one key handed to the digest.
    const countedHint = (index: number) => ({
      kind: "resource",
      get dedupeKey() { keyReads += 1; return `synthetic-retained-${index}`; },
    });
    const countedIdentity = (index: number) => ({
      accountId: lineageAccountId,
      jobId: `synthetic_job_${index}`,
      get dedupeKey() { keyReads += 1; return `synthetic-lineage-window-${index}`; },
    });
    const hostedConnectionIds = new Map([[lineageAccountId, lineageConnectionId]]);
    const wake = {
      connectionId: lineageConnectionId, eventId: "evt_bounded_lineage",
      hint: { jobs: Array.from({ length: size }, (_, index) => countedHint(index)) },
      kind: "device-sync.wake" as const, occurredAt: "2026-04-08T00:00:00.000Z",
      reason: "reconcile_due" as const, userId: "synthetic-lineage-member",
    };
    const identities = Array.from({ length: size }, (_, index) => countedIdentity(index));

    const pass = buildHostedDeviceSyncPassLineageDiagnostics({
      hostedConnectionIds,
      jobTimingDiagnostics: [lineageTiming({ identities, outcome: "completed" })],
      processedJobs: size,
      result: {
        deviceSyncProcessed: size, deviceSyncSkipped: false, nextWakeAt: null, parserProcessed: 0,
        postCheckpointRecord: { kind: "device-sync.dirty-processed-batch", records: [], retainedWake: wake },
      },
      wake,
    });
    // Incoming, outgoing, and executed lists each read only `limit` keys.
    expect(keyReads).toBe(3 * limit);
    expect(pass).toMatchObject({
      deviceSyncJobLineageCount: size,
      deviceSyncJobLineageTruncated: true,
      deviceSyncJobLineageUnknownCount: 0,
      incomingRetainedJobLineageTruncated: true,
      outgoingRetainedJobLineageTruncated: true,
    });
    for (const key of ["deviceSyncJobLineage", "incomingRetainedJobLineage", "outgoingRetainedJobLineage"]) {
      expect(splitLineage(pass[key])).toHaveLength(limit);
    }
    // The deterministic prefix is the first hints in queue order.
    keyReads = 0;
    const prefix = buildHostedDeviceSyncPassLineageDiagnostics({
      hostedConnectionIds, jobTimingDiagnostics: [], processedJobs: 0, result: null,
      wake: { ...wake, hint: { jobs: wake.hint.jobs.slice(0, limit) } },
    });
    expect(prefix.incomingRetainedJobLineage).toEqual(pass.incomingRetainedJobLineage);
    expect(prefix.incomingRetainedJobLineageTruncated).toBe(false);

    keyReads = 0;
    const failure = buildHostedDeviceSyncFailureJobLineage({
      failureDiagnostic: {
        accountId: lineageAccountId, accountStatus: null, code: "SYNTHETIC_PROVIDER_UNAVAILABLE",
        details: {}, jobIdentities: identities, retryable: true,
      },
      hostedConnectionIds,
      userId: wake.userId,
    });
    expect(keyReads).toBe(limit);
    expect(failure.failureJobLineageTruncated).toBe(true);
    expect(splitLineage(failure.failureJobLineage)).toHaveLength(limit);
  });

  it.each([
    { commitSucceeds: false, continuationProgress: false },
    { commitSucceeds: true, continuationProgress: false },
    { commitSucceeds: true, continuationProgress: true },
  ])("reports only committed continuation advancement: $commitSucceeds, $continuationProgress", async ({ commitSucceeds, continuationProgress }) => {
    const logRequests: HostedRuntimeLogRequest[] = [];
    mocks.requireHostedRuntimeDeviceSyncStore.mockReturnValue({
      listPendingJobsForAccount: vi.fn(() => []),
    });
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close: vi.fn(),
      drainWorker: vi.fn().mockResolvedValue(1),
      getNextJobWakeAt: () => "2026-04-08T00:30:00.000Z",
      getNextWakeAt: () => "2026-04-08T00:30:00.000Z",
      listAccounts: vi.fn(() => []),
      listJobFailureDiagnostics: vi.fn(() => []),
      listJobTimingDiagnostics: vi.fn(() => [{
        at: "2026-04-08T00:00:45.000Z",
        attempts: 1,
        connectionSourceReadCount: 0,
        connectionSourceReadElapsedMs: 0,
        credentialRefreshCount: 0,
        credentialRefreshElapsedMs: 0,
        durableProgressCommitted: commitSucceeds,
        ...(continuationProgress ? { continuationProgressCommitted: true as const } : {}),
        elapsedMs: 1,
        jobCount: 1,
        jobKind: "resource",
        outcome: commitSucceeds ? "completed" : "cancelled",
        provider: "junction",
        providerExecutionElapsedMs: 1,
        providerInventoryRequestCount: 0,
        providerInventoryRequestElapsedMs: 0,
        providerResourceRequestCount: 0,
        providerResourceRequestElapsedMs: 0,
        providerUnattributedElapsedMs: 1,
        snapshotImportCount: 0,
        snapshotImportOutcomes: { applied: 0, noop: 0, failed: 0, unknown: 0 },
        completeSourceDayImportOutcomes: { applied: 0, noop: 0, failed: 0, unknown: 0 },
        snapshotImportElapsedMs: 0,
        snapshotCanonicalCoreElapsedMs: 0,
        snapshotCanonicalWriteElapsedMs: 0,
        snapshotEventIdentityIndexCacheHitCount: 0,
        snapshotEventIdentityIndexElapsedMs: 0,
        snapshotIngestInspectionElapsedMs: 0,
        snapshotIngestInventoryCacheHitCount: 0,
        snapshotNormalizationElapsedMs: 0,
      }]),
      runSchedulerOnce: vi.fn(async () => undefined),
    });

    const result = await runHostedDeviceSyncWakeLane({
      deviceSyncPort: createMaintenanceDeviceSyncPortStub(),
      resolvedConfig: {
        deviceSync: DEVICE_SYNC_CONFIG,
      },
      runtimeLogPlatform: {
        logPort: {
          async write(request) {
            const parsed = parseHostedRuntimeLogRequest(request);
            logRequests.push(parsed);
            return { loggedCount: parsed.entries.length };
          },
        },
      },
      timeoutMs: 45_000,
      vaultRoot: maintenanceVaultRoot,
      wake: {
        eventId: "evt_device_sync_local_progress",
        kind: "device-sync.wake",
        occurredAt: "2026-04-08T00:00:00.000Z",
        reason: "reconcile_due",
        userId: "member_123",
      },
    });

    assert.equal(result.systemProgressed === true, continuationProgress);
    await drainHostedRuntimeLogWritesBestEffort();
    const finishedEntry = logRequests
      .flatMap((request) => request.entries)
      .find((entry) => entry.eventCode === "device-sync.pass_finished");
    assert.equal(
      finishedEntry?.redactedJson?.deviceSyncContinuationProgressCommittedCount,
      continuationProgress ? 1 : 0,
    );
  });

  it.each(["drained", "foreground", "canonical_receipt_capacity", "outer", "timeout"] as const)(
    "drains a long device backlog until %s without weakening cancellation",
    async (stop) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-04-08T00:00:00.000Z"));
      const controller = new AbortController();
      const logRequests: HostedRuntimeLogRequest[] = [];
      let foregroundPending = false;
      let shouldYieldJobExecution: (() => boolean) | null = null;
      let markDrainStarted: () => void = () => undefined;
      const drainStarted = new Promise<void>((resolve) => { markDrainStarted = resolve; });
      const jobCount = stop === "drained" ? 6 : 20;
      const drainWorker = vi.fn(async (limit: number) => {
        markDrainStarted();
        let completed = 0;
        while (completed < Math.min(limit, jobCount) && !shouldYieldJobExecution?.()) {
          await new Promise<void>((resolve) => setTimeout(resolve, 30_000));
          completed += 1;
        }
        return completed;
      });
      mocks.createHostedRuntimeDeviceSyncService.mockImplementation((input: {
        config: { shouldYieldJobExecution: (() => boolean) | null };
      }) => {
        shouldYieldJobExecution = input.config.shouldYieldJobExecution;
        return {
          close: vi.fn(),
          drainWorker,
          getNextJobWakeAt: () => null,
          listAccounts: () => [],
          listJobFailureDiagnostics: () => [],
          runSchedulerOnce: async () => undefined,
        };
      });
      try {
        const resultPromise = runHostedDeviceSyncWakeLane({
          deviceSyncPort: createMaintenanceDeviceSyncPortStub(),
          resolvedConfig: { deviceSync: DEVICE_SYNC_CONFIG },
          shouldYieldDeviceSync: () => foregroundPending,
          ...(stop !== "foreground"
            ? { cooperativeYieldReason: "canonical_receipt_capacity" as const } : {}),
          runtimeLogPlatform: {
            logPort: {
              async write(request) {
                logRequests.push(parseHostedRuntimeLogRequest(request));
                return { loggedCount: request.entries.length };
              },
            },
          },
          signal: controller.signal,
          timeoutMs: HOSTED_DEVICE_SYNC_PASS_TIMEOUT_MS,
          vaultRoot: maintenanceVaultRoot,
          wake: {
            eventId: "evt_device_sync_long_drain",
            kind: "device-sync.wake",
            occurredAt: "2026-04-08T00:00:00.000Z",
            reason: "reconcile_due",
            userId: "member_123",
          },
        });
        await drainStarted;
        if (stop === "foreground" || stop === "canonical_receipt_capacity" || stop === "outer") {
          await vi.advanceTimersByTimeAsync(149_975);
          if (stop !== "outer") foregroundPending = true;
          else controller.abort(new Error("workspace invocation preempted"));
          await vi.advanceTimersByTimeAsync(25);
        } else {
          await vi.advanceTimersByTimeAsync(stop === "drained" ? 180_000 : 300_000);
        }
        const result = await resultPromise;
        await drainHostedRuntimeLogWritesBestEffort();
        const finished = logRequests.flatMap(({ entries }) => entries)
          .find(({ eventCode }) => eventCode === "device-sync.pass_finished");
        expect(finished?.redactedJson?.yieldReason).toBe(
          stop === "drained" ? null : stop === "outer" ? "invocation_preempted" : stop,
        );
        expect(result.deviceSyncProcessed).toBe(stop === "drained" ? 6 : stop === "timeout" ? 10 : 5);
        expect(result.deviceSyncSkipped).toBe(stop !== "drained");
        expect(drainWorker).toHaveBeenCalledWith(
          HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT, "local_scheduled_account", expect.any(Object),
        );
        if (stop !== "drained") {
          expect(result.nextWakeReason).toBe("device-sync.reconcile");
          expect(result.nextWakeAt).not.toBeNull();
        }
        await expectDenseRawRetentionMailboxWakeAt(null);
      } finally {
        controller.abort();
        vi.useRealTimers();
      }
    },
  );

  it("retains queue snapshots when the worker drain yields to its timeout", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-08T00:00:00.000Z"));
    try {
      const logRequests: HostedRuntimeLogRequest[] = [];
      let markDrainStarted: () => void = () => undefined;
      const drainStarted = new Promise<void>((resolve) => {
        markDrainStarted = resolve;
      });
      const drainWorker = vi.fn(async () => {
        markDrainStarted();
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        return 1;
      });
      const listPendingJobsForAccount = vi.fn()
        .mockReturnValueOnce([{
          attempts: 0,
          createdAt: "2026-04-07T23:59:00.000Z",
          kind: "deauthorization",
          status: "queued",
        }])
        .mockReturnValueOnce([{
          attempts: 1,
          createdAt: "2026-04-07T23:59:00.000Z",
          kind: "deauthorization",
          status: "queued",
        }]);
      mocks.requireHostedRuntimeDeviceSyncStore.mockReturnValue({
        listPendingJobsForAccount,
      });
      mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
        close: vi.fn(),
        drainWorker,
        getNextJobWakeAt: () => "2026-04-08T00:00:00.000Z",
        getNextWakeAt: () => "2026-04-08T00:00:00.000Z",
        listAccounts: vi.fn(() => []),
        listJobFailureDiagnostics: vi.fn(() => []),
        runSchedulerOnce: vi.fn(async () => undefined),
      });

      const resultPromise = runHostedDeviceSyncWakeLane({
        deviceSyncPort: createMaintenanceDeviceSyncPortStub(),
        resolvedConfig: {
          deviceSync: DEVICE_SYNC_CONFIG,
        },
        runtimeLogPlatform: {
          logPort: {
            async write(request) {
              const parsed = parseHostedRuntimeLogRequest(request);
              logRequests.push(parsed);
              return { loggedCount: parsed.entries.length };
            },
          },
        },
        timeoutMs: 50,
        vaultRoot: maintenanceVaultRoot,
        wake: {
          eventId: "evt_device_sync_worker_timeout",
          kind: "device-sync.wake",
          occurredAt: "2026-04-08T00:00:00.000Z",
          reason: "reconcile_due",
          userId: "member_123",
        },
      });

      await drainStarted;
      await vi.advanceTimersByTimeAsync(100);
      await expect(resultPromise).resolves.toEqual({
        deviceSyncProcessed: 1,
        deviceSyncSkipped: true,
        nextWakeAt: "2026-04-08T00:00:30.100Z",
        nextWakeReason: "device-sync.reconcile",
        parserProcessed: 0,
        postCheckpointRecord: null,
      });
      await drainHostedRuntimeLogWritesBestEffort();

      const finishedEntry = logRequests
        .flatMap((request) => request.entries)
        .find((entry) => entry.eventCode === "device-sync.pass_finished");
      expect(logRequests
        .flatMap((request) => request.entries)
        .filter((entry) => entry.eventCode.startsWith("device-sync.pass_"))
        .map((entry) => entry.eventCode)).toEqual([
          "device-sync.pass_started",
          "device-sync.pass_finished",
        ]);
      expect(finishedEntry?.redactedJson).toEqual(expect.objectContaining({
        outcome: "yielded",
        passStage: "worker_drain",
        pendingJobCountAfter: 1,
        pendingJobCountBefore: 1,
        pendingJobKindCountsAfter: ["deauth=1"],
        pendingJobKindCountsBefore: ["deauth=1"],
        pendingJobMaxAttemptsAfter: 1,
        pendingJobMaxAttemptsBefore: 0,
        processedJobs: 1,
        queueSnapshotAfterPresent: true,
        queueSnapshotBeforePresent: true,
        workerJobLimitReached: false,
        yieldReason: "timeout",
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not wait for lifecycle log transport before device-sync work or return", async () => {
    const logRequests: HostedRuntimeLogRequest[] = [];
    let releaseFirstLogWrite: () => void = () => undefined;
    const firstLogWriteRelease = new Promise<void>((resolve) => {
      releaseFirstLogWrite = resolve;
    });
    const drainWorker = vi.fn().mockResolvedValue(0);
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close: vi.fn(),
      drainWorker,
      getNextJobWakeAt: () => "2026-04-08T00:30:00.000Z",
      getNextWakeAt: () => "2026-04-08T00:30:00.000Z",
      listAccounts: vi.fn(() => []),
      listJobFailureDiagnostics: vi.fn(() => []),
      runSchedulerOnce: vi.fn(async () => undefined),
    });
    const deviceSyncPort = createMaintenanceDeviceSyncPortStub();

    let pendingLogDrain: Promise<void> | null = null;
    try {
      const result = await runHostedDeviceSyncWakeLane({
        deviceSyncPort,
        resolvedConfig: {
          deviceSync: DEVICE_SYNC_CONFIG,
        },
        runtimeLogContext: {
          attemptId: "attempt_device_sync_nonblocking_log",
          leaseGeneration: "17",
          workspaceVersion: "18",
        },
        runtimeLogPlatform: {
          logPort: {
            async write(request) {
              logRequests.push(request);
              if (logRequests.length === 1) {
                await firstLogWriteRelease;
              }
              return { loggedCount: request.entries.length };
            },
          },
        },
        timeoutMs: 45_000,
        vaultRoot: maintenanceVaultRoot,
        wake: {
          eventId: "evt_device_sync_nonblocking_log",
          kind: "device-sync.wake",
          occurredAt: "2026-04-08T00:00:00.000Z",
          reason: "reconcile_due",
          userId: "member_123",
        },
      });

      expect(result.deviceSyncSkipped).toBe(false);
      expect(result.nextWakeAt).toBe("2026-04-08T00:30:00.000Z");
      expect(result.nextWakeReason).toBe("device-sync.reconcile");
      expect(Object.hasOwn(result, "systemProgressed")).toBe(false);
      expect(deviceSyncPort.fetchSnapshot).toHaveBeenCalledTimes(1);
      expect(drainWorker).toHaveBeenCalled();
      pendingLogDrain = drainHostedRuntimeLogWritesBestEffort();
      await vi.waitFor(() => {
        expect(logRequests).toHaveLength(1);
      });
      expect(logRequests.flatMap((request) => request.entries).map((entry) =>
        entry.eventCode
      )).toEqual([
        "device-sync.pass_started",
        "device-sync.pass_finished",
      ]);
    } finally {
      releaseFirstLogWrite();
      await (pendingLogDrain ?? drainHostedRuntimeLogWritesBestEffort());
    }

    const lifecycleEntries = logRequests.flatMap((request) => request.entries);
    expect(lifecycleEntries.map((entry) => entry.eventCode)).toEqual([
      "device-sync.pass_started",
      "device-sync.pass_finished",
    ]);
    expect(lifecycleEntries).toEqual([
      expect.objectContaining({
        attemptId: "attempt_device_sync_nonblocking_log",
        leaseGeneration: "17",
        workspaceVersion: "18",
      }),
      expect.objectContaining({
        attemptId: "attempt_device_sync_nonblocking_log",
        leaseGeneration: "17",
        workspaceVersion: "18",
      }),
    ]);
  });

  it("uses one lane-wide deadline for in-flight device-sync control requests", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-08T00:00:00.000Z"));
    try {
      const logRequests: HostedRuntimeLogRequest[] = [];
      const observedSignals: AbortSignal[] = [];
      const fetchSnapshot = vi.fn(async (input?: { signal?: AbortSignal | null }) => {
        const signal = input?.signal ?? null;
        if (!signal) {
          throw new Error("Expected the device-sync wake lane to provide a cancellation signal.");
        }
        observedSignals.push(signal);
        return await new Promise<never>((_resolve, reject) => {
          const rejectForAbort = () => reject(new Error(
            "Hosted device-sync runtime snapshot request failed.",
            { cause: signal.reason },
          ));
          if (signal.aborted) {
            rejectForAbort();
            return;
          }
          signal.addEventListener("abort", rejectForAbort, { once: true });
        });
      });

      const resultPromise = runHostedDeviceSyncWakeLane({
        deviceSyncPort: {
          ackDirtyStateProcessed: vi.fn(),
          applyUpdates: vi.fn(),
          createConnectLink: vi.fn(),
          fetchDirtyStates: vi.fn(),
          fetchSnapshot,
        },
        wake: {
          eventId: "evt_device_sync_lane_timeout",
          kind: "device-sync.wake",
          occurredAt: "2026-04-08T00:00:00.000Z",
          reason: "webhook_hint",
          userId: "member_123",
        },
        resolvedConfig: {
          deviceSync: DEVICE_SYNC_CONFIG,
        },
        runtimeLogContext: {
          attemptId: "attempt_device_sync_timeout",
          leaseGeneration: "9",
          workspaceVersion: "10",
        },
        runtimeLogPlatform: {
          logPort: {
            async write(request) {
              logRequests.push(request);
              return { loggedCount: request.entries.length };
            },
          },
        },
        timeoutMs: 100,
        vaultRoot: maintenanceVaultRoot,
      });

      await flushHostedRuntimeLogMicrotasks();
      await drainHostedRuntimeLogWritesBestEffort();
      expect(logRequests.flatMap((request) => request.entries)).toEqual([
        expect.objectContaining({
          attemptId: "attempt_device_sync_timeout",
          eventCode: "device-sync.pass_started",
        }),
      ]);
      await vi.advanceTimersByTimeAsync(100);
      await expect(resultPromise).resolves.toEqual({
        deviceSyncProcessed: 0,
        deviceSyncSkipped: true,
        nextWakeAt: "2026-04-08T00:00:30.100Z",
        nextWakeReason: "device-sync.reconcile",
        parserProcessed: 0,
        postCheckpointRecord: null,
      });
      await drainHostedRuntimeLogWritesBestEffort();
      expect(fetchSnapshot).toHaveBeenCalledTimes(1);
      const observedSignal = observedSignals[0];
      expect(observedSignal?.aborted).toBe(true);
      expect(observedSignal?.reason).toMatchObject({ name: "AbortError" });
      const finishedEntry = logRequests
        .flatMap((request) => request.entries)
        .find((entry) => entry.eventCode === "device-sync.pass_finished");
      expect(finishedEntry).toEqual(expect.objectContaining({
        attemptId: "attempt_device_sync_timeout",
        redactedJson: expect.objectContaining({
          elapsedMs: 100,
          nextWakeAtPresent: true,
          outcome: "yielded",
          passStage: "snapshot_preload",
          processedJobs: 0,
          skipped: true,
          yieldReason: "timeout",
        }),
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("pairs a failed pass with the last reached stage before rethrowing", async () => {
    const logRequests: HostedRuntimeLogRequest[] = [];
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close: vi.fn(),
    });
    mocks.syncHostedDeviceSyncControlPlaneState.mockRejectedValueOnce(
      new Error("synthetic control-plane failure"),
    );

    await expect(runHostedDeviceSyncWakeLane({
      deviceSyncPort: createMaintenanceDeviceSyncPortStub(),
      resolvedConfig: {
        deviceSync: DEVICE_SYNC_CONFIG,
      },
      runtimeLogPlatform: {
        logPort: {
          async write(request) {
            logRequests.push(request);
            return { loggedCount: request.entries.length };
          },
        },
      },
      timeoutMs: 45_000,
      vaultRoot: maintenanceVaultRoot,
      wake: {
        eventId: "evt_device_sync_lane_failure",
        kind: "device-sync.wake",
        occurredAt: "2026-04-08T00:00:00.000Z",
        reason: "reconcile_due",
        userId: "member_123",
      },
    })).rejects.toThrow("synthetic control-plane failure");
    await drainHostedRuntimeLogWritesBestEffort();

    const lifecycleEntries = logRequests.flatMap((request) => request.entries);
    expect(lifecycleEntries.map((entry) => entry.eventCode)).toEqual([
      "device-sync.pass_started",
      "device-sync.pass_finished",
    ]);
    expect(lifecycleEntries[1]?.redactedJson).toEqual(expect.objectContaining({
      outcome: "failed",
      passStage: "control_plane_sync",
      processedJobs: 0,
      yieldReason: null,
    }));
  });

  it.each([0, 1])("retains failed-pass retry evidence with %i local jobs after late reconciliation failure", async (pendingJobCount) => {
    const failedPass = JSON.parse(await readFile(new URL("./fixtures/device-import-failed-pass.json", import.meta.url), "utf8"));
    mocks.requireHostedRuntimeDeviceSyncStore.mockReturnValue({
      listPendingJobsForAccount: () => Array.from({ length: pendingJobCount }, () => ({
        attempts: 1, createdAt: "2026-04-08T00:00:00Z", kind: "resource", status: "queued",
      })),
    });
    const logRequests: HostedRuntimeLogRequest[] = [];
    const drainWorker = vi.fn()
      .mockResolvedValueOnce(1)
      .mockResolvedValue(0);
    mocks.createHostedRuntimeDeviceSyncService.mockReturnValue({
      close: vi.fn(),
      drainWorker,
      getNextJobWakeAt: () => null,
      getNextWakeAt: () => null,
      listAccounts: vi.fn(() => []),
      listJobFailureDiagnostics: vi.fn(() => []),
      runSchedulerOnce: vi.fn(async () => undefined),
    });
    mocks.reconcileHostedDeviceSyncControlPlaneState.mockRejectedValueOnce(
      new Error("synthetic late reconciliation failure"),
    );

    await expect(runHostedDeviceSyncWakeLane({
      deviceSyncPort: createMaintenanceDeviceSyncPortStub(),
      resolvedConfig: {
        deviceSync: DEVICE_SYNC_CONFIG,
      },
      runtimeLogPlatform: {
        logPort: {
          async write(request) {
            logRequests.push(request);
            return { loggedCount: request.entries.length };
          },
        },
      },
      timeoutMs: 45_000,
      vaultRoot: maintenanceVaultRoot,
      wake: {
        eventId: "evt_device_sync_late_failure",
        kind: "device-sync.wake",
        connectionId: "dsc_synthetic_retained",
        hint: { jobs: [{ kind: "resource", dedupeKey: "synthetic-retained-job" }] },
        occurredAt: "2026-04-08T00:00:00.000Z",
        reason: "reconcile_due",
        userId: "synthetic-import-runtime",
      },
    })).rejects.toThrow("synthetic late reconciliation failure");
    await drainHostedRuntimeLogWritesBestEffort();

    const finishedEntry = logRequests
      .flatMap((request) => request.entries)
      .find((entry) => entry.eventCode === "device-sync.pass_finished");
    expect(finishedEntry?.redactedJson).toEqual(expect.objectContaining({
      ...failedPass,
      pendingJobCountAfter: pendingJobCount,
    }));
  });
});

describe("createHostedBackgroundMaintenanceCancellation", () => {
  it.each([
    ["workspace invocation preempted", "invocation_preempted"],
    ["workspace invocation container destroyed", "container_destroyed"],
    ["another outer abort", "outer_signal"],
  ] as const)("classifies outer abort %s", (message, expectedReason) => {
    const controller = new AbortController();
    controller.abort(new Error(message));
    const cancellation = createHostedBackgroundMaintenanceCancellation({
      shouldYield: null,
      signal: controller.signal,
      timeoutMs: null,
    });
    try {
      assert.equal(cancellation.readReason(), expectedReason);
      assert.equal(cancellation.signal?.aborted, true);
    } finally {
      cancellation.dispose();
    }
  });

  it("records foreground as the first cancellation source", async () => {
    vi.useFakeTimers();
    try {
      const cancellation = createHostedBackgroundMaintenanceCancellation({
        shouldYield: () => true,
        signal: null,
        timeoutMs: 100,
      });
      await vi.advanceTimersByTimeAsync(25);
      assert.equal(cancellation.readReason(), "foreground");
      await vi.advanceTimersByTimeAsync(100);
      assert.equal(cancellation.readReason(), "foreground");
      cancellation.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

import { ContractValidationError } from "@murphai/contracts/validation-error";
import { createHash } from "node:crypto";

import {
  COMPANION_HRV_RMSSD_RESOURCE,
  parseCompanionHrvRmssdAdmissionId,
  parseSerializedCompanionHrvRmssdObservation,
  serializeCompanionHrvRmssdObservation,
} from "@murphai/contracts";
import {
  canonicalizeJunctionProviderSlug,
} from "@murphai/device-syncd/connect-config";
import {
  areJunctionProviderSlugsDataEquivalent,
} from "@murphai/device-syncd/junction-inline-authority";
import { describeHostedDeviceSyncCoalescibleFetch, shapeHostedDeviceSyncJobHintPayload } from "@murphai/device-syncd/hosted-hints";
import {
  isJunctionCompanionHrvRmssdJob,
  JUNCTION_COMPANION_HRV_OBSERVATION_INVALID_CODE,
} from "@murphai/device-syncd/junction-resources";
import {
  clearJunctionAllExtendedHistoryCoverageForProvider,
} from "@murphai/device-syncd/junction-source-reconnect";
import { buildDeviceSyncTokenCipherOptions, createSecretCodec } from "@murphai/device-syncd/local-secret-codec";
import {
  compareDeviceSyncSourceIdentity,
  dedupeDeviceSyncSourcesByIdentity,
  isDeviceSyncSourceDisconnectFenced,
  mergeDeviceSyncSourceLastDataAt,
  resolveDeviceSyncSourceState,
} from "@murphai/device-syncd/public-account";
import type { DeviceSyncService } from "@murphai/device-syncd/service";
import { DEFAULT_DEVICE_SYNC_JOB_MAX_ATTEMPTS } from "@murphai/device-syncd/types";
import type {
  DeviceSyncCanonicalImportReceipt,
  DeviceSyncJobInput,
  DeviceSyncJobRecord,
  StoredDeviceConnectionSource,
  StoredDeviceSyncAccount,
} from "@murphai/device-syncd/types";
import {
  JUNCTION_RECONCILE_PROOF_METADATA_KEY,
  JUNCTION_TEMPORAL_SWEEP_METADATA_KEY,
  HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_APPLY_UPDATE_LIMIT,
  HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_SNAPSHOT_HYDRATION_LIMIT,
  HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_SNAPSHOT_PAGE_LIMIT,
  findHostedExecutionDeviceSyncRuntimeApplyEntry,
  encodeJunctionReconcileProof,
  readJunctionReconcileProof,
  mergeHostedDeviceSyncConnectionMetadata,
  mergeHostedDeviceSyncEventToProviderSendBuckets,
  normalizeHostedDeviceSyncJobHints,
  resolveHostedDeviceSyncWakeContext,
  sanitizeHostedExecutionDeviceSyncRuntimeCredentialMetadata,
  serializeHostedExecutionDeviceSyncDirtyPayloadIdentity,
} from "@murphai/device-syncd/hosted-runtime";
import type {
  HostedExecutionDeviceSyncRuntimeCredentialSnapshot as HostedDeviceSyncRuntimeCredentialSnapshot,
  HostedExecutionDeviceSyncRuntimeCredentialUpdate as HostedDeviceSyncRuntimeCredentialUpdate,
  HostedExecutionDeviceSyncDirtyResource,
  HostedExecutionDeviceSyncDirtyStateResponse,
  HostedDeviceSyncEventToProviderSendBucket,
  HostedExecutionDeviceSyncJobHint,
  HostedExecutionDeviceSyncRuntimeConnectionSnapshot as HostedDeviceSyncRuntimeConnectionSnapshot,
  HostedExecutionDeviceSyncRuntimeConnectionSourceSnapshot as HostedDeviceSyncRuntimeConnectionSourceSnapshot,
  HostedExecutionDeviceSyncRuntimeConnectionSourceUpdate as HostedDeviceSyncRuntimeConnectionSourceUpdate,
  HostedExecutionDeviceSyncRuntimeConnectionUpdate as HostedDeviceSyncRuntimeConnectionUpdate,
  HostedExecutionDeviceSyncRuntimeLocalStateSnapshot as HostedDeviceSyncRuntimeLocalStateSnapshot,
  HostedExecutionDeviceSyncRuntimeLocalStateUpdate as HostedDeviceSyncRuntimeLocalStateUpdate,
  HostedExecutionDeviceSyncRuntimeSnapshotResponse as HostedDeviceSyncRuntimeSnapshotResponse,
  HostedExecutionDeviceSyncRuntimeTokenBundle as HostedDeviceSyncRuntimeTokenBundle,
  HostedExecutionDeviceSyncRuntimeWritableCredentialSnapshot as HostedDeviceSyncRuntimeWritableCredentialSnapshot,
  HostedExecutionDeviceSyncCompletedImport,
  HostedExecutionDeviceSyncStagedDirtyAck,
} from "@murphai/device-syncd/hosted-runtime";
import type {
  HostedExecutionDeviceSyncWake,
  HostedRuntimeEvent,
} from "@murphai/hosted-execution";
import {
  emitHostedExecutionStructuredLog,
} from "@murphai/hosted-execution";
import type {
  HostedRuntimeDeviceSyncPort,
} from "./hosted-runtime/platform.ts";
import { requireHostedRuntimeDeviceSyncStore } from "./device-sync-service.ts";
import {
  HOSTED_DEVICE_SYNC_DIRTY_PENDING_FETCH_LIMIT,
  HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT,
} from "./hosted-device-sync-limits.ts";
import {
  resolveHostedDeviceSyncRetainedJobDedupeKey,
  resolveHostedDeviceSyncWakeJobDedupeKey,
} from "./hosted-device-sync-job-identity.ts";
import { hostedSourceStateUnavailable } from "./hosted-device-sync-source-state.ts";
import {
  fetchCompleteHostedDeviceSyncRuntimeSnapshot,
} from "./hosted-runtime/device-sync-snapshot-pagination.ts";

export { fetchCompleteHostedDeviceSyncRuntimeSnapshot };

export interface HostedDeviceSyncRuntimeSyncState {
  dirtyWorkRemaining?: boolean;
  hostedToLocalAccountIds: Map<string, string>;
  localToHostedAccountIds: Map<string, string>;
  observedTokenVersions: Map<string, number | null>;
  pendingDirtyAcks: HostedDeviceSyncRuntimeDirtyAck[];
  pendingDirtyPayloadJobs: HostedDeviceSyncRuntimeDirtyPayloadJob[];
  snapshot: HostedDeviceSyncRuntimeSnapshotResponse | null;
  /** True when a connection-scoped wake lacks authority for the hydrated epoch. */
  wakeSuperseded?: boolean;
}

export interface HostedDeviceSyncRuntimeDirtyAck {
  completedImports?: HostedExecutionDeviceSyncCompletedImport[];
  connectionId: string;
  nextWakeAt: string | null;
  processedDirtyPayloadIds?: string[];
  processedRevision: string;
}

export interface HostedDeviceSyncRuntimeDirtyPayloadJob {
  connectionId: string;
  dirtyPayloadId: string | null;
  jobId: string;
  processedRevision: string;
  resource: string | null;
  sourceProviderSlug: string | null;
  timing?: HostedDeviceSyncImportTiming;
}

export interface HostedDeviceSyncImportTiming {
  eventToProviderSendBucket: HostedDeviceSyncEventToProviderSendBucket | null;
  firstWebhookReceivedAt: string | null;
  providerSendToWebhookMs: number | null;
  sourceProvider: string | null;
}

export interface HostedDeviceSyncCompletedImportTiming extends HostedDeviceSyncImportTiming {
  importCompletedAt: string;
  importExecutionStartedAt: string | null;
  jobCreatedAt: string;
  jobKind: string;
  provider: string;
}

interface HostedDirtyDeviceSyncJob {
  dirtyPayloadId: string | null;
  input: DeviceSyncJobInput;
  resource: HostedExecutionDeviceSyncDirtyResource;
}

interface HostedDirtyDeviceSyncApplyResult {
  ack: HostedDeviceSyncRuntimeDirtyAck;
  deferredJobCount: number;
  pendingDirtyPayloadJobs: HostedDeviceSyncRuntimeDirtyPayloadJob[];
}

interface HostedDirtyDeviceSyncAdmissionResult {
  admittedJobCount: number;
  pendingDirtyPayloadJobs: HostedDeviceSyncRuntimeDirtyPayloadJob[];
}

type HostedRuntimeDeviceSyncStore = ReturnType<typeof requireHostedRuntimeDeviceSyncStore>;
type HostedAccountHydrationInput = Parameters<HostedRuntimeDeviceSyncStore["hydrateHostedAccount"]>[0];
type HostedDeviceSyncRuntimeClient = HostedRuntimeDeviceSyncPort | null;
type HostedDirtyDeviceSyncStateSkipReason =
  | "connection_missing"
  | "disconnected"
  | "local_account_missing"
  | "provider_mismatch"
  | "provider_not_registered"
  | "reauthorization_required";
type HostedTerminalDeviceSyncStatus = "disconnected" | "reauthorization_required";

const HOSTED_DEVICE_SYNC_COMPLETION_FENCE_HINT_REASON = "retained_completion_fence";
const HOSTED_DEVICE_SYNC_DIRTY_REMAINDER_HINT_REASON = "retained_dirty_remainder";
const HOSTED_DEVICE_SYNC_DIRTY_REMAINDER_DELAY_MS = 30_000;

export async function syncHostedDeviceSyncControlPlaneState(input: {
  deviceSyncPort?: HostedRuntimeDeviceSyncPort | null;
  secret: string;
  service: DeviceSyncService;
  snapshot?: HostedDeviceSyncRuntimeSnapshotResponse | null;
  signal?: AbortSignal | null;
  skipDirtyPendingFetch?: boolean;
  stagedDirtyAcks?: readonly HostedExecutionDeviceSyncStagedDirtyAck[] | null;
  wake: HostedRuntimeEvent;
}): Promise<HostedDeviceSyncRuntimeSyncState> {
  const client = resolveHostedDeviceSyncRuntimeClientForUser(input.deviceSyncPort);
  if (!client) {
    throw new Error(
      "Hosted device-sync control-plane sync requires a configured hosted device-sync control-plane port.",
    );
  }

  const state = await hydrateHostedDeviceSyncControlPlaneState({
    deviceSyncPort: client,
    secret: input.secret,
    service: input.service,
    signal: input.signal ?? null,
    snapshot: input.snapshot,
    wake: input.wake,
  });
  if (state.wakeSuperseded === true) {
    return state;
  }

  if (input.wake.kind === "device-sync.wake") {
    await applyHostedDeviceSyncWakeHint({
      wake: input.wake,
      hostedToLocalAccountIds: state.hostedToLocalAccountIds,
      service: input.service,
    });
  }
  if (
    input.skipDirtyPendingFetch !== true
    && resolveHostedDeviceSyncWakeLocalAccountId({ state, wake: input.wake })
  ) {
    const dirtyState = await applyHostedPendingDirtyDeviceSyncState({
      deviceSyncPort: client,
      hostedToLocalAccountIds: state.hostedToLocalAccountIds,
      signal: input.signal ?? null,
      service: input.service,
      stagedDirtyAcks: input.stagedDirtyAcks ?? null,
      wake: input.wake,
    });
    state.pendingDirtyAcks = dirtyState.acks;
    state.pendingDirtyPayloadJobs = dirtyState.pendingDirtyPayloadJobs;
    state.dirtyWorkRemaining = dirtyState.hasMoreForWake;
  }

  return state;
}

export async function hydrateHostedDeviceSyncControlPlaneState(input: {
  deviceSyncPort: HostedRuntimeDeviceSyncPort;
  secret: string;
  service: DeviceSyncService;
  snapshot?: HostedDeviceSyncRuntimeSnapshotResponse | null;
  signal?: AbortSignal | null;
  wake: HostedRuntimeEvent;
}): Promise<HostedDeviceSyncRuntimeSyncState> {
  const snapshot = input.snapshot === undefined
    ? await fetchCompleteHostedDeviceSyncRuntimeSnapshot({
        deviceSyncPort: input.deviceSyncPort,
        includeCredentialMaterial: true,
        signal: input.signal ?? null,
      })
    : input.snapshot;
  const state = createEmptyHostedDeviceSyncRuntimeSyncState(
    snapshot ? { ...snapshot, connections: [] } : null,
  );
  if (!snapshot) {
    return state;
  }

  const codec = createSecretCodec(input.secret);
  const now = input.wake.occurredAt;
  const store = requireHostedRuntimeDeviceSyncStore(input.service);

  const orderedConnections = [
    ...snapshot.connections.filter((entry) => isTerminalHostedPrivacyScrub(entry.connection)),
    ...snapshot.connections.filter((entry) => !isTerminalHostedPrivacyScrub(entry.connection)),
  ];
  let classifyJunctionProviderJob: HostedAccountHydrationInput["classifyProviderJob"];
  for (const entry of orderedConnections) {
    const existingByHostedConnection = store.getAccountByHostedConnectionId(
      entry.connection.id,
    );
    const existingByExternalAccount = store.getAccountByExternalAccount(
      entry.connection.provider,
      entry.connection.externalAccountId,
    );
    const existing = existingByHostedConnection
      ?? existingByExternalAccount
      ?? (isTerminalHostedPrivacyScrub(entry.connection)
        ? store.getUnboundAccountByConnectionEpoch(
            entry.connection.provider,
            entry.connection.connectedAt,
          )
        : null);
    if (
      entry.connection.provider === "junction"
      && existing
      && existing.connectedAt !== entry.connection.connectedAt
      && !classifyJunctionProviderJob
    ) {
      ({
        isJunctionCredentialIndependentInlineImportJob: classifyJunctionProviderJob,
      } = await import("@murphai/device-syncd/junction-inline-authority"));
    }
    const localSourcesBeforeHydration = existing
      ? store.listConnectionSources({ connectionId: existing.id })
      : [];
    const hostedSources = dedupeHostedHydrationConnectionSources(
      entry.connection.provider,
      (entry.sources ?? []).filter((source) => source.sourceInstanceKey),
    );
    const hydrationExisting = clearNonDurableHostedJunctionSourceCoverageFromLocalMerge(
      { ...entry, sources: hostedSources },
      existing,
      localSourcesBeforeHydration,
    );
    const stored = store.hydrateHostedAccount(
      buildHostedAccountHydrationInput({
        classifyProviderJob: entry.connection.provider === "junction"
          ? classifyJunctionProviderJob
          : undefined,
        codec,
        entry,
        existing: hydrationExisting,
      }),
    );

    if (!stored) {
      continue;
    }

    const hostedConnectionEpochChanged = Boolean(
      existing && existing.connectedAt !== stored.connectedAt,
    );
    const terminalStatus = readHostedTerminalDeviceSyncStatus(stored);
    const localSources = store.listConnectionSources({ connectionId: stored.id });
    const localSourcesByKey = new Map(
      localSources.map(
        (source) => [source.sourceInstanceKey, source] as const,
      ),
    );
    for (const source of hostedSources) {
      if (!source.sourceInstanceKey) {
        continue;
      }

      const isJunctionSource = entry.connection.provider.trim().toLowerCase()
        === "junction";
      const semanticLocalSource = isJunctionSource
        ? selectHostedJunctionSource(localSources, source.sourceProviderSlug)
        : undefined;
      const hostedSourceEpochAdvanced = Boolean(
        isJunctionSource
        && semanticLocalSource
        && Date.parse(source.firstSeenAt)
          > Date.parse(semanticLocalSource.firstSeenAt),
      );
      const sourceInstanceKey = resolveHostedHydrationSourceInstanceKey({
        entry,
        localSources,
        source,
        sourceInstanceKey: source.sourceInstanceKey,
      });
      const localSource = localSourcesByKey.get(sourceInstanceKey);
      const establishedLocalSource = localSource ?? semanticLocalSource;
      if (
        !isJunctionSource
        && !terminalStatus
        && establishedLocalSource
        && shouldPreserveNonJunctionHydrationSource({
          hostedConnectionEpochChanged,
          localSource: establishedLocalSource,
          source,
        })
      ) {
        continue;
      }
      const localLifecycleSource = establishedLocalSource
        ? {
            ...source,
            displayName: establishedLocalSource.displayName,
            ...(source.lifecycleEpoch === undefined
              ? {}
              : { lifecycleEpoch: establishedLocalSource.lifecycleEpoch }),
            lastDataAt: establishedLocalSource.lastDataAt,
            lastErrorCode: establishedLocalSource.lastErrorCode,
            lastErrorMessage: establishedLocalSource.lastErrorMessage,
            lastSeenAt: establishedLocalSource.lastSeenAt,
            resourceAvailabilitySummary:
              establishedLocalSource.resourceAvailabilitySummary,
            status: establishedLocalSource.status,
          }
        : null;
      const shouldConsolidateHostedSource = isJunctionSource
        && localLifecycleSource
        && !terminalStatus
        && !hostedConnectionEpochChanged;
      const consolidatedState = hostedSourceEpochAdvanced
        ? {
            lastDataAt: source.lastDataAt,
            lifecycleSource: source,
          }
        : shouldConsolidateHostedSource
        ? resolveHostedJunctionHydrationSourceState({
            hostedSource: source,
            localSource: localLifecycleSource,
          })
        : {
            lastDataAt: mergeDeviceSyncSourceLastDataAt(
              source.lastDataAt,
              establishedLocalSource?.lastDataAt ?? null,
              hostedSourceStateUnavailable,
            ),
            lifecycleSource: source,
          };
      if (
        localLifecycleSource
        && consolidatedState.lifecycleSource === localLifecycleSource
        && consolidatedState.lastDataAt === establishedLocalSource?.lastDataAt
      ) {
        continue;
      }
      const lifecycleSource = consolidatedState.lifecycleSource;

      const hydratedSource = store.upsertConnectionSource({
        connectionId: stored.id,
        sourceInstanceKey,
        sourceProviderSlug:
          establishedLocalSource?.sourceProviderSlug ?? source.sourceProviderSlug,
        displayName: lifecycleSource.displayName,
        status: lifecycleSource.status,
        ...(lifecycleSource.resourceAvailabilitySummary === undefined
          ? {}
          : {
              resourceAvailabilitySummary:
                lifecycleSource.resourceAvailabilitySummary,
            }),
        lastErrorCode: lifecycleSource.lastErrorCode,
        lastErrorMessage: lifecycleSource.lastErrorMessage,
        ...(source.lifecycleEpoch === undefined
          ? {}
          : { lifecycleEpoch: lifecycleSource.lifecycleEpoch ?? 1 }),
        firstSeenAt: hostedSourceEpochAdvanced
          ? source.firstSeenAt
          : establishedLocalSource?.firstSeenAt ?? source.firstSeenAt,
        ...(hostedSourceEpochAdvanced ? { replaceFirstSeenAt: true } : {}),
        lastSeenAt: lifecycleSource.lastSeenAt,
        lastDataAt: consolidatedState.lastDataAt,
      });
      localSourcesByKey.set(sourceInstanceKey, hydratedSource);
    }

    if (terminalStatus) {
      markHostedTerminalDeviceSyncJobsDead({
        accountId: stored.id,
        now,
        status: terminalStatus,
        store,
      });
    }

    state.hostedToLocalAccountIds.set(entry.connection.id, stored.id);
    state.localToHostedAccountIds.set(stored.id, entry.connection.id);
    state.observedTokenVersions.set(entry.connection.id, stored.hostedObservedTokenVersion ?? null);
    state.snapshot?.connections.push(
      buildAcceptedHostedDeviceSyncRuntimeSnapshotEntry({
        codec,
        entry,
        stored,
      }),
    );
  }

  if (isHostedDeviceSyncWakeSuperseded({
    service: input.service,
    state,
    wake: input.wake,
  })) {
    state.wakeSuperseded = true;
  }
  return state;
}

export function isHostedDeviceSyncCompletionFenceWake(
  wake: HostedRuntimeEvent,
): wake is HostedExecutionDeviceSyncWake {
  if (wake.kind !== "device-sync.wake") {
    return false;
  }
  const wakeContext = resolveHostedDeviceSyncWakeContext(wake);
  return wakeContext.hint?.reason === HOSTED_DEVICE_SYNC_COMPLETION_FENCE_HINT_REASON
    && normalizeHostedDeviceSyncJobHints(wakeContext.hint).length === 0;
}

export async function publishHostedDeviceSyncCheckpointedProgress(input: {
  deviceSyncPort: HostedRuntimeDeviceSyncPort;
  signal?: AbortSignal | null;
  wake: HostedExecutionDeviceSyncWake;
}): Promise<void> {
  const wakeContext = resolveHostedDeviceSyncWakeContext(input.wake);
  if (
    !wakeContext.hint
    || !Object.hasOwn(wakeContext.hint, "nextReconcileAt")
    || (!isHostedDeviceSyncCompletionFenceWake(input.wake)
      && normalizeHostedDeviceSyncJobHints(wakeContext.hint).length === 0)
  ) {
    throw new TypeError(
      "Hosted device-sync checkpoint publication requires its canonical cadence and retained work or completion.",
    );
  }
  const connectionId = wakeContext.connectionId;
  if (!connectionId) {
    return;
  }

  const snapshot = await input.deviceSyncPort.fetchSnapshot({
    connectionId,
    includeCredentialMaterial: false,
    limit: 1,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const baseline = snapshot.connections.find((entry) =>
    entry.connection.id === connectionId
  ) ?? null;
  if (
    wakeContext.expectedConnectedAt === null
    || !baseline
    || baseline.connection.connectedAt !== wakeContext.expectedConnectedAt
    || baseline.connection.status !== "active"
  ) {
    return;
  }

  const update = buildHostedDeviceSyncCompletionFenceUpdate(baseline, wakeContext.hint);
  if (!update) {
    return;
  }
  const response = await input.deviceSyncPort.applyUpdates({
    occurredAt: input.wake.occurredAt,
    ...(input.signal ? { signal: input.signal } : {}),
    updates: [update],
  });
  const applied = findHostedExecutionDeviceSyncRuntimeApplyEntry(
    response,
    connectionId,
  );
  if (!applied) {
    throw new Error(
      "Hosted device-sync completion fence apply response omitted its connection.",
    );
  }
  switch (applied.writeUpdate) {
    case "applied":
    case "unchanged":
    case "missing":
      return;
    case "skipped_version_mismatch":
      throw new Error(
        "Hosted device-sync completion fence lost its connection version fence.",
      );
  }
}

function buildHostedDeviceSyncCompletionFenceUpdate(
  baseline: HostedDeviceSyncRuntimeConnectionSnapshot,
  hint: NonNullable<ReturnType<typeof resolveHostedDeviceSyncWakeContext>["hint"]>,
): (HostedDeviceSyncRuntimeConnectionUpdate & {
  localState: { nextReconcileAt: string | null };
}) | null {
  const advancedReconcileAt = resolveHostedWakeNextReconcileAt(
    baseline.localState.nextReconcileAt, hint.nextReconcileAt,
  );
  const metadata = projectHostedCheckpointedConnectionMetadata(
    baseline.connection.metadata, baseline.connection.metadata, hint.junctionTemporalSweepKey, hint.junctionReconcileProof,
  );
  const metadataChanged = !equalJsonRecords(metadata, baseline.connection.metadata);
  if (!advancedReconcileAt && !metadataChanged) {
    return null;
  }
  return {
    connectionId: baseline.connection.id,
    ...(metadataChanged ? { connection: { metadata } } : {}),
    localState: { nextReconcileAt: advancedReconcileAt ?? baseline.localState.nextReconcileAt },
    observedConnectedAt: baseline.connection.connectedAt,
    observedUpdatedAt: baseline.connection.updatedAt ?? null,
  };
}

export async function applyHostedPendingDirtyDeviceSyncStateForWake(input: {
  deviceSyncPort: HostedRuntimeDeviceSyncPort;
  service: DeviceSyncService;
  signal?: AbortSignal | null;
  stagedDirtyAcks?: readonly HostedExecutionDeviceSyncStagedDirtyAck[] | null;
  state: HostedDeviceSyncRuntimeSyncState;
  wake: HostedRuntimeEvent;
}): Promise<void> {
  if (!resolveHostedDeviceSyncWakeLocalAccountId(input)) {
    return;
  }
  const dirtyState = await applyHostedPendingDirtyDeviceSyncState({
    deviceSyncPort: input.deviceSyncPort,
    hostedToLocalAccountIds: input.state.hostedToLocalAccountIds,
    signal: input.signal ?? null,
    service: input.service,
    stagedDirtyAcks: input.stagedDirtyAcks ?? null,
    wake: input.wake,
  });
  input.state.pendingDirtyAcks = dirtyState.acks;
  input.state.pendingDirtyPayloadJobs = dirtyState.pendingDirtyPayloadJobs;
  input.state.dirtyWorkRemaining = dirtyState.hasMoreForWake;
}

function isTerminalHostedPrivacyScrub(
  connection: HostedDeviceSyncRuntimeConnectionSnapshot["connection"],
): boolean {
  return connection.status !== "active"
    && connection.externalAccountId === `opaque:${connection.id}`;
}

function resolveHostedHydrationSourceInstanceKey(input: {
  entry: HostedDeviceSyncRuntimeConnectionSnapshot;
  localSources: readonly StoredDeviceConnectionSource[];
  source: NonNullable<HostedDeviceSyncRuntimeConnectionSnapshot["sources"]>[number];
  sourceInstanceKey: string;
}): string {
  if (input.entry.connection.provider.trim().toLowerCase() !== "junction") {
    return input.sourceInstanceKey;
  }

  const matchingSource = selectHostedJunctionSource(
    input.localSources,
    input.source.sourceProviderSlug,
  ) ?? input.localSources.find((source) =>
    source.sourceInstanceKey === input.sourceInstanceKey
  );

  return matchingSource?.sourceInstanceKey ?? input.sourceInstanceKey;
}

function dedupeHostedHydrationConnectionSources(
  provider: string,
  sources: readonly HostedDeviceSyncRuntimeConnectionSourceSnapshot[],
): HostedDeviceSyncRuntimeConnectionSourceSnapshot[] {
  if (provider.trim().toLowerCase() !== "junction") {
    return [...sources];
  }
  return dedupeDeviceSyncSourcesByIdentity(
    sources,
    (left, right) => areJunctionProviderSlugsDataEquivalent(
      left.sourceProviderSlug,
      right.sourceProviderSlug,
    ),
    hostedSourceStateUnavailable,
  );
}

function resolveHostedJunctionHydrationSourceState(input: {
  hostedSource: HostedDeviceSyncRuntimeConnectionSourceSnapshot;
  localSource: HostedDeviceSyncRuntimeConnectionSourceSnapshot;
}) {
  const lastDataAt = mergeDeviceSyncSourceLastDataAt(
    input.hostedSource.lastDataAt,
    input.localSource.lastDataAt,
    hostedSourceStateUnavailable,
  );
  if (input.hostedSource.lifecycleEpoch === undefined) {
    return resolveDeviceSyncSourceState(
      [input.localSource, input.hostedSource],
      hostedSourceStateUnavailable,
    );
  }

  const hostedLifecycleEpoch = input.hostedSource.lifecycleEpoch;
  const localLifecycleEpoch = input.localSource.lifecycleEpoch ?? 1;
  if (hostedLifecycleEpoch !== localLifecycleEpoch) {
    return {
      lastDataAt,
      lifecycleSource: hostedLifecycleEpoch > localLifecycleEpoch
        ? input.hostedSource
        : input.localSource,
    };
  }

  const hostedLastSeenAt = Date.parse(input.hostedSource.lastSeenAt);
  const localLastSeenAt = Date.parse(input.localSource.lastSeenAt);
  if (!Number.isFinite(hostedLastSeenAt) || !Number.isFinite(localLastSeenAt)) {
    throw hostedSourceStateUnavailable();
  }
  if (hostedLastSeenAt !== localLastSeenAt) {
    return {
      lastDataAt,
      lifecycleSource: hostedLastSeenAt > localLastSeenAt
        ? input.hostedSource
        : input.localSource,
    };
  }

  const { lifecycleEpoch: _localLifecycleEpoch, ...unversionedLocalSource } =
    input.localSource;
  const { lifecycleEpoch: _hostedLifecycleEpoch, ...unversionedHostedSource } =
    input.hostedSource;
  resolveDeviceSyncSourceState(
    [unversionedLocalSource, unversionedHostedSource],
    hostedSourceStateUnavailable,
  );
  return { lastDataAt, lifecycleSource: input.hostedSource };
}

function selectHostedJunctionSource(
  sources: readonly StoredDeviceConnectionSource[],
  sourceProviderSlug: string,
): StoredDeviceConnectionSource | undefined {
  return sources
    .filter((source) => areJunctionProviderSlugsDataEquivalent(
      source.sourceProviderSlug,
      sourceProviderSlug,
    ))
    .sort(compareDeviceSyncSourceIdentity)[0];
}

function clearNonDurableHostedJunctionSourceCoverageFromLocalMerge(
  entry: HostedDeviceSyncRuntimeConnectionSnapshot,
  existing: StoredDeviceSyncAccount | null,
  localSources: readonly StoredDeviceConnectionSource[],
): StoredDeviceSyncAccount | null {
  if (
    entry.connection.provider.trim().toLowerCase() !== "junction"
    || !existing
    || existing.connectedAt !== entry.connection.connectedAt
    || isStaleHostedObservedUpdatedAt(
      existing.hostedObservedUpdatedAt,
      entry.connection.updatedAt ?? null,
    )
  ) {
    return existing;
  }

  let metadata = existing.metadata;
  for (const source of entry.sources ?? []) {
    const localSource = selectHostedJunctionSource(
      localSources,
      source.sourceProviderSlug,
    );
    if (
      source.status === "disconnected"
      || isDeviceSyncSourceDisconnectFenced(source)
      || Boolean(
        localSource
        && (source.lifecycleEpoch ?? 1) > localSource.lifecycleEpoch,
      )
    ) {
      metadata = clearJunctionAllExtendedHistoryCoverageForProvider({
        metadata,
        providerSlug: source.sourceProviderSlug,
      });
    }
  }
  return metadata === existing.metadata ? existing : { ...existing, metadata };
}

function shouldPreserveNonJunctionHydrationSource(input: {
  hostedConnectionEpochChanged: boolean;
  localSource: StoredDeviceConnectionSource;
  source: HostedDeviceSyncRuntimeConnectionSourceSnapshot;
}): boolean {
  if (input.hostedConnectionEpochChanged) {
    return false;
  }
  if (
    input.source.lifecycleEpoch !== undefined
    && input.source.lifecycleEpoch > input.localSource.lifecycleEpoch
  ) {
    return false;
  }
  if (
    mergeDeviceSyncSourceLastDataAt(
      input.source.lastDataAt,
      input.localSource.lastDataAt,
      hostedSourceStateUnavailable,
    ) !== input.localSource.lastDataAt
  ) {
    return false;
  }
  return Date.parse(input.localSource.lastSeenAt) >= Date.parse(input.source.lastSeenAt);
}

export async function reconcileHostedDeviceSyncControlPlaneState(input: {
  deferNextReconcileAtForLocalAccountId?: string | null;
  deviceSyncPort?: HostedRuntimeDeviceSyncPort | null;
  secret: string;
  signal?: AbortSignal | null;
  service: DeviceSyncService;
  state: HostedDeviceSyncRuntimeSyncState;
  wake: HostedRuntimeEvent;
}): Promise<boolean> {
  if (!input.state.snapshot) {
    return true;
  }

  const client = resolveHostedDeviceSyncRuntimeClientForUser(input.deviceSyncPort);
  if (!client) {
    throw new Error(
      "Hosted device-sync control-plane reconciliation requires a configured hosted device-sync control-plane port.",
    );
  }

  const codec = createSecretCodec(input.secret);
  const updates: HostedDeviceSyncRuntimeConnectionUpdate[] = [];
  const store = requireHostedRuntimeDeviceSyncStore(input.service);
  const snapshotByConnectionId = new Map(
    input.state.snapshot.connections.map((entry) => [entry.connection.id, entry]),
  );

  for (const [localAccountId, hostedConnectionId] of input.state.localToHostedAccountIds.entries()) {
    const account = store.getAccountById(localAccountId);

    if (!account) {
      continue;
    }

    const baseline = snapshotByConnectionId.get(hostedConnectionId) ?? null;
    const checkpointedHint = readHostedCheckpointedConnectionHint(
      input.wake, hostedConnectionId, account.connectedAt,
    );
    const update = buildHostedDeviceSyncRuntimeConnectionUpdate({
      account,
      baseline,
      codec,
      deferNextReconcileAtToBaseline:
        input.deferNextReconcileAtForLocalAccountId === localAccountId,
      hostedConnectionId,
      checkpointedNextReconcileAt: checkpointedHint?.nextReconcileAt,
      checkpointedTemporalSweepKey: checkpointedHint?.junctionTemporalSweepKey,
      checkpointedReconcileProof: checkpointedHint?.junctionReconcileProof,
      observedTokenVersion: input.state.observedTokenVersions.get(hostedConnectionId) ?? null,
      sourceApplyEnabled: input.state.snapshot?.capabilities?.connectionSourceApply === true,
      sources: store.listConnectionSources({
        connectionId: account.id,
      }),
    });

    if (update) {
      updates.push(update);
    }
  }

  let offset = 0;
  let accepted = true;
  while (offset < updates.length) {
    const updatesBatch = updates.slice(
      offset,
      offset + HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_APPLY_UPDATE_LIMIT,
    );
    const response = await client.applyUpdates({
      occurredAt: input.wake.occurredAt,
      ...(input.signal ? { signal: input.signal } : {}),
      updates: updatesBatch,
    });
    for (const update of updatesBatch) {
      const applied = findHostedExecutionDeviceSyncRuntimeApplyEntry(
        response,
        update.connectionId,
      );
      if (!applied) {
        accepted = false;
        continue;
      }
      if (
        applied.writeUpdate === "skipped_version_mismatch"
        || applied.tokenUpdate === "skipped_version_mismatch"
      ) {
        accepted = false;
      }
    }
    offset += HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_APPLY_UPDATE_LIMIT;
  }
  return accepted;
}

function createEmptyHostedDeviceSyncRuntimeSyncState(
  snapshot: HostedDeviceSyncRuntimeSnapshotResponse | null = null,
): HostedDeviceSyncRuntimeSyncState {
  return {
    dirtyWorkRemaining: false,
    hostedToLocalAccountIds: new Map(),
    localToHostedAccountIds: new Map(),
    observedTokenVersions: new Map(),
    pendingDirtyAcks: [],
    pendingDirtyPayloadJobs: [],
    snapshot,
  };
}

function resolveHostedDeviceSyncRuntimeClientForUser(
  deviceSyncPort: HostedRuntimeDeviceSyncPort | null | undefined,
): HostedDeviceSyncRuntimeClient {
  return deviceSyncPort ?? null;
}

function readHostedTerminalDeviceSyncStatus(
  account: Pick<StoredDeviceSyncAccount, "status">,
): HostedTerminalDeviceSyncStatus | null {
  if (account.status === "disconnected" || account.status === "reauthorization_required") {
    return account.status;
  }

  return null;
}

function markHostedTerminalDeviceSyncJobsDead(input: {
  accountId: string;
  now: string;
  status: HostedTerminalDeviceSyncStatus;
  store: HostedRuntimeDeviceSyncStore;
}): void {
  if (input.status === "disconnected") {
    input.store.markPendingJobsDeadForAccount(
      input.accountId,
      input.now,
      "HOSTED_CONTROL_PLANE_DISCONNECTED",
      "Hosted control plane marked the device-sync connection as disconnected.",
    );
    return;
  }

  input.store.markPendingJobsDeadForAccount(
    input.accountId,
    input.now,
    "HOSTED_CONTROL_PLANE_REAUTHORIZATION_REQUIRED",
    "Hosted control plane marked the device-sync connection as requiring reconnection.",
  );
}

function isHostedDeviceSyncWakeSuperseded(input: {
  service: DeviceSyncService;
  state: HostedDeviceSyncRuntimeSyncState;
  wake: HostedRuntimeEvent;
}): boolean {
  if (input.wake.kind !== "device-sync.wake") {
    return false;
  }
  const wake = resolveHostedDeviceSyncWakeContext(input.wake);
  const localAccountId = wake.connectionId
    ? input.state.hostedToLocalAccountIds.get(wake.connectionId) ?? null
    : null;
  const account = localAccountId
    ? requireHostedRuntimeDeviceSyncStore(input.service).getAccountById(localAccountId)
    : null;
  return Boolean(
    account
    && (
      wake.expectedConnectedAt === null
      || wake.expectedConnectedAt !== account.connectedAt
    ),
  );
}

async function applyHostedDeviceSyncWakeHint(input: {
  wake: HostedRuntimeEvent;
  hostedToLocalAccountIds: Map<string, string>;
  service: DeviceSyncService;
}): Promise<void> {
  if (input.wake.kind !== "device-sync.wake") {
    return;
  }

  const wake = resolveHostedDeviceSyncWakeContext(input.wake);
  const localAccountId = wake.connectionId ? input.hostedToLocalAccountIds.get(wake.connectionId) ?? null : null;
  const store = requireHostedRuntimeDeviceSyncStore(input.service);

  if (!localAccountId) {
    return;
  }

  const account = store.getAccountById(localAccountId);

  if (!account) {
    return;
  }

  const terminalStatus = readHostedTerminalDeviceSyncStatus(account);
  if (terminalStatus) {
    markHostedTerminalDeviceSyncJobsDead({
      accountId: localAccountId,
      now: input.wake.occurredAt,
      status: terminalStatus,
      store,
    });
    return;
  }

  if (input.wake.reason === "disconnected") {
    store.disconnectAccount(localAccountId, input.wake.occurredAt);
    store.markPendingJobsDeadForAccount(
      localAccountId,
      input.wake.occurredAt,
      "HOSTED_DEVICE_SYNC_DISCONNECTED",
      "Hosted device-sync wake marked the connection as disconnected.",
    );
    return;
  }

  if (input.wake.reason === "reauthorization_required") {
    store.patchAccount(localAccountId, {
      nextReconcileAt: null,
      status: "reauthorization_required",
    });
    store.markPendingJobsDeadForAccount(
      localAccountId,
      input.wake.occurredAt,
      "HOSTED_DEVICE_SYNC_REAUTHORIZATION_REQUIRED",
      "Hosted device-sync wake marked the connection as requiring reconnection.",
    );
    return;
  }

  const jobHints = normalizeHostedDeviceSyncJobHints(wake.hint);
  // manual_reconcile is one-shot root creation. Once recovery has attached
  // exact jobs, those jobs own retry history and provider continuation cursors;
  // recreating the root would reset both on every cold restore.
  if (
    input.wake.reason === "reconcile_due"
    && wake.hint?.reason === "manual_reconcile"
    && jobHints.length === 0
  ) {
    input.service.queueManualReconcile(localAccountId);
    return;
  }

  for (const [index, hint] of jobHints.entries()) {
    store.enqueueJob({
      ...hostedJobHintToDeviceSyncJobInput(hint, input.wake.occurredAt),
      accountId: localAccountId,
      dedupeKey: resolveHostedDeviceSyncWakeJobDedupeKey({ hint, index, wake: input.wake }),
      provider: account.provider,
    });
  }

  if (wake.hint?.reason === "manual_reconcile_pending") {
    input.service.queueManualReconcile(localAccountId);
  }

  const wakePatch = buildHostedDeviceSyncWakeAccountPatch(account, wake.hint);
  if (wakePatch) {
    store.patchAccount(localAccountId, wakePatch);
  }
}

export function resolveHostedDeviceSyncWakeLocalAccountId(input: {
  state: HostedDeviceSyncRuntimeSyncState;
  wake: HostedRuntimeEvent;
}): string | null {
  if (input.wake.kind !== "device-sync.wake") {
    return null;
  }
  const connectionId = resolveHostedDeviceSyncWakeContext(input.wake).connectionId;
  return connectionId
    ? input.state.hostedToLocalAccountIds.get(connectionId) ?? null
    : null;
}

export function resolveHostedDeviceSyncSchedulerAccountId(input: {
  state: HostedDeviceSyncRuntimeSyncState;
  wake: HostedRuntimeEvent;
}): string | null {
  const localAccountId = resolveHostedDeviceSyncWakeLocalAccountId(input);
  if (
    !localAccountId
    || input.wake.kind !== "device-sync.wake"
  ) {
    return null;
  }
  const wakeContext = resolveHostedDeviceSyncWakeContext(input.wake);
  if (
    normalizeHostedDeviceSyncJobHints(wakeContext.hint).length === 0
    && (wakeContext.hint?.reason === HOSTED_DEVICE_SYNC_COMPLETION_FENCE_HINT_REASON
      || wakeContext.hint?.reason === HOSTED_DEVICE_SYNC_DIRTY_REMAINDER_HINT_REASON
      || input.wake.reason === "webhook_hint")
  ) {
    return null;
  }
  return localAccountId;
}

export function resolveHostedDeviceSyncWakeRecovery(input: {
  service: DeviceSyncService;
  state: HostedDeviceSyncRuntimeSyncState;
  wake: HostedRuntimeEvent;
}): {
  retryAt: string;
  wake: HostedExecutionDeviceSyncWake;
} | null {
  if (input.wake.kind !== "device-sync.wake") {
    return null;
  }
  const wakeContext = resolveHostedDeviceSyncWakeContext(input.wake);
  const localAccountId = resolveHostedDeviceSyncWakeLocalAccountId(input);
  if (!localAccountId) {
    return null;
  }
  const store = requireHostedRuntimeDeviceSyncStore(input.service);
  const account = store.getAccountById(localAccountId);
  if (!account) {
    return null;
  }

  const retainedHint = buildHostedRetainedDeviceSyncWakeHint(account.metadata, input.wake.hint);

  // A provider job can create multiple follow-ups. The execution/admission
  // budget must never truncate or reject work already accepted by the queue.
  let retryAt: string | null = null;
  const retryHints: HostedExecutionDeviceSyncJobHint[] = [];
  for (const job of store.iteratePendingJobsForAccount(localAccountId)) {
    const dedupeKey = resolveHostedDeviceSyncRetainedJobDedupeKey(job);
    const payload = shapeHostedDeviceSyncJobHintPayload(account.provider, job);
    const jobRetryAt = job.status === "running"
      ? job.leaseExpiresAt ?? job.availableAt
      : job.availableAt;
    const remainingAttempts = Math.max(1, job.maxAttempts - job.attempts);
    retryAt = retryAt === null || Date.parse(jobRetryAt) < Date.parse(retryAt)
      ? jobRetryAt
      : retryAt;
    retryHints.push({
      attempts: job.attempts,
      availableAt: jobRetryAt,
      dedupeKey,
      kind: job.kind,
      maxAttempts: remainingAttempts,
      ...(Object.keys(payload).length > 0 ? { payload } : {}),
      priority: job.priority,
    });
  }
  if (retryAt) {
    const schedule = resolveHostedHistoryWakeSchedule(
      input.service, store, account, retryAt, input.state.dirtyWorkRemaining === true,
    );
    return {
      retryAt: schedule.retryAt,
      wake: {
        ...input.wake,
        hint: {
          ...retainedHint,
          ...schedule.hint,
          jobs: retryHints,
          nextReconcileAt: account.nextReconcileAt ?? null,
        },
      },
    };
  }

  if (input.state.dirtyWorkRemaining) {
    return {
      retryAt: new Date(
        Date.now() + HOSTED_DEVICE_SYNC_DIRTY_REMAINDER_DELAY_MS,
      ).toISOString(),
      wake: {
        ...input.wake,
        hint: {
          ...retainedHint,
          jobs: [],
          nextReconcileAt: account.nextReconcileAt ?? null,
          reason: HOSTED_DEVICE_SYNC_DIRTY_REMAINDER_HINT_REASON,
        },
      },
    };
  }

  if (wakeContext.hint?.reason === HOSTED_DEVICE_SYNC_COMPLETION_FENCE_HINT_REASON) {
    return null;
  }
  const baseline = input.state.snapshot?.connections.find(
    (entry) => entry.connection.id === input.state.localToHostedAccountIds.get(localAccountId),
  );
  const baselineNextReconcileAt = baseline?.localState.nextReconcileAt ?? null;
  const nextReconcileAt = account.nextReconcileAt ?? null;
  if (nextReconcileAt === baselineNextReconcileAt
    && !hasUnpublishedCheckpointProof(account.metadata, baseline?.connection.metadata ?? {})) {
    return null;
  }

  return {
    retryAt: new Date(Date.now()).toISOString(),
    wake: {
      ...input.wake,
      hint: {
        ...retainedHint,
        jobs: [],
        nextReconcileAt,
        reason: HOSTED_DEVICE_SYNC_COMPLETION_FENCE_HINT_REASON,
      },
    },
  };
}

function buildHostedRetainedDeviceSyncWakeHint(
  metadata: Record<string, unknown>,
  hint: HostedExecutionDeviceSyncWake["hint"],
): NonNullable<HostedExecutionDeviceSyncWake["hint"]> {
  const sweep = metadata[JUNCTION_TEMPORAL_SWEEP_METADATA_KEY];
  const rawProof = metadata[JUNCTION_RECONCILE_PROOF_METADATA_KEY];
  const parsedProof = readJunctionReconcileProof(rawProof);
  // Every retained projection must re-prove future queue ownership. Never carry
  // a prior deferral through a changed, failed, or completed set of jobs.
  const proof = parsedProof
    ? encodeJunctionReconcileProof({ ...parsedProof, historyDeferredUntil: undefined })
    : rawProof;
  return {
    ...hint,
    // Exact recovered jobs now own the manual request. A cold restore must not
    // recreate its root while those jobs retain provider continuation cursors.
    ...(hint?.reason === "manual_reconcile_pending" ? { reason: "manual_reconcile" } : {}),
    ...(typeof sweep === "string" ? { junctionTemporalSweepKey: sweep } : {}),
    ...(typeof proof === "string" ? { junctionReconcileProof: proof } : {}),
  };
}

function hasUnpublishedCheckpointProof(local: Record<string, unknown>, hosted: Record<string, unknown>): boolean {
  return [JUNCTION_TEMPORAL_SWEEP_METADATA_KEY, JUNCTION_RECONCILE_PROOF_METADATA_KEY]
    .some((key) => typeof local[key] === "string" && local[key] !== hosted[key]);
}

function resolveHostedDeviceSyncRetainedWakeAt(cadenceAt: string | null, retryAt: string): string {
  // A failed scheduler leaves a past cadence. Keep its retry bounded instead
  // of creating a due-now loop; a future cadence can share the existing owner.
  return cadenceAt && Date.parse(cadenceAt) > Date.now()
    && Date.parse(cadenceAt) < Date.parse(retryAt)
    ? cadenceAt
    : retryAt;
}

function resolveHostedHistoryWakeSchedule(
  service: DeviceSyncService,
  store: ReturnType<typeof requireHostedRuntimeDeviceSyncStore>,
  account: StoredDeviceSyncAccount,
  retryAt: string,
  dirtyWorkRemaining: boolean,
): { retryAt: string; hint: { junctionReconcileProof?: string } } {
  const fallback = { retryAt: resolveHostedDeviceSyncRetainedWakeAt(account.nextReconcileAt, retryAt), hint: {} };
  if (dirtyWorkRemaining || account.provider !== "junction" || Date.parse(retryAt) <= Date.now()) return fallback;
  const proof = readJunctionReconcileProof(account.metadata[JUNCTION_RECONCILE_PROOF_METADATA_KEY]);
  if (!proof || Date.parse(proof.validUntil) <= Date.now()) return fallback;
  const executor = service.registry.get(account.provider)?.jobExecutor;
  // This is the ordinary pure scheduler with its bounded account-scoped lookup.
  // Any root that has no queue owner must still reach a normal runtime pass.
  let scheduled;
  try {
    scheduled = executor?.createScheduledJobs?.(account, new Date().toISOString(), {
      findActiveDedupeKeys: (dedupeKeys) => store.findActiveJobDedupeKeys({
        accountId: account.id, provider: account.provider, dedupeKeys,
      }),
    });
  } catch {
    return fallback;
  }
  if (!scheduled || scheduled.jobs.length !== 1 || scheduled.jobs[0]?.kind !== "reconcile") return fallback;
  const historyDeferredUntil = Math.min(Date.parse(retryAt), Date.parse(proof.validUntil));
  const encoded = encodeJunctionReconcileProof({ ...proof, historyDeferredUntil });
  // Keep the existing metadata envelope. An unrepresentable proof falls open.
  if (!readJunctionReconcileProof(encoded)) return fallback;
  return { hint: { junctionReconcileProof: encoded }, retryAt: new Date(historyDeferredUntil).toISOString() };
}

async function applyHostedPendingDirtyDeviceSyncState(input: {
  deviceSyncPort: HostedRuntimeDeviceSyncPort;
  hostedToLocalAccountIds: Map<string, string>;
  signal?: AbortSignal | null;
  service: DeviceSyncService;
  stagedDirtyAcks?: readonly HostedExecutionDeviceSyncStagedDirtyAck[] | null;
  wake: HostedRuntimeEvent;
}): Promise<{
  acks: HostedDeviceSyncRuntimeDirtyAck[];
  hasMoreForWake: boolean;
  pendingDirtyPayloadJobs: HostedDeviceSyncRuntimeDirtyPayloadJob[];
}> {
  const wakeConnectionId = input.wake.kind === "device-sync.wake"
    ? resolveHostedDeviceSyncWakeContext(input.wake).connectionId
    : null;
  if (!wakeConnectionId) {
    return { acks: [], hasMoreForWake: false, pendingDirtyPayloadJobs: [] };
  }
  const pending = await input.deviceSyncPort.fetchDirtyStates({
    connectionId: wakeConnectionId,
    limit: HOSTED_DEVICE_SYNC_DIRTY_PENDING_FETCH_LIMIT,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.stagedDirtyAcks && input.stagedDirtyAcks.length > 0
      ? { stagedDirtyAcks: [...input.stagedDirtyAcks] }
      : {}),
  });
  const acks: HostedDeviceSyncRuntimeDirtyAck[] = [];
  const pendingDirtyPayloadJobs: HostedDeviceSyncRuntimeDirtyPayloadJob[] = [];
  let hasMoreForWake = pending.hasMore;

  for (const dirtyState of pending.items) {
    if (!wakeConnectionId || dirtyState.connectionId !== wakeConnectionId) {
      continue;
    }
    const applied = applyHostedDirtyDeviceSyncState({
      dirtyState,
      hostedToLocalAccountIds: input.hostedToLocalAccountIds,
      nextWakeAt: pending.nextWakeAt,
      service: input.service,
      wake: input.wake,
    });

    if (applied) {
      acks.push(applied.ack);
      pendingDirtyPayloadJobs.push(...applied.pendingDirtyPayloadJobs);
      hasMoreForWake = hasMoreForWake || applied.deferredJobCount > 0;
    }
  }

  return { acks, hasMoreForWake, pendingDirtyPayloadJobs };
}

function applyHostedDirtyDeviceSyncState(input: {
  dirtyState: HostedExecutionDeviceSyncDirtyStateResponse;
  hostedToLocalAccountIds: Map<string, string>;
  nextWakeAt: string | null;
  service: DeviceSyncService;
  wake: HostedRuntimeEvent;
}): HostedDirtyDeviceSyncApplyResult | null {
  const localAccountId = input.hostedToLocalAccountIds.get(input.dirtyState.connectionId) ?? null;
  if (!localAccountId) {
    reportHostedDirtyDeviceSyncStateSkipped({
      dirtyState: input.dirtyState,
      reason: "connection_missing",
      wake: input.wake,
    });
    return null;
  }

  const store = requireHostedRuntimeDeviceSyncStore(input.service);
  const account = store.getAccountById(localAccountId);
  if (!account) {
    reportHostedDirtyDeviceSyncStateSkipped({
      dirtyState: input.dirtyState,
      reason: "local_account_missing",
      wake: input.wake,
    });
    return null;
  }

  if (account.provider !== input.dirtyState.provider) {
    reportHostedDirtyDeviceSyncStateSkipped({
      account,
      dirtyState: input.dirtyState,
      reason: "provider_mismatch",
      wake: input.wake,
    });
    return null;
  }

  const dirtyJobs = buildHostedDirtyDeviceSyncJobs(input.dirtyState, input.wake.occurredAt);
  const acceptedCompanionHrvJobs = dirtyJobs.filter((job) =>
    isJunctionCompanionHrvRmssdJob({
      kind: job.input.kind,
      payload: job.input.payload,
      provider: account.provider,
    })
  );
  const terminalStatus = readHostedTerminalDeviceSyncStatus(account);
  if (terminalStatus) {
    reportHostedDirtyDeviceSyncStateSkipped({
      account,
      dirtyState: input.dirtyState,
      reason: terminalStatus,
      wake: input.wake,
    });
    if (acceptedCompanionHrvJobs.length > 0 && !input.service.registry.get(account.provider)) {
      reportHostedDirtyDeviceSyncStateSkipped({
        account,
        dirtyState: input.dirtyState,
        reason: "provider_not_registered",
        wake: input.wake,
      });
      return null;
    }
    const admission = admitHostedDirtyDeviceSyncJobsForAccount({
      accountId: localAccountId,
      connectionId: input.dirtyState.connectionId,
      jobs: acceptedCompanionHrvJobs,
      processedRevision: input.dirtyState.dirtyRevision,
      provider: account.provider,
      store,
    });
    const processedRevision = admission.admittedJobCount === acceptedCompanionHrvJobs.length
      ? input.dirtyState.dirtyRevision
      : input.dirtyState.processedRevision;
    markHostedTerminalDeviceSyncJobsDead({
      accountId: localAccountId,
      now: input.wake.occurredAt,
      status: terminalStatus,
      store,
    });
    return {
      ack: {
        connectionId: input.dirtyState.connectionId,
        nextWakeAt: input.nextWakeAt,
        ...withHostedDirtyPayloadAckIds(
          input.dirtyState,
          acceptedCompanionHrvJobs.flatMap((job) =>
            job.dirtyPayloadId ? [job.dirtyPayloadId] : []
          ),
        ),
        processedRevision,
      },
      deferredJobCount: acceptedCompanionHrvJobs.length - admission.admittedJobCount,
      pendingDirtyPayloadJobs: admission.pendingDirtyPayloadJobs.map((pending) => ({
        ...pending,
        processedRevision,
      })),
    };
  }

  if (!input.service.registry.get(account.provider)) {
    reportHostedDirtyDeviceSyncStateSkipped({
      account,
      dirtyState: input.dirtyState,
      reason: "provider_not_registered",
      wake: input.wake,
    });
    return null;
  }

  const admission = admitHostedDirtyDeviceSyncJobsForAccount({
    accountId: localAccountId,
    connectionId: input.dirtyState.connectionId,
    jobs: dirtyJobs,
    processedRevision: input.dirtyState.dirtyRevision,
    provider: account.provider,
    store,
  });
  const processedRevision = admission.admittedJobCount === dirtyJobs.length
    ? input.dirtyState.dirtyRevision
    : input.dirtyState.processedRevision;

  return {
    ack: {
      connectionId: input.dirtyState.connectionId,
      nextWakeAt: input.nextWakeAt,
      ...withHostedDirtyPayloadAckIds(
        input.dirtyState,
        dirtyJobs.flatMap((job) =>
          job.dirtyPayloadId ? [job.dirtyPayloadId] : []
        ),
      ),
      processedRevision,
    },
    deferredJobCount: dirtyJobs.length - admission.admittedJobCount,
    pendingDirtyPayloadJobs: admission.pendingDirtyPayloadJobs.map((pending) => ({
      ...pending,
      processedRevision,
    })),
  };
}

/** Share pull work within one bounded dirty page, retaining each original completion obligation. */
function coalesceHostedDirtyDeviceSyncFetches(
  provider: string,
  jobs: readonly HostedDirtyDeviceSyncJob[],
): Map<HostedDirtyDeviceSyncJob, DeviceSyncJobInput> {
  type Candidate = { job: HostedDirtyDeviceSyncJob; start: number; end: number };
  const byKey = new Map<string, Candidate[]>();
  for (const job of jobs) {
    const fetch = describeHostedDeviceSyncCoalescibleFetch(provider, job.input);
    // Payload IDs distinguish a fresh notification from earlier fetched work.
    if (!fetch || !job.dirtyPayloadId) continue;
    const candidates = byKey.get(fetch.key) ?? [];
    candidates.push({ job, start: fetch.start, end: fetch.end });
    byKey.set(fetch.key, candidates);
  }
  const result = new Map<HostedDirtyDeviceSyncJob, DeviceSyncJobInput>();
  for (const candidates of byKey.values()) {
    candidates.sort((a, b) => a.start - b.start || a.end - b.end);
    let index = 0;
    while (index < candidates.length) {
      const first = candidates[index]!;
      const members = [first.job];
      let end = first.end;
      index += 1;
      while (index < candidates.length) {
        const next = candidates[index]!;
        const unionEnd = Math.max(end, next.end);
        if (next.start > end || unionEnd - first.start > 366 * 86_400_000) break;
        members.push(next.job);
        end = unionEnd;
        index += 1;
      }
      if (members.length < 2) continue;
      const windowStart = new Date(first.start).toISOString();
      const windowEnd = new Date(end).toISOString();
      const identity = members.map((member) => [member.dirtyPayloadId, member.input.dedupeKey]).sort();
      const sharedInput: DeviceSyncJobInput = {
        ...first.job.input,
        payload: { ...first.job.input.payload, windowStart, windowEnd },
        dedupeKey: `hosted-dirty:coalesced:${createHash("sha256")
          .update(JSON.stringify([identity, windowStart, windowEnd])).digest("hex")}`,
      };
      for (const member of members) result.set(member, sharedInput);
    }
  }
  return result;
}

function admitHostedDirtyDeviceSyncJobsForAccount(input: {
  accountId: string;
  connectionId: string;
  jobs: readonly HostedDirtyDeviceSyncJob[];
  processedRevision: string;
  provider: string;
  store: HostedRuntimeDeviceSyncStore;
}): HostedDirtyDeviceSyncAdmissionResult {
  let availableSlots = HOSTED_DEVICE_SYNC_PASS_JOB_LIMIT;
  const coalesced = coalesceHostedDirtyDeviceSyncFetches(input.provider, input.jobs);
  const requestedDedupeKeys = new Set([
    ...input.jobs.map((job) => job.input.dedupeKey),
    ...[...coalesced.values()].map((job) => job.dedupeKey),
  ]);
  const jobIdsByDedupeKey = new Map<string, string>();
  for (const job of input.store.iteratePendingJobsForAccount(input.accountId)) {
    availableSlots = Math.max(0, availableSlots - 1);
    if (
      job.provider === input.provider
      && job.dedupeKey
      && requestedDedupeKeys.has(job.dedupeKey)
    ) {
      jobIdsByDedupeKey.set(job.dedupeKey, job.id);
    }
  }
  // A pre-upgrade job or its suffix still owns the original window. Do not fork it.
  const retainedGroups = new Set<DeviceSyncJobInput>();
  for (const [job, group] of coalesced) {
    if (job.input.dedupeKey && jobIdsByDedupeKey.has(job.input.dedupeKey)) retainedGroups.add(group);
  }
  const pendingDirtyPayloadJobs: HostedDeviceSyncRuntimeDirtyPayloadJob[] = [];
  let admittedJobCount = 0;

  for (const job of input.jobs) {
    const group = coalesced.get(job);
    const jobInput = group && !retainedGroups.has(group) ? group : job.input;
    const dedupeKey = jobInput.dedupeKey;
    let jobId = dedupeKey ? jobIdsByDedupeKey.get(dedupeKey) ?? null : null;
    if (!jobId) {
      if (availableSlots === 0) {
        continue;
      }
      const enqueued = input.store.enqueueJob({
        accountId: input.accountId,
        availableAt: jobInput.availableAt,
        dedupeKey,
        kind: jobInput.kind,
        maxAttempts: jobInput.maxAttempts,
        payload: jobInput.payload ?? {},
        priority: jobInput.priority ?? 0,
        provider: input.provider,
      });
      jobId = enqueued.id;
      availableSlots -= 1;
      if (dedupeKey) {
        jobIdsByDedupeKey.set(dedupeKey, jobId);
      }
    }
    admittedJobCount += 1;
    const timing = buildHostedDeviceSyncImportTiming({
      provider: input.provider,
      resource: job.resource,
    });
    if (job.dirtyPayloadId || "timing" in timing) {
      pendingDirtyPayloadJobs.push({
        connectionId: input.connectionId,
        dirtyPayloadId: job.dirtyPayloadId,
        jobId,
        processedRevision: input.processedRevision,
        resource: job.resource.resource,
        sourceProviderSlug: job.resource.sourceProviderSlug,
        ...timing,
      });
    }
  }

  return { admittedJobCount, pendingDirtyPayloadJobs };
}

function withHostedDirtyPayloadAckIds(
  dirtyState: HostedExecutionDeviceSyncDirtyStateResponse,
  deferredIds: readonly string[] = [],
): Pick<HostedDeviceSyncRuntimeDirtyAck, "processedDirtyPayloadIds"> | Record<string, never> {
  const deferred = new Set(deferredIds);
  const ids = dirtyState.dirtyResources
    .map((resource) => resource.dirtyPayloadId)
    .filter((id): id is string =>
      typeof id === "string" && id.length > 0 && !deferred.has(id)
    );

  return ids.length > 0 ? { processedDirtyPayloadIds: [...new Set(ids)] } : {};
}

function reportHostedDirtyDeviceSyncStateSkipped(input: {
  account?: Pick<StoredDeviceSyncAccount, "provider"> | null;
  dirtyState: HostedExecutionDeviceSyncDirtyStateResponse;
  reason: HostedDirtyDeviceSyncStateSkipReason;
  wake: HostedRuntimeEvent;
}): void {
  emitHostedExecutionStructuredLog({
    component: "runtime",
    details: {
      dirtyConnectionFingerprint: fingerprintHostedDeviceSyncRuntimeId(input.dirtyState.connectionId),
      dirtyProvider: input.dirtyState.provider,
      eventCode: `dirty_state.${input.reason}`,
      localProvider: input.account?.provider ?? null,
      reason: input.reason,
    },
    level: "warn",
    message: `Hosted device-sync dirty state skipped: dirty_state.${input.reason}.`,
    phase: "wake.running",
    wake: input.wake,
  });
}

function buildHostedDirtyDeviceSyncJobs(
  dirtyState: HostedExecutionDeviceSyncDirtyStateResponse,
  occurredAt: string,
): HostedDirtyDeviceSyncJob[] {
  const dirtyResources = dirtyState.dirtyResources.length > 0
    ? dirtyState.dirtyResources
    : [{
        count: 1,
        jobKind: "reconcile",
        payload: undefined,
        resource: null,
        resourceCategory: null,
        sourceProviderSlug: null,
        windowEnd: dirtyState.windowEnd,
        windowStart: dirtyState.windowStart,
      }];

  return dirtyResources.map((resource) => ({
    dirtyPayloadId:
      typeof resource.dirtyPayloadId === "string" && resource.dirtyPayloadId.length > 0
      ? resource.dirtyPayloadId
      : null,
    input: hostedDirtyResourceToDeviceSyncJobInput(resource, dirtyState, occurredAt),
    resource,
  }));
}

function buildHostedDeviceSyncImportTiming(
  input: {
    provider: string;
    resource: HostedExecutionDeviceSyncDirtyResource;
  },
): { timing: HostedDeviceSyncImportTiming } | Record<string, never> {
  const eventToProviderSendBucket = input.resource.eventToProviderSendBucket ?? null;
  const firstWebhookReceivedAt = input.resource.firstWebhookReceivedAt ?? null;
  const providerSendToWebhookMs = input.resource.providerSendToWebhookMs ?? null;
  if (!eventToProviderSendBucket && !firstWebhookReceivedAt && providerSendToWebhookMs === null) {
    return {};
  }

  return {
    timing: {
      eventToProviderSendBucket,
      firstWebhookReceivedAt,
      providerSendToWebhookMs,
      sourceProvider: input.resource.timingSourceProviderSlug === undefined
        ? input.resource.sourceProviderSlug ?? input.provider
        : input.resource.timingSourceProviderSlug,
    },
  };
}

function memoizeById<T>(read: (id: string) => T): (id: string) => T {
  const values = new Map<string, T>();
  return (id) => {
    const cached = values.get(id);
    if (cached !== undefined) return cached;
    const value = read(id);
    values.set(id, value);
    return value;
  };
}

/**
 * Promotes payloads whose local owner reached a durable terminal decision.
 * Successful companion jobs and generic jobs that ran while their account was
 * active acknowledge their payloads. Generic provider jobs also acknowledge a
 * terminal failure so the same hosted row cannot recreate dead work forever.
 * A generic job marked succeeded only because its account disconnected stays
 * hosted, and companion RMSSD remains hosted until canonical import succeeds.
 */
export function promoteHostedCompletedDirtyPayloadAcks(input: {
  service: DeviceSyncService;
  state: HostedDeviceSyncRuntimeSyncState;
}): HostedDeviceSyncCompletedImportTiming[] {
  if (input.state.pendingDirtyPayloadJobs.length === 0) {
    return [];
  }

  const store = requireHostedRuntimeDeviceSyncStore(input.service);
  const getJob = memoizeById((id) => store.getJobById(id));
  const isAccountActive = memoizeById((id) => store.getAccountById(id)?.status === "active");
  const completedImportsByJobId = new Map<
    string,
    HostedDeviceSyncCompletedImportTiming
  >();
  const completedByAck = new Map<string, Set<string>>();
  const importReceiptsByAck = new Map<
    string,
    Map<string, HostedExecutionDeviceSyncCompletedImport>
  >();
  const remaining: HostedDeviceSyncRuntimeDirtyPayloadJob[] = [];
  for (const pending of input.state.pendingDirtyPayloadJobs) {
    const job = getJob(pending.jobId);
    const isCompanionHrv = job ? isJunctionCompanionHrvRmssdJob(job) : false;
    const completed = job?.status === "dead"
      ? !isCompanionHrv
        || job.lastErrorCode === JUNCTION_COMPANION_HRV_OBSERVATION_INVALID_CODE
      : job?.status === "succeeded" && (
        isCompanionHrv
        || isAccountActive(job.accountId)
      );
    if (!completed) {
      remaining.push(pending);
      continue;
    }
    if (
      job?.status === "succeeded"
      && job.finishedAt
      && pending.timing
    ) {
      const completedImport = {
        ...pending.timing,
        importCompletedAt: job.finishedAt,
        importExecutionStartedAt: job.startedAt,
        jobCreatedAt: job.createdAt,
        jobKind: job.kind,
        provider: job.provider,
      };
      const previous = completedImportsByJobId.get(job.id);
      completedImportsByJobId.set(
        job.id,
        previous
          ? {
              ...completedImport,
              ...mergeHostedDeviceSyncImportTiming(previous, completedImport),
            }
          : completedImport,
      );
    }
    const ackKey = buildHostedDirtyAckKey(pending.connectionId, pending.processedRevision);
    const ids = completedByAck.get(ackKey) ?? new Set<string>();
    if (pending.dirtyPayloadId) {
      ids.add(pending.dirtyPayloadId);
      const exactImportReceipt = job?.status === "succeeded"
        ? findExactCanonicalImportReceipt(job.canonicalImportReceipts ?? [], pending)
        : null;
      if (
        exactImportReceipt
        && isHostedDeviceSyncImportReceiptKey(pending.resource)
        && isHostedDeviceSyncImportReceiptKey(pending.sourceProviderSlug)
      ) {
        const receipts = importReceiptsByAck.get(ackKey) ?? new Map<
          string,
          HostedExecutionDeviceSyncCompletedImport
        >();
        receipts.set(pending.dirtyPayloadId, {
          dirtyPayloadId: pending.dirtyPayloadId,
          importCompletedAt: exactImportReceipt.importCompletedAt,
          resource: pending.resource,
          sourceProviderSlug: pending.sourceProviderSlug,
        });
        importReceiptsByAck.set(ackKey, receipts);
      }
    }
    completedByAck.set(ackKey, ids);
  }

  for (const ack of input.state.pendingDirtyAcks) {
    const completedIds = completedByAck.get(
      buildHostedDirtyAckKey(ack.connectionId, ack.processedRevision),
    );
    if (!completedIds || completedIds.size === 0) {
      continue;
    }
    ack.processedDirtyPayloadIds = [
      ...new Set([
        ...(ack.processedDirtyPayloadIds ?? []),
        ...completedIds,
      ]),
    ];
    const receipts = importReceiptsByAck.get(
      buildHostedDirtyAckKey(ack.connectionId, ack.processedRevision),
    );
    if (receipts && receipts.size > 0) {
      const merged = new Map(
        (ack.completedImports ?? []).map((receipt) => [receipt.dirtyPayloadId, receipt]),
      );
      for (const receipt of receipts.values()) {
        merged.set(receipt.dirtyPayloadId, receipt);
      }
      ack.completedImports = [...merged.values()];
    }
  }
  input.state.pendingDirtyPayloadJobs = remaining;
  return [...completedImportsByJobId.values()];
}

function findExactCanonicalImportReceipt(
  receipts: readonly DeviceSyncCanonicalImportReceipt[],
  pending: HostedDeviceSyncRuntimeDirtyPayloadJob,
): DeviceSyncCanonicalImportReceipt | null {
  if (!pending.resource || !pending.sourceProviderSlug) {
    return null;
  }
  const sourceProviderSlug = canonicalizeJunctionProviderSlug(pending.sourceProviderSlug);
  if (!sourceProviderSlug) {
    return null;
  }

  return receipts.find((receipt) =>
    receipt.resource === pending.resource
    && canonicalizeJunctionProviderSlug(receipt.sourceProviderSlug) === sourceProviderSlug
  ) ?? null;
}

function isHostedDeviceSyncImportReceiptKey(value: string | null): value is string {
  return Boolean(value && /^[a-z0-9][a-z0-9_-]{0,127}$/u.test(value));
}

function mergeHostedDeviceSyncImportTiming(
  left: HostedDeviceSyncImportTiming,
  right: HostedDeviceSyncImportTiming,
): HostedDeviceSyncImportTiming {
  return {
    eventToProviderSendBucket: mergeHostedDeviceSyncEventToProviderSendBuckets(
      left.eventToProviderSendBucket,
      right.eventToProviderSendBucket,
    ),
    firstWebhookReceivedAt: minOptionalIso(
      left.firstWebhookReceivedAt,
      right.firstWebhookReceivedAt,
    ),
    providerSendToWebhookMs: maxOptionalDurationMs(
      left.providerSendToWebhookMs,
      right.providerSendToWebhookMs,
    ),
    sourceProvider: left.sourceProvider === right.sourceProvider
      ? left.sourceProvider
      : null,
  };
}

function minOptionalIso(left: string | null, right: string | null): string | null {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }
  return Date.parse(left) <= Date.parse(right) ? left : right;
}

function maxOptionalDurationMs(left: number | null, right: number | null): number | null {
  if (left === null) {
    return right;
  }
  if (right === null) {
    return left;
  }
  return Math.max(left, right);
}

function buildHostedDirtyAckKey(connectionId: string, processedRevision: string): string {
  return `${connectionId}\0${processedRevision}`;
}

function hostedDirtyResourceToDeviceSyncJobInput(
  resource: HostedExecutionDeviceSyncDirtyResource,
  dirtyState: HostedExecutionDeviceSyncDirtyStateResponse,
  occurredAt: string,
): DeviceSyncJobInput {
  const hasManifestPayload = Boolean(resource.payload && Object.keys(resource.payload).length > 0);
  const payload: Record<string, unknown> = {
    ...(resource.payload ?? {}),
  };
  if (shouldApplyHostedDirtyWindowDefaults(resource, payload, hasManifestPayload)) {
    payload.windowEnd =
      readHostedDirtyPayloadString(payload.windowEnd) ?? resource.windowEnd ?? dirtyState.windowEnd ?? occurredAt;
    payload.windowStart =
      readHostedDirtyPayloadString(payload.windowStart) ?? resource.windowStart ?? dirtyState.windowStart ?? occurredAt;
  }

  if (!hasManifestPayload && resource.jobKind === "resource" && resource.resource) {
    payload.resource = resource.resource;
  }
  if (!hasManifestPayload && resource.jobKind === "resource" && resource.resourceCategory) {
    payload.resourceCategory = resource.resourceCategory;
  }
  if (!hasManifestPayload && resource.jobKind === "resource" && resource.sourceProviderSlug) {
    payload.sourceProviderSlug = resource.sourceProviderSlug;
  }
  return {
    kind: resource.jobKind,
    payload,
    priority: 60,
    dedupeKey: buildHostedDirtyResourceDedupeKey(resource, dirtyState.provider, payload),
  };
}

function buildHostedDirtyResourceDedupeKey(
  resource: HostedExecutionDeviceSyncDirtyResource,
  provider: string,
  payload: Record<string, unknown>,
): string {
  // A provider-derived key already names the work from stable provider facts,
  // so re-sent webhooks join the job or continuation that carries it instead
  // of forking on receipt-time windows and timestamps.
  const providerDedupeKey = readHostedDirtyPayloadString(resource.providerDedupeKey);
  if (providerDedupeKey) {
    return [
      "hosted-dirty",
      provider,
      resource.jobKind,
      "provider-key",
      createHash("sha256").update(providerDedupeKey).digest("hex").slice(0, 24),
    ].join(":");
  }
  return [
    "hosted-dirty",
    provider,
    resource.jobKind,
    resource.sourceProviderSlug ?? "provider",
    resource.resourceCategory ?? "category",
    resource.resource ?? "resource",
    buildHostedDirtyPayloadDedupeKey(payload),
    payload.windowStart,
    payload.windowEnd,
  ].join(":");
}

function readHostedDirtyPayloadString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function shouldApplyHostedDirtyWindowDefaults(
  resource: HostedExecutionDeviceSyncDirtyResource,
  payload: Record<string, unknown>,
  hasManifestPayload: boolean,
): boolean {
  if (hasManifestPayload) {
    return Object.prototype.hasOwnProperty.call(payload, "windowEnd")
      || Object.prototype.hasOwnProperty.call(payload, "windowStart");
  }

  return resource.jobKind !== "delete" && resource.jobKind !== "deauthorize";
}

function buildHostedDirtyPayloadDedupeKey(payload: Record<string, unknown>): string {
  if (payload.resource === COMPANION_HRV_RMSSD_RESOURCE) {
    try {
      const observation = parseSerializedCompanionHrvRmssdObservation(
        payload.companionObservationJson,
      );
      const admissionId = parseCompanionHrvRmssdAdmissionId(
        payload.companionAdmissionId,
      );
      const expectedAdmissionId = createHash("sha256")
        .update(serializeCompanionHrvRmssdObservation(observation))
        .digest("hex");
      if (admissionId !== expectedAdmissionId) {
        throw new ContractValidationError("Companion HRV admission identity did not match its observation.");
      }
      return `companion-admission-${admissionId}`;
    } catch {
      // The provider boundary will produce the durable validation failure.
    }
  }

  const identity = serializeHostedExecutionDeviceSyncDirtyPayloadIdentity(payload);
  return identity ? createHash("sha256").update(identity).digest("hex").slice(0, 24) : "payload";
}

function fingerprintHostedDeviceSyncRuntimeId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function buildHostedDeviceSyncWakeAccountPatch(
  account: Pick<StoredDeviceSyncAccount, "nextReconcileAt" | "metadata">,
  hint: ReturnType<typeof resolveHostedDeviceSyncWakeContext>["hint"],
): Partial<Pick<StoredDeviceSyncAccount, "nextReconcileAt" | "metadata">> | null {
  if (!hint) {
    return null;
  }

  const nextReconcileAt = resolveHostedWakeNextReconcileAt(
    account.nextReconcileAt ?? null,
    hint.nextReconcileAt,
  );
  const sweepChanged = hint.junctionTemporalSweepKey !== undefined
    && hint.junctionTemporalSweepKey !== account.metadata[JUNCTION_TEMPORAL_SWEEP_METADATA_KEY];
  const proofChanged = hint.junctionReconcileProof !== undefined
    && hint.junctionReconcileProof !== account.metadata[JUNCTION_RECONCILE_PROOF_METADATA_KEY];
  if (!nextReconcileAt && !sweepChanged && !proofChanged) {
    return null;
  }
  return {
    ...(nextReconcileAt ? { nextReconcileAt } : {}),
    ...(sweepChanged || proofChanged ? {
      metadata: {
        ...account.metadata,
        ...(hint.junctionTemporalSweepKey === undefined ? {} : {
          [JUNCTION_TEMPORAL_SWEEP_METADATA_KEY]: hint.junctionTemporalSweepKey,
        }),
        ...(hint.junctionReconcileProof === undefined ? {} : {
          [JUNCTION_RECONCILE_PROOF_METADATA_KEY]: hint.junctionReconcileProof,
        }),
      },
    } : {}),
  };
}

function readHostedCheckpointedConnectionHint(
  wake: HostedRuntimeEvent,
  connectionId: string,
  connectedAt: string,
): NonNullable<ReturnType<typeof resolveHostedDeviceSyncWakeContext>["hint"]> | undefined {
  return wake.kind === "device-sync.wake"
      && wake.connectionId === connectionId
      && wake.expectedConnectedAt === connectedAt
    ? wake.hint ?? undefined
    : undefined;
}

function projectHostedCheckpointedConnectionMetadata(
  localMetadata: Record<string, unknown>,
  baselineMetadata: Record<string, unknown>,
  checkpointedSweepKey: string | undefined,
  checkpointedReconcileProof: string | undefined,
): Record<string, unknown> {
  const metadata = { ...localMetadata };
  for (const [key, checkpointedValue] of [
    [JUNCTION_TEMPORAL_SWEEP_METADATA_KEY, checkpointedSweepKey],
    [JUNCTION_RECONCILE_PROOF_METADATA_KEY, checkpointedReconcileProof],
  ] as const) {
    const publishedValue = checkpointedValue ?? baselineMetadata[key];
    if (publishedValue === undefined) {
      delete metadata[key];
    } else {
      metadata[key] = publishedValue;
    }
  }
  return metadata;
}

function buildHostedDeviceSyncRuntimeConnectionUpdate(input: {
  account: StoredDeviceSyncAccount;
  baseline: HostedDeviceSyncRuntimeConnectionSnapshot | null;
  codec: ReturnType<typeof createSecretCodec>;
  checkpointedNextReconcileAt?: string | null;
  checkpointedTemporalSweepKey?: string;
  checkpointedReconcileProof?: string;
  deferNextReconcileAtToBaseline: boolean;
  hostedConnectionId: string;
  observedTokenVersion: number | null;
  sourceApplyEnabled: boolean;
  sources: readonly StoredDeviceConnectionSource[];
}): HostedDeviceSyncRuntimeConnectionUpdate | null {
  const baselineConnection = input.baseline?.connection ?? null;
  const baselineLocalState = input.baseline
    ? resolveHostedDeviceSyncRuntimeLocalStateSnapshot(input.baseline)
    : null;
  const baselineCredential = input.baseline
    ? resolveHostedDeviceSyncRuntimeCredentialSnapshot(input.baseline)
    : null;
  const credential = buildHostedDeviceSyncRuntimeCredentialSnapshotFromAccount({
    account: input.account,
    baselineCredential,
    codec: input.codec,
    observedTokenVersion: input.observedTokenVersion,
  });
  const baselineTokenBundle = baselineCredential
    ? getHostedDeviceSyncRuntimeOAuthTokenBundle(baselineCredential)
    : null;
  const update: HostedDeviceSyncRuntimeConnectionUpdate = {
    connectionId: input.hostedConnectionId,
    observedConnectedAt: baselineConnection?.connectedAt ?? null,
    observedUpdatedAt: baselineConnection?.updatedAt ?? null,
  };
  const sources = input.sourceApplyEnabled && input.account.status !== "disconnected"
    ? buildHostedDeviceSyncRuntimeConnectionSourceUpdates(
        input.sources,
        input.baseline?.sources ?? [],
        input.account.provider,
      )
    : [];
  if (sources.length > 0) {
    update.sources = sources;
  }

  const disconnected = input.account.status === "disconnected";
  const setupPhase = disconnected ? null : input.account.setupPhase ?? null;
  const setupExpiresAt = disconnected ? null : input.account.setupExpiresAt ?? null;
  const connection: NonNullable<HostedDeviceSyncRuntimeConnectionUpdate["connection"]> = {};

  if (input.account.status !== baselineConnection?.status) {
    connection.status = input.account.status;
  }
  if (setupPhase !== (baselineConnection?.setupPhase ?? null)) {
    connection.setupPhase = setupPhase;
  }
  if (setupExpiresAt !== (baselineConnection?.setupExpiresAt ?? null)) {
    connection.setupExpiresAt = setupExpiresAt;
  }

  if (!disconnected) {
    if (input.account.displayName !== (baselineConnection?.displayName ?? null)) {
      connection.displayName = input.account.displayName ?? null;
    }
    if (!equalStringArrays(input.account.scopes, baselineConnection?.scopes ?? [])) {
      connection.scopes = [...input.account.scopes];
    }

    // A local marker only proves SQLite enqueue committed. Publish it only from
    // an incoming retained wake: that wake and its exact remaining jobs already
    // survived the workspace checkpoint. Before then, retain Web's marker.
    const baselineMetadata = baselineConnection?.metadata ?? {};
    const metadata = projectHostedCheckpointedConnectionMetadata(
      input.account.metadata, baselineMetadata, input.checkpointedTemporalSweepKey, input.checkpointedReconcileProof,
    );
    if (!equalJsonRecords(metadata, baselineMetadata)) {
      connection.metadata = metadata;
    }
  }
  if (Object.keys(connection).length > 0) {
    update.connection = connection;
  }

  if (disconnected) {
    if (baselineTokenBundle !== null) {
      update.observedTokenVersion = input.observedTokenVersion;
      assignHostedDeviceSyncRuntimeCredentialUpdate(update, {
        clearTokens: true,
        kind: "oauth_tokens",
      });
    }

    assignErrorFieldUpdate(update, input.account, baselineLocalState);
    assignCanonicalNextReconcileAtUpdate(update, {
      account: input.account,
      baseline: baselineLocalState,
      deferToBaseline: input.deferNextReconcileAtToBaseline,
      checkpointedNextReconcileAt: input.checkpointedNextReconcileAt,
    });
    assignMonotonicTimestampUpdate(
      update,
      "lastSyncErrorAt",
      input.account.lastSyncErrorAt ?? null,
      baselineLocalState?.lastSyncErrorAt ?? null,
    );

    return hasHostedDeviceSyncRuntimeConnectionUpdateChanges(update) ? update : null;
  }

  assignCanonicalNextReconcileAtUpdate(update, {
    account: input.account,
    baseline: baselineLocalState,
    deferToBaseline: input.deferNextReconcileAtToBaseline,
    checkpointedNextReconcileAt: input.checkpointedNextReconcileAt,
  });

  if (!equalHostedDeviceSyncRuntimeCredentials(credential, baselineCredential)) {
    if (credential.kind === "none" && baselineTokenBundle !== null) {
      assignHostedDeviceSyncRuntimeCredentialUpdate(update, {
        clearTokens: true,
        kind: "oauth_tokens",
      });
    } else if (credential.kind !== "oauth_tokens_redacted") {
      assignHostedDeviceSyncRuntimeCredentialUpdate(update, credential);
    }

    if (hostedDeviceSyncRuntimeCredentialUpdateRequiresTokenFence(update.credential)) {
      update.observedTokenVersion = input.observedTokenVersion;
    }
  }

  assignErrorFieldUpdate(update, input.account, baselineLocalState);

  assignMonotonicTimestampUpdate(update, "lastWebhookAt", input.account.lastWebhookAt, baselineLocalState?.lastWebhookAt ?? null);
  assignMonotonicTimestampUpdate(update, "lastSyncStartedAt", input.account.lastSyncStartedAt, baselineLocalState?.lastSyncStartedAt ?? null);
  assignMonotonicTimestampUpdate(update, "lastSyncCompletedAt", input.account.lastSyncCompletedAt, baselineLocalState?.lastSyncCompletedAt ?? null);
  assignMonotonicTimestampUpdate(
    update,
    "lastSyncErrorAt",
    input.account.lastSyncErrorAt ?? null,
    baselineLocalState?.lastSyncErrorAt ?? null,
  );

  return hasHostedDeviceSyncRuntimeConnectionUpdateChanges(update) ? update : null;
}

function hasHostedDeviceSyncRuntimeConnectionUpdateChanges(
  update: HostedDeviceSyncRuntimeConnectionUpdate,
): boolean {
  return update.connection !== undefined
    || update.localState !== undefined
    || update.credential !== undefined
    || update.observedTokenVersion !== undefined
    || (update.sources !== undefined && update.sources.length > 0);
}

function buildHostedDeviceSyncRuntimeConnectionSourceUpdates(
  sources: readonly StoredDeviceConnectionSource[],
  baselineSources: readonly NonNullable<HostedDeviceSyncRuntimeConnectionSnapshot["sources"]>[number][],
  provider: string,
): HostedDeviceSyncRuntimeConnectionSourceUpdate[] {
  const baselineByInstanceKey = new Map(
    baselineSources
      .filter((source) => Boolean(source.sourceInstanceKey))
      .map((source) => [source.sourceInstanceKey as string, source]),
  );

  return sources
    .map((source): HostedDeviceSyncRuntimeConnectionSourceUpdate => {
      const canonicalSourceProviderSlug = provider === "junction"
        ? canonicalizeJunctionProviderSlug(source.sourceProviderSlug)
        : null;
      const baseline = baselineByInstanceKey.get(source.sourceInstanceKey)
        ?? (
          canonicalSourceProviderSlug
            ? baselineSources.find((candidate) =>
                canonicalizeJunctionProviderSlug(candidate.sourceProviderSlug)
                  === canonicalSourceProviderSlug
              )
            : null
        )
        ?? null;

      return {
        sourceInstanceKey: baseline?.sourceInstanceKey ?? source.sourceInstanceKey,
        sourceProviderSlug: canonicalSourceProviderSlug ?? source.sourceProviderSlug,
        observedLastSeenAt: baseline?.lastSeenAt ?? null,
        ...(baseline?.lifecycleEpoch === undefined
          ? {}
          : { observedLifecycleEpoch: baseline.lifecycleEpoch }),
        displayName: source.displayName ?? null,
        status: source.status,
        resourceAvailabilitySummary: { ...source.resourceAvailabilitySummary },
        lastErrorCode: source.lastErrorCode ?? null,
        lastErrorMessage: source.lastErrorMessage ?? null,
        firstSeenAt: source.firstSeenAt,
        lastSeenAt: source.lastSeenAt,
        lastDataAt: source.lastDataAt,
      };
    })
    .filter((source) =>
      !hostedDeviceSyncRuntimeSourceUpdateMatchesBaseline(
        source,
        baselineByInstanceKey.get(source.sourceInstanceKey) ?? null,
      )
    );
}

function hostedDeviceSyncRuntimeSourceUpdateMatchesBaseline(
  update: HostedDeviceSyncRuntimeConnectionSourceUpdate,
  baseline: NonNullable<HostedDeviceSyncRuntimeConnectionSnapshot["sources"]>[number] | null,
): boolean {
  if (!baseline) {
    return false;
  }

  return baseline.sourceProviderSlug === update.sourceProviderSlug
    && (baseline.displayName ?? null) === (update.displayName ?? null)
    && baseline.status === update.status
    && equalJsonRecords(
      baseline.resourceAvailabilitySummary ?? {},
      update.resourceAvailabilitySummary ?? {},
    )
    && (baseline.lastErrorCode ?? null) === (update.lastErrorCode ?? null)
    && (baseline.lastErrorMessage ?? null) === (update.lastErrorMessage ?? null)
    && baseline.firstSeenAt === (update.firstSeenAt ?? null)
    && baseline.lastSeenAt === update.lastSeenAt
    && (baseline.lastDataAt ?? null) === (update.lastDataAt ?? null);
}

function assignHostedDeviceSyncRuntimeCredentialUpdate(
  update: HostedDeviceSyncRuntimeConnectionUpdate,
  credential: HostedDeviceSyncRuntimeWritableCredentialSnapshot | HostedDeviceSyncRuntimeCredentialUpdate,
): void {
  update.credential = cloneHostedDeviceSyncRuntimeCredentialUpdate(credential);
}

function hostedDeviceSyncRuntimeCredentialUpdateRequiresTokenFence(
  credential: HostedDeviceSyncRuntimeConnectionUpdate["credential"],
): boolean {
  return credential !== undefined;
}

function equalHostedDeviceSyncRuntimeTokenBundles(
  left: HostedDeviceSyncRuntimeTokenBundle | null,
  right: HostedDeviceSyncRuntimeTokenBundle | null,
): boolean {
  if (!left || !right) {
    return left === right;
  }

  return left.accessToken === right.accessToken
    && left.accessTokenExpiresAt === right.accessTokenExpiresAt
    && left.refreshToken === right.refreshToken;
}

function equalHostedDeviceSyncRuntimeCredentials(
  left: HostedDeviceSyncRuntimeCredentialSnapshot,
  right: HostedDeviceSyncRuntimeCredentialSnapshot | null,
): boolean {
  if (!right || left.kind !== right.kind) {
    return false;
  }

  switch (left.kind) {
    case "oauth_tokens":
      return right.kind === "oauth_tokens"
        && equalHostedDeviceSyncRuntimeTokenBundles(left.tokenBundle, right.tokenBundle);
    case "oauth_tokens_redacted":
      return right.kind === "oauth_tokens_redacted"
        && left.tokenVersion === right.tokenVersion
        && equalJsonRecords(left.credentialMetadata ?? {}, right.credentialMetadata ?? {});
    case "provider_config":
      return right.kind === "provider_config"
        && left.providerConfigKey === right.providerConfigKey
        && equalJsonRecords(left.credentialMetadata ?? {}, right.credentialMetadata ?? {});
    case "none":
      return true;
  }
}

function equalStringArrays(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function buildStoredDeviceSyncTokenCipherOptions(
  input: { externalAccountId: string; provider: string },
  purpose: "device-sync-access-token" | "device-sync-refresh-token",
) {
  return buildDeviceSyncTokenCipherOptions({
    externalAccountId: input.externalAccountId,
    provider: input.provider,
    purpose,
  });
}

function buildHostedDeviceSyncRuntimeCredentialSnapshotFromAccount(input: {
  account: StoredDeviceSyncAccount;
  baselineCredential: HostedDeviceSyncRuntimeCredentialSnapshot | null;
  codec: ReturnType<typeof createSecretCodec>;
  keyVersion?: string;
  observedTokenVersion: number | null;
}): HostedDeviceSyncRuntimeCredentialSnapshot {
  if (input.baselineCredential?.kind === "oauth_tokens_redacted") {
    return cloneHostedDeviceSyncRuntimeCredentialSnapshot(input.baselineCredential);
  }

  const storedCredential = buildHostedDeviceSyncRuntimeStoredCredentialSnapshot(input.account);
  if (storedCredential) {
    return storedCredential;
  }

  if (input.baselineCredential?.kind === "provider_config") {
    return cloneHostedDeviceSyncRuntimeCredentialSnapshot(input.baselineCredential);
  }

  const tokenBundle = buildHostedDeviceSyncRuntimeTokenBundleFromAccount(input);

  if (tokenBundle) {
    return {
      kind: "oauth_tokens",
      tokenBundle,
    };
  }

  return {
    credentialMetadata: {},
    kind: "none",
  };
}

function buildHostedDeviceSyncRuntimeStoredCredentialSnapshot(
  account: StoredDeviceSyncAccount,
): HostedDeviceSyncRuntimeCredentialSnapshot | null {
  if (account.credential.kind === "provider_config") {
    const providerConfigKey = account.credential.providerConfigKey.trim();
    if (!providerConfigKey) {
      return {
        credentialMetadata: sanitizeHostedExecutionDeviceSyncRuntimeCredentialMetadata(
          account.credential.credentialMetadata,
        ),
        kind: "none",
      };
    }

    const credentialMetadata = sanitizeHostedExecutionDeviceSyncRuntimeCredentialMetadata(
      account.credential.credentialMetadata,
    );
    return {
      kind: "provider_config",
      providerConfigKey,
      credentialMetadata,
    };
  }

  if (account.credential.kind === "none") {
    return {
      credentialMetadata: sanitizeHostedExecutionDeviceSyncRuntimeCredentialMetadata(
        account.credential.credentialMetadata,
      ),
      kind: "none",
    };
  }

  return null;
}

function buildHostedDeviceSyncRuntimeTokenBundleFromAccount(input: {
  account: StoredDeviceSyncAccount;
  codec: ReturnType<typeof createSecretCodec>;
  keyVersion?: string;
  observedTokenVersion: number | null;
}): HostedDeviceSyncRuntimeTokenBundle | null {
  const credential = input.account.credential.kind === "oauth_tokens"
    ? input.account.credential
    : null;

  if (input.account.status === "disconnected" || !credential) {
    return null;
  }

  return {
    accessToken: input.codec.decrypt(
      credential.accessTokenEncrypted,
      buildStoredDeviceSyncTokenCipherOptions(input.account, "device-sync-access-token"),
    ),
    accessTokenExpiresAt: credential.accessTokenExpiresAt ?? null,
    keyVersion: input.keyVersion ?? "local-runtime",
    refreshToken: credential.refreshTokenEncrypted
      ? input.codec.decrypt(
        credential.refreshTokenEncrypted,
        buildStoredDeviceSyncTokenCipherOptions(input.account, "device-sync-refresh-token"),
      )
      : null,
    tokenVersion: input.observedTokenVersion ?? 1,
  } satisfies HostedDeviceSyncRuntimeTokenBundle;
}

function buildAcceptedHostedDeviceSyncRuntimeSnapshotEntry(input: {
  codec: ReturnType<typeof createSecretCodec>;
  entry: HostedDeviceSyncRuntimeConnectionSnapshot;
  stored: StoredDeviceSyncAccount;
}): HostedDeviceSyncRuntimeConnectionSnapshot {
  const baselineCredential = resolveHostedDeviceSyncRuntimeCredentialSnapshot(input.entry);
  const credential = buildHostedDeviceSyncRuntimeCredentialSnapshotFromAccount({
    account: input.stored,
    baselineCredential,
    codec: input.codec,
    keyVersion: baselineCredential.kind === "oauth_tokens"
      ? baselineCredential.tokenBundle.keyVersion
      : "local-runtime",
    observedTokenVersion: input.stored.hostedObservedTokenVersion ?? null,
  });
  const baselineMetadata = shouldUseRawHostedMetadataBaseline({
    entry: input.entry,
    stored: input.stored,
  })
    ? input.entry.connection.metadata
    : input.stored.metadata;

  return {
    connection: {
      accessTokenExpiresAt: input.stored.accessTokenExpiresAt ?? null,
      connectedAt: input.stored.connectedAt,
      createdAt: input.entry.connection.createdAt,
      displayName: input.stored.displayName ?? null,
      externalAccountId: input.stored.externalAccountId,
      id: input.entry.connection.id,
      metadata: { ...baselineMetadata },
      provider: input.stored.provider,
      scopes: [...input.stored.scopes],
      setupExpiresAt: input.stored.setupExpiresAt ?? null,
      setupPhase: input.stored.setupPhase ?? null,
      status: input.stored.status,
      ...(input.stored.hostedObservedUpdatedAt
        ? {
            updatedAt: input.stored.hostedObservedUpdatedAt,
          }
        : {}),
    },
    localState: {
      ...resolveHostedDeviceSyncRuntimeLocalStateSnapshot(input.entry),
    },
    ...(input.entry.sources === undefined ? {} : { sources: input.entry.sources }),
    credential,
  };
}

function shouldUseRawHostedMetadataBaseline(input: {
  entry: HostedDeviceSyncRuntimeConnectionSnapshot;
  stored: StoredDeviceSyncAccount;
}): boolean {
  return mergeHostedDeviceSyncConnectionMetadata({
    hostedMetadata: input.entry.connection.metadata,
    localConnectionStateUnpublished: Boolean(
      input.stored.hostedObservedUpdatedAt
        && input.stored.hostedObservedUpdatedAt === input.entry.connection.updatedAt
        && input.stored.localConnectionRevision !== input.stored.hostedObservedConnectionRevision,
    ),
    localMetadata: input.stored.metadata,
  }).preservedLocalProgress;
}

function buildHostedAccountHydrationInput(input: {
  classifyProviderJob?: HostedAccountHydrationInput["classifyProviderJob"];
  codec: ReturnType<typeof createSecretCodec>;
  entry: HostedDeviceSyncRuntimeConnectionSnapshot;
  existing: StoredDeviceSyncAccount | null;
}): HostedAccountHydrationInput {
  const hostedConnection = input.entry.connection;
  const hostedLocalState = input.entry.localState;
  const hostedCredential = resolveHostedDeviceSyncRuntimeCredentialSnapshot(input.entry);
  const hostedTokenBundle = getHostedDeviceSyncRuntimeOAuthTokenBundle(hostedCredential);
  const hostedTokenVersion = getHostedDeviceSyncRuntimeObservedTokenVersion(hostedCredential);
  const hostedUpdatedAt = hostedConnection.updatedAt ?? null;
  const previousHostedObservedUpdatedAt = input.existing?.hostedObservedUpdatedAt ?? null;
  const previousHostedObservedTokenVersion = input.existing?.hostedObservedTokenVersion ?? null;
  const hostedConnectionStateStale = isStaleHostedObservedUpdatedAt(
    previousHostedObservedUpdatedAt,
    hostedUpdatedAt,
  );
  const hostedConnectionStateReplayed = isReplayedHostedObservedUpdatedAt({
    hostedObservedConnectionRevision: input.existing?.hostedObservedConnectionRevision ?? 0,
    localConnectionRevision: input.existing?.localConnectionRevision ?? 0,
    nextObservedUpdatedAt: hostedUpdatedAt,
    previousObservedUpdatedAt: previousHostedObservedUpdatedAt,
  });
  const hostedTokenStateStale = isStaleHostedObservedTokenVersion(
    previousHostedObservedTokenVersion,
    hostedTokenVersion,
  );
  const hostedTokenStateReplayed = isReplayedHostedObservedTokenVersion({
    hostedObservedTokenRevision: input.existing?.hostedObservedTokenRevision ?? 0,
    localTokenRevision: input.existing?.localTokenRevision ?? 0,
    nextObservedTokenVersion: hostedTokenVersion,
    previousObservedTokenVersion: previousHostedObservedTokenVersion,
  });
  const hostedConnectionEpochChanged = Boolean(
    input.existing
      && !hostedConnectionStateStale
      && !hostedConnectionStateReplayed
      && input.existing.connectedAt !== hostedConnection.connectedAt,
  );
  const shouldClearTokens = hostedCredential.kind === "none"
    && !hostedConnectionStateStale
    && !hostedConnectionStateReplayed
    && !hostedTokenStateStale
    && !hostedTokenStateReplayed;
  const credential = buildHostedAccountHydrationCredential({
    credential: hostedCredential,
    existing: input.existing,
  });
  const nextHostedObservedUpdatedAt = hostedConnectionStateStale || hostedConnectionStateReplayed
    ? previousHostedObservedUpdatedAt
    : hostedUpdatedAt ?? previousHostedObservedUpdatedAt;
  const nextHostedObservedTokenVersion = shouldClearTokens
    ? null
    : (hostedTokenStateStale || hostedTokenStateReplayed)
      ? previousHostedObservedTokenVersion
      : hostedTokenVersion ?? previousHostedObservedTokenVersion;
  const hostedStateAdvanced = didHostedStateAdvance(
    previousHostedObservedUpdatedAt,
    nextHostedObservedUpdatedAt,
  );
  const localConnectionStateUnpublished = Boolean(
    input.existing
      && !hostedConnectionEpochChanged
      && input.existing.localConnectionRevision !== input.existing.hostedObservedConnectionRevision,
  );
  const hydratedMetadata = mergeHostedDeviceSyncConnectionMetadata({
    hostedMetadata: hostedConnection.metadata,
    localConnectionStateUnpublished,
    localMetadata: hostedConnectionEpochChanged ? undefined : input.existing?.metadata,
  });
  const preserveUnpublishedLocalProviderProgress = Boolean(
    input.existing
      && hydratedMetadata.preservedLocalProgress,
  );
  const connection = (hostedConnectionStateStale || hostedConnectionStateReplayed) && input.existing
    ? {
        connectedAt: input.existing.connectedAt,
        displayName: input.existing.displayName ?? null,
        externalAccountId: input.existing.externalAccountId,
        metadata: { ...input.existing.metadata },
        provider: input.existing.provider,
        scopes: [...input.existing.scopes],
        setupExpiresAt: input.existing.setupExpiresAt ?? null,
        setupPhase: input.existing.setupPhase ?? null,
        status: input.existing.status,
        updatedAt: input.existing.updatedAt,
      }
    : {
        connectedAt: hostedConnection.connectedAt,
        displayName: hostedConnection.displayName ?? null,
        externalAccountId: hostedConnection.externalAccountId,
        metadata: hydratedMetadata.metadata,
        provider: hostedConnection.provider,
        scopes: [...hostedConnection.scopes],
        setupExpiresAt: hostedConnection.setupExpiresAt ?? null,
        setupPhase: hostedConnection.setupPhase ?? null,
        status: hostedConnection.status,
        updatedAt: resolveHydratedHostedAccountUpdatedAt({
          connectedAt: hostedConnection.connectedAt,
          existing: input.existing,
          hostedObservedUpdatedAt: nextHostedObservedUpdatedAt,
        }),
      };

  return {
    clearTokens: shouldClearTokens,
    advanceHostedObservedConnectionRevision: !preserveUnpublishedLocalProviderProgress,
    ...(input.classifyProviderJob
      ? { classifyProviderJob: input.classifyProviderJob }
      : {}),
    ...(credential ? { credential } : {}),
    hostedConnectionId: hostedConnection.id,
    hostedObservedTokenVersion: nextHostedObservedTokenVersion,
    hostedObservedUpdatedAt: nextHostedObservedUpdatedAt,
    connection,
    localState: resolveHydratedHostedLocalState({
      existing: input.existing,
      hostedLocalState,
      hostedStateAdvanced,
      preserveUnpublishedLocalProviderProgress,
      status: connection.status,
    }),
    ...(hostedTokenBundle && !hostedTokenStateStale && !hostedTokenStateReplayed
      ? {
          tokens: {
            accessToken: hostedTokenBundle.accessToken,
            accessTokenEncrypted: input.codec.encrypt(
              hostedTokenBundle.accessToken,
              buildStoredDeviceSyncTokenCipherOptions(hostedConnection, "device-sync-access-token"),
            ),
            accessTokenExpiresAt: hostedTokenBundle.accessTokenExpiresAt ?? undefined,
            refreshToken: hostedTokenBundle.refreshToken ?? undefined,
            refreshTokenEncrypted: hostedTokenBundle.refreshToken
              ? input.codec.encrypt(
                hostedTokenBundle.refreshToken,
                buildStoredDeviceSyncTokenCipherOptions(hostedConnection, "device-sync-refresh-token"),
              )
              : null,
          },
        }
      : {}),
  };
}

function buildHostedAccountHydrationCredential(input: {
  existing: StoredDeviceSyncAccount | null;
  credential: HostedDeviceSyncRuntimeCredentialSnapshot;
}): HostedAccountHydrationInput["credential"] {
  if (input.credential.kind === "oauth_tokens_redacted") {
    if (input.existing) {
      return undefined;
    }

    return {
      credentialMetadata: sanitizeHostedExecutionDeviceSyncRuntimeCredentialMetadata(
        input.credential.credentialMetadata,
      ),
      kind: "none",
    };
  }

  if (input.credential.kind === "provider_config") {
    const credentialMetadata = sanitizeHostedExecutionDeviceSyncRuntimeCredentialMetadata(
      input.credential.credentialMetadata,
    );
    return {
      kind: "provider_config",
      providerConfigKey: input.credential.providerConfigKey,
      credentialMetadata,
    };
  }

  if (input.credential.kind === "none") {
    return {
      credentialMetadata: sanitizeHostedExecutionDeviceSyncRuntimeCredentialMetadata(
        input.credential.credentialMetadata,
      ),
      kind: "none",
    };
  }

  return undefined;
}

function resolveHostedDeviceSyncRuntimeCredentialSnapshot(
  entry: HostedDeviceSyncRuntimeConnectionSnapshot,
): HostedDeviceSyncRuntimeCredentialSnapshot {
  return cloneHostedDeviceSyncRuntimeCredentialSnapshot(entry.credential);
}

function getHostedDeviceSyncRuntimeOAuthTokenBundle(
  credential: HostedDeviceSyncRuntimeCredentialSnapshot,
): HostedDeviceSyncRuntimeTokenBundle | null {
  return credential.kind === "oauth_tokens"
    ? credential.tokenBundle
    : null;
}

function getHostedDeviceSyncRuntimeObservedTokenVersion(
  credential: HostedDeviceSyncRuntimeCredentialSnapshot,
): number | null {
  if (credential.kind === "oauth_tokens") {
    return credential.tokenBundle.tokenVersion;
  }

  if (credential.kind === "oauth_tokens_redacted") {
    return credential.tokenVersion;
  }

  return null;
}

function cloneHostedDeviceSyncRuntimeCredentialSnapshot(
  credential: HostedDeviceSyncRuntimeCredentialSnapshot,
): HostedDeviceSyncRuntimeCredentialSnapshot {
  switch (credential.kind) {
    case "oauth_tokens":
      return {
        kind: "oauth_tokens",
        tokenBundle: cloneHostedDeviceSyncRuntimeTokenBundle(credential.tokenBundle),
      };
    case "oauth_tokens_redacted":
      return {
        credentialMetadata: sanitizeHostedExecutionDeviceSyncRuntimeCredentialMetadata(
          credential.credentialMetadata,
        ),
        kind: "oauth_tokens_redacted",
        tokenVersion: credential.tokenVersion,
      };
    case "provider_config": {
      const credentialMetadata = sanitizeHostedExecutionDeviceSyncRuntimeCredentialMetadata(
        credential.credentialMetadata,
      );
      return {
        kind: "provider_config",
        providerConfigKey: credential.providerConfigKey,
        credentialMetadata,
      };
    }
    case "none":
      return {
        credentialMetadata: sanitizeHostedExecutionDeviceSyncRuntimeCredentialMetadata(
          credential.credentialMetadata,
        ),
        kind: "none",
      };
  }
}

function cloneHostedDeviceSyncRuntimeCredentialUpdate(
  credential: HostedDeviceSyncRuntimeWritableCredentialSnapshot | HostedDeviceSyncRuntimeCredentialUpdate,
): HostedDeviceSyncRuntimeCredentialUpdate {
  if (credential.kind === "oauth_tokens" && "clearTokens" in credential) {
    return {
      clearTokens: true,
      kind: "oauth_tokens",
    };
  }

  switch (credential.kind) {
    case "oauth_tokens":
      return {
        kind: "oauth_tokens",
        tokenBundle: cloneHostedDeviceSyncRuntimeTokenBundle(credential.tokenBundle),
      };
    case "provider_config":
      return {
        credentialMetadata: sanitizeHostedExecutionDeviceSyncRuntimeCredentialMetadata(
          credential.credentialMetadata,
        ),
        kind: "provider_config",
        providerConfigKey: credential.providerConfigKey,
      };
    case "none":
      return {
        credentialMetadata: sanitizeHostedExecutionDeviceSyncRuntimeCredentialMetadata(
          credential.credentialMetadata,
        ),
        kind: "none",
      };
  }
}

function cloneHostedDeviceSyncRuntimeTokenBundle(
  tokenBundle: HostedDeviceSyncRuntimeTokenBundle,
): HostedDeviceSyncRuntimeTokenBundle {
  return {
    accessToken: tokenBundle.accessToken,
    accessTokenExpiresAt: tokenBundle.accessTokenExpiresAt,
    keyVersion: tokenBundle.keyVersion,
    refreshToken: tokenBundle.refreshToken,
    tokenVersion: tokenBundle.tokenVersion,
  };
}

function equalJsonRecords(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function assignErrorFieldUpdate(
  update: HostedDeviceSyncRuntimeConnectionUpdate,
  account: StoredDeviceSyncAccount,
  baselineLocalState: HostedDeviceSyncRuntimeLocalStateSnapshot | null,
): void {
  const localLastErrorCode = account.lastErrorCode ?? null;
  const localLastErrorMessage = account.lastErrorMessage ?? null;
  const baselineLastErrorCode = baselineLocalState?.lastErrorCode ?? null;
  const baselineLastErrorMessage = baselineLocalState?.lastErrorMessage ?? null;

  if (
    localLastErrorCode === null
    && localLastErrorMessage === null
    && (baselineLastErrorCode !== null || baselineLastErrorMessage !== null)
  ) {
    update.localState = {
      ...(update.localState ?? {}),
      clearError: true,
    };

    if ((baselineLocalState?.lastSyncErrorAt ?? null) !== null) {
      update.localState = {
        ...(update.localState ?? {}),
        lastSyncErrorAt: null,
      };
    }

    return;
  }

  if (localLastErrorCode !== baselineLastErrorCode) {
    update.localState = {
      ...(update.localState ?? {}),
      lastErrorCode: localLastErrorCode,
    };
  }

  if (localLastErrorMessage !== baselineLastErrorMessage) {
    update.localState = {
      ...(update.localState ?? {}),
      lastErrorMessage: localLastErrorMessage,
    };
  }
}

function resolveHostedDeviceSyncRuntimeLocalStateSnapshot(
  entry: HostedDeviceSyncRuntimeConnectionSnapshot,
): HostedDeviceSyncRuntimeLocalStateSnapshot {
  return entry.localState;
}

function resolveHydratedHostedLocalState(input: {
  existing: StoredDeviceSyncAccount | null;
  hostedLocalState: HostedDeviceSyncRuntimeLocalStateSnapshot;
  hostedStateAdvanced: boolean;
  preserveUnpublishedLocalProviderProgress: boolean;
  status: StoredDeviceSyncAccount["status"];
}): {
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastSyncCompletedAt: string | null;
  lastSyncErrorAt: string | null;
  lastSyncStartedAt: string | null;
  lastWebhookAt: string | null;
  nextReconcileAt: string | null;
} {
  const errorState = resolveHydratedHostedLocalErrorState(input);

  return {
    lastErrorCode: errorState.lastErrorCode,
    lastErrorMessage: errorState.lastErrorMessage,
    lastSyncCompletedAt: latestIsoTimestamp(
      input.existing?.lastSyncCompletedAt ?? null,
      input.hostedLocalState.lastSyncCompletedAt ?? null,
    ),
    lastSyncErrorAt: errorState.lastSyncErrorAt,
    lastSyncStartedAt: latestIsoTimestamp(
      input.existing?.lastSyncStartedAt ?? null,
      input.hostedLocalState.lastSyncStartedAt ?? null,
    ),
    lastWebhookAt: latestIsoTimestamp(
      input.existing?.lastWebhookAt ?? null,
      input.hostedLocalState.lastWebhookAt ?? null,
    ),
    nextReconcileAt: resolveHydratedNextReconcileAt(input),
  };
}

function resolveHydratedHostedLocalErrorState(input: {
  existing: StoredDeviceSyncAccount | null;
  hostedLocalState: HostedDeviceSyncRuntimeLocalStateSnapshot;
}): {
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastSyncErrorAt: string | null;
} {
  const localErrorAt = input.existing?.lastSyncErrorAt ?? null;
  const hostedErrorAt = input.hostedLocalState.lastSyncErrorAt ?? null;

  if (hostedErrorAt) {
    const latestErrorAt = latestIsoTimestamp(localErrorAt, hostedErrorAt);

    if (latestErrorAt === hostedErrorAt) {
      return {
        lastErrorCode: input.hostedLocalState.lastErrorCode ?? null,
        lastErrorMessage: input.hostedLocalState.lastErrorMessage ?? null,
        lastSyncErrorAt: hostedErrorAt,
      };
    }
  }

  const hostedClearedError = input.hostedLocalState.lastErrorCode === null
    && input.hostedLocalState.lastErrorMessage === null
    && hostedErrorAt === null;

  if (hostedClearedError) {
    if (!localErrorAt) {
      return {
        lastErrorCode: null,
        lastErrorMessage: null,
        lastSyncErrorAt: null,
      };
    }

    const hostedCompletedAtMs = input.hostedLocalState.lastSyncCompletedAt
      ? parseIsoMs(input.hostedLocalState.lastSyncCompletedAt)
      : null;
    const localErrorAtMs = parseIsoMs(localErrorAt);

    if (hostedCompletedAtMs !== null && localErrorAtMs !== null && hostedCompletedAtMs > localErrorAtMs) {
      return {
        lastErrorCode: null,
        lastErrorMessage: null,
        lastSyncErrorAt: null,
      };
    }
  }

  return {
    lastErrorCode: input.existing?.lastErrorCode ?? null,
    lastErrorMessage: input.existing?.lastErrorMessage ?? null,
    lastSyncErrorAt: localErrorAt,
  };
}

function latestIsoTimestamp(left: string | null, right: string | null): string | null {
  if (!left) {
    return right;
  }

  if (!right) {
    return left;
  }

  const leftMs = parseIsoMs(left);
  const rightMs = parseIsoMs(right);

  if (leftMs === null) {
    return right;
  }

  if (rightMs === null) {
    return left;
  }

  return leftMs >= rightMs ? left : right;
}

function earliestIsoTimestamp(left: string | null, right: string | null): string | null {
  if (!left) {
    return right;
  }

  if (!right) {
    return left;
  }

  const leftMs = parseIsoMs(left);
  const rightMs = parseIsoMs(right);

  if (leftMs === null) {
    return right;
  }

  if (rightMs === null) {
    return left;
  }

  return leftMs <= rightMs ? left : right;
}

function didHostedStateAdvance(
  previousObservedUpdatedAt: string | null,
  nextObservedUpdatedAt: string | null,
): boolean {
  return Boolean(
    nextObservedUpdatedAt
      && nextObservedUpdatedAt !== previousObservedUpdatedAt
      && latestIsoTimestamp(previousObservedUpdatedAt, nextObservedUpdatedAt) === nextObservedUpdatedAt,
  );
}

function isStaleHostedObservedUpdatedAt(
  previousObservedUpdatedAt: string | null,
  nextObservedUpdatedAt: string | null,
): boolean {
  if (
    !previousObservedUpdatedAt
    || !nextObservedUpdatedAt
    || previousObservedUpdatedAt === nextObservedUpdatedAt
  ) {
    return false;
  }

  const previousObservedUpdatedAtMs = parseIsoMs(previousObservedUpdatedAt);
  const nextObservedUpdatedAtMs = parseIsoMs(nextObservedUpdatedAt);

  return previousObservedUpdatedAtMs !== null
    && nextObservedUpdatedAtMs !== null
    && nextObservedUpdatedAtMs < previousObservedUpdatedAtMs;
}

function isReplayedHostedObservedUpdatedAt(input: {
  hostedObservedConnectionRevision: number;
  localConnectionRevision: number;
  nextObservedUpdatedAt: string | null;
  previousObservedUpdatedAt: string | null;
}): boolean {
  return Boolean(
    input.previousObservedUpdatedAt
      && input.nextObservedUpdatedAt
      && input.previousObservedUpdatedAt === input.nextObservedUpdatedAt
      && input.localConnectionRevision !== input.hostedObservedConnectionRevision,
  );
}

function isStaleHostedObservedTokenVersion(
  previousObservedTokenVersion: number | null,
  nextObservedTokenVersion: number | null,
): boolean {
  return typeof previousObservedTokenVersion === "number"
    && typeof nextObservedTokenVersion === "number"
    && nextObservedTokenVersion < previousObservedTokenVersion;
}

function isReplayedHostedObservedTokenVersion(input: {
  hostedObservedTokenRevision: number;
  localTokenRevision: number;
  nextObservedTokenVersion: number | null;
  previousObservedTokenVersion: number | null;
}): boolean {
  return typeof input.previousObservedTokenVersion === "number"
    && typeof input.nextObservedTokenVersion === "number"
    && input.previousObservedTokenVersion === input.nextObservedTokenVersion
    && input.localTokenRevision !== input.hostedObservedTokenRevision;
}

function resolveHydratedHostedAccountUpdatedAt(input: {
  connectedAt: string;
  existing: StoredDeviceSyncAccount | null;
  hostedObservedUpdatedAt: string | null;
}): string {
  return input.hostedObservedUpdatedAt ?? input.existing?.updatedAt ?? input.connectedAt;
}

function resolveHydratedNextReconcileAt(input: {
  existing: StoredDeviceSyncAccount | null;
  hostedLocalState: HostedDeviceSyncRuntimeLocalStateSnapshot;
  hostedStateAdvanced: boolean;
  preserveUnpublishedLocalProviderProgress: boolean;
  status: StoredDeviceSyncAccount["status"];
}): string | null {
  if (input.status === "disconnected" || input.status === "reauthorization_required") {
    return null;
  }

  const localNextReconcileAt = input.existing?.nextReconcileAt ?? null;
  const hostedNextReconcileAt = input.hostedLocalState.nextReconcileAt ?? null;

  if (!input.existing) {
    return hostedNextReconcileAt;
  }

  if (input.preserveUnpublishedLocalProviderProgress && localNextReconcileAt) {
    return earliestIsoTimestamp(localNextReconcileAt, hostedNextReconcileAt);
  }

  if (input.hostedStateAdvanced) {
    return hostedNextReconcileAt;
  }

  return latestIsoTimestamp(localNextReconcileAt, hostedNextReconcileAt);
}

function parseIsoMs(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function resolveHostedWakeNextReconcileAt(
  existingValue: string | null,
  hintedValue: string | null | undefined,
): string | null {
  if (!hintedValue || hintedValue === existingValue) {
    return null;
  }

  return latestIsoTimestamp(existingValue, hintedValue) === hintedValue
    ? hintedValue
    : null;
}

function assignCanonicalNextReconcileAtUpdate(
  update: HostedDeviceSyncRuntimeConnectionUpdate,
  input: {
    account: Pick<StoredDeviceSyncAccount, "nextReconcileAt" | "status">;
    baseline: HostedDeviceSyncRuntimeLocalStateSnapshot | null;
    deferToBaseline: boolean;
    checkpointedNextReconcileAt?: string | null;
  },
): void {
  const baselineValue = input.baseline?.nextReconcileAt ?? null;
  // A retained wake already checkpointed the preceding pass's provider cadence.
  // Future history jobs must not hold that proven progress at an old Web date.
  // Never publish this pass's later cadence or bypass an earlier local due time.
  const checkpointedNextReconcileAt = input.account.status === "active"
    && input.account.nextReconcileAt && input.checkpointedNextReconcileAt
    ? earliestIsoTimestamp(input.account.nextReconcileAt, input.checkpointedNextReconcileAt)
    : null;
  const nextReconcileAt = input.deferToBaseline
    ? resolveHostedWakeNextReconcileAt(baselineValue, checkpointedNextReconcileAt) ?? baselineValue
    : input.account.nextReconcileAt ?? null;

  if (
    (input.account.status === "reauthorization_required"
      || input.account.status === "disconnected")
    && nextReconcileAt === null
    && baselineValue !== null
  ) {
    update.localState = {
      ...(update.localState ?? {}),
      nextReconcileAt: null,
    } satisfies HostedDeviceSyncRuntimeLocalStateUpdate;
    return;
  }

  if (!nextReconcileAt || nextReconcileAt === baselineValue) {
    return;
  }

  // Canonical publication derives only from the provider-owned account. The
  // completion fence may retain the already observed Web baseline until its
  // exact work has been checkpointed; runner-local wake clocks never enter
  // this boundary.
  update.localState = {
    ...(update.localState ?? {}),
    nextReconcileAt,
  } satisfies HostedDeviceSyncRuntimeLocalStateUpdate;
}

function assignMonotonicTimestampUpdate(
  update: HostedDeviceSyncRuntimeConnectionUpdate,
  key: "lastWebhookAt" | "lastSyncStartedAt" | "lastSyncCompletedAt" | "lastSyncErrorAt",
  localValue: string | null,
  baselineValue: string | null,
): void {
  if (!localValue) {
    return;
  }

  if (baselineValue && Date.parse(localValue) <= Date.parse(baselineValue)) {
    return;
  }

  update.localState = {
    ...(update.localState ?? {}),
    [key]: localValue,
  } satisfies HostedDeviceSyncRuntimeLocalStateUpdate;
}

function hostedJobHintToDeviceSyncJobInput(
  hint: HostedExecutionDeviceSyncJobHint,
  fallbackAvailableAt: string,
): DeviceSyncJobInput & { attempts: number } {
  const attempts = hint.attempts ?? 0;
  return {
    attempts,
    availableAt: hint.availableAt ?? fallbackAvailableAt,
    kind: hint.kind,
    // The wire keeps its legacy remaining-budget meaning; SQLite owns a total ceiling.
    maxAttempts: attempts + (hint.maxAttempts ?? DEFAULT_DEVICE_SYNC_JOB_MAX_ATTEMPTS),
    payload: { ...hint.payload },
    priority: hint.priority ?? 0,
  };
}

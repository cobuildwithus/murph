import type { CooperativeJsonStringifyOptions } from "./json.ts";
import type { VaultReadModel } from "../read-model.ts";
import {
  buildWearableAssistantSummaryFromBundle,
  buildWearableSummaryBundleFromDataset,
  summarizeWearableSourceHealthFromBundle,
  type WearableAssistantSummary,
  type WearableSourceHealthSummary,
} from "../wearables.ts";
import { SOURCE_HEALTH_LIMIT, type BrowserVaultAssistantSummary, type BrowserVaultSourceHealthRow } from "./shared.ts";
import { collectWearableDataset } from "../wearables/candidates.ts";
import type { WearableDataset } from "../wearables/types.ts";

async function projectBrowserWearableInputs(dataset: WearableDataset, checkpoint?: () => Promise<void>) {
  const bundle = buildWearableSummaryBundleFromDataset(dataset);
  const sourceHealthRows = summarizeWearableSourceHealthFromBundle(bundle, { limit: SOURCE_HEALTH_LIMIT }).map(projectSourceHealthRow);
  if (checkpoint) await checkpoint();
  return {
    activitySessionCandidates: dataset.activitySessionCandidates,
    assistantSummary: projectWearableAssistantSummary(buildWearableAssistantSummaryFromBundle(bundle)),
    sleepWindows: dataset.sleepWindows,
    sourceHealthRows,
  };
}

type BrowserWearableInputs = Awaited<ReturnType<typeof projectBrowserWearableInputs>>;

export interface BrowserReplicaSourceProjection {
  hashJson: (value: unknown, options: CooperativeJsonStringifyOptions) => Promise<string>;
  wearableInputs?: (visible: VaultReadModel) => BrowserWearableInputs | undefined;
}

// The hosted caller passes just the mutable vault and metric points across the
// two calls. Keep this one-build handoff private and consume it before projecting.
const sources = new WeakMap<VaultReadModel, BrowserReplicaSourceProjection>();

export function setBrowserReplicaSourceProjection(vault: VaultReadModel, projection: BrowserReplicaSourceProjection): void {
  sources.set(vault, projection);
}

export function takeBrowserReplicaSourceProjection(vault: VaultReadModel): BrowserReplicaSourceProjection | undefined {
  const projection = sources.get(vault);
  sources.delete(vault);
  return projection;
}

export async function prepareSourceWearableInputs(
  vault: VaultReadModel, dataset: WearableDataset, fingerprint: (vault: VaultReadModel) => string,
): Promise<BrowserReplicaSourceProjection["wearableInputs"]> {
  try {
    const original = fingerprint(vault);
    const inputs = await projectBrowserWearableInputs(dataset);
    return visible => fingerprint(visible) === original ? inputs : undefined;
  } catch {
    // Source-only callers require only metric points. The replica builder will
    // run its own derivation and propagate errors at the usual boundary.
    return undefined;
  }
}

export async function readBrowserWearableInputs(
  visible: VaultReadModel, checkpoint: () => Promise<void>, prepared?: BrowserReplicaSourceProjection["wearableInputs"],
): Promise<BrowserWearableInputs> {
  let inputs: BrowserWearableInputs | undefined;
  try {
    inputs = prepared?.(visible);
  } catch {
    // A caller can replace canonical JSON with a non-serializable value.
  }
  if (inputs) {
    await checkpoint();
    return inputs;
  }
  return projectBrowserWearableInputs(collectWearableDataset(visible, {}), checkpoint);
}

function projectWearableAssistantSummary(summary: WearableAssistantSummary): BrowserVaultAssistantSummary {
  return {
    highlights: summary.highlights.slice(),
    latestDate: summary.latestDate,
  };
}

function projectSourceHealthRow(summary: WearableSourceHealthSummary): BrowserVaultSourceHealthRow {
  return {
    activityDays: summary.activityDays,
    bodyStateDays: summary.bodyStateDays,
    conflictCount: summary.conflictCount,
    firstDate: null,
    lastDate: summary.lastDate,
    latestRecordedAt: summary.lastDate,
    provider: summary.provider,
    providerDisplayName: summary.providerDisplayName,
    recoveryDays: summary.recoveryDays,
    selectedMetrics: summary.selectedMetrics,
    sleepNights: summary.sleepNights,
    stalenessVsNewestDays: summary.stalenessVsNewestDays,
  };
}

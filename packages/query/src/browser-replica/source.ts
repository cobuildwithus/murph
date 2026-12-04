import { createHash } from "node:crypto";
import { serialize } from "node:v8";

import type { MetricPoint } from "../metrics/index.ts";
import { buildMetricProjection } from "../metrics/projection.ts";
import { isDefaultProjectedQueryEntity } from "../query-visibility.ts";
import { createVaultReadModel, type VaultReadModel } from "../read-model.ts";
import { readVaultSourceStrict } from "../vault-source.ts";
import { collectWearableDataset } from "../wearables/candidates.ts";
import { writeJsonCooperatively, type CooperativeJsonStringifyOptions } from "./json.ts";
import { prepareSourceWearableInputs, setBrowserReplicaSourceProjection } from "./source-projection.ts";

export interface BrowserVaultReplicaSource {
  metricPoints: MetricPoint[];
  vault: VaultReadModel;
}

export type BrowserVaultReplicaSourceStep =
  | "canonical_source_read"
  | "read_model_construction"
  | "metric_projection"
  | "default_entity_projection";

export async function readBrowserVaultReplicaSource(
  vaultRoot: string,
  options: {
    // Synchronous, best-effort operation boundaries; null marks completion.
    onSourceStep?: (step: BrowserVaultReplicaSourceStep | null) => void;
    signal?: AbortSignal;
  } = {},
): Promise<BrowserVaultReplicaSource> {
  const observe = (step: BrowserVaultReplicaSourceStep | null): void => {
    try {
      options.onSourceStep?.(step);
    } catch {
      // Optional diagnostics must not change source reads or cancellation.
    }
  };
  options.signal?.throwIfAborted();
  observe("canonical_source_read");
  const vault = await readVaultSourceStrict(vaultRoot, options).then(snapshot => {
    observe(null);
    options.signal?.throwIfAborted();
    observe("read_model_construction");
    // Strict reading still validates audits. Neither metric extraction nor the
    // wearable collector consumes them, and the default projection omits them.
    return createVaultReadModel({
      entities: snapshot.entities.filter(entity => entity.family !== "audit"),
      metadata: snapshot.metadata,
      vaultRoot,
    });
  });
  observe(null);
  await yieldToBrowserVaultSourceCancellation(options.signal);
  observe("metric_projection");
  const dataset = collectWearableDataset(vault, {});
  const { metricPoints } = buildMetricProjection(vault, { wearableDataset: dataset });
  observe(null);
  await yieldToBrowserVaultSourceCancellation(options.signal);
  observe("default_entity_projection");
  // Hidden events and samples can change wearable selection, including Apple
  // Health stream shadowing. Reuse only when their inputs were all visible.
  const visible = vault.entities.filter(isDefaultProjectedQueryEntity);
  const sameInputs = visible.length === vault.entities.length;
  if (!sameInputs) vault.entities = visible;
  setBrowserReplicaSourceProjection(vault, {
    hashJson: hashSourceJson,
    wearableInputs: sameInputs ? await prepareSourceWearableInputs(vault, dataset, fingerprintWearableInputs) : undefined,
  });
  observe(null);
  return { metricPoints, vault };
}

export async function readBrowserVaultReplicaVault(
  vaultRoot: string,
  options: { signal?: AbortSignal } = {},
): Promise<VaultReadModel> {
  options.signal?.throwIfAborted();
  const snapshot = await readVaultSourceStrict(vaultRoot, options);
  options.signal?.throwIfAborted();
  return createVaultReadModel({
    entities: snapshot.entities.filter(isDefaultProjectedQueryEntity),
    metadata: snapshot.metadata,
    vaultRoot,
  });
}

// The public read model is mutable, including nested canonical JSON. Validate
// the actual ordered inputs before reusing work across the two public calls.
// Small batches bound native serialization buffers and retain record order.
function fingerprintWearableInputs(vault: VaultReadModel): string {
  const hash = createHash("sha256");
  for (const records of [vault.events, vault.samples]) {
    for (let index = 0; index < records.length; index += 64) {
      hash.update(serialize(records.slice(index, index + 64)));
    }
  }
  return hash.digest("hex");
}

async function hashSourceJson(value: unknown, options: CooperativeJsonStringifyOptions): Promise<string> {
  const hash = createHash("sha256");
  await writeJsonCooperatively(value, options, chunk => { hash.update(chunk); });
  return hash.digest("hex");
}

async function yieldToBrowserVaultSourceCancellation(
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    return;
  }
  signal.throwIfAborted();
  await new Promise<void>((resolve) => setImmediate(resolve));
  signal.throwIfAborted();
}

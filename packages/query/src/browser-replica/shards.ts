import { ContractValidationError } from "@murphai/contracts/validation-error";
import {
  BROWSER_VAULT_REPLICA_SCHEMA,
  type BrowserVaultCoreReplica,
  type BrowserVaultEntity,
  type BrowserVaultLabsReplica,
  type BrowserVaultMetricsIndexReplica,
  type BrowserVaultMetricsReplica,
  type BrowserVaultMetricRow,
  type BrowserVaultReplica,
  type BrowserVaultSearchRow,
} from "./shared.ts";
import {
  BROWSER_VAULT_METRIC_BUCKET_IDS,
  canonicalizeBrowserVaultMetricKey,
  getBrowserVaultMetricBucketId,
  type BrowserVaultMetricBucketId,
} from "./metric-buckets.ts";
import { BROWSER_VAULT_METRIC_ROW_SCHEMA } from "./metric-points.ts";
import { projectBrowserVaultSearchRow } from "./search-row.ts";

export const BROWSER_VAULT_REPLICA_SHARD_SET_SCHEMA = "murph.browser-vault-replica.shards.v2";
export const BROWSER_VAULT_CORE_SHARD_SCHEMA = "murph.browser-vault-replica.core.v1";
export const BROWSER_VAULT_METRICS_SHARD_SCHEMA = "murph.browser-vault-replica.metrics-index.v1";
export const BROWSER_VAULT_METRIC_BUCKET_SHARD_SCHEMA = "murph.browser-vault-replica.metric-bucket.v1";
export const BROWSER_VAULT_LABS_SHARD_SCHEMA = "murph.browser-vault-replica.labs.v1";

export type BrowserVaultReplicaShardKind = "core" | "metrics" | "labs";

export interface BrowserVaultReplicaShardIdentity {
  dataVersion: string;
  generatedAt: string;
  /** Absent only when a legacy monolith is split for compatibility. */
  generation?: number;
  /** Highest system-mailbox laneSeq guaranteed reflected for member actions in this replica. */
  memberActionsThrough?: string;
  replicaSchema: typeof BROWSER_VAULT_REPLICA_SCHEMA;
  sourceBundleHash: string;
}

export interface BrowserVaultCoreShard extends Pick<
  BrowserVaultReplica,
  | "demographics"
  | "displayName"
  | "assistantSummary"
  | "entities"
  | "journal"
  | "meals"
  | "policy"
  | "sleepTimingProviders"
  | "sleepTiming"
  | "detailedWorkouts"
  | "strengthSessions"
  | "activitySessions"
  | "runs"
  | "timelineRows"
  | "weeklySampleSummaries"
> {
  /**
   * Always empty. Web builds from before experiment run cards were removed
   * still require this core-shard array; drop it once they cannot be served.
   */
  experimentRunCards: [];
  hasLabBiomarkers: NonNullable<BrowserVaultReplica["hasLabBiomarkers"]>;
  identity: BrowserVaultReplicaShardIdentity;
  schema: typeof BROWSER_VAULT_CORE_SHARD_SCHEMA;
}

export interface BrowserVaultMetricDirectoryEntry {
  bucketId: BrowserVaultMetricBucketId;
  metricKey: string;
  rowCount: number;
}

export type BrowserVaultMetricBucketRow = Omit<BrowserVaultMetricRow, "metricKey" | "rowSchema">;

export interface BrowserVaultMetricBucketSeries {
  metricKey: string;
  rows: BrowserVaultMetricBucketRow[];
}

export interface BrowserVaultMetricBucketShard {
  bucketId: BrowserVaultMetricBucketId;
  identity: BrowserVaultReplicaShardIdentity;
  schema: typeof BROWSER_VAULT_METRIC_BUCKET_SHARD_SCHEMA;
  series: BrowserVaultMetricBucketSeries[];
}

export type BrowserVaultMetricBucketShards = Record<
  BrowserVaultMetricBucketId,
  BrowserVaultMetricBucketShard
>;

export interface BrowserVaultMetricsShard extends Pick<
  BrowserVaultReplica,
  | "metricGoalProgressRows"
  | "metricSelectionRows"
  | "sourceHealthRows"
> {
  experimentOutcomes: NonNullable<BrowserVaultReplica["experimentOutcomes"]>;
  identity: BrowserVaultReplicaShardIdentity;
  metricDirectory: BrowserVaultMetricDirectoryEntry[];
  metricRowCount: number;
  schema: typeof BROWSER_VAULT_METRICS_SHARD_SCHEMA;
}

export type BrowserVaultMetricsIndexShard = BrowserVaultMetricsShard;

export interface BrowserVaultLabsShard extends Pick<BrowserVaultReplica, "labResultRows" | "medicalSummary"> {
  identity: BrowserVaultReplicaShardIdentity;
  schema: typeof BROWSER_VAULT_LABS_SHARD_SCHEMA;
}

export interface BrowserVaultReplicaShardSet {
  core: BrowserVaultCoreShard;
  labs: BrowserVaultLabsShard;
  metricBuckets: BrowserVaultMetricBucketShards;
  metrics: BrowserVaultMetricsShard;
  schema: typeof BROWSER_VAULT_REPLICA_SHARD_SET_SCHEMA;
}

export interface BrowserVaultReplicaShardSelection {
  core: BrowserVaultCoreShard;
  labs?: BrowserVaultLabsShard;
  metricBuckets?: Partial<Record<BrowserVaultMetricBucketId, BrowserVaultMetricBucketShard>>;
  metrics?: BrowserVaultMetricsShard;
}

export type BrowserVaultReplicaPayload = BrowserVaultReplica | BrowserVaultReplicaShardSet;

const verifiedMetricBuckets = new WeakSet<BrowserVaultMetricBucketShard>();

export async function splitBrowserVaultReplica(
  replica: BrowserVaultReplica,
): Promise<BrowserVaultReplicaShardSet> {
  const identity = createShardIdentity(replica);
  const grouped = new Map<string, BrowserVaultMetricRow[]>();
  for (const row of replica.metricRows) {
    const rows = grouped.get(row.metricKey);
    if (rows) rows.push(row);
    else grouped.set(row.metricKey, [row]);
  }

  const bucketIds = await Promise.all(
    [...grouped.keys()].map((metricKey) => getBrowserVaultMetricBucketId(metricKey)),
  );
  const emptyBuckets: Partial<Record<BrowserVaultMetricBucketId, BrowserVaultMetricBucketShard>> = {};
  for (const bucketId of BROWSER_VAULT_METRIC_BUCKET_IDS) {
    const bucket: BrowserVaultMetricBucketShard = {
      bucketId,
      identity,
      schema: BROWSER_VAULT_METRIC_BUCKET_SHARD_SCHEMA,
      series: [],
    };
    emptyBuckets[bucketId] = bucket;
    verifiedMetricBuckets.add(bucket);
  }
  if (!hasAllBrowserVaultMetricBuckets(emptyBuckets)) {
    throw new TypeError("Browser vault metric bucket builder did not create every fixed bucket.");
  }
  const metricDirectory: BrowserVaultMetricDirectoryEntry[] = [];

  [...grouped.entries()].forEach(([metricKey, rows], index) => {
    const bucketId = bucketIds[index]!;
    metricDirectory.push({ bucketId, metricKey, rowCount: rows.length });
    emptyBuckets[bucketId].series.push({
      metricKey,
      rows: rows.map(toMetricBucketRow),
    });
  });
  for (const bucket of Object.values(emptyBuckets)) {
    bucket.series.sort((left, right) => left.metricKey.localeCompare(right.metricKey));
  }
  metricDirectory.sort((left, right) => left.metricKey.localeCompare(right.metricKey));

  return {
    core: {
      assistantSummary: replica.assistantSummary,
      entities: replica.entities,
      experimentRunCards: [],
      hasLabBiomarkers: replica.hasLabBiomarkers ?? false,
      identity,
      ...(replica.journal === undefined ? {} : { journal: replica.journal }),
      ...(replica.demographics === undefined ? {} : { demographics: replica.demographics }),
      ...(replica.displayName === undefined ? {} : { displayName: replica.displayName }),
      ...(replica.meals === undefined ? {} : { meals: replica.meals }),
      ...(replica.sleepTimingProviders === undefined ? {} : { sleepTimingProviders: replica.sleepTimingProviders }),
      ...(replica.sleepTiming === undefined ? {} : { sleepTiming: replica.sleepTiming }),
      ...(replica.detailedWorkouts === undefined ? {} : { detailedWorkouts: replica.detailedWorkouts }),
      ...(replica.strengthSessions === undefined ? {} : { strengthSessions: replica.strengthSessions }),
      ...(replica.activitySessions === undefined ? {} : { activitySessions: replica.activitySessions }),
      ...(replica.runs === undefined ? {} : { runs: replica.runs }),
      policy: replica.policy,
      schema: BROWSER_VAULT_CORE_SHARD_SCHEMA,
      timelineRows: replica.timelineRows,
      weeklySampleSummaries: replica.weeklySampleSummaries,
    },
    labs: { identity, ...(replica.medicalSummary && { medicalSummary: replica.medicalSummary }), labResultRows: replica.labResultRows, schema: BROWSER_VAULT_LABS_SHARD_SCHEMA },
    metricBuckets: emptyBuckets,
    metrics: {
      experimentOutcomes: replica.experimentOutcomes ?? [],
      identity,
      metricDirectory,
      metricGoalProgressRows: replica.metricGoalProgressRows,
      metricRowCount: replica.metricRows.length,
      metricSelectionRows: replica.metricSelectionRows,
      schema: BROWSER_VAULT_METRICS_SHARD_SCHEMA,
      sourceHealthRows: replica.sourceHealthRows,
    },
    schema: BROWSER_VAULT_REPLICA_SHARD_SET_SCHEMA,
  };
}

export function assembleBrowserVaultReplicaShards(shards: BrowserVaultReplicaShardSet): BrowserVaultReplica {
  requireSchema(shards.schema, BROWSER_VAULT_REPLICA_SHARD_SET_SCHEMA, "Browser vault replica shard set.schema");
  const metricsFields = assembleBrowserVaultMetricsReplicaFields(shards.core, shards.metrics, shards.metricBuckets);
  requireSchema(shards.labs.schema, BROWSER_VAULT_LABS_SHARD_SCHEMA, "Browser vault labs shard.schema");
  requireMatchingIdentity(shards.core.identity, shards.labs.identity, "labs");
  return attachLazySearchRows({ ...metricsFields, ...(shards.labs.medicalSummary && { medicalSummary: shards.labs.medicalSummary }), labResultRows: shards.labs.labResultRows }, shards.core.entities);
}

export function assembleBrowserVaultCoreReplica(core: BrowserVaultCoreShard): BrowserVaultCoreReplica {
  return attachLazySearchRows(assembleBrowserVaultCoreReplicaFields(core), core.entities);
}

export function assembleBrowserVaultMetricsIndexReplica(
  core: BrowserVaultCoreShard,
  metrics: BrowserVaultMetricsShard,
): BrowserVaultMetricsIndexReplica {
  return attachLazySearchRows(assembleBrowserVaultMetricsIndexReplicaFields(core, metrics), core.entities);
}

export function assembleBrowserVaultMetricsReplica(
  core: BrowserVaultCoreShard,
  metrics: BrowserVaultMetricsShard,
  metricBuckets: BrowserVaultMetricBucketShards,
): BrowserVaultMetricsReplica {
  return attachLazySearchRows(assembleBrowserVaultMetricsReplicaFields(core, metrics, metricBuckets), core.entities);
}

function assembleBrowserVaultCoreReplicaFields(
  core: BrowserVaultCoreShard,
): Omit<BrowserVaultCoreReplica, "searchRows"> {
  requireSchema(core.schema, BROWSER_VAULT_CORE_SHARD_SCHEMA, "Browser vault core shard.schema");
  requireReplicaIdentity(core.identity, "Browser vault core shard.identity");
  const identity = core.identity;
  return {
    assistantSummary: core.assistantSummary,
    entities: core.entities,
    generatedAt: identity.generatedAt,
    ...(identity.generation === undefined ? {} : { generation: identity.generation }),
    ...(identity.memberActionsThrough === undefined ? {} : { memberActionsThrough: identity.memberActionsThrough }),
    hasLabBiomarkers: core.hasLabBiomarkers,
    ...(core.journal === undefined ? {} : { journal: core.journal }),
    ...(core.demographics === undefined ? {} : { demographics: core.demographics }),
    ...(core.displayName === undefined ? {} : { displayName: core.displayName }),
    ...(core.meals === undefined ? {} : { meals: core.meals }),
    ...(core.sleepTimingProviders === undefined ? {} : { sleepTimingProviders: core.sleepTimingProviders }),
    ...(core.sleepTiming === undefined ? {} : { sleepTiming: core.sleepTiming }),
    ...(core.detailedWorkouts === undefined ? {} : { detailedWorkouts: core.detailedWorkouts }),
    ...(core.strengthSessions === undefined ? {} : { strengthSessions: core.strengthSessions }),
    ...(core.activitySessions === undefined ? {} : { activitySessions: core.activitySessions }),
    ...(core.runs === undefined ? {} : { runs: core.runs }),
    policy: core.policy,
    schema: BROWSER_VAULT_REPLICA_SCHEMA,
    source: { dataVersion: identity.dataVersion, sourceBundleHash: identity.sourceBundleHash },
    timelineRows: core.timelineRows,
    weeklySampleSummaries: core.weeklySampleSummaries,
  };
}

function assembleBrowserVaultMetricsIndexReplicaFields(
  core: BrowserVaultCoreShard,
  metrics: BrowserVaultMetricsShard,
): Omit<BrowserVaultMetricsIndexReplica, "searchRows"> {
  requireSchema(metrics.schema, BROWSER_VAULT_METRICS_SHARD_SCHEMA, "Browser vault metrics index shard.schema");
  requireMatchingIdentity(core.identity, metrics.identity, "metrics index");
  return {
    ...assembleBrowserVaultCoreReplicaFields(core),
    experimentOutcomes: metrics.experimentOutcomes,
    metricGoalProgressRows: metrics.metricGoalProgressRows,
    metricSelectionRows: metrics.metricSelectionRows,
    sourceHealthRows: metrics.sourceHealthRows,
  };
}

function assembleBrowserVaultMetricsReplicaFields(
  core: BrowserVaultCoreShard,
  metrics: BrowserVaultMetricsShard,
  metricBuckets: BrowserVaultMetricBucketShards,
): Omit<BrowserVaultMetricsReplica, "searchRows"> {
  const indexFields = assembleBrowserVaultMetricsIndexReplicaFields(core, metrics);
  const rowsByMetricKey = new Map<string, BrowserVaultMetricRow[]>();
  for (const bucketId of BROWSER_VAULT_METRIC_BUCKET_IDS) {
    const bucket = metricBuckets[bucketId];
    if (!bucket) throw new ContractValidationError(`Browser vault metric bucket ${bucketId} is required for full assembly.`);
    requireMetricBucket(bucket, bucketId, core.identity);
    for (const entry of bucket.series) {
      if (rowsByMetricKey.has(entry.metricKey)) {
        throw new ContractValidationError(`Browser vault metric key ${entry.metricKey} appears in more than one bucket series.`);
      }
      rowsByMetricKey.set(entry.metricKey, entry.rows.map((row) => fromMetricBucketRow(entry.metricKey, row)));
    }
  }
  const metricRows = metrics.metricDirectory.flatMap((entry) => {
    const rows = rowsByMetricKey.get(entry.metricKey) ?? [];
    if (rows.length !== entry.rowCount) {
      throw new ContractValidationError(`Browser vault metric directory row count does not match ${entry.metricKey}.`);
    }
    const bucket = metricBuckets[entry.bucketId];
    if (!bucket.series.some((series) => series.metricKey === entry.metricKey)) {
      throw new ContractValidationError(`Browser vault metric directory bucket does not match ${entry.metricKey}.`);
    }
    rowsByMetricKey.delete(entry.metricKey);
    return rows;
  });
  if (rowsByMetricKey.size > 0 || metricRows.length !== metrics.metricRowCount) {
    throw new ContractValidationError("Browser vault metric buckets do not match the metrics index directory.");
  }
  return { ...indexFields, metricRows };
}

function attachLazySearchRows<T extends object>(
  replica: T,
  entities: readonly BrowserVaultEntity[],
): T & { searchRows: BrowserVaultSearchRow[] } {
  let cached: BrowserVaultSearchRow[] | undefined;
  Object.defineProperty(replica, "searchRows", {
    configurable: true,
    enumerable: true,
    get() {
      if (cached === undefined) {
        cached = entities.map((entity) => {
          const row = projectBrowserVaultSearchRow(entity);
          Object.freeze(row.tags);
          return Object.freeze(row);
        });
        Object.freeze(cached);
      }
      return cached;
    },
  });
  return replica as T & { searchRows: BrowserVaultSearchRow[] };
}

export function assembleBrowserVaultLoadedMetricRows(
  metrics: BrowserVaultMetricsShard,
  metricBuckets: Partial<Record<BrowserVaultMetricBucketId, BrowserVaultMetricBucketShard>>,
): BrowserVaultMetricRow[] {
  const rows: BrowserVaultMetricRow[] = [];
  for (const bucketId of BROWSER_VAULT_METRIC_BUCKET_IDS) {
    const bucket = metricBuckets[bucketId];
    if (!bucket) continue;
    requireMetricBucket(bucket, bucketId, metrics.identity);
    const expectedEntries = metrics.metricDirectory.filter((entry) => entry.bucketId === bucketId);
    const seriesByMetricKey = new Map(bucket.series.map((series) => [series.metricKey, series]));
    if (seriesByMetricKey.size !== bucket.series.length) {
      throw new ContractValidationError(`Browser vault metric bucket ${bucketId} contains duplicate metric series.`);
    }
    if (seriesByMetricKey.size !== expectedEntries.length) {
      throw new ContractValidationError(`Browser vault metric bucket ${bucketId} does not match the metrics index directory.`);
    }
    for (const entry of expectedEntries) {
      const series = seriesByMetricKey.get(entry.metricKey);
      if (!series || series.rows.length !== entry.rowCount) {
        throw new ContractValidationError(`Browser vault metric bucket ${bucketId} row count does not match ${entry.metricKey}.`);
      }
    }
    for (const series of bucket.series) {
      rows.push(...series.rows.map((row) => fromMetricBucketRow(series.metricKey, row)));
    }
  }
  return rows;
}

/** @internal Parser-owned proof that SHA-256 placement was checked. */
export function markBrowserVaultMetricBucketShardVerified(
  bucket: BrowserVaultMetricBucketShard,
): BrowserVaultMetricBucketShard {
  verifiedMetricBuckets.add(bucket);
  return bucket;
}

export function assembleBrowserVaultLabsReplica(core: BrowserVaultCoreShard, labs: BrowserVaultLabsShard): BrowserVaultLabsReplica {
  requireSchema(labs.schema, BROWSER_VAULT_LABS_SHARD_SCHEMA, "Browser vault labs shard.schema");
  requireMatchingIdentity(core.identity, labs.identity, "labs");
  return attachLazySearchRows({ ...assembleBrowserVaultCoreReplicaFields(core), ...(labs.medicalSummary && { medicalSummary: labs.medicalSummary }), labResultRows: labs.labResultRows }, core.entities);
}

export function hasAllBrowserVaultMetricBuckets(
  buckets: Partial<Record<BrowserVaultMetricBucketId, BrowserVaultMetricBucketShard>> | undefined,
): buckets is BrowserVaultMetricBucketShards {
  return buckets !== undefined && BROWSER_VAULT_METRIC_BUCKET_IDS.every((bucketId) => buckets[bucketId] !== undefined);
}

function createShardIdentity(replica: BrowserVaultReplica): BrowserVaultReplicaShardIdentity {
  return {
    dataVersion: replica.source.dataVersion,
    generatedAt: replica.generatedAt,
    ...(replica.generation === undefined ? {} : { generation: replica.generation }),
    ...(replica.memberActionsThrough === undefined ? {} : { memberActionsThrough: replica.memberActionsThrough }),
    replicaSchema: BROWSER_VAULT_REPLICA_SCHEMA,
    sourceBundleHash: replica.source.sourceBundleHash,
  };
}

function toMetricBucketRow(row: BrowserVaultMetricRow): BrowserVaultMetricBucketRow {
  const { metricKey: _metricKey, rowSchema: _rowSchema, ...bucketRow } = row;
  return bucketRow;
}

function fromMetricBucketRow(metricKey: string, row: BrowserVaultMetricBucketRow): BrowserVaultMetricRow {
  return { ...row, metricKey, rowSchema: BROWSER_VAULT_METRIC_ROW_SCHEMA };
}

function requireMetricBucket(
  bucket: BrowserVaultMetricBucketShard,
  expectedBucketId: BrowserVaultMetricBucketId,
  identity: BrowserVaultReplicaShardIdentity,
): void {
  requireSchema(bucket.schema, BROWSER_VAULT_METRIC_BUCKET_SHARD_SCHEMA, `Browser vault metric bucket ${expectedBucketId}.schema`);
  if (bucket.bucketId !== expectedBucketId) throw new ContractValidationError(`Browser vault metric bucket id must be ${expectedBucketId}.`);
  requireMatchingIdentity(identity, bucket.identity, `metric bucket ${expectedBucketId}`);
  if (!verifiedMetricBuckets.has(bucket)) {
    throw new TypeError(
      `Browser vault metric bucket ${expectedBucketId} must come from the bucket parser or replica splitter.`,
    );
  }
  for (const series of bucket.series) {
    if (canonicalizeBrowserVaultMetricKey(series.metricKey).length === 0) {
      throw new ContractValidationError(`Browser vault metric bucket ${expectedBucketId} has an empty metric key.`);
    }
  }
}

function requireReplicaIdentity(identity: BrowserVaultReplicaShardIdentity, label: string): void {
  requireSchema(identity.replicaSchema, BROWSER_VAULT_REPLICA_SCHEMA, `${label}.replicaSchema`);
}

function requireMatchingIdentity(
  expected: BrowserVaultReplicaShardIdentity,
  actual: BrowserVaultReplicaShardIdentity,
  shardName: string,
): void {
  requireReplicaIdentity(actual, `Browser vault ${shardName} shard.identity`);
  if (
    actual.dataVersion !== expected.dataVersion
    || actual.generatedAt !== expected.generatedAt
    || actual.generation !== expected.generation
    || actual.memberActionsThrough !== expected.memberActionsThrough
    || actual.sourceBundleHash !== expected.sourceBundleHash
  ) throw new ContractValidationError(`Browser vault ${shardName} shard identity must match the core shard identity.`);
}

function requireSchema(actual: string, expected: string, label: string): void {
  if (actual !== expected) throw new ContractValidationError(`${label} must be ${expected}.`);
}

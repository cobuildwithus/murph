import { constants, copyFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";

import { CANONICAL_WRITE_LOCK_DIRECTORY, normalizeVaultRoot, withCanonicalWriteLock } from "@murphai/core";
import { openSqliteRuntimeDatabase } from "@murphai/runtime-state/node";
import { startCliPhase, timeCliPhase, timeCliPhaseSync } from "@murphai/runtime-state/node/cli-timing";

import { isDefaultProjectedQueryEntity, isSearchIndexedQueryEntity } from "../query-visibility.ts";
import { createVaultReadModel, type VaultReadModel } from "../read-model.ts";
import {
  materializeSampleSummarySearchDocuments as materializeSummaryDocuments,
  materializeSearchDocuments,
} from "../search-shared.ts";
import { summarizeDailySamples, type DailySampleSummary } from "../summaries.ts";
import {
  buildMetricProjection,
} from "../metrics/projection.ts";
import {
  listCanonicalSourceManifest,
  listLockedProjectionSources,
  readVaultSourceStrict,
  type ProjectionLedgerFiles,
  type QuerySourceManifestEntry,
} from "../vault-source.ts";
import type { WearableDataset } from "../wearables/types.ts";
import { collectWearableDataset } from "../wearables/candidates.ts";
import { insertQueryEntities } from "./entity-store.ts";
import {
  encodeSourceManifest,
  openCertifiedSection,
  sectionCertificate,
  readSectionFreshness,
} from "./freshness.ts";
import {
  extractMetricTargetsFromCanonicalEntities,
  insertMetricPoints,
  insertMetricTargets,
} from "./metric-store.ts";
import { insertSearchDocuments } from "./search-store.ts";
import {
  QUERY_PROJECTION_CERTIFICATE_KEY,
  QUERY_PROJECTION_SECTION_NAMES,
  TENTATIVE_CERTIFICATE_PREFIX,
  certifyQueryProjectionSection,
  currentQueryProjectionLocation,
  publishQueryProjectionSection,
  queryProjectionSectionPath,
  withSectionDatabase,
  writeMeta,
  type DatabaseSync,
  type QueryProjectionLocation,
  type QueryProjectionSection,
} from "./schema.ts";
import {
  buildWearableSummaryProjectionFromDataset,
} from "./wearable-summary-projector.ts";
import {
  insertWearableSummaryRows,
  readWearableSummaryRows,
  type QueryWearableSummaryRowSet,
  type ReadWearableSummaryRowsFilters,
} from "./wearable-summary-store.ts";

export interface PublishQueryProjectionSectionsOptions {
  /** Republish the requested sections even when their certificates match. */
  force?: boolean;
  location?: QueryProjectionLocation;
}

function widestSourceSection(sections: readonly QueryProjectionSection[]): QueryProjectionSection {
  if (sections.includes("entities")) return "entities";
  return sections.includes("metrics") ? "metrics" : "wearables";
}

/** A publication nested inside a canonical writer can see edits that may roll
 * back. Only a publisher that acquired a new lock generation may certify
 * those rows for unlocked readers. */
export async function publishQueryProjectionSections<T>(
  vaultRoot: string,
  sections: readonly QueryProjectionSection[],
  capture: (location: QueryProjectionLocation, manifest: readonly QuerySourceManifestEntry[]) => T | Promise<T>,
  options: PublishQueryProjectionSectionsOptions = {},
): Promise<T> {
  const location = options.location ?? currentQueryProjectionLocation(vaultRoot);
  const lockPath = path.join(normalizeVaultRoot(vaultRoot), CANONICAL_WRITE_LOCK_DIRECTORY);
  const priorLock = statSync(lockPath, { bigint: true, throwIfNoEntry: false });
  const endWait = startCliPhase("query-wait");
  try {
    return await withCanonicalWriteLock(vaultRoot, async () => {
      endWait();
      const section = widestSourceSection(sections);
      const sources = await timeCliPhase("query-manifest", () => listLockedProjectionSources(vaultRoot, section));
      const { manifest } = sources;
      // Core renames a new directory into place on every acquisition. The
      // same directory before and after acquisition means we reentered a writer.
      // A conservative identity collision only requires another locked validation.
      const held = priorLock && statSync(lockPath, { bigint: true });
      const tentative = !!held && held.dev === priorLock.dev && held.ino === priorLock.ino
        && held.birthtimeNs === priorLock.birthtimeNs;
      const stale = new Map<QueryProjectionSection, string>();
      const toCertify = new Map<QueryProjectionSection, string>();
      for (const name of sections) {
        const certificate = sectionCertificate(manifest, name);
        const state = options.force ? "stale" : timeCliPhaseSync("query-status", () =>
          readSectionFreshness(location, name, certificate));
        if (state === "stale") {
          stale.set(name, (tentative ? TENTATIVE_CERTIFICATE_PREFIX : "") + certificate);
        } else if (state === "tentative" && !tentative) {
          toCertify.set(name, certificate);
        }
      }
      if (stale.size || toCertify.size) {
        await publishSections(location, stale, toCertify, vaultRoot, sources.ledgerFiles);
      }
      return await capture(location, manifest);
    });
  } finally {
    endWait();
  }
}

/** Missing/unsupported files go straight to the locked check. A warm read
 * validates and consumes the same open generation. Capture errors propagate. */
export async function tryReadFreshSection<T>(
  vaultRoot: string, section: QueryProjectionSection, read: (database: DatabaseSync) => T,
  locked = false,
): Promise<{ value: T } | null> {
  const location = currentQueryProjectionLocation(vaultRoot);
  const opened = timeCliPhaseSync("query-status", () => openCertifiedSection(location, section));
  if (!opened) return null;
  try {
    if (opened.certificate === null || (opened.tentative && !locked)) return null;
    const manifest = await timeCliPhase("query-manifest", () =>
      listCanonicalSourceManifest(vaultRoot, { section })).catch((error: unknown) => {
      // A writer may remove a discovered file or rotate an event archive
      // between directory listing and stat. Reobserve under the writer lock.
      if (!locked && error instanceof Error && "code" in error
        && (error.code === "ENOENT" || error.code === "EVENT_LEDGER_SHARD_AMBIGUOUS")) return null;
      throw error;
    });
    if (!manifest || opened.certificate !== encodeSourceManifest(manifest)) return null;
    return { value: read(opened.database) };
  } finally {
    opened.database.close();
  }
}

export function readFreshQueryProjectionSection<T>(
  vaultRoot: string, section: QueryProjectionSection, read: (database: DatabaseSync) => T,
): Promise<T> {
  return timeCliPhase("query-freshness", async () => {
    const hit = await tryReadFreshSection(vaultRoot, section, read);
    if (hit) return hit.value;
    return publishQueryProjectionSections(vaultRoot, [section], location =>
      withSectionDatabase(location, section, read));
  });
}

export function readFreshWearableSummaryRows(
  vaultRoot: string,
  filters: ReadWearableSummaryRowsFilters,
): Promise<QueryWearableSummaryRowSet> {
  return readFreshQueryProjectionSection(vaultRoot, "wearables", database => readWearableSummaryRows(database, filters));
}

type SectionCertificates = ReadonlyMap<QueryProjectionSection, string>;

async function publishSections(
  location: QueryProjectionLocation,
  stale: SectionCertificates,
  toCertify: SectionCertificates,
  vaultRoot: string,
  ledgerFiles: ProjectionLedgerFiles,
): Promise<void> {
  const sections = QUERY_PROJECTION_SECTION_NAMES.filter(section => stale.has(section) || toCertify.has(section));
  const write = (vault?: VaultReadModel) => withStagedSections(location, sections, stage => {
    if (vault) stageSections(stage, stale, vault);
    for (const [section, certificate] of toCertify) {
      timeCliPhaseSync("query-publication", () => stageCertificate(location, stage, section, certificate));
    }
  });
  if (!stale.size) return write();
  await timeCliPhase("query-rebuild", async () => {
    const vault = await timeCliPhase("query-source-read", () => readVaultSourceStrict(vaultRoot, {
      audits: false, section: widestSourceSection([...stale.keys()]), ledgerFiles,
    })).then(snapshot => createVaultReadModel({ ...snapshot, vaultRoot }));
    write(vault);
  });
}

function stageCertificate(
  location: QueryProjectionLocation, stage: QueryProjectionLocation, section: QueryProjectionSection, certificate: string,
): void {
  if (stage === location) return certifyQueryProjectionSection(location, section, certificate);
  const file = queryProjectionSectionPath(stage, section);
  mkdirSync(path.dirname(file), { recursive: true });
  copyFileSync(queryProjectionSectionPath(location, section), file, constants.COPYFILE_FICLONE);
  const database = openSqliteRuntimeDatabase(file, { journalMode: "MEMORY" });
  try {
    writeMeta(database, QUERY_PROJECTION_CERTIFICATE_KEY, certificate);
  } finally {
    database.close();
  }
}

function withStagedSections(
  location: QueryProjectionLocation, sections: QueryProjectionSection[], write: (stage: QueryProjectionLocation) => void,
): void {
  const firstPath = queryProjectionSectionPath(location, sections[0]!);
  // The section writer already stages a single SQLite file before replacement.
  if (sections.length === 1) {
    try {
      write(location);
    } finally {
      rmSync(firstPath + ".tmp", { force: true });
    }
    return;
  }

  // Keep staged files on the destination filesystem. All writes, renames and
  // cleanup run together under the canonical writer lock, including on retry.
  const stage = { vaultRoot: path.join(path.dirname(firstPath), ".query-staging") };
  rmSync(stage.vaultRoot, { recursive: true, force: true });
  try {
    write(stage);
    for (const section of sections) {
      renameSync(queryProjectionSectionPath(stage, section), queryProjectionSectionPath(location, section));
    }
  } finally {
    rmSync(stage.vaultRoot, { recursive: true, force: true });
  }
}

function stageSections(stage: QueryProjectionLocation, sections: SectionCertificates, vault: VaultReadModel): void {
  const summaries = stageMetricAndWearableSections(stage, sections, vault);
  const certificate = sections.get("entities");
  if (certificate === undefined) return;
  const projected = vault.entities.filter(isDefaultProjectedQueryEntity);
  const documents = timeCliPhaseSync("query-search-documents", () => {
    const documents = materializeSearchDocuments(projected.filter(isSearchIndexedQueryEntity));
    for (const document of materializeSummaryDocuments(summaries ?? summarizeDailySamples(vault))) {
      documents.push(document);
    }
    return documents;
  });
  timeCliPhaseSync("query-publication", () => publishQueryProjectionSection(stage, "entities", certificate, database => {
    insertQueryEntities(database, projected);
    insertSearchDocuments(database, documents);
    writeMeta(database, "built_at", new Date().toISOString());
    writeMeta(database, "metadata_json", JSON.stringify(vault.metadata ?? null));
  }));
}

function stageMetricAndWearableSections(
  stage: QueryProjectionLocation, sections: SectionCertificates, vault: VaultReadModel,
): DailySampleSummary[] | undefined {
  const metrics = sections.get("metrics");
  const wearables = sections.get("wearables");
  if (metrics === undefined && wearables === undefined) return;
  const dataset = timeCliPhaseSync("query-wearable-dataset", () => collectWearableDataset(vault, {}));
  const summaries = metrics === undefined ? undefined : stageMetrics(stage, metrics, vault, dataset);
  if (wearables !== undefined) {
    const rows = timeCliPhaseSync("query-wearable-summary", () => buildWearableSummaryProjectionFromDataset(dataset));
    timeCliPhaseSync("query-publication", () => publishQueryProjectionSection(stage, "wearables", wearables, database => {
      insertWearableSummaryRows(database, rows);
      if (typeof vault.metadata?.timezone === "string") writeMeta(database, "timezone", vault.metadata.timezone);
    }));
  }
  return summaries;
}

function stageMetrics(
  stage: QueryProjectionLocation, certificate: string, vault: VaultReadModel, wearableDataset: WearableDataset,
): DailySampleSummary[] {
  const { points, targets, summaries } = timeCliPhaseSync("query-metric-projection", () => {
    const { dailySampleSummaries, metricPoints } = buildMetricProjection(vault, { startStep: startCliPhase, wearableDataset });
    return {
      points: metricPoints,
      summaries: dailySampleSummaries,
      targets: timeCliPhaseSync("query-metric-targets", () => extractMetricTargetsFromCanonicalEntities(vault.entities)),
    };
  });
  timeCliPhaseSync("query-publication", () => publishQueryProjectionSection(stage, "metrics", certificate, database => {
    insertMetricPoints(database, points);
    insertMetricTargets(database, targets);
  }));
  return summaries;
}

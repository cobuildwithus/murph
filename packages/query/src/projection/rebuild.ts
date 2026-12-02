import { statSync } from "node:fs";
import path from "node:path";

import { CANONICAL_WRITE_LOCK_DIRECTORY, normalizeVaultRoot, withCanonicalWriteLock } from "@murphai/core";
import { startCliPhase, timeCliPhase, timeCliPhaseSync } from "@murphai/runtime-state/node/cli-timing";

import { isDefaultProjectedQueryEntity, isSearchIndexedQueryEntity } from "../query-visibility.ts";
import { createVaultReadModel } from "../read-model.ts";
import {
  materializeSampleSummarySearchDocuments as materializeSummaryDocuments,
  materializeSearchDocuments,
} from "../search-shared.ts";
import { summarizeDailySamples } from "../summaries.ts";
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
  TENTATIVE_CERTIFICATE_PREFIX,
  certifyQueryProjectionSection,
  currentQueryProjectionLocation,
  publishQueryProjectionSection,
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
      for (const name of sections) {
        const certificate = sectionCertificate(manifest, name);
        const state = options.force ? "stale" : timeCliPhaseSync("query-status", () =>
          readSectionFreshness(location, name, certificate));
        if (state === "stale") {
          stale.set(name, (tentative ? TENTATIVE_CERTIFICATE_PREFIX : "") + certificate);
        } else if (state === "tentative" && !tentative) {
          timeCliPhaseSync("query-publication", () => certifyQueryProjectionSection(location, name, certificate));
        }
      }
      if (stale.size > 0) {
        await timeCliPhase("query-rebuild", () => publishSections({
          location, ledgerFiles: sources.ledgerFiles, sections: stale, vaultRoot,
        }));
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

async function publishSections(input: {
  location: QueryProjectionLocation;
  ledgerFiles: ProjectionLedgerFiles;
  sections: ReadonlyMap<QueryProjectionSection, string>;
  vaultRoot: string;
}): Promise<void> {
  const { location, sections, vaultRoot } = input;
  // One strict source read serves every section, and everything is validated
  // and derived before any stored row is touched: a malformed source or a
  // failed derivation leaves the previous projection in place.
  const snapshot = await timeCliPhase("query-source-read", () => readVaultSourceStrict(vaultRoot, {
    audits: false, section: widestSourceSection([...sections.keys()]), ledgerFiles: input.ledgerFiles,
  }));
  const readModel = createVaultReadModel({
    metadata: snapshot.metadata,
    vaultRoot,
    entities: snapshot.entities,
  });
  // Metrics and wearables derive from the same dataset; entities never need it.
  const wearableDataset = sections.has("metrics") || sections.has("wearables")
    ? timeCliPhaseSync("query-wearable-dataset", () => collectWearableDataset(readModel, {}))
    : undefined;
  const metrics = wearableDataset && sections.has("metrics")
    ? timeCliPhaseSync("query-metric-projection", () => {
      // Nested fixed subphases; the shared owner stays free of Node timing.
      const projection = buildMetricProjection(readModel, { startStep: startCliPhase, wearableDataset });
      return {
        dailySampleSummaries: projection.dailySampleSummaries,
        points: projection.metricPoints,
        targets: timeCliPhaseSync("query-metric-targets",
          () => extractMetricTargetsFromCanonicalEntities(snapshot.entities)),
      };
    })
    : null;
  const wearableRows = wearableDataset && sections.has("wearables")
    ? timeCliPhaseSync("query-wearable-summary", () => buildWearableSummaryProjectionFromDataset(wearableDataset))
    : null;
  const entities = sections.has("entities")
    ? timeCliPhaseSync("query-search-documents", () => {
      const projected = snapshot.entities.filter(isDefaultProjectedQueryEntity);
      return {
        projected,
        // Search indexes the daily sample summaries too. They come from the
        // samples alone, so an entities-only publication never runs the
        // metric pipeline to get them.
        searchDocuments: [
          ...materializeSearchDocuments(projected.filter(isSearchIndexedQueryEntity)),
          ...materializeSummaryDocuments(metrics?.dailySampleSummaries ?? summarizeDailySamples(readModel)),
        ],
      };
    })
    : null;

  // Each section is written as a new file and renamed into place, so one that
  // fails leaves its previous file, and any section already renamed stays valid
  // under its own certificate.
  timeCliPhaseSync("query-publication", () => {
    if (entities) {
      publishQueryProjectionSection(location, "entities", sections.get("entities")!, (database) => {
        insertQueryEntities(database, entities.projected);
        insertSearchDocuments(database, entities.searchDocuments);
        writeMeta(database, "built_at", new Date().toISOString());
        writeMeta(database, "metadata_json", JSON.stringify(snapshot.metadata ?? null));
      });
    }
    if (metrics) {
      publishQueryProjectionSection(location, "metrics", sections.get("metrics")!, (database) => {
        insertMetricPoints(database, metrics.points);
        insertMetricTargets(database, metrics.targets);
      });
    }
    if (wearableRows) {
      publishQueryProjectionSection(location, "wearables", sections.get("wearables")!, (database) => {
        insertWearableSummaryRows(database, wearableRows);
        if (typeof snapshot.metadata?.timezone === "string") writeMeta(database, "timezone", snapshot.metadata.timezone);
      });
    }
  });
}

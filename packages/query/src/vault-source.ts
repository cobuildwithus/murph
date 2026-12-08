import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";

import {
  collapseEventRevisions,
  experimentDocumentRelativePath,
  isExperimentDocumentRelativePath,
  validateCurrentVaultMetadata,
  VAULT_LAYOUT,
  VAULT_QUERY_SOURCE,
} from "@murphai/contracts";
import {
  isVaultError,
  readClinicalPresentationAliases,
  listAuditShardSources,
  readAuditShardRows,
  listEventLedgerShardSources,
  type EventLedgerShardSource,
  readEventLedgerShardRows,
} from "@murphai/core";

import {
  compareCanonicalEntities,
  isCanonicalEntityLinkType,
  linkTargetIds,
  normalizeCanonicalDate,
  normalizeCanonicalLinks,
  normalizeUniqueStringArray,
  relatedToLinks,
  resolveCanonicalRecordClass,
  uniqueStrings,
  type CanonicalEntity,
  type CanonicalEntityFamily,
} from "./canonical-entities.ts";
import {
  collectCanonicalEntities,
  readCanonicalHealthFamilyEntities,
} from "./health/canonical-collector.ts";
import {
  DEFAULT_FILE_READ_CONCURRENCY,
  mapWithConcurrency,
  walkRelativeFiles,
} from "./health/loaders.ts";
import {
  collapseEventLedgerEntities,
  eventLedgerRevisionFields,
} from "./health/projectors/history.ts";
import { deriveVaultRecordIdentity } from "./id-families.ts";
import {
  parseMarkdownDocument,
  type ParseMarkdownDocumentOptions,
} from "./markdown.ts";
import { lookupCanonicalEntityById } from "./read-model.ts";
import { isDefaultProjectedQueryEntity } from "./query-visibility.ts";
import {
  PROTOCOL_DIRECTORY,
  PROTOCOL_DOC_TYPE,
  readProtocolFrontmatter,
} from "./protocols.ts";
import type { QueryRecordData } from "./query-record-data.ts";
import type { QueryProjectionSection } from "./projection/schema.ts";
import { QueryVaultSourceError } from "./source-errors.ts";

export type { QueryRecordData } from "./query-record-data.ts";

type FrontmatterRecordType = "core" | "experiment" | "journal" | "protocol";
type JsonRecordType = "audit" | "event" | "metric_sample";
type MarkdownParseMode = "strict" | "tolerant";

export interface VaultSourceSnapshot {
  metadata: QueryRecordData | null;
  entities: CanonicalEntity[];
}

export interface QuerySourceManifestEntry {
  relativePath: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface CanonicalQuerySourceHash {
  fileCount: number;
  hash: string;
  totalBytes: number;
}

const CANONICAL_MARKDOWN_ROOTS = VAULT_QUERY_SOURCE.markdownRoots;
const CANONICAL_JSONL_ROOTS = VAULT_QUERY_SOURCE.jsonlRoots;
const CANONICAL_OPTIONAL_FILES = VAULT_QUERY_SOURCE.optionalFiles;

// The three source sets are nested. Metrics add goal targets to wearable
// evidence, and entities/search consume the complete canonical query surface.
const ledgerRoots = [VAULT_LAYOUT.eventLedgerDirectory, VAULT_LAYOUT.metricSampleLedgerDirectory, VAULT_LAYOUT.clinicalChangeReceiptDirectory];
const projectionSources = {
  entities: VAULT_QUERY_SOURCE,
  metrics: { optionalFiles: [VAULT_LAYOUT.metadata], markdownRoots: [VAULT_LAYOUT.goalsDirectory], jsonlRoots: ledgerRoots },
  wearables: { optionalFiles: [VAULT_LAYOUT.metadata], markdownRoots: [], jsonlRoots: ledgerRoots },
} satisfies Record<QueryProjectionSection, typeof VAULT_QUERY_SOURCE>;

export function manifestForSection(
  manifest: readonly QuerySourceManifestEntry[],
  section: QueryProjectionSection,
): readonly QuerySourceManifestEntry[] {
  if (section === "entities") return manifest;
  const { optionalFiles, markdownRoots, jsonlRoots } = projectionSources[section];
  const roots = [...markdownRoots, ...jsonlRoots];
  return manifest.filter(({ relativePath }) => optionalFiles.some(file => file === relativePath)
    || roots.some(root => relativePath.startsWith(`${root}/`)));
}

function explicitCanonicalLinks(value: unknown) {
  if (!Array.isArray(value)) {
    return [];
  }

  return normalizeCanonicalLinks(
    value.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return [];
      }

      const candidate = entry as Record<string, unknown>;
      const type = typeof candidate.type === "string" ? candidate.type.trim() : "";
      const targetId = typeof candidate.targetId === "string" ? candidate.targetId.trim() : "";

      if (!type || !targetId || !isCanonicalEntityLinkType(type)) {
        return [];
      }

      return [{ type, targetId }];
    }),
  );
}

export async function readVaultSourceStrict(
  vaultRoot: string,
  options: {
    /** Pass false to leave audit records unread. The query projection stores
     * none of them and the source manifest does not track their files. */
    audits?: boolean;
    section?: QueryProjectionSection;
    ledgerFiles?: ProjectionLedgerFiles;
    signal?: AbortSignal;
  } = {},
): Promise<VaultSourceSnapshot> {
  options.signal?.throwIfAborted();
  const metadata = await readOptionalVaultMetadata(
    path.join(vaultRoot, VAULT_LAYOUT.metadata),
    options,
  );
  options.signal?.throwIfAborted();
  if (options.section === "wearables" || options.section === "metrics") {
    const [eventsResult, samplesResult, goalsResult] = await Promise.allSettled([
      readJsonlRecordFamily(vaultRoot, VAULT_LAYOUT.eventLedgerDirectory, "event", options.signal, options.ledgerFiles),
      readMetricSampleEntities(vaultRoot, options.signal, options.ledgerFiles),
      options.section === "metrics"
        ? readCanonicalHealthFamilyEntities(vaultRoot, "goal", options.signal)
        : Promise.resolve([]),
    ]);
    if (eventsResult.status === "rejected") {
      throw eventsResult.reason;
    }
    if (samplesResult.status === "rejected") {
      throw samplesResult.reason;
    }
    if (goalsResult.status === "rejected") {
      throw goalsResult.reason;
    }
    options.signal?.throwIfAborted();
    return {
      metadata,
      entities: [...eventsResult.value, ...samplesResult.value, ...goalsResult.value].sort(compareCanonicalEntities),
    };
  }
  const [baseEntitiesResult, healthEntitiesResult] = await Promise.allSettled([
    readBaseEntities(vaultRoot, metadata, "strict", options),
    collectCanonicalEntities(vaultRoot, {
      mode: "strict",
      signal: options.signal,
    }),
  ]);
  if (baseEntitiesResult.status === "rejected") {
    throw baseEntitiesResult.reason;
  }
  if (healthEntitiesResult.status === "rejected") {
    throw healthEntitiesResult.reason;
  }
  options.signal?.throwIfAborted();

  return {
    metadata,
    entities: [
      ...baseEntitiesResult.value,
      ...healthEntitiesResult.value.entities,
    ].sort(compareCanonicalEntities),
  };
}

export async function readVaultSourceTolerant(
  vaultRoot: string,
  options: { rawEvents?: boolean } = {},
): Promise<VaultSourceSnapshot> {
  const metadata = await readOptionalVaultMetadata(path.join(vaultRoot, VAULT_LAYOUT.metadata));
  const [baseEntities, healthEntities] = await Promise.all([
    readBaseEntities(vaultRoot, metadata, "tolerant", options),
    collectCanonicalEntities(vaultRoot, { mode: "tolerant" }),
  ]);

  return {
    metadata,
    entities: [...baseEntities, ...healthEntities.entities].sort(compareCanonicalEntities),
  };
}

/** Read only strict, default-visible experiments in canonical entity order. */
export async function readBrowserVaultReplicaExperiments(
  vaultRoot: string,
  options: { signal?: AbortSignal } = {},
): Promise<CanonicalEntity[]> {
  options.signal?.throwIfAborted();
  const experiments = await readExperimentEntities(vaultRoot, "strict", options.signal);
  options.signal?.throwIfAborted();
  return experiments.filter(isDefaultProjectedQueryEntity);
}

export interface CanonicalEntityFamilySourceOptions {
  /**
   * Event family only: return just these event kinds. The result equals the
   * full family read filtered by kind, but entities are built only for the
   * selected rows instead of for every ledger row.
   */
  eventKinds?: readonly string[];
}

/**
 * Read one canonical family directly from its source owner without consulting
 * or rebuilding the shared query projection.
 */
export async function readCanonicalEntityFamilySource(
  vaultRoot: string,
  family: CanonicalEntityFamily,
  options: CanonicalEntityFamilySourceOptions = {},
): Promise<CanonicalEntity[]> {
  let entities: CanonicalEntity[];

  switch (family) {
    case "core": {
      const metadata = await readOptionalVaultMetadata(
        path.join(vaultRoot, VAULT_LAYOUT.metadata),
      );
      const entity = await readOptionalCoreEntity(vaultRoot, metadata, "strict");
      entities = entity ? [entity] : [];
      break;
    }
    case "experiment":
      entities = await readExperimentEntities(vaultRoot, "strict");
      break;
    case "protocol":
      entities = await readProtocolEntities(vaultRoot, "strict");
      break;
    case "journal":
      entities = await readJournalEntities(vaultRoot, "strict");
      break;
    case "event":
      entities = options.eventKinds
        ? await readEventLedgerEntitiesOfKinds(vaultRoot, options.eventKinds)
        : await readJsonlRecordFamily(
            vaultRoot,
            VAULT_LAYOUT.eventLedgerDirectory,
            "event",
          );
      break;
    case "sample":
      entities = await readMetricSampleEntities(vaultRoot);
      break;
    case "audit":
      entities = await readJsonlRecordFamily(
        vaultRoot,
        VAULT_LAYOUT.auditDirectory,
        "audit",
      );
      break;
    default:
      entities = await readCanonicalHealthFamilyEntities(vaultRoot, family);
      break;
  }

  return family === "audit"
    ? entities
    : entities.filter(isDefaultProjectedQueryEntity);
}

/**
 * Resolve an exact id or a documented alias inside one canonical family.
 * Exact entity ids retain precedence over aliases, matching readVault().
 */
export async function resolveCanonicalEntityInFamily(
  vaultRoot: string,
  family: CanonicalEntityFamily,
  lookup: string,
): Promise<CanonicalEntity | null> {
  return lookupCanonicalEntityById(
    await readCanonicalEntityFamilySource(vaultRoot, family),
    lookup,
  );
}

/** Read only vault metadata; no canonical family or projection is traversed. */
export async function readVaultMetadataSource(
  vaultRoot: string,
): Promise<QueryRecordData | null> {
  return readOptionalVaultMetadata(path.join(vaultRoot, VAULT_LAYOUT.metadata));
}

export interface ProjectionLedgerFiles {
  events: EventLedgerShardSource[];
  samples: string[];
}

/** The lock owner reuses exactly these discoveries for its strict source read,
 * including archive logical paths and the sample reader's traversal order. */
export async function listLockedProjectionSources(vaultRoot: string, section: QueryProjectionSection) {
  const [events, samples] = await Promise.all([
    listEventLedgerShardSources(vaultRoot),
    listFilesByExtension(path.join(vaultRoot, VAULT_LAYOUT.metricSampleLedgerDirectory), ".jsonl"),
  ]);
  const ledgerFiles = { events, samples };
  const manifest = await listSourceManifest(vaultRoot, section, {}, ledgerFiles);
  return { ledgerFiles, manifest };
}

export function listCanonicalSourceManifest(
  vaultRoot: string,
  options: { section?: QueryProjectionSection; signal?: AbortSignal } = {},
): Promise<QuerySourceManifestEntry[]> {
  return listSourceManifest(vaultRoot, options.section ?? "entities", options);
}

async function listSourceManifest(
  vaultRoot: string,
  section: QueryProjectionSection,
  options: { signal?: AbortSignal },
  ledgerFiles?: ProjectionLedgerFiles,
): Promise<QuerySourceManifestEntry[]> {
  options.signal?.throwIfAborted();
  const relativePaths = new Set<string>();

  const { optionalFiles, markdownRoots, jsonlRoots } = projectionSources[section];
  for (const relativePath of optionalFiles) relativePaths.add(relativePath);

  const [markdownGroups, jsonlGroups] = await Promise.all([
    Promise.all(
      markdownRoots.map((root) =>
        root === VAULT_LAYOUT.experimentsDirectory
          ? listCanonicalExperimentMarkdownPaths(vaultRoot, options.signal)
          : walkRelativeFiles(vaultRoot, root, ".md", options),
      ),
    ),
    Promise.all(
      jsonlRoots.map((root) => listManifestJsonlRootPaths(vaultRoot, root, options, ledgerFiles)),
    ),
  ]);
  options.signal?.throwIfAborted();
  for (const group of markdownGroups) {
    for (const relativePath of group) {
      relativePaths.add(relativePath);
    }
  }
  for (const group of jsonlGroups) {
    for (const relativePath of group) {
      relativePaths.add(relativePath);
    }
  }

  const manifestResults = await Promise.allSettled(
    [...relativePaths].sort().map(async (relativePath) => {
      options.signal?.throwIfAborted();
      const fileStats = await stat(path.join(vaultRoot, relativePath)).catch((error: unknown) => {
        if (optionalFiles.some(file => file === relativePath) && isMissingFileError(error)) return null;
        throw error;
      });
      if (!fileStats) return null;
      return {
        relativePath,
        sizeBytes: fileStats.size,
        mtimeMs: fileStats.mtimeMs,
      } satisfies QuerySourceManifestEntry;
    }),
  );
  const failedManifestEntry = manifestResults.find(
    (result) => result.status === "rejected",
  );
  if (failedManifestEntry) {
    throw failedManifestEntry.reason;
  }
  options.signal?.throwIfAborted();

  return manifestResults.flatMap((result) => {
    if (result.status === "rejected") {
      throw result.reason;
    }
    return result.value ?? [];
  });
}

async function listManifestJsonlRootPaths(
  vaultRoot: string,
  root: string,
  options: { signal?: AbortSignal },
  ledgerFiles?: ProjectionLedgerFiles,
): Promise<string[]> {
  if (root === VAULT_LAYOUT.eventLedgerDirectory) {
    const events = ledgerFiles?.events ?? await listEventLedgerShardSources(vaultRoot);
    return events.map(source => source.sourcePath);
  }
  if (root === VAULT_LAYOUT.metricSampleLedgerDirectory && ledgerFiles) {
    return ledgerFiles.samples.map(file => toPosixRelative(vaultRoot, file));
  }
  return walkRelativeFiles(vaultRoot, root, ".jsonl", options);
}

export function isCanonicalQuerySourcePath(relativePath: string): boolean {
  const normalized = normalizeCanonicalRelativePath(relativePath);
  if (!normalized) {
    return false;
  }

  if (CANONICAL_OPTIONAL_FILES.includes(normalized)) {
    return true;
  }

  for (const root of CANONICAL_MARKDOWN_ROOTS) {
    if (root === VAULT_LAYOUT.experimentsDirectory) {
      if (isExperimentDocumentRelativePath(normalized)) {
        return true;
      }
      continue;
    }
    if (isCanonicalPathUnderRoot(normalized, root, ".md")) {
      return true;
    }
  }

  for (const root of CANONICAL_JSONL_ROOTS) {
    if (
      root === VAULT_LAYOUT.eventLedgerDirectory
      && [".jsonl.gz", ".jsonl.br"].some((extension) =>
        isCanonicalPathUnderRoot(normalized, root, extension)
      )
    ) {
      return true;
    }
    if (isCanonicalPathUnderRoot(normalized, root, ".jsonl")) {
      return true;
    }
  }

  return false;
}

const MAX_CACHED_CANONICAL_FILE_HASHES = 4_096;
const FILE_HASH_STAT_SAFE_AGE_MS = 2_000;

interface CachedCanonicalFileHash {
  byteLength: number;
  cachedAtMs: number;
  hash: string;
  mtimeMs: number;
  sizeBytes: number;
}

const canonicalFileHashCache = new Map<string, CachedCanonicalFileHash>();

/** Pass `manifest` to hash exactly the files a caller already listed. */
export async function hashCanonicalQuerySources(
  vaultRoot: string,
  options: { manifest?: readonly QuerySourceManifestEntry[]; signal?: AbortSignal } = {},
): Promise<CanonicalQuerySourceHash> {
  const manifest = options.manifest
    ?? await listCanonicalSourceManifest(vaultRoot, { signal: options.signal });
  options.signal?.throwIfAborted();
  const fileHashes = await mapWithConcurrency(
    manifest,
    DEFAULT_FILE_READ_CONCURRENCY,
    async (entry) => hashManifestEntry(path.join(vaultRoot, entry.relativePath), entry, options.signal),
    options.signal,
  );
  options.signal?.throwIfAborted();
  const digest = createHash("sha256");
  let totalBytes = 0;

  digest.update("murph.query-source.v1\0");
  for (let index = 0; index < manifest.length; index += 1) {
    const entry = manifest[index]!;
    const fileHash = fileHashes[index]!;
    totalBytes += fileHash.byteLength;
    digest.update(entry.relativePath);
    digest.update("\0");
    digest.update(String(fileHash.byteLength));
    digest.update("\0");
    digest.update(fileHash.hash);
    digest.update("\0");
  }

  return {
    fileCount: manifest.length,
    hash: digest.digest("hex"),
    totalBytes,
  };
}

async function hashManifestEntry(
  filePath: string,
  entry: QuerySourceManifestEntry,
  signal?: AbortSignal,
): Promise<{ byteLength: number; hash: string }> {
  const cached = canonicalFileHashCache.get(filePath);
  if (
    cached
    && cached.sizeBytes === entry.sizeBytes
    && cached.mtimeMs === entry.mtimeMs
    && cached.cachedAtMs - entry.mtimeMs >= FILE_HASH_STAT_SAFE_AGE_MS
  ) {
    canonicalFileHashCache.delete(filePath);
    canonicalFileHashCache.set(filePath, cached);
    return { byteLength: cached.byteLength, hash: cached.hash };
  }
  const computed = await hashFileContents(filePath, signal);
  if (computed.byteLength === entry.sizeBytes) {
    rememberCanonicalFileHash(filePath, {
      byteLength: computed.byteLength,
      cachedAtMs: Date.now(),
      hash: computed.hash,
      mtimeMs: entry.mtimeMs,
      sizeBytes: entry.sizeBytes,
    });
  }
  return computed;
}

function rememberCanonicalFileHash(filePath: string, entry: CachedCanonicalFileHash): void {
  canonicalFileHashCache.delete(filePath);
  canonicalFileHashCache.set(filePath, entry);
  if (canonicalFileHashCache.size > MAX_CACHED_CANONICAL_FILE_HASHES) {
    const oldest = canonicalFileHashCache.keys().next().value;
    if (oldest !== undefined) canonicalFileHashCache.delete(oldest);
  }
}

function hashFileContents(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ byteLength: number; hash: string }> {
  return new Promise((resolve, reject) => {
    const digest = createHash("sha256");
    let byteLength = 0;
    const stream = createReadStream(filePath, { signal });

    stream.on("data", (chunk) => {
      byteLength += Buffer.byteLength(chunk);
      digest.update(chunk);
    });
    stream.on("error", reject);
    stream.on("end", () => {
      resolve({
        byteLength,
        hash: digest.digest("hex"),
      });
    });
  });
}

function normalizeCanonicalRelativePath(relativePath: string): string | null {
  if (
    typeof relativePath !== "string"
    || relativePath.length === 0
    || relativePath.includes("\\")
    || path.posix.isAbsolute(relativePath)
  ) {
    return null;
  }

  const normalized = path.posix.normalize(relativePath);
  if (
    normalized === "."
    || normalized === ".."
    || normalized.startsWith("../")
  ) {
    return null;
  }
  return normalized;
}

function isCanonicalPathUnderRoot(
  relativePath: string,
  root: string,
  extension: string,
): boolean {
  const normalizedRoot = normalizeCanonicalRelativePath(root);
  if (!normalizedRoot) {
    return false;
  }
  return relativePath.startsWith(`${normalizedRoot}/`)
    && relativePath.endsWith(extension);
}

async function readOptionalVaultMetadata(
  filePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<QueryRecordData | null> {
  try {
    const contents = await readFile(filePath, {
      encoding: "utf8",
      signal: options.signal,
    });
    options.signal?.throwIfAborted();
    let value: unknown;
    try {
      value = JSON.parse(contents);
    } catch {
      throw new QueryVaultSourceError({
        issue: "malformed_json",
        relativePath: VAULT_LAYOUT.metadata,
      });
    }
    return validateVaultMetadataForQuery(value);
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }

    throw error;
  }
}

function validateVaultMetadataForQuery(value: unknown): QueryRecordData {
  const result = validateCurrentVaultMetadata(value, {
    relativePath: VAULT_LAYOUT.metadata,
  });

  if (result.success) {
    return result.data.metadata;
  }

  throw new QueryVaultSourceError({
    issue:
      result.error.code === "VAULT_UNSUPPORTED_FORMAT"
        ? "unsupported_format"
        : "metadata_invalid",
    relativePath: VAULT_LAYOUT.metadata,
  });
}

async function readBaseEntities(
  vaultRoot: string,
  metadata: QueryRecordData | null,
  markdownMode: MarkdownParseMode,
  { audits: includeAudits = true, signal, ledgerFiles, rawEvents }: { rawEvents?: boolean; audits?: boolean; signal?: AbortSignal; ledgerFiles?: ProjectionLedgerFiles },
): Promise<CanonicalEntity[]> {
  signal?.throwIfAborted();
  const [
    coreResult,
    experimentsResult,
    protocolsResult,
    journalResult,
    eventsResult,
    samplesResult,
    auditsResult,
  ] = await Promise.allSettled([
    readOptionalCoreEntity(vaultRoot, metadata, markdownMode, signal),
    readExperimentEntities(vaultRoot, markdownMode, signal),
    readProtocolEntities(vaultRoot, markdownMode, signal),
    readJournalEntities(vaultRoot, markdownMode, signal),
    readJsonlRecordFamily(vaultRoot, VAULT_LAYOUT.eventLedgerDirectory, "event", signal, ledgerFiles, rawEvents),
    readMetricSampleEntities(vaultRoot, signal, ledgerFiles),
    includeAudits
      ? readJsonlRecordFamily(vaultRoot, VAULT_LAYOUT.auditDirectory, "audit", signal)
      : Promise.resolve([]),
  ]);
  const results = [
    coreResult,
    experimentsResult,
    protocolsResult,
    journalResult,
    eventsResult,
    samplesResult,
    auditsResult,
  ];
  for (const result of results) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
  signal?.throwIfAborted();

  return [
    ...(coreResult.status === "fulfilled" && coreResult.value ? [coreResult.value] : []),
    ...(experimentsResult.status === "fulfilled" ? experimentsResult.value : []),
    ...(protocolsResult.status === "fulfilled" ? protocolsResult.value : []),
    ...(journalResult.status === "fulfilled" ? journalResult.value : []),
    ...(eventsResult.status === "fulfilled" ? eventsResult.value : []),
    ...(samplesResult.status === "fulfilled" ? samplesResult.value : []),
    ...(auditsResult.status === "fulfilled" ? auditsResult.value : []),
  ];
}

function markdownParseOptions(
  mode: MarkdownParseMode,
  relativePath: string,
): ParseMarkdownDocumentOptions {
  return mode === "strict" ? { mode, relativePath } : { mode };
}

async function readOptionalCoreEntity(
  vaultRoot: string,
  metadata: QueryRecordData | null,
  markdownMode: MarkdownParseMode,
  signal?: AbortSignal,
): Promise<CanonicalEntity | null> {
  const filePath = path.join(vaultRoot, VAULT_LAYOUT.coreDocument);

  try {
    const source = await readFile(filePath, { encoding: "utf8", signal });
    signal?.throwIfAborted();
    const document = parseMarkdownDocument(
      source,
      markdownParseOptions(markdownMode, VAULT_LAYOUT.coreDocument),
    );
    const attributes = normalizeFrontmatterAttributes("core", document.attributes);
    const title = pickString(attributes, ["title"]) ?? extractMarkdownHeading(document.body);
    const id = pickString(attributes, ["vaultId"]) ?? pickString(metadata, ["vaultId"]) ?? "core";

    return {
      entityId: id,
      primaryLookupId: id,
      lookupIds: uniqueStrings([id]),
      family: "core",
      recordClass: resolveCanonicalRecordClass("core"),
      kind: "core_document",
      status: null,
      occurredAt: pickString(attributes, ["updatedAt"]),
      date: null,
      path: VAULT_LAYOUT.coreDocument,
      title,
      body: document.body,
      attributes: {
        ...(metadata ?? {}),
        ...attributes,
      },
      frontmatter: attributes,
      links: [],
      relatedIds: [],
      stream: null,
      experimentSlug: null,
      tags: normalizeTags(attributes.tags),
    };
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }

    throw error;
  }
}

async function readExperimentEntities(
  vaultRoot: string,
  markdownMode: MarkdownParseMode,
  signal?: AbortSignal,
): Promise<CanonicalEntity[]> {
  const relativePaths = await listCanonicalExperimentMarkdownPaths(vaultRoot, signal);
  const pages = await mapWithConcurrency(
    relativePaths,
    DEFAULT_FILE_READ_CONCURRENCY,
    async (relativePath) => {
      signal?.throwIfAborted();
      const filePath = path.join(vaultRoot, relativePath);
      const source = await readFile(filePath, { encoding: "utf8", signal });
      signal?.throwIfAborted();
      const document = parseMarkdownDocument(
        source,
        markdownParseOptions(markdownMode, relativePath),
      );
      const attributes = readExperimentProtocolAttributesForQuery(
        normalizeFrontmatterAttributes(
          "experiment",
          document.attributes,
        ),
        relativePath,
      );
      const id = requireCanonicalString(
        attributes,
        "experimentId",
        relativePath,
      );
      const slug = requireCanonicalString(
        attributes,
        "slug",
        relativePath,
      );
      let expectedPath: string | null = null;
      try {
        expectedPath = experimentDocumentRelativePath(slug);
      } catch {
        expectedPath = null;
      }
      if (expectedPath !== relativePath) {
        throw new QueryVaultSourceError({
          issue: "document_path_mismatch",
          relativePath,
          field: "slug",
        });
      }
      const startedOn = pickString(attributes, ["startedOn"]);
      const title =
        pickString(attributes, ["title"]) ??
        extractMarkdownHeading(document.body) ??
        slug;
      const links: CanonicalEntity["links"] = [];

      return {
        entityId: id,
        primaryLookupId: id,
        lookupIds: uniqueStrings([id, slug]),
        family: "experiment",
        recordClass: resolveCanonicalRecordClass("experiment"),
        kind: "experiment",
        status: pickString(attributes, ["status"]),
        occurredAt: pickString(attributes, ["updatedAt"]) ?? startedOn,
        date: normalizeCanonicalDate(startedOn),
        path: relativePath,
        title,
        body: document.body,
        attributes: {
          ...attributes,
        },
        frontmatter: {
          ...attributes,
        },
        links,
        relatedIds: linkTargetIds(links),
        stream: null,
        experimentSlug: slug,
        tags: normalizeTags(attributes.tags),
      } satisfies CanonicalEntity;
    },
    signal,
  );

  return pages.sort(compareCanonicalEntities);
}

async function listCanonicalExperimentMarkdownPaths(
  vaultRoot: string,
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  const directoryPath = path.join(vaultRoot, VAULT_LAYOUT.experimentsDirectory);

  try {
    const entries = await readdir(directoryPath, { withFileTypes: true });
    signal?.throwIfAborted();
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.posix.join(VAULT_LAYOUT.experimentsDirectory, entry.name))
      .filter(isExperimentDocumentRelativePath)
      .sort((left, right) => left.localeCompare(right));
  } catch (error) {
    if (isMissingFileError(error)) {
      return [];
    }

    throw error;
  }
}

async function readProtocolEntities(
  vaultRoot: string,
  markdownMode: MarkdownParseMode,
  signal?: AbortSignal,
): Promise<CanonicalEntity[]> {
  const relativePaths = await walkRelativeFiles(
    vaultRoot,
    PROTOCOL_DIRECTORY,
    ".md",
    { signal },
  );
  const pages = await mapWithConcurrency(
    relativePaths,
    DEFAULT_FILE_READ_CONCURRENCY,
    async (relativePath) => {
      signal?.throwIfAborted();
      const filePath = path.join(vaultRoot, relativePath);
      const source = await readFile(filePath, { encoding: "utf8", signal });
      signal?.throwIfAborted();
      const document = parseMarkdownDocument(
        source,
        markdownParseOptions(markdownMode, relativePath),
      );
      const attributes = readProtocolAttributesForQuery(
        normalizeFrontmatterAttributes(
          "protocol",
          document.attributes,
        ),
        relativePath,
      );
      const id = attributes.protocolId;
      const slug = attributes.slug;
      const title = attributes.title ?? extractMarkdownHeading(document.body) ?? slug;
      const links: CanonicalEntity["links"] = [];

      return {
        entityId: id,
        primaryLookupId: id,
        lookupIds: uniqueStrings([id, slug]),
        family: "protocol",
        recordClass: resolveCanonicalRecordClass("protocol"),
        kind: PROTOCOL_DOC_TYPE,
        status: attributes.status,
        occurredAt: null,
        date: null,
        path: relativePath,
        title,
        body: document.body,
        attributes: {
          ...attributes,
        },
        frontmatter: {
          ...attributes,
        },
        links,
        relatedIds: linkTargetIds(links),
        stream: null,
        experimentSlug: null,
        tags: [],
      } satisfies CanonicalEntity;
    },
    signal,
  );

  return pages.sort(compareCanonicalEntities);
}

async function readJournalEntities(
  vaultRoot: string,
  markdownMode: MarkdownParseMode,
  signal?: AbortSignal,
): Promise<CanonicalEntity[]> {
  const relativePaths = await walkRelativeFiles(
    vaultRoot,
    VAULT_LAYOUT.journalDirectory,
    ".md",
    { signal },
  );
  const pages = await mapWithConcurrency(
    relativePaths,
    DEFAULT_FILE_READ_CONCURRENCY,
    async (relativePath) => {
      signal?.throwIfAborted();
      const filePath = path.join(vaultRoot, relativePath);
      const source = await readFile(filePath, { encoding: "utf8", signal });
      signal?.throwIfAborted();
      const document = parseMarkdownDocument(
        source,
        markdownParseOptions(markdownMode, relativePath),
      );
      const attributes = normalizeFrontmatterAttributes("journal", document.attributes);
      const date = pickString(attributes, ["dayKey"]) ?? path.basename(relativePath, ".md");
      const title =
        pickString(attributes, ["title"]) ??
        extractMarkdownHeading(document.body) ??
        date;
      const id = `journal:${date}`;
      const links = relatedToLinks(normalizeUniqueStringArray(attributes.eventIds));

      return {
        entityId: id,
        primaryLookupId: id,
        lookupIds: uniqueStrings([id, date]),
        family: "journal",
        recordClass: resolveCanonicalRecordClass("journal"),
        kind: "journal_day",
        status: pickString(attributes, ["status"]),
        occurredAt: pickString(attributes, ["updatedAt"]),
        date,
        path: relativePath,
        title,
        body: document.body,
        attributes: {
          ...attributes,
        },
        frontmatter: attributes,
        links,
        relatedIds: linkTargetIds(links),
        stream: null,
        experimentSlug: pickString(attributes, ["experimentSlug"]),
        tags: normalizeTags(attributes.tags),
      } satisfies CanonicalEntity;
    },
    signal,
  );

  return pages.sort(compareCanonicalEntities);
}

type JsonlLedgerRecordType = Exclude<JsonRecordType, "metric_sample" | "sample">;

/** The identity, ordering and revision fields of one ledger row. */
interface JsonlLedgerRowHead {
  recordType: JsonlLedgerRecordType;
  sourcePath: string;
  payload: QueryRecordData;
  kind: string;
  rawRecordId: string;
  occurredAt: string;
  displayId: string;
  primaryLookupId: string;
}

function readJsonlLedgerRowHead(
  recordType: JsonlLedgerRecordType,
  sourcePath: string,
  lineNumber: number,
  payload: QueryRecordData,
): JsonlLedgerRowHead {
  const kind =
    recordType === "audit"
      ? pickString(payload, ["kind"]) ?? "audit"
      : requireCanonicalString(
          payload,
          "kind",
          sourcePath,
          lineNumber,
        );

  const rawRecordId = requireCanonicalString(
    payload,
    "id",
    sourcePath,
    lineNumber,
  );
  const occurredAt = requireCanonicalString(
    payload,
    "occurredAt",
    sourcePath,
    lineNumber,
  );
  const identity = deriveVaultRecordIdentity(recordType, payload, rawRecordId);

  return {
    recordType,
    sourcePath,
    payload,
    kind,
    rawRecordId,
    occurredAt,
    displayId: identity.displayId,
    primaryLookupId: identity.primaryLookupId,
  };
}

function buildJsonlLedgerEntity(head: JsonlLedgerRowHead): CanonicalEntity {
  const { recordType, rawRecordId, occurredAt } = head;
  const payload = normalizeJsonRecordPayload(recordType, head.payload);
  const links = explicitCanonicalLinks(payload.links);
  const relatedIds = linkTargetIds(links);

  return {
    entityId: head.displayId,
    primaryLookupId: head.primaryLookupId,
    lookupIds: uniqueStrings([
      head.displayId,
      head.primaryLookupId,
      rawRecordId,
      ...relatedIds,
    ]),
    family: recordType,
    recordClass: resolveCanonicalRecordClass(recordType),
    kind: head.kind,
    status: pickString(payload, ["status"]),
    occurredAt,
    date: pickString(payload, ["dayKey"]) ?? normalizeCanonicalDate(occurredAt),
    path: head.sourcePath,
    title: pickString(payload, ["title", "summary"]),
    body: pickString(payload, ["note", "summary"]),
    attributes: normalizeRecordData(payload, {
      recordType,
      displayId: head.displayId,
      primaryLookupId: head.primaryLookupId,
      rawRecordId,
    }),
    frontmatter: null,
    links,
    relatedIds,
    stream: null,
    experimentSlug: pickString(payload, ["experimentSlug"]),
    tags: normalizeTags(payload.tags),
  };
}

async function readJsonlRecordFamily(
  vaultRoot: string,
  relativeDir: string,
  recordType: JsonlLedgerRecordType,
  signal?: AbortSignal,
  ledgerFiles?: ProjectionLedgerFiles,
  rawEvents = false,
): Promise<CanonicalEntity[]> {
  const entities = await readSortedJsonlRecords(
    vaultRoot,
    relativeDir,
    (sourcePath, lineNumber, rawPayload) =>
      buildJsonlLedgerEntity(
        readJsonlLedgerRowHead(recordType, sourcePath, lineNumber, rawPayload),
      ),
    signal,
    ledgerFiles,
  );

  if (recordType !== "event") return entities;
  const heads = collapseEventLedgerEntities(entities);
  return rawEvents ? heads : presentClinicalEvents(heads, await readClinicalPresentationAliases(vaultRoot, signal));
}

function presentClinicalEvents(events: CanonicalEntity[], aliases: ReadonlyMap<string, string | null>) {
  if (!aliases.size) return events;
  const byTarget = new Map<string, string[]>();
  for (const [id, target] of aliases) {
    if (target) {
      const ids = byTarget.get(target) ?? [];
      ids.push(id);
      byTarget.set(target, ids);
    }
  }
  return events.filter(event => !aliases.has(event.primaryLookupId)).map(event => {
    const ids = byTarget.get(event.primaryLookupId);
    return ids ? { ...event, lookupIds: uniqueStrings([...event.lookupIds, ...ids]), clinicalAliases: ids } : event;
  });
}

/**
 * Kind-scoped event read. Every row is still parsed and checked for its
 * required fields, and revisions collapse across all kinds in the same order
 * as the full read, so the result equals the full read filtered by kind. Only
 * the surviving rows of the requested kinds become entities.
 */
export async function readEventLedgerEntitiesOfKinds(
  vaultRoot: string,
  eventKinds: readonly string[],
  signal?: AbortSignal,
): Promise<CanonicalEntity[]> {
  const selectedKinds = new Set(eventKinds);
  const candidateIds = new Set<string>();
  const heads: JsonlLedgerRowHead[] = [];

  await forEachJsonlPayload(
    vaultRoot,
    VAULT_LAYOUT.eventLedgerDirectory,
    (sourcePath, lineNumber, rawPayload) => {
      const head = readJsonlLedgerRowHead("event", sourcePath, lineNumber, rawPayload);
      if (selectedKinds.has(head.kind)) {
        candidateIds.add(head.primaryLookupId);
      } else {
        // Keep enough to supersede a candidate without retaining another
        // kind's attachments or observation payload across shard reads.
        head.payload = { recordedAt: rawPayload.recordedAt, lifecycle: rawPayload.lifecycle };
      }
      heads.push(head);
    },
    signal,
  );

  // A later shard or a different kind can supersede a candidate. All shards
  // participate, but unrelated rows need neither normalization nor sorting.
  const aliases = await readClinicalPresentationAliases(vaultRoot, signal);
  return presentClinicalEvents(collapseEventRevisions(
    heads.filter(head => !aliases.has(head.primaryLookupId) && candidateIds.has(head.primaryLookupId)).sort(compareJsonlLedgerRowHeads),
    eventLedgerRowHeadRevisionFields,
  )
    .filter((head) => selectedKinds.has(head.kind))
    .map(buildJsonlLedgerEntity)
    .sort(compareCanonicalEntities), aliases);
}

// Mirrors compareCanonicalEntities for ledger rows, whose occurredAt is required.
function compareJsonlLedgerRowHeads(
  left: JsonlLedgerRowHead,
  right: JsonlLedgerRowHead,
): number {
  if (left.occurredAt < right.occurredAt) {
    return -1;
  }

  if (left.occurredAt > right.occurredAt) {
    return 1;
  }

  return left.displayId.localeCompare(right.displayId);
}

function eventLedgerRowHeadRevisionFields(head: JsonlLedgerRowHead) {
  return eventLedgerRevisionFields({
    eventId: head.primaryLookupId,
    data: head.payload,
    occurredAt: head.occurredAt,
    relativePath: head.sourcePath,
  });
}

export async function readMetricSampleEntities(
  vaultRoot: string,
  signal?: AbortSignal,
  ledgerFiles?: ProjectionLedgerFiles,
): Promise<CanonicalEntity[]> {
  return readSortedJsonlRecords(
    vaultRoot,
    VAULT_LAYOUT.metricSampleLedgerDirectory,
    (sourcePath, lineNumber, rawPayload) => {
      const payload = normalizeJsonRecordPayload("metric_sample", rawPayload);
      const rawRecordId = requireCanonicalString(
        payload,
        "id",
        sourcePath,
        lineNumber,
      );
      const occurredAt = requireCanonicalString(
        payload,
        "recordedAt",
        sourcePath,
        lineNumber,
      );
      const metric = requireCanonicalString(
        payload,
        "metric",
        sourcePath,
        lineNumber,
      );
      const links: CanonicalEntity["links"] = [];

      return {
        entityId: rawRecordId,
        primaryLookupId: rawRecordId,
        lookupIds: uniqueStrings([rawRecordId]),
        family: "sample",
        recordClass: resolveCanonicalRecordClass("sample"),
        kind: "metric_sample",
        status: pickString(payload, ["quality"]),
        occurredAt,
        date: pickString(payload, ["dayKey"]) ?? normalizeCanonicalDate(occurredAt),
        path: sourcePath,
        title: `${metric} metric sample`,
        body: null,
        attributes: payload,
        frontmatter: null,
        links,
        relatedIds: linkTargetIds(links),
        stream: metric,
        experimentSlug: pickString(payload, ["experimentSlug"]),
        tags: normalizeTags(payload.tags),
      };
    },
    signal,
    ledgerFiles,
  );
}

async function readSortedJsonlRecords(
  vaultRoot: string,
  relativeDir: string,
  buildEntity: (
    sourcePath: string,
    lineNumber: number,
    payload: QueryRecordData,
  ) => CanonicalEntity | null,
  signal?: AbortSignal,
  ledgerFiles?: ProjectionLedgerFiles,
): Promise<CanonicalEntity[]> {
  const entities: CanonicalEntity[] = [];

  await forEachJsonlPayload(
    vaultRoot,
    relativeDir,
    (sourcePath, lineNumber, payload) => {
      const entity = buildEntity(sourcePath, lineNumber, payload);
      if (entity) {
        entities.push(entity);
      }
    },
    signal,
    ledgerFiles,
  );

  return entities.sort(compareCanonicalEntities);
}

async function forEachJsonlPayload(
  vaultRoot: string,
  relativeDir: string,
  visit: (
    sourcePath: string,
    lineNumber: number,
    payload: QueryRecordData,
  ) => void,
  signal?: AbortSignal,
  ledgerFiles?: ProjectionLedgerFiles,
): Promise<void> {
  if (relativeDir === VAULT_LAYOUT.eventLedgerDirectory || relativeDir === VAULT_LAYOUT.auditDirectory) {
    const listSources = relativeDir === VAULT_LAYOUT.auditDirectory ? listAuditShardSources : listEventLedgerShardSources;
    const readRows = relativeDir === VAULT_LAYOUT.auditDirectory ? readAuditShardRows : readEventLedgerShardRows;
    const sources = relativeDir === VAULT_LAYOUT.eventLedgerDirectory ? ledgerFiles?.events : undefined;
    for (const source of sources ?? await listSources(vaultRoot)) {
      signal?.throwIfAborted();
      const rows = await readRows({
        vaultRoot,
        relativePath: source.logicalPath,
      }).catch((error: unknown) => {
        if (relativeDir !== VAULT_LAYOUT.auditDirectory
          || !isVaultError(error) || error.code !== "VAULT_INVALID_JSONL") throw error;
        // Keep storage parser causes (which may quote content) behind the
        // existing safe, vault-relative query-source error boundary.
        throw new QueryVaultSourceError({
          issue: "malformed_json",
          relativePath: source.logicalPath,
          lineNumber: typeof error.details.lineNumber === "number" ? error.details.lineNumber : undefined,
        });
      });
      for (const row of rows) {
        signal?.throwIfAborted();
        visit(source.logicalPath, row.lineNumber, row.value as QueryRecordData);
      }
    }
    return;
  }
  const targetDir = path.join(vaultRoot, relativeDir);

  const files = ledgerFiles?.samples ?? await listFilesByExtension(targetDir, ".jsonl", signal);
  for (const filePath of files) {
    signal?.throwIfAborted();
    const sourcePath = toPosixRelative(vaultRoot, filePath);
    await readJsonlFile(filePath, sourcePath, visit, signal);
  }
}

const FAST_JSONL_READ_MAX_BYTES = 16 * 1024 * 1024;

function visitJsonlLine(
  rawLine: string,
  sourcePath: string,
  lineNumber: number,
  visit: (
    sourcePath: string,
    lineNumber: number,
    payload: QueryRecordData,
  ) => void,
): void {
  const line = rawLine.trim();
  if (!line) {
    return;
  }

  let payload: QueryRecordData;
  try {
    payload = JSON.parse(line) as QueryRecordData;
  } catch {
    throw new QueryVaultSourceError({
      issue: "malformed_json",
      relativePath: sourcePath,
      lineNumber,
    });
  }
  visit(sourcePath, lineNumber, payload);
}

async function readJsonlFile(
  filePath: string,
  sourcePath: string,
  visit: (
    sourcePath: string,
    lineNumber: number,
    payload: QueryRecordData,
  ) => void,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const fileStat = await stat(filePath);
  signal?.throwIfAborted();

  if (fileStat.size <= FAST_JSONL_READ_MAX_BYTES) {
    const content = await readFile(filePath, { encoding: "utf8", signal });
    signal?.throwIfAborted();
    let start = 0;
    let lineNumber = 0;

    while (start < content.length) {
      signal?.throwIfAborted();
      let end = start;
      while (end < content.length) {
        const code = content.charCodeAt(end);
        if (code === 10 || code === 13) {
          break;
        }
        end += 1;
      }
      lineNumber += 1;
      visitJsonlLine(content.slice(start, end), sourcePath, lineNumber, visit);
      if (end >= content.length) {
        break;
      }
      start = content.charCodeAt(end) === 13 && content.charCodeAt(end + 1) === 10
        ? end + 2
        : end + 1;
    }
    return;
  }

  const lines = createInterface({
    crlfDelay: Infinity,
    input: createReadStream(filePath, { encoding: "utf8", signal }),
  });
  let lineNumber = 0;

  for await (const rawLine of lines) {
    signal?.throwIfAborted();
    lineNumber += 1;
    visitJsonlLine(rawLine, sourcePath, lineNumber, visit);
  }
}

async function listFilesByExtension(
  directoryPath: string,
  extension: string,
  signal?: AbortSignal,
): Promise<string[]> {
  return (await walkFiles(directoryPath, signal)).filter((entry) =>
    entry.endsWith(extension)
  );
}

async function walkFiles(
  directoryPath: string,
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  try {
    const entries = await readdir(directoryPath, { withFileTypes: true });
    signal?.throwIfAborted();
    const sorted = entries.sort((left, right) => left.name.localeCompare(right.name));
    const nested = await Promise.all(
      sorted.map((entry) => {
        const entryPath = path.join(directoryPath, entry.name);
        if (entry.isDirectory()) {
          return walkFiles(entryPath, signal);
        }
        return entry.isFile() ? [entryPath] : [];
      }),
    );
    return nested.flat();
  } catch (error) {
    if (isMissingFileError(error)) {
      return [];
    }

    throw error;
  }
}

function extractMarkdownHeading(body: string): string | null {
  const match = /^#\s+(.+)$/m.exec(body);
  return match ? match[1].trim() : null;
}

function normalizeTags(value: unknown): string[] {
  return normalizeUniqueStringArray(value);
}

function pickString(
  object: QueryRecordData | null | undefined,
  keys: readonly string[],
): string | null {
  if (!object || typeof object !== "object") {
    return null;
  }

  for (const key of keys) {
    const value = object[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }

  return null;
}

function normalizeFrontmatterAttributes(
  recordType: FrontmatterRecordType,
  attributes: QueryRecordData,
): QueryRecordData {
  const normalized = cloneRecordData(attributes);

  switch (recordType) {
    case "core":
      removeKeys(normalized, ["id", "vault_id", "updated_at"]);
      normalizeArrayField(normalized, "tags");
      return normalized;
    case "experiment":
      removeKeys(normalized, [
        "id",
        "experiment_id",
        "experimentSlug",
        "experiment_slug",
        "started_on",
        "relatedIds",
        "related_ids",
        "eventIds",
        "event_ids",
        "updated_at",
      ]);
      normalizeArrayField(normalized, "tags");
      return normalized;
    case "journal":
      removeKeys(normalized, [
        "day_key",
        "date",
        "relatedIds",
        "related_ids",
        "event_ids",
        "sample_streams",
        "experiment_slug",
        "updated_at",
      ]);
      normalizeArrayField(normalized, "tags");
      normalizeArrayField(normalized, "eventIds");
      normalizeArrayField(normalized, "sampleStreams");
      return normalized;
    case "protocol":
      removeKeys(normalized, [
        "id",
        "protocol_id",
        "protocolSlug",
        "protocol_slug",
        "revision_id",
        "content_hash",
        "created_at",
        "created_on",
        "updated_at",
      ]);
      normalizeArrayField(normalized, "tags");
      normalizeObjectArrayField(normalized, "links");
      return normalized;
    default:
      return normalized;
  }
}

function normalizeJsonRecordPayload(
  _recordType: JsonRecordType,
  payload: QueryRecordData,
): QueryRecordData {
  const normalized = cloneRecordData(payload);

  removeKeys(normalized, [
    "occurred_at",
    "recorded_at",
    "timestamp",
    "day_key",
    "experiment_id",
    "experiment_slug",
    "document_id",
    "document_path",
    "mime_type",
    "meal_id",
    "transform_id",
    "relatedIds",
    "related_ids",
    "raw_refs",
    "eventIds",
    "event_ids",
    "documentPath",
    "photoPaths",
    "audioPaths",
    "photo_paths",
    "audio_paths",
  ]);
  normalizeArrayField(normalized, "tags");
  normalizeObjectArrayField(normalized, "attachments");
  normalizeArrayField(normalized, "rawRefs");

  return normalized;
}

function normalizeRecordData(
  payload: QueryRecordData,
  meta: {
    recordType: "audit" | "event";
    displayId: string;
    primaryLookupId: string;
    rawRecordId: string;
  },
): QueryRecordData {
  const { recordType, displayId, rawRecordId } = meta;
  const data = cloneRecordData(payload);

  if (recordType === "event" && displayId !== rawRecordId) {
    data.entityId = displayId;
    data.eventIds = uniqueStrings([
      ...normalizeUniqueStringArray(data.eventIds),
      rawRecordId,
    ]);
  }

  return data;
}

function cloneRecordData(
  value: QueryRecordData | null | undefined,
): QueryRecordData {
  return value && typeof value === "object" ? { ...value } : {};
}

function requireCanonicalString(
  object: QueryRecordData | null | undefined,
  key: string,
  relativePath: string,
  lineNumber?: number,
): string {
  const value = pickString(object, [key]);
  if (value) {
    return value;
  }

  throw new QueryVaultSourceError({
    issue: "missing_field",
    relativePath,
    field: key,
    ...(lineNumber === undefined ? {} : { lineNumber }),
  });
}

function readExperimentProtocolAttributesForQuery(
  attributes: QueryRecordData,
  _relativePath: string,
): QueryRecordData {
  if (
    attributes.commonsProtocolRef === undefined &&
    attributes.protocolRef === undefined &&
    attributes.effectiveProtocolSnapshot === undefined
  ) {
    return attributes;
  }

  return { ...attributes };
}

function readProtocolAttributesForQuery(
  attributes: QueryRecordData,
  relativePath: string,
): ReturnType<typeof readProtocolFrontmatter> {
  try {
    return readProtocolFrontmatter(attributes);
  } catch {
    throw new QueryVaultSourceError({
      issue: "frontmatter_contract_invalid",
      relativePath,
    });
  }
}

function removeKeys(target: QueryRecordData, keys: readonly string[]): void {
  for (const key of keys) {
    if (key in target) {
      delete target[key];
    }
  }
}

function normalizeArrayField(target: QueryRecordData, key: string): void {
  if (key in target) {
    target[key] = normalizeUniqueStringArray(target[key]);
  }
}

function normalizeObjectArrayField(target: QueryRecordData, key: string): void {
  if (!(key in target)) {
    return;
  }

  target[key] = Array.isArray(target[key])
    ? target[key].filter((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry))
    : [];
}

function toPosixRelative(root: string, filePath: string): string {
  return path.relative(root, filePath).split(path.sep).join(path.posix.sep);
}

function isMissingFileError(error: unknown): error is NodeJS.ErrnoException {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

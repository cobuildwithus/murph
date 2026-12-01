import { ContractValidationError } from "@murphai/contracts/validation-error";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { appendFile, lstat, open as openFile, readFile, stat, unlink } from "node:fs/promises";
import { createInterface } from "node:readline";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  crc32,
  deflateRawSync,
  inflateRawSync,
} from "node:zlib";

import { HostedColdHistoryUnavailableError } from "@murphai/runtime-state/node";
import { materializeIntegrationIngestHistory, thawIntegrationIngestHistoryForAppend } from "./integration-ingest-cold-storage.ts";
import {
  addIntegrationIngestInventoryRow,
  findIntegrationIngestInventory,
  invalidateIntegrationIngestInventory,
  readIngestFileFence,
  readPlainIngestRows,
  retainIntegrationIngestInventory,
  type IntegrationIngestInventory,
  type IngestRowRange,
} from "./integration-ingest-inventory.ts";

import {
  integrationIngestReceiptSchema,
  integrationIngestRecordSchema,
  type IntegrationEvidencePart,
  type IntegrationIngestEventOutput,
  type IntegrationIngestReceipt,
  type IntegrationIngestRecord,
} from "@murphai/contracts";

import {
  prepareFileAtomic,
  prepareFileAtomicExclusive,
  writeFileAtomic,
} from "./atomic-write.ts";
import {
  compressShard,
  createShardCompressor,
  createShardDecompressor,
  isShardCompression,
  shardCompressionFromPath,
  type ShardCompression,
} from "./shard-compression.ts";
import { applyJsonlAppendTarget, INTEGRATION_INGEST_ARCHIVE_SUFFIXES } from "./write-policy.ts";
import { VAULT_LAYOUT } from "./constants.ts";
import { VaultError } from "./errors.ts";
import { isErrnoException } from "./types.ts";
import { pathExists, walkVaultFiles } from "./fs.ts";
import { toMonthlyShardRelativePath } from "./jsonl.ts";
import { assertCanonicalWriteLockScope, withCanonicalWriteLock } from "./operations/canonical-write-lock.ts";
import { resolveVaultPath } from "./path-safety.ts";

export const MAX_INTEGRATION_INGEST_PARTS = 10_000;
export const MAX_INTEGRATION_EVIDENCE_PART_BYTES = 100 * 1024 * 1024;
export const MAX_INTEGRATION_INGEST_BYTES = 100 * 1024 * 1024;
export const MAX_INTEGRATION_INGEST_JOURNAL_ROW_BYTES = 128 * 1024 * 1024;
export const MAX_INTEGRATION_INGEST_ZIP_ARCHIVE_BYTES = 128 * 1024 * 1024;
export const MAX_INTEGRATION_INGEST_ZIP_ENTRY_BYTES = 256 * 1024 * 1024;
const INTEGRATION_INGEST_TAIL_PARSE_ROWS = 64;
const INTEGRATION_INGEST_TAIL_MAX_SCAN_BYTES = 8 * 1024 * 1024;
const INTEGRATION_INGEST_TAIL_SCAN_CHUNK_BYTES = 64 * 1024;
const INTEGRATION_INGEST_APPEND_PLAN_AUTHORITY = Symbol("integration-ingest-append-plan-authority");
const INTEGRATION_INGEST_INSPECTION_AUTHORITY = Symbol("integration-ingest-inspection-authority");

export interface BuildIntegrationEvidencePartInput {
  role: string;
  fileName: string;
  mediaType: string;
  content: string;
  metadata?: Record<string, unknown>;
}

export interface BuildIntegrationIngestRecordInput {
  id: string;
  provider: string;
  accountId?: string;
  source: "manual" | "import" | "device" | "derived";
  importedAt: string;
  receipt?: unknown;
  parts: readonly IntegrationEvidencePart[];
  eventOutputs: readonly IntegrationIngestEventOutput[];
  eventIdsComplete: boolean;
  sampleIds: readonly string[];
  sampleIdsComplete: boolean;
  eventCount: number;
  sampleCount: number;
  provenance?: Record<string, unknown>;
}

export interface IntegrationIngestAppendPlan {
  readonly [INTEGRATION_INGEST_APPEND_PLAN_AUTHORITY]: true;
  archivedAmendmentShardPaths: string[];
  appendedIds: string[];
  payloads: Map<string, string>;
  targetShardPaths: string[];
}

export interface BuildIntegrationIngestAppendPlanOptions {
  allowArchivedShardAmendments?: boolean;
}

export interface IntegrationIngestInspection {
  readonly [INTEGRATION_INGEST_INSPECTION_AUTHORITY]: true;
  archivedLogicalPaths: ReadonlySet<string>;
  entriesById: ReadonlyMap<string, IntegrationIngestRecord>;
  failOpenAppendAllowed: boolean;
  historyComplete: boolean;
  inventoryCacheHit: boolean;
  invalidIds: ReadonlySet<string>;
  logicalPath: string;
  requestedIds: ReadonlySet<string>;
  observedIds: Pick<ReadonlySet<string>, "has">;
  unsafe: boolean;
  readError?: unknown;
  selectNovelEvidence(outputs?: IntegrationIngestEvidenceOutputs): NovelIntegrationIngestEvidenceSelection;
  inspectEvidence(outputs: IntegrationIngestEvidenceOutputs, retainedRoles?: ReadonlySet<string>, requireExactNovelty?: boolean): Promise<NovelIntegrationIngestEvidenceSelection>;
  inspectIds(ids: readonly string[]): Promise<IntegrationIngestInspection>;
  recordCommittedAppend(payloads: ReadonlyMap<string, string>): Promise<void>;
}

export interface ArchivedIntegrationIngestShardText {
  content: string;
}

export interface ArchivedIntegrationIngestShardContentReceipt {
  byteLength: number;
  sha256: string;
}

// Device reconciles date receipts by source time and reach back up to 14 days.
// Appending to a compressed month rewrites it, so a month stays plain until
// routine reconciles can no longer reach it. Snapshots compress it either way.
const INTEGRATION_INGEST_ARCHIVE_DELAY_MS = 16 * 24 * 60 * 60 * 1000;

export interface ArchiveClosedIntegrationIngestShardsInput {
  now?: Date;
  signal?: AbortSignal | null;
  vaultRoot: string;
}

export interface ArchiveClosedIntegrationIngestShardsResult {
  archivedByteCount: number;
  archivedShardCount: number;
  blockedShardCount: number;
  repairedShardCount: number;
  scannedShardCount: number;
  sourceByteCount: number;
}

export interface RecoverInterruptedClosedIntegrationIngestArchivesInput {
  now?: Date;
  signal?: AbortSignal | null;
  vaultRoot: string;
}

export interface RecoverInterruptedClosedIntegrationIngestArchivesResult {
  blockedConflictCount: number;
  repairedShardCount: number;
  scannedConflictCount: number;
}

export interface InspectArchivedIntegrationIngestShardAppendInput {
  expectedBaseByteLength: number;
  expectedBaseSha256: string;
  payload: Uint8Array;
  targetRelativePath: string;
  vaultRoot: string;
}

export type ArchivedIntegrationIngestShardAppendState = "applied" | "base";

export interface AppendArchivedIntegrationIngestShardInput {
  expectedBaseByteLength: number;
  expectedBaseSha256: string;
  payload: string;
  targetRelativePath: string;
  vaultRoot: string;
}

export interface AppendArchivedIntegrationIngestShardResult {
  originalSize: number;
}

export interface TruncateArchivedIntegrationIngestShardInput {
  expectedBaseByteLength: number;
  expectedBaseSha256: string;
  targetRelativePath: string;
  vaultRoot: string;
}

export interface StoredIntegrationIngestEntry {
  relativePath: string;
  record: IntegrationIngestRecord;
}

export interface IntegrationIngestEvidenceInput {
  provider: string;
  accountId?: string;
  parts: readonly IntegrationEvidencePart[];
  receipt?: IntegrationIngestReceipt;
}

export interface IntegrationIngestEvidenceOutputs {
  includeReceipt?: boolean;
  eventIdsByRole?: ReadonlyMap<string, ReadonlySet<string>>;
  sampleIds?: ReadonlySet<string>;
}

export interface NovelIntegrationIngestEvidenceSelection {
  parts: IntegrationEvidencePart[];
  receiptIsNovel: boolean;
}

interface RawIntegrationIngestJsonlRow {
  lineNumber: number;
  raw: unknown;
  relativePath: string;
  sourcePath: string;
}

type IntegrationIngestRowSourceKind = "jsonl" | ShardCompression | "zip";

interface IntegrationIngestRowSource {
  kind: IntegrationIngestRowSourceKind;
  logicalPath: string;
  sourcePath: string;
}

interface IntegrationIngestSourceByteInspection
  extends ArchivedIntegrationIngestShardContentReceipt {
  endsWithNewline: boolean;
  prefixByteLength?: number;
  prefixSha256?: string;
  tailMatches?: boolean;
}

interface ValidatedIntegrationIngestSourceReceipt
  extends ArchivedIntegrationIngestShardContentReceipt {
  endsWithNewline: boolean;
  rowCount: number;
}

interface ZipCentralDirectoryEntry {
  centralDirectoryOffset: number;
  compressedSize: number;
  compressionMethod: number;
  crc32: number;
  flags: number;
  localHeaderOffset: number;
  name: string;
  uncompressedSize: number;
}

type IntegrationIngestTailDecision = "continue" | "complete" | "unsafe";

interface IntegrationIngestTailScanResult {
  historyComplete: boolean;
  selectionComplete: boolean;
  unsafe: boolean;
}

const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const ZIP_MAX_EOCD_SEARCH_BYTES = 65_557;
const ZIP64_MARKER_16 = 0xffff;
const ZIP64_MARKER_32 = 0xffffffff;

export function integrationIngestShardPath(importedAt: string): string {
  return toMonthlyShardRelativePath(
    VAULT_LAYOUT.integrationIngestLedgerDirectory,
    importedAt,
    "importedAt",
  );
}

export function buildIntegrationEvidencePart(
  input: BuildIntegrationEvidencePartInput,
): IntegrationEvidencePart {
  const byteSize = Buffer.byteLength(input.content, "utf8");
  if (byteSize > MAX_INTEGRATION_EVIDENCE_PART_BYTES) {
    throw new VaultError(
      "INTEGRATION_EVIDENCE_PART_TOO_LARGE",
      `Integration evidence part "${input.role}" exceeds the ${MAX_INTEGRATION_EVIDENCE_PART_BYTES}-byte limit.`,
      { byteSize, role: input.role },
    );
  }

  return {
    role: input.role,
    fileName: input.fileName,
    mediaType: input.mediaType,
    content: input.content,
    byteSize,
    sha256: createHash("sha256").update(input.content, "utf8").digest("hex"),
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };
}

export function compactIntegrationIngestReceipt(value: unknown): IntegrationIngestReceipt | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new VaultError(
      "INTEGRATION_INGEST_RECEIPT_INVALID",
      "Integration ingest receipt must be an object.",
    );
  }

  const receipt = value as Record<string, unknown>;
  const parsed = integrationIngestReceiptSchema.safeParse({
    schemaVersion: receipt.schemaVersion,
    id: receipt.id,
    provider: receipt.provider,
    userId: receipt.userId,
    accountId: receipt.accountId,
    connectionId: receipt.connectionId,
    sourceKind: receipt.sourceKind,
    deliveryMode: receipt.deliveryMode,
    resourceType: receipt.resourceType,
    resourceId: receipt.resourceId,
    providerEventId: receipt.providerEventId,
    eventType: receipt.eventType,
    observedAt: receipt.observedAt,
    occurredAt: receipt.occurredAt,
    windowStart: receipt.windowStart,
    windowEnd: receipt.windowEnd,
    cursor: receipt.cursor,
    signatureVerified: receipt.signatureVerified,
    payloadHash: receipt.payloadHash,
  });
  if (!parsed.success) {
    throw new VaultError(
      "INTEGRATION_INGEST_RECEIPT_INVALID",
      "Integration ingest receipt failed contract validation.",
      { errors: parsed.error.issues.map((issue) => issue.message) },
    );
  }
  return parsed.data;
}

export function buildIntegrationIngestRecord(
  input: BuildIntegrationIngestRecordInput,
): IntegrationIngestRecord {
  if (input.parts.length > MAX_INTEGRATION_INGEST_PARTS) {
    throw new VaultError(
      "INTEGRATION_INGEST_TOO_MANY_PARTS",
      `Integration ingest may contain at most ${MAX_INTEGRATION_INGEST_PARTS} evidence parts.`,
      { partCount: input.parts.length },
    );
  }
  const totalPartBytes = input.parts.reduce((total, part) => total + part.byteSize, 0);
  if (totalPartBytes > MAX_INTEGRATION_INGEST_BYTES) {
    throw new VaultError(
      "INTEGRATION_INGEST_TOO_LARGE",
      `Integration ingest exceeds the ${MAX_INTEGRATION_INGEST_BYTES}-byte evidence limit.`,
      { totalPartBytes },
    );
  }

  const candidate = {
    schemaVersion: "murph.integration-ingest.v1" as const,
    id: input.id,
    provider: input.provider,
    ...(input.accountId ? { accountId: input.accountId } : {}),
    source: input.source,
    importedAt: input.importedAt,
    ...(input.receipt ? { receipt: compactIntegrationIngestReceipt(input.receipt) } : {}),
    parts: [...input.parts],
    outputs: {
      events: [...input.eventOutputs],
      eventIdsComplete: input.eventIdsComplete,
      sampleIds: [...input.sampleIds],
      sampleIdsComplete: input.sampleIdsComplete,
    },
    counts: {
      eventCount: input.eventCount,
      sampleCount: input.sampleCount,
    },
    ...(input.provenance && Object.keys(input.provenance).length > 0
      ? { provenance: input.provenance }
      : {}),
  };

  const parsed = integrationIngestRecordSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new VaultError(
      "INTEGRATION_INGEST_INVALID",
      "Integration ingest failed contract validation before write.",
      { errors: parsed.error.issues.map((issue) => issue.message) },
    );
  }
  assertIntegrationIngestRecordIntegrity(parsed.data);
  return parsed.data;
}

export function assertIntegrationIngestRecordIntegrity(record: IntegrationIngestRecord): void {
  let totalBytes = 0;
  for (const part of record.parts) {
    const byteSize = Buffer.byteLength(part.content, "utf8");
    const sha256 = createHash("sha256").update(part.content, "utf8").digest("hex");
    if (part.byteSize !== byteSize || part.sha256 !== sha256) {
      throw new VaultError(
        "INTEGRATION_EVIDENCE_INTEGRITY_INVALID",
        `Integration evidence part "${part.role}" failed byte-size or SHA-256 verification.`,
        { role: part.role },
      );
    }
    totalBytes += byteSize;
  }
  if (totalBytes > MAX_INTEGRATION_INGEST_BYTES) {
    throw new VaultError(
      "INTEGRATION_INGEST_TOO_LARGE",
      `Integration ingest exceeds the ${MAX_INTEGRATION_INGEST_BYTES}-byte evidence limit.`,
      { totalBytes },
    );
  }
}

export function stableSerializeIntegrationIngest(value: IntegrationIngestRecord): string {
  return JSON.stringify(stableSortJson(value));
}

export async function readIntegrationIngestEntries(
  vaultRoot: string,
): Promise<StoredIntegrationIngestEntry[]> {
  return readIntegrationIngestEntriesFromSources(
    vaultRoot,
    await listIntegrationIngestRowSources(vaultRoot),
  );
}

function integrationEvidenceFingerprint(
  part: Pick<IntegrationEvidencePart, "role" | "sha256" | "mediaType" | "metadata">,
): string {
  return JSON.stringify([
    part.role,
    part.sha256,
    part.mediaType,
    stableSortJson(part.metadata ?? null),
  ]);
}

function integrationIngestAccountMatches(
  record: Pick<IntegrationIngestRecord, "accountId">,
  accountId: string | undefined,
): boolean {
  return (record.accountId ?? null) === (accountId ?? null);
}

function integrationIngestReceiptFingerprint(
  receipt: IntegrationIngestReceipt,
  includePayloadIdentity: boolean,
): string {
  return JSON.stringify([
    ...(includePayloadIdentity ? [receipt.id, receipt.payloadHash] : []),
    receipt.sourceKind,
    receipt.deliveryMode,
    receipt.resourceType ?? null,
    receipt.resourceId ?? null,
    receipt.providerEventId ?? null,
    receipt.eventType ?? null,
    receipt.occurredAt ?? null,
    receipt.signatureVerified ?? null,
  ]);
}

function rawIntegrationEvidenceFingerprint(value: unknown): string | null {
  if (
    !isRecord(value)
    || typeof value.role !== "string"
    || typeof value.sha256 !== "string"
    || typeof value.mediaType !== "string"
  ) {
    return null;
  }

  return JSON.stringify([
    value.role,
    value.sha256,
    value.mediaType,
    stableSortJson(value.metadata ?? null),
  ]);
}

function rawIntegrationIngestReceiptFingerprint(
  value: unknown,
  includePayloadIdentity: boolean,
): string | null {
  if (
    !isRecord(value)
    || typeof value.sourceKind !== "string"
    || typeof value.deliveryMode !== "string"
    || (includePayloadIdentity
      && (typeof value.id !== "string" || typeof value.payloadHash !== "string"))
  ) {
    return null;
  }

  return JSON.stringify([
    ...(includePayloadIdentity ? [value.id, value.payloadHash] : []),
    value.sourceKind,
    value.deliveryMode,
    value.resourceType ?? null,
    value.resourceId ?? null,
    value.providerEventId ?? null,
    value.eventType ?? null,
    value.occurredAt ?? null,
    value.signatureVerified ?? null,
  ]);
}

function rawIntegrationIngestCouldProveNovelty(input: {
  raw: Record<string, unknown>;
  receiptRequiresPayloadIdentity: boolean;
  requestedFingerprints: ReadonlySet<string>;
  requestedReceiptFingerprint: string | null;
}): boolean {
  if (
    Array.isArray(input.raw.parts)
    && input.raw.parts.some((part) => {
      const fingerprint = rawIntegrationEvidenceFingerprint(part);
      return fingerprint !== null && input.requestedFingerprints.has(fingerprint);
    })
  ) {
    return true;
  }

  return input.requestedReceiptFingerprint !== null
    && rawIntegrationIngestReceiptFingerprint(
      input.raw.receipt,
      input.receiptRequiresPayloadIdentity,
    ) === input.requestedReceiptFingerprint;
}

// Validate the newest rows before filtering older bytes by delivery or payload.
// A generic receipt can match any row, so parse until it is proved.
function createIntegrationIngestRowReader(input: {
  requestedIds: ReadonlySet<string>;
  parts: readonly IntegrationEvidencePart[];
  receipt: IntegrationIngestReceipt | undefined;
  receiptRequiresPayloadIdentity: boolean;
  receiptUnproven: () => boolean;
  onSkippedRow: () => void;
  visit: (raw: unknown) => IntegrationIngestTailDecision;
}): (line: Buffer) => IntegrationIngestTailDecision {
  const payloadHashes = input.parts.map((part) => part.sha256);
  if (input.receiptRequiresPayloadIdentity && input.receipt) {
    payloadHashes.push(input.receipt.payloadHash);
  }
  const needles = [...new Set([...payloadHashes, ...input.requestedIds])].map((value) => Buffer.from(value, "utf8"));
  const parseEveryRow = (): boolean => !input.receiptRequiresPayloadIdentity && input.receiptUnproven();

  let rowsRead = 0;
  return (line) => {
    rowsRead += 1;
    if (rowsRead > INTEGRATION_INGEST_TAIL_PARSE_ROWS
      && !parseEveryRow() && !needles.some((needle) => line.includes(needle))) {
      input.onSkippedRow();
      return "continue";
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line.toString("utf8"));
    } catch {
      return "unsafe";
    }
    return input.visit(raw);
  };
}

async function scanIntegrationIngestTail(
  absolutePath: string,
  visitLine: (line: Buffer) => IntegrationIngestTailDecision,
): Promise<IntegrationIngestTailScanResult> {
  const handle = await openFile(absolutePath, "r");

  try {
    const fileStat = await handle.stat();
    if (fileStat.size === 0) {
      return {
        historyComplete: true,
        selectionComplete: false,
        unsafe: false,
      };
    }

    let bytesReadTotal = 0;
    let lineSuffixChunks: Buffer[] = [];
    let position = fileStat.size;
    let rowsVisited = 0;
    let scanByteLimit = INTEGRATION_INGEST_TAIL_MAX_SCAN_BYTES;
    let completingOversizedTailRow = false;
    let strippedTrailingNewline = false;

    const visit = (lineBytes: Buffer): IntegrationIngestTailScanResult | null => {
      rowsVisited += 1;
      if (lineBytes.length === 0) {
        return null;
      }
      const decision = visitLine(lineBytes);
      if (decision === "complete") {
        return {
          historyComplete: false,
          selectionComplete: true,
          unsafe: false,
        };
      }
      if (decision === "unsafe") {
        return {
          historyComplete: false,
          selectionComplete: false,
          unsafe: true,
        };
      }
      return null;
    };

    while (
      position > 0
      && bytesReadTotal < scanByteLimit
    ) {
      const readSize = Math.min(
        position,
        INTEGRATION_INGEST_TAIL_SCAN_CHUNK_BYTES,
        scanByteLimit - bytesReadTotal,
      );
      const chunk = Buffer.allocUnsafe(readSize);
      const readPosition = position - readSize;
      const result = await handle.read(chunk, 0, readSize, readPosition);
      if (result.bytesRead !== readSize) {
        return {
          historyComplete: false,
          selectionComplete: false,
          unsafe: true,
        };
      }

      position = readPosition;
      bytesReadTotal += result.bytesRead;
      let segmentEnd = chunk.length;
      if (!strippedTrailingNewline) {
        if (chunk[chunk.length - 1] !== 0x0a) {
          return {
            historyComplete: false,
            selectionComplete: false,
            unsafe: true,
          };
        }
        segmentEnd -= 1;
        strippedTrailingNewline = true;
      }

      while (segmentEnd > 0) {
        const newlineIndex = chunk.lastIndexOf(0x0a, segmentEnd - 1);
        if (newlineIndex < 0) {
          break;
        }
        const leadingSegment = chunk.subarray(newlineIndex + 1, segmentEnd);
        const lineChunks = leadingSegment.length > 0
          ? [leadingSegment, ...lineSuffixChunks]
          : lineSuffixChunks;
        const firstLineChunk = lineChunks[0];
        const lineBytes = lineChunks.length === 1 && firstLineChunk
          ? firstLineChunk
          : Buffer.concat(lineChunks);
        const visitResult = visit(lineBytes);
        if (visitResult) {
          return visitResult;
        }
        if (completingOversizedTailRow) {
          return {
            historyComplete: false,
            selectionComplete: false,
            unsafe: false,
          };
        }
        lineSuffixChunks = [];
        segmentEnd = newlineIndex;
      }

      if (segmentEnd > 0) {
        lineSuffixChunks.unshift(chunk.subarray(0, segmentEnd));
      }
      if (
        position > 0
        && rowsVisited === 0
        && bytesReadTotal >= scanByteLimit
        && scanByteLimit === INTEGRATION_INGEST_TAIL_MAX_SCAN_BYTES
      ) {
        // Finish only the newest oversized row before falling back to a scan.
        completingOversizedTailRow = true;
        scanByteLimit = MAX_INTEGRATION_INGEST_JOURNAL_ROW_BYTES + 1;
      }
    }

    if (
      position === 0
      && lineSuffixChunks.length > 0
    ) {
      const firstLineChunk = lineSuffixChunks[0];
      const lineBytes = lineSuffixChunks.length === 1 && firstLineChunk
        ? firstLineChunk
        : Buffer.concat(lineSuffixChunks);
      const visitResult = visit(lineBytes);
      if (visitResult) {
        return visitResult;
      }
      if (completingOversizedTailRow) {
        return {
          historyComplete: false,
          selectionComplete: false,
          unsafe: false,
        };
      }
      lineSuffixChunks = [];
    }

    return {
      historyComplete: position === 0 && lineSuffixChunks.length === 0,
      selectionComplete: false,
      unsafe: false,
    };
  } finally {
    await handle.close();
  }
}

function ingestInventoryEvidenceScope(provider: unknown, accountId: unknown): string {
  return JSON.stringify([provider, accountId ?? null]);
}

function ingestInventoryEvidenceKeys(raw: Record<string, unknown>): string[] {
  // Part and receipt fingerprints are JSON tuples of distinct lengths (4, 8, 10).
  const keys: string[] = [];
  for (const part of Array.isArray(raw.parts) ? raw.parts : []) {
    const fingerprint = rawIntegrationEvidenceFingerprint(part);
    if (fingerprint !== null) keys.push(fingerprint);
  }
  for (const includePayloadIdentity of [false, true]) {
    const fingerprint = rawIntegrationIngestReceiptFingerprint(raw.receipt, includePayloadIdentity);
    if (fingerprint !== null) keys.push(fingerprint);
  }
  return keys;
}

async function advanceIntegrationIngestInventory(
  inventory: IntegrationIngestInventory,
  payloads: ReadonlyMap<string, string>,
): Promise<void> {
  const payload = payloads.get(inventory.logicalPath);
  if (!payload) return;
  invalidateIntegrationIngestInventory(inventory.vaultRoot);
  try {
    const fence = await readIngestFileFence(inventory.vaultRoot, inventory.logicalPath);
    if ((inventory.fence.missing
      ? !fence.identity.startsWith(`${inventory.fence.identity}\0`)
      : fence.identity !== inventory.fence.identity)
      || fence.byteLength !== inventory.fence.byteLength + Buffer.byteLength(payload)
      || !payload.endsWith("\n")) return;
    let offset = inventory.fence.byteLength;
    for (const line of payload.slice(0, -1).split("\n")) {
      const raw: unknown = JSON.parse(line);
      const length = Buffer.byteLength(line);
      if (!indexInspectedIngestRow(inventory, raw, { offset, length })) return;
      offset += length + 1;
    }
    inventory.fence = fence;
    retainIntegrationIngestInventory(inventory);
  } catch {
    // Publication already succeeded. A disposable cache must not fail the import.
  }
}

async function prepareIntegrationIngestInventory(
  vaultRoot: string,
  logicalPath: string,
  sources: readonly IntegrationIngestRowSource[],
  enabled: boolean,
): Promise<{ inventory?: IntegrationIngestInventory; candidate?: IntegrationIngestInventory }> {
  if (!enabled) return {};
  if (sources.length > 1 || (sources.length === 1 && sources[0]?.kind !== "jsonl")) {
    invalidateIntegrationIngestInventory(vaultRoot);
    return {};
  }
  try {
    const fence = await readIngestFileFence(vaultRoot, logicalPath);
    return {
      inventory: findIntegrationIngestInventory(vaultRoot, logicalPath, fence),
      candidate: { vaultRoot, logicalPath, fence, byId: new Map(), byEvidence: new Map(), rowCount: 0, referenceCount: 0 },
    };
  } catch {
    invalidateIntegrationIngestInventory(vaultRoot);
    return {};
  }
}

async function retainInspectedInventory(candidate: IntegrationIngestInventory | undefined): Promise<IntegrationIngestInventory | undefined> {
  if (!candidate) return undefined;
  try {
    const fence = await readIngestFileFence(candidate.vaultRoot, candidate.logicalPath);
    if (fence.fingerprint === candidate.fence.fingerprint) {
      retainIntegrationIngestInventory(candidate);
      return candidate;
    }
  } catch {
    // Metadata read failures disable reuse; canonical inspection is still valid.
  }
  invalidateIntegrationIngestInventory(candidate.vaultRoot);
  return undefined;
}

function indexInspectedIngestRow(
  candidate: IntegrationIngestInventory,
  raw: unknown,
  range: IngestRowRange,
): string[] | undefined {
  // These are candidate offsets only. visitRaw validates requested IDs and
  // matching evidence on both the full scan and subsequent offset reads.
  if (!isRecord(raw) || typeof raw.id !== "string") return undefined;
  const keys = ingestInventoryEvidenceKeys(raw);
  return addIntegrationIngestInventoryRow(
    candidate, raw.id, range, ingestInventoryEvidenceScope(raw.provider, raw.accountId), keys,
  ) ? keys : undefined;
}

async function inspectPlainIngestRows(
  vaultRoot: string,
  source: IntegrationIngestRowSource,
  requestedIds: ReadonlySet<string>,
  invalidIds: Set<string>,
  visitRaw: (raw: unknown, evidenceKeys?: readonly string[]) => void,
  candidate: IntegrationIngestInventory | undefined,
): Promise<{ candidate: IntegrationIngestInventory | undefined; malformedHistory: boolean }> {
  let malformedHistory = false;
  await readPlainIngestRows(
    resolveVaultPath(vaultRoot, source.sourcePath).absolutePath, MAX_INTEGRATION_INGEST_JOURNAL_ROW_BYTES,
    ({ line: bytes, range, terminated }) => {
      const line = bytes.toString("utf8");
      if (!terminated) candidate = undefined;
      if (line.length === 0 || line === "\r") return;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        malformedHistory = true;
        candidate = undefined;
        for (const id of requestedIds) {
          if (line.includes(JSON.stringify(id))) invalidIds.add(id);
        }
        return;
      }
      const evidenceKeys = candidate ? indexInspectedIngestRow(candidate, raw, range) : undefined;
      if (!evidenceKeys) candidate = undefined;
      visitRaw(raw, evidenceKeys);
    },
  );
  return { candidate, malformedHistory };
}

export async function inspectIntegrationIngestHistory(
  vaultRoot: string,
  importedAt: string,
  requestedIds: ReadonlySet<string>,
  options: {
    evidence?: IntegrationIngestEvidenceInput;
    canUseTail?: (inspection: IntegrationIngestInspection) => boolean;
    useInventory?: boolean;
    deferEvidence?: boolean;
  } = {},
): Promise<IntegrationIngestInspection> {
  if (options.useInventory) assertCanonicalWriteLockScope(vaultRoot);
  const inspectedIds = new Set(requestedIds);
  requestedIds = inspectedIds;
  const logicalPath = integrationIngestShardPath(importedAt);
  const sources = await listIntegrationIngestRowSourcesForLogicalPaths(vaultRoot, [logicalPath]);
  const source = sources.length === 1 ? sources[0] : undefined;
  const evidence = options.evidence;
  const parts = evidence?.parts ?? [];
  const requestedFingerprints = new Set(parts.map(integrationEvidenceFingerprint));
  const existingFingerprints = new Set<string>();
  const existingEventLinks = new Set<string>();
  const existingSampleLinks = new Set<string>();
  const receiptRequiresPayloadIdentity = parts.length === 0;
  const requestedReceiptFingerprint = evidence?.receipt
    ? integrationIngestReceiptFingerprint(evidence.receipt, receiptRequiresPayloadIdentity)
    : null;
  let receiptIsNovel = requestedReceiptFingerprint !== null;
  let evidenceUnsafe = false;
  const entriesById = new Map<string, IntegrationIngestRecord>();
  const invalidIds = new Set<string>();
  const observedIds = new Set<string>();
  let inventory: IntegrationIngestInventory | undefined;
  let inventoryCandidate: IntegrationIngestInventory | undefined;
  const inspection: IntegrationIngestInspection = {
    [INTEGRATION_INGEST_INSPECTION_AUTHORITY]: true,
    archivedLogicalPaths: new Set(
      sources.filter((candidate) => candidate.kind !== "jsonl").map((candidate) => candidate.logicalPath),
    ),
    entriesById,
    failOpenAppendAllowed: false,
    historyComplete: sources.length === 0,
    inventoryCacheHit: false,
    invalidIds,
    logicalPath,
    observedIds,
    requestedIds: inspectedIds,
    unsafe: sources.length > 1,
    inspectIds: async (ids) => {
      const missing = ids.filter((id) => !requestedIds.has(id));
      if (missing.length === 0) return inspection;
      if (inventory) {
        for (const id of missing) inspectedIds.add(id);
        try {
          await readInventoryCandidates(missing, []);
          if (!missing.some((id) => invalidIds.has(id))) return inspection;
        } catch {
          // A duplicate, invalid row or changed fence needs the established scan.
        }
      } else if (inspection.historyComplete && missing.every((id) => !observedIds.has(id))) {
        return inspection;
      }
      invalidateIntegrationIngestInventory(vaultRoot);
      return inspectIntegrationIngestHistory(vaultRoot, importedAt, new Set([...requestedIds, ...ids]), {
        evidence: options.evidence,
      });
    },
    recordCommittedAppend: async (payloads) => {
      if (inventory) await advanceIntegrationIngestInventory(inventory, payloads);
    },
    inspectEvidence: async (outputs, retainedRoles = new Set(), requireExactNovelty = false) => {
      if (requireExactNovelty) retainedRoles = new Set();
      if (inspection.inventoryCacheHit && options.deferEvidence) {
        try {
          await readInventoryCandidates([], evidenceKeys(retainedRoles, outputs.includeReceipt !== false), () => {
            const selection = inspection.selectNovelEvidence(outputs);
            const keys = selection.parts.filter((part) => !retainedRoles.has(part.role)).map(integrationEvidenceFingerprint);
            if (selection.receiptIsNovel && requestedReceiptFingerprint !== null) keys.push(requestedReceiptFingerprint);
            return new Set(keys);
          });
        } catch {
          // Optional evidence is retained when its indexed proof is uncertain.
          evidenceUnsafe = true;
          inventory = undefined;
          inspection.inventoryCacheHit = false;
          invalidateIntegrationIngestInventory(vaultRoot);
        }
      }
      const selection = inspection.selectNovelEvidence(outputs);
      const novelParts = new Set(selection.parts);
      return {
        ...selection,
        parts: parts.filter((part) => retainedRoles.has(part.role) || novelParts.has(part)),
      };
    },
    selectNovelEvidence: (outputs = {}) => {
      const failOpen = !evidence?.accountId || inspection.unsafe || evidenceUnsafe;
      return {
        parts: failOpen ? [...parts] : parts.filter((part) => {
          const fingerprint = integrationEvidenceFingerprint(part);
          return !existingFingerprints.has(fingerprint)
            || [...(outputs.eventIdsByRole?.get(part.role) ?? [])].some((id) =>
              !existingEventLinks.has(`${fingerprint}\u0000${id}`)
            )
            || [...(outputs.sampleIds ?? [])].some((id) =>
              !existingSampleLinks.has(`${fingerprint}\u0000${id}`)
            );
        }),
        receiptIsNovel: outputs.includeReceipt !== false
          && (failOpen ? requestedReceiptFingerprint !== null : receiptIsNovel),
      };
    },
  };
  ({ inventory, candidate: inventoryCandidate } = await prepareIntegrationIngestInventory(
    vaultRoot, logicalPath, sources, options.useInventory === true,
  ));
  if (!source) {
    if (inventoryCandidate) {
      inventory = inventoryCandidate;
      retainIntegrationIngestInventory(inventory);
    }
    return inspection;
  }

  const requestedInventoryEvidenceKeys = new Set(evidenceKeys(new Set(), true));
  const visitRaw = (raw: unknown, indexedEvidenceKeys?: readonly string[]): void => {
    if (!isRecord(raw) || typeof raw.id !== "string") return;
    const requestedId = requestedIds.has(raw.id);
    const provesEvidence = evidence !== undefined
      && raw.provider === evidence.provider
      && integrationIngestAccountMatches(raw, evidence.accountId)
      && (indexedEvidenceKeys ? indexedEvidenceKeys.some((key) => requestedInventoryEvidenceKeys.has(key)) : rawIntegrationIngestCouldProveNovelty({
        raw,
        receiptRequiresPayloadIdentity,
        requestedFingerprints,
        requestedReceiptFingerprint,
      }));
    if (observedIds.has(raw.id)) {
      invalidIds.add(raw.id);
      if (requestedId) inspection.unsafe = true;
    }
    observedIds.add(raw.id);
    if (!requestedId && !provesEvidence) return;
    let record: IntegrationIngestRecord;
    try {
      record = parseIntegrationIngestRecord(raw, source.sourcePath);
      if (record.importedAt !== importedAt) assertIntegrationIngestShard(record.id, record.importedAt, logicalPath);
      assertIntegrationIngestRecordIntegrity(record);
    } catch {
      invalidIds.add(raw.id);
      if (provesEvidence) evidenceUnsafe = true;
      return;
    }
    if (requestedId) entriesById.set(record.id, record);
    if (!provesEvidence) return;
    let allPartsMatch = true;
    for (const part of record.parts) {
      const fingerprint = integrationEvidenceFingerprint(part);
      if (!requestedFingerprints.has(fingerprint)) {
        allPartsMatch = false;
        continue;
      }
      existingFingerprints.add(fingerprint);
      for (const output of record.outputs.events) {
        if (output.roles.includes(part.role)) {
          existingEventLinks.add(`${fingerprint}\u0000${output.id}`);
        }
      }
      for (const id of record.outputs.sampleIds) {
        existingSampleLinks.add(`${fingerprint}\u0000${id}`);
      }
    }
    // Only a requested id or a possible append match needs its full record.
    if (record.importedAt === importedAt && allPartsMatch) entriesById.set(record.id, record);
    if (record.receipt && integrationIngestReceiptFingerprint(
      record.receipt, receiptRequiresPayloadIdentity,
    ) === requestedReceiptFingerprint) {
      receiptIsNovel = false;
    }
  };

  async function readInventoryCandidates(
    ids: Iterable<string>, evidenceKeys: readonly string[],
    pendingEvidenceKeys: () => ReadonlySet<string> = () => new Set(evidenceKeys),
  ): Promise<void> {
    if (!inventory) return;
    const currentFence = await readIngestFileFence(vaultRoot, logicalPath);
    if (currentFence.fingerprint !== inventory.fence.fingerprint) throw new Error("Ingest inventory generation changed.");
    const idRanges = new Set<IngestRowRange>();
    for (const id of ids) {
      const range = inventory.byId.get(id);
      if (range) idRanges.add(range);
    }
    const ranges = new Map<IngestRowRange, string[]>([...idRanges].map((range) => [range, []]));
    let pendingKeys = pendingEvidenceKeys();
    const evidenceIndex = inventory.byEvidence.get(ingestInventoryEvidenceScope(evidence?.provider, evidence?.accountId));
    for (const key of evidenceKeys) {
      const matches = evidenceIndex?.get(key);
      if (!matches || !pendingKeys.has(key)) continue;
      for (const range of [matches].flat()) {
        const keys = ranges.get(range) ?? [];
        keys.push(key);
        ranges.set(range, keys);
      }
    }
    if (ranges.size === 0) return;
    const handle = await openFile(resolveVaultPath(vaultRoot, logicalPath).absolutePath, "r");
    try {
      // Missing/exhausted keys need no reads. A proof for one key must not keep
      // its older rows in play while another key still lacks output links.
      for (const [range, keys] of [...ranges].sort(([a], [b]) => b.offset - a.offset)) {
        if (!idRanges.has(range) && !keys.some((key) => pendingKeys.has(key))) continue;
        const bytes = Buffer.allocUnsafe(range.length);
        const result = await handle.read(bytes, 0, bytes.length, range.offset);
        if (result.bytesRead !== bytes.length) throw new Error("Incomplete ingest inventory read.");
        const raw: unknown = JSON.parse(bytes.toString("utf8"));
        if (!isRecord(raw) || typeof raw.id !== "string" || inventory.byId.get(raw.id) !== range) {
          throw new Error("Invalid ingest inventory candidate.");
        }
        observedIds.delete(raw.id);
        visitRaw(raw);
        pendingKeys = pendingEvidenceKeys();
      }
    } finally {
      await handle.close();
    }
  }

  function evidenceKeys(retainedRoles: ReadonlySet<string>, includeReceipt: boolean): string[] {
    const keys = parts.filter((part) => !retainedRoles.has(part.role)).map((part) =>
      integrationEvidenceFingerprint(part));
    if (includeReceipt && requestedReceiptFingerprint !== null) keys.push(
      requestedReceiptFingerprint,
    );
    return keys;
  }

  let inventoryRejected = false;
  if (inventory) {
    try {
      await readInventoryCandidates(requestedIds, options.deferEvidence ? [] : evidenceKeys(new Set(), true));
      if (invalidIds.size > 0) throw new Error("Invalid ingest ID requires a full inspection.");
      inspection.observedIds = inventory.byId;
      inspection.historyComplete = true;
      inspection.inventoryCacheHit = true;
      return inspection;
    } catch {
      invalidateIntegrationIngestInventory(vaultRoot);
      inventory = undefined;
      inventoryRejected = true;
    }
  }

  const inspectTail = async (): Promise<boolean> => {
    let skippedRows = false;
    try {
      const scan = await scanIntegrationIngestTail(
        resolveVaultPath(vaultRoot, source.sourcePath).absolutePath,
        createIntegrationIngestRowReader({
          requestedIds,
          parts,
          receipt: evidence?.receipt,
          receiptRequiresPayloadIdentity,
          receiptUnproven: () => receiptIsNovel,
          onSkippedRow: () => { skippedRows = true; },
          visit: (raw) => {
            visitRaw(raw);
            if (inspection.unsafe) return "unsafe";
            return options.canUseTail?.(inspection) ? "complete" : "continue";
          },
        }),
      );
      inspection.historyComplete = scan.historyComplete;
      inspection.unsafe ||= scan.unsafe;
      return scan.selectionComplete || (!options.useInventory && scan.historyComplete && !skippedRows && !inspection.unsafe);
    } catch {
      inspection.unsafe = true;
      return false;
    }
  };
  if (source.kind === "jsonl" && !inventoryRejected && await inspectTail()) return inspection;

  // A full scan replaces both partial proofs and validates archive integrity.
  entriesById.clear();
  invalidIds.clear();
  observedIds.clear();
  existingFingerprints.clear();
  existingEventLinks.clear();
  existingSampleLinks.clear();
  receiptIsNovel = requestedReceiptFingerprint !== null;
  evidenceUnsafe = false;
  inspection.unsafe = false;
  let malformedHistory = false;
  let readFailed = false;
  try {
    if (source.kind === "jsonl") {
      ({ candidate: inventoryCandidate, malformedHistory } = await inspectPlainIngestRows(
        vaultRoot, source, requestedIds, invalidIds, visitRaw, inventoryCandidate,
      ));
    } else {
      for await (const row of readIntegrationIngestJsonlRows(vaultRoot, [source])) {
        visitRaw(row.raw);
      }
    }
  } catch (error) {
    readFailed = true;
    inspection.readError = error;
  }
  inspection.failOpenAppendAllowed = malformedHistory
    && !inspection.unsafe && !readFailed
    && ![...requestedIds].some((id) => invalidIds.has(id));
  inspection.unsafe ||= malformedHistory || readFailed;
  inspection.historyComplete = !inspection.unsafe;
  if (inspection.historyComplete) inventory = await retainInspectedInventory(inventoryCandidate);
  return inspection;
}

async function readIntegrationIngestEntriesFromSources(
  vaultRoot: string,
  sources: readonly IntegrationIngestRowSource[],
): Promise<StoredIntegrationIngestEntry[]> {
  const entries: StoredIntegrationIngestEntry[] = [];
  const seen = new Map<string, string>();

  for await (const { raw, relativePath, sourcePath } of readIntegrationIngestJsonlRows(vaultRoot, sources)) {
    const record = parseIntegrationIngestRecord(raw, sourcePath);
    assertIntegrationIngestShard(record.id, record.importedAt, relativePath);
    assertIntegrationIngestRecordIntegrity(record);
    assertUniqueIntegrationIngestId(seen, record.id, relativePath);
    entries.push({ relativePath, record });
  }
  return entries;
}

async function readIntegrationIngestEntriesByIdFromSources(
  vaultRoot: string,
  sources: readonly IntegrationIngestRowSource[],
  ids: ReadonlySet<string>,
): Promise<StoredIntegrationIngestEntry[]> {
  if (ids.size === 0) return [];
  const entries: StoredIntegrationIngestEntry[] = [];
  const seen = new Map<string, string>();

  for await (const { raw, relativePath, sourcePath, lineNumber } of readIntegrationIngestJsonlRows(vaultRoot, sources)) {
    if (!isRecord(raw) || typeof raw.id !== "string") {
      continue;
    }
    if (!ids.has(raw.id)) {
      continue;
    }
    if (typeof raw.importedAt !== "string") {
      throw new VaultError(
        "INTEGRATION_INGEST_INVALID",
        `Integration ingest record in "${sourcePath}" is missing id or importedAt.`,
        { relativePath: sourcePath, lineNumber },
      );
    }
    assertIntegrationIngestShard(raw.id, raw.importedAt, relativePath);
    const record = parseIntegrationIngestRecord(raw, sourcePath);
    assertIntegrationIngestRecordIntegrity(record);
    assertUniqueIntegrationIngestId(seen, record.id, relativePath);
    entries.push({ relativePath, record });
  }

  return entries;
}

export async function buildIntegrationIngestAppendPlan(
  vaultRoot: string,
  records: readonly IntegrationIngestRecord[],
  options: BuildIntegrationIngestAppendPlanOptions = {},
): Promise<IntegrationIngestAppendPlan> {
  const targetShardPaths = [
    ...new Set(records.map((record) => integrationIngestShardPath(record.importedAt))),
  ].sort();
  const requestedIds = new Set(records.map((record) => record.id));
  const targetSources = await listIntegrationIngestRowSourcesForLogicalPaths(vaultRoot, targetShardPaths);
  const archivedTargets = new Set(
    targetSources
      .filter((source) => source.kind !== "jsonl")
      .map((source) => source.logicalPath),
  );
  const targetExistingEntries = await readIntegrationIngestEntriesByIdFromSources(
    vaultRoot,
    targetSources,
    requestedIds,
  );
  const existingById = new Map(
    targetExistingEntries.map((entry) =>
      [entry.record.id, entry.record] as const,
    ),
  );
  return buildIntegrationIngestAppendPlanFromExisting({
    archivedTargets,
    existingById,
    options,
    records,
    targetShardPaths,
  });
}

export function buildIntegrationIngestAppendPlanFromInspection(
  records: readonly IntegrationIngestRecord[],
  inspection: IntegrationIngestInspection,
  options: BuildIntegrationIngestAppendPlanOptions = {},
): IntegrationIngestAppendPlan {
  if (inspection[INTEGRATION_INGEST_INSPECTION_AUTHORITY] !== true) {
    throw new VaultError(
      "INTEGRATION_INGEST_INVALID",
      "Integration ingest inspection authority is invalid.",
    );
  }
  if (inspection.readError) throw inspection.readError;
  const targetShardPaths = [
    ...new Set(records.map((record) => integrationIngestShardPath(record.importedAt))),
  ].sort();
  if (
    (inspection.unsafe && !inspection.failOpenAppendAllowed)
    || targetShardPaths.length !== 1
    || targetShardPaths[0] !== inspection.logicalPath
    || records.some((record) =>
      !inspection.requestedIds.has(record.id) && !inspection.historyComplete
    )
    || records.some((record) => inspection.invalidIds.has(record.id))
    || records.some((record) =>
      !inspection.historyComplete
      && !inspection.failOpenAppendAllowed
      && !inspection.entriesById.has(record.id)
    )
  ) {
    throw new VaultError(
      "INTEGRATION_INGEST_INVALID",
      "Integration ingest inspection does not authorize this append plan.",
    );
  }
  if (records.some((record) =>
    inspection.observedIds.has(record.id) && !inspection.entriesById.has(record.id)
  )) {
    throw new VaultError(
      "INTEGRATION_INGEST_ID_CONFLICT",
      "Integration ingest id already belongs to a different delivery.",
    );
  }
  return buildIntegrationIngestAppendPlanFromExisting({
    archivedTargets: new Set(inspection.archivedLogicalPaths),
    existingById: inspection.entriesById,
    options,
    records,
    targetShardPaths,
  });
}

function buildIntegrationIngestAppendPlanFromExisting(input: {
  archivedTargets: ReadonlySet<string>;
  existingById: ReadonlyMap<string, IntegrationIngestRecord>;
  options: BuildIntegrationIngestAppendPlanOptions;
  records: readonly IntegrationIngestRecord[];
  targetShardPaths: readonly string[];
}): IntegrationIngestAppendPlan {
  const pendingById = new Map<string, IntegrationIngestRecord>();
  const archivedAmendmentShardPaths = new Set<string>();
  const payloads = new Map<string, string>();
  const appendedIds: string[] = [];

  for (const record of input.records) {
    assertIntegrationIngestRecordIntegrity(record);
    const existing = input.existingById.get(record.id) ?? pendingById.get(record.id);
    if (existing) {
      if (stableSerializeIntegrationIngest(existing) !== stableSerializeIntegrationIngest(record)) {
        throw new VaultError(
          "INTEGRATION_INGEST_ID_CONFLICT",
          `Integration ingest id "${record.id}" already exists with different content.`,
          { ingestId: record.id },
        );
      }
      continue;
    }

    pendingById.set(record.id, record);
    appendedIds.push(record.id);
    const relativePath = integrationIngestShardPath(record.importedAt);
    if (input.archivedTargets.has(relativePath)) {
      if (!input.options.allowArchivedShardAmendments) {
        throw new VaultError(
          "INTEGRATION_INGEST_SHARD_ARCHIVED",
          `Integration ingest shard "${relativePath}" is archived and cannot be appended.`,
          { ingestId: record.id, relativePath },
        );
      }
      archivedAmendmentShardPaths.add(relativePath);
    }
    const rowPayload = `${JSON.stringify(record)}\n`;
    const rowPayloadBytes = Buffer.byteLength(rowPayload, "utf8");
    if (rowPayloadBytes > MAX_INTEGRATION_INGEST_JOURNAL_ROW_BYTES) {
      throw new VaultError(
        "INTEGRATION_INGEST_ROW_TOO_LARGE",
        `Integration ingest row "${record.id}" exceeds the ${MAX_INTEGRATION_INGEST_JOURNAL_ROW_BYTES}-byte journal limit.`,
        { ingestId: record.id, rowPayloadBytes },
      );
    }
    payloads.set(relativePath, `${payloads.get(relativePath) ?? ""}${rowPayload}`);
  }

  return {
    [INTEGRATION_INGEST_APPEND_PLAN_AUTHORITY]: true,
    archivedAmendmentShardPaths: [...archivedAmendmentShardPaths].sort(),
    appendedIds,
    payloads,
    targetShardPaths: [...input.targetShardPaths],
  };
}

export function assertAuthorizedIntegrationIngestAppendPlan(
  plan: unknown,
): asserts plan is IntegrationIngestAppendPlan {
  if (
    typeof plan !== "object"
    || plan === null
    || Reflect.get(plan, INTEGRATION_INGEST_APPEND_PLAN_AUTHORITY) !== true
  ) {
    throw new VaultError(
      "INTEGRATION_INGEST_INVALID",
      "Integration ingest append plans must be created by the integration ingest planner.",
    );
  }
}

export async function parseIntegrationIngestAppendPayload(
  payload: string,
  logicalPath: string,
): Promise<IntegrationIngestRecord[]> {
  const records: IntegrationIngestRecord[] = [];
  const lines = createInterface({
    input: Readable.from([payload]),
    crlfDelay: Infinity,
  });
  const source: IntegrationIngestRowSource = {
    kind: "jsonl",
    logicalPath,
    sourcePath: logicalPath,
  };

  for await (const { raw, sourcePath } of parseIntegrationIngestJsonlLines(lines, source)) {
    const record = parseIntegrationIngestRecord(raw, sourcePath);
    assertIntegrationIngestShard(record.id, record.importedAt, logicalPath);
    assertIntegrationIngestRecordIntegrity(record);
    records.push(record);
  }
  return records;
}

export async function stageIntegrationIngestAppendPlan(
  batch: {
    stageIntegrationIngestAppendPlan(plan: IntegrationIngestAppendPlan): Promise<void>;
  },
  plan: IntegrationIngestAppendPlan,
): Promise<void> {
  await batch.stageIntegrationIngestAppendPlan(plan);
}

export async function prepareLiveIntegrationIngestAppendPayload(
  vaultRoot: string,
  targetRelativePath: string,
  payload: string,
): Promise<string> {
  await materializeIntegrationIngestHistory(vaultRoot, [targetRelativePath]);
  const target = resolveVaultPath(vaultRoot, targetRelativePath);
  if (!(await pathExists(target.absolutePath))) {
    return payload;
  }
  const targetStat = await stat(target.absolutePath);
  if (targetStat.size === 0) {
    return payload;
  }

  const handle = await openFile(target.absolutePath, "r");
  const chunks: Buffer[] = [];
  let position = targetStat.size;
  let finalRowByteLength = 0;
  try {
    while (position > 0) {
      const readLength = Math.min(INTEGRATION_INGEST_TAIL_SCAN_CHUNK_BYTES, position);
      position -= readLength;
      const chunk = Buffer.allocUnsafe(readLength);
      const { bytesRead } = await handle.read(chunk, 0, readLength, position);
      const bytes = chunk.subarray(0, bytesRead);
      const newlineIndex = bytes.lastIndexOf(0x0a);
      const rowChunk = newlineIndex >= 0 ? bytes.subarray(newlineIndex + 1) : bytes;
      chunks.push(rowChunk);
      finalRowByteLength += rowChunk.byteLength;
      if (finalRowByteLength > MAX_INTEGRATION_INGEST_JOURNAL_ROW_BYTES) {
        throw new VaultError(
          "INTEGRATION_INGEST_ROW_TOO_LARGE",
          `Final integration ingest row in "${targetRelativePath}" exceeds the journal row limit.`,
          { relativePath: targetRelativePath, rowPayloadBytes: finalRowByteLength },
        );
      }
      if (newlineIndex >= 0) {
        break;
      }
    }
  } finally {
    await handle.close();
  }

  const finalRow = Buffer.concat(chunks.reverse()).toString("utf8");
  if (finalRow.length === 0) {
    return payload;
  }
  try {
    const record = parseIntegrationIngestRecord(JSON.parse(finalRow), targetRelativePath);
    assertIntegrationIngestShard(record.id, record.importedAt, targetRelativePath);
    assertIntegrationIngestRecordIntegrity(record);
  } catch (error) {
    throw new VaultError(
      "VAULT_INVALID_JSONL",
      `Integration ingest shard "${targetRelativePath}" has an incomplete final row; append was rejected.`,
      {
        relativePath: targetRelativePath,
        cause: error instanceof Error ? error.message : String(error),
      },
    );
  }
  return `\n${payload}`;
}

export async function archiveClosedIntegrationIngestShards(
  input: ArchiveClosedIntegrationIngestShardsInput,
): Promise<ArchiveClosedIntegrationIngestShardsResult> {
  return await withCanonicalWriteLock(input.vaultRoot, async () => {
    input.signal?.throwIfAborted();
    const currentMonth = resolveIntegrationIngestArchiveCurrentMonth(input.now);
    const recovery = await recoverInterruptedClosedIntegrationIngestArchivesLocked({
      currentMonth,
      signal: input.signal ?? null,
      vaultRoot: input.vaultRoot,
    });
    const sources = (await listClosedIntegrationIngestShardSources(
      input.vaultRoot,
      resolveIntegrationIngestArchiveCurrentMonth(
        new Date((input.now ?? new Date()).getTime() - INTEGRATION_INGEST_ARCHIVE_DELAY_MS),
      ),
    )).filter((source) => source.kind !== "brotli");
    let archivedByteCount = 0;
    let archivedShardCount = 0;
    let blockedShardCount = 0;
    let sourceByteCount = 0;

    for (const source of sources) {
      const { logicalPath } = source;
      input.signal?.throwIfAborted();
      const gzipPath = `${logicalPath}.gz`;
      const zipPath = `${logicalPath}.zip`;
      if (
        (source.kind === "jsonl" && await pathExists(resolveVaultPath(input.vaultRoot, gzipPath).absolutePath))
        || (source.kind !== "jsonl" && await pathExists(resolveVaultPath(input.vaultRoot, logicalPath).absolutePath))
        || await pathExists(resolveVaultPath(input.vaultRoot, zipPath).absolutePath)
        || await pathExists(resolveVaultPath(input.vaultRoot, `${logicalPath}.br`).absolutePath)
      ) {
        blockedShardCount += 1;
        continue;
      }

      try {
        const archived = await archiveClosedIntegrationIngestShardLocked({
          source,
          signal: input.signal ?? null,
          vaultRoot: input.vaultRoot,
        });
        archivedByteCount += archived.archiveByteCount;
        archivedShardCount += 1;
        sourceByteCount += archived.sourceByteCount;
      } catch (error) {
        input.signal?.throwIfAborted();
        if (!(error instanceof VaultError)) {
          throw error;
        }
        blockedShardCount += 1;
      }
    }

    return {
      archivedByteCount,
      archivedShardCount,
      blockedShardCount,
      repairedShardCount: recovery.repairedShardCount,
      scannedShardCount: sources.length,
      sourceByteCount,
    };
  });
}

export async function recoverInterruptedClosedIntegrationIngestArchives(
  input: RecoverInterruptedClosedIntegrationIngestArchivesInput,
): Promise<RecoverInterruptedClosedIntegrationIngestArchivesResult> {
  return await withCanonicalWriteLock(input.vaultRoot, async () =>
    await recoverInterruptedClosedIntegrationIngestArchivesLocked({
      currentMonth: resolveIntegrationIngestArchiveCurrentMonth(input.now),
      signal: input.signal ?? null,
      vaultRoot: input.vaultRoot,
    })
  );
}

export async function createArchivedIntegrationIngestShardContentReceipt(
  vaultRoot: string,
  logicalPath: string,
): Promise<ArchivedIntegrationIngestShardContentReceipt | null> {
  const [source] = await listIntegrationIngestRowSourcesForLogicalPaths(vaultRoot, [logicalPath]);
  if (!source || source.kind === "jsonl") {
    return null;
  }
  return await validateArchivedIntegrationIngestSource(vaultRoot, source);
}

export async function inspectArchivedIntegrationIngestShardAppend(
  input: InspectArchivedIntegrationIngestShardAppendInput,
): Promise<ArchivedIntegrationIngestShardAppendState | null> {
  const [source] = await listIntegrationIngestRowSourcesForLogicalPaths(
    input.vaultRoot,
    [input.targetRelativePath],
  );
  if (!source || source.kind === "jsonl") {
    return null;
  }

  const inspection = await inspectIntegrationIngestSourceBytes(input.vaultRoot, source, {
    expectedTail: input.payload,
    prefixByteLength: input.expectedBaseByteLength,
  });
  if (
    inspection.prefixByteLength !== input.expectedBaseByteLength
    || inspection.prefixSha256 !== input.expectedBaseSha256
  ) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_BASE_MISMATCH",
      `Integration ingest archive "${source.sourcePath}" base content does not match the append receipt.`,
      { relativePath: source.sourcePath },
    );
  }
  if (inspection.byteLength === input.expectedBaseByteLength) {
    return "base";
  }
  if (
    inspection.byteLength
      === input.expectedBaseByteLength + input.payload.byteLength
    && inspection.tailMatches === true
  ) {
    return "applied";
  }
  throw new VaultError(
    "INTEGRATION_INGEST_ARCHIVE_BASE_MISMATCH",
    `Integration ingest archive "${source.sourcePath}" changed after the append receipt base.`,
    { relativePath: source.sourcePath },
  );
}

function resolveIntegrationIngestArchiveCurrentMonth(now: Date | undefined): string {
  const resolved = now ?? new Date();
  if (!Number.isFinite(resolved.getTime())) {
    throw new ContractValidationError("Integration ingest archive time must be a valid Date.");
  }
  return resolved.toISOString().slice(0, 7);
}

function integrationIngestMonthKeyFromLogicalPath(logicalPath: string): string | null {
  const prefix = `${VAULT_LAYOUT.integrationIngestLedgerDirectory}/`;
  if (!logicalPath.startsWith(prefix) || !logicalPath.endsWith(".jsonl")) {
    return null;
  }
  const [year, fileName, ...remaining] = logicalPath.slice(prefix.length).split("/");
  if (
    remaining.length > 0
    || !year
    || !/^\d{4}$/.test(year)
    || !fileName
  ) {
    return null;
  }
  const match = /^(\d{4})-(0[1-9]|1[0-2])\.jsonl$/.exec(fileName);
  if (!match || match[1] !== year) {
    return null;
  }
  return `${match[1]}-${match[2]}`;
}

async function listClosedIntegrationIngestShardSources(
  vaultRoot: string,
  currentMonth: string,
  includeCurrentMonth = false,
): Promise<IntegrationIngestRowSource[]> {
  const paths = await walkVaultFiles(vaultRoot, VAULT_LAYOUT.integrationIngestLedgerDirectory);
  return sortIntegrationIngestRowSources(paths
    .filter((relativePath) => [".jsonl", ".jsonl.gz", ".jsonl.br"].some((suffix) => relativePath.endsWith(suffix)))
    .map(integrationIngestRowSourceFromPath)
    .filter((source) => {
      const month = integrationIngestMonthKeyFromLogicalPath(source.logicalPath);
      return month !== null && (month < currentMonth || (includeCurrentMonth && month === currentMonth));
    }));
}

async function reconcileIntegrationIngestSources(input: {
  signal: AbortSignal | null;
  sources: readonly IntegrationIngestRowSource[];
  vaultRoot: string;
}): Promise<boolean> {
  const keep = input.sources.find((source) => source.kind === "brotli")
    ?? input.sources.find((source) => source.kind === "gzip");
  if (!keep) return false;
  const inspected = [];
  for (const source of input.sources) {
    input.signal?.throwIfAborted();
    const absolutePath = resolveVaultPath(input.vaultRoot, source.sourcePath).absolutePath;
    const before = await lstat(absolutePath);
    assertRegularIntegrationIngestArchiveFile(before, source.sourcePath);
    const args = { absolutePath, logicalPath: source.logicalPath, signal: input.signal, sourcePath: source.sourcePath };
    const receipt = source.kind === "jsonl"
      ? await validateRawIntegrationIngestSource(args)
      : await validateCompressedIntegrationIngestSource(args);
    inspected.push({ absolutePath, before, receipt, source });
  }
  const first = inspected[0]?.receipt;
  if (!first || inspected.some(({ receipt }) => !receipt.endsWithNewline
    || receipt.byteLength !== first.byteLength || receipt.sha256 !== first.sha256)) return false;
  for (const entry of inspected) {
    assertIntegrationIngestArchiveSourceUnchanged(entry.before, await lstat(entry.absolutePath), entry.source.sourcePath);
  }
  for (const entry of inspected) {
    input.signal?.throwIfAborted();
    if (entry.source !== keep) await unlink(entry.absolutePath);
  }
  return true;
}

async function recoverInterruptedClosedIntegrationIngestArchivesLocked(input: {
  currentMonth: string;
  signal: AbortSignal | null;
  vaultRoot: string;
}): Promise<RecoverInterruptedClosedIntegrationIngestArchivesResult> {
  const groups = new Map<string, IntegrationIngestRowSource[]>();
  for (const source of await listClosedIntegrationIngestShardSources(input.vaultRoot, input.currentMonth, true)) {
    const group = groups.get(source.logicalPath) ?? [];
    group.push(source);
    groups.set(source.logicalPath, group);
  }
  let repairedShardCount = 0;
  let scannedConflictCount = 0;
  for (const [logicalPath, sources] of groups) {
    input.signal?.throwIfAborted();
    if (sources.length < 2) continue;
    scannedConflictCount += 1;
    if (await pathExists(resolveVaultPath(input.vaultRoot, `${logicalPath}.zip`).absolutePath)) continue;
    try {
      if (await reconcileIntegrationIngestSources({ ...input, sources })) repairedShardCount += 1;
    } catch (error) {
      input.signal?.throwIfAborted();
      if (!(error instanceof VaultError)) throw error;
    }
  }
  return {
    blockedConflictCount: scannedConflictCount - repairedShardCount,
    repairedShardCount,
    scannedConflictCount,
  };
}

async function archiveClosedIntegrationIngestShardLocked(input: {
  source: IntegrationIngestRowSource;
  signal: AbortSignal | null;
  vaultRoot: string;
}): Promise<{ archiveByteCount: number; sourceByteCount: number }> {
  const sourceAbsolutePath = resolveVaultPath(input.vaultRoot, input.source.sourcePath).absolutePath;
  const archivePath = `${input.source.logicalPath}.br`;
  const archiveAbsolutePath = resolveVaultPath(input.vaultRoot, archivePath).absolutePath;
  const sourceStatBefore = await lstat(sourceAbsolutePath);
  assertRegularIntegrationIngestArchiveFile(sourceStatBefore, input.source.logicalPath);
  if (input.source.kind !== "jsonl") {
    await assertIntegrationIngestArchiveCompressedSize(sourceAbsolutePath, input.source.sourcePath);
  }

  const sourceReceiptHolder: {
    value?: ArchivedIntegrationIngestShardContentReceipt;
  } = {};
  await prepareFileAtomicExclusive(archiveAbsolutePath, async (tempAbsolutePath) => {
    input.signal?.throwIfAborted();
    const sourceHash = createHash("sha256");
    let sourceByteCount = 0;
    const meter = new Transform({
      transform(chunk: Buffer | string, encoding, callback) {
        try {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
          sourceByteCount += bytes.byteLength;
          if (sourceByteCount > MAX_INTEGRATION_INGEST_ZIP_ENTRY_BYTES) {
            callback(new VaultError(
              "INTEGRATION_INGEST_ARCHIVE_TOO_LARGE",
              `Integration ingest shard "${input.source.logicalPath}" exceeds the ${MAX_INTEGRATION_INGEST_ZIP_ENTRY_BYTES}-byte archive limit.`,
              { byteSize: sourceByteCount, relativePath: input.source.logicalPath },
            ));
            return;
          }
          sourceHash.update(bytes);
          callback(null, bytes);
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
        }
      },
    });
    const sourceStream = input.source.kind === "jsonl"
      ? createReadStream(sourceAbsolutePath, input.signal ? { signal: input.signal } : undefined)
      : Readable.from(readBoundedCompressedIntegrationIngestChunks(sourceAbsolutePath, input.source.sourcePath, input.signal));
    const targetStream = createWriteStream(tempAbsolutePath, {
      flags: "wx",
      mode: sourceStatBefore.mode & 0o7777,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    await pipeline([
      sourceStream,
      meter,
      createShardCompressor("brotli"),
      targetStream,
    ], { signal: input.signal ?? undefined });
    const sourceReceipt: ArchivedIntegrationIngestShardContentReceipt = {
      byteLength: sourceByteCount,
      sha256: sourceHash.digest("hex"),
    };
    sourceReceiptHolder.value = sourceReceipt;
    const validated = await validateCompressedIntegrationIngestSource({
      absolutePath: tempAbsolutePath,
      logicalPath: input.source.logicalPath,
      signal: input.signal,
      sourcePath: archivePath,
    });
    if (
      validated.byteLength !== sourceReceipt.byteLength
      || validated.sha256 !== sourceReceipt.sha256
      || (!validated.endsWithNewline && validated.byteLength > 0)
    ) {
      throw new VaultError(
        "INTEGRATION_INGEST_ARCHIVE_INVALID",
        `Integration ingest archive "${archivePath}" did not preserve the source shard exactly.`,
        { relativePath: archivePath },
      );
    }
    const sourceStatAfter = await lstat(sourceAbsolutePath);
    assertIntegrationIngestArchiveSourceUnchanged(
      sourceStatBefore,
      sourceStatAfter,
      input.source.logicalPath,
    );
  });

  const sourceReceipt = sourceReceiptHolder.value;
  if (!sourceReceipt) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${archivePath}" did not produce a source receipt.`,
      { relativePath: archivePath },
    );
  }

  try {
    await unlink(sourceAbsolutePath);
  } catch (error) {
    await unlink(archiveAbsolutePath).catch(() => undefined);
    throw error;
  }
  const archiveStat = await lstat(archiveAbsolutePath);
  assertRegularIntegrationIngestArchiveFile(archiveStat, archivePath);
  return {
    archiveByteCount: archiveStat.size,
    sourceByteCount: sourceReceipt.byteLength,
  };
}

function assertIntegrationIngestArchiveSourceUnchanged(
  before: Awaited<ReturnType<typeof stat>>,
  after: Awaited<ReturnType<typeof stat>>,
  relativePath: string,
): void {
  if (
    before.dev === after.dev
    && before.ino === after.ino
    && before.mode === after.mode
    && before.size === after.size
    && before.mtimeMs === after.mtimeMs
    && before.ctimeMs === after.ctimeMs
  ) {
    return;
  }
  throw new VaultError(
    "INTEGRATION_INGEST_ARCHIVE_SOURCE_CHANGED",
    `Integration ingest shard "${relativePath}" changed while it was being archived.`,
    { relativePath },
  );
}

function assertRegularIntegrationIngestArchiveFile(
  fileStat: Awaited<ReturnType<typeof lstat>>,
  relativePath: string,
): void {
  if (fileStat.isFile()) {
    return;
  }
  throw new VaultError(
    "INTEGRATION_INGEST_ARCHIVE_INVALID",
    `Integration ingest shard "${relativePath}" is not a regular file.`,
    { relativePath },
  );
}

async function validateRawIntegrationIngestSource(input: {
  absolutePath: string;
  logicalPath: string;
  signal: AbortSignal | null;
}): Promise<ValidatedIntegrationIngestSourceReceipt> {
  const hash = createHash("sha256");
  let byteLength = 0;
  let finalByte: number | null = null;
  const meter = new Transform({
    transform(chunk: Buffer | string, encoding, callback) {
      try {
        input.signal?.throwIfAborted();
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        byteLength += bytes.byteLength;
        if (byteLength > MAX_INTEGRATION_INGEST_ZIP_ENTRY_BYTES) {
          callback(new VaultError(
            "INTEGRATION_INGEST_ARCHIVE_TOO_LARGE",
            `Integration ingest shard "${input.logicalPath}" exceeds the ${MAX_INTEGRATION_INGEST_ZIP_ENTRY_BYTES}-byte archive limit.`,
            { byteSize: byteLength, relativePath: input.logicalPath },
          ));
          return;
        }
        hash.update(bytes);
        if (bytes.byteLength > 0) {
          finalByte = bytes[bytes.byteLength - 1] ?? null;
        }
        callback(null, bytes);
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
      }
    },
  });
  const sourceStream = createReadStream(
    input.absolutePath,
    input.signal ? { signal: input.signal } : undefined,
  );
  sourceStream.once("error", (error) => meter.destroy(error));
  meter.once("close", () => sourceStream.destroy());
  const lines = createInterface({
    input: sourceStream.pipe(meter),
    crlfDelay: Infinity,
  });
  const rowCount = await validateIntegrationIngestRows(lines, {
    kind: "jsonl",
    logicalPath: input.logicalPath,
    sourcePath: input.logicalPath,
  }, input.signal);
  return {
    byteLength,
    endsWithNewline: byteLength === 0 || finalByte === 0x0a,
    rowCount,
    sha256: hash.digest("hex"),
  };
}

async function validateCompressedIntegrationIngestSource(input: {
  absolutePath: string;
  logicalPath: string;
  signal: AbortSignal | null;
  sourcePath: string;
}): Promise<ValidatedIntegrationIngestSourceReceipt> {
  const hash = createHash("sha256");
  let byteLength = 0;
  let finalByte: number | null = null;
  const lineStream = await openCompressedIntegrationIngestLineStream(
    input.absolutePath,
    input.sourcePath,
    input.signal,
    (bytes) => {
      byteLength += bytes.byteLength;
      hash.update(bytes);
      if (bytes.byteLength > 0) {
        finalByte = bytes[bytes.byteLength - 1] ?? null;
      }
    },
  );
  const lines = createInterface({
    input: lineStream,
    crlfDelay: Infinity,
  });
  const rowCount = await validateIntegrationIngestRows(lines, {
    kind: shardCompressionFromPath(input.sourcePath),
    logicalPath: input.logicalPath,
    sourcePath: input.sourcePath,
  }, input.signal);
  return {
    byteLength,
    endsWithNewline: byteLength === 0 || finalByte === 0x0a,
    rowCount,
    sha256: hash.digest("hex"),
  };
}

async function validateIntegrationIngestRows(
  lines: AsyncIterable<string>,
  source: IntegrationIngestRowSource,
  signal: AbortSignal | null,
): Promise<number> {
  const seen = new Map<string, string>();
  let rowCount = 0;
  for await (const { raw, sourcePath } of parseIntegrationIngestJsonlLines(lines, source)) {
    signal?.throwIfAborted();
    const record = parseIntegrationIngestRecord(raw, sourcePath);
    assertIntegrationIngestShard(record.id, record.importedAt, source.logicalPath);
    assertIntegrationIngestRecordIntegrity(record);
    assertUniqueIntegrationIngestId(seen, record.id, source.logicalPath);
    rowCount += 1;
  }
  return rowCount;
}

async function inspectIntegrationIngestSourceBytes(
  vaultRoot: string,
  source: IntegrationIngestRowSource,
  options: {
    expectedTail?: Uint8Array;
    prefixByteLength?: number;
  } = {},
): Promise<IntegrationIngestSourceByteInspection> {
  const hash = createHash("sha256");
  const prefixHash = options.prefixByteLength === undefined ? null : createHash("sha256");
  const expectedTail = options.expectedTail ? Buffer.from(options.expectedTail) : null;
  let byteLength = 0;
  let finalByte: number | null = null;
  let prefixByteLength = 0;
  let tailIndex = 0;
  let tailMatches = true;

  for await (const bytes of openIntegrationIngestSourceByteChunks(vaultRoot, source)) {
    hash.update(bytes);
    if (bytes.byteLength > 0) {
      finalByte = bytes[bytes.byteLength - 1] ?? null;
    }
    if (prefixHash && options.prefixByteLength !== undefined) {
      const prefixRemaining = Math.max(0, options.prefixByteLength - prefixByteLength);
      const prefixChunkLength = Math.min(prefixRemaining, bytes.byteLength);
      if (prefixChunkLength > 0) {
        prefixHash.update(bytes.subarray(0, prefixChunkLength));
        prefixByteLength += prefixChunkLength;
      }
      if (expectedTail && prefixChunkLength < bytes.byteLength) {
        const tailChunk = bytes.subarray(prefixChunkLength);
        for (const byte of tailChunk) {
          if (tailIndex >= expectedTail.byteLength || byte !== expectedTail[tailIndex]) {
            tailMatches = false;
          }
          tailIndex += 1;
        }
      }
    }
    byteLength += bytes.byteLength;
  }

  return {
    byteLength,
    endsWithNewline: byteLength === 0 || finalByte === 0x0a,
    sha256: hash.digest("hex"),
    ...(prefixHash
      ? {
          prefixByteLength,
          prefixSha256: prefixHash.digest("hex"),
          ...(expectedTail
            ? {
                tailMatches:
                  tailMatches
                  && tailIndex === expectedTail.byteLength,
              }
            : {}),
        }
      : {}),
  };
}

async function* openIntegrationIngestSourceByteChunks(
  vaultRoot: string,
  source: IntegrationIngestRowSource,
): AsyncGenerator<Buffer> {
  const absolutePath = resolveVaultPath(vaultRoot, source.sourcePath).absolutePath;
  if (source.kind === "jsonl") {
    for await (const chunk of createReadStream(absolutePath)) {
      yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    }
    return;
  }
  if (isShardCompression(source.kind)) {
    yield* readBoundedCompressedIntegrationIngestChunks(absolutePath, source.sourcePath);
    return;
  }
  yield Buffer.from(await readZippedIntegrationIngestJsonlText(vaultRoot, source), "utf8");
}

export async function readArchivedIntegrationIngestShardText(
  vaultRoot: string,
  logicalPath: string,
): Promise<ArchivedIntegrationIngestShardText | null> {
  const [source] = await listIntegrationIngestRowSourcesForLogicalPaths(vaultRoot, [logicalPath]);
  if (!source || source.kind === "jsonl") {
    return null;
  }

  return {
    content: await readIntegrationIngestSourceText(vaultRoot, source),
  };
}

export async function appendArchivedIntegrationIngestShard({
  expectedBaseByteLength,
  expectedBaseSha256,
  payload,
  targetRelativePath,
  vaultRoot,
}: AppendArchivedIntegrationIngestShardInput): Promise<AppendArchivedIntegrationIngestShardResult> {
  await thawIntegrationIngestHistoryForAppend(vaultRoot, targetRelativePath);
  const source = await readArchivedIntegrationIngestShardSource(vaultRoot, targetRelativePath);
  const payloadBytes = Buffer.from(payload, "utf8");
  const records = await parseIntegrationIngestAppendPayload(payload, targetRelativePath);

  if (typeof expectedBaseByteLength !== "number" || typeof expectedBaseSha256 !== "string") {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_BASE_MISMATCH",
      `Integration ingest archive "${source.sourcePath}" append receipt base is required.`,
      { relativePath: source.sourcePath },
    );
  }

  const appendState = await inspectArchivedIntegrationIngestShardAppend({
    expectedBaseByteLength,
    expectedBaseSha256,
    payload: payloadBytes,
    targetRelativePath,
    vaultRoot,
  });
  if (appendState === "applied") {
    return {
      originalSize: expectedBaseByteLength,
    };
  }
  const validatedBase = await validateArchivedIntegrationIngestSource(vaultRoot, source);
  if (!validatedBase.endsWithNewline && validatedBase.byteLength > 0) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${source.sourcePath}" is not newline-terminated.`,
      { relativePath: source.sourcePath },
    );
  }

  const appendPlan = await buildIntegrationIngestAppendPlan(vaultRoot, records, {
    allowArchivedShardAmendments: true,
  });
  const appendPayload = appendPlan.payloads.get(targetRelativePath);
  const originalSize = expectedBaseByteLength;
  if (!appendPayload) {
    return {
      originalSize,
    };
  }

  if (isShardCompression(source.kind)) {
    // Rewriting the archive costs a full decompress, validation and recompress
    // per append. Restore the verified plain base once; later appends are plain
    // and idle maintenance archives the month again once it is out of reach.
    await restorePlainIntegrationIngestShard(vaultRoot, source, validatedBase);
    const target = resolveVaultPath(vaultRoot, targetRelativePath);
    await applyJsonlAppendTarget({
      target,
      readPayload: async () => appendPayload,
      appendPayload: (chunk) => appendFile(target.absolutePath, chunk, "utf8"),
    });
  } else {
    const baseContent = await readIntegrationIngestSourceText(vaultRoot, source);
    await writeIntegrationIngestArchiveText(vaultRoot, source, `${baseContent}${appendPayload}`);
  }
  return {
    originalSize,
  };
}

// Publish the identical base before retiring the archive. An interruption leaves
// either exact duplicates (handled by existing recovery) or the verified plain
// base; the existing write receipt owns append replay and rollback in both cases.
async function restorePlainIntegrationIngestShard(
  vaultRoot: string,
  source: IntegrationIngestRowSource,
  expected: ArchivedIntegrationIngestShardContentReceipt,
): Promise<void> {
  const target = resolveVaultPath(vaultRoot, source.logicalPath);
  await prepareFileAtomicExclusive(target.absolutePath, async (tempAbsolutePath) => {
    await pipeline(
      Readable.from(openIntegrationIngestSourceByteChunks(vaultRoot, source)),
      createWriteStream(tempAbsolutePath, { flags: "wx", mode: 0o600 }),
    );
    const actual = await validateRawIntegrationIngestSource({
      absolutePath: tempAbsolutePath,
      logicalPath: source.logicalPath,
      signal: null,
    });
    if (actual.byteLength !== expected.byteLength || actual.sha256 !== expected.sha256) {
      throw new VaultError(
        "INTEGRATION_INGEST_ARCHIVE_BASE_MISMATCH",
        "Restored integration ingest base does not match its validated receipt.",
        { relativePath: source.logicalPath },
      );
    }
  });
  await unlink(resolveVaultPath(vaultRoot, source.sourcePath).absolutePath);
}

export async function truncateArchivedIntegrationIngestShard({
  expectedBaseByteLength,
  expectedBaseSha256,
  targetRelativePath,
  vaultRoot,
}: TruncateArchivedIntegrationIngestShardInput): Promise<void> {
  await materializeIntegrationIngestHistory(vaultRoot, [targetRelativePath]);
  const source = await readArchivedIntegrationIngestShardSource(vaultRoot, targetRelativePath);
  const inspection = await inspectIntegrationIngestSourceBytes(vaultRoot, source, {
    prefixByteLength: expectedBaseByteLength,
  });
  if (
    inspection.byteLength < expectedBaseByteLength
    || inspection.prefixByteLength !== expectedBaseByteLength
    || inspection.prefixSha256 !== expectedBaseSha256
  ) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_BASE_MISMATCH",
      `Integration ingest archive "${source.sourcePath}" base content does not match the rollback receipt.`,
      { relativePath: source.sourcePath },
    );
  }
  if (inspection.byteLength === expectedBaseByteLength) {
    return;
  }
  if (isShardCompression(source.kind)) {
    await truncateCompressedIntegrationIngestArchive({
      source,
      truncateByteLength: expectedBaseByteLength,
      vaultRoot,
    });
  } else {
    const content = await readIntegrationIngestSourceText(vaultRoot, source);
    await writeIntegrationIngestArchiveText(
      vaultRoot,
      source,
      Buffer.from(content, "utf8").subarray(0, expectedBaseByteLength).toString("utf8"),
    );
  }
}

async function validateArchivedIntegrationIngestSource(
  vaultRoot: string,
  source: IntegrationIngestRowSource,
): Promise<ValidatedIntegrationIngestSourceReceipt> {
  const hash = createHash("sha256");
  let byteLength = 0;
  let finalByte: number | null = null;
  const measuredChunks = async function* (): AsyncGenerator<Buffer> {
    for await (const bytes of openIntegrationIngestSourceByteChunks(vaultRoot, source)) {
      byteLength += bytes.byteLength;
      hash.update(bytes);
      if (bytes.byteLength > 0) {
        finalByte = bytes[bytes.byteLength - 1] ?? null;
      }
      yield bytes;
    }
  };
  const lines = createInterface({
    input: Readable.from(measuredChunks()),
    crlfDelay: Infinity,
  });
  const rowCount = await validateIntegrationIngestRows(lines, source, null);
  return {
    byteLength,
    endsWithNewline: byteLength === 0 || finalByte === 0x0a,
    rowCount,
    sha256: hash.digest("hex"),
  };
}

/** Stream matching deliveries once across the specified monthly receipt shards. */
export async function* readIntegrationIngestsForEvents(
  vaultRoot: string,
  eventIds: ReadonlySet<string>,
  months: readonly string[],
  signal?: AbortSignal,
): AsyncGenerator<IntegrationIngestRecord> {
  const paths = months.map(integrationIngestShardPath);
  const sources = await listIntegrationIngestRowSourcesForLogicalPaths(vaultRoot, paths);
  for await (const { raw, relativePath, sourcePath } of readIntegrationIngestJsonlRows(vaultRoot, sources, { signal })) {
    signal?.throwIfAborted();
    if (!isRecord(raw) || !isRecord(raw.outputs) || !Array.isArray(raw.outputs.events)) continue;
    if (!raw.outputs.events.some(output => isRecord(output) && typeof output.id === "string" && eventIds.has(output.id))) continue;
    const record = parseIntegrationIngestRecord(raw, sourcePath);
    assertIntegrationIngestShard(record.id, record.importedAt, relativePath);
    assertIntegrationIngestRecordIntegrity(record);
    yield record;
  }
}

export async function listIntegrationIngestsForEvent(
  vaultRoot: string,
  eventId: string,
): Promise<StoredIntegrationIngestEntry[]> {
  const entries: StoredIntegrationIngestEntry[] = [];
  const seen = new Map<string, string>();
  for await (const { raw, relativePath, sourcePath } of readIntegrationIngestJsonlRows(
    vaultRoot,
    await listIntegrationIngestRowSources(vaultRoot),
  )) {
    const record = parseIntegrationIngestRecord(raw, sourcePath);
    assertIntegrationIngestShard(record.id, record.importedAt, relativePath);
    if (!record.outputs.events.some((output) => output.id === eventId)) {
      continue;
    }
    assertIntegrationIngestRecordIntegrity(record);
    assertUniqueIntegrationIngestId(seen, record.id, relativePath);
    entries.push({ relativePath, record });
  }
  return entries;
}

export async function readIntegrationIngestById(
  vaultRoot: string,
  ingestId: string,
): Promise<StoredIntegrationIngestEntry | null> {
  return (
    await readIntegrationIngestEntriesByIdFromSources(
      vaultRoot,
      await listIntegrationIngestRowSources(vaultRoot),
      new Set([ingestId]),
    )
  )[0] ?? null;
}

export function readIntegrationEvidencePart(
  record: IntegrationIngestRecord,
  role: string,
): IntegrationEvidencePart | null {
  assertIntegrationIngestRecordIntegrity(record);
  return record.parts.find((candidate) => candidate.role === role) ?? null;
}

function stableSortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableSortJson);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stableSortJson(entry)]),
    );
  }
  return value;
}

async function* readIntegrationIngestJsonlRows(
  vaultRoot: string,
  sources: readonly IntegrationIngestRowSource[],
  options: {
    signal?: AbortSignal | null;
  } = {},
): AsyncGenerator<RawIntegrationIngestJsonlRow> {
  for (const source of sortIntegrationIngestRowSources(sources)) {
    options.signal?.throwIfAborted();
    const absolutePath = resolveVaultPath(vaultRoot, source.sourcePath).absolutePath;
    if (!(await pathExists(absolutePath))) {
      continue;
    }
    const lines = createInterface({
      input: await openIntegrationIngestLineStream(vaultRoot, source, options.signal ?? null),
      crlfDelay: Infinity,
    });
    yield* parseIntegrationIngestJsonlLines(lines, source);
  }
}

async function* parseIntegrationIngestJsonlLines(
  lines: AsyncIterable<string>,
  source: IntegrationIngestRowSource,
): AsyncGenerator<RawIntegrationIngestJsonlRow> {
  let lineNumber = 0;
  let retainedArchiveRowError: VaultError | null = null;
  const lineIterator = lines[Symbol.asyncIterator]();
  let iteratorNeedsClose = true;

  try {
    while (true) {
      let nextLine: IteratorResult<string>;
      try {
        nextLine = await lineIterator.next();
      } catch (error) {
        iteratorNeedsClose = false;
        throw error;
      }
      if (nextLine.done) {
        iteratorNeedsClose = false;
        break;
      }

      const line = nextLine.value;
      lineNumber += 1;
      if (line.length === 0) continue;
      const lineBytes = Buffer.byteLength(line, "utf8");
      if (lineBytes > MAX_INTEGRATION_INGEST_JOURNAL_ROW_BYTES) {
        const error = new VaultError(
          "INTEGRATION_INGEST_ROW_TOO_LARGE",
          `Integration ingest row in "${source.sourcePath}" exceeds the ${MAX_INTEGRATION_INGEST_JOURNAL_ROW_BYTES}-byte journal limit.`,
          { lineNumber, relativePath: source.sourcePath, rowPayloadBytes: lineBytes },
        );
        if (isShardCompression(source.kind)) {
          retainedArchiveRowError ??= error;
          continue;
        }
        throw error;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch (error) {
        const invalidJson = new VaultError("VAULT_INVALID_JSONL", `Invalid JSON on line ${lineNumber}.`, {
          relativePath: source.sourcePath,
          lineNumber,
          cause: error instanceof Error ? error.message : String(error),
        });
        if (isShardCompression(source.kind)) {
          retainedArchiveRowError ??= invalidJson;
          continue;
        }
        throw invalidJson;
      }
      yield {
        lineNumber,
        raw,
        relativePath: source.logicalPath,
        sourcePath: source.sourcePath,
      };
    }
  } finally {
    if (iteratorNeedsClose && isShardCompression(source.kind)) {
      try {
        while (!(await lineIterator.next()).done) {
          // Keep the decompressor error owner alive when a row consumer fails early.
        }
      } catch {
        // Preserve the consumer's original typed row error.
      }
    } else if (iteratorNeedsClose) {
      await lineIterator.return?.();
    }
  }

  if (retainedArchiveRowError) {
    throw retainedArchiveRowError;
  }
}

async function openIntegrationIngestLineStream(
  vaultRoot: string,
  source: IntegrationIngestRowSource,
  signal: AbortSignal | null = null,
): Promise<NodeJS.ReadableStream> {
  if (source.kind === "jsonl") {
    const absolutePath = resolveVaultPath(vaultRoot, source.sourcePath).absolutePath;
    return createReadStream(absolutePath, {
      encoding: "utf8",
      ...(signal ? { signal } : {}),
    });
  }
  if (isShardCompression(source.kind)) {
    const absolutePath = resolveVaultPath(vaultRoot, source.sourcePath).absolutePath;
    return await openCompressedIntegrationIngestLineStream(
      absolutePath,
      source.sourcePath,
      signal,
    );
  }
  return Readable.from([await readIntegrationIngestSourceText(vaultRoot, source)]);
}

async function listIntegrationIngestRowSources(
  vaultRoot: string,
): Promise<IntegrationIngestRowSource[]> {
  await materializeIntegrationIngestHistory(vaultRoot);
  const extensions = [".jsonl", ...INTEGRATION_INGEST_ARCHIVE_SUFFIXES.map((suffix) => `.jsonl${suffix}`)];
  const paths = await walkVaultFiles(vaultRoot, VAULT_LAYOUT.integrationIngestLedgerDirectory);
  return resolveIntegrationIngestShardRepresentations(
    vaultRoot,
    sortIntegrationIngestRowSources(paths
      .filter((sourcePath) => extensions.some((extension) => sourcePath.endsWith(extension)))
      .map(integrationIngestRowSourceFromPath)),
  );
}

async function listIntegrationIngestRowSourcesForLogicalPaths(
  vaultRoot: string,
  logicalPaths: readonly string[],
): Promise<IntegrationIngestRowSource[]> {
  const sources: IntegrationIngestRowSource[] = [];
  for (const logicalPath of [...new Set(logicalPaths)].sort()) {
    sources.push(...await readIntegrationIngestShardSources(vaultRoot, logicalPath));
  }
  return resolveIntegrationIngestShardRepresentations(vaultRoot, sortIntegrationIngestRowSources(sources));
}

async function readIntegrationIngestShardSources(
  vaultRoot: string,
  logicalPath: string,
): Promise<IntegrationIngestRowSource[]> {
  await materializeIntegrationIngestHistory(vaultRoot, [logicalPath]);
  const sources: IntegrationIngestRowSource[] = [];
  for (const sourcePath of [logicalPath, ...INTEGRATION_INGEST_ARCHIVE_SUFFIXES.map((suffix) => `${logicalPath}${suffix}`)]) {
    if (await pathExists(resolveVaultPath(vaultRoot, sourcePath).absolutePath)) {
      sources.push(integrationIngestRowSourceFromPath(sourcePath));
    }
  }
  return sources;
}

function integrationIngestRowSourceFromPath(sourcePath: string): IntegrationIngestRowSource {
  if (sourcePath.endsWith(".jsonl.br")) {
    return { kind: "brotli", logicalPath: sourcePath.slice(0, -3), sourcePath };
  }
  if (sourcePath.endsWith(".jsonl.gz")) {
    return {
      kind: "gzip",
      logicalPath: sourcePath.slice(0, -".gz".length),
      sourcePath,
    };
  }
  if (sourcePath.endsWith(".jsonl.zip")) {
    return {
      kind: "zip",
      logicalPath: sourcePath.slice(0, -".zip".length),
      sourcePath,
    };
  }
  return {
    kind: "jsonl",
    logicalPath: sourcePath,
    sourcePath,
  };
}

async function readArchivedIntegrationIngestShardSource(
  vaultRoot: string,
  logicalPath: string,
): Promise<IntegrationIngestRowSource> {
  const [source] = await listIntegrationIngestRowSourcesForLogicalPaths(vaultRoot, [logicalPath]);
  if (!source || source.kind === "jsonl") {
    throw new VaultError(
      "INTEGRATION_INGEST_SHARD_ARCHIVED",
      `Integration ingest shard "${logicalPath}" is not archived.`,
      { relativePath: logicalPath },
    );
  }
  return source;
}

async function readIntegrationIngestSourceText(
  vaultRoot: string,
  source: IntegrationIngestRowSource,
): Promise<string> {
  const absolutePath = resolveVaultPath(vaultRoot, source.sourcePath).absolutePath;
  if (source.kind === "jsonl") {
    return readFile(absolutePath, "utf8");
  }
  if (isShardCompression(source.kind)) {
    return readCompressedIntegrationIngestJsonlText(absolutePath, source.sourcePath);
  }
  return readZippedIntegrationIngestJsonlText(vaultRoot, source);
}

async function writeIntegrationIngestArchiveText(
  vaultRoot: string,
  source: IntegrationIngestRowSource,
  content: string,
): Promise<void> {
  if (source.kind === "jsonl") {
    throw new VaultError(
      "INTEGRATION_INGEST_SHARD_ARCHIVED",
      `Integration ingest shard "${source.logicalPath}" is not archived.`,
      { relativePath: source.logicalPath },
    );
  }

  const archivePath = resolveVaultPath(vaultRoot, source.sourcePath).absolutePath;
  if (isShardCompression(source.kind)) {
    const archive = compressShard(content, source.kind);
    assertIntegrationIngestArchiveReplacementSize(content, archive, source.sourcePath);
    await writeFileAtomic(archivePath, archive);
    return;
  }
  const archive = createSingleEntryIntegrationIngestZipArchive(
    source.logicalPath.split("/").at(-1) ?? "",
    content,
  );
  assertIntegrationIngestArchiveReplacementSize(content, archive, source.sourcePath);
  await writeFileAtomic(
    archivePath,
    archive,
  );
}

// Rolls back an uncommitted tail that is already inside the archive.
async function truncateCompressedIntegrationIngestArchive(input: {
  source: IntegrationIngestRowSource;
  truncateByteLength: number;
  vaultRoot: string;
}): Promise<void> {
  if (!isShardCompression(input.source.kind)) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_UNSUPPORTED",
      `Integration ingest archive "${input.source.sourcePath}" is not a streaming archive.`,
      { relativePath: input.source.sourcePath },
    );
  }

  const archivePath = resolveVaultPath(input.vaultRoot, input.source.sourcePath).absolutePath;
  await prepareFileAtomic(archivePath, async (tempAbsolutePath) => {
    const outputHash = createHash("sha256");
    let outputByteLength = 0;
    const outputChunks = async function* (): AsyncGenerator<Buffer> {
      let remaining = input.truncateByteLength;
      for await (const chunk of readBoundedCompressedIntegrationIngestChunks(
        archivePath,
        input.source.sourcePath,
      )) {
        if (remaining <= 0) {
          break;
        }
        const output = chunk.subarray(0, Math.min(chunk.byteLength, remaining));
        if (output.byteLength > 0) {
          outputHash.update(output);
          outputByteLength += output.byteLength;
          remaining -= output.byteLength;
          yield output;
        }
      }
      if (remaining !== 0) {
        throw new VaultError(
          "INTEGRATION_INGEST_ARCHIVE_BASE_MISMATCH",
          `Integration ingest archive "${input.source.sourcePath}" is smaller than the rollback base.`,
          { relativePath: input.source.sourcePath },
        );
      }
    };

    await pipeline(
      Readable.from(outputChunks()),
      createShardCompressor(shardCompressionFromPath(input.source.sourcePath)),
      createWriteStream(tempAbsolutePath, { flags: "wx", mode: 0o600 }),
    );
    const expectedReceipt = {
      byteLength: outputByteLength,
      sha256: outputHash.digest("hex"),
    };
    const validated = await validateCompressedIntegrationIngestSource({
      absolutePath: tempAbsolutePath,
      logicalPath: input.source.logicalPath,
      signal: null,
      sourcePath: input.source.sourcePath,
    });
    if (
      validated.byteLength !== expectedReceipt.byteLength
      || validated.sha256 !== expectedReceipt.sha256
      || (!validated.endsWithNewline && validated.byteLength > 0)
    ) {
      throw new VaultError(
        "INTEGRATION_INGEST_ARCHIVE_INVALID",
        `Integration ingest archive "${input.source.sourcePath}" failed rewrite verification.`,
        { relativePath: input.source.sourcePath },
      );
    }
  });
}

function sortIntegrationIngestRowSources(
  sources: readonly IntegrationIngestRowSource[],
): IntegrationIngestRowSource[] {
  return [...sources].sort((left, right) => {
    const logicalComparison = left.logicalPath.localeCompare(right.logicalPath);
    if (logicalComparison !== 0) return logicalComparison;
    return integrationIngestSourceKindOrder(left.kind) - integrationIngestSourceKindOrder(right.kind)
      || left.sourcePath.localeCompare(right.sourcePath);
  });
}

function integrationIngestSourceKindOrder(kind: IntegrationIngestRowSourceKind): number {
  if (kind === "jsonl") return 0;
  if (kind === "gzip") return 1;
  if (kind === "brotli") return 2;
  return 3;
}

async function readCompressedIntegrationIngestJsonlText(
  absolutePath: string,
  relativePath: string,
): Promise<string> {
  return readBoundedIntegrationIngestArchiveText(
    readBoundedCompressedIntegrationIngestChunks(absolutePath, relativePath),
    relativePath,
    shardCompressionFromPath(relativePath),
  );
}

async function openCompressedIntegrationIngestLineStream(
  absolutePath: string,
  relativePath: string,
  signal: AbortSignal | null = null,
  inspectChunk?: (chunk: Buffer) => void,
): Promise<NodeJS.ReadableStream> {
  await assertIntegrationIngestArchiveCompressedSize(absolutePath, relativePath);
  return Readable.from(
    readBoundedIntegrationIngestArchiveChunks(
      createCompressedIntegrationIngestReadStream(absolutePath, relativePath, signal),
      relativePath,
      shardCompressionFromPath(relativePath),
      signal,
      inspectChunk,
    ),
  );
}

async function* readBoundedCompressedIntegrationIngestChunks(
  absolutePath: string,
  relativePath: string,
  signal: AbortSignal | null = null,
): AsyncGenerator<Buffer> {
  await assertIntegrationIngestArchiveCompressedSize(absolutePath, relativePath);
  yield* readBoundedIntegrationIngestArchiveChunks(
    createCompressedIntegrationIngestReadStream(absolutePath, relativePath, signal),
    relativePath,
    shardCompressionFromPath(relativePath),
    signal,
  );
}

function createCompressedIntegrationIngestReadStream(
  absolutePath: string,
  relativePath: string,
  signal: AbortSignal | null,
): NodeJS.ReadableStream {
  const compressed = createReadStream(
    absolutePath,
    signal ? { signal } : undefined,
  );
  const decompressor = createShardDecompressor(shardCompressionFromPath(relativePath));
  compressed.once("error", (error) => decompressor.destroy(error));
  decompressor.once("close", () => compressed.destroy());
  return compressed.pipe(decompressor);
}

async function assertIntegrationIngestArchiveCompressedSize(
  absolutePath: string,
  relativePath: string,
): Promise<void> {
  const archiveStat = await lstat(absolutePath);
  if (!archiveStat.isFile()) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${relativePath}" is not a regular file.`,
      { relativePath },
    );
  }
  if (archiveStat.size > MAX_INTEGRATION_INGEST_ZIP_ARCHIVE_BYTES) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_TOO_LARGE",
      `Integration ingest archive "${relativePath}" exceeds the ${MAX_INTEGRATION_INGEST_ZIP_ARCHIVE_BYTES}-byte compressed size limit.`,
      { byteSize: archiveStat.size, relativePath },
    );
  }
}

async function* readBoundedIntegrationIngestArchiveChunks(
  chunks: AsyncIterable<Buffer | string>,
  relativePath: string,
  archiveKind: ShardCompression | "zip",
  signal: AbortSignal | null = null,
  inspectChunk?: (chunk: Buffer) => void,
): AsyncGenerator<Buffer> {
  let byteSize = 0;

  try {
    for await (const chunk of chunks) {
      signal?.throwIfAborted();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      byteSize += buffer.byteLength;
      if (byteSize > MAX_INTEGRATION_INGEST_ZIP_ENTRY_BYTES) {
        throw new VaultError(
          "INTEGRATION_INGEST_ARCHIVE_TOO_LARGE",
          `Integration ingest archive "${relativePath}" exceeds the ${MAX_INTEGRATION_INGEST_ZIP_ENTRY_BYTES}-byte uncompressed size limit.`,
          { byteSize, relativePath },
        );
      }
      inspectChunk?.(buffer);
      yield buffer;
    }
  } catch (error) {
    signal?.throwIfAborted();
    // A failed read proves nothing about the archive; only decoding can.
    if (error instanceof VaultError || (isErrnoException(error) && error.syscall !== undefined)) {
      throw error;
    }
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${relativePath}" contains invalid ${archiveKind} data.`,
      { relativePath },
    );
  }
}

async function readBoundedIntegrationIngestArchiveText(
  chunks: AsyncIterable<Buffer | string>,
  relativePath: string,
  archiveKind: ShardCompression | "zip",
): Promise<string> {
  const buffers: Buffer[] = [];
  let byteSize = 0;

  for await (const buffer of readBoundedIntegrationIngestArchiveChunks(
    chunks,
    relativePath,
    archiveKind,
  )) {
    byteSize += buffer.byteLength;
    buffers.push(buffer);
  }

  return Buffer.concat(buffers, byteSize).toString("utf8");
}

async function readZippedIntegrationIngestJsonlText(
  vaultRoot: string,
  source: IntegrationIngestRowSource,
): Promise<string> {
  const archivePath = resolveVaultPath(vaultRoot, source.sourcePath).absolutePath;
  const archiveStat = await stat(archivePath);
  if (archiveStat.size > MAX_INTEGRATION_INGEST_ZIP_ARCHIVE_BYTES) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_TOO_LARGE",
      `Integration ingest archive "${source.sourcePath}" exceeds the ${MAX_INTEGRATION_INGEST_ZIP_ARCHIVE_BYTES}-byte compressed size limit.`,
      { byteSize: archiveStat.size, relativePath: source.sourcePath },
    );
  }
  const archive = await readFile(archivePath);
  const entry = selectZippedIntegrationIngestJsonlEntry(archive, source);
  assertZippedIntegrationIngestEntrySize(entry, source.sourcePath);
  const localHeaderOffset = entry.localHeaderOffset;
  if (localHeaderOffset !== 0) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${source.sourcePath}" has hidden bytes before its JSONL entry.`,
      { relativePath: source.sourcePath },
    );
  }
  assertZipReadableRange(archive, localHeaderOffset, 30, source.sourcePath);
  if (archive.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_FILE_HEADER_SIGNATURE) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${source.sourcePath}" has an invalid local file header.`,
      { relativePath: source.sourcePath },
    );
  }
  if ((entry.flags & 0x1) !== 0) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_UNSUPPORTED",
      `Integration ingest archive "${source.sourcePath}" contains an encrypted entry.`,
      { relativePath: source.sourcePath },
    );
  }

  const fileNameLength = archive.readUInt16LE(localHeaderOffset + 26);
  const extraLength = archive.readUInt16LE(localHeaderOffset + 28);
  if (extraLength !== 0) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${source.sourcePath}" has hidden local header metadata.`,
      { relativePath: source.sourcePath },
    );
  }
  const localNameStart = localHeaderOffset + 30;
  const localNameEnd = localNameStart + fileNameLength;
  assertZipReadableRange(archive, localNameStart, fileNameLength, source.sourcePath);
  const localName = archive.subarray(localNameStart, localNameEnd).toString("utf8").replaceAll("\\", "/");
  if (localName !== entry.name) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${source.sourcePath}" local file header does not match its central directory.`,
      { relativePath: source.sourcePath },
    );
  }
  const contentOffset = localHeaderOffset + 30 + fileNameLength + extraLength;
  assertZipReadableRange(archive, contentOffset, entry.compressedSize, source.sourcePath);
  if (contentOffset + entry.compressedSize !== entry.centralDirectoryOffset) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${source.sourcePath}" has hidden bytes before its central directory.`,
      { relativePath: source.sourcePath },
    );
  }
  const compressed = archive.subarray(contentOffset, contentOffset + entry.compressedSize);
  const content = unzipIntegrationIngestEntry(compressed, entry, source.sourcePath);
  if (content.byteLength !== entry.uncompressedSize) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${source.sourcePath}" has an invalid uncompressed size.`,
      { relativePath: source.sourcePath },
    );
  }
  if ((crc32(content) >>> 0) !== entry.crc32) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${source.sourcePath}" failed CRC-32 verification.`,
      { relativePath: source.sourcePath },
    );
  }
  return content.toString("utf8");
}

function selectZippedIntegrationIngestJsonlEntry(
  archive: Buffer,
  source: IntegrationIngestRowSource,
): ZipCentralDirectoryEntry {
  const entries = readZipCentralDirectory(archive, source.sourcePath);
  const expectedName = source.logicalPath.split("/").at(-1) ?? "";
  if (entries.length === 1 && entries[0]?.name === expectedName) {
    return entries[0] as ZipCentralDirectoryEntry;
  }
  throw new VaultError(
    "INTEGRATION_INGEST_ARCHIVE_INVALID",
    `Integration ingest archive "${source.sourcePath}" must contain exactly one entry named "${expectedName}".`,
    { relativePath: source.sourcePath, entryCount: entries.length },
  );
}

function readZipCentralDirectory(
  archive: Buffer,
  relativePath: string,
): ZipCentralDirectoryEntry[] {
  const eocdOffset = findZipEndOfCentralDirectory(archive);
  if (eocdOffset < 0) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${relativePath}" is missing a ZIP central directory.`,
      { relativePath },
    );
  }
  assertZipReadableRange(archive, eocdOffset, 22, relativePath);
  const diskNumber = archive.readUInt16LE(eocdOffset + 4);
  const centralDirectoryDisk = archive.readUInt16LE(eocdOffset + 6);
  const diskEntryCount = archive.readUInt16LE(eocdOffset + 8);
  const entryCount = archive.readUInt16LE(eocdOffset + 10);
  const centralDirectorySize = archive.readUInt32LE(eocdOffset + 12);
  const centralDirectoryOffset = archive.readUInt32LE(eocdOffset + 16);
  const commentLength = archive.readUInt16LE(eocdOffset + 20);
  if (
    diskNumber !== 0
    || centralDirectoryDisk !== 0
    || diskEntryCount !== entryCount
    || entryCount === ZIP64_MARKER_16
    || centralDirectorySize === ZIP64_MARKER_32
    || centralDirectoryOffset === ZIP64_MARKER_32
  ) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_UNSUPPORTED",
      `Integration ingest archive "${relativePath}" uses an unsupported ZIP variant.`,
      { relativePath },
    );
  }
  if (commentLength !== 0 || eocdOffset + 22 !== archive.byteLength) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${relativePath}" has an invalid ZIP comment length.`,
      { relativePath },
    );
  }

  const entries: ZipCentralDirectoryEntry[] = [];
  let offset = centralDirectoryOffset;
  const centralDirectoryEnd = centralDirectoryOffset + centralDirectorySize;
  if (centralDirectoryEnd !== eocdOffset) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${relativePath}" has hidden central directory padding.`,
      { relativePath },
    );
  }
  assertZipReadableRange(archive, centralDirectoryOffset, centralDirectorySize, relativePath);
  for (let index = 0; index < entryCount; index += 1) {
    assertZipReadableRange(archive, offset, 46, relativePath);
    if (archive.readUInt32LE(offset) !== ZIP_CENTRAL_DIRECTORY_SIGNATURE) {
      throw new VaultError(
        "INTEGRATION_INGEST_ARCHIVE_INVALID",
        `Integration ingest archive "${relativePath}" has an invalid central directory entry.`,
        { relativePath },
      );
    }
    const flags = archive.readUInt16LE(offset + 8);
    const compressionMethod = archive.readUInt16LE(offset + 10);
    const entryCrc32 = archive.readUInt32LE(offset + 16);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const uncompressedSize = archive.readUInt32LE(offset + 24);
    const fileNameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const localHeaderOffset = archive.readUInt32LE(offset + 42);
    if (extraLength !== 0 || commentLength !== 0) {
      throw new VaultError(
        "INTEGRATION_INGEST_ARCHIVE_INVALID",
        `Integration ingest archive "${relativePath}" has hidden central directory metadata.`,
        { relativePath },
      );
    }
    if (
      compressedSize === ZIP64_MARKER_32
      || uncompressedSize === ZIP64_MARKER_32
      || localHeaderOffset === ZIP64_MARKER_32
    ) {
      throw new VaultError(
        "INTEGRATION_INGEST_ARCHIVE_UNSUPPORTED",
        `Integration ingest archive "${relativePath}" uses an unsupported ZIP64 entry.`,
        { relativePath },
      );
    }

    const nameStart = offset + 46;
    const nameEnd = nameStart + fileNameLength;
    assertZipReadableRange(archive, nameStart, fileNameLength, relativePath);
    entries.push({
      centralDirectoryOffset,
      compressedSize,
      compressionMethod,
      crc32: entryCrc32,
      flags,
      localHeaderOffset,
      name: archive.subarray(nameStart, nameEnd).toString("utf8").replaceAll("\\", "/"),
      uncompressedSize,
    });
    offset = nameEnd + extraLength + commentLength;
  }
  if (offset !== centralDirectoryEnd) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${relativePath}" has an invalid central directory size.`,
      { relativePath },
    );
  }
  return entries;
}

function findZipEndOfCentralDirectory(archive: Buffer): number {
  const firstOffset = Math.max(0, archive.byteLength - ZIP_MAX_EOCD_SEARCH_BYTES);
  for (let offset = archive.byteLength - 22; offset >= firstOffset; offset -= 1) {
    if (archive.readUInt32LE(offset) === ZIP_EOCD_SIGNATURE) {
      return offset;
    }
  }
  return -1;
}

function unzipIntegrationIngestEntry(
  compressed: Buffer,
  entry: ZipCentralDirectoryEntry,
  relativePath: string,
): Buffer {
  if (entry.compressionMethod === 0) {
    return Buffer.from(compressed);
  }
  if (entry.compressionMethod === 8) {
    try {
      return inflateRawSync(compressed, {
        maxOutputLength: MAX_INTEGRATION_INGEST_ZIP_ENTRY_BYTES,
      });
    } catch (error) {
      if (isZlibMaxOutputLengthError(error)) {
        throw new VaultError(
          "INTEGRATION_INGEST_ARCHIVE_TOO_LARGE",
          `Integration ingest archive "${relativePath}" exceeds the ${MAX_INTEGRATION_INGEST_ZIP_ENTRY_BYTES}-byte uncompressed size limit.`,
          { relativePath },
        );
      }
      throw new VaultError(
        "INTEGRATION_INGEST_ARCHIVE_INVALID",
        `Integration ingest archive "${relativePath}" contains invalid deflated data.`,
        { relativePath },
      );
    }
  }
  throw new VaultError(
    "INTEGRATION_INGEST_ARCHIVE_UNSUPPORTED",
    `Integration ingest archive "${relativePath}" uses an unsupported compression method.`,
    { compressionMethod: entry.compressionMethod, relativePath },
  );
}

async function resolveIntegrationIngestShardRepresentations(
  vaultRoot: string,
  sources: readonly IntegrationIngestRowSource[],
): Promise<IntegrationIngestRowSource[]> {
  const byLogicalPath = new Map<string, IntegrationIngestRowSource[]>();
  for (const source of sources) {
    const siblings = byLogicalPath.get(source.logicalPath) ?? [];
    siblings.push(source);
    byLogicalPath.set(source.logicalPath, siblings);
  }
  const resolved: IntegrationIngestRowSource[] = [];
  const currentMonth = resolveIntegrationIngestArchiveCurrentMonth(undefined);
  for (const [logicalPath, siblings] of byLogicalPath.entries()) {
    let currentSources = siblings;
    const month = integrationIngestMonthKeyFromLogicalPath(logicalPath);
    if (
      siblings.length > 1
      && month !== null
      && month <= currentMonth
      && siblings.every((source) => source.kind !== "zip")
    ) {
      currentSources = await withCanonicalWriteLock(vaultRoot, async () => {
        // Another reader or writer may have completed the archive while this
        // reader waited. Inspect every representation under the same lock.
        const current = await readIntegrationIngestShardSources(vaultRoot, logicalPath);
        if (current.length > 1 && current.every((source) => source.kind !== "zip")) {
          try {
            if (await reconcileIntegrationIngestSources({ signal: null, sources: current, vaultRoot })) {
              return await readIntegrationIngestShardSources(vaultRoot, logicalPath);
            }
          } catch (error) {
            if (!(error instanceof VaultError)) throw error;
          }
        }
        return current;
      });
    }
    if (currentSources.length > 1) {
      throw new VaultError(
        "INTEGRATION_INGEST_SHARD_REPRESENTATION_CONFLICT",
        `Integration ingest shard "${logicalPath}" has multiple physical representations.`,
        {
          relativePath: logicalPath,
          sourcePaths: currentSources.map((source) => source.sourcePath).sort(),
        },
      );
    }
    resolved.push(...currentSources);
  }
  return resolved;
}

function assertZippedIntegrationIngestEntrySize(
  entry: ZipCentralDirectoryEntry,
  relativePath: string,
): void {
  if (entry.compressedSize > MAX_INTEGRATION_INGEST_ZIP_ARCHIVE_BYTES) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_TOO_LARGE",
      `Integration ingest archive "${relativePath}" contains an entry that exceeds the ${MAX_INTEGRATION_INGEST_ZIP_ARCHIVE_BYTES}-byte compressed size limit.`,
      { byteSize: entry.compressedSize, relativePath },
    );
  }
  if (entry.uncompressedSize > MAX_INTEGRATION_INGEST_ZIP_ENTRY_BYTES) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_TOO_LARGE",
      `Integration ingest archive "${relativePath}" contains an entry that exceeds the ${MAX_INTEGRATION_INGEST_ZIP_ENTRY_BYTES}-byte uncompressed size limit.`,
      { byteSize: entry.uncompressedSize, relativePath },
    );
  }
}

function assertZipReadableRange(
  archive: Buffer,
  offset: number,
  length: number,
  relativePath: string,
): void {
  if (offset < 0 || length < 0 || offset + length > archive.byteLength) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_INVALID",
      `Integration ingest archive "${relativePath}" has an invalid ZIP offset.`,
      { relativePath },
    );
  }
}

function assertIntegrationIngestArchiveReplacementSize(
  content: string,
  archive: Buffer,
  relativePath: string,
): void {
  const entryBytes = Buffer.byteLength(content, "utf8");
  if (entryBytes > MAX_INTEGRATION_INGEST_ZIP_ENTRY_BYTES) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_TOO_LARGE",
      `Integration ingest archive "${relativePath}" exceeds the ${MAX_INTEGRATION_INGEST_ZIP_ENTRY_BYTES}-byte uncompressed size limit.`,
      { byteSize: entryBytes, relativePath },
    );
  }
  if (archive.byteLength > MAX_INTEGRATION_INGEST_ZIP_ARCHIVE_BYTES) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_TOO_LARGE",
      `Integration ingest archive "${relativePath}" exceeds the ${MAX_INTEGRATION_INGEST_ZIP_ARCHIVE_BYTES}-byte compressed size limit.`,
      { byteSize: archive.byteLength, relativePath },
    );
  }
}

function createSingleEntryIntegrationIngestZipArchive(
  fileName: string,
  content: string,
): Buffer {
  const fileNameBytes = Buffer.from(fileName, "utf8");
  if (fileNameBytes.byteLength === 0 || fileNameBytes.byteLength > 0xffff) {
    throw new VaultError(
      "INTEGRATION_INGEST_ARCHIVE_UNSUPPORTED",
      "Integration ingest ZIP archive entry name is unsupported.",
    );
  }

  const contentBytes = Buffer.from(content, "utf8");
  const compressed = deflateRawSync(contentBytes);
  const contentCrc32 = crc32(contentBytes) >>> 0;
  const localHeader = Buffer.alloc(30 + fileNameBytes.byteLength);
  localHeader.writeUInt32LE(ZIP_LOCAL_FILE_HEADER_SIGNATURE, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(8, 8);
  localHeader.writeUInt32LE(contentCrc32, 14);
  localHeader.writeUInt32LE(compressed.byteLength, 18);
  localHeader.writeUInt32LE(contentBytes.byteLength, 22);
  localHeader.writeUInt16LE(fileNameBytes.byteLength, 26);
  fileNameBytes.copy(localHeader, 30);

  const centralDirectoryOffset = localHeader.byteLength + compressed.byteLength;
  const centralDirectory = Buffer.alloc(46 + fileNameBytes.byteLength);
  centralDirectory.writeUInt32LE(ZIP_CENTRAL_DIRECTORY_SIGNATURE, 0);
  centralDirectory.writeUInt16LE(20, 4);
  centralDirectory.writeUInt16LE(20, 6);
  centralDirectory.writeUInt16LE(0, 8);
  centralDirectory.writeUInt16LE(8, 10);
  centralDirectory.writeUInt32LE(contentCrc32, 16);
  centralDirectory.writeUInt32LE(compressed.byteLength, 20);
  centralDirectory.writeUInt32LE(contentBytes.byteLength, 24);
  centralDirectory.writeUInt16LE(fileNameBytes.byteLength, 28);
  centralDirectory.writeUInt32LE(0, 42);
  fileNameBytes.copy(centralDirectory, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralDirectory.byteLength, 12);
  eocd.writeUInt32LE(centralDirectoryOffset, 16);

  return Buffer.concat([localHeader, compressed, centralDirectory, eocd]);
}

function isZlibMaxOutputLengthError(error: unknown): boolean {
  return error instanceof RangeError
    && (error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE";
}

function parseIntegrationIngestRecord(
  raw: unknown,
  relativePath: string,
): IntegrationIngestRecord {
  const parsed = integrationIngestRecordSchema.safeParse(raw);
  if (!parsed.success) {
    throw new VaultError(
      "INTEGRATION_INGEST_INVALID",
      `Integration ingest record in "${relativePath}" failed contract validation.`,
      { errors: parsed.error.issues.map((issue) => issue.message), relativePath },
    );
  }
  return parsed.data;
}

function assertIntegrationIngestShard(
  id: string,
  importedAt: string,
  relativePath: string,
): void {
  const expectedPath = integrationIngestShardPath(importedAt);
  if (expectedPath !== relativePath) {
    throw new VaultError(
      "INTEGRATION_INGEST_SHARD_INVALID",
      `Integration ingest "${id}" belongs in "${expectedPath}", not "${relativePath}".`,
      { relativePath },
    );
  }
}

function assertUniqueIntegrationIngestId(
  seen: Map<string, string>,
  id: string,
  relativePath: string,
): void {
  const previousPath = seen.get(id);
  if (previousPath) {
    throw new VaultError(
      "INTEGRATION_INGEST_DUPLICATE_ID",
      `Integration ingest id "${id}" appears more than once.`,
      { previousPath, relativePath },
    );
  }
  seen.set(id, relativePath);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

import { findEventsByExternalRefs } from "./domains/events/ledger.ts";
import { eventSpineRevision } from "./history/event-spine.ts";
import { clinicalFrozenPresentation, clinicalRetrievalBinding, clinicalWitness, clinicalMatchKey, clinicalLineageKey, type ClinicalProofLocator, type ClinicalWitness } from "./clinical-proof-types.ts";
import { createHash } from "node:crypto";
import { lstat, open, opendir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";

import { VAULT_LAYOUT, externalRefSchema } from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";

import { VaultError } from "./errors.ts";
import { withCanonicalWriteLock } from "./operations/canonical-write-lock.ts";
import type { WriteBatch } from "./operations/write-batch.ts";
import { resolveVaultPathOnDisk } from "./path-safety.ts";
import { isErrnoException } from "./types.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const sourceId = z.string().min(1).max(120);
const schemaV1 = "murph.clinical-change-receipt.v1";
function receiptSchemas(object: typeof z.object | typeof z.strictObject) {
  const unit = z.discriminatedUnion("kind", [
    object({ kind: z.literal("retrieval"), batch: z.number().int().nonnegative(), generation: z.number().int().positive().optional() }),
    object({ kind: z.literal("enrichment"), batch: z.number().int().nonnegative(), jobId: digest, sourceId: digest, page: z.number().int().positive() }),
  ]);
  const identity = object({ connectionId: sourceId, runId: sourceId, unit, inputDigest: digest });
  const receipt = object({
    schema: z.literal(schemaV1), identity,
    binding: clinicalRetrievalBinding.optional(), witnesses: z.array(clinicalWitness).optional(),
    presentation: clinicalFrozenPresentation.optional(),
    invalidatedFacets: z.array(object({ eventId: z.string().min(1), revision: z.number().int().positive() })).optional(),
    changes: z.array(object({
      action: z.enum(["created", "superseded", "retracted"]),
      eventId: z.string().min(1),
      revision: z.number().int().positive(),
      externalRef: object(externalRefSchema.shape),
    })),
  });
  return { receipt, identity };
}
const { receipt: receiptSchema, identity: identitySchema } = receiptSchemas(z.strictObject);
const readSchema = receiptSchemas(z.object).receipt;

type StoredReceipt = z.infer<typeof receiptSchema>;
export type ClinicalChangeReceipt = Omit<StoredReceipt, "invalidatedFacets">;
export type ClinicalChangeReceiptIdentity = ClinicalChangeReceipt["identity"];
export type ClinicalRecordChange = ClinicalChangeReceipt["changes"][number];

export function clinicalChangeRunRef(runId: string): string {
  return createHash("sha256").update(sourceId.parse(runId)).digest("hex");
}

function shardPath(runRef: string) {
  return `${VAULT_LAYOUT.clinicalChangeReceiptDirectory}/${digest.parse(runRef)}.jsonl`;
}

async function* readRun(vaultRoot: string, runRef: string, offset = 0) {
  const file = await resolveVaultPathOnDisk(vaultRoot, shardPath(runRef));
  let handle;
  try {
    handle = await open(file.absolutePath, "r");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") return;
    throw error;
  }
  const stream = handle.createReadStream({ start: offset });
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      let receipt;
      try {
        const row: unknown = JSON.parse(line);
        if (row && typeof row === "object" && "schema" in row && typeof row.schema === "string"
          && row.schema !== schemaV1) {
          throw new VaultError("CLINICAL_RECEIPT_UNSUPPORTED_VERSION", "This clinical receipt requires a compatible reader.");
        }
        receipt = readSchema.parse(row);
      } catch (error) {
        if (error instanceof VaultError) throw error;
        // Parser errors can contain private input. Only surface the error class.
        throw new VaultError("CLINICAL_RECEIPT_INVALID", "Invalid private clinical receipt.");
      }
      if (clinicalChangeRunRef(receipt.identity.runId) !== runRef) {
        throw new VaultError("CLINICAL_RECEIPT_INVALID", "Invalid private clinical receipt.");
      }
      offset += Buffer.byteLength(line) + 1;
      const { invalidatedFacets, ...result } = receipt;
      yield { receipt: result, invalidatedFacets, offset };
    }
  } finally {
    stream.destroy();
    await handle.close();
  }
}

/** Read privately under the canonical lock. Missing and empty shards provide no proof. */
export function hasClinicalRunChanges(vaultRoot: string, runId: string): Promise<boolean> {
  return withCanonicalWriteLock(vaultRoot, async () => {
    for await (const { receipt } of readRun(vaultRoot, clinicalChangeRunRef(runId))) {
      if ((receipt.presentation?.visibleChanges ?? receipt.changes).length > 0) return true;
    }
    return false;
  });
}

export function listClinicalChangeReceipts(input: { vaultRoot: string; runRef: string; cursor?: number; limit?: number }) {
  const limit = z.number().int().min(1).max(32).parse(input.limit ?? 8);
  const cursor = z.number().int().nonnegative().parse(input.cursor ?? 0);
  return withCanonicalWriteLock(input.vaultRoot, async () => {
    const receipts: ClinicalChangeReceipt[] = [];
    let nextCursor = cursor;
    for await (const row of readRun(input.vaultRoot, input.runRef, cursor)) {
      if (receipts.length === limit) return { receipts, nextCursor };
      receipts.push(row.receipt);
      nextCursor = row.offset;
    }
    return { receipts, nextCursor: null };
  });
}

export async function readClinicalChangeReceipt(vaultRoot: string, identity: ClinicalChangeReceiptIdentity) {
  return (await inspectClinicalChangeReceipt(vaultRoot, identity)).receipt;
}

export async function inspectClinicalChangeReceipt(vaultRoot: string, identity: ClinicalChangeReceiptIdentity) {
  const expected = identitySchema.parse(identity);
  const runRef = clinicalChangeRunRef(expected.runId);
  return withCanonicalWriteLock(vaultRoot, async () => {
    const invalidated = new Map<string, number>();
    for await (const { receipt, invalidatedFacets } of readRun(vaultRoot, runRef)) {
      const stored = receipt.identity;
      const unit = stored.unit;
      const requested = expected.unit;
      const generationChanged = unit.kind === "retrieval" && requested.kind === "retrieval"
        && unit.generation !== requested.generation;
      if (stored.connectionId !== expected.connectionId || generationChanged) {
        throw receiptConflict();
      }
      // Only the matching retrieval can account for this page's auxiliary
      // tombstones. A later real withdrawal advances the deletion revision.
      if (requested.kind === "enrichment" && unit.kind === "retrieval" && unit.batch === requested.batch) {
        for (const facet of invalidatedFacets ?? []) invalidated.set(facet.eventId, facet.revision);
      }
      const sameUnit = unit.kind === "retrieval" && requested.kind === "retrieval"
        ? unit.batch === requested.batch
        : isDeepStrictEqual(unit, requested);
      if (sameUnit) {
        if (stored.inputDigest !== expected.inputDigest) throw receiptConflict();
        return { receipt, invalidated };
      }
    }
    return { receipt: null, invalidated };
  });
}

function receiptConflict() {
  return new VaultError("CLINICAL_RECEIPT_CONFLICT", "Clinical import identity or input digest changed.");
}

export async function stageClinicalChangeReceipt(batch: WriteBatch, identity: ClinicalChangeReceiptIdentity,
  changes: ClinicalRecordChange[], invalidatedFacets: NonNullable<StoredReceipt["invalidatedFacets"]> = [],
  publication?: Pick<ClinicalChangeReceipt, "binding" | "witnesses" | "presentation">) {
  const stored = receiptSchema.parse({ schema: schemaV1, identity, changes, ...publication,
    ...(invalidatedFacets.length ? { invalidatedFacets } : {}) });
  await batch.stageJsonlAppend(shardPath(clinicalChangeRunRef(identity.runId)), JSON.stringify(stored) + "\n");
  const { invalidatedFacets: _privateBookkeeping, ...receipt } = stored;
  return receipt;
}


// Only private receipt metadata is cached. Raw FHIR pages never enter this cache.
// Key by physical file identity so restore, append and replacement all invalidate it.
interface ProofIndex {
  parents: Map<string, ClinicalProofLocator[]>;
  appleBases: Map<string, Set<string>>;
  witnesses: ClinicalWitness[];
  byLineage: Map<string, ClinicalWitness[]>;
}

function addToIndex<T>(index: Map<string, T[]>, key: string, value: T) {
  const bucket = index.get(key);
  if (bucket) bucket.push(value);
  else index.set(key, [value]);
}

function indexCompletedReceipt(index: ProofIndex, receipt: ClinicalChangeReceipt) {
  if (receipt.binding) {
    const { parents, ...location } = receipt.binding;
    for (const parent of parents) {
      const locator = { ...location, ...parent };
      addToIndex(index.parents, clinicalMatchKey(locator), locator);
      if (location.sourceSystem === "apple-health-fhir") {
        const lineage = clinicalLineageKey(locator);
        const bases = index.appleBases.get(lineage) ?? new Set();
        bases.add(location.fhirBaseUrlHash);
        index.appleBases.set(lineage, bases);
      }
    }
  }
  for (const witness of receipt.witnesses ?? []) {
    index.witnesses.push(witness);
    addToIndex(index.byLineage, clinicalLineageKey(witness.apple), witness);
    addToIndex(index.byLineage, clinicalLineageKey(witness.direct), witness);
  }
}

const receiptIndexes = new Map<string, { stamp: string; index: ProofIndex; bytes: number }>();
let retainedBytes = 0;
const MAX_RECEIPT_INDEX_BYTES = 16 * 1024 * 1024;

async function* clinicalProofIndexes(vaultRoot: string, shouldContinue?: () => boolean) {
  const directory = await resolveVaultPathOnDisk(vaultRoot, VAULT_LAYOUT.clinicalChangeReceiptDirectory);
  let entries;
  try { entries = await opendir(directory.absolutePath); }
  catch (error) { if (isErrnoException(error) && error.code === "ENOENT") return; throw error; }
  for await (const { name } of entries) {
    if (shouldContinue?.() === false) return;
    if (!/^[a-f0-9]{64}\.jsonl$/u.test(name)) continue;
    const ref = name.slice(0, -6);
    const file = await resolveVaultPathOnDisk(vaultRoot, shardPath(ref));
    const stat = await lstat(file.absolutePath, { bigint: true });
    const stamp = [stat.dev, stat.ino, stat.ctimeNs, stat.size].join("/");
    const cached = receiptIndexes.get(file.absolutePath);
    if (cached?.stamp === stamp) { yield cached.index; continue; }
    const index: ProofIndex = { parents: new Map(), appleBases: new Map(), witnesses: [], byLineage: new Map() };
    for await (const { receipt } of readRun(vaultRoot, ref)) {
      if (shouldContinue?.() === false) return;
      indexCompletedReceipt(index, receipt);
    }
    const bytes = Number(stat.size);
    const previous = receiptIndexes.get(file.absolutePath);
    if (previous) { retainedBytes -= previous.bytes; receiptIndexes.delete(file.absolutePath); }
    if (bytes <= MAX_RECEIPT_INDEX_BYTES) {
      if (retainedBytes + bytes > MAX_RECEIPT_INDEX_BYTES) { receiptIndexes.clear(); retainedBytes = 0; }
      receiptIndexes.set(file.absolutePath, { stamp, bytes, index });
      retainedBytes += bytes;
    }
    yield index;
  }
}

/** Probe only the affected identity/revision buckets in each stamped receipt shard. */
export async function lookupClinicalProof(vaultRoot: string, keys: ReadonlySet<string>, affected: ReadonlySet<string>, apple: boolean) {
  const matches = new Map<string, Map<string, ClinicalProofLocator>>();
  const paired = new Map<string, ClinicalWitness>();
  const appleBases = new Map<string, Set<string>>();
  const lineages = new Set(affected);
  for await (const index of clinicalProofIndexes(vaultRoot)) {
    for (const key of keys) {
      for (const other of index.parents.get(key) ?? []) {
        if ((other.sourceSystem === "apple-health-fhir") === apple) continue;
        const bucket = matches.get(key) ?? new Map<string, ClinicalProofLocator>();
        const lineage = clinicalLineageKey(other);
        lineages.add(lineage);
        bucket.set(lineage, other);
        matches.set(key, bucket);
      }
    }
  }
  for await (const index of clinicalProofIndexes(vaultRoot)) {
    for (const key of lineages) {
      for (const witness of index.byLineage.get(key) ?? []) paired.set(clinicalLineageKey(witness.apple), witness);
      for (const base of index.appleBases.get(key) ?? []) {
        const bases = appleBases.get(key) ?? new Set();
        bases.add(base);
        appleBases.set(key, bases);
      }
    }
  }
  return { matches, paired, appleBases };
}

export async function* clinicalWitnesses(vaultRoot: string) {
  for await (const index of clinicalProofIndexes(vaultRoot)) yield* index.witnesses;
}

/** Availability needs only the suppression half of a witness. A missing page or direct head also suppresses Apple. */
export async function readClinicalAvailabilitySuppression(vaultRoot: string, appleIds: ReadonlyMap<string, Set<string>>, shouldContinue: () => boolean) {
  const suppressed = new Set<string>();
  if (!appleIds.size) return suppressed;
  const unresolved = new Set(appleIds.keys());
  if (!shouldContinue()) return null;
  let complete = true;
  const proceed = () => {
    complete = shouldContinue();
    return complete;
  };
  for await (const index of clinicalProofIndexes(vaultRoot, proceed)) {
    for (const lineage of unresolved) {
      if (!index.byLineage.has(lineage)) continue;
      for (const id of appleIds.get(lineage)!) suppressed.add(id);
      unresolved.delete(lineage);
    }
    if (!unresolved.size) break;
  }
  return complete ? suppressed : null;
}

/** Private input for a daily review. The provider receives only current event ids and actions. */
export async function readClinicalReviewChanges(vaultRoot: string, runRef: string, limit = 32) {
  const bound = z.number().int().min(1).max(64).parse(limit);
  return withCanonicalWriteLock(vaultRoot, async () => {
    const items: Pick<ClinicalRecordChange, "action" | "eventId">[] = [];
    const seen = new Set<string>();
    for await (const { receipt } of readRun(vaultRoot, runRef)) {
      const visible = receipt.presentation?.visibleChanges ?? receipt.changes;
      for (let start = 0; start < visible.length; start += bound) {
        const chunk = visible.slice(start, start + bound);
        const current = await findEventsByExternalRefs({ vaultRoot, refs: chunk.map(c => ({
          ...c.externalRef, version: undefined, facet: c.externalRef.facet ?? null, includeDeleted: true,
        })) });
        for (const [index, change] of chunk.entries()) {
          const head = current[index];
          if (!head || head.id !== change.eventId || eventSpineRevision(head) !== change.revision
            || (change.action === "retracted") !== (head.lifecycle?.state === "deleted") || seen.has(head.id)) continue;
          if (items.length === bound) return { items, more: true };
          seen.add(head.id);
          items.push({ eventId: head.id, action: change.action });
        }
      }
    }
    return { items, more: false };
  });
}

export interface ClinicalReceiptBindingParentSummary {
  matchKey: string;
  system: string;
  manifestPath: string;
  rawRef: string;
}

export interface ClinicalReceiptRetrievalBatchSummary {
  batch: number;
  generation: number | undefined;
  inputDigest: string;
  manifestPath?: string;
  manifestSha256?: string;
  bindingParents: ClinicalReceiptBindingParentSummary[];
}

export interface ClinicalChangeReceiptShardInspection {
  runRef: string;
  relativePath: string;
  exists: boolean;
  valid: boolean;
  rowCount: number;
  connectionId: string | null;
  runId: string | null;
  generation: number | null;
  hasInconsistentIdentity: boolean;
  duplicateRetrievalBatch: boolean;
  hasDurableEffects: boolean;
  retrievalBatches: ClinicalReceiptRetrievalBatchSummary[];
  bindingParents: ClinicalReceiptBindingParentSummary[];
  witnessPaths: string[];
}

function summarizeReceiptBindingParents(
  binding: ClinicalChangeReceipt["binding"],
): ClinicalReceiptBindingParentSummary[] {
  if (!binding) return [];
  const { parents, ...location } = binding;
  return parents.map((parent) => {
    const locator = { ...location, ...parent };
    return {
      matchKey: clinicalMatchKey(locator),
      system: parent.system,
      manifestPath: location.manifestPath,
      rawRef: parent.rawRef,
    };
  });
}

function receiptRowHasDurableEffects(
  receipt: ClinicalChangeReceipt,
  invalidatedFacets: StoredReceipt["invalidatedFacets"],
): boolean {
  if (receipt.changes.length > 0 || (invalidatedFacets?.length ?? 0) > 0 || (receipt.witnesses?.length ?? 0) > 0) {
    return true;
  }
  const p = receipt.presentation;
  if (receipt.identity.unit.kind === "retrieval") {
    return !p || p.createdCount > 0 || p.supersededCount > 0 || p.retractedCount > 0 || p.visibleChanges.length > 0;
  }
  return p !== undefined && (p.createdCount > 0 || p.supersededCount > 0 || p.retractedCount > 0 || p.visibleChanges.length > 0);
}

/** Lists all clinical change-receipt shard runRefs (`<64-hex>`) present on disk. */
export async function listClinicalChangeReceiptRunRefs(vaultRoot: string): Promise<string[]> {
  const directory = await resolveVaultPathOnDisk(vaultRoot, VAULT_LAYOUT.clinicalChangeReceiptDirectory);
  let entries;
  try { entries = await opendir(directory.absolutePath); }
  catch (error) { if (isErrnoException(error) && error.code === "ENOENT") return []; throw error; }
  const refs: string[] = [];
  for await (const { name } of entries) {
    if (/^[a-f0-9]{64}\.jsonl$/u.test(name)) refs.push(name.slice(0, -6));
  }
  return refs.sort();
}

/** Private inspection of one clinical change-receipt shard without exposing raw private bookkeeping. */
export function inspectClinicalChangeReceiptShard(
  vaultRoot: string,
  runRef: string,
): Promise<ClinicalChangeReceiptShardInspection> {
  const relativePath = shardPath(runRef);
  return withCanonicalWriteLock(vaultRoot, async () => {
    const file = await resolveVaultPathOnDisk(vaultRoot, relativePath);
    try { await lstat(file.absolutePath); }
    catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        return {
          runRef, relativePath, exists: false, valid: false, rowCount: 0,
          connectionId: null, runId: null, generation: null,
          hasInconsistentIdentity: false, duplicateRetrievalBatch: false, hasDurableEffects: false,
          retrievalBatches: [], bindingParents: [], witnessPaths: [],
        };
      }
      throw error;
    }
    const result: ClinicalChangeReceiptShardInspection = {
      runRef, relativePath, exists: true, valid: true, rowCount: 0,
      connectionId: null, runId: null, generation: null,
      hasInconsistentIdentity: false, duplicateRetrievalBatch: false, hasDurableEffects: false,
      retrievalBatches: [], bindingParents: [], witnessPaths: [],
    };
    const seenBatches = new Set<number>();
    try {
      for await (const { receipt, invalidatedFacets } of readRun(vaultRoot, runRef)) {
        result.rowCount += 1;
        recordReceiptRowInspection(result, seenBatches, receipt, invalidatedFacets);
      }
    } catch (error) {
      if (error instanceof VaultError && (error.code === "CLINICAL_RECEIPT_INVALID" || error.code === "CLINICAL_RECEIPT_UNSUPPORTED_VERSION")) {
        result.valid = false;
        return result;
      }
      throw error;
    }
    if (result.rowCount === 0) result.valid = false;
    return result;
  });
}

function recordReceiptRowInspection(
  result: ClinicalChangeReceiptShardInspection,
  seenBatches: Set<number>,
  receipt: ClinicalChangeReceipt,
  invalidatedFacets: StoredReceipt["invalidatedFacets"],
): void {
  const { connectionId, runId, unit, inputDigest } = receipt.identity;
  if (result.connectionId === null) result.connectionId = connectionId;
  else if (result.connectionId !== connectionId) result.hasInconsistentIdentity = true;
  if (result.runId === null) result.runId = runId;
  else if (result.runId !== runId) result.hasInconsistentIdentity = true;
  if (receiptRowHasDurableEffects(receipt, invalidatedFacets)) result.hasDurableEffects = true;
  for (const w of receipt.witnesses ?? []) {
    result.witnessPaths.push(w.direct.manifestPath, w.direct.rawRef, w.apple.manifestPath, w.apple.rawRef);
  }
  const parents = summarizeReceiptBindingParents(receipt.binding);
  result.bindingParents.push(...parents);
  if (unit.kind === "retrieval") {
    if (unit.generation !== undefined) {
      if (result.generation === null) result.generation = unit.generation;
      else if (result.generation !== unit.generation) result.hasInconsistentIdentity = true;
    }
    if (seenBatches.has(unit.batch)) result.duplicateRetrievalBatch = true;
    else seenBatches.add(unit.batch);
    result.retrievalBatches.push({
      batch: unit.batch,
      generation: unit.generation,
      inputDigest,
      ...(receipt.binding ? { manifestPath: receipt.binding.manifestPath, manifestSha256: receipt.binding.manifestSha256 } : {}),
      bindingParents: parents,
    });
  }
}

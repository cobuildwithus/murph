import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  CLINICAL_RAW_MANIFEST_MAX_BYTES, CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES, clinicalIsoDateTimeSchema,
  clinicalRawManifestSchema, clinicalFhirManifestPathSchema, compareClinicalSearchPage,
  decodeClinicalDocumentBase64, hashClinicalDocumentBytes,
  type ClinicalDocumentAttachment, type ClinicalRawManifest, type ObservedSmokingEnd,
} from "@murphai/clinical-records";
import { readAttestedClinicalManifest, readBoundedClinicalFile, readClinicalChangeReceipt, resolveVaultPathOnDisk } from "@murphai/core";
import { resolveRuntimePaths, writeJsonFileAtomic } from "@murphai/runtime-state/node";
import * as z from "@murphai/contracts/zod-runtime";
import { clinicalDocumentContentDigest, isRerenderedClinicalDocument } from "./clinical-document-content.ts";
import { readClinicalStoredDocument } from "./clinical-document-storage.ts";
import type { ClinicalFhirSnapshotAttachment, ClinicalFhirSnapshotImportInput, ClinicalFhirSnapshotImportResult } from "./clinical-records.ts";

type Manifest = Extract<ClinicalRawManifest, { schemaVersion: "murph.clinical-raw-manifest.v3" }>;
type Downloaded = Extract<ClinicalDocumentAttachment, { status: "downloaded" }>;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const observedSmokingEndSchema = z.object({
  end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  fetchedAt: clinicalIsoDateTimeSchema,
}).strict();
export const clinicalRepeatEvidenceEntrySchema = z.object({
  manifestPath: clinicalFhirManifestPathSchema,
  sha256: digest,
  generation: z.number().int().positive(),
  observedSmokingEnds: z.record(z.string().min(1).max(240), observedSmokingEndSchema).optional(),
}).strict();
export const clinicalRepeatEvidenceFileSchema = z.object({
  schema: z.literal("murph.clinical-repeat-evidence.v1"),
  pages: z.array(clinicalRepeatEvidenceEntrySchema.nullable()),
}).strict();
const baseline = clinicalRepeatEvidenceFileSchema;
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

async function indexFile(input: ClinicalFhirSnapshotImportInput) {
  const page = input.pages[0]!;
  const key = hash(JSON.stringify([input.connectionId, page.queryScopeId, page.sliceId]));
  const file = path.join(resolveRuntimePaths(input.vaultRoot).clinicalRecordsRuntimeRoot, "repeat-evidence", key + ".json");
  return (await resolveVaultPathOnDisk(input.vaultRoot, path.relative(path.resolve(input.vaultRoot), file))).absolutePath;
}

async function readIndex(file: string) {
  try { return baseline.parse(JSON.parse(await readFile(file, "utf8"))).pages; }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError || (error instanceof Error && "code" in error && error.code === "ENOENT")) return [];
    throw error;
  }
}

function isBoundedWindowSlice(input: ClinicalFhirSnapshotImportInput): boolean {
  const page = input.pages[0];
  if (!page) return false;
  return input.retrievalSlices.some((slice) => slice.queryScopeId === page.queryScopeId
    && slice.sliceId === page.sliceId && slice.coverage === "bounded-window");
}

/**
 * A dated bounded-window batch carries unique window bounds and slice id, so
 * a repeat locator pointing to it can never match a later run. Fail closed
 * (return false) on any unreadable, v2, or non-windowed manifest.
 */
export async function isBoundedWindowRepeatBatch(
  vaultRoot: string,
  manifestPath: string,
  expectedSha256?: string,
): Promise<boolean> {
  if (!expectedSha256) return false;
  let bytes: Buffer;
  try {
    bytes = await readBoundedClinicalFile(vaultRoot, manifestPath, CLINICAL_RAW_MANIFEST_MAX_BYTES, "repeat");
  } catch {
    return false;
  }
  if (hash(bytes) !== expectedSha256) return false;
  let manifest: ClinicalRawManifest;
  try {
    manifest = clinicalRawManifestSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    return false;
  }
  if (manifest.schemaVersion !== "murph.clinical-raw-manifest.v3" || manifest.resourceFiles.length === 0
    || `raw/clinical/fhir/${manifest.connectionId}/${manifest.retrievalJobId}/manifest.json` !== manifestPath) return false;
  const slices = new Map(manifest.retrievalSlices.map((slice) => [`${slice.queryScopeId}\n${slice.sliceId}`, slice.coverage]));
  return manifest.resourceFiles.every((file) => slices.get(`${file.queryScopeId}\n${file.sliceId}`) === "bounded-window");
}

export async function rememberClinicalPage(input: ClinicalFhirSnapshotImportInput, pageIndex: number, result: ClinicalFhirSnapshotImportResult) {
  if (!input.generation || !input.batch || input.pages.length !== 1 || isBoundedWindowSlice(input)) return;
  const file = await indexFile(input);
  const pages = await readIndex(file);
  pages[pageIndex] = { manifestPath: result.manifestPath, sha256: result.manifestSha256, generation: input.generation };
  if (!input.batch.continuesWith) pages.length = pageIndex + 1;
  await writeJsonFileAtomic(file, { schema: "murph.clinical-repeat-evidence.v1", pages }, { mode: 0o600 });
}

function authority(manifest: Manifest) {
  return [manifest.providerDirectoryEntryId,
    manifest.requestedScopes, manifest.grantedScopes, manifest.retrievalSlices, manifest.completedRetrievalSlices, manifest.retrievalProtocol, manifest.errors,
    Boolean(manifest.batch?.continuesWith)];
}

// A download's place and source, without the bytes it holds.
const documentSlot = ({ parentPageSha256: _page, ...attachment }: ClinicalDocumentAttachment) => attachment.status === "downloaded"
  ? (({ relativePath: _path, sha256: _sha256, byteLength: _length, ...slot }) => slot)(attachment) : attachment;

/**
 * Each fresh download holds the retained download's bytes, at the same place
 * in both pages. The one exception is a rendered clinical summary or note whose
 * two copies differ only in the stamps its renderer puts on each download. The
 * page then keeps the earlier copy, as an import keeps it for the record.
 */
async function sameDownloads(input: ClinicalFhirSnapshotImportInput, current: Manifest, retained: Manifest, manifestPath: string) {
  const [fresh, kept] = [current.documentAttachments ?? [], retained.documentAttachments ?? []];
  if (fresh.length !== kept.length) return false;
  const supplied = new Map(input.attachments?.map(attachment => [attachment.relativePath, attachment]));
  for (const [index, earlier] of kept.entries()) {
    const later = fresh[index]!;
    if (earlier.parentPageSha256 !== retained.resourceFiles[0]!.sha256 || later.parentPageSha256 !== current.resourceFiles[0]!.sha256
      || !isDeepStrictEqual(documentSlot(earlier), documentSlot(later))) return false;
    if (earlier.status !== "downloaded" || later.status !== "downloaded") continue;
    const rerendered = isRerenderedClinicalDocument(input.pages[0]!.queryScopeId, later.mediaType);
    if (!await sameDocument(input.vaultRoot, path.posix.join(path.posix.dirname(manifestPath), earlier.relativePath),
      earlier, later, supplied.get(later.relativePath), rerendered)) return false;
  }
  return true;
}

async function sameDocument(vaultRoot: string, rawRef: string, earlier: Downloaded, later: Downloaded,
  file: ClinicalFhirSnapshotAttachment | undefined, rerendered: boolean) {
  if (!file) return false;
  const stored = await readClinicalStoredDocument({ vaultRoot, source: { ...earlier, rawRef } });
  if (earlier.sha256 === later.sha256 && earlier.byteLength === later.byteLength) return true;
  // A minimized copy no longer has the document's original text to compare.
  const bytes = rerendered && !stored.receipt ? decodeClinicalDocumentBase64(file.contentBase64) : null;
  if (!bytes || bytes.length !== later.byteLength || hashClinicalDocumentBytes(bytes) !== later.sha256) return false;
  const digest = clinicalDocumentContentDigest(stored.bytes, earlier.mediaType);
  return digest !== null && digest === clinicalDocumentContentDigest(bytes, later.mediaType);
}

export async function recordObservedClinicalRepeatSmokingEnds(
  input: ClinicalFhirSnapshotImportInput,
  pageIndex: number,
  expectedHint: { manifestPath: string; sha256: string; generation: number },
  observedSmokingEnds: Record<string, ObservedSmokingEnd>,
): Promise<boolean> {
  if (!input.generation || !input.batch || input.pages.length !== 1 || isBoundedWindowSlice(input)) return false;
  const file = await indexFile(input);
  const pages = await readIndex(file);
  const existing = pages[pageIndex];
  if (!existing
    || existing.manifestPath !== expectedHint.manifestPath
    || existing.sha256 !== expectedHint.sha256
    || existing.generation !== expectedHint.generation) {
    return false;
  }
  pages[pageIndex] = { ...existing, observedSmokingEnds };
  await writeJsonFileAtomic(file, { schema: "murph.clinical-repeat-evidence.v1", pages }, { mode: 0o600 });
  return true;
}

/** A locator is a hint. Re-attest the immutable bytes and their successful publication on every reuse. */
export async function retainedClinicalPage(input: ClinicalFhirSnapshotImportInput, current: Manifest, pageIndex: number) {
  if (isBoundedWindowSlice(input)) return;
  const hint = (await readIndex(await indexFile(input)))[pageIndex];
  if (!hint) return;
  const { manifest, manifestPath } = await readAttestedClinicalManifest(input.vaultRoot, hint.manifestPath, current, "repeat", hint.sha256);
  if (manifest.schemaVersion !== "murph.clinical-raw-manifest.v3" || !manifest.batch || manifest.batch.runId === input.batch?.runId
    || Date.parse(manifest.fetchedAt) >= Date.parse(input.fetchedAt) || !isDeepStrictEqual(authority(current), authority(manifest))) return;
  if (manifest.resourceFiles.length !== 1) return;
  const file = manifest.resourceFiles[0]!;
  const incomingFile = current.resourceFiles[0]!;
  if (file.relativePath !== incomingFile.relativePath || file.count !== incomingFile.count) return;
  const rawPath = path.posix.join(path.posix.dirname(manifestPath), file.relativePath);
  const bytes = await readBoundedClinicalFile(input.vaultRoot, rawPath, CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES, "repeat");
  if (file.sha256 !== hash(bytes)) return;
  const comparison = compareClinicalSearchPage(
    { text: bytes.toString("utf8"), fetchedAt: manifest.fetchedAt, sourceSystem: manifest.sourceSystem },
    { text: input.pages[0]!.content, fetchedAt: input.fetchedAt, sourceSystem: input.sourceSystem },
    hint.observedSmokingEnds,
  );
  if (!comparison.matched) return;
  if (!await sameDownloads(input, current, manifest, manifestPath)) return;
  const receipt = await readClinicalChangeReceipt(input.vaultRoot, { runId: manifest.batch.runId, connectionId: manifest.connectionId,
    inputDigest: hash(JSON.stringify([hint.sha256, []])), unit: { kind: "retrieval", generation: hint.generation, batch: manifest.batch.index } });
  if (!receipt || (input.evidenceRepresentation === "original-json-v1" ? receipt.binding?.manifestSha256 !== hint.sha256 : receipt.binding !== undefined)) return;
  return {
    manifest, manifestPath, rawPath, content: bytes.toString("utf8"), receipt, sha256: hint.sha256,
    hint: { manifestPath: hint.manifestPath, sha256: hint.sha256, generation: hint.generation },
    nextObservedSmokingEnds: comparison.observedSmokingEnds,
  };
}

/** A crash may leave raw bytes before the receipt. Replay that slice through the immutable writer.
 * A previously elided slice consumes no batch number, so a later slice can already occupy its slot.
 */
export async function currentClinicalSliceWasStaged(vaultRoot: string, manifestPath: string, current: Manifest) {
  let bytes;
  try { bytes = await readBoundedClinicalFile(vaultRoot, manifestPath, CLINICAL_RAW_MANIFEST_MAX_BYTES, "replay"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
  const stored = clinicalRawManifestSchema.parse(JSON.parse(bytes.toString("utf8")));
  return stored.schemaVersion !== "murph.clinical-raw-manifest.v3"
    || isDeepStrictEqual(stored.retrievalSlices, current.retrievalSlices);
}

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  CLINICAL_RAW_MANIFEST_MAX_BYTES, CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES, clinicalRawManifestSchema, clinicalFhirManifestPathSchema, clinicalSearchPageComparison,
  type ClinicalRawManifest,
} from "@murphai/clinical-records";
import { readAttestedClinicalManifest, readBoundedClinicalFile, readClinicalChangeReceipt, resolveVaultPathOnDisk } from "@murphai/core";
import { resolveRuntimePaths, writeJsonFileAtomic } from "@murphai/runtime-state/node";
import * as z from "@murphai/contracts/zod-runtime";
import { readClinicalStoredDocument } from "./clinical-document-storage.ts";
import type { ClinicalFhirSnapshotImportInput, ClinicalFhirSnapshotImportResult } from "./clinical-records.ts";

type Manifest = Extract<ClinicalRawManifest, { schemaVersion: "murph.clinical-raw-manifest.v3" }>;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const location = z.object({
  manifestPath: clinicalFhirManifestPathSchema, sha256: digest, generation: z.number().int().positive(),
}).strict();
const baseline = z.object({ schema: z.literal("murph.clinical-repeat-evidence.v1"), pages: z.array(location.nullable()) }).strict();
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

export async function rememberClinicalPage(input: ClinicalFhirSnapshotImportInput, pageIndex: number, result: ClinicalFhirSnapshotImportResult) {
  if (!input.generation || !input.batch || input.pages.length !== 1) return;
  const file = await indexFile(input);
  const pages = await readIndex(file);
  pages[pageIndex] = { manifestPath: result.manifestPath, sha256: result.manifestSha256, generation: input.generation };
  if (!input.batch.continuesWith) pages.length = pageIndex + 1;
  await writeJsonFileAtomic(file, { schema: "murph.clinical-repeat-evidence.v1", pages }, { mode: 0o600 });
}

function authority(manifest: Manifest) {
  return [manifest.sourceSystem, manifest.patientIdHash, manifest.connectionId, manifest.fhirBaseUrlHash, manifest.providerDirectoryEntryId,
    manifest.requestedScopes, manifest.grantedScopes, manifest.retrievalSlices, manifest.completedRetrievalSlices, manifest.retrievalProtocol, manifest.errors,
    Boolean(manifest.batch?.continuesWith)];
}

function downloads(manifest: Manifest) {
  return (manifest.documentAttachments ?? []).map(({ parentPageSha256, ...attachment }) =>
    [parentPageSha256 === manifest.resourceFiles[0]?.sha256, attachment]);
}

async function verifyDownloads(input: ClinicalFhirSnapshotImportInput, manifest: Manifest, manifestPath: string) {
  const supplied = new Set(input.attachments?.map(attachment => attachment.relativePath));
  for (const item of manifest.documentAttachments ?? []) {
    if (item.parentPageSha256 !== manifest.resourceFiles[0]!.sha256) return false;
    if (item.status !== "downloaded") continue;
    if (!supplied.has(item.relativePath)) return false;
    await readClinicalStoredDocument({ vaultRoot: input.vaultRoot,
      source: { ...item, rawRef: path.posix.join(path.posix.dirname(manifestPath), item.relativePath) } });
  }
  return true;
}

/** A locator is a hint. Re-attest the immutable bytes and their successful publication on every reuse. */
export async function retainedClinicalPage(input: ClinicalFhirSnapshotImportInput, current: Manifest, pageIndex: number) {
  const hint = (await readIndex(await indexFile(input)))[pageIndex];
  if (!hint) return;
  const { manifest, manifestPath } = await readAttestedClinicalManifest(input.vaultRoot, hint.manifestPath, current, "repeat", hint.sha256);
  if (manifest.schemaVersion !== "murph.clinical-raw-manifest.v3" || !manifest.batch || manifest.batch.runId === input.batch?.runId
    || Date.parse(manifest.fetchedAt) >= Date.parse(input.fetchedAt) || !isDeepStrictEqual(authority(current), authority(manifest))
    || !isDeepStrictEqual(downloads(current), downloads(manifest))) return;
  if (manifest.resourceFiles.length !== 1) return;
  const file = manifest.resourceFiles[0]!;
  const incomingFile = current.resourceFiles[0]!;
  if (file.relativePath !== incomingFile.relativePath || file.count !== incomingFile.count) return;
  const rawPath = path.posix.join(path.posix.dirname(manifestPath), file.relativePath);
  const bytes = await readBoundedClinicalFile(input.vaultRoot, rawPath, CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES, "repeat");
  if (file.sha256 !== hash(bytes)
    || clinicalSearchPageComparison(bytes.toString("utf8")) !== clinicalSearchPageComparison(input.pages[0]!.content)) return;
  if (!await verifyDownloads(input, manifest, manifestPath)) return;
  const receipt = await readClinicalChangeReceipt(input.vaultRoot, { runId: manifest.batch.runId, connectionId: manifest.connectionId,
    inputDigest: hash(JSON.stringify([hint.sha256, []])), unit: { kind: "retrieval", generation: hint.generation, batch: manifest.batch.index } });
  if (!receipt || (input.evidenceRepresentation === "original-json-v1" ? receipt.binding?.manifestSha256 !== hint.sha256 : receipt.binding !== undefined)) return;
  return { manifest, manifestPath, rawPath, content: bytes.toString("utf8"), receipt, sha256: hint.sha256 };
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

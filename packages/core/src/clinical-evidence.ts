import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES, clinicalRawManifestSchema, clinicalRawPathSchema, type ClinicalRawManifest } from "@murphai/clinical-records";
import { resolveVaultPathOnDisk } from "./path-safety.ts";

type SourceBinding = Pick<ClinicalRawManifest, "connectionId" | "sourceSystem" | "fhirBaseUrlHash" | "patientIdHash">;
type AttestedManifest = { manifest: ClinicalRawManifest; manifestPath: string; manifestSha256: string };
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function readBoundedClinicalFile(vaultRoot: string, rawRef: string, maxBytes: number, label: string) {
  const file = await resolveVaultPathOnDisk(vaultRoot, clinicalRawPathSchema.parse(rawRef));
  const info = await stat(file.absolutePath);
  if (!info.isFile() || info.size > maxBytes) throw new Error(`Clinical ${label} evidence exceeds its bound.`);
  const bytes = await readFile(file.absolutePath);
  if (bytes.length > maxBytes) throw new Error(`Clinical ${label} evidence exceeds its bound.`);
  return bytes;
}

/** The manifest of the retrieval that wrote one raw file, checked against the current source binding. */
export async function readAttestedClinicalManifest(vaultRoot: string, rawRef: string, binding: SourceBinding, label = "source", expectedDigest?: string): Promise<AttestedManifest> {
  const parts = clinicalRawPathSchema.parse(rawRef).split("/");
  const manifestPath = `${parts.slice(0, 5).join("/")}/manifest.json`;
  const bytes = await readBoundedClinicalFile(vaultRoot, manifestPath, 4 * 1024 * 1024, label);
  const manifestSha256 = sha256(bytes);
  if (expectedDigest && manifestSha256 !== expectedDigest) throw new Error("Clinical manifest integrity mismatch.");
  const manifest = clinicalRawManifestSchema.parse(JSON.parse(bytes.toString("utf8")));
  if (parts[3] !== manifest.connectionId || parts[4] !== manifest.retrievalJobId
    || manifest.sourceSystem !== binding.sourceSystem || manifest.fhirBaseUrlHash !== binding.fhirBaseUrlHash
    || ((expectedDigest || manifest.sourceSystem === "apple-health-fhir") && manifest.connectionId !== binding.connectionId)
    || manifest.patientIdHash !== binding.patientIdHash) throw new Error(`Clinical ${label} source binding is invalid.`);
  return { manifest, manifestPath, manifestSha256 };
}

/** Read one immutable raw page, checked against its own manifest and the current source binding. */
export async function readAttestedClinicalPage(vaultRoot: string, rawRef: string, binding: SourceBinding, resourceType: string, label = "source", expected?: { manifestPath: string; manifestSha256: string; pageSha256: string }) {
  const { manifest, manifestPath } = await readAttestedClinicalManifest(vaultRoot, rawRef, binding, label, expected?.manifestSha256);
  if (expected && expected.manifestPath !== manifestPath) throw new Error("Clinical manifest location mismatch.");
  const files = manifest.resourceFiles.filter((file) => file.resourceType === resourceType
    && path.posix.join(path.posix.dirname(manifestPath), file.relativePath) === rawRef);
  if (files.length !== 1 || (expected && files[0]?.sha256 !== expected.pageSha256)) throw new Error(`Clinical ${label} page is not manifest-bound.`);
  const page = await readBoundedClinicalFile(vaultRoot, rawRef, CLINICAL_RAW_RESOURCE_FILE_MAX_BYTES, label);
  if (sha256(page) !== files[0]!.sha256) throw new Error(`Clinical ${label} page integrity mismatch.`);
  return page;
}

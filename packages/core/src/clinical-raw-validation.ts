import path from "node:path";
import {
  CLINICAL_RAW_RETIREMENT_FILENAME,
  clinicalFhirManifestPathSchema,
  clinicalRawManifestSchema,
  clinicalRawRetirementSchema,
} from "@murphai/clinical-records";
import { readJsonFile } from "./fs.ts";
import { safeStatAndHashVaultFile } from "./raw-artifact-integrity.ts";
import type { ValidationIssue } from "./types.ts";

export function clinicalRawSnapshotDirectory(relativePath: string): string | null {
  const directory = relativePath.split("/").slice(0, 5).join("/");
  return clinicalFhirManifestPathSchema.safeParse(`${directory}/manifest.json`).success
    ? directory : null;
}

export function groupClinicalRawSnapshotFiles(rawFiles: readonly string[]): Map<string, string[]> {
  const snapshots = new Map<string, string[]>();
  for (const relativePath of rawFiles) {
    const directory = clinicalRawSnapshotDirectory(relativePath);
    if (directory === null) continue;
    const files = snapshots.get(directory) ?? [];
    files.push(relativePath);
    snapshots.set(directory, files);
  }
  return snapshots;
}

/** Clinical interpretation stays with the importer; this checks stored evidence. */
export async function validateClinicalRawSnapshot(
  vaultRoot: string,
  manifestPath: string,
  rawFiles: readonly string[],
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const invalid = (message: string, artifactPath = manifestPath) => {
    issues.push({ severity: "error", code: "RAW_MANIFEST_INVALID", message, path: artifactPath });
  };
  let parsed: ReturnType<typeof clinicalRawManifestSchema.safeParse>;
  try {
    parsed = clinicalRawManifestSchema.safeParse(await readJsonFile(vaultRoot, manifestPath));
  } catch {
    invalid("Clinical raw manifest could not be read.");
    return issues;
  }
  if (!parsed.success) {
    invalid("Clinical raw manifest does not satisfy the clinical manifest contract.");
    return issues;
  }
  const manifest = parsed.data;
  const directory = path.posix.dirname(manifestPath);
  if (directory !== `raw/clinical/fhir/${manifest.connectionId}/${manifest.retrievalJobId}`) {
    invalid("Clinical raw manifest path does not match its connection and retrieval identity.");
    return issues;
  }
  const artifacts = manifestArtifacts(directory, manifest);
  const retirementPath = `${directory}/${CLINICAL_RAW_RETIREMENT_FILENAME}`;
  const retired = rawFiles.includes(retirementPath)
    ? await readRetiredPaths(vaultRoot, manifestPath, retirementPath, directory, artifacts, invalid)
    : new Set<string>();
  const boundFiles = new Set([manifestPath, retirementPath, ...artifacts.map(artifact => artifact.relativePath)]);
  for (const relativePath of rawFiles) {
    if (relativePath.startsWith(`${directory}/`) && !boundFiles.has(relativePath)) {
      invalid("Clinical raw artifact is not bound by its snapshot manifest.", relativePath);
    }
  }
  if (manifest.schemaVersion === "murph.clinical-raw-manifest.v3" && manifest.batch?.previous) {
    artifacts.push({ relativePath: manifest.batch.previous.manifestPath, sha256: manifest.batch.previous.sha256 });
  }
  for (const artifact of artifacts) {
    const issue = await checkArtifact(vaultRoot, artifact, retired);
    if (issue) issues.push(issue);
  }
  return issues;
}

type ManifestArtifact = { relativePath: string; sha256: string; byteSize?: number; attachment?: boolean };

function manifestArtifacts(directory: string, manifest: ReturnType<typeof clinicalRawManifestSchema.parse>): ManifestArtifact[] {
  const artifacts: ManifestArtifact[] =
    manifest.resourceFiles.map(file => ({ relativePath: `${directory}/${file.relativePath}`, sha256: file.sha256 }));
  for (const attachment of manifest.documentAttachments ?? []) {
    if (attachment.status === "downloaded") {
      artifacts.push({ relativePath: `${directory}/${attachment.relativePath}`, sha256: attachment.sha256, byteSize: attachment.byteLength, attachment: true });
    }
  }
  return artifacts;
}

/**
 * Whether a clinical raw file was retired on purpose: its batch's retirement
 * record, bound to the batch manifest, lists it. An event revision that cited a
 * copy before it was retired still names it. Each batch is read once per lookup.
 */
export function createRetiredClinicalRawLookup(vaultRoot: string): (relativePath: string) => Promise<boolean> {
  const batches = new Map<string, Promise<ReadonlySet<string>>>();
  return async (relativePath) => {
    const directory = clinicalRawSnapshotDirectory(relativePath);
    if (directory === null) return false;
    const retired = batches.get(directory) ?? readBatchRetiredPaths(vaultRoot, directory);
    batches.set(directory, retired);
    return (await retired).has(relativePath);
  };
}

async function readBatchRetiredPaths(vaultRoot: string, directory: string): Promise<ReadonlySet<string>> {
  const manifestPath = `${directory}/manifest.json`;
  let parsed: ReturnType<typeof clinicalRawManifestSchema.safeParse>;
  try {
    parsed = clinicalRawManifestSchema.safeParse(await readJsonFile(vaultRoot, manifestPath));
  } catch {
    return new Set();
  }
  if (!parsed.success || directory !== `raw/clinical/fhir/${parsed.data.connectionId}/${parsed.data.retrievalJobId}`) return new Set();
  let valid = true;
  const retired = await readRetiredPaths(vaultRoot, manifestPath, `${directory}/${CLINICAL_RAW_RETIREMENT_FILENAME}`, directory,
    manifestArtifacts(directory, parsed.data), () => { valid = false; });
  return valid ? retired : new Set();
}

/** A listed file must hold its manifest bytes; it may be absent only when its batch's retirement record lists it. */
async function checkArtifact(
  vaultRoot: string,
  artifact: { relativePath: string; sha256: string; byteSize?: number },
  retired: ReadonlySet<string>,
): Promise<ValidationIssue | null> {
  const actual = await safeStatAndHashVaultFile(vaultRoot, artifact.relativePath);
  if (actual.kind === "invalid") {
    return { severity: "error", code: actual.code, message: actual.message, path: artifact.relativePath };
  }
  if (actual.kind === "missing") {
    return retired.has(artifact.relativePath)
      ? null
      : { severity: "error", code: "RAW_REFERENCE_MISSING", message: "Clinical manifest evidence is missing.", path: artifact.relativePath };
  }
  if (actual.integrity.sha256 !== artifact.sha256
    || (artifact.byteSize !== undefined && actual.integrity.byteSize !== artifact.byteSize)) {
    return { severity: "error", code: "RAW_MANIFEST_INVALID", message: "Clinical manifest evidence bytes or sha256 do not match.", path: artifact.relativePath };
  }
  return null;
}

/**
 * A retirement record names manifest artifacts that were removed as copies of
 * evidence kept elsewhere. It must bind this manifest's bytes and list only its
 * resource files and downloaded attachments; anything else invalidates it.
 */
async function readRetiredPaths(
  vaultRoot: string,
  manifestPath: string,
  retirementPath: string,
  directory: string,
  artifacts: ReadonlyArray<{ relativePath: string; attachment?: boolean }>,
  invalid: (message: string, artifactPath?: string) => void,
): Promise<Set<string>> {
  let parsed: ReturnType<typeof clinicalRawRetirementSchema.safeParse>;
  try {
    parsed = clinicalRawRetirementSchema.safeParse(await readJsonFile(vaultRoot, retirementPath));
  } catch {
    invalid("Clinical raw retirement record could not be read.", retirementPath);
    return new Set();
  }
  const manifestFile = await safeStatAndHashVaultFile(vaultRoot, manifestPath);
  const listed = new Set(artifacts.map(artifact => artifact.relativePath));
  const attachments = new Set(artifacts.filter(artifact => artifact.attachment).map(artifact => artifact.relativePath));
  const retired = new Set(parsed.success ? parsed.data.files.map(file => `${directory}/${file}`) : []);
  const digestKeys = parsed.success ? Object.keys(parsed.data.contentDigests ?? {}) : [];
  if (!parsed.success || manifestFile.kind !== "ok" || manifestFile.integrity.sha256 !== parsed.data.manifestSha256
    || retired.size !== parsed.data.files.length || [...retired].some(file => !listed.has(file))
    || digestKeys.some(file => !attachments.has(`${directory}/${file}`))) {
    invalid("Clinical raw retirement record does not match its snapshot manifest.", retirementPath);
    return new Set();
  }
  return retired;
}

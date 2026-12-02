import { createHash } from "node:crypto";
import {
  classifyClinicalFhirSourceRevision, fhirResourceTypeToSlug, hashClinicalFhirBaseUrl,
  indexOriginalClinicalResources, type ClinicalImportPlan, type ClinicalRawManifest,
} from "@murphai/clinical-records";
import type { ClinicalRetrievalBinding } from "@murphai/core";

export function bindClinicalRetrieval(
  manifest: ClinicalRawManifest, manifestPath: string, manifestSha256: string,
  pages: readonly { rawPath: string; relativePath: string; content: string }[], plan: ClinicalImportPlan,
): ClinicalRetrievalBinding {
  const binding: ClinicalRetrievalBinding = {
    representation: "original-json-v1", sourceSystem: manifest.sourceSystem, connectionId: manifest.connectionId,
    fhirBaseUrlHash: manifest.fhirBaseUrlHash, patientIdHash: manifest.patientIdHash,
    manifestPath, manifestSha256, parents: [],
  };
  if (manifest.sourceSystem === "apple-health-fhir" && manifest.fhirBaseUrlHash ===
    hashClinicalFhirBaseUrl("https://healthkit.invalid/source/" + manifest.connectionId.slice("apple-health-".length))) return binding;
  const byPath = new Map(pages.map(page => [page.rawPath, page]));
  const indexed = new Map<string, ReturnType<typeof indexOriginalClinicalResources>>();
  for (const decision of plan.decisions) {
    if (decision.action !== "upsert") continue;
    const { externalRef: ref, evidence } = decision.payload;
    const item = evidence[0];
    const page = item?.rawRef && byPath.get(item.rawRef);
    if (!page || evidence.length !== 1) continue;
    const file = manifest.resourceFiles.find(file => file.relativePath === page.relativePath);
    if (!file || fhirResourceTypeToSlug(file.resourceType) !== ref.resourceType || item?.sourceLabel !== file.resourceType + "/" + ref.resourceId) continue;
    let index = indexed.get(page.rawPath);
    if (!index) { index = indexOriginalClinicalResources(page.content); indexed.set(page.rawPath, index); }
    const content = index.get(item.sourceLabel);
    if (!content) continue;
    const revision = classifyClinicalFhirSourceRevision(JSON.parse(content).meta?.lastUpdated);
    if (revision.source !== "resource" || revision.version !== ref.version) continue;
    binding.parents.push({
      type: file.resourceType, id: ref.resourceId, version: revision.version, system: ref.system,
      rawRef: page.rawPath, pageSha256: file.sha256, contentSha256: createHash("sha256").update(content).digest("hex"),
    });
  }
  return binding;
}

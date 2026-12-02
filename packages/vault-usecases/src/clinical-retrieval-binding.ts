import { appleHealthChartFallbackBaseHash } from "@murphai/clinical-records/apple-health";
import { createHash } from "node:crypto";
import {
  classifyClinicalFhirSourceRevision, fhirResourceTypeToSlug,
  indexOriginalClinicalResources, type ClinicalRawManifest,
} from "@murphai/clinical-records";
import { heldAppleClinicalParents, type ClinicalRetrievalBinding } from "@murphai/core";
import type { EventImportDecision } from "@murphai/contracts";

function bindClinicalRetrieval(
  manifest: ClinicalRawManifest, manifestPath: string, manifestSha256: string,
  pages: readonly { rawPath: string; relativePath: string; content: string }[], decisions: EventImportDecision[],
): ClinicalRetrievalBinding {
  const binding: ClinicalRetrievalBinding = {
    representation: "original-json-v1", sourceSystem: manifest.sourceSystem, connectionId: manifest.connectionId,
    fhirBaseUrlHash: manifest.fhirBaseUrlHash, patientIdHash: manifest.patientIdHash,
    manifestPath, manifestSha256, parents: [],
  };
  const byPath = new Map(pages.map(page => [page.rawPath, page]));
  const indexed = new Map<string, ReturnType<typeof indexOriginalClinicalResources>>();
  for (const decision of decisions) {
    if (decision.action !== "upsert") continue;
    const { externalRef: ref, evidence } = decision.payload;
    if (!ref || ref.facet || evidence?.length !== 1) continue;
    const item = evidence[0];
    const page = item?.rawRef && byPath.get(item.rawRef);
    if (!page) continue;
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

function usesFallbackIssuer(manifest: ClinicalRawManifest): boolean {
  return manifest.sourceSystem === "apple-health-fhir" && manifest.fhirBaseUrlHash ===
    appleHealthChartFallbackBaseHash(manifest.connectionId.slice("apple-health-".length));
}

export async function prepareClinicalPublication(input: {
  vaultRoot: string;
  generation?: number; batch?: { runId: string }; assertCurrent?: () => Promise<void>;
  evidenceRepresentation?: "original-json-v1";
}, prepared: { manifest: ClinicalRawManifest; manifestPath: string; pages: Parameters<typeof bindClinicalRetrieval>[3] },
  manifestSha256: string, decisions: EventImportDecision[], reviewDecisionCount: number) {
  const apple = prepared.manifest.sourceSystem === "apple-health-fhir";
  if (!input.evidenceRepresentation || (!apple && !(input.generation && input.batch && input.assertCurrent))) {
    return { decisions, clinicalEvidence: undefined };
  }
  const binding = bindClinicalRetrieval(prepared.manifest, prepared.manifestPath, manifestSha256, prepared.pages, decisions);
  const fallbackIssuer = usesFallbackIssuer(prepared.manifest);
  const refs = decisions.map(d => d.action === "upsert" ? d.payload.externalRef! : d.externalRef);
  const held = apple ? await heldAppleClinicalParents(input.vaultRoot, binding, refs, fallbackIssuer) : [];
  const admitted = decisions.filter((_, i) => !held[i]);
  // Each retrieval has one source system and patient, and a single decision per resource.
  const heldIds = new Set(refs.flatMap((ref, i) => held[i] ? [ref.resourceType + "/" + ref.resourceId] : []));
  // A base-less repeat can agree with a frozen witness but can never establish one.
  binding.parents = fallbackIssuer ? [] : binding.parents.filter(p => !heldIds.has(fhirResourceTypeToSlug(p.type) + "/" + p.id));
  const labRefs = admitted.flatMap(d => d.action === "upsert" && d.payload.kind === "test" && d.payload.testCategory === "laboratory"
    ? [d.payload.externalRef!] : []);
  return { decisions: admitted, clinicalEvidence: {
    binding, reviewDecisionCount: reviewDecisionCount + decisions.length - admitted.length,
    labResultCount: labRefs.length, labRefs,
  } };
}

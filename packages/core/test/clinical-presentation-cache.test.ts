import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { externalRefForFhir, indexOriginalClinicalResources } from "@murphai/clinical-records";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ClinicalProofLocator, ClinicalWitness } from "../src/clinical-proof-types.ts";
import { readClinicalPresentationAliases } from "../src/clinical-presentation.ts";

const fixture = vi.hoisted(() => ({ witnesses: [] as ClinicalWitness[], reads: 0 }));
vi.mock("../src/clinical-change-receipts.ts", () => ({
  clinicalWitnesses: async function* () { yield* fixture.witnesses; },
}));
vi.mock("../src/domains/events/ledger.ts", () => ({
  historicalClinicalParentIds: async (_root: string, refs: { resourceId: string }[]) => refs.map(r => new Set(["apple-" + r.resourceId])),
  findEventsByExternalRefs: async ({ refs }: { refs: { resourceId: string }[] }) => refs.map(r => ({ id: "direct-" + r.resourceId })),
}));
// The importer/restore journeys verify the manifests. Count actual page reads here.
vi.mock("../src/clinical-evidence.ts", () => ({
  readAttestedClinicalPage: async (root: string, file: string) => {
    fixture.reads++;
    return readFile(path.join(root, file));
  },
}));

it("retains a complete certification for a warm vault with more than 2048 pairs", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "clinical-cache-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const version = "2025-03-02T00:00:00.000Z";
  const count = 2049;
  const pageSize = 100;
  const records = Array.from({ length: count }, (_, i) => ({ resourceType: "Observation" as const, id: "r-" + i, meta: { lastUpdated: version } }));
  for (let offset = 0; offset < count; offset += pageSize) {
    const batch = records.slice(offset, offset + pageSize);
    const page = JSON.stringify(batch);
    const contents = indexOriginalClinicalResources(page);
    const bySource = await Promise.all((["apple-health-fhir", "epic-fhir"] as const).map(async sourceSystem => {
      const connectionId = sourceSystem === "apple-health-fhir" ? "apple-health-" + hash("synthetic bundle") : "direct";
      const dir = "raw/clinical/fhir/" + connectionId + "/run";
      const rawRef = dir + "/page-" + offset + ".json";
      const manifestPath = dir + "/manifest.json";
      await mkdir(path.join(root, dir), { recursive: true });
      await writeFile(path.join(root, manifestPath), "{}");
      await writeFile(path.join(root, rawRef), page);
      return batch.map(({ id, resourceType }): ClinicalProofLocator => {
        const source = { connectionId, sourceSystem, fhirBaseUrlHash: hash("synthetic issuer"), patientIdHash: hash("synthetic patient") };
        return { ...source, id, type: resourceType, version, representation: "original-json-v1",
          system: externalRefForFhir({ ...source, resourceId: id, resourceType, version }).system,
          rawRef, manifestPath, manifestSha256: hash("{}"), pageSha256: hash(page),
          contentSha256: hash(contents.get(resourceType + "/" + id)!) };
      });
    }));
    bySource[0]!.forEach((apple, i) => fixture.witnesses.push({ apple, direct: bySource[1]![i]! }));
  }
  const cold = await readClinicalPresentationAliases(root);
  expect([...cold.values()].filter(Boolean).length).toBe(count);
  expect(fixture.reads).toBe(2 * Math.ceil(count / pageSize));
  fixture.reads = 0;
  const warm = await readClinicalPresentationAliases(root);
  expect([...warm.values()].filter(Boolean).length).toBe(count);
  expect(fixture.reads).toBe(0);
});

import { expect, test } from "vitest";
import type { CanonicalEntity } from "../src/canonical-entities.ts";
import { toBrowserVaultLabResultRows } from "../src/browser-replica/lab-results.ts";
import { extractMetricPointsFromCanonicalEntities } from "../src/metrics/index.ts";
import { buildMedicalSummary } from "../src/medical-summary.ts";
import { renderMedicalSummaryPdf } from "../src/medical-summary-pdf.ts";

const identity = { name: "Sable Quill", dob: "1981-07-12" };
function entity(family: CanonicalEntity["family"], kind: string, title: string, attributes: Record<string, unknown>,
  date = "2025-05-20"): CanonicalEntity {
  const id = [family, kind, title, date].join("-");
  return { family, kind, title, attributes, date, entityId: id, path: "", recordClass: family === "event" ? "ledger" : "bank",
    occurredAt: date + "T09:00:00Z", primaryLookupId: id, lookupIds: [], experimentSlug: null, status: null,
    body: null, frontmatter: null, links: [], relatedIds: [], stream: null, tags: [] };
}
function hospital(kind: string, data: Record<string, unknown>) {
  const note = "Imported clinical statement\n\n" + JSON.stringify(data);
  return entity("event", "note", kind, { noteType: "fhir_" + kind,
    sections: [{ text: note.slice(0, 35) }, { text: note.slice(35) }] });
}
test("medical summary merges source statements, uses clinical dates and retains lab flags and ranges", async () => {
  const tests = ["2023-04-06", "2025-05-20"].map((day, i) => entity("event", "test", "Panel", { results: [
    { analyte: "Marker Beta", value: i ? 6 : 3, unit: "mg/dL", referenceRange: { low: 1, high: 9 }, flag: i ? "abnormal" : "normal" },
    { analyte: "Marker Alpha", textValue: "Negative" },
  ] }, day));
  const labs = toBrowserVaultLabResultRows({ entities: tests, points: extractMetricPointsFromCanonicalEntities(tests) });
  const records = [entity("allergy", "allergy", "Allergy", { substance: "Sesame", reaction: "Hives" }),
    entity("condition", "condition", "Migraine", { clinicalStatus: "active" }),
    hospital("condition", { code: { text: "Migraine" }, clinicalStatus: { coding: [{ code: "active" }] } }),
    hospital("condition", { code: { text: "Prior fracture" }, clinicalStatus: { coding: [{ code: "resolved" }] } }),
    hospital("condition", { code: { text: "Unclassified finding" } }),
    entity("regimen", "medication", "Synthetic tablets", { kind: "medication", status: "active", dose: 2, unit: "mg" }),
    hospital("medicationrequest", { medicationCodeableConcept: { text: "Example drug" }, status: "active", intent: "order" }),
    hospital("medicationstatement", { medicationCodeableConcept: { text: "Withdrawn drug" }, status: "stopped" }),
    hospital("procedure", { code: { text: "Procedure 界" }, status: "completed" }),
    hospital("immunization", { vaccineCode: { text: "Vaccine A" }, occurrenceDateTime: "2020-07-01", status: "completed" }),
    hospital("encounter", { serviceProvider: { display: "Cedar Clinic" }, period: { start: "2025-01-02" } }),
    entity("family", "family", "Relative", { relationship: "Sibling", conditions: ["Migraine"] }),
    entity("event", "measurement", "Vitals", { measurements: [{ metric: "body-height", value: 160, unit: "cm" }] })];
  const summary = buildMedicalSummary(records, labs, identity);
  expect(summary.sections.map(x => x.heading)).toEqual(["Allergies","Conditions","Medications","Vaccines","Surgeries and procedures",
    "Recent lab results","Latest vitals","Family history","Doctors and hospitals","Recent visits"]);
  const by = Object.fromEntries(summary.sections.map(section => [section.heading, section.rows]));
  expect(by.Conditions).toEqual(["Migraine · Current", "Unclassified finding · Status unknown", "Prior fracture · Past"]);
  expect(by["Recent lab results"]).toEqual(["Marker Beta · 6 mg/dL · Flag: abnormal · Lab range: 1–9 · 2025-05-20",
    "Marker Alpha · Negative · 2025-05-20"]);
  expect(by["Surgeries and procedures"]).toEqual(["Procedure 界 · completed"]);
  expect(by.Medications).toEqual(["Example drug · Active order", "Synthetic tablets · 2 mg"]);
  expect(by["Family history"]).toEqual(["Sibling · Migraine"]);
  expect(by["Doctors and hospitals"]).toEqual(["Cedar Clinic"]);
  expect(by["Latest vitals"]).toEqual(["Body height · 160 cm · 2025-05-20"]);
  const pdf = await renderMedicalSummaryPdf(summary, "2025-05-21");
  expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  expect(await renderMedicalSummaryPdf(buildMedicalSummary(records.reverse(), labs.reverse(), identity), "2025-05-21")).toEqual(pdf);
});
test("empty sections disappear and the newest ten distinct visits survive a long history", () => {
  expect(buildMedicalSummary([], [], identity).sections).toEqual([]);
  const visits = Array.from({ length: 500 }, (_, i) => entity("event", "encounter", "Visit " + i, {},
    new Date(Date.UTC(2022, 0, i + 1)).toISOString().slice(0,10)));
  const [section] = buildMedicalSummary(visits, [], identity).sections;
  expect(section?.omitted).toBe(490);
  expect(section?.rows).toHaveLength(10);
  expect(section?.rows[0]).toContain("Visit 499");
});

test("retains uncertainty in conflicting histories and in a dispense without evidence of use", () => {
  const records = [
    hospital("condition", { code: { text: "Sample condition" }, clinicalStatus: "resolved" }),
    entity("condition", "condition", "Sample condition", { clinicalStatus: "active" }),
    hospital("condition", { code: { text: "Withdrawn diagnosis" }, verificationStatus: "refuted" }),
    hospital("medicationdispense", { medicationCodeableConcept: { text: "Example refill" }, status: "completed" }),
    hospital("medicationrequest", { medicationCodeableConcept: { text: "Future drug" }, status: "active", intent: "proposal" }),
  ];
  expect(buildMedicalSummary(records, [], identity).sections.map(s => s.rows)).toEqual([
    ["Sample condition · Source statuses differ"], ["Example refill · Dispensed · Current use unknown"],
  ]);
});

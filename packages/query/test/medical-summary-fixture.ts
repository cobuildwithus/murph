import type { CanonicalEntity } from "../src/canonical-entities.ts";
import { toBrowserVaultLabResultRows } from "../src/browser-replica/lab-results.ts";
import { extractMetricPointsFromCanonicalEntities } from "../src/metrics/index.ts";
export const identity = { name: "Sable Quill", dob: "1981-07-12" };
export function entity(family: CanonicalEntity["family"], kind: string, title: string, attributes: Record<string, unknown>,
  date = "2025-05-20"): CanonicalEntity {
  const id = [family, kind, title, date].join("-");
  return { family, kind, title, attributes, date, entityId: id, path: "", recordClass: family === "event" ? "ledger" : "bank",
    occurredAt: date + "T09:00:00Z", primaryLookupId: id, lookupIds: [], experimentSlug: null, status: null,
    body: null, frontmatter: null, links: [], relatedIds: [], stream: null, tags: [] };
}
export function hospital(kind: string, data: Record<string, unknown>) {
  const note = "Imported clinical statement\n\n" + JSON.stringify(data);
  return entity("event", "note", kind, { noteType: "fhir_" + kind,
    sections: [{ text: note.slice(0, 35) }, { text: note.slice(35) }] });
}

export const day = "2025-09-18";
const clinic = "Linden Grove Clinic";
const labDay = "2025-09-04";
export function sampleRecords() {
  const conditions = [
    ["Eczema", "active", "2017"], ["Seasonal rhinitis", "active", "2013"], ["Migraine", "active", "2022-04"],
    ["Ankle sprain", "resolved", "2018"], ["Gallstones", "resolved", "2021-03"],
  ].map(([name, status, date]) => hospital("condition", { code: { text: name }, clinicalStatus: status,
    [status === "active" ? "onsetDateTime" : "abatementDateTime"]: date }));
  const meds = [
    ["medicationrequest", "Cetirizine 10 mg", "One tablet daily during pollen season"],
    ["medicationstatement", "Sumatriptan 50 mg", "One tablet at the start of a migraine"],
    ["medicationrequest", "Hydrocortisone 1% cream", "Apply a thin layer as needed"],
  ].map(([kind, name, instructions]) => hospital(kind!, {
    status: "active", medicationCodeableConcept: { text: name },
    [kind === "medicationrequest" ? "dosageInstruction" : "dosage"]: [{ text: instructions }],
  }));
  const vaccines = [["Hepatitis A", "2018-06-07"], ["Hepatitis A", "2019-02-08"], ["MMR", "1987-03-17"],
    ["Varicella", "2003-11-06"], ["Shingles", "2025-08-14"]].map(([name, date]) => hospital("immunization",
    { status: "completed", vaccineCode: { text: name }, occurrenceDateTime: date }));
  return [
    hospital("allergyintolerance", { code: { text: "Latex" }, criticality: "high",
      reaction: [{ manifestation: [{ text: "Wheezing" }] }] }),
    entity("allergy", "allergy", "Adhesive tape", { reaction: "Localized redness" }),
    ...conditions, ...meds, ...vaccines,
    entity("regimen", "supplement", "Riboflavin", { kind: "supplement", dose: 100, unit: "mg",
      status: "active", schedule: "With breakfast", note: "Member reported." }),
    hospital("procedure", { code: { text: "Gallbladder removal" }, status: "completed", performedDateTime: "2021-03" }),
    hospital("procedure", { code: { text: "Cataract extraction" }, status: "completed", performedDateTime: "2024" }),
    entity("event", "measurement", "Office measurements", { facility: clinic, measurements: [
      { metric: "systolic-blood-pressure", value: 122, unit: "mmHg" },
      { metric: "diastolic-blood-pressure", value: 82, unit: "mmHg" },
      { metric: "body-height", value: 171, unit: "cm" }, { metric: "body-weight", value: 74, unit: "kg" },
    ] }, "2025-09-10"),
    entity("event", "measurement", "Resting pulse", { facility: clinic,
      measurements: [{ metric: "resting-heart-rate", value: 65, unit: "bpm" }] }, "2025-09-16"),
    ...[["Brother", "Eczema"], ["Mother", "Osteoporosis"], ["Maternal aunt", "Glaucoma"], ["Father", "Gout"]]
      .map(([relationship, condition]) => entity("family", "family", relationship!, { relationship, conditions: [condition] })),
    entity("provider", "provider", "Dr. Una Feld", { specialty: "Primary care", organization: clinic }),
    entity("provider", "provider", "Dr. Lev Vale", { specialty: "Neurology", organization: clinic }),
    ...[["2025-09-10", "Annual exam", "Dr. Una Feld"], ["2025-07-21", "Headache follow-up", "Dr. Lev Vale"],
      ["2025-05-13", "Skin review", "Dr. Una Feld"]].map(([date, type, clinician]) =>
        entity("event", "encounter", type!, { encounterType: type, clinician, facility: clinic }, date)),
  ];
}
export function sampleLabs() {
  const panel = entity("event", "test", "Chemistry panel", { labName: "Birch Path Laboratory", results: [
    { analyte: "Potassium", value: 3.2, unit: "mmol/L", flag: "low", referenceRange: { low: 3.5, high: 5.1 } },
    { analyte: "Uric acid", value: 8.1, unit: "mg/dL", flag: "high", referenceRange: { high: 7 } },
    { analyte: "Vitamin A", value: 7, unit: "μg/dL", flag: "critical", referenceRange: { low: 20, high: 60 } },
    { analyte: "Sodium", value: 139, unit: "mmol/L", referenceRange: { low: 135, high: 145 } },
    ...[["Albumin", 4.1, "g/dL", 3.6, 5], ["Calcium", 9.1, "mg/dL", 8.6, 10.2],
      ["Chloride", 101, "mmol/L", 98, 107], ["Magnesium", 2.1, "mg/dL", 1.7, 2.4],
      ["Phosphorus", 3.2, "mg/dL", 2.5, 4.5], ["Total protein", 7, "g/dL", 6.3, 8.2],
      ["Bilirubin", 0.7, "mg/dL", 0.2, 1.2], ["Urea nitrogen", 15, "mg/dL", 8, 23],
    ].map(([analyte, value, unit, low, high]) => ({ analyte, value, unit, flag: "normal", referenceRange: { low, high } })),
  ] }, labDay);
  return toBrowserVaultLabResultRows({ entities: [panel], points: extractMetricPointsFromCanonicalEntities([panel]) });
}

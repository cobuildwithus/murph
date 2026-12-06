import { spawnSync } from "node:child_process";
import PDFDocument from "pdfkit";
import { expect, test, vi } from "vitest";
import { buildMedicalSummary, medicalSummarySchema } from "../src/medical-summary.ts";
import { renderMedicalSummaryPdf } from "../src/medical-summary-pdf.ts";
import { day, entity, hospital, identity, sampleLabs, sampleRecords } from "./medical-summary-fixture.ts";

function sample() {
  return buildMedicalSummary(sampleRecords(), sampleLabs(), identity);
}

test("projects clinical rows, preserves date precision and names the contributing sources", () => {
  const summary = sample();
  expect(medicalSummarySchema.parse(summary)).toEqual(summary);
  expect(summary.sections.map(s => s.heading)).toEqual(["Allergies", "Conditions", "Medications", "Vaccines",
    "Surgeries and procedures", "Recent lab results", "Latest vitals", "Family history", "Doctors and hospitals", "Recent visits"]);
  const by = Object.fromEntries(summary.sections.map(s => [s.heading, s.rows]));
  expect(by.Allergies).toContainEqual({ label: "Latex", detail: "Wheezing. Severe." });
  expect(by.Conditions).toContainEqual({ label: "Migraine", detail: "Since Apr 2022.", group: "current" });
  expect(by.Conditions).toContainEqual({ label: "Gallstones", detail: "Mar 2021. Resolved.", group: "past" });
  expect(by.Medications).toContainEqual({ label: "Riboflavin 100 mg", detail: "With breakfast. Told to Murph." });
  expect(by.Medications).toContainEqual({ label: "Cetirizine 10 mg", detail: "One tablet daily during pollen season" });
  expect(by.Vaccines).toContainEqual({ label: "Hepatitis A", detail: "2 doses, last Feb 8, 2019" });
  expect(by["Surgeries and procedures"]).toEqual([
    { label: "Cataract extraction", detail: "2024" }, { label: "Gallbladder removal", detail: "Mar 2021" },
  ]);
  expect(by["Latest vitals"]).toContainEqual({ label: "Blood pressure", detail: "122/82 mmHg · Sep 10, 2025 · Linden Grove Clinic" });
  expect(by["Latest vitals"]).toContainEqual({ label: "Resting heart rate", detail: "65 bpm · Sep 16, 2025 · Garmin" });
  expect(by["Family history"]).toContainEqual({ label: "Brother", detail: "Eczema" });
  expect(by["Doctors and hospitals"]).toHaveLength(3);
  expect(by["Doctors and hospitals"]).toContainEqual({ label: "Dr. Lev Vale", detail: "Neurology · Linden Grove Clinic" });
  expect(by["Recent visits"]?.[0]).toEqual({ label: "Sep 10, 2025", detail: "Annual exam · Dr. Una Feld, Linden Grove Clinic" });
  expect(summary.sources).toEqual(["Linden Grove Clinic", "Birch Path Laboratory (Sep 4, 2025)", "Garmin", "what Sable told Murph"]);
});

test("missing and conflicting conditions retain uncertainty and only current medications appear", async () => {
  const conditions = [
    hospital("condition", { code: { text: "Mixed history" }, clinicalStatus: "resolved" }),
    entity("condition", "condition", "Mixed history", { clinicalStatus: "active" }),
    hospital("condition", { code: { text: "Missing status" } }),
    hospital("condition", { code: { text: "Past finding" }, clinicalStatus: "resolved" }),
    hospital("condition", { code: { text: "Unconfirmed finding" }, verificationStatus: "refuted" }),
  ];
  const excluded = [
    hospital("medicationdispense", { medicationCodeableConcept: { text: "Refill" }, status: "completed" }),
    hospital("medicationrequest", { medicationCodeableConcept: { text: "Proposed drug" }, intent: "proposal", status: "active" }),
    hospital("medicationstatement", { medicationCodeableConcept: { text: "Previous drug" }, status: "stopped" }),
    entity("regimen", "medication", "Ended course", { kind: "medication", status: "active", stoppedOn: day }),
  ];
  const summary = buildMedicalSummary([...conditions, ...excluded], [], identity);
  expect(summary.sections).toEqual([{ heading: "Conditions", omitted: 0, rows: [
    { group: "past", label: "Past finding", detail: "Resolved." },
    { group: "unknown", label: "Missing status", detail: "" }, { group: "unknown", label: "Mixed history", detail: "" },
  ] }]);
  const printed = vi.spyOn(PDFDocument.prototype, "text");
  try {
    await renderMedicalSummaryPdf(summary, day);
    expect(printed.mock.calls.map(call => call[0])).toContain("NO STATUS ON RECORD");
  } finally {
    printed.mockRestore();
  }
});

test("duplicate doses and explicit no-known-allergies entries each produce one row", () => {
  const noKnown = entity("event", "clinical_assertion", "Allergy review", { domain: "allergy", assertion: "no_known_allergies" });
  const dose = hospital("immunization", { status: "completed", vaccineCode: { text: "MMR" }, occurrenceDateTime: "2014-02-03" });
  const sections = buildMedicalSummary([noKnown, noKnown, dose, dose], [], identity).sections;
  expect(sections.map(s => s.rows)).toEqual([[{ label: "No known allergies", detail: "" }], [{ label: "MMR", detail: "Feb 3, 2014" }]]);
});

test("latest test per specimen preserves only reported flags, ranges, comparators and pending status", () => {
  const base = sampleLabs()[0]!;
  const flags = ["h", "critical high", "HH", "l", "critical-low", "LL", "abnormal", "other", null];
  const labs = flags.map((flag, i) => ({ ...base, id: String(i), analyte: "Analyte " + i, biomarkerKey: "marker-" + i,
    flag, comparator: "<" as const, value: 5, unit: "mg/L", date: "2024-03-08", observedAt: "2024-03-08T09:00:00Z" }));
  const result = buildMedicalSummary([], [...labs, { ...labs[0]!, value: 4, observedAt: "2022-02-01T09:00:00Z" },
    { ...base, id: "p", biomarkerKey: "p", analyte: "Awaited test", parentResultStatus: "pending", flag: null },
    { ...base, id: "t", biomarkerKey: "t", analyte: "Text test", textValue: "Negative", value: null, flag: null,
      referenceRange: { text: "Negative" } },
  ], identity).sections[0];
  expect(result?.heading).toBe("Recent lab results");
  if (result?.heading !== "Recent lab results") throw new Error("Missing lab table");
  expect(result.rows.filter(r => r.test.startsWith("Analyte")).map(r => [r.test, r.flag])).toEqual(
    ["HIGH", "HIGH", "HIGH", "LOW", "LOW", "LOW", "ABNORMAL", "", ""].map((flag, i) => ["Analyte " + i, flag]));
  expect(result.rows[0]).toMatchObject({ value: "<5", date: "Mar 8, 2024", unit: "mg/L" });
  expect(result.rows.find(r => r.test === "Awaited test")).toMatchObject({ value: "Pending", unit: "", pending: true });
  expect(result.rows.find(r => r.test === "Text test")).toMatchObject({ value: "Negative", range: "Negative" });
});

test("caps unflagged rows at six, dates only a same-day footnote and counts only explicit in-range flags", () => {
  const [base] = sampleLabs();
  const ranges = [{ low: 2, high: 7 }, { low: 2 }, { high: 7 }, { text: ">2" }, { text: "<7" }, { text: "See note" }];
  const labs = Array.from({ length: 10 }, (_, i) => ({ ...base!, analyte: "Test " + i, id: String(i), biomarkerKey: String(i),
    labName: null, observedAt: "2025-04-01T09:00:00Z", date: "2025-04-01", referenceRange: ranges[i % 6]!,
    flag: i === 8 ? null : "normal" }));
  const project = () => buildMedicalSummary([], labs, identity);
  const first = project().sections[0];
  if (first?.heading !== "Recent lab results") throw new Error("Missing labs");
  expect(first.rows.map(r => r.range)).toEqual(["2 to 7", "over 2", "under 7", "over 2", "under 7", "See note"]);
  expect(first).toMatchObject({ omitted: 4, inRangeOmitted: 3, inRangeOmittedDate: "Apr 1, 2025" });
  expect(project().sources).toEqual(["a lab PDF (Apr 1, 2025)"]);
  labs[9]!.date = "2025-03-30";
  expect(project().sections[0]).not.toHaveProperty("inRangeOmittedDate");
});

test("omits empty sections, uses the newest ten visits and handles an unnamed contributor", () => {
  expect(buildMedicalSummary([], [], identity)).toEqual({ name: null, dob: null, sections: [], sources: [] });
  const visits = Array.from({ length: 500 }, (_, i) => entity("event", "encounter", "Visit " + i, {},
    new Date(Date.UTC(2022, 0, i + 1)).toISOString().slice(0,10)));
  const [section] = buildMedicalSummary(visits, [], identity).sections;
  expect(section).toMatchObject({ omitted: 490 });
  expect(section?.rows).toHaveLength(10);
  expect(section?.rows[0]).toMatchObject({ detail: "Visit 499" });
  expect(buildMedicalSummary(sampleRecords(), [], { name: null, dob: null }).sources).toContain("what you told Murph");
});

test("renders the approved sections, headers and attribution across two deterministic pages without internal vocabulary", async () => {
  const printed = vi.spyOn(PDFDocument.prototype, "text");
  try {
    const pdf = await renderMedicalSummaryPdf(sample(), day);
    const text = printed.mock.calls.map(call => call[0]).join("\n");
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(text).toContain("Date of birth: July 12, 1981");
    expect(text.match(/Made by Murph on September 18, 2025/g)).toHaveLength(2);
    expect(text).toContain("Page 1 of 2\nPage 2 of 2");
    expect(text).toContain("3 more results from Sep 4 were in range.");
    expect(text).toContain("From Linden Grove Clinic, Birch Path Laboratory (Sep 4, 2025), Garmin, and what Sable told Murph. " +
      "Made by Murph, not by a doctor. Check anything important with the source.");
    expect(text).not.toMatch(/vault|\border\b|statement|dispensed|flag:|source statuses differ|full record/iu);
    expect(await renderMedicalSummaryPdf(buildMedicalSummary(sampleRecords().reverse(), sampleLabs().reverse(), identity), day)).toEqual(pdf);
  } finally {
    printed.mockRestore();
  }
});

test("a long lab row wraps across numbered pages with repeated table headings", async () => {
  const printed = vi.spyOn(PDFDocument.prototype, "text");
  try {
    const summary = buildMedicalSummary([], [{ ...sampleLabs()[0]!, value: null, textValue: "W".repeat(310) + " End",
      unit: "W".repeat(300), flag: "critical" }], identity);
    const [section] = summary.sections;
    expect(section?.rows[0]).toMatchObject({ critical: true, flag: "" });
    const pdf = await renderMedicalSummaryPdf(summary, day);
    const pages = pdf.toString("latin1").match(/\/Type \/Page\b/gu)?.length;
    const drawn = printed.mock.calls.map(call => call[0]);
    expect(pages).toBeGreaterThan(1);
    expect(drawn.filter(t => t === "MEDICAL SUMMARY")).toHaveLength(pages!);
    expect(drawn.filter(t => t === "TEST")).toHaveLength(pages!);
    expect(drawn).toContain(`Page ${pages} of ${pages}`);
    expect(drawn.join(" ")).toContain("End");
  } finally {
    printed.mockRestore();
  }
});

test("uses the latest timed reading and displays Apple Health without assuming a watch", () => {
  const earlier = entity("event", "observation", "Morning reading", { visibility: "display", metric: "heart-rate",
    value: 63, unit: "bpm", dataOrigin: { sourceProviderSlug: "apple-health-kit" } }, day);
  const later = { ...earlier, occurredAt: day + "T15:00:00Z", entityId: "later-reading",
    attributes: { ...earlier.attributes, value: 81 } };
  const summary = buildMedicalSummary([earlier, later], [], identity);
  expect(summary.sections[0]?.rows).toEqual([{ label: "Heart rate", detail: "81 bpm · Sep 18, 2025 · Apple Health" }]);
  expect(summary.sources).toEqual(["Apple Health"]);
});

// Poppler also checks the actual glyph-to-Unicode mapping of the embedded fonts.
test.skipIf(spawnSync("pdftotext", ["-v"]).status !== 0)("extracts readable clinical text from both printed pages", async () => {
  const pdf = await renderMedicalSummaryPdf(sample(), day);
  const extracted = spawnSync("pdftotext", ["-layout", "-", "-"], { input: pdf, encoding: "utf8" });
  expect(extracted.status).toBe(0);
  const pages = extracted.stdout.split("\f").filter(p => p.trim());
  expect(pages).toHaveLength(2);
  expect(pages[0]).toContain("Page 1 of 2");
  expect(pages[0]).toContain("3 more results from Sep 4 were in range.");
  expect(pages[1]).toContain("Latest vitals");
  expect(pages[1]).toContain("Page 2 of 2");
  expect(extracted.stdout).not.toMatch(/vault|\border\b|statement|dispensed|flag:/iu);
});

test("a care team supplies its named organization and clinician affiliation", () => {
  const team = hospital("careteam", { managingOrganization: [{ display: "Pine Hill Practice" }],
    participant: [{ member: { reference: "Practitioner/synthetic", display: "Dr. Ada Grove" },
      role: [{ text: "Cardiology" }], onBehalfOf: { display: "Pine Hill Practice" } }] });
  const summary = buildMedicalSummary([team], [], identity);
  expect(summary.sources).toEqual(["Pine Hill Practice"]);
  expect(summary.sections[0]?.rows).toEqual([
    { label: "Dr. Ada Grove", detail: "Cardiology · Pine Hill Practice" }, { label: "Pine Hill Practice", detail: "" },
  ]);
});

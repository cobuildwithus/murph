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
  expect(by["Latest vitals"]).toContainEqual({ label: "Resting heart rate", detail: "65 bpm · Sep 16, 2025 · Linden Grove Clinic" });
  expect(by["Family history"]).toContainEqual({ label: "Brother", detail: "Eczema" });
  expect(by["Doctors and hospitals"]).toHaveLength(3);
  expect(by["Doctors and hospitals"]).toContainEqual({ label: "Dr. Lev Vale", detail: "Neurology · Linden Grove Clinic" });
  expect(by["Recent visits"]?.[0]).toEqual({ label: "Sep 10, 2025", detail: "Annual exam · Dr. Una Feld, Linden Grove Clinic" });
  expect(summary.sources).toEqual(["Linden Grove Clinic", "Birch Path Laboratory (Sep 4, 2025)", "what Sable told Murph"]);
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
  const summary = buildMedicalSummary([...conditions, ...excluded], [], identity, "UTC", day);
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
  const flags = ["high", "low", "critical", "abnormal", "unknown", null];
  const labs = flags.map((flag, i) => ({ ...base, id: String(i), analyte: "Analyte " + i, biomarkerKey: "marker-" + i,
    flag, comparator: "<" as const, value: 5, unit: "mg/L", date: "2024-03-08", observedAt: "2024-03-08T09:00:00Z" }));
  const result = buildMedicalSummary([], [...labs, { ...labs[0]!, value: 4, observedAt: "2022-02-01T09:00:00Z" },
    { ...base, id: "p", biomarkerKey: "p", analyte: "Awaited test", parentResultStatus: "pending", value: null, textValue: null, flag: "high" },
    { ...base, id: "v", biomarkerKey: "v", analyte: "Partial result", parentResultStatus: "pending", value: 0, unit: "μg/L", flag: "low" },
    { ...base, id: "t", biomarkerKey: "t", analyte: "Text test", textValue: "Negative", value: null, flag: null,
      referenceRange: { text: "Negative" } },
  ], identity).sections[0];
  expect(result?.heading).toBe("Recent lab results");
  if (result?.heading !== "Recent lab results") throw new Error("Missing lab table");
  expect(result.rows.filter(r => r.test.startsWith("Analyte")).map(r => [r.test, r.flag])).toEqual(
    ["HIGH", "LOW", "CRITICAL", "ABNORMAL", "", ""].map((flag, i) => ["Analyte " + i, flag]));
  expect(result.rows.find(r => r.test === "Partial result")).toMatchObject({ value: "0", unit: "µg/L", flag: "LOW", pending: true });
  expect(result.rows.find(r => r.test === "Analyte 0")).toMatchObject({ value: "<5", date: "Mar 8, 2024", unit: "mg/L" });
  expect(result.rows.find(r => r.test === "Awaited test")).toMatchObject({ value: "Pending", unit: "", pending: true, flag: "" });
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
  expect(project().sources).toEqual(["a lab report (Apr 1, 2025)"]);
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
    expect(text).toContain("From Linden Grove Clinic, Birch Path Laboratory (Sep 4, 2025), and what Sable told Murph. " +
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
    expect(section?.rows[0]).toMatchObject({ flag: "CRITICAL" });
    const pdf = await renderMedicalSummaryPdf(summary, day);
    const pages = pdf.toString("latin1").match(/\/Type \/Page\b/gu)?.length;
    const drawn = printed.mock.calls.map(call => call[0]);
    expect(pages).toBeGreaterThan(1);
    expect(drawn.filter(t => t === "MEDICAL SUMMARY")).toHaveLength(pages!);
    expect(drawn.filter(t => t === "TEST")).toHaveLength(pages!);
    expect(drawn).toContain(`Page ${pages} of ${pages}`);
    expect(drawn.join(" ")).toContain("End");
    expect(drawn).toContain("CRITICAL");
  } finally {
    printed.mockRestore();
  }
});

test("excludes wearable points and keeps blood pressure components within their measurement event", () => {
  const observed = entity("event", "observation", "Daily pulse",
    { metric: "resting-heart-rate", value: 60, unit: "bpm", provider: "apple-health" });
  const cuff = (metric: string, value: number, date: string) => entity("event", "measurement", "Cuff",
    { measurements: [{ metric, value, unit: "mmHg" }] }, date);
  const summary = buildMedicalSummary([observed, cuff("systolic-blood-pressure", 111, "2024-08-06"),
    cuff("diastolic-blood-pressure", 72, "2024-08-07")], [], identity);
  expect(summary.sections[0]?.rows).toHaveLength(2);
  expect(summary.sections[0]?.rows.map(r => "detail" in r && r.detail)).toEqual([
    "72 mmHg · Aug 7, 2024", "111 mmHg · Aug 6, 2024",
  ]);
  expect(summary.sources).not.toContain("Apple Health");
});

test("document-extracted assertions never become printed medical or family history", async () => {
  const facts = [["condition-history", "negative"], ["condition-history", "rule out"],
    ["procedure-history", "planned"], ["immunization-history", "declined"],
    ["encounter-history", "scheduled"], ["allergy-history", "negative"], ["family-history", "uncertain"]];
  const notes = facts.map(([category, status], i) => entity("event", "note", "Document", {
    clinicalFact: { category, status, subject: category === "family-history" ? "family" : "member",
      label: "Extracted finding " + i, statement: "Extracted statement " + i },
  }));
  const structured = entity("allergy", "allergy", "Sesame", { reaction: "Rash" });
  const expected = await renderMedicalSummaryPdf(buildMedicalSummary([structured], [], identity), day);
  const actual = buildMedicalSummary([...notes, structured], [], identity);
  expect(await renderMedicalSummaryPdf(actual, day)).toEqual(expected);
});

test("specific allergies suppress typed and FHIR no-known entries before counting rows", () => {
  const asserted = entity("event", "clinical_assertion", "Screening", { domain: "allergy", assertion: "no_known_drug_allergies" });
  const coded = hospital("allergyintolerance", { code: { coding: [{ system: "http://snomed.info/sct", code: "716186003" }] } });
  expect(buildMedicalSummary([coded], [], identity).sections[0]?.rows).toEqual([{ label: "No known allergies", detail: "" }]);
  const named = hospital("allergyintolerance", { code: { text: "Wool", coding: [{ system: "http://snomed.info/sct", code: "716186003" }] } });
  expect(buildMedicalSummary([named], [], identity).sections[0]?.rows[0]).toMatchObject({ label: "Wool" });
  const records = [asserted, coded, hospital("allergyintolerance", { code: { text: "No Known Allergies" } }),
    entity("allergy", "allergy", "Wool", { reaction: "Itching" })];
  expect(buildMedicalSummary(records, [], identity).sections[0]).toEqual({
    heading: "Allergies", omitted: 0, rows: [{ label: "Wool", detail: "Itching." }],
  });
});

test("completed encounters and active teams qualify, including legacy resources without status", () => {
  const statuses = ["planned", "arrived", "in-progress", "cancelled", "finished", undefined];
  const visits = statuses.map(status => hospital("encounter", { status, type: [{ text: status ?? "Legacy" }] }));
  const teams = ["inactive", "active", undefined].map(status => hospital("careteam",
    { status, managingOrganization: [{ display: (status ?? "Legacy") + " practice" }] }));
  const summary = buildMedicalSummary([...visits, ...teams], [], identity);
  expect(summary.sections.find(s => s.heading === "Recent visits")?.rows.map(r => "detail" in r && r.detail).sort()).toEqual(["Legacy", "finished"]);
  expect(summary.sources.sort()).toEqual(["Legacy practice", "active practice"]);
});

test("uses local dates for event display, current courses and the print header at a UTC boundary", async () => {
  const instant = "2024-08-08T02:30:00Z";
  const visit = { ...entity("event", "encounter", "Office visit", {}, "2024-08-07"), occurredAt: instant };
  const course = entity("regimen", "medication", "Current course",
    { kind: "medication", status: "active", stoppedOn: "2024-08-08" });
  const local = buildMedicalSummary([visit, course], [], identity, "America/Chicago", instant);
  expect(local.sections.map(s => s.heading)).toEqual(["Medications", "Recent visits"]);
  expect(local.sections[1]?.rows[0]).toMatchObject({ label: "Aug 7, 2024" });
  const utc = buildMedicalSummary([visit, course], [], identity, "UTC", instant);
  expect(utc.sections.map(s => s.heading)).toEqual(["Recent visits"]);
  const printed = vi.spyOn(PDFDocument.prototype, "text");
  try {
    await renderMedicalSummaryPdf(local, instant);
    expect(printed.mock.calls.map(c => c[0])).toContain("Made by Murph on August 7, 2024");
    printed.mockClear();
    await renderMedicalSummaryPdf(utc, instant);
    expect(printed.mock.calls.map(c => c[0])).toContain("Made by Murph on August 8, 2024");
  } finally { printed.mockRestore(); }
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

test.skipIf(spawnSync("pdftotext", ["-v"]).status !== 0)("prints a reported pending value, critical flag and micro sign", async () => {
  const summary = buildMedicalSummary([], [{ ...sampleLabs()[0]!, value: 8, unit: "μg/L", flag: "critical",
    parentResultStatus: "pending" }], identity);
  const pdf = await renderMedicalSummaryPdf(summary, day);
  const { stdout, status } = spawnSync("pdftotext", ["-layout", "-", "-"], { input: pdf, encoding: "utf8" });
  expect(status).toBe(0);
  expect(stdout).toMatch(/8 µg\/L.*CRITICAL/u);
  expect(stdout).not.toContain("Pending");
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

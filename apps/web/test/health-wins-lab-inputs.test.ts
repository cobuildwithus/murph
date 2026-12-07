import type { BrowserVaultLabResultRow } from "@murphai/query/browser";
import { expect, it } from "vitest";
import { generateHealthWins } from "../src/lib/health-wins/engine";
import { readHealthWinLabs } from "../src/lib/health-wins/lab-inputs";

const today = "2035-06-20";
const member = { today, age: null, sex: null, wearableProvider: null };
function row(date: string, value: number, updates: Partial<BrowserVaultLabResultRow> = {}): BrowserVaultLabResultRow {
  return { analyte: "Triglycerides", biomarkerKey: "biomarker:triglycerides", comparator: null, date,
    drawId: `draw-${date}`, fastingStatus: "fasting", flag: null, id: `result-${date}`, labName: null,
    metricKey: "triglycerides", normalizedUnit: "mg/dL", normalizedValue: value, observedAt: `${date}T09:00:00Z`,
    parentResultStatus: "normal", referenceRange: null, rowSchema: "murph.browser-vault.lab-result-row.v1",
    sourceLabel: null, specimenKind: "serum", textValue: null, unit: "mg/dL", value, ...updates };
}

const first = row("2034-10-13", 128);
const second = row("2035-02-25", 134);
const latest = row("2035-06-09", 95);
it.each<Partial<BrowserVaultLabResultRow>>([
  { parentResultStatus: "unknown" },
  { parentResultStatus: "mixed", flag: "normal" },
  { parentResultStatus: "abnormal", flag: "normal" },
  { parentResultStatus: "mixed", referenceRange: { low: 70, high: 99 } },
])("keeps an eligible result regardless of other results in its panel (%j)", updates => {
  const labs = readHealthWinLabs([first, second, { ...latest, ...updates }], today);
  expect(labs.map(draw => draw.value)).toEqual([128, 134, 95]);
  expect(generateHealthWins({ member, labs })).toMatchObject([{ kind: "lab_change" }]);
});

it.each<Partial<BrowserVaultLabResultRow>>([
  { parentResultStatus: "abnormal" }, { parentResultStatus: "mixed" }, { flag: "abnormal" },
  { parentResultStatus: "mixed", referenceRange: { low: 70, high: 90 } },
  { parentResultStatus: "pending" }, { drawId: null }, { flag: "critical" }, { flag: "low" },
  { flag: "high" }, { comparator: "<" }, { normalizedValue: null }, { referenceRange: { high: 80 } },
  { referenceRange: { text: "<80" } }, { normalizedUnit: "unknown" },
])("withholds the analyte when the latest row is ineligible (%j)", updates => {
  expect(readHealthWinLabs([latest, first, second, row("2035-06-15", 91, updates)], today)).toEqual([]);
});

it.each([
  ["89-104", { low: 89, high: 104 }],
  ["91.5 - 98.5 mg/dL", { low: 91.5, high: 98.5 }],
  ["90 mg/dL - 99 mg/dL", { low: 90, high: 99 }],
  ["<100", { high: 100 }],
  ["<= 95mg/dL", { high: 95 }],
  [">89 mg/dL", { low: 89 }],
  [">=95", { low: 95 }],
] as const)("reads the reporting lab's text range %s", (text, bounds) => {
  const labs = readHealthWinLabs([{ ...latest, referenceRange: { text } }], today);
  expect(labs).toMatchObject([{ referenceRange: bounds }]);
  expect(generateHealthWins({ member, labs })).toMatchObject([{ kind: "lab_range" }]);
});

// A lab that prints one range sometimes names it as normal or as the reference range; the name doesn't change it.
it.each([
  ["Normal 89-104", { low: 89, high: 104 }],
  ["NORMAL: <= 95", { high: 95 }],
  ["Normal range: 89 - 104 mg/dL", { low: 89, high: 104 }],
  ["Normal interval >89", { low: 89 }],
  ["Reference range 89-104", { low: 89, high: 104 }],
  ["Ref. range: 89–104", { low: 89, high: 104 }],
  ["Ref range <100", { high: 100 }],
  ["Reference interval: <100", { high: 100 }],
] as const)("reads the reporting lab's labelled range %s", (text, bounds) => {
  const labs = readHealthWinLabs([{ ...latest, referenceRange: { text } }], today);
  expect(labs).toMatchObject([{ referenceRange: bounds }]);
  expect(generateHealthWins({ member, labs })).toMatchObject([{ kind: "lab_range" }]);
});

it.each([
  "Low <100; Average 100-150; High >150",
  "<100 low risk; 100-150 intermediate; >150 high",
  "<150; cardiovascular low risk <100",
  "Optimal <100; Borderline 100-129",
  "Optimal <100 fasting",
  "Low risk <100",
  "Fasting: <150",
  "Male: 89-104",
  "Adult 89-104",
  "Normal Range: Not Estab.",
  "Not Estab.",
  "Normal <100 mmol/L",
  "89-104 (borderline)",
  // A target is a goal, not a reference range.
  "Optimal <100",
  "OPTIMAL: <= 95",
  "Desirable: <150",
  "Preferred <100",
  ">89 mg/dL (preferred/optimal)",
  "<100 (optimal)",
  "Reference <100",
])("keeps a multi-band, conditional, target or unlabelled-word range unreadable (%s)", text => {
  const draw = { ...latest, parentResultStatus: "unknown" as const, referenceRange: { text } };
  const labs = readHealthWinLabs([first, second, draw], today);
  expect(labs.map(lab => lab.value)).toEqual([128, 134, 95]);
  expect(labs[2]?.referenceRange).toBeUndefined();
  expect(generateHealthWins({ member, labs })).toMatchObject([{ kind: "lab_change" }]);
});

it("withholds a result past its labelled range, as past any range the lab printed", () => {
  // 95 is past "Normal <90": the draw no longer counts, so the change card it once carried is gone.
  expect(readHealthWinLabs([first, second, { ...latest, referenceRange: { text: "Normal <90" } }], today)).toEqual([]);
  expect(readHealthWinLabs([first, second, { ...latest, referenceRange: { text: "Reference range <95" } }], today)).toEqual([]);
  const labs = readHealthWinLabs([first, second, { ...latest, referenceRange: { text: "Normal <96" } }], today);
  expect(labs.map(lab => lab.value)).toEqual([128, 134, 95]);
  expect(labs[2]?.referenceRange).toEqual({ high: 96 });
  // A value past a target keeps its change card: the target is no range.
  expect(readHealthWinLabs([first, second, { ...latest, referenceRange: { text: "Optimal <90" } }], today)
    .map(lab => lab.value)).toEqual([128, 134, 95]);
});

it("reads the labelled limit's strictness beside numeric bounds", () => {
  // The numeric high of 95 with text "Normal <95" is strict, so a value of 95 sits outside it.
  expect(readHealthWinLabs([first, second, { ...latest, referenceRange: { high: 95, text: "Normal <95" } }], today)).toEqual([]);
  expect(readHealthWinLabs([first, second, { ...latest, referenceRange: { high: 95, text: "Normal <=95" } }], today))
    .toHaveLength(3);
});

it.each(["<95", ">95"])("withholds the analyte at the strict limit %s", text => {
  expect(readHealthWinLabs([first, second, { ...latest, referenceRange: { text } }], today)).toEqual([]);
});

it.each(["See lab notes", "< 90 mmol/L", "90 mmol/L - 100 mg/dL", "70-80 mg/dL after fasting"])(
  "keeps an otherwise eligible result when the lab range cannot be interpreted (%s)", text => {
    const draw = { ...latest, parentResultStatus: "unknown" as const, referenceRange: { text } };
    const labs = readHealthWinLabs([first, second, draw], today);
    expect(labs.map(lab => lab.value)).toEqual([128, 134, 95]);
    expect(labs[2]?.referenceRange).toBeUndefined();
    expect(generateHealthWins({ member, labs })).toMatchObject([{ kind: "lab_change" }]);
    expect(generateHealthWins({ member: { ...member, age: 42 }, labs: labs.slice(-1), rank: () => null })).toEqual([]);
  },
);

it("can rank a draw with an unreadable range and uses the published fallback only for a missing range", () => {
  const adult = { ...member, age: 42 };
  const rank = () => ({ betterShare: 79, lowerIsBetter: true, group: "Synthetic cohort",
    source: "Synthetic reference", cuts: [{ percentile: 50, value: 110 }] });
  const labs = readHealthWinLabs([{ ...latest, flag: "normal", referenceRange: { text: "See lab notes" } }], today);
  expect(generateHealthWins({ member: adult, labs, rank })).toMatchObject([{ kind: "percentile" }]);
  expect(generateHealthWins({ member: adult, labs: readHealthWinLabs([latest], today), rank: () => null }))
    .toMatchObject([{ kind: "lab_range" }]);
});

it("coalesces repeat imports of a draw and omits ambiguous draws", () => {
  const repeat = { ...first, id: "second-copy" };
  const rows = [first, second, latest, repeat];
  const labs = readHealthWinLabs(rows, today);
  expect(labs.map(draw => draw.value)).toEqual([128, 134, 95]);
  expect(generateHealthWins({ member, labs })).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "lab_change", chart: expect.objectContaining({ baseline: { value: 131, draws: 2 } }) }),
  ]));
  const conflicting = { ...first, normalizedValue: 30 };
  expect(readHealthWinLabs([...rows, conflicting], today).map(draw => draw.value)).toEqual([134, 95]);
  expect(readHealthWinLabs([...rows, { ...first, date: latest.date }], today)).toEqual([]);
  expect(readHealthWinLabs([...rows, { ...latest, drawId: "another-draw" }], today)).toEqual([]);
});

it("uses only independently verified fasting evidence for a fasting change", () => {
  const unknown = { ...first, fastingStatus: "unknown" as const };
  const original = [unknown, second, latest];
  expect(readHealthWinLabs(original, today).map(draw => draw.value)).toEqual([134, 95]);
  for (const fastingStatus of ["unknown", "non_fasting"] as const) {
    const labs = readHealthWinLabs([first, second, { ...latest, fastingStatus }], today);
    expect(labs).toHaveLength(1);
    expect(generateHealthWins({ member, labs }).some(card => card.kind === "lab_change")).toBe(false);
  }
  expect(readHealthWinLabs([{ ...first, flag: "high" }, second, latest], today)
    .map(draw => draw.value)).toEqual([134, 95]);
});

it("keeps bounds and values in the same unit, including percent and insulin units", () => {
  const glucose = row(latest.date, 5, { metricKey: "glucose", biomarkerKey: "biomarker:blood-glucose",
    unit: "mmol/L", normalizedValue: 5 * 18.0182, referenceRange: { low: 3.5, high: 6.2 } });
  expect(readHealthWinLabs([glucose], today)).toMatchObject([{ analyte: "glucose", unit: "mg/dL",
    referenceRange: { low: 63.0637, high: 111.7128 } }]);
  expect(readHealthWinLabs([{ ...glucose, referenceRange: { text: "3.5 - 6.2 mmol/L" } }], today))
    .toEqual(readHealthWinLabs([glucose], today));
  expect(readHealthWinLabs([row(latest.date, 5.1, { metricKey: "hba1c", unit: "%", normalizedUnit: "percent",
    referenceRange: { low: 4.8, high: 6.0 } })], today)).toMatchObject([{ analyte: "a1c", unit: "%" }]);
  expect(readHealthWinLabs([row(latest.date, 7.6, { metricKey: "insulin", unit: "uIU/mL", normalizedUnit: "mIU/L" })],
    today)).toMatchObject([{ analyte: "insulin", unit: "µIU/mL" }]);
});

it("compares like methods and specimens, omitting unsupported or future results", () => {
  const earlier = { ...first, metricKey: "ldl-calculated" };
  const later = { ...latest, metricKey: "ldl-c" };
  const rows = [earlier, later, { ...second, specimenKind: "plasma" as const, metricKey: "ldl-c" },
    { ...latest, metricKey: "cotinine" }, { ...later, date: "2035-12-23", flag: "critical" }];
  expect(readHealthWinLabs(rows, today)).toMatchObject([{ analyte: "ldl", value: latest.value }]);
});

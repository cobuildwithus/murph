import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as corePort from "@murphai/core";
import { importDeviceProviderSnapshot } from "@murphai/importers";
import { initializeVault, saveMemberCheckIn, upsertCondition } from "@murphai/core";
import { readBrowserVaultReplicaSource } from "@murphai/query/browser-replica-server";
import { buildMetricProjection, readVault } from "@murphai/query";
import { describe, expect, it } from "vitest";
import {
  createBrowserVaultQueryClient,
  createBrowserVaultReplica,
  createVaultReadModel,
  type BrowserVaultReplica,
  type BrowserVaultMetricRow,
} from "@murphai/query/browser";
import { buildPin, datedClearance, dailyVaultFacts } from "../src/lib/health-time/vault-facts";
import { projectYouInputs } from "../src/lib/health-you/inputs";
import { buildViews, favorableRank } from "../src/lib/health-you/views";
import { bundleSchema, type Bundle, type Factor } from "../src/lib/health-you/contract";
import { score } from "../src/lib/health-you/engine";
import { combineAgeEffect, type AcceptedAnswer } from "../src/lib/health-you/checkins";
import { habitTask } from "../src/lib/health-you/game-habits";
import { dailyQuestions } from "../src/lib/health-you/questions";
import { youLabel } from "../src/lib/health-you/labels";
import { model, offset, YEAR } from "../src/lib/health-you/engine/model";

const today = "2032-03-01",
  clock = new Date("2032-03-02T03:15:00Z");
function replica(): BrowserVaultReplica {
  const metricRows: BrowserVaultMetricRow[] = Array.from({ length: 15 }, (_, i) => {
    const date = offset(today, -i);
    return {
      metricKey: "total-sleep-minutes",
      value: 465,
      unit: "minutes",
      date,
      sourceLabel: "Garmin",
      grain: "day",
      id: "night-" + i,
      statistic: "value",
      confidence: "high",
      context: { sleepType: "main_sleep" },
      biomarkerKey: null,
      observedAt: date + "T08:00:00Z",
      pointIds: [],
      recordIds: [],
      rowSchema: "murph.browser-vault.metric-row.v1",
      sourceFamily: "derived",
      sourceKind: null,
      valueLabel: null,
    };
  });
  return {
    schema: "murph.browser-vault-replica",
    assistantSummary: { highlights: [], latestDate: null },
    entities: [],
    generatedAt: clock.toISOString(),
    metricRows,
    metricGoalProgressRows: [],
    metricSelectionRows: [],
    labResultRows: [],
    policy: {
      id: "health-vault-browser",
      bodyPreviewChars: 0,
      excludedFamilies: [],
      includedFamilies: [],
      metricLookbackDays: 365,
    },
    demographics: {
      birthYear: 1982,
      birthYearPrecision: "approximate",
      biologicalSex: "male",
      status: "resolved",
      revision: "d".repeat(64),
    },
    meals: { schemaVersion: 1, timeZone: "America/New_York", days: [] },
    source: { sourceBundleHash: "a".repeat(64), dataVersion: "synthetic" },
    searchRows: [],
    sourceHealthRows: [],
    timelineRows: [],
    weeklySampleSummaries: [],
  };
}
function rdwDraw(date: string): BrowserVaultReplica["labResultRows"][number] {
  return {
    rowSchema: "murph.browser-vault.lab-result-row.v1",
    id: "prior-draw",
    date,
    observedAt: date + "T12:00:00Z",
    metricKey: "red-cell-distribution-width",
    biomarkerKey: null,
    analyte: "RDW",
    sourceLabel: null,
    labName: null,
    textValue: null,
    comparator: null,
    drawId: "prior",
    fastingStatus: "unknown",
    parentResultStatus: "unknown",
    specimenKind: null,
    referenceRange: null,
    flag: "normal",
    unit: "%",
    value: 14,
    normalizedValue: 14,
    normalizedUnit: "percent",
  };
}
function addPulse(r: BrowserVaultReplica) {
  r.metricRows.push(
    ...r.metricRows
      .filter((row) => row.metricKey === "total-sleep-minutes")
      .map((row) => ({
        ...row,
        id: "pulse-" + row.id,
        metricKey: "resting-heart-rate",
        value: 62,
        unit: "bpm",
      })),
  );
  return r;
}
function putAnswer(r: BrowserVaultReplica, key: string, value: string | number, date: string, hour = 12) {
  r.entities.push({
    id: "fixture-" + r.entities.length,
    family: "assessment",
    kind: "assessment",
    recordClass: "ledger",
    date,
    occurredAt: date + "T" + hour + ":00:00Z",
    links: [],
    tags: [],
    lookupIds: [],
    status: null,
    bodyPreview: null,
    experimentSlug: null,
    stream: null,
    title: null,
    attributes: {
      checkIn: {
        date,
        response: { instrumentVersion: 1, instrument: "you-answer", answer: { key, value } },
      },
    },
  });
}
function read(r: BrowserVaultReplica, at = clock) {
  return projectYouInputs(
    createBrowserVaultQueryClient(structuredClone(r)),
    at,
    new Date("2030-01-01T00:00:00Z"),
  );
}
/** The lab rows the replica builds from lab reports: [day, the report's specimen, its results, other report fields]. */
async function labReports(reports: [string, string, Record<string, unknown>[], Record<string, unknown>?][]) {
  const entities = reports.map(([date, specimenType, results, report], i) => {
    const id = `evt_report_${i}`, collectedAt = date + "T09:00:00Z";
    return {
      entityId: id, primaryLookupId: id, lookupIds: [id], family: "event", kind: "test", recordClass: "ledger",
      date, occurredAt: collectedAt, path: `ledger/events/${date.slice(0, 4)}/${date.slice(0, 7)}.jsonl`, title: "Blood panel",
      body: null, experimentSlug: null, frontmatter: null, links: [], relatedIds: [], status: null, stream: null, tags: [],
      attributes: {
        collectedAt, reportedAt: collectedAt, results, specimenType, source: "import", labName: "Example Lab",
        labPanelId: "panel-" + id, rawRefs: ["raw-" + id], externalRef: { resourceId: "ext-" + id, system: "example" },
        dataOrigin: { importedAt: "2031-01-01T00:00:00.000Z" }, fastingStatus: "fasting", testCategory: "blood", testName: "blood_panel",
        ...report,
      },
    };
  });
  const vault = createVaultReadModel({ entities: entities as never, metadata: null, vaultRoot: "browser://vault" });
  const metricPoints = buildMetricProjection(vault).metricPoints;
  return (await createBrowserVaultReplica({ generatedAt: clock.toISOString(), metricPoints, sourceBundleHash: "6".repeat(64), vault }))
    .labResultRows;
}
/** The engine's input for a marker: each draw's day, value and unit. */
function engineLabs(input: ReturnType<typeof read>, marker: string) {
  return (input.evidence.labs ?? []).filter((o) => o.marker === marker).map((o) => [o.date, o.value, o.unit]);
}
describe("game lifting titles", () => {
  it.each([
    "strength training", "lift weights", "weight training", "resistance training", "lift", "weights",
    "lifting weights", "weight lifting", "weightlifting", "resistance workout", "strength workout",
    "  Lifting   Weights! ", "Resistance Training.",
  ])("recognizes the whole title %s", title => {
    expect(habitTask(title)).toEqual({ type: "strength_training" });
  });

  it.each([
    "gym", "go to the gym", "workout", "training", "push day", "pull day", "leg day", "push day with weights",
    "stretching", "skip weights", "gym or walk", "don't lift", "weights or cycling", "weights!!",
  ])("leaves %s unclassified", title => expect(habitTask(title)).toBeNull());

  it("keeps a push-ups game in its own category", () => expect(habitTask("push-ups")).toEqual({ type: "pushups" }));
});

describe("dated private replica projections", () => {
  it("uses dated strength summaries for legacy replicas and the qualified list for fresh replicas", () => {
    const r = replica();
    const dates = Array.from({ length: 9 }, (_, i) => offset(today, -4 * i));
    r.detailedWorkouts = dates.map(date => ({ date, minutes: 36, type: "strength_training",
      zones: { provider: "whoop", first: 0, minutes: [36], reportedAt: clock.toISOString() } }));
    const earlier = offset(today, -1);
    const row = score(read(r).evidence, earlier)?.rows.lifting;
    expect(row?.unit).toBe("days/week");

    r.strengthSessions = dates.map(date => ({ date, minutes: 36, id: date, provider: "garmin" }));
    r.strengthSessions.push({ date: dates[1], minutes: 20, id: "second-lift", provider: "manual" });
    const input = read(r);
    expect(input.evidence.workouts).toHaveLength(dates.length + 1);
    expect(score(input.evidence, earlier)?.rows.lifting).toEqual(row);
    r.strengthSessions = [];
    expect(score(read(r).evidence, earlier)?.rows.lifting).toBeUndefined();
  });

  it("uses the vault date, year precision, qualified sleep and the evidence horizon", () => {
    const input = read(addPulse(replica())),
      views = buildViews(input);
    expect(input.asOf).toBe(today);
    expect(input.evidence.profile).toMatchObject({
      birth_year: 1982,
      approximate_birth_date: true,
      birth_date: "1982-07-01",
    });
    expect(views.you.state).toBe("ready");
    expect(views.you.notCounted.map(tile => tile.action)).toContain("foodWeek");
    expect(views.you.age?.real).toBe(49.7);
    expect(views.age?.history.every((p) => p.date >= offset(today, -14) && p.date <= today)).toBe(true);
    expect(views.week?.days).toHaveLength(7);
    expect(views.you.factors.map((f) => f.key).sort()).toEqual(["restingHeartRate", "sleepTime"]);
  });
  it("carries portion nutrients and timestamps into a private fibre-density row", () => {
    const r = replica();
    const meals = r.meals!;
    for (let i = 0; i < 3; i++) {
      const date = offset(today, -i);
      const calories = 400, fiberGrams = i === 0 ? 0 : 6;
      const totals = { calories, proteinGrams: null, carbsGrams: null, fatGrams: null };
      meals.days.push({
        ...totals, date, mealCount: 1, calorieMealCount: 1,
        meals: [{ ...totals, id: "meal_sample" + i, name: null, eatenAt: date + "T15:00:00Z", fiberGrams, uploadId: null }],
      });
    }
    const input = read(r);
    expect(input.evidence.meals?.[0]).toMatchObject({ date: today, timestamp: today + "T15:00:00Z", fiber_g: 0 });
    const view = buildViews(input).you;
    expect(view.factors.find(f => f.key === "mealFibreDensity")).toMatchObject({
      group: "food", label: "Fibre in logged meals", value: "15", unit: "g per 1,000 logged calories", target: null, rank: null,
    });
    expect(view.factors.map(f => f.key)).not.toContain("mealFibre");
    delete meals.days[0].meals[0].fiberGrams;
    expect(score(read(r).evidence, today)?.rows.meal_density).toBeUndefined();
  });
  it("qualifies sleep timing by the selected provider and preserves offsets across a clock change", () => {
    const r = replica();
    const date = "2031-11-02";
    r.sleepTiming = [
      { date, timeZone: "America/New_York", startAt: "2031-11-02T03:23:47Z", endAt: "2031-11-02T12:03:18Z" },
    ];
    const windows = () => read(r).evidence.sleep_sessions?.filter((night) => night.start_at);
    expect(windows()).toEqual([]);
    r.sleepTimingProviders = { [date]: "oura" };
    expect(windows()).toEqual([
      expect.objectContaining({ source: "oura", start_offset_min: -240, end_offset_min: -300 }),
    ]);
  });
  it("converts a normalized lab unit to the research scale and publishes only derived marker fields", () => {
    const r = replica();
    r.metricRows = [];
    r.labResultRows = [
      {
        id: "synthetic-result",
        rowSchema: "murph.browser-vault.lab-result-row.v1",
        date: today,
        observedAt: today + "T11:00:00Z",
        metricKey: "red-cell-distribution-width",
        biomarkerKey: null,
        analyte: "synthetic analyte text",
        sourceLabel: null,
        labName: "synthetic private source",
        textValue: "synthetic record content",
        comparator: null,
        drawId: null,
        fastingStatus: "unknown",
        parentResultStatus: "unknown",
        specimenKind: null,
        referenceRange: null,
        flag: "normal",
        unit: "%",
        value: 13,
        normalizedValue: 13,
        normalizedUnit: "percent",
      },
    ];
    const result = buildViews(read(r));
    expect(result.you.factors).toContainEqual(expect.objectContaining({ key: "rdw", unit: "%" }));
    expect(result.markers["red-cell-distribution-width"]).toMatchObject({
      value: 13,
      unit: "%",
      label: "Red cell size range",
    });
    expect(JSON.stringify(result)).not.toContain("synthetic");
    const prior = r.labResultRows[0];
    prior.date = offset(today, -4);
    prior.normalizedValue = 17;
    const project = () =>
      buildViews(projectYouInputs(createBrowserVaultQueryClient(structuredClone(r)), clock, clock));
    const baseline = project();
    expect(baseline.you.state).toBe("ready");
    expect(baseline.markers[prior.metricKey!]).toMatchObject({ value: 17 });
    expect(baseline.blood.all.total).toBe(1);
    expect(baseline.age?.history.map((p) => p.date)).toEqual([today]);
    const repeat = {
      ...prior,
      id: "repeat",
      drawId: "new-draw",
      date: today,
      parentResultStatus: "pending" as const,
    };
    r.labResultRows.push(repeat);
    expect(project()).toEqual(baseline);
    const projectedValue = () => score(read(r).evidence, today)!.rows.rdw.value;
    expect(projectedValue()).toBe(17);
    // A finalized but impossible repeat cannot displace the earlier usable draw.
    r.labResultRows[1] = { ...repeat, parentResultStatus: "abnormal", normalizedValue: -8 };
    expect(projectedValue()).toBe(17);
    expect(project().markers[prior.metricKey!].value).toBe(17);
    // Each replica is the current publication of this draw, including corrections.
    r.labResultRows[1] = { ...repeat, parentResultStatus: "normal", normalizedValue: 12 };
    expect(projectedValue()).toBe(12);
    expect(project().markers[prior.metricKey!].history).toHaveLength(2);
    r.labResultRows[1] = { ...repeat, parentResultStatus: "pending", normalizedValue: 15 };
    expect(projectedValue()).toBe(17);
    r.labResultRows[1] = {
      ...repeat,
      parentResultStatus: "abnormal",
      normalizedValue: 15,
      reportedAt: offset(today, 1) + "T16:00:00Z",
    };
    expect(projectedValue()).toBe(17);
    r.labResultRows[1].reportedAt = today + "T18:00:00Z";
    expect(projectedValue()).toBe(15);
    expect(project().markers[prior.metricKey!].value).toBe(15);
    // Tied copies agree on the measurement and their labs flagged it differently. Murph's own range decides this
    // test whatever a lab said, so the copies read the same: 15 is on the limit of "at most 15", and in range.
    const final = r.labResultRows[1];
    r.labResultRows.push({ ...final, id: "synthetic-tied-result", flag: "low" });
    expect(projectedValue()).toBe(15);
    expect(project().markers[prior.metricKey!]).toMatchObject({ value: 15, flag: "normal",
      labRange: { low: null, high: 15, unit: "%", source: "murph" } });
  });
  it("dates the blood work offer by released draws, including reports outside the scored panel", () => {
    const r = replica();
    for (const [ageDays, releasedDays, offer] of [[0, 0, false], [365, 0, false], [366, 0, true],
      [-1, 0, true], [7, -1, true]] as const) {
      const date = offset(today, -ageDays);
      r.labResultRows = [{
        rowSchema: "murph.browser-vault.lab-result-row.v1", id: "fixture-result", date,
        reportedAt: offset(today, -releasedDays), observedAt: date, metricKey: "fixture-analyte",
        biomarkerKey: null, analyte: "Fixture analyte", sourceLabel: null, labName: null, textValue: "reported",
        comparator: null, drawId: "fixture-draw", fastingStatus: "unknown", parentResultStatus: "normal",
        referenceRange: null, flag: null, unit: null, value: null, specimenKind: null, normalizedUnit: null, normalizedValue: null,
      }];
      const input = read(r);
      expect(input.evidence.labs).toEqual([]);
      expect(buildViews(input).you.notCounted.some(t => t.action === "bloodWork")).toBe(offer);
    }
    r.labResultRows[0] = { ...r.labResultRows[0], date: today, reportedAt: today, parentResultStatus: "pending" };
    expect(read(r).hasRecentLabReport).toBe(false);
  });
  it("reads comparable whole-blood counts and respects the specimen stored on historical replicas", () => {
    const r = replica();
    const key = "white-blood-cell-count";
    const row: BrowserVaultReplica["labResultRows"][number] = {
      rowSchema: "murph.browser-vault.lab-result-row.v1", id: "cell-count", date: today,
      observedAt: today + "T11:30:00Z", metricKey: key, biomarkerKey: null, analyte: "White blood cells",
      sourceLabel: null, labName: null, textValue: null, comparator: null, drawId: "draw-c",
      fastingStatus: "unknown", parentResultStatus: "normal", referenceRange: null, flag: null,
      unit: "/µL", value: 6200, normalizedUnit: "10^3/uL", normalizedValue: 6.2, specimenKind: "whole_blood",
    };
    for (const specimenKind of ["whole_blood", null, "serum", "plasma"] as const) {
      r.labResultRows = [{ ...row, specimenKind }];
      const input = read(r);
      const expected = specimenKind === null || specimenKind === "whole_blood" ? 6.2 : undefined;
      expect(score(input.evidence, today)?.rows.wbc?.value).toBe(expected);
      expect(buildViews(input).markers[key]?.value).toBe(expected);
    }
    r.labResultRows = [{ ...row, specimenKind: null, normalizedValue: null, normalizedUnit: null }];
    expect(score(read(r).evidence, today)?.rows.wbc).toBeUndefined();
    expect(buildViews(read(r)).markers[key]).toBeUndefined();
  });
  it("shows each marker's newest draw in any unit the catalog names, and the age reads it over an older one", () => {
    const r = replica();
    const older = offset(today, -40);
    const result = (metricKey: string, date: string, unit: string, value: number) => ({
      rowSchema: "murph.browser-vault.lab-result-row.v1" as const, id: metricKey + date, date,
      observedAt: date + "T09:00:00Z", metricKey, biomarkerKey: null, analyte: metricKey, sourceLabel: null,
      labName: null, textValue: null, comparator: null, drawId: "draw-" + date, fastingStatus: "unknown" as const,
      parentResultStatus: "normal" as const, referenceRange: null, flag: null, specimenKind: null,
      unit, value, normalizedUnit: unit, normalizedValue: value,
    });
    r.labResultRows = [
      result("total-testosterone", older, "nmol/L", 20),
      result("total-testosterone", today, "ng/dL", 580),
      // A replica published before "(calc)" was read keeps the printed unit on a result the catalog leaves unconverted.
      result("non-hdl-cholesterol", older, "mg/dL", 150),
      result("non-hdl-cholesterol", today, "mg/dL (calc)", 124),
      result("red-blood-cell-count", today, "10^6/uL", 5.1),
      result("follicle-stimulating-hormone", today, "mIU/mL", 6.1),
      result("omega-3-total-omegacheck", today, "% by wt", 6.3),
      // A unit no conversion names stays off the page.
      result("free-t4", today, "see note", 1.1),
    ];
    const input = read(r);
    const { markers } = buildViews(input);
    expect(markers["total-testosterone"]).toMatchObject({ value: 580, unit: "ng/dL" });
    expect(markers["non-hdl-cholesterol"]).toMatchObject({ value: 124, unit: "mg/dL" });
    expect(markers["red-blood-cell-count"]).toMatchObject({ value: 5.1, unit: "million/µL" });
    expect(markers["follicle-stimulating-hormone"]).toMatchObject({ value: 6.1, unit: "mIU/mL" });
    expect(markers["omega-3-total-omegacheck"]).toMatchObject({ value: 6.3, unit: "%" });
    expect(markers["free-t4"]).toBeUndefined();
    expect(score(input.evidence, today)?.rows.non_hdl?.value).toBe(124);
  });
  it("keeps a urinalysis off the blood tests it shares a name with, so it neither stands for nor cancels a blood result", async () => {
    const r = replica();
    const before = offset(today, -90);
    // A blood and urine report whose only white cell count is a urinalysis count per microlitre.
    r.labResultRows = await labReports([
      [before, "whole_blood", [{ analyte: "WBC", unit: "x10E3/uL", value: 6.5 }]],
      [today, "blood_and_urine", [{ analyte: "Glucose", unit: "mg/dL", value: 95 }, { analyte: "WBC", unit: "/uL", value: 2400 }]],
    ]);
    let input = read(r);
    expect(engineLabs(input, "wbc")).toEqual([[before, 6.5, "Thousand/uL"]]);
    expect(score(input.evidence, today)?.rows.wbc?.value).toBe(6.5);
    expect(buildViews(input).markers["white-blood-cell-count"]).toMatchObject({ value: 6.5 });
    // Urinalysis rows filed beside the blood results under the same tests: by name, per field, as a dipstick word, in a
    // unit only urine is reported in, or with a range only urine has.
    r.labResultRows = await labReports([
      [before, "serum", [{ analyte: "Creatinine", unit: "mg/dL", value: 0.9 }, { analyte: "Albumin", unit: "g/dL", value: 4.2 }]],
      [today, "blood_and_urine", [
        { analyte: "White blood cells", unit: "Thousand/uL", value: 5.2 },
        { analyte: "WBC", unit: "/HPF", value: 3 },
        { analyte: "Leukocytes", textValue: "Negative" },
        { analyte: "Glucose", unit: "mg/dL", value: 95 },
        { analyte: "Glucose", textValue: "Negative" },
        { analyte: "Creatinine", unit: "mg/dL", value: 1.1 },
        { analyte: "Creatinine, urine", biomarkerSlug: "creatinine", unit: "mg/dL", value: 120 },
        { analyte: "Creatinine", unit: "mg/dL", value: 15, referenceRange: { text: "20-320" } },
        { analyte: "Albumin", unit: "g/dL", value: 4.5 },
        { analyte: "Albumin", unit: "mg/L", value: 12 },
      ]],
    ]);
    input = read(r);
    expect(engineLabs(input, "wbc")).toEqual([[today, 5.2, "Thousand/uL"]]);
    expect(engineLabs(input, "glucose")).toEqual([[today, 95, "mg/dL"]]);
    expect(engineLabs(input, "creatinine")).toEqual([[before, 0.9, "mg/dL"], [today, 1.1, "mg/dL"]]);
    expect(engineLabs(input, "albumin")).toEqual([[before, 4.2, "g/dL"], [today, 4.5, "g/dL"]]);
    const rows = score(input.evidence, today)!.rows;
    expect([rows.wbc?.value, rows.creatinine?.value, rows.albumin?.value]).toEqual([5.2, 1.1, 4.5]);
    const { markers } = buildViews(input);
    expect([markers["white-blood-cell-count"]?.value, markers.glucose?.value, markers.creatinine?.value]).toEqual([5.2, 95, 1.1]);
  });
  it("reads non-HDL in mmol/L, calculated or not, refuses insulin in mIU/mL, and keeps one copy of a reading printed in two units", async () => {
    const r = replica();
    const before = offset(today, -90), earlier = offset(today, -45);
    r.labResultRows = await labReports([
      [earlier, "serum", [{ analyte: "Non-HDL cholesterol", unit: "mmol/L", value: 3.2 }]],
      [today, "serum", [{ analyte: "Non-HDL cholesterol", unit: "mmol/L (calc)", value: 3.5 }]],
    ]);
    let input = read(r);
    expect(engineLabs(input, "non_hdl")).toEqual([[earlier, 123.744, "mg/dL"], [today, 135.345, "mg/dL"]]);
    expect(score(input.evidence, today)?.rows.non_hdl?.value).toBe(135.345);
    // Insulin in mIU/mL is a thousand times the unit the age reads, so it prices no insulin resistance.
    for (const [unit, resistance] of [["uIU/mL", 90 * 8 / 405], ["mIU/mL", undefined]] as const) {
      r.labResultRows = await labReports([[today, "serum", [
        { analyte: "Glucose", unit: "mg/dL", value: 90 }, { analyte: "Insulin", unit, value: 8 },
      ]]]);
      expect(score(read(r).evidence, today)?.rows.homa_ir?.value).toBe(resistance);
    }
    // Two reports of one day's draw, each in its own unit. Non-HDL converts, and its mmol/L copy agrees to within 1%:
    // the mg/dL copy stands. Testosterone doesn't convert, so the copies can't agree and the page shows the last day
    // whose copies do.
    r.labResultRows = await labReports([
      [before, "serum", [
        { analyte: "Non-HDL cholesterol", unit: "mg/dL", value: 150 },
        { analyte: "Testosterone, Total", biomarkerSlug: "total-testosterone", unit: "nmol/L", value: 18 },
      ]],
      [today, "serum", [
        { analyte: "Non-HDL cholesterol", unit: "mg/dL (calc)", value: 124 },
        { analyte: "Testosterone, Total", biomarkerSlug: "total-testosterone", unit: "nmol/L", value: 20 },
      ]],
      [today, "serum", [
        { analyte: "Non-HDL cholesterol", unit: "mmol/L", value: 3.21 },
        { analyte: "Testosterone, Total", biomarkerSlug: "total-testosterone", unit: "ng/dL", value: 576 },
      ]],
    ]);
    input = read(r);
    expect(engineLabs(input, "non_hdl")).toEqual([[before, 150, "mg/dL"], [today, 124, "mg/dL"]]);
    expect(score(input.evidence, today)?.rows.non_hdl?.value).toBe(124);
    const { markers } = buildViews(input);
    expect(markers["non-hdl-cholesterol"]).toMatchObject({ value: 124, unit: "mg/dL" });
    expect(markers["total-testosterone"]).toMatchObject({ value: 18, unit: "nmol/L" });
  });
  it("lets only a printed copy Murph can read stand in for one converted from another unit", async () => {
    const r = replica();
    const before = offset(today, -90);
    const final: [string, string, Record<string, unknown>[]] = [today, "serum", [
      { analyte: "Albumin", unit: "g/L", value: 42 },
      { analyte: "Creatinine", unit: "µmol/L", value: 79.6 },
      { analyte: "Glucose", unit: "mmol/L", value: 5 },
    ]];
    // The same day's panel in the units Murph reads, from a separate report still pending.
    const pending: [string, string, Record<string, unknown>[], Record<string, unknown>] = [today, "serum", [
      { analyte: "Albumin", unit: "g/dL", value: 4.2 },
      { analyte: "Creatinine", unit: "mg/dL", value: 0.9 },
      { analyte: "Glucose", unit: "mg/dL", value: 90 },
    ], { resultStatus: "pending" }];
    const older: [string, string, Record<string, unknown>[]] = [before, "serum", [
      { analyte: "Albumin", unit: "g/dL", value: 4.6 },
      { analyte: "Creatinine", unit: "mg/dL", value: 1.2 },
      { analyte: "Glucose", unit: "mg/dL", value: 99 },
    ]];
    for (const history of [[], [older]])
      for (const reports of [[final, pending], [pending, final]]) {
        r.labResultRows = await labReports([...history, ...reports]);
        const input = read(r);
        const earlier = (value: number) => (history.length ? [[before, value, expect.any(String)]] : []);
        expect(engineLabs(input, "albumin")).toEqual([...earlier(4.6), [today, 4.2, "g/dL"]]);
        expect(engineLabs(input, "creatinine")).toEqual([...earlier(1.2), [today, 0.9002, "mg/dL"]]);
        expect(engineLabs(input, "glucose")).toEqual([...earlier(99), [today, 90.091, "mg/dL"]]);
        const { markers } = buildViews(input);
        expect([markers.albumin?.value, markers.creatinine?.value, markers.glucose?.value]).toEqual([4.2, 0.9002, 90.091]);
      }
  });
  it("keeps an exact reading converted from another unit beside a printed copy that only gives a limit", () => {
    const r = replica();
    r.metricRows = [];
    const row: BrowserVaultReplica["labResultRows"][number] = {
      rowSchema: "murph.browser-vault.lab-result-row.v1", id: "limit", date: today,
      observedAt: today + "T09:00:00Z", metricKey: "creatinine", biomarkerKey: null, analyte: "Creatinine",
      sourceLabel: null, labName: null, textValue: null, comparator: "<", drawId: "draw-c",
      fastingStatus: "unknown", parentResultStatus: "unknown", flag: null, specimenKind: "serum",
      referenceRange: null, unit: "mg/dL", value: 0.9, normalizedUnit: "mg/dL", normalizedValue: 0.9,
    };
    const exact = { ...row, id: "exact", comparator: null, unit: "µmol/L", value: 79.6, normalizedValue: 0.9002 };
    for (const rows of [[row, exact], [exact, row]]) {
      r.labResultRows = rows;
      // "<0.9" says only that the value is below 0.9, so it cannot stand in for the exact reading the age reads.
      expect(engineLabs(read(r), "creatinine")).toContainEqual([today, 0.9002, "mg/dL"]);
    }
    // Two copies past the same limit are one reading: the converted one goes.
    r.labResultRows = [row, { ...exact, id: "limit-converted", comparator: "<" }];
    expect(read(r).markers.filter((m) => m.key === "creatinine").map((m) => [m.value, m.comparator])).toEqual([[0.9, "<"]]);
  });
  it("reads each marker's flag and range from the reporting lab, in the unit it shows", () => {
    const r = replica();
    r.metricRows = [];
    const row: BrowserVaultReplica["labResultRows"][number] = {
      rowSchema: "murph.browser-vault.lab-result-row.v1", id: "glucose", date: today,
      observedAt: today + "T09:00:00Z", metricKey: "glucose", biomarkerKey: null, analyte: "Glucose",
      sourceLabel: null, labName: null, textValue: null, comparator: null, drawId: "draw-r",
      fastingStatus: "unknown", parentResultStatus: "unknown", flag: null, specimenKind: "serum",
      // The lab's range stays in the unit it reported; the marker shows mg/dL.
      referenceRange: { low: 3.9, high: 5.5 },
      unit: "mmol/L", value: 6.1, normalizedUnit: "mg/dL", normalizedValue: 109.9,
    };
    const same = { unit: "mg/dL", normalizedUnit: "mg/dL" };
    r.labResultRows = [
      row,
      // "<15" read as text; a value on an exclusive limit is outside it.
      { ...row, id: "homocysteine", metricKey: "homocysteine", analyte: "Homocysteine", unit: "umol/L",
        normalizedUnit: "umol/L", value: 15, normalizedValue: 15, referenceRange: { text: "<15" } },
      // The lab's own flag wins without a range, and over one.
      { ...row, ...same, id: "albumin", metricKey: "albumin", analyte: "Albumin", unit: "g/dL",
        normalizedUnit: "g/dL", value: 4.4, normalizedValue: 4.4, referenceRange: null, flag: "normal" },
      { ...row, ...same, id: "creatinine", metricKey: "creatinine", analyte: "Creatinine", value: 1.2,
        normalizedValue: 1.2, referenceRange: { low: 0.7, high: 1.3 }, flag: "high" },
      // An abnormal result inside the range keeps no flag; one with no range at all reads on Murph's typical one.
      { ...row, ...same, id: "ast", metricKey: "ast", analyte: "AST", unit: "U/L", normalizedUnit: "U/L",
        value: 30, normalizedValue: 30, referenceRange: { low: 10, high: 40 }, flag: "abnormal" },
      { ...row, ...same, id: "alt", metricKey: "alt", analyte: "ALT", unit: "U/L", normalizedUnit: "U/L",
        value: 22, normalizedValue: 22, referenceRange: null },
      { ...row, ...same, id: "ggt", metricKey: "ggt", analyte: "GGT", unit: "U/L", normalizedUnit: "U/L",
        value: 31, normalizedValue: 31, referenceRange: { low: 3, high: 65, text: "synthetic range note" } },
      // A numeric limit its text calls strict, and the typed signs labs print.
      { ...row, ...same, id: "bun", metricKey: "blood-urea-nitrogen", analyte: "BUN", value: 25, normalizedValue: 25,
        referenceRange: { high: 25, text: "<25 mg/dL" } },
      { ...row, id: "iron", metricKey: "iron", analyte: "Iron", unit: "mcg/dL", normalizedUnit: "mcg/dL", value: 50,
        normalizedValue: 50, referenceRange: { low: 50, text: ">50 mcg/dL" } },
      { ...row, id: "protein", metricKey: "total-protein", analyte: "Total protein", unit: "g/dL", normalizedUnit: "g/dL",
        value: 5.8, normalizedValue: 5.8, referenceRange: { text: "≥6.0" } },
      { ...row, ...same, id: "tg", metricKey: "triglycerides", analyte: "Triglycerides", value: 120,
        normalizedValue: 120, referenceRange: { text: "0–149" } },
    ];
    const { blood, markers } = buildViews(read(r));
    const flags = Object.fromEntries(blood.all.systems.flatMap((s) => s.markers.map((m) => [m.key, m.flag])));
    expect(flags).toEqual({
      glucose: "high", homocysteine: "high", albumin: "normal", creatinine: "high", ast: null, alt: "normal", ggt: "normal",
      "blood-urea-nitrogen": "high", "total-protein": "low", triglycerides: "normal", iron: "low",
    });
    expect(blood.all).toMatchObject({ inRange: 4, total: 11 });
    expect(blood.worthALook.map((m) => m.key).sort())
      .toEqual(["blood-urea-nitrogen", "creatinine", "glucose", "homocysteine", "iron", "total-protein"]);
    expect(markers.glucose).toMatchObject({
      unit: "mg/dL",
      flag: "high",
      labRange: { low: 70.271, high: 99.1001, unit: "mg/dL" },
    });
    expect(markers.glucose.whatRaisesIt).toBeTruthy();
    // On a limit its lab leaves out, 15 is high, and a band would draw it on Healthy's edge.
    expect(markers.homocysteine.labRange).toBeNull();
    // The lab's Normal with no range of its own stands on Murph's typical range, marked as Murph's.
    expect(markers.albumin.labRange).toEqual({ low: 3.5, high: 5, unit: "g/dL", source: "murph" });
    // The lab's High inside its own range stands, with no band to contradict it.
    expect(markers.creatinine).toMatchObject({ flag: "high", labRange: null });
    expect(markers.alt).toMatchObject({ flag: "normal", labRange: { low: 10, high: 40, unit: "U/L", source: "murph" } });
    expect(JSON.stringify(blood) + JSON.stringify(markers)).not.toContain("synthetic");
    expect(markers.triglycerides.labRange).toEqual({ low: 0, high: 149, unit: "mg/dL" });
  });
  it("keeps one day's copies of a reading as one, whatever order they come in", () => {
    const r = replica();
    r.metricRows = [];
    const row: BrowserVaultReplica["labResultRows"][number] = {
      rowSchema: "murph.browser-vault.lab-result-row.v1", id: "ast", date: today,
      observedAt: today + "T09:00:00Z", metricKey: "ast", biomarkerKey: null, analyte: "AST",
      sourceLabel: null, labName: null, textValue: null, comparator: null, drawId: "draw-a",
      fastingStatus: "unknown", parentResultStatus: "unknown", flag: null, specimenKind: "serum",
      referenceRange: null, unit: "U/L", value: 30, normalizedUnit: "U/L", normalizedValue: 30,
    };
    const ranged = { ...row, id: "ast-ranged", drawId: "draw-b", referenceRange: { low: 10, high: 40 } };
    const marker = (rows: (typeof row)[]) => {
      r.labResultRows = rows;
      return buildViews(read(r)).markers.ast;
    };
    // A copy that says nothing defers to the one with the lab's range, either way round.
    for (const rows of [[row, ranged], [ranged, row]]) {
      expect(marker(rows)).toMatchObject({ flag: "normal", labRange: { low: 10, high: 40 } });
    }
    // The lab's abnormal never turns normal because a copy without it reads in range.
    const abnormal = { ...ranged, id: "ast-abnormal", drawId: "draw-c", flag: "abnormal" as const };
    // Unrated, it shows no range: an "In range" band would contradict the lab.
    for (const rows of [[abnormal, ranged], [ranged, abnormal], [row, abnormal]]) {
      expect(marker(rows)).toMatchObject({ flag: null, labRange: null });
    }
    // An abnormal copy that doesn't say which way takes a copy's high.
    const high = { ...row, id: "ast-high", drawId: "draw-d", flag: "high" as const };
    expect(marker([abnormal, high])).toMatchObject({ flag: "high" });
    // Copies that disagree keep the reading, unflagged, so its factor still opens it.
    expect(marker([ranged, high])).toMatchObject({ value: 30, flag: null, labRange: null });
    // Ranges that disagree show none, whatever order they come in.
    const wider = { ...ranged, id: "ast-wider", drawId: "draw-f", referenceRange: { low: 8, high: 45 } };
    for (const rows of [[ranged, wider], [wider, ranged]]) {
      expect(marker(rows)).toMatchObject({ flag: "normal", labRange: null });
    }
    expect(marker([row, { ...row, id: "ast-other", drawId: "draw-e", value: 31, normalizedValue: 31 }])).toBeUndefined();
    // Copies of the newest day that disagree leave the latest day that tells one value standing.
    const earlier = { ...ranged, id: "ast-earlier", drawId: "draw-g", date: offset(today, -30), value: 24, normalizedValue: 24 };
    expect(marker([earlier, row, { ...row, id: "ast-other", drawId: "draw-e", value: 31, normalizedValue: 31 }]))
      .toMatchObject({ value: 24, flag: "normal", history: [{ date: offset(today, -30), value: 24 }] });
  });
  it("lists one result for a test whatever catalog key each report names it by, and opens it from its row", () => {
    const r = replica();
    r.metricRows = [];
    const older: BrowserVaultReplica["labResultRows"][number] = {
      rowSchema: "murph.browser-vault.lab-result-row.v1", id: "egfr-old", date: offset(today, -90),
      observedAt: offset(today, -90) + "T09:00:00Z", metricKey: "egfr", biomarkerKey: null, analyte: "eGFR",
      sourceLabel: null, labName: null, textValue: null, comparator: null, drawId: "draw-old",
      fastingStatus: "unknown", parentResultStatus: "abnormal", flag: "low", specimenKind: "serum",
      referenceRange: { low: 60 }, unit: "mL/min/1.73m2", value: 55, normalizedUnit: "mL/min/1.73m^2", normalizedValue: 55,
    };
    const newer = { ...older, id: "egfr-new", date: today, observedAt: today + "T09:00:00Z", metricKey: "egfr-ckd-epi",
      drawId: "draw-new", parentResultStatus: "normal" as const, flag: "normal" as const, value: 82, normalizedValue: 82 };
    r.labResultRows = [older, newer];
    const views = buildViews(read(r));
    // One result, at its newest draw, with both draws in its history; the older low no longer sits in Worth a look.
    expect(Object.keys(views.markers)).toEqual(["egfr-ckd-epi"]);
    expect(views.markers["egfr-ckd-epi"]).toMatchObject({ value: 82, flag: "normal",
      history: [{ date: offset(today, -90), value: 55 }, { date: today, value: 82 }] });
    expect(views.blood.worthALook).toEqual([]);
    expect(views.blood.all.total).toBe(1);
    const row = views.you.factors.find(f => f.key === "egfr");
    expect(row).toMatchObject({ detail: "marker", markerKey: "egfr-ckd-epi" });
  });
  it("reads a day's latest draw of a test under any catalog key, and sets aside one draw's names that disagree", () => {
    const r = replica();
    r.metricRows = [];
    const at = (day: string, time: string) => ({ date: day, observedAt: `${day}T${time}:00Z`, collectedAt: `${day}T${time}:00Z` });
    const earlier: BrowserVaultReplica["labResultRows"][number] = {
      rowSchema: "murph.browser-vault.lab-result-row.v1", id: "egfr-earlier", ...at(offset(today, -60), "09:00"),
      metricKey: "egfr", biomarkerKey: null, analyte: "eGFR", sourceLabel: null, labName: null, textValue: null,
      comparator: null, drawId: "draw-earlier", fastingStatus: "unknown", parentResultStatus: "normal", flag: "normal",
      specimenKind: "serum", referenceRange: { low: 60 }, unit: "mL/min/1.73m2", value: 94,
      normalizedUnit: "mL/min/1.73m^2", normalizedValue: 94,
    };
    const morning = { ...earlier, id: "egfr-morning", ...at(today, "09:00"), drawId: "draw-morning", value: 91, normalizedValue: 91 };
    const afternoon = { ...morning, id: "egfr-afternoon", ...at(today, "15:00"), metricKey: "egfr-ckd-epi",
      drawId: "draw-afternoon", parentResultStatus: "abnormal" as const, flag: "low" as const, value: 41, normalizedValue: 41 };
    for (const rows of [[earlier, morning, afternoon], [earlier, afternoon, morning]]) {
      r.labResultRows = rows;
      const views = buildViews(read(r));
      expect(Object.keys(views.markers)).toEqual(["egfr-ckd-epi"]);
      expect(views.markers["egfr-ckd-epi"]).toMatchObject({ value: 41, flag: "low",
        history: [{ date: offset(today, -60), value: 94 }, { date: today, value: 41 }] });
      expect(views.blood.worthALook.map(m => m.key)).toEqual(["egfr-ckd-epi"]);
      expect(views.you.factors.find(f => f.key === "egfr")).toMatchObject({ value: "41", markerKey: "egfr-ckd-epi" });
    }
    // One draw printed under two names with two values tells nothing that day; the latest day that tells one stands.
    r.labResultRows = [earlier, morning, { ...afternoon, ...at(today, "09:00"), drawId: "draw-morning" }];
    expect(buildViews(read(r)).markers.egfr).toMatchObject({ value: 94, flag: "normal" });
  });
  it("shows a value worked out from a newer result on its result page, as the row shows it", () => {
    const r = replica();
    r.metricRows = [];
    const egfr: BrowserVaultReplica["labResultRows"][number] = {
      rowSchema: "murph.browser-vault.lab-result-row.v1", id: "egfr-lab", date: offset(today, -120),
      observedAt: offset(today, -120) + "T09:00:00Z", metricKey: "egfr", biomarkerKey: null, analyte: "eGFR",
      sourceLabel: null, labName: null, textValue: null, comparator: null, drawId: "draw-old",
      fastingStatus: "unknown", parentResultStatus: "normal", flag: "normal", specimenKind: "serum",
      referenceRange: { low: 60 }, unit: "mL/min/1.73m2", value: 88, normalizedUnit: "mL/min/1.73m^2", normalizedValue: 88,
    };
    const creatinine = { ...egfr, id: "creatinine-new", date: today, observedAt: today + "T09:00:00Z", metricKey: "creatinine",
      analyte: "Creatinine", drawId: "draw-new", referenceRange: { low: 0.7, high: 1.3 }, unit: "mg/dL", value: 1.9,
      normalizedUnit: "mg/dL", normalizedValue: 1.9, flag: "high" as const };
    r.labResultRows = [egfr, creatinine];
    const input = read(r), views = buildViews(input);
    const worked = Number(score(input.evidence, today)!.rows.egfr.value);
    expect(worked).toBeLessThan(60);
    const page = views.markers.egfr;
    // The page's newest point is the row's worked-out value, read against the lab's eGFR range.
    expect(page).toMatchObject({ value: worked, workedOut: true, flag: "low", labRange: { low: 60, high: null },
      history: [{ date: offset(today, -120), value: 88 }, { date: today, value: worked }] });
    expect(views.blood.worthALook.map(m => m.key)).toContain("egfr");
    expect(views.you.factors.find(f => f.key === "egfr")).toMatchObject({ markerKey: "egfr", list: "needsWork" });
  });
  it("gives no years to a result shown High or Low, and leaves a result in range its credit", () => {
    const r = replica();
    r.metricRows = [];
    const earlier = offset(today, -90);
    const lab = (id: string, metricKey: string, unit: string, value: number, range: { low?: number; high?: number },
      date = today): BrowserVaultReplica["labResultRows"][number] => ({
      rowSchema: "murph.browser-vault.lab-result-row.v1", id, date, observedAt: date + "T09:00:00Z", metricKey,
      biomarkerKey: null, analyte: metricKey, sourceLabel: null, labName: null, textValue: null, comparator: null,
      drawId: "draw-" + date, fastingStatus: "unknown", parentResultStatus: "unknown", flag: null, specimenKind: "serum",
      referenceRange: range, unit, value, normalizedUnit: unit, normalizedValue: value,
    });
    r.labResultRows = [
      // Under its printed range, where the model's curve still gives a credit.
      lab("alp", "alkaline-phosphatase", "U/L", 30, { low: 36, high: 130 }),
      // Inside its printed range.
      lab("albumin", "albumin", "g/dL", 4.8, { low: 3.6, high: 5.1 }),
      // An earlier report printed non-HDL with its range. Today's holds only the parts, so Murph works it out: 135.
      lab("non-hdl", "non-hdl-cholesterol", "mg/dL", 118, { high: 129 }, earlier),
      lab("total", "total-cholesterol", "mg/dL", 195, { high: 199 }),
      lab("hdl", "hdl-c", "mg/dL", 60, { low: 40 }),
    ];
    const input = read(r), views = buildViews(input);
    const verdicts = Object.fromEntries(input.evidence.labs!.map((o) => [o.marker, o.range_flag]));
    expect(verdicts).toMatchObject({ alp: "low", albumin: "normal", non_hdl: "normal", total_cholesterol: "normal", hdl: "normal" });
    expect(input.evidence.row_ranges).toEqual({ egfr: [], homa_ir: [], non_hdl: [[earlier, null, 130, true]] });
    // Without the verdicts the age is the one the model gave before the rule, where all three rows earned years.
    const unflagged = score({ ...input.evidence, labs: input.evidence.labs!.map((o) => ({ ...o, range_flag: undefined })),
      row_ranges: undefined }, today)!;
    const now = score(input.evidence, today)!;
    for (const key of ["alp", "albumin", "non_hdl"]) expect(unflagged.rows[key].years).toBeLessThan(-0.05);
    expect(unflagged.rows.non_hdl.value).toBe(135);
    const row = (key: string) => views.you.factors.find((f) => f.key === key)!;
    // Shown Low: no years, still Low, still in Needs work.
    expect(row("alp")).toMatchObject({ value: "30", years: 0, yearsText: "+0.0", labFlag: "low", list: "needsWork" });
    // Worked out and above the range of the lab's own non-HDL report: the same.
    expect(row("cholesterol")).toMatchObject({ value: "135", years: 0, labFlag: "high", list: "needsWork" });
    expect(views.markers["non-hdl-cholesterol"]).toMatchObject({ value: 135, workedOut: true, flag: "high" });
    // In range: every number the model gave it stands.
    expect(now.rows.albumin).toEqual(unflagged.rows.albumin);
    expect(row("albumin").years).toBeLessThan(0);
    expect(row("albumin").labFlag).toBeUndefined();
    // The age gives up exactly the two credits.
    const removed = unflagged.rows.alp.years + unflagged.rows.non_hdl.years;
    expect(now.unrounded - unflagged.unrounded).toBeCloseTo(-removed, 9);
    for (const f of views.you.factors) if (f.labFlag) expect(f.years).toBeGreaterThanOrEqual(0);
  });
  it("opens a fasting glucose row on its fasting draws alone, and lists glucose once", () => {
    const r = replica();
    r.metricRows = [];
    const fasting: BrowserVaultReplica["labResultRows"][number] = {
      rowSchema: "murph.browser-vault.lab-result-row.v1", id: "glucose-fasting", date: offset(today, -30),
      observedAt: offset(today, -30) + "T08:00:00Z", metricKey: "glucose", biomarkerKey: null, analyte: "Glucose",
      sourceLabel: null, labName: null, textValue: null, comparator: null, drawId: "draw-fasting",
      fastingStatus: "fasting", parentResultStatus: "normal", flag: "normal", specimenKind: "serum",
      referenceRange: { low: 65, high: 99 }, unit: "mg/dL", value: 92, normalizedUnit: "mg/dL", normalizedValue: 92,
    };
    const after = { ...fasting, id: "glucose-after", date: today, observedAt: today + "T13:00:00Z", drawId: "draw-after",
      fastingStatus: "non_fasting" as const, flag: "high" as const, value: 131, normalizedValue: 131 };
    r.labResultRows = [fasting, after];
    const views = buildViews(read(r));
    expect(views.markers.glucose).toMatchObject({ value: 131, flag: "high" });
    expect(views.markers["fasting-glucose"]).toMatchObject({ value: 92, flag: "normal", label: youLabel("fasting_glucose"),
      history: [{ date: offset(today, -30), value: 92 }] });
    // The list holds glucose once; the fasting result is the row's alone.
    expect(views.blood.all.systems.flatMap(s => s.markers).map(m => m.key)).toEqual(["glucose"]);
    expect(views.blood.all.total).toBe(1);
    expect(views.you.factors.find(f => f.key === "fastingGlucose")).toMatchObject({ value: "92", markerKey: "fasting-glucose" });
  });
  it("lists a result printed past a value as the newest, flagged only where every value past it is", () => {
    const r = replica();
    r.metricRows = [];
    const exact: BrowserVaultReplica["labResultRows"][number] = {
      rowSchema: "murph.browser-vault.lab-result-row.v1", id: "crp-exact", date: offset(today, -60),
      observedAt: offset(today, -60) + "T09:00:00Z", metricKey: "hs-crp", biomarkerKey: null, analyte: "C-Reactive Protein",
      sourceLabel: null, labName: null, textValue: null, comparator: null, drawId: "draw-exact",
      fastingStatus: "unknown", parentResultStatus: "unknown", flag: null, specimenKind: "serum",
      referenceRange: { high: 3 }, unit: "mg/L", value: 1.4, normalizedUnit: "mg/L", normalizedValue: 1.4,
    };
    const past = (comparator: "<" | ">", value: number, referenceRange: { low?: number; high?: number }) => ({ ...exact,
      id: "crp-past", date: today, observedAt: today + "T09:00:00Z", drawId: "draw-past", comparator, value,
      normalizedValue: value, referenceRange });
    const marker = (newer: typeof exact) => {
      r.labResultRows = [exact, newer];
      return buildViews(read(r)).markers["hs-crp"];
    };
    // Below a value in range, with no low limit, is in range, and the older exact draw is history, not the latest.
    expect(marker(past("<", 0.2, { high: 3 }))).toMatchObject({ value: 0.2, comparator: "<", flag: "normal",
      labRange: { high: 3 }, history: [{ value: 1.4 }, { value: 0.2 }] });
    // Below a value already under the low limit is low; above one over the high limit is high.
    expect(marker(past("<", 0.5, { low: 1, high: 3 }))).toMatchObject({ comparator: "<", flag: "low" });
    expect(marker(past(">", 10, { high: 3 }))).toMatchObject({ comparator: ">", flag: "high" });
    // Below a value inside a range with a low limit could be either side of it: no flag, and no band to contradict.
    expect(marker(past("<", 2, { low: 1, high: 3 }))).toMatchObject({ comparator: "<", flag: null, labRange: null });
    // The lab's own word stands.
    expect(marker({ ...past("<", 2, { low: 1, high: 3 }), flag: "normal" })).toMatchObject({ flag: "normal" });
    // The age never reads it.
    expect(read(r).evidence.labs?.find(row => row.date === today)?.comparator).toBe("<");
  });
  it("writes a lab result one way on its row, its bar and its result: as its lab printed it, up to two decimals", () => {
    const r = replica();
    r.metricRows = [];
    const printed: BrowserVaultReplica["labResultRows"][number] = {
      rowSchema: "murph.browser-vault.lab-result-row.v1", id: "creatinine", date: today,
      observedAt: today + "T09:00:00Z", metricKey: "creatinine", biomarkerKey: null, analyte: "Creatinine",
      sourceLabel: null, labName: null, textValue: null, comparator: null, drawId: "draw-c",
      fastingStatus: "unknown", parentResultStatus: "unknown", flag: null, specimenKind: "serum",
      referenceRange: { low: 0.57, high: 1.05 }, unit: "mg/dL", value: 0.85, normalizedUnit: "mg/dL", normalizedValue: 0.85,
    };
    const shown = (row: typeof printed) => {
      r.labResultRows = [row];
      const views = buildViews(read(r)), factor = views.you.factors.find(f => f.key === "creatinine");
      return { page: views.markers.creatinine.valueText, row: factor?.value, bar: factor?.bar?.youText,
        labels: factor?.bar?.labels.map(label => label.text) };
    };
    expect(shown(printed)).toEqual({ page: "0.85", row: "0.85", bar: "0.85", labels: ["0.57", "1.05"] });
    // Converted from µmol/L, the value has no printed precision, so every screen writes one decimal.
    expect(shown({ ...printed, value: 75, unit: "µmol/L", normalizedValue: 75 / 88.4 }))
      .toMatchObject({ page: "0.8", row: "0.8", bar: "0.8" });
    // A result printed past a value carries its comparator.
    expect(shown({ ...printed, comparator: "<", value: 0.3, normalizedValue: 0.3, referenceRange: { high: 1.05 } }).page).toBe("<0.3");
  });
  it("reads a result its lab sent with no range on Murph's typical range, never over the lab's own word", () => {
    const r = replica();
    r.metricRows = [];
    const row: BrowserVaultReplica["labResultRows"][number] = {
      rowSchema: "murph.browser-vault.lab-result-row.v1", id: "alt", date: today,
      observedAt: today + "T09:00:00Z", metricKey: "alt", biomarkerKey: null, analyte: "ALT",
      sourceLabel: null, labName: null, textValue: null, comparator: null, drawId: "draw-t",
      fastingStatus: "unknown", parentResultStatus: "unknown", flag: null, specimenKind: null,
      referenceRange: null, unit: "U/L", value: 52, normalizedUnit: "U/L", normalizedValue: 52,
    };
    const lab = (metricKey: string, value: number, unit: string, extra: Partial<typeof row> = {}) =>
      ({ ...row, id: metricKey, metricKey, value, normalizedValue: value, unit, normalizedUnit: unit, ...extra });
    r.labResultRows = [
      // No range and no flag: Murph's range decides.
      lab("alt", 52, "U/L"),
      // The lab's Normal stands, and a range that would call it high stays out.
      lab("ast", 45, "U/L", { flag: "normal" }),
      // An abnormal the range would call normal stays unrated, with no band.
      lab("alkaline-phosphatase", 100, "U/L", { flag: "abnormal" }),
      // A range the lab printed but Murph can't read is still the lab's.
      lab("ggt", 30, "U/L", { referenceRange: { text: "synthetic note" } }),
      lab("hematocrit", 46, "percent"),
      // A unit the range isn't in gets none rather than a wrong one.
      lab("c-peptide", 0.5, "nmol/L"),
      // A glucose not marked fasting gets none.
      lab("glucose", 104, "mg/dL"),
      // A standard CRP keys as hs-CRP, but only a test named high-sensitivity takes the heart-risk range.
      lab("hs-crp", 4, "mg/L", { analyte: "C-Reactive Protein" }),
      // A report that flagged other results passed one it left unflagged: Murph's range may only agree.
      lab("blood-urea-nitrogen", 25, "mg/dL", { parentResultStatus: "abnormal" }),
      lab("total-globulin", 2.6, "g/dL", { parentResultStatus: "mixed" }),
    ];
    const views = (sex: "female" | "male") => {
      r.demographics!.biologicalSex = sex;
      return buildViews(read(r));
    };
    const { blood, markers } = views("male");
    expect(markers.alt).toMatchObject({ flag: "high", labRange: { low: 10, high: 40, unit: "U/L", source: "murph" } });
    expect(blood.worthALook.map((m) => m.key)).toEqual(["alt"]);
    expect(markers.ast).toMatchObject({ flag: "normal", labRange: null });
    expect(markers["alkaline-phosphatase"]).toMatchObject({ flag: null, labRange: null });
    expect(markers.ggt).toMatchObject({ flag: null, labRange: null });
    expect(markers["c-peptide"]).toMatchObject({ flag: null, labRange: null });
    expect(markers.glucose).toMatchObject({ flag: null, labRange: null });
    expect(markers["hs-crp"]).toMatchObject({ flag: null, labRange: null });
    expect(markers["blood-urea-nitrogen"]).toMatchObject({ flag: null, labRange: null });
    expect(markers["total-globulin"]).toMatchObject({ flag: "normal", labRange: { low: 2, high: 3.5, source: "murph" } });
    // The member's sex picks the range: 46% is inside a man's and above a woman's.
    expect(markers.hematocrit).toMatchObject({ flag: "normal", labRange: { low: 38.3, high: 48.6, source: "murph" } });
    expect(views("female").markers.hematocrit).toMatchObject({ flag: "high", labRange: { low: 35.5, high: 44.9, source: "murph" } });
    // Marked fasting, glucose is read on Murph's own range, and so is a CRP named high-sensitivity.
    r.labResultRows.find((x) => x.id === "glucose")!.fastingStatus = "fasting";
    expect(views("male").markers.glucose).toMatchObject({ flag: "high", labRange: { low: 70, high: 100, source: "murph" } });
    r.labResultRows.find((x) => x.id === "hs-crp")!.analyte = "hs-CRP";
    expect(views("male").markers["hs-crp"]).toMatchObject({ flag: "high", labRange: { low: null, high: 2, source: "murph" } });
    // A member known to be under 18 at the draw gets no adult range.
    r.demographics!.birthYear = Number(today.slice(0, 4)) - 16;
    expect(views("male").markers.alt).toMatchObject({ flag: null, labRange: null });
    r.demographics!.birthYear = 1982;
    // A same-day copy with its lab's own range outweighs one with none: Murph's range never mixes in.
    r.labResultRows.push(lab("alt", 52, "U/L", { id: "alt-ranged", drawId: "draw-u", referenceRange: { low: 7, high: 56 } }));
    const alt = views("male").markers.alt;
    expect(alt).toMatchObject({ flag: "normal", labRange: { low: 7, high: 56, unit: "U/L" } });
    expect(alt.labRange).not.toHaveProperty("source");
    expect(JSON.stringify(views("male"))).not.toContain("synthetic");
  });
  it("picks a typical range by the result's laboratory, test name and the member's age, and none for cortisol", () => {
    const r = replica();
    r.metricRows = [];
    const lab = (metricKey: string, value: number, unit: string, extra: Partial<BrowserVaultReplica["labResultRows"][number]> = {}) => ({
      rowSchema: "murph.browser-vault.lab-result-row.v1" as const, id: metricKey, date: today,
      observedAt: today + "T13:30:00Z", metricKey, biomarkerKey: null, analyte: metricKey, sourceLabel: null,
      labName: "Quest Diagnostics / Example Clinic", textValue: null, comparator: null, drawId: `draw-${metricKey}`,
      fastingStatus: "unknown" as const, parentResultStatus: "unknown" as const, flag: null, specimenKind: null,
      referenceRange: null, value, normalizedValue: value, unit, normalizedUnit: unit, ...extra });
    r.labResultRows = [
      lab("magnesium-rbc", 5.1, "mg/dL"),
      lab("cortisol", 1, "mcg/dL", { analyte: "Cortisol, A.M." }),
      lab("dhea-sulfate", 200, "mcg/dL"),
      lab("psa-total", 1.1, "ng/mL"),
      lab("free-testosterone", 120, "pg/mL", { analyte: "Free Testosterone (Calc)" }),
      lab("homocysteine", 10, "umol/L", { referenceRange: { text: "Optimal <8.0" } }),
      lab("ldl-small-particles", 120, "nmol/L", { analyte: "LDL small particles" }),
    ];
    const views = (change?: (row: BrowserVaultReplica["labResultRows"][number]) => void) => {
      const copy = structuredClone(r);
      if (change) copy.labResultRows.forEach(change);
      return buildViews(read(copy));
    };
    const markers = (change?: (row: BrowserVaultReplica["labResultRows"][number]) => void) => views(change).markers;
    r.demographics = { ...r.demographics!, birthYear: 1997, birthYearPrecision: "exact" };
    const quest = views();
    expect(quest.markers["magnesium-rbc"]).toMatchObject({ flag: "normal", labRange: { low: 4, high: 6.4, source: "murph" } });
    // A plain morning cortisol may be a dexamethasone suppression sample, where 1 mcg/dL is the normal result: no
    // basal range calls it low.
    expect(quest.markers.cortisol).toMatchObject({ flag: null, labRange: null });
    expect(quest.blood.worthALook.map((m) => m.key)).not.toContain("cortisol");
    // Turning 35 in 2032 with an exact birth year: Quest's 31–40 band for a man.
    expect(quest.markers["dhea-sulfate"]).toMatchObject({ flag: "normal", labRange: { low: 93, high: 415, source: "murph" } });
    expect(quest.markers["psa-total"]).toMatchObject({ flag: "normal", labRange: { low: null, high: 4, source: "murph" } });
    expect(quest.markers["free-testosterone"]).toMatchObject({ flag: "normal", labRange: { low: 46, high: 224, source: "murph" } });
    // "Optimal <8.0" is a target, not a range: 10 the lab left unflagged is neither high nor in range, and the printed
    // text still keeps Murph's typical 5–15 out.
    expect(quest.markers.homocysteine).toMatchObject({ flag: null, labRange: null });
    expect(quest.blood.worthALook.map((m) => m.key)).not.toContain("homocysteine");
    const normal = markers((row) => { if (row.id === "homocysteine") row.referenceRange = { text: "Reference range <15.0" }; });
    expect(normal.homocysteine).toMatchObject({ flag: "normal", labRange: { low: null, high: 15 } });
    expect(normal.homocysteine.labRange).not.toHaveProperty("source");
    expect(quest.markers["ldl-small-particles"]).toMatchObject({ flag: null, labRange: null });

    // Each laboratory's own interval, and none from a laboratory that isn't named.
    const labcorp = markers((row) => { row.labName = "Labcorp"; });
    expect(labcorp["magnesium-rbc"]).toMatchObject({ labRange: { low: 3.7, high: 7 } });
    // Turning 35 at Labcorp may be 34 or 35, across its 25–34 and 35–44 bands.
    expect(labcorp["dhea-sulfate"]).toMatchObject({ labRange: null });
    const mayo = markers((row) => { row.labName = "Mayo Clinic Laboratories"; });
    expect(mayo["dhea-sulfate"]).toMatchObject({ labRange: { low: 57, high: 522 } });
    const unnamed = markers((row) => { row.labName = null; });
    for (const key of ["magnesium-rbc", "free-testosterone", "dhea-sulfate"])
      expect(unnamed[key], key).toMatchObject({ labRange: null });
    expect(markers((row) => { row.labName = "Quest Diagnostics Nichols Institute"; })["dhea-sulfate"]).toMatchObject({ labRange: null });
    // A birth year worked out from a stated age leaves 34–36 possible, still inside 31–40; one turning 31 straddles 30.
    r.demographics = { ...r.demographics!, birthYearPrecision: "approximate" };
    expect(markers()["dhea-sulfate"]).toMatchObject({ labRange: { low: 93, high: 415 } });
    r.demographics = { ...r.demographics!, birthYear: 2001, birthYearPrecision: "exact" };
    expect(markers()["dhea-sulfate"]).toMatchObject({ labRange: null });
    // A multi-band risk table is unreadable, and still the lab's: Murph's range stays out.
    const banded = markers((row) => { if (row.id === "homocysteine") row.referenceRange = { text: "Low <8.0; Average 8.0-15.0; High >15.0" }; });
    expect(banded.homocysteine).toMatchObject({ flag: null, labRange: null });
  });
  it("lets Murph's typical ranges move only the rows whose lab printed no range, never an age, years or a gain", () => {
    const r = replica();
    const draw = (metricKey: string, value: number, unit: string, extra: Partial<ReturnType<typeof rdwDraw>> = {}) =>
      ({ ...rdwDraw(today), id: metricKey, metricKey, analyte: metricKey, flag: null, unit, value, normalizedValue: value,
        normalizedUnit: unit, ...extra });
    r.labResultRows = [
      // No range and no flag: 128 U/L is above 30–120.
      draw("alkaline-phosphatase", 128, "U/L"),
      // 5.2 g/dL is above 3.5–5, where the model alone counts it healthy.
      draw("albumin", 5.2, "g/dL"),
      // The lab's own range: Murph's never stands in.
      draw("creatinine", 1.0, "mg/dL", { referenceRange: { low: 0.7, high: 1.3 } }),
    ];
    const input = read(r);
    const unranged = new Set(input.markers.filter((m) => m.typical).map((m) => m.key));
    expect([...unranged].sort()).toEqual(["albumin", "alkaline-phosphatase"]);
    const typical = buildViews(input);
    const none = buildViews({ ...input, markers: input.markers.map((m) => ({ ...m, typical: undefined })) });
    expect(typical.you.state).toBe("ready");
    // Every row anywhere in the views, by where it sits.
    const rows = (value: unknown, at = "", out = new Map<string, Factor>()) => {
      if (value && typeof value === "object") {
        if ("yearsText" in value && "markerKey" in value) out.set(at, value as Factor);
        for (const [k, v] of Object.entries(value)) rows(v, `${at}.${k}`, out);
      }
      return out;
    };
    const withRows = rows(typical), noneRows = rows(none);
    expect([...withRows.keys()]).toEqual([...noneRows.keys()]);
    // Ages, years and gains are the same to the byte.
    expect(JSON.stringify(typical.age)).toBe(JSON.stringify(none.age));
    const priced = (all: Map<string, Factor>) => [...all].map(([at, f]) => [at, f.years, f.yearsText, f.gain]);
    expect(JSON.stringify(priced(withRows))).toBe(JSON.stringify(priced(noneRows)));
    // A row moves only where its lab printed no range, and then only its bar, its list, its lab flag and how its move reads.
    const moved = [...withRows].filter(([at, f]) => JSON.stringify(f) !== JSON.stringify(noneRows.get(at)));
    expect(moved.length).toBeGreaterThan(0);
    const unmoved = (f: Factor) => JSON.stringify({ ...f, bar: null, list: null, change: null, labFlag: undefined });
    for (const [at, f] of moved) {
      expect(unranged.has(String(f.markerKey)), at).toBe(true);
      expect(unmoved(f), at).toBe(unmoved(noneRows.get(at)!));
    }
    // Albumin's row reads on Murph's range: its bar's green is 3.5–5, and above it lists as needing work, as a
    // lab's high would. Without Murph's range the model alone counts it healthy.
    const albumin = (views: Bundle) => views.blood.factors.find((f) => f.markerKey === "albumin");
    expect(albumin(typical)).toMatchObject({ list: "needsWork", bar: { labels: [{ text: "3.5" }, { text: "5" }] } });
    expect(albumin(none)).toMatchObject({ list: "healthy" });
    // Outside the rows, only the blood results and their detail change.
    const outsideRows = (views: Bundle) => JSON.stringify({ ...views, blood: { ...views.blood, unchanged: [], worthALook: [], all: null },
      markers: null }, (_, v) => (v && typeof v === "object" && "yearsText" in v ? null : v));
    expect(outsideRows(typical)).toBe(outsideRows(none));
    expect(typical.markers.albumin.labRange).toMatchObject({ source: "murph" });
    expect(none.markers.albumin.labRange).toBeNull();
    expect(typical.markers.creatinine.labRange).toEqual(none.markers.creatinine.labRange);
  });
  describe("a test Murph has a range of its own for", () => {
    type Row = BrowserVaultReplica["labResultRows"][number];
    const lab = (metricKey: string, value: number, unit: string, extra: Partial<Row> = {}): Row => ({
      rowSchema: "murph.browser-vault.lab-result-row.v1", id: metricKey, date: today, observedAt: today + "T09:00:00Z",
      metricKey, biomarkerKey: null, analyte: metricKey, sourceLabel: null, labName: "Example Lab", textValue: null,
      comparator: null, drawId: "draw-own", fastingStatus: "unknown", parentResultStatus: "mixed", flag: null,
      specimenKind: null, referenceRange: null, unit, value, normalizedUnit: unit, normalizedValue: value, ...extra });
    const views = (rows: Row[], member: Partial<NonNullable<BrowserVaultReplica["demographics"]>> = {}) => {
      const r = replica();
      r.metricRows = [];
      r.labResultRows = rows;
      r.demographics = { ...r.demographics!, biologicalSex: "male", ...member };
      const input = read(r);
      return { input, ...buildViews(input) };
    };
    const murph = (low: number | null, high: number | null, unit: string) => ({ low, high, unit, source: "murph" });

    it("is read on that range whatever range or flag its lab printed, and on its lab's where the range can't apply", () => {
      const rows = [
        // The lab says low on its 30–100; Murph's 20–50 says in range. At 60 the lab says normal and Murph says high.
        lab("vitamin-d", 25, "ng/mL", { referenceRange: { low: 30, high: 100 }, flag: "low" }),
        // On Murph's cut-off, which its lab counted in: high, with no band for it to sit on the edge of.
        lab("ldl-c", 100, "mg/dL", { referenceRange: { high: 100 }, flag: "normal" }),
        lab("apob", 104, "mg/dL", { referenceRange: { high: 119 }, flag: "normal" }),
        // A flag printed with no range, and one that only says abnormal.
        lab("thyroid-stimulating-hormone", 4.4, "mIU/L", { flag: "high" }),
        lab("potassium", 4.1, "mmol/L", { flag: "abnormal" }),
        // A target Murph can't read as a range ("Optimal <1.0") doesn't keep its own range out.
        lab("hs-crp", 2, "mg/L", { analyte: "hs-CRP", referenceRange: { text: "Optimal <1.0" } }),
        // Split by sex: 45 passes a man's "at least 40" and fails a woman's "at least 50".
        lab("hdl-c", 45, "mg/dL", { referenceRange: { low: 40 } }),
        // The lab's upper limit joins Murph's lower one. Where it printed none Murph can read, its High flag stands.
        lab("hemoglobin", 16.4, "g/dL", { referenceRange: { low: 13.2, high: 16 } }),
        lab("ferritin", 1150, "ng/mL", { flag: "high", referenceRange: { text: "See note" } }),
        // Printed past a value: under 13 is under 20 too.
        lab("lead", 1, "mcg/dL", { comparator: "<" }),
        // In another unit, and a test with no range of Murph's own: the lab's range and flag, as before.
        lab("total-cholesterol", 5.4, "mmol/L", { referenceRange: { high: 5.2 } }),
        lab("lipoprotein-a", 40, "mg/dL", { referenceRange: { high: 50 }, flag: "normal" }),
        lab("alt", 44, "U/L", { referenceRange: { low: 9, high: 46 } }),
        lab("ast", 30, "U/L", { flag: "high" }),
      ];
      const man = views(rows);
      expect(Object.fromEntries(Object.entries(man.markers).map(([key, m]) => [key, [m.flag, m.labRange]]))).toEqual({
        "vitamin-d": ["normal", murph(20, 50, "ng/mL")],
        "ldl-c": ["high", null],
        apob: ["high", murph(null, 90, "mg/dL")],
        "thyroid-stimulating-hormone": ["normal", murph(0.4, 4.5, "mIU/L")],
        potassium: ["normal", murph(3.5, 5.2, "mmol/L")],
        "hs-crp": ["normal", murph(null, 2, "mg/L")],
        "hdl-c": ["normal", murph(40, null, "mg/dL")],
        hemoglobin: ["high", murph(13, 16, "g/dL")],
        ferritin: ["high", null],
        lead: ["normal", murph(null, 3.5, "µg/dL")],
        "total-cholesterol": ["high", { low: null, high: 5.2, unit: "mmol/L" }],
        "lipoprotein-a": ["normal", { low: null, high: 50, unit: "mg/dL" }],
        alt: ["normal", { low: 9, high: 46, unit: "U/L" }],
        ast: ["high", null],
      });
      // The lists follow the same verdicts.
      expect(man.blood.worthALook.map((m) => m.key).sort()).toEqual(["apob", "ast", "ferritin", "hemoglobin", "ldl-c", "total-cholesterol"]);
      expect(man.blood.all).toMatchObject({ inRange: 8, total: 14 });
      // A woman's HDL of 45 is low and her hemoglobin of 16.4 is over her lab's limit; with no sex on file the lab decides.
      const woman = views(rows, { biologicalSex: "female" }).markers;
      expect(woman["hdl-c"]).toMatchObject({ flag: "low", labRange: murph(50, null, "mg/dL") });
      expect(woman.hemoglobin).toMatchObject({ flag: "high", labRange: murph(12, 16, "g/dL") });
      const unknown = views(rows, { biologicalSex: null }).markers;
      expect(unknown["hdl-c"]).toMatchObject({ flag: "normal", labRange: { low: 40, high: null, unit: "mg/dL" } });
      expect(unknown["hdl-c"].labRange).not.toHaveProperty("source");
      expect(unknown.hemoglobin).toMatchObject({ flag: "high", labRange: { low: 13.2, high: 16, unit: "g/dL" } });
      expect(unknown["vitamin-d"]).toMatchObject({ flag: "normal", labRange: murph(20, 50, "ng/mL") });
      // A member known to be under 18 at the draw is read as their lab read them.
      const minor = views(rows, { birthYear: Number(today.slice(0, 4)) - 16 }).input.markers;
      expect(minor.filter((m) => m.rangeSource)).toEqual([]);
      expect(minor.find((m) => m.key === "vitamin-d")).toMatchObject({ flag: "low", range: { low: 30, high: 100 } });
    });

    it("reads triglycerides by what the draw says about fasting, and glucose only on a fasting draw", () => {
      const draw = (fastingStatus: Row["fastingStatus"]) => views([
        lab("triglycerides", 160, "mg/dL", { fastingStatus, referenceRange: { high: 200 } }),
        lab("glucose", 104, "mg/dL", { fastingStatus, referenceRange: { low: 65, high: 110 } }),
      ]).markers;
      expect(draw("fasting").triglycerides).toMatchObject({ flag: "high", labRange: murph(null, 150, "mg/dL") });
      expect(draw("fasting").glucose).toMatchObject({ flag: "high", labRange: murph(70, 100, "mg/dL") });
      expect(draw("non_fasting").triglycerides).toMatchObject({ flag: "normal", labRange: murph(null, 175, "mg/dL") });
      for (const said of ["non_fasting", "unknown"] as const)
        expect(draw(said).glucose.labRange, said).toEqual({ low: 65, high: 110, unit: "mg/dL" });
      expect(draw("unknown").triglycerides.labRange).toEqual({ low: null, high: 200, unit: "mg/dL" });
      // "70 to below 100": 70 is in range on its band, and 100 is high with no band for it to sit on the edge of.
      const glucose = (value: number) => views([lab("glucose", value, "mg/dL", { fastingStatus: "fasting" })]).markers.glucose;
      expect(glucose(70)).toMatchObject({ flag: "normal", labRange: murph(70, 100, "mg/dL") });
      expect(glucose(100)).toMatchObject({ flag: "high", labRange: null });
    });

    it("gives the age the same verdict: no years where Murph's range says high, the credit back where only the lab did", () => {
      // An LDL of 104 its lab passed on "up to 129", and an alkaline phosphatase under its lab's range.
      const ldl = lab("ldl-c", 104, "mg/dL", { referenceRange: { high: 129 }, flag: "normal" });
      const { input, you } = views([ldl, lab("alkaline-phosphatase", 30, "U/L", { referenceRange: { low: 36, high: 130 } })]);
      expect(Object.fromEntries(input.evidence.labs!.map((o) => [o.marker, o.range_flag]))).toEqual({ ldl: "high", alp: "low" });
      const unflagged = score({ ...input.evidence, labs: input.evidence.labs!.map((o) => ({ ...o, range_flag: undefined })) }, today)!;
      expect(unflagged.rows.ldl.years).toBeLessThan(-0.05);
      expect(you.factors.find((f) => f.markerKey === "ldl-c")).toMatchObject({ value: "104", years: 0, labFlag: "high", list: "needsWork",
        bar: { labels: [{ text: "100" }] } });
      for (const f of you.factors) if (f.labFlag) expect(f.years).toBeGreaterThanOrEqual(0);
      // At 99.4 the same lab range and flag leave the row its credit, under the same "100".
      const inRange = views([{ ...ldl, value: 99.4, normalizedValue: 99.4 }]);
      expect(inRange.you.factors.find((f) => f.markerKey === "ldl-c")).toMatchObject({ list: "healthy", bar: { labels: [{ text: "100" }] } });
      expect(inRange.you.factors.find((f) => f.markerKey === "ldl-c")!.years).toBeLessThan(-0.05);
      expect(inRange.you.factors.find((f) => f.markerKey === "ldl-c")).not.toHaveProperty("labFlag");
      // A result its lab flagged that Murph reads in range keeps what the model gives it: eGFR 75 on a lab's "over 90".
      const egfr = views([lab("egfr", 75, "mL/min/1.73m^2", { referenceRange: { low: 90 }, flag: "low" })]);
      expect(egfr.input.evidence.labs!.map((o) => o.range_flag)).toEqual(["normal"]);
      expect(egfr.input.evidence.row_ranges).toMatchObject({ egfr: [[today, 60, null, false]] });
      expect(egfr.you.factors.find((f) => f.markerKey === "egfr")).not.toHaveProperty("labFlag");
    });

    it("reads a report in other units on the same limits, and leaves another specimen's result to its lab", async () => {
      // 5.5 mmol/L of glucose is 99.1 mg/dL, 5.15 of cholesterol is 199.2 and 2.57 of LDL is 99.4: each under its cut-off.
      const { markers } = views(await labReports([[today, "serum", [
        { analyte: "Glucose", unit: "mmol/L", value: 5.5 }, { analyte: "Total cholesterol", unit: "mmol/L", value: 5.15 },
        { analyte: "LDL cholesterol", unit: "mmol/L", value: 2.57 },
        // Vitamin D arrives in the unit it was printed in: 60 nmol/L is the 24 ng/mL that 20 to 50 calls in range.
        { analyte: "Vitamin D, 25-Hydroxy", unit: "nmol/L", value: 60, flag: "low", referenceRange: { low: 75 } },
      ]]]));
      const shown = (key: string) => [markers[key].flag, markers[key].labRange];
      expect(Object.fromEntries(["glucose", "fasting-glucose", "total-cholesterol", "ldl-c", "vitamin-d"].map((key) => [key, shown(key)]))).toEqual({
        glucose: ["normal", murph(70, 100, "mg/dL")],
        "fasting-glucose": ["normal", murph(70, 100, "mg/dL")],
        "total-cholesterol": ["normal", murph(null, 200, "mg/dL")],
        "ldl-c": ["normal", murph(null, 100, "mg/dL")],
        "vitamin-d": ["normal", murph(50, 125, "nmol/L")],
      });
      // Urine results a report filed under the blood tests, in a unit and at a level blood can have.
      const urine = views(await labReports([[today, "blood_and_urine", [
        { analyte: "Sodium, urine", biomarkerSlug: "sodium", unit: "mmol/L", value: 120, referenceRange: { low: 40, high: 220 } },
        { analyte: "Calcium, Random Urine", biomarkerSlug: "calcium", unit: "mg/dL", value: 14 },
        { analyte: "Mercury, urine", biomarkerSlug: "mercury", unit: "mcg/L", value: 14, referenceRange: { text: "<20" } },
      ]]])).markers;
      expect(Object.fromEntries(Object.entries(urine).map(([key, m]) => [key, [m.flag, m.labRange]]))).toEqual({
        sodium: ["normal", { low: 40, high: 220, unit: "mmol/L" }],
        calcium: [null, null],
        mercury: ["normal", { low: null, high: 20, unit: "µg/L" }],
      });
    });

    it("reads a value it works out against that range, on the latest report of the test", () => {
      const earlier = offset(today, -90);
      // An earlier report printed non-HDL with its lab's looser range. Today's holds only the parts: 195 - 60 = 135.
      const { input, markers, you } = views([
        lab("non-hdl-cholesterol", 118, "mg/dL", { referenceRange: { high: 159 }, date: earlier, observedAt: earlier + "T09:00:00Z", drawId: "draw-earlier" }),
        lab("total-cholesterol", 195, "mg/dL"), lab("hdl-c", 60, "mg/dL"),
      ]);
      expect(input.evidence.row_ranges).toEqual({ egfr: [], homa_ir: [], non_hdl: [[earlier, null, 130, true]] });
      expect(markers["non-hdl-cholesterol"]).toMatchObject({ value: 135, workedOut: true, flag: "high", labRange: murph(null, 130, "mg/dL") });
      expect(you.factors.find((f) => f.markerKey === "non-hdl-cholesterol")).toMatchObject({ value: "135", labFlag: "high", list: "needsWork" });
    });

    it("reaches the page in the unit its range is in", () => {
      const tests: [string, number, string, Partial<Row>?][] = [
        ["glucose", 90, "mg/dL", { fastingStatus: "fasting" }], ["hba1c", 5.2, "%", { normalizedUnit: "percent" }],
        ["total-cholesterol", 180, "mg/dL"], ["ldl-c", 90, "mg/dL"], ["ldl-calculated", 90, "mg/dL"], ["hdl-c", 55, "mg/dL"],
        ["triglycerides", 100, "mg/dL", { fastingStatus: "non_fasting" }], ["non-hdl-cholesterol", 120, "mg/dL"],
        ["apob", 80, "mg/dL"], ["lipoprotein-a", 30, "nmol/L"], ["hs-crp", 1, "mg/L", { analyte: "hs-CRP" }],
        ["egfr", 85, "mL/min/1.73m^2"], ["vitamin-d", 35, "ng/mL"], ["lead", 1, "mcg/dL"], ["mercury", 3, "mcg/L"],
        ["hemoglobin", 14.5, "g/dL"], ["ferritin", 90, "ng/mL"], ["sodium", 140, "mmol/L"], ["calcium", 9.5, "mg/dL"],
        ["total-testosterone", 500, "ng/dL"], ["potassium", 4.2, "mmol/L"], ["chloride", 102, "mmol/L"],
        ["carbon-dioxide", 24, "mmol/L"], ["phosphate", 3.5, "mg/dL"], ["total-bilirubin", 0.8, "mg/dL"],
        ["red-blood-cell-count", 4.9, "10^6/uL"], ["mean-corpuscular-volume", 90, "fL"],
        ["red-cell-distribution-width", 13, "%", { normalizedUnit: "percent" }],
        ["mean-corpuscular-hemoglobin-concentration", 33.5, "g/dL"], ["total-iron-binding-capacity", 320, "mcg/dL"],
        ["thyroid-stimulating-hormone", 2, "mIU/L"], ["free-t4", 1.2, "ng/dL"], ["psa-total", 1.1, "ng/mL"],
      ];
      const { input } = views(tests.map(([key, value, unit, extra]) => lab(key, value, unit, extra)));
      const read = Object.fromEntries(input.markers.map((m) => [m.key, [m.flag, m.rangeSource]]));
      expect(read).toEqual(Object.fromEntries(tests.map(([key]) => [key, ["normal", "murph"]])));
    });
  });
  it("still reads a cached view from before markers carried their flag and range", () => {
    const { markers, ...views } = buildViews(read(replica()));
    const before = structuredClone(markers) as Record<string, Partial<(typeof markers)[string]>>;
    for (const marker of Object.values(before)) {
      delete marker.flag;
      delete marker.labRange;
    }
    const parsed = bundleSchema.parse({ ...views, markers: before });
    expect(Object.values(parsed.markers).every((m) => m.flag === null && m.labRange === null)).toBe(true);
  });
  it("keeps the reported cell-free lab result while deriving the age marker from a compatible draw", () => {
    const r = replica();
    const key = "red-cell-distribution-width";
    const row: BrowserVaultReplica["labResultRows"][number] = {
      rowSchema: "murph.browser-vault.lab-result-row.v1", id: "red-cell-latest", date: today,
      observedAt: today + "T08:30:00Z", metricKey: key, biomarkerKey: null, analyte: "RDW",
      sourceLabel: null, labName: null, textValue: null, comparator: null, drawId: "latest",
      fastingStatus: "unknown", parentResultStatus: "normal", referenceRange: null, flag: null,
      unit: "%", value: 19, normalizedUnit: "percent", normalizedValue: 19, specimenKind: "serum",
    };
    r.labResultRows = [
      { ...row, id: "red-cell-prior", drawId: "prior", date: offset(today, -2),
        observedAt: offset(today, -2) + "T10:00:00Z", value: 14, normalizedValue: 14, specimenKind: null },
      row,
    ];
    for (const specimenKind of ["plasma", "serum"] as const) {
      row.specimenKind = specimenKind;
      const input = read(r);
      expect(score(input.evidence, today)?.rows.rdw?.value).toBe(14);
      expect(buildViews(input).markers[key]?.value).toBe(14);
      expect(createBrowserVaultQueryClient(structuredClone(r)).labResults.list({ metricKey: key })).toContainEqual(
        expect.objectContaining({ value: 19, unit: "%", specimenKind }),
      );
    }
  });
  it("derives insulin resistance only from explicitly fasting results with the same draw", () => {
    const r = replica();
    const base = {
      rowSchema: "murph.browser-vault.lab-result-row.v1" as const,
      date: today,
      observedAt: today + "T12:00:00Z",
      biomarkerKey: null,
      analyte: "Synthetic marker",
      sourceLabel: null,
      labName: null,
      textValue: null,
      comparator: null,
      drawId: "same",
      fastingStatus: "fasting" as const,
      parentResultStatus: "normal" as const,
      specimenKind: null,
      referenceRange: null,
      flag: null,
    };
    r.labResultRows = [
      {
        ...base,
        id: "test-glucose",
        metricKey: "glucose",
        value: 100,
        unit: "mg/dL",
        normalizedValue: 100,
        normalizedUnit: "mg/dL",
      },
      {
        ...base,
        id: "test-insulin",
        metricKey: "insulin",
        value: 12,
        unit: "mIU/L",
        normalizedValue: 12,
        normalizedUnit: "mIU/L",
      },
    ];
    const factors = () => score(read(r).evidence, today)?.rows;
    expect(factors()?.homa_ir?.value).toBeCloseTo(1200 / 405);
    r.labResultRows[1].drawId = "different";
    expect(factors()?.homa_ir).toBeUndefined();
    r.labResultRows[1].drawId = "same";
    r.labResultRows[0].fastingStatus = "unknown";
    expect(factors()?.homa_ir).toBeUndefined();
  });
  it.each(["short_sleep", "tentative"])("counts only completed nights when a third is %s", (flag) => {
    const r = addPulse(replica());
    r.metricRows = r.metricRows.filter(
      (row) => row.metricKey !== "total-sleep-minutes" || row.date >= offset(today, -2),
    );
    const third = r.metricRows.find((row) => row.date === today && row.metricKey === "total-sleep-minutes")!;
    third.context = flag === "tentative" ? { sleepState: flag } : { sleepType: flag };
    expect(read(r).evidence.sleep_sessions).toHaveLength(2);
    expect(buildViews(read(r)).you.factors.map((f) => f.key)).not.toContain("sleepTime");
    third.context = { sleepType: "main_sleep" };
    expect(buildViews(read(r)).you.factors.map((f) => f.key)).toContain("sleepTime");
  });
  it("keeps the headline through four missing wear days and replays a late reading on its release day", () => {
    const r = addPulse(replica());
    for (const row of r.metricRows) row.value = row.metricKey === "total-sleep-minutes" ? 318 : 83;
    const before = buildViews(read(r)).you.age!;
    const last = offset(today, -4);
    const late = r.metricRows.find(
      (row) => row.date === offset(today, -2) && row.metricKey === "resting-heart-rate",
    )!;
    r.metricRows = r.metricRows.filter((row) => row.date <= last);
    const gap = read(r);
    expect(gap.evidence.daily?.every((row) => String(row.date) <= last)).toBe(true);
    expect(gap.evidence.sleep_sessions?.every((row) => String(row.date) <= last)).toBe(true);
    const after = buildViews(gap).you.age!;
    expect(after.value).toBe(before.value);
    expect(after.high - after.low).toBeGreaterThan(before.high - before.low);
    r.metricRows.push({ ...late, value: 57, context: { recordedAt: clock.toISOString() } });
    const filled = read(r);
    expect(filled.evidence.daily).toContainEqual(
      expect.objectContaining({ date: late.date, reported_at: today, rhr: 57 }),
    );
    const yesterday = offset(today, -1);
    expect(score(filled.evidence, yesterday)).toEqual(score(gap.evidence, yesterday));
    expect(score(filled.evidence, today)?.rows.pulse.wear_age_days).toBe(2);
    expect(buildViews(filled).week?.saved).toBe(0);
  });
  it("keeps late pulse backfill out of the saved-days comparison", () => {
    const r = addPulse(replica());
    const base = r.metricRows.find((row) => row.metricKey === "resting-heart-rate")!;
    const pulse = Array.from({ length: 60 }, (_, i) => ({
      ...base,
      date: offset(today, -i),
      id: "pulse-day-" + i,
      value: i < 7 ? 52 : 73,
    }));
    r.metricRows = [...r.metricRows.filter((row) => row.metricKey !== base.metricKey), ...pulse];
    expect(buildViews(read(r)).week!.saved).toBeGreaterThan(0);
    for (const row of pulse.slice(0, 7)) row.context = { recordedAt: clock.toISOString() };
    const projected = read(r);
    expect(projected.evidence.daily?.find((row) => row.date === offset(today, -3))?.reported_at).toBe(today);
    expect(buildViews(projected).week!.saved).toBe(0);
  });
  it("uses only complete workout windows across weekly publications", () => {
    const snapshots = [0, 7].map((delta) => {
      const date = offset(today, delta);
      const at = new Date(date + "T16:00:00Z");
      const r = replica();
      r.generatedAt = at.toISOString();
      const persistent = offset(today, -130);
      r.labResultRows = [rdwDraw(persistent)];
      r.metricRows = [];
      r.activitySessions = Array.from({ length: 63 }, (_, i) => ({
        type: "run",
        minutes: 24,
        date: offset(date, -i),
      }));
      const result = buildViews(
        projectYouInputs(createBrowserVaultQueryClient(r), at, new Date("2030-01-01")),
      );
      expect(result.age?.history[0].date).toBe(offset(date, -35));
      expect(result.you.factors.some((f) => f.key === "aerobic")).toBe(true);
      return result.age!.history;
    });
    for (const point of snapshots[1].filter((p) => p.date <= today)) {
      expect(snapshots[0].find((p) => p.date === point.date)).toEqual(point);
    }
  });
  it.each([
    [39, null],
    [40, null],
    [59, null],
    [60, "Top 40%"],
  ] as const)("bands favorable percentiles at %i", (percentile, label) => {
    expect(favorableRank("grip", percentile)?.label ?? null).toBe(label);
    expect(favorableRank("ldl_c", 100 - percentile)?.label ?? null).toBe(label);
    expect(favorableRank("sleep", percentile)).toBeNull();
  });
  it("distinguishes a failed read, stale measurements and a readable empty panel", () => {
    const r = replica();
    expect(() => read({ ...r, demographics: undefined })).toThrow();
    const missing = read({ ...r, metricRows: [] });
    expect(buildViews(missing).you).toMatchObject({ state: "building" });
    expect(buildViews(missing).you.age).toBeUndefined();
    const old = read({ ...r, metricRows: r.metricRows.map(row => ({ ...row, date: offset(row.date, -18) })) });
    expect(buildViews(old).you).toMatchObject({ state: "building", building: { have: 0 } });
    const partial = read({ ...r, metricRows: r.metricRows.slice(0, 2) });
    expect(buildViews(partial).you.building).toEqual({ have: 2, need: 3, text: "Wear your band for 1 more night." });
  });
  it("withholds a precise headline for unsupported profiles", () => {
    const input = read(replica());
    for (const [profile, text] of [
      [{ age: 18, sex: "male" }, "Murph works out ages 20 to 80"],
      [{ age: 50, sex: "unknown" }, "Add your sex in About you to see your age"],
      [{ age: 50, sex: "female", pregnant: true }, "Paused while you're pregnant"],
      [{ age: 50, sex: "female", delivery_date: offset(today, -11) }, "Paused for now after having a baby"],
    ] as const) {
      const view = buildViews({ ...input, evidence: { ...input.evidence, profile } }).you;
      expect(view).toMatchObject({ state: "paused", paused: { text } });
      expect(view.age).toBeUndefined();
    }
  });
});

describe("canonical check-in and sleep timing projections", () => {
  it("dates lifting answers and applies a replacement only on its receipt day", () => {
    const r = replica();
    const earlier = offset(today, -8);
    putAnswer(r, "lifting_frequency", "Once or twice a week", earlier);
    putAnswer(r, "lifting_frequency", "Never", offset(today, -2));
    r.entities.at(-1)!.occurredAt = today + "T14:00:00Z";
    const input = read(r);
    expect(input.evidence.checkins).toContainEqual(expect.objectContaining({
      topic: "lifting_frequency", date: earlier, superseded_on: today, answer: "1–2/week",
    }));
    expect(input.evidence.checkins).toContainEqual(expect.objectContaining({
      topic: "lifting_frequency", date: offset(today, -2), reported_at: today, received_at: today,
      revision: Date.parse(today + "T14:00:00Z"), answer: "never",
    }));
    expect(score(input.evidence, offset(today, -1))?.rows.lifting?.lifting_category).toBe("1–2/week");
    expect(score(input.evidence, today)?.rows.lifting?.years).toBe(0);
  });

  it("reads the versioned response inside a checked assessment and suppresses an answered WHOOP prompt", () => {
    const r = replica();
    r.metricRows = r.metricRows.map((row) => ({ ...row, sourceLabel: "WHOOP" }));
    Object.assign(r, { sleepTiming: [] });
    expect(buildViews(read(structuredClone(r))).you.questions.map((q) => q.key)).toEqual(["whoopZones"]);
    r.entities.push({
      id: "synthetic-assessment",
      family: "assessment",
      kind: "assessment",
      recordClass: "ledger",
      date: offset(today, 1),
      occurredAt: offset(today, 1) + "T02:00:00Z",
      attributes: {
        checkIn: {
          date: today,
          response: {
            instrument: "you-answer",
            instrumentVersion: 1,
            answer: { key: "whoopZones", value: "notSure" },
          },
        },
      },
      tags: [],
      lookupIds: [],
      links: [],
      title: null,
      bodyPreview: null,
      stream: null,
      status: null,
      experimentSlug: null,
    });
    const input = read(r);
    expect(input.evidence.checkins?.[0]).toMatchObject({ whoop_standard_zones: null });
    expect(buildViews(input).you.questions).toEqual([]);
  });
  it("replays corrections at their reporting day and remembers even an old or unsure answer", () => {
    const r = addPulse(replica());
    Object.assign(r, { generation: 21, sleepTiming: [] });
    r.demographics = { ...r.demographics!, biologicalSex: "female" };
    expect(buildViews(read(r)).you).toMatchObject({ state: "ready", questions: [{ key: "ageEligibility" }] });
    for (const status of ["pregnant", "postpartum"]) {
      putAnswer(r, "ageEligibility", status, offset(today, -2), 12);
      expect(buildViews(read(structuredClone(r))).you).toMatchObject({ state: "paused" });
      putAnswer(r, "ageEligibility", "neither", offset(today, -1), 13);
      expect(buildViews(read(r)).you.state).toBe("ready");
      r.entities = [];
    }
    r.demographics = { ...r.demographics!, biologicalSex: "male" };
    const yesterday = offset(today, -1);
    expect(buildViews(read(structuredClone(r))).you.questions[0]?.key).toBe("smoking");
    putAnswer(r, "smoking", "former", offset(today, -400), 12);
    expect(buildViews(read(structuredClone(r))).you.questions[0]?.key).toBe("quitDate");
    putAnswer(r, "quitDate", "2020-01-01", yesterday, 12);
    putAnswer(r, "diabetes", "yes", yesterday, 12);
    putAnswer(r, "seriousDisease", "no", yesterday, 12);
    putAnswer(r, "selfRatedHealth", "veryGood", yesterday, 12);
    putAnswer(r, "alcoholDrinksPerWeek", 3.5, yesterday, 12);
    putAnswer(r, "diabetes", "no", today, 13);
    putAnswer(r, "diabetes", "unsure", today, 14);
    const input = read(r);
    expect(score(input.evidence, yesterday)?.rows).toMatchObject({
      diabetes: { value: 1 },
      disease: { value: 0 },
      health: { value: 2 },
      alcohol: { value: 7 },
    });
    expect(score(input.evidence, today)?.rows.diabetes).toBeUndefined();
    expect(dailyQuestions(input, {}).questions).toEqual([]);
    Object.assign(r, { generation: 22 });
    putAnswer(r, "coffee_cups", "Three", yesterday, 12);
    putAnswer(r, "coffee_cups", "I'm not sure", today, 13);
    const correctedHabit = read(r).evidence;
    expect(score(correctedHabit, yesterday)?.rows.coffee_cups?.value).toBe(3);
    expect(score(correctedHabit, today)?.rows.coffee_cups).toBeUndefined();
    expect(correctedHabit.checkins?.find(row => row.answerKey === "coffee_cups" && row.date === today))
      .toMatchObject({ superseded_on: offset(today, 91) });
    const corrected = structuredClone(r);
    const source = corrected.entities.find((e) => e.attributes.checkIn && e.id === "fixture-0")!;
    for (const [status, date] of [
      ["current", yesterday],
      ["former", today],
    ]) {
      corrected.entities.push({
        ...source,
        id: "smoking-" + status,
        date,
        occurredAt: date + "T16:00:00Z",
        attributes: {
          checkIn: {
            date,
            response: {
              instrumentVersion: 1,
              instrument: "you-answer",
              answer: { key: "smoking", value: status },
            },
          },
        },
      });
    }
    expect(score(read(corrected).evidence, today)?.rows.smoking).not.toHaveProperty("quit");
  });
  it("scores a submitted floor rise against the current panel and reproduces it after publication", () => {
    const person = addPulse(replica());
    person.demographics = { ...person.demographics!, birthYear: 1967 };
    const input = read(person);
    const session = {
      instrument: "combine",
      instrumentVersion: 1,
      date: today,
      tests: [{ key: "sitting_rising", value: 4 }],
    } as const;
    const submitted = { ...session, tests: [...session.tests] };
    const years = combineAgeEffect(input, "session", submitted);
    expect(years).toEqual(expect.any(Number));
    expect(years).not.toBe(0);
    input.evidence.fitness_tests = [
      {
        session_id: "session",
        date: today,
        test: "sit_and_rise",
        verified: "self",
        unit: "points",
        value: 4,
        protocol: "murph-combine-v1",
      },
    ];
    expect(combineAgeEffect(input, "session", submitted)).toBe(years);
    expect(
      combineAgeEffect(input, "session", { ...submitted, tests: [{ key: "pullups_max", value: 6 }] }),
    ).toBeUndefined();
  });
  it("counts confirmed high-zone workout minutes from the canonical import through the private view", async () => {
    const vaultRoot=await mkdtemp(join(tmpdir(),"synthetic-zone-dose-"));
    try {
      await initializeVault({vaultRoot,timezone:"America/New_York",createdAt:offset(today,-60)+"T14:00:00Z"});
      const confirmation=offset(today,-47)+"T15:00:00Z";
      await saveMemberCheckIn(vaultRoot,{kind:"assessment.respond",version:1,response:{
        instrument:"you-answer",instrumentVersion:1,answer:{key:"whoopZones",value:"yes"},
      }},{actionId:randomUUID(),requestedAt:confirmation});
      const workouts=Array.from({length:16},(_,i)=>{
        const date=offset(today,-45+3*i);
        return {id:"synthetic-ride-"+i,sport_name:"cycling",start:date+"T15:00:00Z",end:date+"T15:40:00Z",
          updated_at:date+"T16:00:00Z",score_state:"SCORED",score:{zone_durations:{
            zone_zero_milli:0,zone_one_milli:180000,zone_two_milli:420000,zone_three_milli:300000,
            zone_four_milli:900000,zone_five_milli:600000,
          }}};
      });
      await importDeviceProviderSnapshot({provider:"whoop",vaultRoot,snapshot:{workouts,importedAt:clock.toISOString()}},{corePort});
      const vault=await readVault(vaultRoot);
      const publication=await createBrowserVaultReplica({vault,generatedAt:clock.toISOString(),sourceBundleHash:"e".repeat(64),
        demographics:replica().demographics,metricPoints:buildMetricProjection(vault).metricPoints});
      expect(publication.detailedWorkouts?.[0]?.zones).toMatchObject({provider:"whoop",first:0,minutes:[0,3,7,5,15,10]});
      const input=read(publication);
      expect(score(input.evidence,today)?.rows.zone_intensity?.vigorous_min_day).toBeGreaterThan(0);
      expect(buildViews(input).you.factors).toContainEqual(expect.objectContaining({key:"zone_intensity",label:"Workout intensity"}));
      for (const session of publication.detailedWorkouts ?? []) delete session.zones;
      expect(score(read(publication).evidence,today)?.rows.zone_intensity).toBeUndefined();
    } finally { await rm(vaultRoot,{recursive:true,force:true}); }
  },60_000);
  it.each([1, 2])("ignores Oura non-wear rows with matching device metadata at revision %i", revision => {
    const r = replica();
    const base = { ...r.metricRows[0]!, date: offset(today, -3), sourceLabel: "Oura" };
    const context = { measurementMethodKey: "oura_daily_activity", deviceId: "ring-elm", revision: 1 };
    const steps = { ...base, id: "steps", metricKey: "steps", value: 3120, unit: "count", context };
    r.metricRows = [steps, { ...base, id: "duration", metricKey: "non-wear-minutes", value: 42,
      unit: "minutes", context: { ...context, revision } }];
    const evidence = read(r).evidence;
    expect(evidence.daily).toContainEqual(expect.objectContaining({ steps: 3120, source: "oura" }));
    expect(evidence.wear_days).toEqual([]);
  });

  it("binds Time totals to selected device records and the confirmed main sleep session", () => {
    const r = replica();
    const endAt = today + "T12:00:00Z", startAt = today + "T03:40:00Z";
    const context = { contributingRecordIds: ["session-synthetic"], conflictingProviders: [],
      sourceFamily: "event", sourceKind: "sleep_session", sleepType: "main_sleep", sleepState: "confirmed" };
    const sleep = { ...r.metricRows[0]!, sourceKind: "sleep-summary", context };
    const steps = { ...sleep, id: "steps-day", sourceKind: "activity-summary", metricKey: "steps", value: 7811, unit: "count",
      context: { ...context, sourceKind: "observation:steps", stepCountAt: endAt } };
    r.metricRows = [sleep, steps];
    r.sleepTiming = [{ date: today, timeZone: "UTC", startAt, endAt }];
    r.sleepTimingProviders = { [today]: "garmin" };
    r.entities = [{ id: "session-synthetic", family: "event", kind: "sleep_session", date: today, occurredAt: startAt,
      attributes: {}, recordClass: "ledger",
      bodyPreview: null, experimentSlug: null, links: [], lookupIds: [], status: null, stream: null, tags: [], title: null }];
    const evidence = () => read(r).evidence;
    expect(evidence().daily).toContainEqual(expect.objectContaining({ timeSummary: true, timeSourceId: "steps-day", timeCountAt: endAt }));
    expect(evidence().sleep_sessions).toContainEqual(expect.objectContaining({ timeSummary: true, timeSourceId: sleep.id }));
    sleep.context.contributingRecordIds = ["other-session"];
    steps.context.sourceKind = "activity_session";
    expect(evidence().daily?.some(row => row.timeSummary)).toBe(false);
    expect(evidence().sleep_sessions?.some(row => row.timeSummary)).toBe(false);
  });
  it("keeps wear unknown when step metadata claims a duration without a measured source", () => {
    const r = replica();
    const steps = { ...r.metricRows[0]!, metricKey: "steps", value: 4310, unit: "count", sourceLabel: "Manual" };
    for (const metadata of [{ wornMinutes: 1100, wearComplete: true },
      { qualifiers: { worn_min: 1100, wear_complete: true } }]) {
      r.metricRows = [{ ...steps, context: { ...metadata, provider: "oura" } }];
      const evidence = read(r).evidence;
      expect(evidence.wear_days).toEqual([]);
      for (const day of evidence.daily ?? []) {
        expect(day.worn_min).toBeUndefined();
        expect(day.wear_complete).toBeUndefined();
      }
    }
  });

  it("retains direct and Junction Oura steps through publication with unknown wear", async () => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "oura-steps-"));
    try {
      await initializeVault({ vaultRoot, timezone: "UTC", createdAt: clock.toISOString() });
      const directDay = offset(today, -12), hostedDay = offset(today, -9);
      await importDeviceProviderSnapshot({
        provider: "oura", vaultRoot, connectionId: "ring-link",
        snapshot: { importedAt: clock.toISOString(), dailyActivity: [{
          id: "direct-activity", day: directDay, timestamp: directDay + "T15:00:00Z",
          steps: 4870, non_wear_time: 2100,
        }] },
      }, { corePort });
      await importDeviceProviderSnapshot({
        provider: "junction", vaultRoot, snapshot: {
          importedAt: clock.toISOString(), summaries: { activity: [{
            id: "hosted-activity", date: hostedDay, source: { provider: "oura", type: "ring" }, steps: 5280,
          }] },
        },
      }, { corePort });
      const publication = await createBrowserVaultReplica({
        ...await readBrowserVaultReplicaSource(vaultRoot), generatedAt: clock.toISOString(),
        sourceBundleHash: "c".repeat(64), demographics: replica().demographics,
      });
      expect(publication.metricRows).toContainEqual(expect.objectContaining({
        date: directDay, metricKey: "non-wear-minutes", value: 35,
      }));
      const evidence = read(publication).evidence;
      for (const [date, steps] of [[directDay, 4870], [hostedDay, 5280]]) {
        expect(evidence.daily).toContainEqual(expect.objectContaining({ date, steps, source: "oura" }));
      }
      expect(evidence.wear_days).toEqual([]);
    } finally {
      await rm(vaultRoot, { recursive: true, force: true });
    }
  });

  it.each(["home", "clinic"] as const)("scores a canonical %s series after publication", async (setting) => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "synthetic-pressure-"));
    try {
      await initializeVault({ vaultRoot, timezone: "America/New_York", createdAt: clock.toISOString() });
      const times = setting === "home" ? ["07:00", "07:03", "19:00", "19:03"] : ["09:10", "09:12"];
      const days = setting === "home" ? 3 : 2;
      for (let i = 0; i < days; i++)
        for (const time of times) {
          const takenAt = new Date(offset(today, -i) + "T" + time + ":00-05:00").toISOString();
          expect(
            await saveMemberCheckIn(
              vaultRoot,
              {
                kind: "measurement.blood-pressure",
                version: 1,
                setting,
                systolic: 128,
                diastolic: 78,
                takenAt,
              },
              { actionId: randomUUID(), requestedAt: takenAt },
            ),
          ).toBe("applied");
        }
      const vault = await readVault(vaultRoot);
      const publication = await createBrowserVaultReplica({
        vault,
        generatedAt: clock.toISOString(),
        sourceBundleHash: "b".repeat(64),
        demographics: replica().demographics,
        metricPoints: buildMetricProjection(vault).metricPoints,
      });
      const input = read(publication);
      expect(input.evidence.bp).toHaveLength(days * times.length);
      expect(score(input.evidence, today)?.rows.sbp).toMatchObject({
        value: 128,
        quality: setting === "home" ? 0.75 : 1,
      });
      expect(buildViews(input).you.factors.map((f) => f.key)).toContain("bloodPressure");
    } finally {
      await rm(vaultRoot, { recursive: true, force: true });
    }
  });
  it.each(["systolic", "diastolic", "both"])("honors a partial %s cuff component when scoring published clinic readings", (component) => {
    const publication = replica();
    const base = publication.metricRows[0]!;
    const clinicRows = [120, 165, 140].flatMap((pressure, index) => {
      const date = offset(today, index - 2);
      return ["08:00", "08:03"].flatMap((time) =>
        ["systolic", "diastolic"].map((side): BrowserVaultMetricRow => {
          const id = `synthetic-cuff-${index}-${time}`;
          const partial = index === 1 && time === "08:03" && (component === "both" || component === side);
          return { ...base, date, id: `${id}-${side}`, metricKey: side + "-blood-pressure", observedAt: date + "T" + time + ":00Z",
            sourceKind: "measurement", recordIds: [id], sourceLabel: "Manual", unit: "mmHg", value: side === "systolic" ? pressure : 75,
            context: { qualifiers: { setting: "clinic", ...(partial && { partial: true }) } } };
        }),
      );
    });
    const pressure = (rows: BrowserVaultMetricRow[]) => {
      const evidence = read({ ...publication, metricRows: [...publication.metricRows, ...rows] }).evidence;
      return score(evidence, today)?.rows.sbp?.value;
    };
    const available = clinicRows.filter((r) => r.date !== offset(today, -1));
    expect(pressure(available)).toBe(130);
    expect(pressure(clinicRows)).toBe(130);
    expect(pressure([...clinicRows].reverse())).toBe(130);
    expect(pressure(clinicRows.filter((r) => r.date !== today))).toBeUndefined();
    for (const partial of [false, "unknown"]) {
      const complete = clinicRows.map((r) => ({ ...r, context: { qualifiers: { setting: "clinic", partial } } }));
      expect(pressure(complete)).toBeCloseTo((120 + 165 + 140) / 3);
    }
  });
  it("retains an unverified pressure pair without marking an age event or counting a factor", () => {
    const r = addPulse(replica());
    const upper = {
      ...r.metricRows[0]!,
      id: "synthetic-upper",
      metricKey: "systolic-blood-pressure",
      value: 124,
      unit: "mmHg",
      sourceKind: "measurement" as const,
      recordIds: ["synthetic-event"],
    };
    const lower = { ...upper, id: "synthetic-lower", metricKey: "diastolic-blood-pressure", value: 76 };
    r.metricRows.push(upper, lower);
    const input = read(r);
    expect(input.evidence.bp).toMatchObject([{ systolic: 124, diastolic: 76, validated: undefined }]);
    const bundle = buildViews(input);
    expect(bundle.age?.events).toEqual([]);
    expect(bundle.you.factors.some((f) => f.key === "bloodPressure")).toBe(false);
    const split = r.metricRows.map((row) =>
      row.id === lower.id ? { ...row, recordIds: ["other-synthetic-event"] } : row,
    );
    expect(read({ ...r, metricRows: split }).evidence.bp).toEqual([]);
  });
  it("counts bedtimes on both sides of midnight for weekly goals", () => {
    const r = replica();
    const timing = Array.from({ length: 14 }, (_, i) => {
      const date = offset(today, -i);
      return {
        date,
        timeZone: "America/New_York",
        startAt: date + (i % 2 ? "T04:50:00Z" : "T05:15:00Z"),
        endAt: date + "T12:15:00Z",
      };
    });
    Object.assign(r, { sleepTiming: timing });
    const input = read(r);
    // Weekly goals count bedtimes in minutes after noon: 11:50 pm and 12:15 am stay in order.
    const nights = buildViews(input).commitments!.bedtime.filter((v) => v !== null);
    expect(new Set(nights)).toEqual(new Set([710, 735]));
    expect(nights).toHaveLength(14);
    expect(buildViews(input).you.factors.some((f) => f.key === "bedtime")).toBe(false);
    Object.assign(r, { sleepTimingProviders: Object.fromEntries(timing.map((t) => [t.date, "garmin"])) });
    expect(buildViews(read(r)).you.factors).toContainEqual(
      expect.objectContaining({ key: "bedtime", label: "Bedtime regularity" }),
    );
  });
});

describe("private age views", () => {
  it("marks a reference week partial even with daily phone samples", () => {
    const r = replica();
    r.metricRows = r.metricRows.map((row) => ({
      ...row,
      metricKey: "steps",
      value: 9300,
      unit: "count",
      sourceLabel: "iPhone",
    }));
    const views = buildViews(read(r));
    expect(views.you).toMatchObject({
      state: "building",
      week: { daysAged: 7, partial: true, basis: "referenceOnly" },
    });
    expect(views.week).toMatchObject({ daysAged: 7, helped: [], cost: [] });
    expect(views.you.notCounted.map(tile => tile.action)).toEqual(["combine", "bloodWork", "connectWearable"]);
    expect(views.you.notCounted.filter(tile => tile.primary)).toEqual([views.you.notCounted[0]]);
  });
  it("keeps a connected device out of the action list even with just one context-only sample", () => {
    const r = replica();
    r.metricRows = [{ ...r.metricRows[0], metricKey: "hrv-rmssd", value: 38, unit: "ms" }];
    const view = buildViews(read(r)).you;
    expect(view.factors).toEqual([]);
    expect(view.notCounted.map(tile => tile.action)).not.toContain("connectWearable");
  });
  it("features each side independently and retains the full blood panel in detail", () => {
    const input = read(replica());
    const panel = { albumin: 4.5, rdw: 13, wbc: 6, ggt: 20, alp: 80, sodium: 140, potassium: 4 };
    input.evidence.labs = Object.entries(panel).map(([marker, value]) => ({
      date: today, marker, value, unit: model.labs[marker as keyof typeof panel][1],
    }));
    const { you, blood } = buildViews(input);
    expect(blood.factors).toHaveLength(Object.keys(panel).length);
    expect(you.factors.map(f => Math.abs(f.years))).toEqual(you.factors.map(f => Math.abs(f.years)).sort((a, b) => b - a));
    for (const side of [you.factors.filter(f => f.years > 0), you.factors.filter(f => f.years < 0)]) {
      expect(side.filter(f => f.featured)).toEqual(side.slice(0, 3));
    }
    expect(blood.factors).toEqual(you.factors.filter(f => f.group === "blood"));
  });
  it("has a display label for every frozen factor and marker", () => {
    const keys = new Set([...Object.keys(model.display), ...Object.keys(model.coef), ...model.optional,
      ...Object.keys(model.labs), ...model.feeds.known_markers, ...Object.keys(model.bridges.markers)]);
    for (const key of keys) expect(youLabel(key), key).toMatch(/^[A-Z][^_]+$/);
    expect(["alp", "ast", "rdw", "egfr", "hs-crp", "hba1c"].map(youLabel)).toEqual([
      "Alkaline phosphatase", "Liver enzyme AST", "Red cell size range", "Kidney filtration", "Inflammation", "Blood sugar (A1c)",
    ]);
  });
  it("withholds a single wearable comparison and a birth-year eligibility boundary", () => {
    const sparse = buildViews(read(replica()));
    expect(sparse.you).toMatchObject({
      state: "building",
      building: { have: 1, need: 2, text: expect.stringContaining("one more type") },
    });
    const boundary = addPulse(replica());
    boundary.demographics = { ...boundary.demographics!, birthYear: 2012 };
    const views = buildViews(read(boundary));
    expect(views.you).toMatchObject({
      state: "building",
      building: { text: expect.stringContaining("date of birth") },
    });
    expect(views.you.age).toBeUndefined();
  });
  it("withholds daily habits and their factors when the birth year straddles 20", () => {
    const r = replica();
    Object.assign(r, { generation: 22, sleepTiming: [] });
    r.demographics = { ...r.demographics!, birthYear: 2012 };
    const at = new Date("2032-09-14T17:00:00Z");
    const yesterday = "2032-09-13";
    putAnswer(r, "swim_participation", "Yes", yesterday);
    putAnswer(r, "smoking", "never", yesterday);
    putAnswer(r, "diabetes", "no", yesterday);
    putAnswer(r, "seriousDisease", "no", yesterday);
    putAnswer(r, "selfRatedHealth", "good", yesterday);
    const typed = buildViews(read(r, at));
    expect(typed.you.questions.map(q => q.key)).toEqual(["alcoholDrinksPerWeek"]);
    expect(typed.optionQuestions).toEqual([]);
    putAnswer(r, "alcoholDrinksPerWeek", 2, yesterday);
    const boundary = buildViews(read(r, at));
    expect(boundary.you.building?.text).toContain("date of birth");
    expect(boundary.lifestyle).toBeNull();
    expect(boundary.you.questions).toEqual([]);
    expect(boundary.you.factors.map(f => f.key)).not.toContain("swim_participation");
    expect(boundary.you.factors.map(f => f.key)).toContain("smoking");

    r.demographics.birthYear = 2011;
    const eligible = buildViews(read(r, at));
    expect(eligible.you.questions.map(q => q.key)).toEqual(["usual_pace"]);
    expect(eligible.you.factors.map(f => f.key)).toContain("swim_participation");
  });
  it("offers the first eligible habit, respects skips and retains the earlier replica contract", () => {
    const input = read(replica());
    input.hasAnswerProjection = false;
    input.evidence.profile = { age: 25, sex: "male" };
    expect(dailyQuestions(input, {}).questions).toEqual([]);
    input.hasHabitQuestions = true;
    expect(dailyQuestions(input, {}).questions.map(q => q.key)).toEqual(["usual_pace"]);
    input.evidence.checkins = [{ date: offset(today, -1), answerKey: "usual_pace" }];
    input.answers = new Map([["usual_pace", { value: "Average", expired: true }]]);
    expect(dailyQuestions(input, {}).questions.map(q => q.key)).toEqual(["usual_pace"]);
    input.answers = new Map([["usual_pace", { value: "Average", expired: false }]]);
    expect(dailyQuestions(input, {}).questions.map(q => q.key)).toEqual(["coffee_cups"]);
    input.evidence.checkins.push({ date: today, reported_at: today, answerKey: "coffee_cups" });
    expect(dailyQuestions(input, {}).questions).toEqual([]);
  });
  it("offers daily prompts within their scoring age and sex windows", () => {
    const input = read(replica());
    input.hasAnswerProjection = false;
    input.hasHabitQuestions = true;
    input.evidence.profile = { age: 59 };
    const offered = (sex: string) => {
      input.evidence.profile = { ...input.evidence.profile, sex };
      input.evidence.checkins = [];
      const answers = new Map<string, { value: string; expired: boolean }>();
      input.answers = answers;
      const keys = new Set<string>();
      for (let i = 0; i < 35; i++) {
        const question = dailyQuestions(input, {}).questions[0];
        if (!question) return keys;
        expect(keys.has(question.key)).toBe(false);
        keys.add(question.key);
        answers.set(question.key, { value: question.options[0].value, expired: false });
      }
      throw new Error("Question sequence did not finish");
    };
    expect(offered("male").has("yogurt_frequency")).toBe(false);
    const female = offered("female");
    expect(female.has("yogurt_frequency")).toBe(true);
    for (const key of ["fried_chicken", "fried_seafood", "widespread_pain"]) expect(female.has(key)).toBe(true);
    expect(female.has("chewing_change")).toBe(false);
    input.evidence.profile = { age: 70 };
    expect(offered("male").has("chewing_change")).toBe(true);
  });
  it("discloses unknown watch wear on visible weekly step changes", () => {
    function week(knownWear: boolean, recentChange: number, lateVerified = false) {
      const input = read(replica());
      input.evidence.daily = Array.from({ length: 84 }, (_, i) => ({
        date: offset(today, i - 83),
        source: "garmin",
        series_method: "device",
        steps: 5700 + (i >= 70 ? recentChange : 0),
        ...(knownWear && { wear_complete: true }),
      }));
      if (lateVerified) {
        for (let i = 2; i <= 6; i++) {
          input.evidence.daily.push({
            date: offset(today, -i), source: "apple", series_method: "device",
            steps: 8300, wear_complete: true, received_at: today,
          });
        }
      }
      const expected = score(input.evidence, today)!;
      const views = buildViews(input);
      const row = [...views.week!.cost, ...views.week!.helped].find((r) => r.key === "steps");
      expect(views.you.week!.daysAged).toBe(expected.days);
      if (row) expect(row.days).toBe(Math.round(expected.changes.steps * YEAR * 100) / 100);
      return { row, week: views.you.week!, displayedSteps: expected.rows.steps };
    }
    const gain = week(false, 3500);
    expect(gain.row?.label).toBe("Recorded steps (wear time unknown)");
    expect(gain.week).toMatchObject({ partial: true, basis: "observed" });
    const fewerRecorded = week(false, -3000);
    expect(fewerRecorded.row).toBeUndefined();
    expect(fewerRecorded.week.partial).toBe(false);
    for (const change of [-3000, 3500]) {
      const verified = week(true, change);
      expect(verified.row?.label).toBe("Daily steps");
      expect(verified.week).toMatchObject({ partial: false, basis: "observed" });
    }
    const level = week(false, 0);
    expect(level.row).toBeUndefined();
    expect(level.week.partial).toBe(false);

    const backfill = week(false, 3500, true);
    expect(backfill.displayedSteps.value).toBe(8300);
    expect(backfill.row?.label).toBe("Recorded steps (wear time unknown)");
    expect(backfill.week.partial).toBe(true);
  });

  it("shows the weekly step gain when a late Oura reading leaves the headline without steps", () => {
    const input = read(replica());
    input.evidence.daily = Array.from({ length: 28 }, (_, i) => ({
      date: offset(today, i - 30), source: "garmin", steps: i < 21 ? 4500 : 9000, wear_complete: true,
    }));
    // The headline sees the new source, while the weekly comparison uses the timely Garmin series.
    input.evidence.daily.push({
      date: offset(today, -2), received_at: today, source: "oura", steps: 7200, wear_complete: true,
    });

    const { you, week } = buildViews(input);
    expect(you.factors.map(factor => factor.key)).not.toContain("steps");
    expect(week).not.toBeNull();
    expect(week?.helped).toContainEqual(expect.objectContaining({ key: "steps", label: "Daily steps" }));
  });

  it("gives a small sustained sleep change a small weekly effect", () => {
    const r = replica();
    for (const row of r.metricRows) row.value = row.date > offset(today, -7) ? 400 : 390;
    const input = read(r);
    // The age-scaled sleep effect uses the fraction of the current birthday year.
    expect(score(input.evidence, today)?.changes.sleep).toBeCloseTo(-0.000003484875726544878, 10);
    expect(buildViews(input).you.week).toMatchObject({ daysAged: 7, basis: "observed" });
  });
  it.each([-1, 1])("omits tiny observed weekly movements in direction %i", direction => {
    const r = replica();
    r.metricRows = r.metricRows.map(row => ({ ...row,
      value: 390 + (row.date > offset(today, -7) ? direction * (model.daily.deadband.sleep * 60 + 0.1) : 0),
    }));
    const input = read(r);
    const movement = Math.abs(score(input.evidence, today)!.changes.sleep * YEAR);
    expect(movement).toBeGreaterThan(0);
    expect(movement).toBeLessThan(0.05);
    expect(buildViews(input).week).toMatchObject({ helped: [], cost: [] });
  });
  it("keeps a marker the age never prices on the blood page alone, with no years or advice", () => {
    const input = read(addPulse(replica()));
    input.evidence.labs = [{ date: today, marker: "b12", value: 480, unit: "pg/mL" }];
    input.markers = [{ date: today, key: "b12", analyte: "b12", modelKey: "b12", label: "Vitamin B12",
      value: 480, unit: "pg/mL", flag: "normal", range: { low: 200, high: 900 }, system: "Other markers" }];
    const views = buildViews(input);
    expect(score(input.evidence, today)?.rows.b12?.years).toBe(0);
    expect(views.you.factors.map(f => f.key)).not.toContain("b12");
    expect(views.blood.factors.map(f => f.key)).not.toContain("b12");
    expect(views.markers.b12).toMatchObject({ value: 480, flag: "normal", labRange: { low: 200, high: 900, unit: "pg/mL" },
      years: null });
    expect(views.markers.b12.target).toBeUndefined();
    expect(views.markers.b12.whatLowersIt).toBeUndefined();
    expect(views.blood.all.systems.flatMap(s => s.markers).map(m => m.key)).toContain("b12");
    expect(views.blood.unchanged.map(m => m.key)).toContain("b12");
  });
  it("marks each kind once a week and only the first qualifying blood pressure series", () => {
    const input = read(addPulse(replica()));
    const dates = [-7, -6, -5, 0].map(d => offset(today, d));
    input.evidence.bp = dates.flatMap(date => ["09:00", "09:02"].map(time => ({
      date, measured_at: date + "T" + time, setting: "clinic", systolic: 123, diastolic: 76,
    })));
    input.evidence.labs = dates.map(date => ({ date, marker: "rdw", unit: "%", value: 13 }));
    input.evidence.checkins = dates.map(date => ({ date, diet_day_complete: true }));
    const view = buildViews(input);
    expect(view.age?.events).toEqual([
      { date: dates[0], kind: "bloodWork", label: "Blood work" },
      { date: dates[1], kind: "bloodPressure", label: "Blood pressure" },
      { date: today, kind: "bloodWork", label: "Blood work" },
    ]);
    expect(view.age?.history.at(-1)?.age).toBe(view.you.age?.value);
  });
  it("uses the member's measured activity, cardio fitness and sleep numbers", () => {
    const input = read(addPulse(replica()));
    input.evidence.vo2 = [{ date: today, value: 44, method: "lab_cpet" }];
    input.activeMinutes = [];
    let view = buildViews(input);
    expect(view.fitness.hero).toMatchObject({ value: "44", unit: "VO2 max" });
    expect(view.sleep.hero.value).toBe("7h 45m");
    expect(view.sleep.tiles).toContainEqual({ label: "Resting heart rate", value: "62 bpm" });
    input.activeMinutes = [{ date: today, value: 37 }, { date: offset(today, -8), value: 80 }];
    view = buildViews(input);
    expect(view.fitness.hero).toMatchObject({ value: "37", unit: "active min in 7 days" });
    expect(view.fitness.tiles).toContainEqual({ label: "Cardio fitness", value: "44 VO2 max" });
    const empty = buildViews(read({ ...replica(), metricRows: [] }));
    expect(empty.fitness.tiles).toEqual([]);
    expect(empty.fitness.hero.value).toBe("No data");
    expect(empty.sleep.hero.value).toBe("No data");
  });
  it("scores receipt corrections once across partial and complete canonical publication", async () => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "quiz-replay-"));
    try {
      const at = new Date("2034-09-12T06:30:00Z"), zone = "America/Los_Angeles";
      const answers: AcceptedAnswer[] = [
        { id: randomUUID(), requestedAt: "2034-09-11T06:00:00Z", answer: { key: "sitting_hours", value: "More than 8 hours" } },
        { id: randomUUID(), requestedAt: "2034-09-12T05:00:00Z", answer: { key: "exercise_last_week", value: "Yes" } },
        { id: randomUUID(), requestedAt: "2034-09-12T06:00:00Z", answer: { key: "exercise_last_week", value: "No" } },
        { id: randomUUID(), requestedAt: "2034-09-12T06:01:00Z", answer: { key: "seriousDisease", value: "no" } },
      ];
      await initializeVault({ vaultRoot, timezone: zone, createdAt: "2033-02-04T00:00:00Z" });
      const snapshot = async (pending: AcceptedAnswer[]) => {
        const publication = await createBrowserVaultReplica({
          ...await readBrowserVaultReplicaSource(vaultRoot), generatedAt: at.toISOString(),
          demographics: { ...replica().demographics!, biologicalSex: "male", birthYear: 1973 },
          sourceBundleHash: "b".repeat(64),
        });
        const inputs = projectYouInputs(createBrowserVaultQueryClient(publication), at, at, pending);
        return { quiz: buildViews(inputs).lifestyle, choices: inputs.answers, rows: inputs.evidence.checkins };
      };
      const preview = await snapshot([...answers].reverse());
      expect(preview.quiz).toMatchObject({ answered: 3 });
      expect(preview.quiz?.parts.find(p => p.key === "moving")?.aging?.key).toBe("sitting_inactive");
      expect(preview.choices?.get("exercise_last_week")).toMatchObject({ value: "No", date: "2034-09-11" });
      for (const [index, receipt] of answers.entries()) {
        const action = { kind: "assessment.respond", version: 1, response: {
          instrument: "you-answer", instrumentVersion: 1, answer: receipt.answer,
        } } as const;
        expect(await saveMemberCheckIn(vaultRoot, action, { actionId: receipt.id, requestedAt: receipt.requestedAt })).toBe("applied");
        if (index === 1) expect(await snapshot([...answers, answers[1]])).toEqual(preview);
      }
      expect(await snapshot([])).toEqual(preview);
    } finally {
      await rm(vaultRoot, { recursive: true, force: true });
    }
  });

  it("projects dated confirmed vault conditions into disease-free habit eligibility", async () => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "synthetic-condition-"));
    try {
      const at = "2032-07-01";
      const instant = new Date(at + "T15:00:00Z");
      await initializeVault({ vaultRoot, timezone: "UTC", createdAt: "2030-01-01T00:00:00Z" });
      for (const answer of [
        { key: "seriousDisease", value: "no" }, { key: "olive_oil", value: "Half a tablespoon" },
      ] as const)
        await saveMemberCheckIn(vaultRoot, { kind: "assessment.respond", version: 1,
          response: { instrument: "you-answer", instrumentVersion: 1, answer },
        }, { actionId: randomUUID(), requestedAt: instant.toISOString() });
      for (const record of [
        { title: "Angina", assertedOn: "2013-01-03", verificationStatus: "provisional" },
        { title: "Stroke", verificationStatus: "confirmed" },
        { title: "Heart failure", assertedOn: "2032-07-02", verificationStatus: "confirmed" },
        { title: "Family history of angina", assertedOn: at, verificationStatus: "confirmed" },
        { title: "Cancer", assertedOn: at, verificationStatus: "refuted" },
      ] as const) await upsertCondition({ vaultRoot, ...record });
      const publishedScore = async () => {
        const publication = await createBrowserVaultReplica({
          ...await readBrowserVaultReplicaSource(vaultRoot), generatedAt: instant.toISOString(),
          demographics: { ...replica().demographics!, biologicalSex: "female", birthYear: 1967 },
          sourceBundleHash: "a".repeat(64),
        });
        return score(read(publication, instant).evidence, at)!;
      };
      const before = await publishedScore();
      expect(before.rows.olive_oil.years).toBeCloseTo(-0.3601394023335184, 10);
      expect(before.value).toBe(63.1);
      await upsertCondition({ vaultRoot, slug: "angina", title: "Angina", assertedOn: "2013-01-03", verificationStatus: "confirmed" });
      const after = await publishedScore();
      expect(after.rows.olive_oil).toBeUndefined();
      expect(after.rows.disease.value).toBe(0);
      expect(after.value).toBe(63.4);
    } finally {
      await rm(vaultRoot, { recursive: true, force: true });
    }
  });
  it("uses the watch estimate and the released disease history when scoring recorded habits", () => {
    const r = replica();
    Object.assign(r, { generation: 22, sleepTiming: [] });
    const yesterday = offset(today, -1);
    r.metricRows = [today, yesterday].map((date, i) => ({
      ...r.metricRows[0], id: "oxygen-" + i, date, observedAt: date + "T12:00:00Z",
      metricKey: "estimated-vo2-max", value: 39, unit: "mL/kg/min", sourceLabel: "Apple Watch",
      context: { measurementMethodKey: "device", recordedAt: today },
    }));
    putAnswer(r, "racquet_sport", "Yes", yesterday);
    putAnswer(r, "olive_oil", "Half a tablespoon", yesterday);
    putAnswer(r, "seriousDisease", "no", yesterday);
    // The form date and the local date the answer was received can differ.
    r.entities.at(-1)!.occurredAt = today + "T12:00:00Z";
    const sample = read(r);
    expect(sample.evidence.vo2).toHaveLength(2);
    expect(sample.evidence.vo2?.[1]).toMatchObject({ source: "apple", method: "device_estimate", reported_at: today });
    expect(sample.evidence.checkins).toContainEqual(expect.objectContaining({
      date: yesterday, reported_at: today, serious_disease: false,
    }));
    const before = score(sample.evidence, yesterday)!.rows;
    expect(before.olive_oil).toBeUndefined();
    expect(before.vo2_peak).toBeUndefined();
    const current = score(sample.evidence, today)!.rows;
    expect(current.olive_oil.value).toBe("half");
    expect(current.racquet_sport.value).toBe("yes");
    expect(current.vo2_peak).toBeDefined();
    expect(current.vo2).toBeUndefined();
  });
  it("keeps relay-only steps, manual fitness estimates and switched acquisition methods out of wearable credit", () => {
    const r = replica();
    r.metricRows = r.metricRows.flatMap((row, i) => [
      { ...row, context: { measurementMethodKey: i % 2 ? "method-a" : "method-b" } },
      {
        ...row,
        id: "relay-" + i,
        sourceLabel: "Apple Health",
        metricKey: "steps",
        unit: "count",
        value: 12000,
      },
      {
        ...row,
        id: "manual-" + i,
        sourceLabel: "Garmin",
        metricKey: "estimated-vo2-max",
        unit: "mL/kg/min",
        value: 41,
        context: { measurementMethodKey: "manual" },
      },
    ]);
    expect(buildViews(read(r)).you.factors).toEqual([]);
  });
  it("scores canonical food portions and matched Combine stations after submission", () => {
    const r = addPulse(replica());
    r.demographics = { ...r.demographics!, birthYear: 1971 };
    function assessment(response: Record<string, unknown>, id: string) {
      r.entities.push({
        id,
        family: "assessment",
        kind: "assessment",
        recordClass: "ledger",
        date: today,
        occurredAt: today + "T15:00:00Z",
        attributes: { checkIn: { date: today, response: { ...response, instrumentVersion: 1 } } },
        tags: [],
        lookupIds: [],
        links: [],
        title: null,
        bodyPreview: null,
        stream: null,
        status: null,
        experimentSlug: null,
      });
    }
    assessment(
      {
        instrument: "food-week",
        answers: Object.entries({
          vegetables: 12,
          fruit: 8,
          whole_grains: 6,
          plants: 4,
          red_meat: 3,
          processed_meat: 1,
          sweet_drinks: 2,
          sweets: 3,
          eating_days: 7,
          seafood: 2,
        }).map(([key, value]) => ({ key, value })),
      },
      "food-fixture",
    );
    assessment(
      {
        instrument: "combine",
        date: today,
        tests: [
          { key: "sitting_rising", value: 8 },
          { key: "grip_strength", value: 39 },
          { key: "single_leg_10s", skipped: true },
        ],
      },
      "station-fixture",
    );
    const result = buildViews(read(r));
    expect(result.you.factors.map((f) => f.key)).toEqual(expect.arrayContaining(["foodPattern", "sitRise"]));
    expect(result.you.factors.map((f) => f.key)).not.toContain("grip");
    expect(result.you.factors.map((f) => f.key)).not.toContain("balance");
    expect(result.age?.events).toEqual([
      { date: today, kind: "combine", label: "Fitness Combine" },
      { date: today, kind: "foodWeek", label: "Food week" },
    ]);
    expect(JSON.stringify(result)).not.toContain("research_risk");
  });
});

it("reconstructs lifting from the current workout type and duration on its original day", async () => {
  const vaultRoot = await mkdtemp(join(tmpdir(), "dated-strength-"));
  try {
    await initializeVault({ vaultRoot, timezone: "America/New_York" });
    const dates = Array.from({ length: 11 }, (_, i) => offset(today, -4 - 3 * i));
    const publish = async (sport: string, minutes: number, updatedAt: string) => {
      await importDeviceProviderSnapshot({
        provider: "whoop", vaultRoot, snapshot: {
          importedAt: updatedAt,
          workouts: dates.map(date => ({ id: "dated-" + date, sport_name: sport,
            start: date + "T14:00:00Z", end: date + `T14:${minutes}:00Z`, updated_at: updatedAt })),
        },
      }, { corePort });
      return createBrowserVaultReplica({
        ...await readBrowserVaultReplicaSource(vaultRoot), sourceBundleHash: "c".repeat(64),
        generatedAt: clock.toISOString(), demographics: replica().demographics,
      });
    };
    const earlier = offset(today, -2);
    const first = await publish("strength", 32, today + "T09:00:00Z");
    const lifting = score(read(first).evidence, earlier)?.rows.lifting;
    expect(lifting?.unit).toBe("days/week");
    const corrected = await publish("strength", 35, today + "T12:00:00Z");
    expect(corrected.strengthSessions?.map(r => r.minutes)).toEqual(dates.map(() => 35));
    expect(score(read(corrected).evidence, earlier)?.rows.lifting).toEqual(lifting);
    const reclassified = await publish("running", 35, today + "T15:00:00Z");
    expect(reclassified.strengthSessions).toEqual([]);
    expect(score(read(reclassified).evidence, earlier)?.rows.lifting).toBeUndefined();
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

it("credits a reported lifting frequency regardless of condition titles", () => {
  const r = replica();
  putAnswer(r, "lifting_frequency", "Once or twice a week", offset(today, -6));
  const answer = r.entities[0];
  const expected = score(read(r).evidence, today)?.rows.lifting;
  expect(expected).toBeDefined();
  for (const title of ["Exercise restriction", "PEM"]) {
    for (const assertedOn of [undefined, offset(today, -10)]) {
      r.entities = [answer, { ...answer, family: "condition", kind: "condition", id: "fixture-condition",
        status: "active", title, attributes: { assertedOn, verificationStatus: "confirmed" } }];
      expect(score(read(r).evidence, today)?.rows.lifting).toEqual(expected);
    }
  }
});

it("retains lab history for a long-tenured member with one strength session 90 days back", () => {
  const r = replica();
  r.strengthSessions = [{ date: offset(today,-90), provider: "manual", minutes: 34 }];
  r.labResultRows = [rdwDraw(offset(today, -175))];
  const input = read(r);
  expect(input.ageHistoryFrom).toBe(offset(today,-156));
  expect(buildViews(input).age?.history.some(p => p.date < offset(today,-90))).toBe(true);
});

it("carries a confirmed dated exercise restriction to the Time adapter", () => {
  const r = replica();
  putAnswer(r,"usual_pace","steady",today);
  const base = r.entities[0];
  r.entities = [{ ...base, family: "condition", kind: "condition", id: "fixture-mobility",
    status: "active", title: "Exercise restriction", attributes: { assertedOn: today, verificationStatus: "confirmed" } }];
  const input = read(r);
  expect(input.timeRestrictions).toContainEqual({ kind: "movement", from: today });
  expect(datedClearance(input).dates).not.toContain(today);
  expect(datedClearance(input).dates).toContain(offset(today,-1));
});

it.each(["Arrhythmia","Rate limiting medication"])("carries a confirmed %s into dated workout clearance", title => {
  const r = replica();
  putAnswer(r,"usual_pace","steady",today);
  r.entities = [{ ...r.entities[0], family: "condition", kind: "condition", id: "pulse-gate",
    status: "active", title, attributes: { assertedOn: today, verificationStatus: "confirmed" } }];
  const input = read(r,clock), prior = offset(today,-1);
  expect(input.timeRestrictions).toContainEqual({ kind: "pulse", from: today });
  expect(datedClearance(input).dates).toContain(today);
  expect(datedClearance(input).zones.filter(date => date === prior || date === today)).toEqual([prior]);
});

it("uses the frozen time-3 movement rule after a Tuesday restriction resolves Wednesday", () => {
  const r = replica();
  putAnswer(r,"usual_pace","steady",today);
  const tue = offset(today,-6), wed = offset(tue,1), thu = offset(tue,2);
  r.entities = [{ ...r.entities[0], family: "condition", kind: "condition", id: "restricted",
    status: "resolved", title: "Exercise restriction", attributes: { verificationStatus: "confirmed", assertedOn: tue, resolvedOn: wed } }];
  const input = read(r);
  expect(input.timeRestrictionFrom).toBe(tue);
  expect(datedClearance(input).legacyDates).not.toContain(thu);
  expect(datedClearance(input).dates).toContain(thu);
});

it("treats an unknown onset as active on earlier earning dates until resolution", () => {
  const r = replica();
  putAnswer(r,"usual_pace","steady",today);
  r.entities = [{ ...r.entities[0], family: "condition", kind: "condition", id: "undated",
    status: "resolved", title: "Arrhythmia", attributes: { verificationStatus: "confirmed", resolvedOn: today } }];
  expect(datedClearance(read(r)).zones.filter(date => date === offset(today,-3) || date === today)).toEqual([today]);
});

it("keeps display-only rides and lifts outside time-5 admission", () => {
  const r = replica();
  const day = today;
  r.activitySessions = [
    { date: day, type: "run", minutes: 32, zones: { first: 1, minutes: [4,7,12,7,2], provider: "apple_watch" } },
    { date: day, type: "walk", minutes: 22 },
    { date: day, type: "walk", minutes: 23, zones: { first: 1, minutes: [10,10,3], provider: "apple_health" } },
  ];
  r.detailedWorkouts = [{ date: day, type: "cycling", minutes: 28, zones: { first: 1, minutes: [8,9,11], provider: "garmin" } }];
  r.strengthSessions = [{ date: day, provider: "fitbit", minutes: 25, id: "lift" }, { date: day, provider: "manual", minutes: 20 }];
  const input = read(r);
  const pin = buildPin(input, day)!;
  const facts = dailyVaultFacts(input,pin,clock,new Set(datedClearance(input).dates)).filter(fact => fact.action.proof === "device");
  const workouts = facts.filter(r => ["running","walking","strength_session","cycling"].includes(r.action.kind));
  expect(workouts).toEqual([]);
});

it("overlays accepted demographics edits to unlock a paused biological age before replica refresh", () => {
  const r = addPulse(replica());
  r.demographics = {
    birthYear: 1990,
    birthYearPrecision: "exact",
    biologicalSex: null,
    status: "resolved",
    revision: "d".repeat(64),
  };
  const before = read(r);
  expect(buildPin(before, today)).toBeNull();
  const paused = buildViews(before);
  expect(paused.you.state).toBe("paused");
  expect(paused.you.paused?.text).toBe("Add your sex in About you to see your age");

  const projected = projectYouInputs(
    createBrowserVaultQueryClient(structuredClone(r)),
    clock,
    new Date("2030-01-01T00:00:00Z"),
    [],
    [{ id: randomUUID(), requestedAt: clock.toISOString(), applied: false, patch: { biologicalSex: "female" } }],
  );
  expect(projected.hasPendingDemographics).toBe(true);
  expect(projected.publishedDemographics).toEqual({
    birthYear: 1990,
    birthYearPrecision: "exact",
    biologicalSex: null,
    status: "resolved",
  });
  const unlocked = buildViews(projected);
  expect(unlocked.you.state).toBe("ready");
  expect(unlocked.you.age).toBeDefined();
  expect(unlocked.age?.real).toBeGreaterThan(40);
  expect(projected.timeObservedAt).toBe(r.generatedAt);
  r.demographics.biologicalSex = "female";
  const published = read(r);
  expect(published.hasPendingDemographics).toBe(false);
  const pin = buildPin(published, today);
  expect(pin).toMatchObject({ sex: "2", eligible: true });
  expect(pin).toEqual(buildPin(projected, today));
});

it("bounds current and historical workout clearance to confirmed restriction intervals", () => {
  const r = replica();
  putAnswer(r,"usual_pace","steady",today);
  const base = r.entities[0], prior = offset(today,-1), first = offset(today,-3);
  r.entities = [
    { ...base, family: "condition", kind: "condition", id: "unknown-onset", title: "Arrhythmia",
      status: "active", attributes: { verificationStatus: "confirmed" } },
    { ...base, family: "condition", kind: "condition", id: "resolved-mobility", title: "Exercise restriction",
      status: "resolved", attributes: { verificationStatus: "confirmed", assertedOn: first, resolvedOn: prior } },
    { ...base, family: "regimen", kind: "medication", id: "finished-regimen", title: "Morning medicine",
      status: "stopped", attributes: { substance: "beta blocker", startedOn: first, stoppedOn: prior } },
  ];
  const input = read(r), days = [first,prior,today];
  expect(datedClearance(input).dates).toContain(prior);
  expect(datedClearance(input).dates).not.toContain(first);
  expect(datedClearance(input).zones.filter(day => days.includes(day))).toEqual([]);
  r.entities = [{ ...r.entities[2], status: "active", attributes: { substance: "beta blocker", startedOn: prior } }];
  expect(datedClearance(read(r)).zones.filter(day => days.includes(day))).toEqual([first]);
});

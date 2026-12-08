/** Rebuild the companion's byte-for-byte examples from synthetic reference inputs. */
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { dated, lookup, model, offset } from "../../src/lib/health-you/engine/model";
import { commitmentDetail, commitmentIdeas, commitmentRows, type Commitment } from "../../src/lib/health-you/commitments/page";
import { adapt } from "../../src/lib/health-you/engine/feeds";
import type { Observation } from "../../src/lib/health-you/engine/model";
import { bundleSchema } from "../../src/lib/health-you/contract";

import { markerSystem, youLabel } from "../../src/lib/health-you/labels";
import { buildViews, emptyYou, withLabVerdicts } from "../../src/lib/health-you/views";
import { printedDecimals, type LabBounds, type YouInputs } from "../../src/lib/health-you/evidence";
import { labVerdict } from "../../src/lib/health-you/typical-ranges";
import { resolveLabResultMetricDefinition } from "@murphai/health-metrics";

const dir = fileURLToPath(new URL("../../test/fixtures/health-you/goldens/", import.meta.url));
mkdirSync(dir, { recursive: true });
function write(name: string, value: unknown) {
  writeFileSync(path.join(dir, name + ".json"), JSON.stringify(value, null, 2) + "\n");
}
const profile = { memberId: "synthetic-member", firstName: "Example" };
// Made-up reporting-lab ranges. Insulin and homocysteine come with none, so they show Murph's typical range. A test
// Murph has a range of its own for (hs-CRP, which comes with none, and most of these) is read on that range instead.
const labRanges: Record<string, LabBounds> = {
  albumin: { low: 3.6, high: 5.1 },
  "alkaline-phosphatase": { low: 36, high: 130 },
  apob: { high: 89 },
  "hdl-c": { low: 40 },
  "ldl-c": { high: 99 },
  "total-cholesterol": { high: 199 },
  triglycerides: { high: 149 },
  ferritin: { low: 38, high: 380 },
  iron: { low: 50, high: 180 },
  "thyroid-stimulating-hormone": { low: 0.4, high: 4.5 },
  creatinine: { low: 0.7, high: 1.3 },
  egfr: { low: 60 },
  glucose: { low: 65, high: 99 },
  hba1c: { high: 5.6 },
  hemoglobin: { low: 13.2, high: 17.1 },
  "lymphocyte-percentage": { low: 20, high: 45 },
  "mean-corpuscular-volume": { low: 80, high: 100 },
  "platelet-count": { low: 140, high: 400 },
  "red-cell-distribution-width": { low: 11, high: 15 },
  "white-blood-cell-count": { low: 3.8, high: 10.8 },
};
const cases: { case: string; member: Observation; history: Observation; as_of: string }[] = JSON.parse(
  readFileSync(new URL("../../test/fixtures/health-you/reference.json", import.meta.url), "utf8"),
);
const asOf = cases.find((r) => r.case === "watch_panel-08")!.as_of;
for (const [name, id] of [
  ["complete", "watch_panel-08"],
  ["wearable", "watch-08"],
  ["labs", "watch_panel-08"],
  ["building", "phone-08"],
  ["paused", "phone-08"],
] as const) {
  const row = cases.find((r) => r.case === id)!;
  const evidence = adapt(row.member, row.history);
  // Published meal portions carry nutrients, but no whole-day intake confirmation.
  if (name === "complete") evidence.checkins = evidence.checkins?.map(checkin => {
    const projected = { ...checkin };
    delete projected.diet_day_complete;
    return projected;
  });
  if (name === "labs") {
    evidence.daily = [];
    evidence.sleep_sessions = [];
    evidence.vo2 = [];
    evidence.workouts = [];
    evidence.meals = [];
    evidence.food_weeks = [];
    evidence.checkins = [];
    evidence.habits = [];
    evidence.fitness_tests = [];
    evidence.body = [];
    evidence.bp = [];
  }
  if (name === "paused") evidence.profile = { age: 17, sex: "female" };
  // Keyed as the server keys them, by the lab catalog; a marker it can't name never shows.
  const { sex, age } = evidence.profile ?? {};
  const member = { sex: sex === "female" || sex === "male" ? (sex as "female" | "male") : null, age: typeof age === "number" ? age : null, birthYearExact: true };
  const markers: YouInputs["markers"] = (evidence.labs ?? []).flatMap((r) => {
    const key = resolveLabResultMetricDefinition(String(r.marker))?.key;
    if (!key) return [];
    const range = lookup(labRanges, key), value = Number(r.value);
    return [{
      date: String(r.date),
      key,
      label: youLabel(String(r.marker))!,
      unit: String(r.unit),
      value,
      decimals: printedDecimals(value),
      system: markerSystem(String(r.marker)),
      ...labVerdict(key, { value, unit: String(r.unit), flag: null, range, unranged: !range,
        fasting: typeof r.fasting === "boolean" ? r.fasting : null, name: String(r.marker) }, member),
      modelKey: lookup(model.labs, r.marker)?.[0] ?? String(r.marker),
      analyte: lookup(model.labs, r.marker)?.[0] ?? String(r.marker),
    }];
  });
  const bundle = bundleSchema.parse(
    buildViews({
      asOf,
      timeZone: "UTC",
      // As the server builds it: the age reads each lab result with the flag these views give it.
      evidence: withLabVerdicts(evidence, markers),
      sourceRevision: "synthetic",
      historyFrom: evidence.joined!,
      markers,
      lifts: name === "complete" ? [asOf] : [],
      hasRecentLabReport: dated(evidence, "labs", asOf, 365).some(row => row.status !== "pending"),
      hasWearableData: name === "complete" || name === "wearable",
      hasAnswerProjection: true,
      hasHabitQuestions: true,
      needsWhoopAnswer: name === "wearable",
      activeMinutes: name === "complete" ? [{ date: asOf, value: 28 }] : undefined,
    }),
  );
  const expectedState = name === "paused" || name === "building" ? name : "ready";
  if (bundle.you.state !== expectedState) throw new Error("Unexpected synthetic view state for " + name);
  bundle.you.profile = profile;
  if (name === "complete") {
    bundle.you.thisWeek.unshift({
      kind: "challenge",
      gameId: "synthetic-game",
      title: "Take a lunch walk",
      streak: 3,
      partner: { memberId: "synthetic-partner", firstName: "Teammate" },
      days: ["done", "todo", "todo", "todo", "todo", "none", "none"],
    });
    // One goal started last week and counted by taps, and the ideas left, as the live read adds them.
    const started: Commitment = {
      id: "synthetic-commitment",
      spec: { idea: "glasses", goal: 4, threshold: null, weeks: null },
      startedOn: offset(asOf, -9),
      endsOn: null,
      pausedUntil: null,
      taps: new Set([offset(asOf, -1), asOf]),
    };
    bundle.you.thisWeek.push(...commitmentRows([started], bundle.commitments, asOf));
    bundle.you.ideas = commitmentIdeas(bundle.commitments, [started], new Set());
    bundle.you.reminders = "on";
    write("commitment", commitmentDetail(started, bundle.commitments, asOf, "on"));
    for (const key of ["age", "week", "sleep", "fitness", "blood", "lifestyle"] as const) write(key, bundle[key]);
    write("marker", bundle.markers["alkaline-phosphatase"]);
    // A result its lab sent with no range: Murph's typical range, marked as Murph's.
    write("marker-typical", bundle.markers["hs-crp"]);
  }
  write("you-" + name, bundle.you);
}
write("you-unavailable", emptyYou(profile, asOf));

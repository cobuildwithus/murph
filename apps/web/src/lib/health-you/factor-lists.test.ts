import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { youViewSchema, type Factor } from "./contract";
import { adapt } from "./engine/feeds";
import { ageAt, snapshot, targetHeadline } from "./engine";
import { factorList, factorScale } from "./factor-targets";
import { youLabel } from "./labels";
import { lookup, model, offset, sumYears, type Contribution, type MemberEvidence, type Observation } from "./engine/model";
import { buildCurrentViews, buildViews, publicFactorKey } from "./views";

const date = "2032-04-12";
const profile = { age: 54, sex: "female" };
function input(evidence: MemberEvidence, asOf = date) {
  return { evidence, asOf, historyFrom: evidence.joined ?? asOf, timeZone: "UTC", markers: [],
    availability: {}, sourceRevision: "synthetic", hasWearableData: false, hasRecentLabReport: false };
}

function labPanel(apob: number, sodium = 140) {
  return buildCurrentViews(input({ profile: { ...profile, age: 55 }, checkins: [{ date, smoking: "never" }],
    labs: [
      { date, marker: "apob", value: apob, unit: "mg/dL" },
      { date, marker: "albumin", value: 4.6, unit: "g/dL" },
      { date, marker: "sodium", value: sodium, unit: "mmol/L" },
    ] })).you;
}

it("keeps a favorable blood panel healthy and prices high ApoB against the actual reference panel", () => {
  const good = labPanel(78);
  const blood = good.factors.filter(f => f.group === "blood");
  expect(blood.map(f => f.key).sort()).toEqual(["albumin", "apob", "sodium"]);
  for (const f of blood) expect(f).toMatchObject({ list: "healthy", gain: null });
  const high = labPanel(150);
  const reference = model.clinical_ranks.apob["2"][3][2];
  const gain = Math.round((high.age!.value - labPanel(reference).age!.value) * 10) / 10;
  expect(gain).toBeGreaterThanOrEqual(0.1);
  expect(high.factors.find(f => f.key === "apob")).toMatchObject({ list: "needsWork", gain, bar: null });
});

it("prices both sides of the U-shaped sodium curve without drawing a direction", () => {
  const center = labPanel(90, 140);
  expect(center.factors.find(f => f.key === "sodium")).toMatchObject({ list: "healthy", gain: null, bar: null });
  for (const value of [129, 148]) {
    const row = labPanel(90, value).factors.find(f => f.key === "sodium")!;
    expect(row.list).toBe("needsWork");
    expect(row.gain).toBeGreaterThanOrEqual(0.1);
    expect(row.bar).toBeNull();
  }
});

it("compares a current smoker with quitting today and keeps never and former smokers healthy", () => {
  const evidence = (smoking: string, quit_date?: string) => ({ profile,
    body: [{ date, bmi: 24 }], checkins: [{ date, smoking, quit_date }] });
  const read = (smoking: string, quit_date?: string) => buildCurrentViews(input(evidence(smoking, quit_date))).you;
  const today = read("former", date), current = read("current");
  for (const view of [read("never"), read("former"), read("former", "2024-03-09"), today]) {
    expect(view.factors.find(f => f.key === "smoking")).toMatchObject({ list: "healthy", gain: null });
  }
  const gain = Math.round(10 * (current.age!.value - today.age!.value));
  const row = current.factors.find(f => f.key === "smoking")!;
  const quit = targetHeadline(evidence("current"), date, profile.age, "2",
    { key: "smoking", value: model.policy.protocol.smoking_codes.former, unit: model.fields.smoking.unit });
  expect(quit?.rows.smoking.quit).toBe(date);
  expect(quit?.tenths).toBe(Math.round(10 * today.age!.value));
  expect(row).toMatchObject({ list: "needsWork", gain: gain > 0 ? gain / 10 : null });
  expect(row.bar!.zones.map(z => z.tone)).toEqual(["healthy", "healthy", "near"]);
});

it("keeps zero bonus doses healthy, including the running target from the research table", () => {
  const view = buildCurrentViews(input({ profile: { age: 54, sex: "male" }, checkins: [
    { date, smoking: "never", method_verified: true, fish: 0 },
  ], habits: Array.from({ length: model.daily.habit_days }, (_, i) => ({
    date: offset(date, -i), type: "sauna", done: false, traditional_sauna: true, verified_by: "wearable",
  })) })).you;
  for (const key of ["fish", "sauna"]) {
    expect(view.factors.find(f => f.key === key)).toMatchObject({ list: "healthy", gain: null });
  }
  // R26 folds runs into aerobic activity. Exercise the running target directly.
  const zero = { value: 0, unit: "min/week" } as Contribution;
  const scale = factorScale("running", zero, 54, "1", String)!;
  const position = scale.read(zero)!;
  expect(position.nearest).toBe(0);
  expect(factorList(position, null, 0)).toBe("healthy");
  expect(scale.bar?.zones).toEqual([{ to: 1, tone: "healthy" }]);
});

it("preserves earlier doses when today's resolved value already equals its point", () => {
  const view = buildCurrentViews(input({ profile, checkins: [
    { date: offset(date, -4), habitual_fibre_g_day: 5 },
    { date, habitual_fibre_g_day: 30, smoking: "never" },
  ] })).you;
  expect(view.factors.find(f => f.key === "fibre")).toMatchObject({ value: "30", list: "healthy", gain: null });
});

it("draws declared better sides, end caps, and spaced labels with priority for target edges", () => {
  function bar(key: string) {
    return factorScale(key, { value: 0 } as Contribution, 55, "2", String)!.bar;
  }
  expect(bar("fibre")?.zones).toEqual([
    { to: 0.5, tone: "off" }, { to: 0.75, tone: "near" }, { to: 1, tone: "healthy" },
  ]);
  expect(bar("red_meat")?.zones[0]).toEqual({ to: 0.06, tone: "healthy" });
  expect(bar("sleep_regularity")?.zones.at(-1)?.tone).toBe("healthy");
  expect(bar("sleep_regularity")?.zones.at(-2)?.to).toBeCloseTo(0.94);
  expect(bar("vegetables")).toBeNull();
  expect(bar("homocysteine")).toBeNull();
  const pulseBar = (target: number) =>
    factorScale("pulse", { unit: "bpm asleep", target } as Contribution, 55, "2", String)!.bar;
  expect(pulseBar(57.19)).toBeNull();
  expect(pulseBar(57.2)?.zones[0].to).toBeCloseTo(0.04, 14);
  expect(bar("phq9")).toBeNull(); // Its declared better side ends at the left endpoint.
  const albumin = bar("albumin")!;
  expect(albumin.zones.at(-1)?.tone).toBe("healthy");
  const edge = albumin.zones.at(-2)!.to;
  expect(albumin.labels.map(l => l.at)).toContain(edge);
  expect(albumin.labels.every(l => l.at === edge || Math.abs(l.at - edge) >= 0.12)).toBe(true);
});

it("uses the weekly lifting threshold on every rung and re-scores the nearest weekly answer", () => {
  const views = model.catalog.lifting.curve.rows.map(({ value }) => buildCurrentViews(input({
    profile, checkins: [{ date, method_verified: true, lifting: value, smoking: "never" }],
  })).you);
  const weekly = views[3].age!.value;
  for (const [index, view] of views.entries()) {
    const lift = view.factors.find(f => f.key === "lifts")!;
    expect(lift.list).toBe(index < 3 ? "needsWork" : "healthy");
    expect(lift.bar?.zones.map(z => z.tone)).toEqual(["off", "off", "near", "healthy", "healthy"]);
    expect(lift.bar?.you).toBe((index + 0.5) / views.length);
    const tenths = Math.round(10 * (view.age!.value - weekly));
    expect(lift.gain).toBe(index < 3 && tenths > 0 ? tenths / 10 : null);
  }
});

it("prices a never-lifter's gain as the displayed-age difference to a weekly lifter", () => {
  const read = (answer: string) => buildCurrentViews(input(adapt({ profile, checkins: [
    { date, smoking: "never" }, { date, form: "murph-habits-v1", topic: "lifting_frequency", answer },
  ] }))).you;
  const never = read("Never"), weekly = read("Once or twice a week");
  const delta = Math.round(10 * (never.age!.value - weekly.age!.value)) / 10;
  expect(delta).toBeGreaterThan(0);
  expect(never.factors.find(f => f.key === "lifts")).toMatchObject({ list: "needsWork", gain: delta });
});

it("prices the non-negative lifting gain beside protective racquet sport credit", () => {
  const read = (lifting: string) => buildCurrentViews(input(adapt({ profile, checkins: [
    { date, method_verified: true, lifting, smoking: "never" },
    { date, form: "murph-habits-v1", topic: "racquet_sport", answer: "Yes" },
  ] }))).you;
  const monthly = read("under monthly"), weekly = read("1–2/week");
  expect(monthly.factors.find(f => f.key === "racquet_sport")!.years).toBeLessThan(0);
  const delta = Math.round(10 * (monthly.age!.value - weekly.age!.value)) / 10;
  expect(delta).toBeGreaterThanOrEqual(0);
  expect(monthly.factors.find(f => f.key === "lifts")).toMatchObject({ list: "needsWork", gain: delta || null });
});

it("re-scores progressively higher BMI against the inclusive upper edge with the rest of the panel fixed", () => {
  const read = (bmi: number) => buildCurrentViews(input({ profile, body: [{ date, bmi }],
    checkins: [{ date, smoking: "never" }] })).you;
  const healthy = read(25);
  expect(healthy.factors.find(f => f.key === "bmi")).toMatchObject({ list: "healthy", gain: null });
  let previous = 0;
  for (const value of [26, 28, 30, 32, 35, 40]) {
    const view = read(value);
    const row = view.factors.find(f => f.key === "bmi")!;
    expect(row.list).toBe("needsWork");
    const gain = Math.max(0, Math.round(10 * (view.age!.value - healthy.age!.value))) / 10;
    expect(row.gain).toBe(gain || null);
    expect(gain).toBeGreaterThanOrEqual(previous);
    previous = gain;
  }
});

it("prices an answer when reaching its target hands ownership to the joint household factor", () => {
  function observation(key: "living_alone" | "visits_household", value: string, date: string) {
    const { source, protocol, unit } = model.evidence.factors[key];
    return { key, value, date, source, protocol, unit };
  }
  function read(answer: string) {
    return buildCurrentViews(input({ profile: { age: 65, sex: "male" },
      checkins: [{ date, smoking: "never" }],
      extensions: [observation("visits_household", "daily_shared", "2032-04-09"), observation("living_alone", answer, date)],
    })).you;
  }
  const now = read("yes"), target = read("no");
  expect(target.factors.map(r => r.key)).toContain("visits_household");
  expect(target.factors.map(r => r.key)).not.toContain("living_alone");
  const row = now.factors.find(r => r.key === "living_alone")!;
  expect(row.gain).toBe(0.1);
  expect(now.age!.value - row.gain!).toBeCloseTo(target.age!.value, 10);
});

it("preserves the r26 landmark guard when a lower albumin crosses its supported input range", () => {
  const read = (value: number) => buildCurrentViews(input({ profile: { ...profile, age: 25 },
    labs: [{ date, marker: "albumin", unit: "g/dL", value }], checkins: [{ date, smoking: "never" }] })).you;
  const target = read(4.3);
  expect(target.factors.find(r => r.key === "albumin")).toMatchObject({ list: "healthy", gain: null });
  for (const [value, gain] of [[2, 7.5], [1.9, 2.2]]) {
    const view = read(value);
    expect(view.factors.find(r => r.key === "albumin")).toMatchObject({ list: "needsWork", gain });
    expect(view.age!.value - gain).toBeCloseTo(target.age!.value, 10);
  }
});

it("withholds a gain when either the actual or the target headline is outside the display range", () => {
  const view = (age: number, bmi: number) => buildCurrentViews(input({ profile: { age, sex: "male" },
    body: [{ date, bmi }], checkins: [{ date, smoking: "never" }] })).you;
  expect(view(78, 45).state).toBe("building");
  expect(view(78, 45).factors.find(r => r.key === "bmi")?.gain).toBeNull();
  expect(view(20, 38).state).toBe("ready");
  expect(view(20, 25).state).toBe("building");
  expect(view(20, 38).factors.find(r => r.key === "bmi")?.gain).toBeNull();
});

it("uses the same earlier reading for position and direction, including two healthy readings", () => {
  const earlier = "2031-10-13";
  function change(before: number, now: number) {
    const you = buildViews(input({ profile, joined: earlier, body: [{ date: earlier, bmi: before }, { date, bmi: now }],
      checkins: [{ date, smoking: "never" }] })).you;
    return you.factors.find(f => f.key === "bmi")!;
  }
  const closer = change(36, 28);
  expect(closer.change).toEqual({ from: "36", direction: "down", better: true });
  expect(closer.bar!.from).toBeCloseTo((36 - 15) / 25);
  expect(change(28, 36).change?.better).toBe(false);
  expect(change(17, 28).change?.better).toBe(false);
  expect(change(20, 24).change?.better).toBeNull();
  const clipped = change(44, 50);
  expect(clipped.bar).toMatchObject({ from: 1, you: 1 });
  expect(clipped.change?.better).toBe(false);
});

it("resolves the step plateau on the birthday and writes sleep, step and blood labels in display units", () => {
  const scale = (key: string, unit: string, value: number, age: number) => {
    const row = { unit, value } as Contribution;
    const s = factorScale(key, row, age, "1", String)!;
    return s.read(row)!;
  };
  expect(scale("steps", "steps/day", 9500, 59.99).nearest).toBe(11000);
  expect(scale("steps", "steps/day", 9500, 60).distance).toBe(0);
  const view = JSON.parse(readFileSync(
    new URL("../../../test/fixtures/health-you/goldens/you-complete.json", import.meta.url), "utf8"));
  const rows: Factor[] = view.factors;
  expect(rows.find(r => r.key === "sleepTime")!.bar!.labels.map(l => l.text)).toContain("7h");
  const steps = rows.find(r => r.key === "steps")!;
  expect(steps.bar!.labels.map(l => l.text)).toContain("11,000");
  expect(steps).toMatchObject({ list: "needsWork", years: -1.6, gain: 0.6 });
  expect(rows.find(r => r.key === "bloodSugar")!.bar!.labels.map(l => l.text)).toContain("5.7%");
});

it("accepts archived You responses without any list fields", () => {
  const url = new URL("../../../test/fixtures/health-you/goldens/you-complete.json", import.meta.url);
  const old = JSON.parse(readFileSync(url, "utf8"));
  for (const row of old.factors) {
    delete row.list;
    delete row.gain;
    delete row.bar;
  }
  expect(youViewSchema.safeParse(old).success).toBe(true);
});

it("imports a target for every public model factor", () => {
  expect(Object.keys(model.display).filter(k => !Object.hasOwn(model.targets, k)).sort())
    .toEqual(["display_limit", "panel_reference"]);
});

interface ReferenceHistory {
  case: string;
  member: Observation;
  history: Observation;
  as_of: string;
  expected: { biological_age: number | null };
}
const histories: ReferenceHistory[] = JSON.parse(readFileSync(
  new URL("../../../test/fixtures/health-you/reference.json", import.meta.url), "utf8"));

it.each(histories)("classifies and re-scores the rows of $case", sample => {
  const evidence = adapt(sample.member, sample.history);
  const view = buildViews(input(evidence, sample.as_of)).you;
  if (!view.factors.length) return;
  const { age } = ageAt(evidence, sample.as_of, sample.as_of);
  const sex = ["m", "male"].includes(String(evidence.profile.sex).toLowerCase()) ? "1" : "2";
  const measured = snapshot(evidence, sample.as_of, age, sex);
  const rows = Object.entries(measured);
  for (const row of view.factors) {
    expect(["healthy", "needsWork"]).toContain(row.list);
    if (row.list === "healthy") expect(row.gain).toBeNull();
    const candidates = rows.filter(([key]) => publicFactorKey(key) === row.key && youLabel(key) === row.label);
    expect(candidates, sample.case).toHaveLength(1);
    const [key, measuredRow] = candidates[0];
    const target = lookup(model.targets, key)!;
    const scale = factorScale(key, measuredRow, age, sex, String);
    const position = scale?.read(measuredRow);
    if (position?.inRange === null) expect(row.list).toBe(row.gain === null ? "healthy" : "needsWork");
    if (position?.distance === 0) expect(row.list).toBe("healthy");
    if ("choices" in target && target.role !== "history") {
      expect(row.bar?.stepped, key).toBe(true);
      expect(row.bar?.zones, key).toHaveLength(target.choices.length);
    }
    if (row.gain !== null) {
      expect(view.age?.value).toBe(sample.expected.biological_age);
      expect(row.gain).toBeGreaterThan(0);
      expect(Number.isInteger(row.gain! * 10)).toBe(true);
      const point = position!;
      const reasons: Record<string, string> = {};
      const atTarget = snapshot(evidence, sample.as_of, age, sex, false, reasons, false,
        { key, value: point.nearest, unit: measuredRow.unit });
      if (key === "smoking") expect(atTarget.smoking.quit).toBe(sample.as_of);
      else if (atTarget[key]) expect(atTarget[key].value, key).toBe(point.nearest);
      else expect(reasons[key], key).toContain("share one comparison");
      const years = sumYears(Object.values(atTarget).map(r => r.years));
      expect(Math.floor((age + years) * 10 + 0.5 + 1e-10), sample.case + "/" + key)
        .toBe(Math.round(10 * (sample.expected.biological_age! - row.gain!)));
    }
    if (!row.bar) continue;
    const { you, from, labels, zones } = row.bar;
    expect(zones.some((z, i) => z.tone === "healthy" && z.to - (zones[i - 1]?.to ?? 0) >= 0.04)).toBe(true);
    labels.slice(1).forEach((label, i) => expect(label.at - labels[i].at).toBeGreaterThanOrEqual(0.12 - Number.EPSILON));
    for (const n of [you, ...(from === undefined ? [] : [from]), ...labels.map(l => l.at)]) {
      expect(n).toBeGreaterThanOrEqual(0);
      expect(n).toBeLessThanOrEqual(1);
    }
    expect(labels.length).toBeLessThanOrEqual(3);
    let end = 0;
    for (const zone of zones) {
      expect(zone.to).toBeGreaterThan(end);
      end = zone.to;
    }
    expect(end).toBe(1);
  }
});

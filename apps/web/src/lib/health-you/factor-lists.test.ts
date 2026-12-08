import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { youViewSchema, type Factor } from "./contract";
import { derivedFrom } from "./engine/clinical-markers";
import { adapt } from "./engine/feeds";
import { ageAt, score, snapshot, targetHeadline } from "./engine";
import { barAgrees, factorList, factorScale, severityAgrees } from "./factor-targets";
import { youLabel } from "./labels";
import { lookup, model, offset, sumYears, type Contribution, type MemberEvidence, type Observation } from "./engine/model";
import { buildCurrentViews, buildViews, publicFactorKey, withLabVerdicts } from "./views";
import { labFlag, type LabBounds, type MarkerInput } from "./evidence";

const date = "2032-04-12";
const profile = { age: 54, sex: "female" };
function input(evidence: MemberEvidence, asOf = date, markers?: MarkerInput[]) {
  // With lab reports, as the projection builds it: the age reads each lab result with the flag these screens give it.
  // Without, the evidence stands as written, so a reference history keeps the verdicts its release gave it.
  return { evidence: markers ? withLabVerdicts(evidence, markers) : evidence, asOf, historyFrom: evidence.joined ?? asOf,
    timeZone: "UTC", markers: markers ?? [], sourceRevision: "synthetic", hasWearableData: false, hasRecentLabReport: false };
}

/** The age a view shows, before it is rounded. */
function exact(evidence: MemberEvidence, asOf = date) {
  const pinned = { ...evidence.profile, age_as_of: evidence.profile?.age_as_of ?? asOf };
  return score({ ...evidence, profile: pinned } as MemberEvidence, asOf)!.unrounded;
}
/** A row's gain: what it costs a member against the same member at its target, to a tenth, or null for nothing. */
function costOf(now: MemberEvidence, target: MemberEvidence) {
  const tenths = Math.round((exact(now) - exact(target)) * 10 + 1e-9);
  return tenths > 0 ? tenths / 10 : null;
}

function panelEvidence(apob: number, sodium = 140): MemberEvidence {
  return { profile: { ...profile, age: 55 }, checkins: [{ date, smoking: "never" }],
    labs: [
      { date, marker: "apob", value: apob, unit: "mg/dL" },
      { date, marker: "albumin", value: 4.6, unit: "g/dL" },
      { date, marker: "sodium", value: sodium, unit: "mmol/L" },
    ] };
}
function labPanel(apob: number, sodium = 140) {
  return buildCurrentViews(input(panelEvidence(apob, sodium))).you;
}

it("keeps a favorable blood panel healthy and prices high ApoB against the actual reference panel", () => {
  const good = labPanel(78);
  const blood = good.factors.filter(f => f.group === "blood");
  expect(blood.map(f => f.key).sort()).toEqual(["albumin", "apob", "sodium"]);
  for (const f of blood) expect(f).toMatchObject({ list: "healthy", gain: null });
  const high = labPanel(150);
  const reference = model.clinical_ranks.apob["2"][3][2];
  const gain = costOf(panelEvidence(150), panelEvidence(reference));
  expect(gain).toBeGreaterThanOrEqual(0.1);
  // Its target draws no bar, so the bar comes from what the engine charges.
  expect(high.factors.find(f => f.key === "apob")).toMatchObject({ list: "needsWork", gain,
    bar: { zones: [{ tone: "healthy" }, { tone: "near" }, { tone: "off" }] } });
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
  const row = current.factors.find(f => f.key === "smoking")!;
  const quit = targetHeadline(evidence("current"), date, profile.age, "2",
    { key: "smoking", value: model.policy.protocol.smoking_codes.former, unit: model.fields.smoking.unit });
  expect(quit?.rows.smoking.quit).toBe(date);
  expect(quit?.tenths).toBe(Math.round(10 * today.age!.value));
  expect(row).toMatchObject({ list: "needsWork", gain: costOf(evidence("current"), evidence("former", date)) });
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
  expect(factorList(position, false, 0)).toBe("healthy");
  expect(scale.bar?.zones).toEqual([{ to: 1, tone: "healthy" }]);
});

it("lists a row Healthy whose years round to nothing and that has nothing to gain, with no red dot", () => {
  const { source, protocol, unit } = model.evidence.factors.table_salt;
  const salt = (value: string) => buildCurrentViews(input({ profile: { age: 61, sex: "male" }, checkins: [{ date, smoking: "never" }],
    extensions: [{ key: "table_salt", value, date, source, protocol, unit }] })).you.factors.find(f => f.key === "table_salt")!;
  // Salting most meals sits past the target's off tick, but at this age it costs under a twentieth of a year.
  const usually = { value: "usually", unit: "category" } as Contribution;
  const point = factorScale("table_salt", usually, 61, "1", String)!.read(usually)!;
  expect(point.inRange).toBe(false);
  expect(salt("usually")).toMatchObject({ list: "healthy", years: 0, gain: null, bar: null });
  // A row that costs a tenth, has a gain or is flagged by its lab still asks for work.
  expect(salt("always")).toMatchObject({ list: "needsWork", years: 0.2, gain: 0.2 });
  expect([factorList(point, true, 0), factorList(point, false, 1), factorList(point, false, 0, true)]).toEqual(Array(3).fill("needsWork"));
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
  expect(bar("b12")).toBeNull();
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

it("writes a bar's own text short and leaves the row's value whole", () => {
  const labs = [{ date, marker: "rdw", value: 11.8, unit: "%" }];
  const factors = buildCurrentViews(input({ profile, body: [{ date, bmi: 21.8 }], checkins: [{ date, smoking: "never" }], labs })).you.factors;
  const row = (key: string) => factors.find(f => f.key === key)!;
  expect(row("rdw")).toMatchObject({ value: "11.8", unit: "%", bar: { youText: "11.8%" } });
  expect(row("rdw").bar!.labels[0].text).toMatch(/^1\d(\.\d)?%$/);
  expect(row("bmi")).toMatchObject({ value: "21.8", bar: { youText: "21.8", labels: [{ text: "20" }, { text: "25" }] } });
  expect(row("smoking")).toMatchObject({ value: "Never", bar: { youText: "Never", labels: [{ text: "Never" }, { text: "Current" }] } });
  const view = JSON.parse(readFileSync(
    new URL("../../../test/fixtures/health-you/goldens/you-complete.json", import.meta.url), "utf8"));
  const sleep: Factor = view.factors.find((r: Factor) => r.key === "sleepTime");
  expect(sleep.value).toMatch(/^\dh \d+m$/);
  expect(sleep.bar).toMatchObject({ youText: sleep.value.replace(/h 0m$/, "h"), labels: [{ text: "7h" }, { text: "9h" }] });
});

it("uses the weekly lifting threshold on every rung and re-scores the nearest weekly answer", () => {
  const members = model.catalog.lifting.curve.rows.map(({ value }): MemberEvidence => ({
    profile, checkins: [{ date, method_verified: true, lifting: value, smoking: "never" }],
  }));
  const views = members.map(member => buildCurrentViews(input(member)).you);
  for (const [index, view] of views.entries()) {
    const lift = view.factors.find(f => f.key === "lifts")!;
    expect(lift.list).toBe(index < 3 ? "needsWork" : "healthy");
    expect(lift.bar?.zones.map(z => z.tone)).toEqual(["off", "off", "near", "healthy", "healthy"]);
    expect(lift.bar?.you).toBe((index + 0.5) / views.length);
    expect(lift.gain).toBe(index < 3 ? costOf(members[index], members[3]) : null);
  }
});

it("prices a never-lifter's gain as what lifting costs against a weekly lifter, to a tenth", () => {
  const member = (answer: string) => adapt({ profile, checkins: [
    { date, smoking: "never" }, { date, form: "murph-habits-v1", topic: "lifting_frequency", answer },
  ] });
  const never = buildCurrentViews(input(member("Never"))).you;
  const delta = costOf(member("Never"), member("Once or twice a week"));
  expect(delta).toBeGreaterThan(0);
  expect(never.factors.find(f => f.key === "lifts")).toMatchObject({ list: "needsWork", gain: delta });
});

it("prices the non-negative lifting gain beside protective racquet sport credit", () => {
  const member = (lifting: string) => adapt({ profile, checkins: [
    { date, method_verified: true, lifting, smoking: "never" },
    { date, form: "murph-habits-v1", topic: "racquet_sport", answer: "Yes" },
  ] });
  const monthly = buildCurrentViews(input(member("under monthly"))).you;
  expect(monthly.factors.find(f => f.key === "racquet_sport")!.years).toBeLessThan(0);
  const delta = costOf(member("under monthly"), member("1–2/week"));
  expect(monthly.factors.find(f => f.key === "lifts")).toMatchObject({ list: "needsWork", gain: delta });
});

it("re-scores progressively higher BMI against the inclusive upper edge with the rest of the panel fixed", () => {
  const member = (bmi: number): MemberEvidence => ({ profile, body: [{ date, bmi }], checkins: [{ date, smoking: "never" }] });
  const read = (bmi: number) => buildCurrentViews(input(member(bmi))).you;
  expect(read(25).factors.find(f => f.key === "bmi")).toMatchObject({ list: "healthy", gain: null });
  let previous = 0;
  for (const value of [26, 28, 30, 32, 35, 40]) {
    const row = read(value).factors.find(f => f.key === "bmi")!;
    expect(row.list).toBe("needsWork");
    const gain = costOf(member(value), member(25));
    expect(row.gain).toBe(gain);
    expect(gain ?? 0).toBeGreaterThanOrEqual(previous);
    previous = gain ?? 0;
  }
});

it("prices an answer when reaching its target hands ownership to the joint household factor", () => {
  function observation(key: "living_alone" | "visits_household", value: string, date: string) {
    const { source, protocol, unit } = model.evidence.factors[key];
    return { key, value, date, source, protocol, unit };
  }
  const member = (answer: string): MemberEvidence => ({ profile: { age: 65, sex: "male" },
    checkins: [{ date, smoking: "never" }],
    extensions: [observation("visits_household", "daily_shared", "2032-04-09"), observation("living_alone", answer, date)],
  });
  const read = (answer: string) => buildCurrentViews(input(member(answer))).you;
  const now = read("yes"), target = read("no");
  expect(target.factors.map(r => r.key)).toContain("visits_household");
  expect(target.factors.map(r => r.key)).not.toContain("living_alone");
  const row = now.factors.find(r => r.key === "living_alone")!;
  expect(row.gain).toBe(0.1);
  expect(row.gain).toBe(costOf(member("yes"), member("no")));
});

it("preserves the r26 landmark guard when a lower albumin crosses its supported input range", () => {
  const member = (value: number): MemberEvidence => ({ profile: { ...profile, age: 25 },
    labs: [{ date, marker: "albumin", unit: "g/dL", value }], checkins: [{ date, smoking: "never" }] });
  const read = (value: number) => buildCurrentViews(input(member(value))).you;
  expect(read(4.3).factors.find(r => r.key === "albumin")).toMatchObject({ list: "healthy", gain: null });
  for (const [value, gain] of [[2, 7.6], [1.9, 2.3]]) {
    expect(read(value).factors.find(r => r.key === "albumin")).toMatchObject({ list: "needsWork", gain });
    expect(costOf(member(value), member(4.3))).toBe(gain);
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
  expect(change(19, 28).change?.better).toBe(false);
  // As far under the range as it is now over it.
  expect(change(17, 28).change?.better).toBeNull();
  expect(change(20, 24).change?.better).toBeNull();
  // Both readings sit past the end of the bar, so the dot has nowhere to point from.
  const clipped = change(44, 50);
  expect(clipped.bar!.you).toBe(1);
  expect(clipped.bar).not.toHaveProperty("from");
  expect(clipped.change?.better).toBe(false);
});

it("puts a comparable earlier reading on the bar however small the move and keeps the words for a tenth", () => {
  const earlier = "2031-10-13";
  const bmi = (before: number, now: number) => buildViews(input({ profile, joined: earlier,
    body: [{ date: earlier, bmi: before }, { date, bmi: now }], checkins: [{ date, smoking: "never" }] }))
    .you.factors.find(f => f.key === "bmi")!;
  const drift = bmi(27, 28);
  expect(drift.change).toBeNull();
  expect(drift.bar!.you).toBeCloseTo((28 - 15) / 25);
  expect(drift.bar!.from).toBeCloseTo((27 - 15) / 25);
  // The same reading twice sits on the dot.
  expect(bmi(28, 28).bar).not.toHaveProperty("from");
  const moved = bmi(36, 28);
  expect(moved.change).toEqual({ from: "36", direction: "down", better: true });
  expect(moved.bar!.from).toBeCloseTo((36 - 15) / 25);
});

it("leaves the earlier position off the bar when the earlier reading is another series or its wording is unknown", () => {
  const joined = offset(date, -200);
  const steps = (later: string) => {
    const metrics = Array.from({ length: 201 }, (_, i) => ({ date: offset(joined, i), key: "steps", method: "device",
      provider: i > 100 ? later : "garmin", unit: "steps", value: i > 100 ? 7600 : 7200 }));
    return buildViews(input(adapt({ profile, joined, metrics, checkins: [{ date, smoking: "never" }] })))
      .you.factors.find(f => f.key === "steps")!;
  };
  const same = steps("garmin");
  expect(same.change).toBeNull();
  expect(same.bar!.from).toBeCloseTo(7200 / 12000);
  // A new watch starts a new series, and its counts are not the old watch's.
  const switched = steps("apple");
  expect(switched).toMatchObject({ value: "7,600", change: null });
  expect(switched.bar!.you).toBeCloseTo(7600 / 12000);
  expect(switched.bar).not.toHaveProperty("from");

  // "Rarely or never" and "Sometimes" share one code, so the earlier answer has no known place on the bar.
  const { source, protocol, unit } = model.evidence.factors.sleep_initiation;
  const asked = (was: string) => buildViews({ ...input({ profile, joined: "2031-10-13", checkins: [{ date, smoking: "never" }],
    extensions: [{ key: "sleep_initiation", value: was, date: "2031-10-13", source, protocol, unit },
      { key: "sleep_initiation", value: "infrequent", date, source, protocol, unit }] }),
    answers: new Map([["sleep_initiation", { value: "Sometimes", expired: false }]]) })
    .you.factors.find(f => f.key === "sleep_initiation")!;
  const unchanged = asked("infrequent").bar;
  expect(unchanged).toMatchObject({ stepped: true, you: 0.5 });
  expect(unchanged).not.toHaveProperty("from");
  expect(asked("most").bar!.from).toBeCloseTo(2.5 / 3);
});

it("compares a wearable reading across a backfill or a gap in wear, and not across watches or from under a week of days", () => {
  const joined = offset(date, -200);
  const days = (key: string, unit: string, from: number, to: number, value: number, extra: Observation = {}) =>
    Array.from({ length: to - from + 1 }, (_, i) => ({ date: offset(date, from + i), key, method: "device", provider: "garmin",
      unit, value, ...extra }));
  const steps = (from: number, to: number, value: number, extra?: Observation) => days("steps", "steps", from, to, value, extra);
  const row = (key: string, metrics: Observation[]) =>
    buildViews(input(adapt({ profile, joined, metrics, checkins: [{ date, smoking: "never" }] }))).you.factors.find(f => f.key === key)!;
  // The watch was connected 120 days ago. A history pull 20 days ago filled in the 80 days before that, so
  // the week Murph scored 16 weeks back saw a stream that started later than the one it sees today.
  const pulled = { reported_at: offset(date, -20) };
  const backfilled = row("steps", [...steps(-200, -121, 7200, pulled), ...steps(-120, -100, 7200), ...steps(-99, 0, 8400)]);
  expect(backfilled).toMatchObject({ value: "8,400", change: { from: "7,200", direction: "up", better: true } });
  expect(backfilled.bar!.from).toBeCloseTo(7200 / 12000);

  // Three weeks off the wrist restart the stream on the same watch.
  const sleep = row("sleepTime", [...days("total-sleep-minutes", "min", -200, -70, 390), ...days("total-sleep-minutes", "min", -49, 0, 440)]);
  expect(sleep).toMatchObject({ value: "7h 20m", change: { from: "6h 30m", direction: "up", better: true } });
  expect(sleep.bar!.from).toBeLessThan(sleep.bar!.you);
  const pulse = row("restingHeartRate", [...days("resting-heart-rate", "bpm", -200, -70, 66), ...days("resting-heart-rate", "bpm", -49, 0, 58)]);
  expect(pulse).toMatchObject({ value: "58", change: { from: "66", direction: "down" } });
  expect(pulse.bar!.from).toBeGreaterThan(pulse.bar!.you);

  // Another watch counts differently, however far the number moved.
  const switched = row("steps", [...steps(-200, -100, 7200), ...steps(-99, 0, 8400, { provider: "apple" })]);
  expect(switched).toMatchObject({ value: "8,400", change: null });
  expect(switched.bar).not.toHaveProperty("from");

  // The watch's first scored week rests on five days of 5,000 steps: too few to measure a move from, so the
  // row reads its first full week. A row with no day count still reads its oldest week.
  const fresh = buildViews(input(adapt({ profile, joined, checkins: [{ date, smoking: "never" }],
    metrics: [...steps(-116, -112, 5000), ...steps(-111, -100, 7200), ...steps(-99, 0, 8400)],
    body: [{ date: offset(date, -182), bmi: 27 }, { date: offset(date, -105), bmi: 31 }, { date, bmi: 28 }] }))).you.factors;
  const early = fresh.find(f => f.key === "steps")!;
  expect(early).toMatchObject({ value: "8,400", change: { from: "7,200", direction: "up", better: true } });
  expect(early.bar!.from).toBeCloseTo(7200 / 12000);
  expect(fresh.find(f => f.key === "bmi")!.bar!.from).toBeCloseTo((27 - 15) / 25);
  // Four days back on the wrist after a gap are too few to say today's number moved.
  const resumed = row("steps", [...steps(-200, -30, 7200), ...steps(-3, 0, 8400)]);
  expect(resumed.value).toBe("8,400");
  expect(resumed).not.toHaveProperty("change");
  expect(resumed.bar).not.toHaveProperty("from");
  // Twelve days off do not restart the stream, so its day count stays long. Today's number still rests on
  // three days. A full week back on the wrist reads the move.
  const sparse = row("steps", [...steps(-200, -14, 7200), ...steps(-2, 0, 8400)]);
  expect(sparse.value).toBe("8,400");
  expect(sparse).not.toHaveProperty("change");
  expect(sparse.bar).not.toHaveProperty("from");
  expect(row("steps", [...steps(-200, -14, 7200), ...steps(-6, 0, 8400)]).change).toMatchObject({ from: "7,200", direction: "up" });
  // A latest day three days old does not change the count: a full week reads the move and six days do not.
  expect(row("steps", [...steps(-200, -100, 7200), ...steps(-99, -3, 8400)]).change).toMatchObject({ from: "7,200", direction: "up" });
  expect(row("steps", [...steps(-200, -20, 7200), ...steps(-8, -3, 8400)])).not.toHaveProperty("change");
});

it("reads the oldest reading that compares with today's, past another watch, a pause, or an answer sessions outranked", () => {
  const joined = offset(date, -200), cap = offset(date, -35);
  const factor = (evidence: MemberEvidence, key: string, ageHistoryFrom?: string) =>
    buildViews({ ...input(evidence), ageHistoryFrom }).you.factors.find(f => f.key === key)!;
  const steps = (from: number, to: number, value: number, provider: string) => Array.from({ length: to - from + 1 }, (_, i) =>
    ({ date: offset(date, from + i), key: "steps", method: "device", provider, unit: "steps", value }));
  // A new watch 15 weeks ago. The six-month reading is the old watch's, so the row reads the new watch's
  // first full week, whether or not sessions cut the chart short.
  const watches = adapt({ profile, joined, checkins: [{ date, smoking: "never" }],
    metrics: [...steps(-200, -106, 6000, "garmin"), ...steps(-105, -50, 7200, "apple"), ...steps(-49, 0, 8400, "apple")] });
  for (const from of [undefined, cap]) {
    const row = factor(watches, "steps", from);
    expect(row.change).toEqual({ from: "7,200", direction: "up", better: true });
    expect(row.bar!.from).toBeCloseTo(7200 / 12000);
  }

  // A delivery 250 days back pauses the weeks up to ten weeks ago, and the draw inside them is not read.
  const albumin = (days: number, value: number) => ({ date: offset(date, days), marker: "albumin", value, unit: "g/dL" });
  const paused = { profile: { ...profile, age: 34, delivery_date: offset(date, -250) }, joined, checkins: [{ date, smoking: "never" }],
    labs: [albumin(-150, 4.9), albumin(-66, 4.4), albumin(-20, 3.9)] };
  for (const from of [undefined, cap])
    expect(factor(paused, "albumin", from).change).toEqual({ from: "4.4", direction: "down", better: false });

  // Logged training alone starts the chart 22 weeks back. Weeks 23 to 26 are still read, as rows alone.
  const lifts = Array.from({ length: 29 }, (_, i) => ({ date: offset(date, -7 * i - 2), id: "lift" + i, minutes: 40, type: "strength_training" }));
  const trained = { profile: { ...profile, age: 55 }, joined, checkins: [{ date, smoking: "never" }], workouts: lifts,
    labs: [albumin(-200, 4.9), albumin(-170, 4.4), albumin(-30, 3.9)] };
  expect(factor(trained, "albumin", offset(date, -156)).change).toEqual({ from: "4.9", direction: "down", better: false });

  // Today's answer outranks one logged lift a week, so the row is the same with and without sessions. In
  // the older weeks the answer was "never" while those lifts were logged, and the lifts were the row then.
  const answers = [{ date: offset(date, -150), method_verified: true, lifting: "never", smoking: "never" },
    { date: offset(date, -20), method_verified: true, lifting: "3+/week", smoking: "never" }];
  const lifter = { profile, joined, checkins: answers, workouts: lifts };
  expect(factor(lifter, "lifts", cap)).toMatchObject({ value: "3 or more times a week" });
  expect(factor(lifter, "lifts", cap)).toEqual(factor(lifter, "lifts"));
  expect(factor(lifter, "lifts", cap)).not.toHaveProperty("change");
  expect(factor(lifter, "lifts", cap).bar).not.toHaveProperty("from");
  // With no sessions logged, the same answers do read against the earlier one.
  expect(factor({ ...lifter, workouts: [] }, "lifts").change).toMatchObject({ from: "never", direction: null });
});

it("lets a row read back six months when workout sessions start the age chart five weeks back", () => {
  const joined = offset(date, -200), weekday = (d: number) => ((d % 7) + 7) % 7;
  const days = Array.from({ length: 201 }, (_, i) => i - 200);
  // Two half-hour runs a week, then four 45-minute runs from 60 days ago. One lift a week, then three from 30 days ago.
  const runs = days.filter(d => d > -60 ? weekday(d) % 2 === 0 : [1, 4].includes(weekday(d)))
    .map(d => ({ date: offset(date, d), id: "run" + d, minutes: d > -60 ? 45 : 30, type: "running" }));
  const lifts = days.filter(d => d > -30 ? [1, 3, 5].includes(weekday(d)) : weekday(d) === 3)
    .map(d => ({ date: offset(date, d), id: "lift" + d, minutes: 40, type: "strength_training" }));
  // Photo-verified strength days from long ago give the older weeks a lifting row that no session shaped.
  const habits = days.filter(d => d <= -150)
    .map(d => ({ date: offset(date, d), type: "strength_training", done: weekday(d) < 2, verified_by: "photo" }));
  const evidence = { profile: { ...profile, age: 55 }, joined, checkins: [{ date, smoking: "never" }], workouts: [...runs, ...lifts], habits,
    labs: [{ date: offset(date, -150), marker: "albumin", value: 4.9, unit: "g/dL" },
      { date: offset(date, -70), marker: "albumin", value: 3.9, unit: "g/dL" }] };
  const rows = (ageHistoryFrom?: string) => {
    const factors = buildViews({ ...input(evidence), ageHistoryFrom }).you.factors;
    return (key: string) => factors.find(f => f.key === key)!;
  };
  const cut = rows(offset(date, -35)), whole = rows();
  // The draw ten weeks ago still reads against the draw before it, 21 weeks back.
  expect(cut("albumin").change).toEqual({ from: "4.9", direction: "down", better: false });
  // Sessions shape these rows, so they read no further back than the chart's first week.
  expect(cut("aerobic")).toMatchObject({ value: "180", change: null });
  expect(cut("aerobic").bar!.from).toBeCloseTo(176.25 / 450);
  expect(cut("lifts").change).toMatchObject({ from: "1", direction: "up" });
  // A chart that runs the whole way reads every row from its own weeks, as before.
  expect(whole("aerobic").change).toEqual({ from: "60", direction: "up", better: true });
  expect(whole("albumin")).toEqual(cut("albumin"));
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
  expect(steps.bar!.labels.map(l => l.text)).toContain("11k");
  expect(steps).toMatchObject({ list: "needsWork", years: -1.6, gain: 0.6 });
  // The golden's lab gives A1c an upper limit of 5.6. Murph reads it on its own "below 5.7", and labels its bar with that.
  expect(rows.find(r => r.key === "bloodSugar")!.bar!.labels.map(l => l.text)).toEqual(["5.7%"]);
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
  // A view saved before bars carried the member's value in their own text.
  const saved = JSON.parse(readFileSync(url, "utf8"));
  const bars: NonNullable<Factor["bar"]>[] = saved.factors.flatMap((row: Factor) => row.bar ? [row.bar] : []);
  expect(bars.length).toBeGreaterThan(0);
  for (const bar of bars) {
    expect(bar.youText).toEqual(expect.any(String));
    delete bar.youText;
  }
  expect(youViewSchema.safeParse(saved).success).toBe(true);
});

it("imports a target for every public model factor", () => {
  expect(Object.keys(model.display).filter(k => !Object.hasOwn(model.targets, k)).sort())
    .toEqual(["display_limit", "panel_reference"]);
});

it("leaves a joint answer unpriced when no healthy choice keeps the member's household", () => {
  function member(answer: string): MemberEvidence {
    const { source, protocol, unit } = model.evidence.factors.visits_household;
    return { profile: { age: 61, sex: "male" }, checkins: [{ date, smoking: "never" }],
      extensions: [{ key: "visits_household", value: answer, date, source, protocol, unit }] };
  }
  const visits = (answer: string) => buildCurrentViews(input(member(answer))).you.factors.find(r => r.key === "visits_household")!;
  expect(visits("monthly_alone")).toMatchObject({ list: "needsWork", gain: null });
  expect(visits("quarterly_shared").gain).toBe(0.3);
  expect(costOf(member("quarterly_shared"), member("weekly_shared"))).toBe(0.3);
  expect(visits("weekly_shared")).toMatchObject({ list: "healthy", gain: null });
  // The bar moves by the visits question alone, so its end labels are that question's answers. Two steps
  // carry each answer. Under the dot the whole answer is written, as the row writes it, so a member never reads
  // an end label's words for another step.
  const shared = visits("weekly_shared"), alone = visits("weekly_alone");
  expect(shared.bar).toMatchObject({ stepped: true, youText: shared.value, labels: [{ text: "Every day" }, { text: "Never" }] });
  expect(alone.value).toBe("Once a week, living alone");
  expect(alone.bar).toMatchObject({ youText: "Once a week, living alone", labels: [{ text: "Every day" }, { text: "Never" }] });
  expect(alone.bar!.you).toBeGreaterThan(shared.bar!.you);
  for (const answer of ["daily_shared", "daily_alone", "several_shared", "never_shared", "never_alone"]) {
    const row = visits(answer);
    expect(row.bar!.youText, answer).toBe(row.value);
  }
  expect(visits("daily_shared")).toMatchObject({ list: "healthy", bar: { youText: "Every day, living with others" } });
});

it("prices a creatinine result with the filtration worked out from it and shows those years once", () => {
  const read = (creatinine: number) => buildCurrentViews(input({ profile: { ...profile, age: 56 },
    checkins: [{ date, smoking: "never" }], labs: [{ date, marker: "creatinine", value: creatinine, unit: "mg/dL" }] })).you;
  const now = read(1.5);
  const row = (key: string) => now.factors.find(f => f.key === key)!;
  const result = { value: 1.5, unit: "mg/dL" } as Contribution;
  const reference = factorScale("creatinine", result, 56, "2", String)!.read(result)!.nearest as number;
  // The comparison matches a member whose only result is the reference value.
  const evidence = { profile: { ...profile, age: 56 }, checkins: [{ date, smoking: "never" }],
    labs: [{ date, marker: "creatinine", value: 1.5, unit: "mg/dL" }] };
  const compared = targetHeadline(evidence, date, 56, "2", { key: "creatinine", value: reference, unit: "mg/dL" })!;
  expect(compared.tenths).toBe(Math.round(read(reference).age!.value * 10));
  expect(compared.tenths).toBeLessThan(Math.round(now.age!.value * 10) - 30);
  // Reaching the filtration target takes more off than reaching the creatinine reference, so it carries the number.
  expect(row("creatinine")).toMatchObject({ list: "needsWork", gain: null });
  expect(row("egfr").list).toBe("needsWork");
  expect(row("egfr").gain).toBeGreaterThanOrEqual(Math.round((exact(evidence) - compared.value) * 10) / 10);
  expect(now.factors.filter(f => f.gain !== null).map(f => f.key)).toEqual(["egfr"]);
});

it("calls a lab moving out of its healthy side worse and a move inside it neither", () => {
  const earlier = "2031-10-13";
  function change(before: number, now: number) {
    return buildViews(input({ profile, joined: earlier, checkins: [{ date, smoking: "never" }],
      labs: [{ date: earlier, marker: "albumin", value: before, unit: "g/dL" }, { date, marker: "albumin", value: now, unit: "g/dL" }],
    })).you.factors.find(f => f.key === "albumin")!;
  }
  expect(change(4.9, 3.9)).toMatchObject({ list: "needsWork", change: { direction: "down", better: false } });
  expect(change(3.9, 4.9)).toMatchObject({ list: "healthy", change: { direction: "up", better: true } });
  expect(change(4.5, 5.5).change?.better ?? null).toBeNull();
});

it("says how a row moved only when it has a bar to read the move against", () => {
  const earlier = "2031-10-13";
  const you = buildViews(input({ profile: { ...profile, age: 55 }, joined: earlier, checkins: [{ date, smoking: "never" }],
    labs: [
      { date: earlier, marker: "urine_acr", value: 80, unit: "mg/g" }, { date, marker: "urine_acr", value: 40, unit: "mg/g" },
      { date: earlier, marker: "albumin", value: 4.9, unit: "g/dL" }, { date, marker: "albumin", value: 3.9, unit: "g/dL" },
    ] })).you;
  const row = (key: string) => you.factors.find(f => f.key === key)!;
  // The urine albumin ratio halved, but nothing draws it a bar.
  expect(row("acr")).toMatchObject({ value: "40", list: "needsWork", bar: null });
  expect(row("acr")).not.toHaveProperty("change");
  const albumin = row("albumin");
  expect(albumin.change).toEqual({ from: "4.9", direction: "down", better: false });
  expect(albumin.bar!.from).toBeGreaterThan(albumin.bar!.you);
});

it("writes steps a day as whole numbers in the row, its earlier value and the Fitness page, and in thousands on its bar", () => {
  const joined = offset(date, -200), earlier = offset(date, -182);
  // Eight readings in each nine-day window put the engine's median on a half step.
  const missed = [offset(date, -2), offset(earlier, -2)];
  const metrics = Array.from({ length: 201 }, (_, i) => ({ date: offset(joined, i), key: "steps", method: "device",
    provider: "garmin", unit: "steps", value: (i > 100 ? 7412 : 5210) + (i % 2) })).filter(r => !missed.includes(r.date));
  const evidence = adapt({ profile, joined, metrics, checkins: [{ date, smoking: "never" }] });
  expect(snapshot(evidence, date, profile.age, "2").steps).toMatchObject({ value: 7412.5, unit: "steps/day" });
  const views = buildViews(input(evidence));
  const steps = views.you.factors.find(f => f.key === "steps")!;
  expect(steps).toMatchObject({ value: "7,413", unit: "steps a day", change: { from: "5,211", direction: "up", better: true } });
  expect(steps.bar!.from).toBeLessThan(steps.bar!.you);
  expect(steps.bar).toMatchObject({ youText: "7.4k", labels: [{ text: "11k" }] });
  expect(views.fitness.hero).toMatchObject({ value: "7,413", unit: "steps a day" });
});

it("judges photo-credited step days on the scale that scores them", () => {
  function steps(age: number, goal: number) {
    const habits = Array.from({ length: 28 }, (_, i) => ({ date: offset(date, -i), type: "step_goal", goal_steps: goal,
      done: true, verified_by: "photo" }));
    const you = buildCurrentViews(input({ profile: { ...profile, age }, checkins: [{ date, smoking: "never" }], habits })).you;
    return { age: you.age!.value, ...you.factors.find(f => f.key === "steps")! };
  }
  const plateau = steps(59, 10_000), above = steps(59, 11_000);
  expect(plateau.age).toBe(above.age);
  expect(plateau).toMatchObject({ list: "healthy", gain: null });
  expect(plateau).toMatchObject({ value: "10,000", bar: { youText: "10k", labels: [{ text: "10k" }] } });
  expect(above).toMatchObject({ value: "11,000", bar: { youText: "11k" } });
  expect(steps(59, 7_000)).toMatchObject({ list: "needsWork", gain: 0.2, bar: { youText: "7k" } });
  // One decimal at every size, with a trailing zero dropped.
  expect([6_949, 9_949, 10_499, 11_600].map(goal => steps(59, goal).bar!.youText)).toEqual(["6.9k", "9.9k", "10.5k", "11.6k"]);
  // 9,960 would be cut to "10k", the plateau's label, without being 10,000. It is written whole.
  expect(steps(59, 9_960)).toMatchObject({ list: "needsWork", bar: { youText: "9,960", labels: [{ text: "10k" }] } });
  const edge = steps(60, 8_000);
  expect(edge).toMatchObject({ list: "healthy", gain: null });
  expect(edge.bar!.labels.map(l => l.text)).toEqual(["8k"]);
});

it("writes the member's value whole when its short text would read as a label for another value", () => {
  const wrist = (value: number) => {
    const metrics = Array.from({ length: 30 }, (_, i) => ({ date: offset(date, -i), key: "steps", method: "device",
      provider: "garmin", unit: "steps", value }));
    return buildCurrentViews(input(adapt({ profile, joined: offset(date, -40), metrics, checkins: [{ date, smoking: "never" }] })))
      .you.factors.find(f => f.key === "steps")!;
  };
  // At 54 a wrist's plateau is 11,000 steps, and the bar labels it "11k".
  expect(wrist(10_500)).toMatchObject({ value: "10,500", list: "needsWork", bar: { youText: "10.5k", labels: [{ text: "11k" }] } });
  expect(wrist(10_960)).toMatchObject({ value: "10,960", list: "needsWork", bar: { youText: "10,960", labels: [{ text: "11k" }] } });
  expect(wrist(11_000)).toMatchObject({ value: "11,000", list: "healthy", bar: { youText: "11k", labels: [{ text: "11k" }] } });
  expect(wrist(11_600).bar!.youText).toBe("11.6k");
  // A half rounds up as a decimal, so the cut text is the nearest tenth of a thousand.
  expect(wrist(8_850).bar!.youText).toBe("8.9k");
  expect(wrist(9_950).bar!.youText).toBe("10k");
  expect(wrist(10_950)).toMatchObject({ list: "needsWork", bar: { youText: "10,950", labels: [{ text: "11k" }] } });
});

it("tells two values that round to one text apart by the decimals it takes, on the label and under the dot", () => {
  const albumin = (value: number, age = 44, sex = "female", body?: MemberEvidence["body"]) => buildCurrentViews(input({
    profile: { age, sex }, checkins: [{ date, smoking: "never" }], body, labs: [{ date, marker: "albumin", value, unit: "g/dL" }],
  })).you.factors.find(f => f.key === "albumin")!;
  // At 44 a woman's albumin reference is a little over 4.2, and both write "4.2" at one decimal.
  const under = albumin(4.16);
  expect(under).toMatchObject({ value: "4.2", list: "needsWork", bar: { youText: "4.16", labels: [{ text: "4.21" }] } });
  expect(under.bar!.you).toBeLessThan(under.bar!.labels[0].at);
  // A finer value past the reference is written as finely as the label, so it reads above it where it sits.
  const over = albumin(4.23);
  expect(over).toMatchObject({ value: "4.2", list: "healthy", bar: { youText: "4.23", labels: [{ text: "4.21" }] } });
  expect(over.bar!.you).toBeGreaterThan(over.bar!.labels[0].at);
  // One more decimal is not always enough.
  const close = albumin(4.214);
  expect(close).toMatchObject({ value: "4.2", list: "healthy", bar: { youText: "4.214" } });
  expect(Number(close.bar!.labels[0].text)).toBeLessThan(4.214);
  expect(close.bar!.you).toBeGreaterThan(close.bar!.labels[0].at);
  // Two values that still read alike three decimals on are one place, and share the row's text.
  const on = albumin(4.21004);
  expect(on).toMatchObject({ value: "4.2", list: "healthy", bar: { youText: "4.2", labels: [{ text: "4.2" }] } });
  expect(Math.abs(on.bar!.you - on.bar!.labels[0].at)).toBeLessThan(1e-4);
  // At 37 a man's reference is a little under 4.5, and a value just under it rounds up to the same text.
  const short = albumin(4.46, 37, "male", [{ date, bmi: 23 }]);
  expect(short).toMatchObject({ value: "4.5", list: "needsWork", bar: { youText: "4.46", labels: [{ text: "4.48" }] } });
  expect(short.bar!.you).toBeLessThan(short.bar!.labels[0].at);
  // A value that reads differently leaves the label at the row's own decimals.
  expect(albumin(4.3)).toMatchObject({ list: "healthy", bar: { youText: "4.3", labels: [{ text: "4.2" }] } });
  // The member's own number gets the decimal when the label is the round one.
  const bmi = (value: number) => buildCurrentViews(input({ profile, body: [{ date, bmi: value }], checkins: [{ date, smoking: "never" }] }))
    .you.factors.find(f => f.key === "bmi")!;
  expect(bmi(25.04)).toMatchObject({ value: "25", list: "needsWork", bar: { youText: "25.04", labels: [{ text: "20" }, { text: "25" }] } });
  expect(bmi(24.96)).toMatchObject({ value: "25", list: "healthy", bar: { youText: "24.96" } });
  expect(bmi(25)).toMatchObject({ value: "25", list: "healthy", bar: { youText: "25", labels: [{ text: "20" }, { text: "25" }] } });
});

it("reads the number under the dot and each label in the order they sit, for a lab value planted beside every edge", () => {
  const number = (text: string) => Number(text.replace(/[,%]/g, ""));
  let bars = 0;
  for (const [marker, [key, unit]] of Object.entries(model.labs)) {
    const range = lookup(model.targets, key)?.bar;
    if (!range) continue;
    for (const sex of ["male", "female"]) for (const age of [37, 44, 62]) {
      const evidence = (value: number) => ({ profile: { age, sex }, checkins: [{ date, smoking: "never" }],
        labs: [{ date, marker, value, unit }] });
      const row = (value: number) => buildCurrentViews(input(evidence(value))).you.factors
        .find(f => f.group === "blood" && f.bar && !f.bar.stepped);
      // The scale's own labels, written in full: a bar drawn from what the engine charges can be on a grown range.
      const code = sex === "male" ? "1" : "2", measured = snapshot(evidence((range[0] + range[1]) / 2), date, age, code)[key];
      const edges = measured ? factorScale(key, measured, age, code, String)?.bar?.labels.map(label => Number(label.text)) ?? [] : [];
      // Finer than the row writes, on each side of the edge: within the same text, the next text, and well clear.
      for (const edge of edges) for (const step of [-0.3, -0.031, -0.011, -0.004, 0.004, 0.011, 0.031, 0.3]) {
        const bar = row(Number((edge + step).toFixed(3)))?.bar;
        if (!bar || bar.you === 0 || bar.you === 1) continue;
        bars++;
        for (const label of bar.labels) {
          const place = [key, sex, age, edge + step, bar.youText, label.text].join(" ");
          if (Math.abs(label.at - bar.you) > 1e-3) expect(bar.youText, place).not.toBe(label.text);
          if (Math.abs(label.at - bar.you) > 1e-9)
            expect(Math.sign(number(bar.youText!) - number(label.text)), place).toBe(Math.sign(bar.you - label.at));
        }
      }
    }
  }
  expect(bars).toBeGreaterThan(300);
});

it("puts a reading on the better side of its reference in Healthy and draws a bar only when the dot agrees", () => {
  const read = (rdw: number, state: "ready" | "building" = "ready") => buildCurrentViews(input({ profile,
    checkins: state === "ready" ? [{ date, smoking: "never" }] : [],
    labs: [{ date, marker: "rdw", value: rdw, unit: "%" }] })).you;
  const low = read(11.8).factors.find(f => f.key === "rdw")!;
  expect(low).toMatchObject({ list: "healthy", gain: null });
  expect(barAgrees(low.bar!, low.bar!.you, "healthy")).toBe(true);
  const high = read(15.5).factors.find(f => f.key === "rdw")!;
  expect(high.list).toBe("needsWork");
  expect(high.gain).toBeGreaterThan(0);
  const zones = [{ to: 0.4, tone: "healthy" as const }, { to: 1, tone: "off" as const }];
  expect([barAgrees({ zones }, 0.4, "healthy"), barAgrees({ zones }, 0.4, "needsWork"), barAgrees({ zones }, 0.41, "healthy")])
    .toEqual([true, true, false]);
});

/** A member who holds one blood result, and an earlier one when `before` is given. */
function oneLab(marker: string, unit: string, value: number, sex = "male", before?: number, age = 55): MemberEvidence {
  const earlier = "2031-10-13";
  return { profile: { age, sex }, joined: earlier, checkins: [{ date, smoking: "never" }],
    labs: [...(before === undefined ? [] : [{ date: earlier, marker, value: before, unit }]), { date, marker, value, unit }] };
}
function rowOf(key: string, evidence: MemberEvidence, history = false) {
  return (history ? buildViews(input(evidence)) : buildCurrentViews(input(evidence))).you.factors.find(f => f.key === key)!;
}
const tones = (row: Factor) => row.bar?.zones.map(zone => zone.tone);

/** The member's own lab report of a draw: its range when it gives one, and the flag that range gives. */
function labDraw(marker: string, value: number, unit: string, range?: LabBounds, day = date): MarkerInput {
  const modelKey = lookup(model.labs, marker)?.[0] ?? marker;
  return { date: day, key: marker, label: youLabel(modelKey)!, value, unit, system: "Blood",
    flag: range ? labFlag(value, null, range) : null, ...(range && { range }), modelKey, analyte: modelKey };
}
/** One lab result's row, read beside the lab's own report of it. */
function reported(marker: string, unit: string, value: number, range?: LabBounds) {
  const markers = [labDraw(marker, value, unit, range)];
  return buildCurrentViews(input(oneLab(marker, unit, value), date, markers)).you.factors
    .find(f => f.key === publicFactorKey(markers[0].modelKey!))!;
}

/** The tone of the zone a bar's dot sits in, or both where it sits on the line between two. */
function toneAt(bar: NonNullable<Factor["bar"]>, at = bar.you) {
  return bar.zones.flatMap((zone, i) => at >= (bar.zones[i - 1]?.to ?? 0) - 1e-9 && at <= zone.to + 1e-9 ? [zone.tone] : []).join("+");
}
const labels = (row: Factor) => row.bar?.labels.map(label => label.text);

it("lists a result its own lab flags high or low in Needs work with no credit in years, on a bar of the lab's own range", () => {
  // White cells and globulin are healthy anywhere under a reference, so a result under the lab's low edge sat at the green end.
  // Albumin is healthy anywhere over one, so a result over the lab's high edge sat at the other.
  for (const [marker, unit, value, range, drawn] of [
    ["wbc", "Thousand/uL", 3.6, { low: 3.8, high: 10.8 }, ["near", "healthy", "near"]],
    // Off starts at the target's own off line where that lies past the lab's limit, and never inside the lab's range.
    ["globulin", "g/dL", 1.6, { low: 2, high: 3.5 }, ["near", "healthy", "near", "off"]],
    ["albumin", "g/dL", 5.3, { low: 3.6, high: 5.1 }, ["near", "healthy", "near"]]] as const) {
    const unflagged = reported(marker, unit, value), row = reported(marker, unit, value, range);
    expect(unflagged).toMatchObject({ list: "healthy", gain: null });
    expect(toneAt(unflagged.bar!)).toContain("healthy");
    // The row says its lab flags it, so the app keeps it out of what keeps the member young. A flagged result earns
    // no years: the credit the model gives the same value unflagged is gone, and a row at zero is not featured.
    expect(unflagged.years).toBeLessThan(0);
    expect(row).toEqual({ ...unflagged, list: "needsWork", labFlag: value < range.low ? "low" : "high", bar: row.bar,
      years: 0, yearsText: "+0.0", featured: false });
    expect(tones(row)).toEqual(drawn);
    // Healthy runs exactly between the lab's two limits, each labelled where it sits.
    expect(labels(row)).toEqual([String(range.low), String(range.high)]);
    expect([row.bar!.zones[0].to, row.bar!.zones[1].to]).toEqual(row.bar!.labels.map(label => label.at));
    expect(toneAt(row.bar!)).toBe("near");
  }
  // A result the lab calls normal is listed as the model lists it, and one that costs years keeps them and its gain.
  expect(reported("wbc", "Thousand/uL", 5, { low: 3.8, high: 10.8 })).toMatchObject({ list: "healthy", gain: null });
  const high = reported("wbc", "Thousand/uL", 12.5, { low: 3.8, high: 10.8 });
  expect(high).toMatchObject({ list: "needsWork", gain: reported("wbc", "Thousand/uL", 12.5).gain, years: reported("wbc", "Thousand/uL", 12.5).years });
  expect(high.gain).toBeGreaterThan(0);
  // Past the lab's high a value under its last label's decimals is written with the decimals that tell them apart.
  expect(reported("wbc", "Thousand/uL", 10.84, { low: 3.8, high: 10.8 }).bar).toMatchObject({ youText: "10.84",
    labels: [{ text: "3.8" }, { text: "10.8" }] });
});

it("reads an eGFR worked out from newer creatinine against its lab's own range, never the older draw's flag", () => {
  const rate = "mL/min/1.73m2", earlier = "2032-02-01";
  const creatinine = { date, marker: "creatinine", value: 0.6, unit: "mg/dL" };
  const own = labDraw("creatinine", 0.6, "mg/dL", { low: 0.5, high: 1.05 });
  const read = (labs: Observation[], markers: MarkerInput[]) => buildCurrentViews(input({ profile,
    checkins: [{ date, smoking: "never" }], labs: [creatinine, ...labs] }, date, markers)).you.factors.find(f => f.key === "egfr")!;
  // The lab's own eGFR is from an earlier draw, so the row works the rate out from today's creatinine.
  const older = { date: earlier, marker: "egfr", value: 52, unit: rate };
  const worked = read([older], [own, labDraw("egfr", 52, rate, undefined, earlier)]);
  expect(worked).toMatchObject({ list: "healthy" });
  expect(Number(worked.value)).toBeGreaterThan(100);
  // The older draw was low against 60. The rate worked out today is read against the same 60, and is in range.
  const ranged = read([older], [own, labDraw("egfr", 52, rate, { low: 60 }, earlier)]);
  expect(ranged).toEqual({ ...worked, bar: ranged.bar });
  expect(labels(ranged)).toEqual(["60"]);
  expect(toneAt(ranged.bar!)).toBe("healthy");
  // Reported with today's creatinine, the lab's own eGFR is the reading the row reads, and its flag and range count.
  const same = { date, marker: "egfr", value: 115, unit: rate };
  const reportedRate = read([same], [own, labDraw("egfr", 115, rate)]);
  expect(reportedRate).toMatchObject({ value: "115", list: "healthy" });
  const flagged = read([same], [own, labDraw("egfr", 115, rate, { low: 60, high: 110 })]);
  expect(flagged).toEqual({ ...reportedRate, list: "needsWork", labFlag: "high", bar: flagged.bar });
  expect(labels(flagged)).toEqual(["60", "110"]);
  expect(toneAt(flagged.bar!)).toBe("near");
});

it("draws no band on a row or its result for a value on a limit its lab leaves out, which its flag puts outside", () => {
  const views = (value: number) => buildViews(input(oneLab("apob", "mg/dL", value), date,
    [labDraw("apob", value, "mg/dL", { high: 90, exclusive: true })]));
  // Under "<90", 90 is high, and a band would draw it on its green edge.
  const on = views(90);
  expect(on.markers.apob).toMatchObject({ flag: "high", labRange: null });
  const row = on.you.factors.find(f => f.key === "apob")!;
  expect(row.list).toBe("needsWork");
  expect(labels(row) ?? []).not.toContain("90");
  // Under it, the band is drawn on both.
  const under = views(89);
  expect(under.markers.apob).toMatchObject({ flag: "normal", labRange: { high: 90 } });
  expect(labels(under.you.factors.find(f => f.key === "apob")!)).toEqual(["90"]);
});

it("draws a lab's range on a bar the engine charges, off only from where a result costs a year", () => {
  // At 55 a lone ApoB result's cost rounds to a year from 143.12 on a bar from 40 to 160. The lab's limit is under 90.
  for (const value of [80, 110]) {
    const row = reported("apob", "mg/dL", value, { high: 90 });
    expect(tones(row)).toEqual(["healthy", "near", "off"]);
    expect(row.bar!.zones[0].to).toBeCloseTo((90 - 40) / 120, 9);
    expect(row.bar!.zones[1].to).toBeCloseTo((143.12 - 40) / 120, 3);
    expect(row.bar!.labels).toEqual([{ at: row.bar!.zones[0].to, text: "90" }]);
    expect(row.bar!.you).toBeCloseTo((value - 40) / 120, 9);
    expect(row.list).toBe(value < 90 ? "healthy" : "needsWork");
  }
});

it("sends a lab's range whatever the row's list says and gives one to a row the model draws none for", () => {
  // The lab calls this platelet count normal while the model charges it a little: the bar and the years disagree.
  const platelets = rowOf("platelets", oneLab("platelets", "Thousand/uL", 176, "female"));
  expect(platelets).toMatchObject({ list: "needsWork", bar: { labels: [{ text: "219" }, { text: "281" }] } });
  const own = buildCurrentViews(input(oneLab("platelets", "Thousand/uL", 176, "female"), date,
    [labDraw("platelets", 176, "Thousand/uL", { low: 140, high: 400 })])).you.factors.find(f => f.key === "platelets")!;
  expect(own).toMatchObject({ list: "needsWork", gain: platelets.gain, years: platelets.years });
  expect(labels(own)).toEqual(["140", "400"]);
  expect(toneAt(own.bar!)).toBe("healthy");
  // Beside ApoB and albumin the model draws sodium no bar. Its lab's range does.
  expect(labPanel(90, 140).factors.find(f => f.key === "sodium")!.bar).toBeNull();
  const sodium = buildCurrentViews(input(panelEvidence(90, 140), date, [labDraw("sodium", 140, "mmol/L", { low: 135, high: 146 })]))
    .you.factors.find(f => f.key === "sodium")!;
  expect(labels(sodium)).toEqual(["135", "146"]);
  expect(toneAt(sodium.bar!)).toBe("healthy");
});

it("gives each end of a lab's bar four percent of it, holds the reading on it, and never draws it below zero", () => {
  // White cells under 3.8 grow the bar from 4 down until the zone under the lab's low edge has its four percent.
  const wbc = reported("wbc", "Thousand/uL", 3.6, { low: 3.8, high: 10.8 });
  expect(wbc.bar!.labels[0].at).toBeCloseTo(0.04, 6);
  expect(wbc.bar!.you).toBeGreaterThan(0);
  // An albumin past the bar's end grows it to hold the reading.
  expect(reported("albumin", "g/dL", 5.3, { low: 3.6, high: 5.1 }).bar!.you).toBe(1);
  // A range from zero would grow the bar below it, so the bar starts at zero, where its first label sits.
  const crp = reported("hs_crp", "mg/L", 0.5, { low: 0, high: 3 });
  expect(crp.bar!.labels).toEqual([{ at: 0, text: "0" }, { at: expect.closeTo(0.3, 9), text: "3" }]);
  expect(crp.bar!.zones[0]).toEqual({ to: crp.bar!.labels[1].at, tone: "healthy" });
});

it("reads a move on a lab's range: into what the lab flags is worse, out of it better, and inside it neither", () => {
  const earlier = "2031-10-13", range = { low: 3.6, high: 5.1 };
  const change = (before: number, now: number) => rowOf("albumin", oneLab("albumin", "g/dL", now, "male", before), true);
  const moved = (before: number, now: number) => buildViews(input(oneLab("albumin", "g/dL", now, "male", before), date,
    [labDraw("albumin", before, "g/dL", range, earlier), labDraw("albumin", now, "g/dL", range)])).you.factors.find(f => f.key === "albumin")!;
  // The model calls more albumin better, but past the lab's high it is flagged.
  expect(change(3.9, 5.3).change?.better).toBe(true);
  expect(moved(3.9, 5.3)).toMatchObject({ list: "needsWork", change: { from: "3.9", direction: "up", better: false } });
  expect(moved(5.3, 4.4)).toMatchObject({ change: { from: "5.3", direction: "down", better: true } });
  expect(moved(3.8, 4.6).change?.better ?? null).toBeNull();
  // Both flagged: closer to the lab's range is better.
  expect(moved(5.9, 5.3).change?.better).toBe(true);
  // The earlier reading sits on the lab's bar as the current one does.
  const row = moved(3.9, 5.3);
  expect(row.bar!.from).toBeCloseTo(row.bar!.labels[0].at + (3.9 - 3.6) / (5.1 - 3.6) * (row.bar!.labels[1].at - row.bar!.labels[0].at), 9);
});

it("writes a lab's limits as the row writes its value, so a range converted from other units reads short", () => {
  /** Where a bar's green starts and ends. */
  const green = (bar: NonNullable<Factor["bar"]>) => {
    const i = bar.zones.findIndex(zone => zone.tone === "healthy");
    return [bar.zones[i - 1]?.to ?? 0, bar.zones[i].to];
  };
  const glucose = (range: LabBounds) => buildCurrentViews(input({ profile: { age: 55, sex: "male" }, checkins: [{ date, smoking: "never" }],
    labs: [{ date, marker: "glucose", value: 92, unit: "mg/dL", fasting: true }] }, date, [labDraw("fasting_glucose", 92, "mg/dL", range)]))
    .you.factors.find(f => f.key === publicFactorKey("fasting_glucose"))!;
  // Each lab gave its range in SI units (µmol/L, nmol/L, mmol/L), converted as the vault converts it.
  for (const [row, written] of [
    [reported("creatinine", "mg/dL", 0.9, { low: 62 / 88.4, high: 106 / 88.4 }), ["0.7", "1.2"]],
    [glucose({ low: 3.9 * 18.0182, high: 5.5 * 18.0182 }), ["70.3", "99.1"]],
    [reported("non_hdl", "mg/dL", 120, { high: 3.4 * 38.67 }), ["131"]],
    [reported("vitamin_d_25oh", "ng/mL", 40, { low: 75 / 2.496, high: 250 / 2.496 }), ["30", "100"]],
  ] as const) {
    expect(labels(row)).toEqual(written);
    // Green still runs exactly to each converted limit, where its label sits.
    const ends = green(row.bar!), at = row.bar!.labels.map(label => label.at);
    expect(written.length === 2 ? ends : [ends[1]]).toEqual(at);
  }
  // A value that reads like a label it does not equal is told apart by one more decimal than the row writes: a
  // printed 100 is whole, so the label reads "100.2".
  expect(reported("vitamin_d_25oh", "ng/mL", 100, { low: 75 / 2.496, high: 250 / 2.496 }).bar)
    .toMatchObject({ youText: "100", labels: [{ text: "30" }, { text: "100.2" }] });
});

it("reads a value Murph works out from a newer draw against the range its lab gave the same test, never that report's flag", () => {
  const older = "2031-12-01", man = { age: 55, sex: "male" }, checkins = [{ date, smoking: "never" }];
  const lipids = [{ date, marker: "total_cholesterol", value: 200, unit: "mg/dL", draw_id: "today" },
    { date, marker: "hdl", value: 50, unit: "mg/dL", draw_id: "today" }];
  const nonHdl = (labs: Observation[], markers: MarkerInput[]) => buildCurrentViews(input({ profile: man, checkins, labs }, date, markers))
    .you.factors.find(f => f.key === publicFactorKey("non_hdl"))!;
  // An older draw reported non-HDL at 120, in range under 140. Today's 150 is worked out from today's draw, and over it.
  const report = { date: older, marker: "non_hdl", value: 120, unit: "mg/dL", draw_id: "older" };
  const worked = nonHdl([report, ...lipids], [labDraw("non_hdl", 120, "mg/dL", undefined, older)]);
  expect(worked.value).toBe("150");
  const over = nonHdl([report, ...lipids], [labDraw("non_hdl", 120, "mg/dL", { high: 140 }, older)]);
  expect(over).toMatchObject({ value: "150", list: "needsWork" });
  expect(labels(over)).toEqual(["140"]);
  expect(toneAt(over.bar!)).toBe("near");
  // Reported on today's draw, the lab's non-HDL is the reading the row reads, and its range counts.
  const today = nonHdl([...lipids, { ...report, date, value: 150, draw_id: "today" }], [labDraw("non_hdl", 150, "mg/dL", { high: 140 })]);
  expect(labels(today)).toEqual(["140"]);
  expect(toneAt(today.bar!)).toBe("near");
  // Insulin resistance worked out from today's glucose and insulin has no report in the unit it is written in, so
  // an older one never gives it a flag or a range.
  const homa = (markers: MarkerInput[]) => buildCurrentViews(input({ profile: man, checkins,
    labs: [{ date, marker: "glucose", value: 90, unit: "mg/dL", fasting: true, panel_id: "draw" },
      { date, marker: "insulin", value: 9, unit: "uIU/mL", fasting: true, panel_id: "draw" }] }, date, markers))
    .you.factors.find(f => f.key === "insulinResistance")!;
  const unflagged = homa([labDraw("homa_ir", 2, "", undefined, older)]);
  expect(unflagged).toMatchObject({ value: "2", list: "healthy" });
  expect(homa([labDraw("homa_ir", 2, "", { high: 1.9 }, older)])).toEqual(unflagged);
});

it("answers a what-if on a result that earns no years with the years the other value earns", () => {
  const man = { age: 55, sex: "male" }, checkins = [{ date, smoking: "never" }];
  type Member = ReturnType<typeof input>;
  const member = (labs: Observation[], markers?: MarkerInput[]) => input({ profile: man, checkins, labs }, date, markers);
  /** The age with one row's value swapped, or as it stands. */
  const what = (m: Member, key: string, value?: number) => {
    const now = score(m.evidence, date)!;
    return targetHeadline(m.evidence, date, now.age, now.sex, value === undefined ? undefined : { key, value, unit: now.rows[key].unit })!;
  };
  const rowOn = (m: Member, key: string) => buildCurrentViews(m).you.factors.find(f => f.key === publicFactorKey(key))!;
  const tenth = (now: number, then: number) => Math.round((now - then) * 10 + 1e-9) / 10;
  const nearest = (m: Member, key: string) => {
    const now = score(m.evidence, date)!;
    return Number(factorScale(key, now.rows[key], now.age, now.sex, String)!.read(now.rows[key])!.nearest);
  };

  // Under its lab's low limit, on a curve that still credits it and holds it healthy: nothing to gain is shown.
  const alp = [{ date, marker: "alp", value: 30, unit: "U/L" }];
  const plain = member(alp), low = member(alp, [labDraw("alp", 30, "U/L", { low: 36, high: 130 })]);
  expect(what(plain, "alp").rows.alp.years).toBeLessThan(0);
  expect(rowOn(low, "alp")).toMatchObject({ years: 0, gain: null, list: "needsWork", labFlag: "low" });
  // Asked at the result's own number, the row is the flagged one.
  for (const value of [undefined, 30]) expect(what(low, "alp", value).rows.alp.years).toBe(0);
  // At another number no result holds, no flag applies, and the age is the one the model gives that number. The
  // engine holds no range for a printed result, so that is so even at 33, still under this lab's limit.
  for (const value of [33, 60, 140]) expect(what(low, "alp", value).value).toBe(what(plain, "alp", value).value);

  // Over its lab's limit and short of the model's target: the gain is the whole of what the target earns, more than
  // the same result unflagged, because the age shown now no longer holds the credit.
  const ldl = [{ date, marker: "ldl", value: 105.63, unit: "mg/dL" }];
  const unflagged = member(ldl), high = member(ldl, [labDraw("ldl", 105.63, "mg/dL", { high: 100 })]);
  const target = nearest(high, "ldl");
  expect(labFlag(target, null, { high: 100 })).toBe("normal");
  expect(rowOn(unflagged, "ldl").years).toBeLessThan(0);
  expect(rowOn(high, "ldl")).toMatchObject({ years: 0, list: "needsWork", labFlag: "high",
    gain: tenth(what(high, "ldl").value, what(unflagged, "ldl", target).value) });
  expect(rowOn(high, "ldl").gain!).toBeGreaterThan(rowOn(unflagged, "ldl").gain ?? 0);
  expect(what(high, "ldl", target).value).toBe(what(unflagged, "ldl", target).value);

  // Worked out from today's parts, and over the range an earlier report printed for the same test. A what-if is read
  // against that range at the value asked: still over it earns nothing, on or under it earns what the model gives.
  const older = "2031-12-01";
  const lipids = [{ date: older, marker: "non_hdl", value: 120, unit: "mg/dL", draw_id: "older" },
    { date, marker: "total_cholesterol", value: 190, unit: "mg/dL", draw_id: "today" },
    { date, marker: "hdl", value: 55, unit: "mg/dL", draw_id: "today" }];
  const free = member(lipids), over = member(lipids, [labDraw("non_hdl", 120, "mg/dL", { high: 129 }, older)]);
  expect(what(free, "non_hdl").rows.non_hdl).toMatchObject({ value: 135 });
  expect(what(free, "non_hdl").rows.non_hdl.years).toBeLessThan(0);
  expect(rowOn(over, "non_hdl")).toMatchObject({ value: "135", years: 0, list: "needsWork", labFlag: "high" });
  for (const value of [undefined, 135, 131]) expect(what(over, "non_hdl", value).rows.non_hdl.years).toBe(0);
  for (const value of [129, 120, 100]) {
    expect(what(over, "non_hdl", value).rows.non_hdl.years).toBeLessThan(0);
    expect(what(over, "non_hdl", value).value).toBe(what(free, "non_hdl", value).value);
  }
  // Its gain is what the model's target earns under that range, and nothing where the target is over it too.
  const edge = nearest(over, "non_hdl");
  expect(rowOn(over, "non_hdl").gain ?? 0).toBe(Math.max(0, tenth(what(over, "non_hdl").value, what(over, "non_hdl", edge).value)));
});

it("shows the flag the age read where the draws alone cannot tell whether the model worked a value out", () => {
  const rate = "mL/min/1.73m2", older = "2032-01-10", checkins = [{ date, smoking: "never" }];
  const row = (key: string, age: number, labs: Observation[], markers: MarkerInput[]) =>
    buildCurrentViews(input({ profile: { age, sex: "male" }, checkins, labs }, date, markers)).you.factors.find(f => f.key === key)!;
  const credited = { list: "healthy", yearsText: expect.stringMatching(/^−/) }, none = { years: 0, list: "needsWork" };
  // A lab's own eGFR, with a result drawn later that the model works no rate out from: a cystatin C with no
  // creatinine, or a creatinine whose rate falls outside what the row holds. The row still shows the lab's eGFR, so
  // its flag is that report's own, as the age read it, whatever the report's range would say of the same number.
  const printed = { date: older, marker: "egfr", value: 96, unit: rate };
  for (const later of [{ date, marker: "cystatin_c", value: 0.9, unit: "mg/L" }, { date, marker: "creatinine", value: 0.05, unit: "mg/dL" }]) {
    const egfr = (report: MarkerInput) => row("egfr", 72, [printed, later], [report]);
    const high = egfr({ ...labDraw("egfr", 96, rate, undefined, older), flag: "high" });
    expect(high).toMatchObject({ ...none, value: "96", labFlag: "high" });
    const normal = egfr({ ...labDraw("egfr", 96, rate, { low: 60, high: 90 }, older), flag: "normal" });
    expect(normal).toMatchObject({ ...credited, value: "96" });
    expect(normal.labFlag).toBeUndefined();
  }
  // The model always works insulin resistance out, so a lab's own print of the same number gives its range and
  // never its flag: flagged with no range it earns its credit unflagged, and called normal under its range it does not.
  const pair = [{ date, marker: "glucose", value: 81, unit: "mg/dL", fasting: true, panel_id: "draw" },
    { date, marker: "insulin", value: 3, unit: "uIU/mL", fasting: true, panel_id: "draw" }];
  const homa = (report: MarkerInput) => row("insulinResistance", 72, pair, [report]);
  const flagOnly = homa({ ...labDraw("homa_ir", 0.6, "index"), flag: "low" });
  expect(flagOnly).toMatchObject({ ...credited, value: "0.6" });
  expect(flagOnly.labFlag).toBeUndefined();
  expect(homa({ ...labDraw("homa_ir", 0.6, "index", { low: 1, high: 2.5 }), flag: "normal" })).toMatchObject({ ...none, labFlag: "low" });
  // Non-HDL worked out today to the very number an older report printed and flagged: the older flag is not its flag.
  const lipids = [{ date: older, marker: "non_hdl", value: 135, unit: "mg/dL", draw_id: "older" },
    { date, marker: "total_cholesterol", value: 190, unit: "mg/dL", draw_id: "today" }, { date, marker: "hdl", value: 55, unit: "mg/dL", draw_id: "today" }];
  const same = row("cholesterol", 55, lipids, [{ ...labDraw("non_hdl", 135, "mg/dL", undefined, older), flag: "high" }]);
  expect(same).toMatchObject({ value: "135", yearsText: expect.stringMatching(/^−/) });
  expect(same.labFlag).toBeUndefined();
  // With only a newer HDL the model reads the older report, and its flag is the row's.
  expect(row("cholesterol", 55, [lipids[0], lipids[2]], [{ ...labDraw("non_hdl", 135, "mg/dL", undefined, older), flag: "high" }]))
    .toMatchObject({ ...none, value: "135", labFlag: "high" });
});

it("lists a result its lab flags with no range it can read in Needs work, with no bar where the model's green holds it", () => {
  // A lab whose range could not be read or converted still flags the result, so the model's green cannot hold it.
  const flagOnly = (marker: string, unit: string, value: number, before: number, flag?: "high" | "low") =>
    buildViews(input(oneLab(marker, unit, value, "male", before), date, flag ? [{ ...labDraw(marker, value, unit), flag }] : []))
      .you.factors.find(f => f.key === publicFactorKey(lookup(model.labs, marker)?.[0] ?? marker))!;
  const unflagged = flagOnly("wbc", "Thousand/uL", 3.6, 5);
  expect(toneAt(unflagged.bar!)).toBe("healthy");
  expect(unflagged.change).toMatchObject({ from: "5", direction: "down" });
  // Its bar goes, and with it the words on how it moved.
  const wbc = flagOnly("wbc", "Thousand/uL", 3.6, 5, "low");
  expect(wbc).toMatchObject({ list: "needsWork", gain: null, bar: null });
  expect(wbc.change ?? null).toBeNull();
  // Where the model's own bar already puts the dot outside green, the bar stays.
  const a1c = flagOnly("hba1c", "%", 5.9, 5.8, "high");
  expect(a1c).toMatchObject({ list: "needsWork", bar: { labels: [{ text: "5.7%" }] } });
  expect(toneAt(a1c.bar!)).toBe("near");
});

it("keeps the lab's limit nearer the reading where its two labels would crowd", () => {
  // At 60 the bar grows so far that 3.8 and 10.8 sit under 0.12 apart: the high limit, beside the reading, stays.
  const high = reported("wbc", "Thousand/uL", 60, { low: 3.8, high: 10.8 });
  expect(labels(high)).toEqual(["10.8"]);
  expect(high.bar!.labels[0].at).toBe(high.bar!.zones[1].to);
  // Under the low limit the low one stays.
  expect(labels(reported("hs_crp", "mg/L", 0.05, { low: 0.1, high: 0.3 }))).toEqual(["0.1"]);
});

it("draws a single value's bar from what the engine charges when its target draws none", () => {
  // ApoB names no better side. At 55 a lone result's cost rounds to no tenth up to 101.32 and to a year from 143.12.
  const [low, over, far] = [80, 110, 150].map(value => rowOf("apob", oneLab("apob", "mg/dL", value)));
  for (const row of [low, over, far]) {
    expect(tones(row)).toEqual(["healthy", "near", "off"]);
    // From 100 the label is the whole number, and it sits where that number does.
    expect(row.bar!.labels).toEqual([{ at: (101 - 40) / 120, text: "101" }]);
  }
  const [healthy, near] = low.bar!.zones.map(zone => zone.to);
  expect([healthy, near]).toEqual([(101.32 - 40) / 120, (143.12 - 40) / 120]);
  expect(low).toMatchObject({ list: "healthy", gain: null, bar: { you: 40 / 120, youText: "80" } });
  expect(over).toMatchObject({ list: "needsWork", gain: 0.2, bar: { you: 70 / 120 } });
  expect(far.gain).toBeGreaterThanOrEqual(1);
  expect(far.bar!.you).toBeGreaterThan(near);
  // The gain is priced against the reference, which sits inside Healthy and is not printed.
  const result = { value: 150, unit: "mg/dL" } as Contribution;
  const reference = factorScale("apob", result, 55, "1", String)!.read(result)!.nearest as number;
  expect(reference).toBeLessThan(101.32);
  expect(factorScale("apob", result, 55, "1", String)!.priced).toEqual({ stepped: false,
    lines: [{ value: 101.32, years: 0.05, away: 1 }, { value: 143.12, years: 0.95, away: 1 }] });
  // An edge that would read 100 is written whole too, as the last whole number before it: at 35 and a half a man's
  // ApoB edge is 99.95, and 100 would name a value past it.
  const younger = buildCurrentViews(input({ profile: { age: 35, sex: "male", age_as_of: offset(date, -175) },
    checkins: [{ date, smoking: "never" }], labs: [{ date, marker: "apob", value: 80, unit: "mg/dL" }] })).you.factors.find(f => f.key === "apob")!;
  expect(younger.bar!.labels).toEqual([{ at: (99 - 40) / 120, text: "99" }]);
  expect(younger.bar!.zones[0].to).toBeLessThan(0.5);
  // A whole label keeps the same-text rules: a value that would also read "101" is written finer, in order.
  for (const [value, text] of [[100.96, "100.96"], [101.04, "101.04"]] as const) {
    const row = rowOf("apob", oneLab("apob", "mg/dL", value));
    expect(row).toMatchObject({ list: "healthy", bar: { youText: text, labels: [{ text: "101" }] } });
    expect(Math.sign(row.bar!.you - row.bar!.labels[0].at)).toBe(Math.sign(value - 101));
  }
  // A marker scored in steps goes from Healthy straight to a year.
  const crp = rowOf("inflammation", oneLab("hs_crp", "mg/L", 5));
  expect(tones(crp)).toEqual(["healthy", "off"]);
  expect(crp.gain).toBeGreaterThanOrEqual(1);
  expect(crp.bar).toMatchObject({ labels: [{ at: crp.bar!.zones[0].to, text: "3" }] });
  expect(rowOf("inflammation", oneLab("hs_crp", "mg/L", 1))).toMatchObject({ list: "healthy", bar: { youText: "1" } });
});

it("draws insulin resistance from what the engine charges, worked out from a fasting glucose and insulin drawn together", () => {
  const homa = (insulin: number) => rowOf("insulinResistance", { profile: { age: 55, sex: "male" }, checkins: [{ date, smoking: "never" }],
    labs: [{ date, marker: "glucose", value: 90, unit: "mg/dL", fasting: true, panel_id: "draw" },
      { date, marker: "insulin", value: insulin, unit: "uIU/mL", fasting: true, panel_id: "draw" }] });
  // At 55 a man's estimate costs nothing up to about 3.1, and never a year on its scale, so the bar has no off zone.
  const [low, high] = [homa(9), homa(20)];
  for (const row of [low, high]) expect(tones(row)).toEqual(["healthy", "near"]);
  expect(low).toMatchObject({ list: "healthy", gain: null, bar: { youText: "2", labels: [{ text: "3.1" }] } });
  expect(high).toMatchObject({ list: "needsWork", gain: 0.2, bar: { youText: "4.4", labels: [{ text: "3.1" }] } });
  expect(high.bar!.you).toBeGreaterThan(high.bar!.zones[0].to);
});

it("labels a band that costs on both sides at its two edges, or once at its middle when they would crowd", () => {
  const potassium = (value: number) => rowOf("potassium", oneLab("potassium", "mmol/L", value));
  // A woman of 55 has healthy platelets from a little over 218 to a little under 282: each edge is labelled with the
  // whole number just inside it, so neither names a value that is not healthy.
  const woman = rowOf("platelets", oneLab("platelets", "Thousand/uL", 170, "female"));
  expect(tones(woman)).toEqual(["near", "healthy", "near"]);
  expect(woman.bar!.labels).toEqual([{ at: (219 - 150) / 230, text: "219" }, { at: (281 - 150) / 230, text: "281" }]);
  // A man's run from a little over 236 to a little under 264. The whole numbers just inside, 237 and 263, would sit
  // under 0.12 of the bar apart, so the band is labelled once, at its middle.
  const count = rowOf("platelets", oneLab("platelets", "Thousand/uL", 170));
  expect(tones(count)).toEqual(["near", "healthy", "near"]);
  expect(count.bar!.labels).toEqual([{ at: (250 - 150) / 230, text: "250" }]);
  expect(count).toMatchObject({ list: "needsWork", gain: 0.5 });
  // A man of 45 has healthy chloride from 100.55 to 103.45: its edges are 0.12 of the bar apart, but 101 and 103 are
  // not, so it is labelled once at its middle rather than at one edge alone.
  const chloride = rowOf("chloride", oneLab("chloride", "mmol/L", 102, "male", undefined, 45));
  const band = chloride.bar!.zones.findIndex(zone => zone.tone === "healthy");
  const [opens, closes] = [chloride.bar!.zones[band - 1].to, chloride.bar!.zones[band].to];
  expect(closes - opens).toBeGreaterThan(0.12);
  expect(chloride.bar!.labels).toEqual([{ at: expect.closeTo((opens + closes) / 2, 9), text: "102" }]);
  // Potassium's band is under 0.12 of its bar, so it is labelled once, at its middle.
  const steady = potassium(4.2);
  expect(tones(steady)).toEqual(["off", "near", "healthy", "near", "off"]);
  const [, start, end] = steady.bar!.zones.map(zone => zone.to);
  expect(end - start).toBeLessThan(0.12);
  expect(steady.bar!.labels).toEqual([{ at: expect.closeTo((start + end) / 2, 12), text: "4.2" }]);
  expect(steady).toMatchObject({ list: "healthy", gain: null, bar: { youText: "4.2" } });
  expect(potassium(3.6)).toMatchObject({ list: "needsWork", gain: 0.5 });
  expect(potassium(5.3).gain).toBeGreaterThanOrEqual(1);
  // Sodium's band is under 0.12 of its bar, so it carries one number: the value the model scores best.
  const sodium = (value: number, sex = "male") => rowOf("sodium", oneLab("sodium", "mmol/L", value, sex));
  const best = sodium(140);
  expect(tones(best)).toEqual(["off", "near", "healthy", "near", "off"]);
  const [, from, to] = best.bar!.zones.map(zone => zone.to);
  expect(to - from).toBeLessThan(0.12);
  expect(best.bar!.labels).toHaveLength(1);
  expect(best.bar!.labels[0].text).toBe("140");
  expect(best.bar!.labels[0].at).toBeCloseTo((from + to) / 2, 12);
  expect(best).toMatchObject({ list: "healthy", bar: { youText: "140" } });
  expect(best.bar!.you).toBeCloseTo(best.bar!.labels[0].at, 9);
  expect(sodium(137.5)).toMatchObject({ list: "needsWork", gain: 0.8 });
  const low = sodium(129);
  expect(low.gain).toBeGreaterThanOrEqual(1);
  expect(low.bar!.you).toBeLessThan(low.bar!.zones[0].to);
});

it("draws no bar where the engine charges nothing or the bar could not show it", () => {
  // Urea and ferritin cost nothing on either side, so they have no row at all and stay on the blood page.
  expect(rowOf("bun", oneLab("bun", "mg/dL", 30))).toBeUndefined();
  expect(rowOf("ferritin", oneLab("ferritin", "ng/mL", 200))).toBeUndefined();
  // A urine albumin ratio is healthy under half a percent of its scale, which cannot grow past zero.
  const ratio = rowOf("acr", oneLab("urine_acr", "mg/g", 40));
  expect(ratio).toMatchObject({ list: "needsWork", bar: null });
  expect(ratio.gain).toBeGreaterThanOrEqual(1);
  // A woman's healthy sodium band at 55 is under four percent of the bar.
  expect(rowOf("sodium", oneLab("sodium", "mmol/L", 133, "female"))).toMatchObject({ list: "needsWork", bar: null });
});

it("grows a bar drawn from what the engine charges until each end zone has four percent of it", () => {
  // A woman's homocysteine is healthy to 7.6 at 55, under four percent into a scale that starts at 7.
  const homocysteine = (value: number) => rowOf("homocysteine", oneLab("homocysteine", "umol/L", value, "female"));
  const high = homocysteine(13);
  expect(tones(high)).toEqual(["healthy", "near", "off"]);
  expect(high.bar!.zones[0].to).toBeGreaterThanOrEqual(0.04);
  expect(high.bar!.zones[0].to).toBeCloseTo(0.04, 6);
  expect(high.bar!.labels).toEqual([{ at: high.bar!.zones[0].to, text: "7.6" }]);
  expect(high.gain).toBeGreaterThanOrEqual(1);
  expect(high.bar!.you).toBeGreaterThan(high.bar!.zones[1].to);
  expect(homocysteine(9)).toMatchObject({ list: "needsWork", gain: 0.9 });
  expect(homocysteine(6)).toMatchObject({ list: "healthy", bar: { you: 0, youText: "6" } });
  expect(rowOf("homocysteine", oneLab("homocysteine", "umol/L", 9, "female", 13), true).change)
    .toEqual({ from: "13", direction: "down", better: true });
  // Lp(a) costs a year from the last value on its scale, so the scale grows to show where that starts.
  const lpa = (value: number) => rowOf("lpa", oneLab("lpa", "mg/dL", value));
  const top = lpa(90);
  expect(tones(top)).toEqual(["near", "healthy", "near", "off"]);
  expect(top.bar!.zones[2].to).toBeCloseTo(0.96, 6);
  expect(top.bar!.labels.map(label => label.text)).toEqual(["11.4", "35"]);
  expect(top.gain).toBeGreaterThanOrEqual(1);
  expect(top.bar!.you).toBe(1);
  expect(lpa(68)).toMatchObject({ list: "needsWork", gain: 0.9 });
  expect(lpa(20)).toMatchObject({ list: "healthy", gain: null });
});

it("asks the engine which way a move went on a bar drawn from what the engine charges", () => {
  const moved = (marker: string, unit: string, key: string, before: number, now: number, sex = "male", age = 55) =>
    rowOf(key, oneLab(marker, unit, now, sex, before, age), true);
  // A lipid rising through its reference, and coming back down.
  expect(moved("apob", "mg/dL", "apob", 60, 110).change).toEqual({ from: "60", direction: "up", better: false });
  expect(moved("apob", "mg/dL", "apob", 150, 110).change).toEqual({ from: "150", direction: "down", better: true });
  // Inside the healthy part the engine still tells two values apart: at 90 the age shown is four tenths older than at 70.
  expect(moved("apob", "mg/dL", "apob", 70, 90)).toMatchObject({ list: "healthy", change: { from: "70", direction: "up", better: false } });
  // A move that leaves the age shown where it was is neither.
  expect(moved("platelets", "Thousand/uL", "platelets", 235, 265).change).toEqual({ from: "235", direction: "up", better: null });
  expect(moved("creatinine", "mg/dL", "creatinine", 0.75, 1.1).change).toMatchObject({ direction: "up", better: false });
  const waist = (before: number, now: number) => rowOf("waist", { profile: { age: 55, sex: "male" }, joined: "2031-10-13",
    checkins: [{ date, smoking: "never" }],
    body: [{ date: "2031-10-13", height_cm: 178, waist_cm: before }, { date, height_cm: 178, waist_cm: now }] }, true);
  expect(waist(82, 108).change).toEqual({ from: "82", direction: "up", better: false });
  expect(waist(108, 82).change).toEqual({ from: "108", direction: "down", better: true });
  // Across its best value: 146 costs less than 125 did, though it sits further from the reference than 137 would.
  expect(moved("sodium", "mmol/L", "sodium", 125, 146).change).toEqual({ from: "125", direction: "up", better: true });
  expect(moved("sodium", "mmol/L", "sodium", 146, 125).change).toEqual({ from: "146", direction: "down", better: false });
  expect(moved("potassium", "mmol/L", "potassium", 3.4, 4.6).change).toEqual({ from: "3.4", direction: "up", better: true });
  // A named side does not say which way either: the healthy zone is the engine's and runs past it. Red cell size
  // from 80 to 91 ends further from the target's side and leaves the age shown where it was.
  expect(moved("mcv", "fL", "mcv", 80, 91)).toMatchObject({ list: "healthy", change: { from: "80", direction: "up", better: null } });
  expect(moved("hemoglobin", "g/dL", "hemoglobin", 16.6, 14.1).change).toEqual({ from: "16.6", direction: "down", better: null });
  // A woman's AST at 62 is on its named side at 14 and at 22.5, and the engine charges three tenths more at 22.5.
  expect(moved("ast", "U/L", "ast", 14, 22.5, "female", 62))
    .toMatchObject({ list: "healthy", change: { from: "14", direction: "up", better: false } });
  expect(moved("ast", "U/L", "ast", 22.5, 14, "female", 62).change).toEqual({ from: "22.5", direction: "down", better: true });
  // Only the direction is shown, so an earlier age past the range the model can show still counts.
  expect(moved("apob", "mg/dL", "apob", 250, 80, "male", 79))
    .toMatchObject({ list: "healthy", change: { from: "250", direction: "down", better: true } });

  // Every such move against the two ages a member would have been shown.
  const age = (marker: string, unit: string, value: number) => buildCurrentViews(input(oneLab(marker, unit, value))).you.age!.value;
  let checked = 0;
  for (const [marker, unit, key, values] of [["apob", "mg/dL", "apob", [50, 80, 120, 135, 150]],
    ["sodium", "mmol/L", "sodium", [125, 133, 140, 147]], ["potassium", "mmol/L", "potassium", [3.2, 4.2, 5.4]],
    ["platelets", "Thousand/uL", "platelets", [160, 235, 265, 350]], ["mcv", "fL", "mcv", [80, 91, 100]],
    ["hemoglobin", "g/dL", "hemoglobin", [12, 14.1, 16.6]]] as const) {
    for (const before of values) for (const now of values) {
      const row = before === now ? undefined : moved(marker, unit, key, before, now);
      if (!row?.bar || !row.change) continue;
      const [was, is] = [age(marker, unit, before), age(marker, unit, now)];
      expect(row.change.better, [key, before, now].join(" ")).toBe(was === is ? null : is < was);
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(30);
});

it("sends a bar drawn from what the engine charges only when its dot also says how much the row costs", () => {
  const zones = [{ to: 0.5, tone: "healthy" as const }, { to: 0.8, tone: "near" as const }, { to: 1, tone: "off" as const }];
  // Near means under a year, off a year or more, and a dot on the line between them reads as either.
  expect([severityAgrees({ zones }, 0.6, 0.4), severityAgrees({ zones }, 0.6, 1.2)]).toEqual([true, false]);
  expect([severityAgrees({ zones }, 0.9, 1.2), severityAgrees({ zones }, 0.9, 0.4)]).toEqual([true, false]);
  expect([severityAgrees({ zones }, 0.8, 0.4), severityAgrees({ zones }, 0.8, 1.2)]).toEqual([true, true]);
  // A lone result's gain is its own cost to a tenth, so its dot is off exactly from a gain of a year, and Healthy
  // exactly without a gain, wherever the age shown rounds.
  const apob = (value: number) => rowOf("apob", oneLab("apob", "mg/dL", value));
  const zone = (row: Factor) => row.bar!.zones.find((z, i) => row.bar!.you > (row.bar!.zones[i - 1]?.to ?? 0) && row.bar!.you <= z.to)!.tone;
  expect([apob(143), apob(144.5)].map(row => [row.gain, zone(row)])).toEqual([[0.9, "near"], [1, "off"]]);
  expect([apob(101.3), apob(101.4)].map(row => [row.gain, zone(row)])).toEqual([[null, "healthy"], [0.1, "near"]]);
  // Between two stored ages a line is read off a straight one, so at 28 a woman's AST of 92 sits just past the
  // off line while it costs 0.9 of a year. The bar is left out.
  expect(rowOf("ast", oneLab("ast", "U/L", 92, "female", undefined, 28))).toMatchObject({ list: "needsWork", gain: 0.9, bar: null });
});

it("sends a lone reading's bar only when its lines are also the member's own", () => {
  const waist = (body: MemberEvidence["body"]) => rowOf("waist", { profile: { age: 55, sex: "male" },
    checkins: [{ date, smoking: "never" }], body });
  expect(waist([{ date, waist_cm: 90 }])).toMatchObject({ list: "healthy", bar: { labels: [{ text: "104" }] } });
  // Beside a body mass index a waist costs nothing at any size, so no line of the lone reading's bar is this member's.
  expect(waist([{ date, bmi: 24, waist_cm: 90 }])).toMatchObject({ list: "healthy", gain: null, bar: null });
  expect(waist([{ date, bmi: 24, waist_cm: 125 }])).toMatchObject({ list: "healthy", gain: null, bar: null });
  // A creatinine beside a reported filtration is not priced either. The filtration keeps its own bar.
  const kidney = (labs: MemberEvidence["labs"]) => buildCurrentViews(input({ profile: { age: 55, sex: "male" },
    checkins: [{ date, smoking: "never" }], labs })).you.factors;
  const creatinine = { date, marker: "creatinine", value: 0.9, unit: "mg/dL" };
  expect(kidney([creatinine]).find(f => f.key === "creatinine")!.bar).toMatchObject({ labels: [{ text: "1" }] });
  const reported = kidney([creatinine, { date, marker: "egfr", value: 96, unit: "mL/min/1.73m2" }]);
  expect(reported.find(f => f.key === "creatinine")).toMatchObject({ list: "healthy", bar: null });
  expect(reported.find(f => f.key === "egfr")!.bar).toMatchObject({
    zones: [{ tone: "off" }, { tone: "near" }, { tone: "healthy" }], labels: [{ text: "93.5" }] });
});

it("leaves a bar its target draws exactly as it was, with a reference at the start of the scale or anywhere on it", () => {
  const drawn = (key: string, sex: "1" | "2", age: number) => factorScale(key, { value: 1, unit: "" } as Contribution, age, sex, String)!;
  const kept: [string, "1" | "2", number, NonNullable<Factor["bar"]>["zones"], NonNullable<Factor["bar"]>["labels"]][] = [
    // An undirected single value on the first value of its scale: six percent of Healthy, then the target's ticks.
    ["bilirubin_total", "2", 55, [{ to: 0.06000000000000001, tone: "healthy" }, { to: 0.5000000000000001, tone: "near" }, { to: 1, tone: "off" }],
      [{ at: 0, text: "0.6" }]],
    ["bun", "2", 30, [{ to: 0.060000000000000026, tone: "healthy" }, { to: 0.5, tone: "near" }, { to: 1, tone: "off" }], [{ at: 0, text: "10" }]],
    ["alt", "1", 22, [{ to: 0.05999999999999999, tone: "healthy" }, { to: 0.5, tone: "near" }, { to: 1, tone: "off" }], [{ at: 0, text: "25" }]],
    // A declared better side, and a range.
    ["albumin", "2", 55, [{ to: 0.5, tone: "off" }, { to: 0.7000000000000002, tone: "near" }, { to: 1, tone: "healthy" }],
      [{ at: 0.7000000000000002, text: "4.2" }]],
    ["homocysteine", "1", 55, [{ to: 0.08826086956521736, tone: "healthy" }, { to: 0.5, tone: "near" }, { to: 1, tone: "off" }],
      [{ at: 0.08826086956521736, text: "9.03" }]],
    ["bmi", "2", 55, [{ to: 0.2, tone: "near" }, { to: 0.4, tone: "healthy" }, { to: 0.6, tone: "near" }, { to: 1, tone: "off" }],
      [{ at: 0.2, text: "20" }, { at: 0.4, text: "25" }]],
  ];
  for (const [key, sex, age, zones, labels] of kept) {
    const scale = drawn(key, sex, age);
    expect(scale.bar, key).toEqual({ stepped: false, zones, labels });
    // The engine was asked about several of these too. Its answer is not used where the target draws.
    expect(scale, key).not.toHaveProperty("priced");
  }
});

it("compares a cardio fitness reading only with one from the same lab test or watch", () => {
  const watch = (source: string, from: number, to: number, value: number) => Array.from({ length: from - to + 1 }, (_, i) =>
    ({ date: offset(date, -from + i), method: "device_estimate", source, value }));
  const lab = (back: number, value: number) => ({ date: offset(date, -back), method: "lab_cpet", value });
  const member = (vo2: Observation[], preferred_source?: string): MemberEvidence => ({ profile: { ...profile, preferred_source },
    joined: offset(date, -200), checkins: [{ date, smoking: "never" }], vo2 });
  const fitness = (vo2: Observation[], preferred_source?: string) =>
    buildViews(input(member(vo2, preferred_source))).you.factors.find(f => f.label === "Cardio fitness")!;
  // The same instrument on both dates reads as a move.
  expect(fitness([lab(182, 44), lab(3, 37)])).toMatchObject({ value: "37", change: { from: "44", direction: "down" } });
  expect(fitness([...watch("garmin", 190, 60, 44), ...watch("garmin", 59, 0, 37)]).change).toMatchObject({ from: "44", direction: "down" });
  // A lab test six months back and a watch's estimate today are two instruments.
  const estimated = fitness([lab(182, 44), ...watch("garmin", 30, 0, 37)]);
  expect(estimated).toMatchObject({ value: "37" });
  expect(estimated).not.toHaveProperty("change");
  expect(estimated.bar).not.toHaveProperty("from");
  // So are two watches. The first by name is read today, and the older one alone before it.
  const both = [...watch("garmin", 190, 0, 44), ...watch("apple", 12, 0, 37)];
  const switched = fitness(both);
  expect(switched).toMatchObject({ value: "37" });
  expect(switched).not.toHaveProperty("change");
  expect(switched.bar).not.toHaveProperty("from");
  // The watch the member prefers is read on both dates.
  expect(fitness(both, "garmin")).toMatchObject({ value: "44", change: null });
  // The row says which instrument it is, and the name scores nothing.
  const row = (evidence: MemberEvidence) => snapshot(evidence, date, profile.age, "2").vo2_peak;
  expect([row(member([lab(3, 37)])), row(member(both)), row(member(both, "garmin"))].map(r => r.instrument)).toEqual(["lab_cpet", "apple", "garmin"]);
  expect(row(member(both)).years).toBe(row(member(watch("apple", 12, 0, 37))).years);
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

it("reads a member's device history once however many rows are compared on a date", () => {
  const sample = histories.find(h => h.case === "watch_panel-11")!;
  const evidence = adapt(sample.member, sample.history);
  let reads = 0;
  for (const name of ["daily", "sleep_sessions"] as const) {
    evidence[name] = new Proxy(evidence[name]!, { get(rows, key, self) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(rows, key, self);
    } });
  }
  const { age } = ageAt(evidence, sample.as_of, sample.as_of);
  const sex = ["m", "male"].includes(String(evidence.profile.sex).toLowerCase()) ? "1" : "2";
  const kept = {};
  const current = targetHeadline(evidence, sample.as_of, age, sex, undefined, kept)!;
  const first = reads;
  expect(first).toBeGreaterThan(0);
  // One blood result and two device readings, each moved to a value that scores differently.
  const swaps = [["albumin", 3.4], ["steps", 2500], [Object.keys(current.rows).find(key => /^(rhr|pulse|resting)/.test(key))!, 88]]
    .map(([key, value]) => ({ key: String(key), value: Number(value), unit: current.rows[key].unit }));
  const shared = swaps.map(swap => targetHeadline(evidence, sample.as_of, age, sex, swap, kept)!);
  expect(reads).toBe(first);
  const alone = swaps.map(swap => targetHeadline(evidence, sample.as_of, age, sex, swap)!);
  expect(reads).toBe(first * 4);
  shared.forEach((target, i) => {
    expect(target.rows[swaps[i].key].value, swaps[i].key).toBe(swaps[i].value);
    expect(target.tenths, swaps[i].key).toBe(alone[i].tenths);
    expect(target.tenths, swaps[i].key).not.toBe(current.tenths);
  });
});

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
    if (position?.distance === 0) expect(row.list, key).toBe("healthy");
    else if (position?.inRange === null && view.state === "ready" && !Object.entries(derivedFrom).flat().includes(key))
      expect(row.list, key).toBe(row.gain === null ? "healthy" : "needsWork");
    if (row.bar) expect(barAgrees(row.bar, row.bar.you, row.list!), key).toBe(true);
    // A bar drawn from what the engine charges: its dot is in the off zone when the row's own gain is a year, and only then.
    if (row.bar && scale?.priced && typeof row.gain === "number") expect(severityAgrees(row.bar, row.bar.you, row.gain), key).toBe(true);
    // And every line it draws is where this member's own cost crosses it, with everything else they hold.
    if (row.bar && scale?.priced) {
      const headline = (value: number) => targetHeadline(evidence, sample.as_of, age, sex,
        value === measuredRow.value ? undefined : { key, value, unit: measuredRow.unit })!.value;
      const base = headline(Number(position!.nearest));
      for (const { value, years, away } of scale.priced.lines) {
        const step = away * 1e-6 * Math.max(1, Math.abs(value));
        if (scale.priced.stepped) expect([headline(value - step) - base < years, headline(value + step) - base >= years], key).toEqual([true, true]);
        else expect(Math.abs(headline(value) - base - years), key).toBeLessThanOrEqual(0.15 * years + 0.005);
      }
    }
    // A choice row draws a step for each choice, unless its choice is outside Healthy and costs this member nothing:
    // then it lists Healthy with no bar to put its dot outside.
    if ("choices" in target && target.role !== "history" && !(row.list === "healthy" && position?.inRange === false)) {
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
        { key, value: point.nearest!, unit: measuredRow.unit });
      if (key === "smoking") expect(atTarget.smoking.quit).toBe(sample.as_of);
      else if (atTarget[key]) expect(atTarget[key].value, key).toBe(point.nearest);
      else expect(reasons[key], key).toContain("share one comparison");
      // The gain is what the row costs, to a tenth, so it is within a tenth of how far the age shown moves.
      const years = sumYears(Object.values(atTarget).map(r => r.years)), now = sumYears(rows.map(([, r]) => r.years));
      expect(Math.round((now - years) * 10 + 1e-9), sample.case + "/" + key).toBe(Math.round(row.gain! * 10));
      expect(Math.abs(Math.floor((age + years) * 10 + 0.5 + 1e-10) - Math.round(10 * (sample.expected.biological_age! - row.gain!))),
        sample.case + "/" + key).toBeLessThanOrEqual(1);
    }
    if (!row.bar) continue;
    const { you, youText, from, labels, zones } = row.bar;
    expect(zones.some((z, i) => z.tone === "healthy" && z.to - (zones[i - 1]?.to ?? 0) >= 0.04)).toBe(true);
    // Every bar says the member's value in its own text: short, or whole as the row writes it.
    expect(youText?.length, key).toBeGreaterThan(0);
    if (/\d,\d{3}/.test(youText!)) expect(youText, key).toBe(row.value);
    // A number under the dot reads the same as a label only when the dot sits on that label.
    if (!row.bar.stepped) for (const label of labels) if (label.text === youText) expect(Math.abs(label.at - you), key).toBeLessThan(1e-3);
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

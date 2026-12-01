import assert from "node:assert/strict";

import { test } from "vitest";

import { suppressPartialJunctionActivityTotals } from "../src/wearables/candidates.ts";
import { isPartialCountOfFinishedDay, resolveLocalDayEndMs } from "../src/wearables/metric-policies.ts";
import { resolveMetric } from "../src/wearables/selection.ts";
import type { WearableMetricCandidate } from "../src/wearables/types.ts";

const date = "2026-05-03";

function steps(
  source: string,
  sourceType: string,
  value: number,
  overrides: { partial?: boolean; recordedAt?: string; stream?: "activity" | "steps" } = {},
): WearableMetricCandidate {
  const stream = overrides.stream ?? "activity";
  const candidateId = `junction:${source}:${stream}:${sourceType}:${value}`;
  return {
    candidateId,
    dataOrigin: { version: 1, aggregatorProvider: "junction", sourceProviderSlug: source, sourceType },
    date,
    externalRef: {
      facet: "daily-steps",
      resourceId: `${source}-${stream}`,
      resourceType: `junction-${source}-${stream}`,
      system: "junction",
      version: null,
    },
    metric: "steps",
    occurredAt: `${date}T00:00:00.000Z`,
    ...(overrides.partial ? { partialCountOfFinishedDay: true } : {}),
    paths: [`/virtual/${candidateId}.jsonl`],
    provider: "junction",
    recordedAt: overrides.recordedAt ?? `${date}T20:00:00.000Z`,
    recordIds: [candidateId],
    sourceFamily: "event",
    sourceKind: "observation",
    title: null,
    unit: "count",
    value,
  };
}

const appleHealth = (value: number, recordedAt?: string) =>
  steps("apple-health-kit", "multiple_sources", value, { recordedAt });
const selected = (...candidates: WearableMetricCandidate[]) =>
  resolveMetric("steps", candidates, { metricFamily: "activity" }).selection.value;

test.each(["watch", "phone", "multiple_sources"])("merged steps win when %s synced last", (newest) => {
  const streams = [["watch", 2_138], ["multiple_sources", 5_984], ["phone", 1_607]] as const;
  const candidates = streams.map(([type, value]) => steps("apple-health-kit", type, value, {
    stream: "steps",
    recordedAt: type === newest ? `${date}T23:48:00Z` : `${date}T12:19:00Z`,
  }));
  assert.equal(selected(...suppressPartialJunctionActivityTotals(candidates).candidates), 5_984);
});

test.each([
  ["08:41", "multiple_sources"],
  ["10:36", "multiple_sources"],
  ["16:09", "watch"],
])("a higher watch count at %s replaces the merged count only if it is newer", (time, winner) => {
  const merged = steps("health-connect", "multiple_sources", 2_784, { stream: "steps", recordedAt: `${date}T10:36:00Z` });
  const watch = steps("health-connect", "watch", 5_568, { stream: "steps", recordedAt: `${date}T${time}:00Z` });
  const result = suppressPartialJunctionActivityTotals([watch, merged]);
  assert.deepEqual(result.candidates, [winner === "watch" ? watch : merged]);
});

test("the later of two tied challengers keeps its recency against another provider", () => {
  const stream = (source: string, type: string, value: number, hour: string) =>
    steps(source, type, value, { stream: "steps", recordedAt: `${date}T${hour}:17:00Z` });
  const merged = stream("apple-health-kit", "multiple_sources", 1_932, "07");
  const watch = stream("apple-health-kit", "watch", 5_716, "11");
  const phone = stream("apple-health-kit", "phone", 5_716, "21");
  const other = stream("health-connect", "watch", 3_821, "15");
  const totals = [merged, watch, other, phone];
  const result = suppressPartialJunctionActivityTotals(totals);
  assert.deepEqual(result.candidates, [other, phone]);
  assert.equal(selected(...totals), phone.value);
  assert.equal(selected(...result.candidates), phone.value);
});

test("the highest newer challenger wins while invalid and undated rows pass through", () => {
  const stream = (type: string, value: number, hour: string) =>
    steps("health-connect", type, value, { stream: "steps", recordedAt: `${date}T${hour}:24:00Z` });
  const baseline = stream("multiple_sources", 2_546, "09");
  const lowerMerged = stream("multiple_sources", 1_275, "17");
  const olderDevice = stream("watch", 8_223, "08");
  const challenger = { ...stream("watch", 6_143, "14"), recordedAt: null, occurredAt: `${date}T14:24:00Z` };
  const newerDevice = stream("phone", 3_687, "18");
  const invalid = stream("watch", 1_251_664, "20");
  const malformed = { ...stream("phone", 7_832, "21"), recordedAt: "unparseable" };
  const result = suppressPartialJunctionActivityTotals([
    baseline, lowerMerged, olderDevice, challenger, newerDevice, invalid, malformed,
  ]);
  assert.deepEqual(result.candidates, [challenger, invalid, malformed]);
  assert.deepEqual(result.suppressionEvidence.map(row => row.recordIds),
    [baseline, lowerMerged, olderDevice, newerDevice].map(row => row.recordIds));
});

test.each([0, 1_120_400])("the existing validity policy selects the device beside %i merged steps", invalid => {
  const device = steps("apple-health-kit", "watch", 3_587, { stream: "steps" });
  const merged = steps("apple-health-kit", "multiple_sources", invalid, { stream: "steps" });
  const totals = [device, merged];
  assert.deepEqual(suppressPartialJunctionActivityTotals(totals), { candidates: totals, suppressionEvidence: [] });
  assert.equal(selected(...totals), device.value);
});

test("a merged stream with no valid count leaves the day's streams as they were", () => {
  const zeroDay = [steps("apple-health-kit", "multiple_sources", 0, { stream: "steps" })];
  assert.deepEqual(suppressPartialJunctionActivityTotals(zeroDay), { candidates: zeroDay, suppressionEvidence: [] });

  const bothZero = [...zeroDay, steps("apple-health-kit", "watch", 0, { stream: "steps" })];
  assert.deepEqual(suppressPartialJunctionActivityTotals(bothZero), { candidates: bothZero, suppressionEvidence: [] });
});

test("Apple device streams leave the half rule for worn activity summaries intact", () => {
  for (const [worn, expected] of [[2_992, 2_992], [2_991, 5_984]]) {
    const { candidates } = suppressPartialJunctionActivityTotals([
      appleHealth(5_984),
      steps("apple-health-kit", "multiple_sources", 5_930, { stream: "steps" }),
      steps("apple-health-kit", "watch", 3_781, { stream: "steps" }),
      steps("garmin", "watch", worn),
    ]);
    assert.equal(selected(...candidates), expected);
  }
});

test("a worn device's daily total replaces a merged total that counted it twice", () => {
  assert.equal(selected(appleHealth(15_000, `${date}T23:00:00.000Z`), steps("whoop-v2", "watch", 10_000)), 10_000);
});

test("a worn device's daily total replaces a merged total that missed steps", () => {
  assert.equal(selected(appleHealth(9_000, `${date}T23:00:00.000Z`), steps("garmin", "watch", 10_000)), 10_000);
});

test("the device's daily total wins over its own higher intraday stream", () => {
  assert.equal(selected(
    appleHealth(9_000),
    steps("garmin", "watch", 10_000),
    steps("garmin", "watch", 11_000, { stream: "steps" }),
  ), 10_000);
});

test("the highest worn device wins when two report", () => {
  assert.equal(selected(appleHealth(12_000), steps("whoop-v2", "watch", 8_000), steps("oura", "ring", 10_000)), 10_000);
});

test("a device counting at least half of the merged total was worn", () => {
  assert.equal(selected(appleHealth(10_000), steps("garmin", "watch", 5_000)), 5_000);
});

test("the merged total stands when the device came off or reported nothing", () => {
  assert.equal(selected(appleHealth(10_000), steps("garmin", "watch", 4_999)), 10_000);
  assert.equal(selected(appleHealth(10_000), steps("whoop-v2", "watch", 0)), 10_000);
});

test("an off device does not win on recency when it has no direct integration", () => {
  assert.equal(selected(appleHealth(10_000), steps("fitbit", "watch", 4_000, { recordedAt: `${date}T23:00:00.000Z` })), 10_000);
});

test("a retained direct row does not cancel a worn device's preference over the merged total", () => {
  const direct: WearableMetricCandidate = {
    ...steps("garmin", "watch", 10_000),
    candidateId: "garmin:direct",
    dataOrigin: null,
    externalRef: { facet: null, resourceId: "direct", resourceType: "daily_activity", system: "garmin", version: null },
    provider: "garmin",
  };
  assert.equal(selected(appleHealth(15_000), steps("garmin", "watch", 10_000), direct), 10_000);
});

test("stored source types keep their normalized spelling", () => {
  assert.equal(selected(steps("apple-health-kit", "multiple-sources", 15_000), steps("garmin", "watch", 10_000)), 10_000);
});

test("a device's intraday stream alone does not replace the merged total", () => {
  assert.equal(selected(appleHealth(10_000), steps("garmin", "watch", 12_000, { stream: "steps" })), 10_000);
});

test("without a worn device the daily total is chosen as before", () => {
  assert.equal(selected(appleHealth(10_000), steps("apple-health-kit", "multiple_sources", 2_000, { stream: "steps" })), 10_000);
});

test("every candidate stays on the resolved metric so raw rows are still suppressed", () => {
  const candidates = [appleHealth(15_000), steps("whoop-v2", "watch", 10_000)];
  const resolved = resolveMetric("steps", candidates, { metricFamily: "activity" });
  assert.equal(resolved.candidates.length, candidates.length);
  assert.equal(resolved.candidates[0]?.value, 10_000);
});

test("a partial count of a finished day does not stand in for the device's total", () => {
  assert.equal(selected(appleHealth(11_000), steps("whoop-v2", "watch", 6_000, { partial: true })), 11_000);
  assert.equal(selected(
    appleHealth(11_000, `${date}T10:00:00.000Z`),
    steps("whoop-v2", "watch", 12_000, { partial: true, recordedAt: `${date}T23:00:00.000Z` }),
  ), 11_000);
});

test("another device's full total still counts beside a partial one", () => {
  assert.equal(selected(
    appleHealth(12_000),
    steps("whoop-v2", "watch", 11_000, { partial: true }),
    steps("oura", "ring", 9_000),
  ), 9_000);
});

test("a partial count stays available when no merged total exists", () => {
  assert.equal(selected(steps("whoop-v2", "watch", 6_000, { partial: true })), 6_000);
});

test("a device that reported nothing never outranks the merged total, however fresh", () => {
  assert.equal(selected(
    steps("whoop-v2", "watch", 0, { recordedAt: `${date}T23:00:00.000Z` }),
    steps("garmin", "watch", 0, { recordedAt: `${date}T22:00:00.000Z`, stream: "steps" }),
    steps("oura", "ring", 0, { recordedAt: `${date}T21:00:00.000Z`, stream: "steps" }),
    appleHealth(9_000, `${date}T10:00:00.000Z`),
  ), 9_000);
});

test("a fresher sum of a store's samples does not replace a worn daily total", () => {
  for (const sourceType of ["phone", "watch", "unknown", "multiple_sources"]) {
    assert.equal(selected(
      steps("whoop-v2", "watch", 10_000),
      steps("apple-health-kit", sourceType, 6_000, { recordedAt: `${date}T23:00:00.000Z`, stream: "steps" }),
    ), 10_000, sourceType);
  }
});

test("without a merged total, a worn total that cannot count leaves the standard ranking", () => {
  const fresherSum = (value: number) =>
    steps("apple-health-kit", "phone", value, { recordedAt: `${date}T23:00:00.000Z`, stream: "steps" });
  assert.equal(selected(steps("whoop-v2", "watch", 0), fresherSum(6_000)), 6_000);
  assert.equal(selected(steps("whoop-v2", "watch", 5_000, { partial: true }), fresherSum(6_000)), 6_000);
});

test("a day ends at the next local midnight of the record's own time zone", () => {
  const end = (day: string, timeZone: string | null, offsetMinutes?: number | null) => {
    const ms = resolveLocalDayEndMs(day, timeZone, offsetMinutes);
    return ms === null ? null : new Date(ms).toISOString();
  };

  assert.equal(end("2026-05-03", "America/New_York"), "2026-05-04T04:00:00.000Z");
  assert.equal(end("2026-12-03", "America/New_York"), "2026-12-04T05:00:00.000Z");
  assert.equal(end("2026-05-03", "Asia/Tokyo"), "2026-05-03T15:00:00.000Z");
  assert.equal(end("2026-05-03", "Asia/Kolkata"), "2026-05-03T18:30:00.000Z");
  assert.equal(end("2026-05-03", "UTC"), "2026-05-04T00:00:00.000Z");
  // The day clocks go back lasts 25 hours and the day they go forward lasts 23.
  assert.equal(end("2026-10-31", "America/New_York"), "2026-11-01T04:00:00.000Z");
  assert.equal(end("2026-11-01", "America/New_York"), "2026-11-02T05:00:00.000Z");
  assert.equal(end("2026-03-07", "America/New_York"), "2026-03-08T05:00:00.000Z");
  assert.equal(end("2026-03-08", "America/New_York"), "2026-03-09T04:00:00.000Z");
  assert.equal(end("2026-10-25", "Europe/London"), "2026-10-26T00:00:00.000Z");
  assert.equal(end("2026-03-29", "Europe/Berlin"), "2026-03-29T22:00:00.000Z");
  // South of the equator the changes fall in the opposite seasons.
  assert.equal(end("2026-09-26", "Pacific/Auckland"), "2026-09-26T12:00:00.000Z");
  assert.equal(end("2026-09-27", "Pacific/Auckland"), "2026-09-27T11:00:00.000Z");
  assert.equal(end("2026-04-05", "Pacific/Auckland"), "2026-04-05T12:00:00.000Z");
});

test("a record's UTC offset stands in when it names no usable time zone", () => {
  const end = (timeZone: string | null, offsetMinutes?: number | null) => {
    const ms = resolveLocalDayEndMs("2026-05-03", timeZone, offsetMinutes);
    return ms === null ? null : new Date(ms).toISOString();
  };

  assert.equal(end(null, -240), "2026-05-04T04:00:00.000Z");
  assert.equal(end(null, 540), "2026-05-03T15:00:00.000Z");
  assert.equal(end(null, 0), "2026-05-04T00:00:00.000Z");
  assert.equal(end("Not/AZone", -240), "2026-05-04T04:00:00.000Z");
  assert.equal(end("America/New_York", 540), "2026-05-04T04:00:00.000Z");
  assert.equal(end(null), null);
  assert.equal(end(null, null), null);
  assert.equal(end("Not/AZone"), null);
  assert.equal(resolveLocalDayEndMs("not-a-date", "UTC", 0), null);
  // The last representable date has no next day to end on.
  assert.equal(resolveLocalDayEndMs("9999-12-31", "America/New_York", -300), null);
});

test("a total is a partial count only when recorded before a day end the vault has seen pass", () => {
  const dayEndMs = Date.parse("2026-05-04T04:00:00.000Z");
  const partial = (recordedAt: string | null, evidenceThrough: string, end: number | null = dayEndMs) =>
    isPartialCountOfFinishedDay({ dayEndMs: end, evidenceThroughMs: Date.parse(evidenceThrough), recordedAt });

  assert.equal(partial("2026-05-03T19:00:00.000Z", "2026-05-04T12:00:00.000Z"), true);
  assert.equal(partial("2026-05-04T03:59:59.999Z", "2026-05-04T04:00:00.000Z"), true);
  // Recorded exactly at the day's end, or later: the full day.
  assert.equal(partial("2026-05-04T04:00:00.000Z", "2026-05-04T12:00:00.000Z"), false);
  assert.equal(partial("2026-05-04T09:00:00.000Z", "2026-05-04T12:00:00.000Z"), false);
  // Nothing recorded after the day ended yet: it may still be today.
  assert.equal(partial("2026-05-03T19:00:00.000Z", "2026-05-04T03:59:59.999Z"), false);
  assert.equal(partial("2026-05-03T19:00:00.000Z", "2026-05-04T12:00:00.000Z", null), false);
  assert.equal(partial(null, "2026-05-04T12:00:00.000Z"), false);
  assert.equal(partial("not a time", "2026-05-04T12:00:00.000Z"), false);
  assert.equal(isPartialCountOfFinishedDay({
    dayEndMs, evidenceThroughMs: Number.NEGATIVE_INFINITY, recordedAt: "2026-05-03T19:00:00.000Z",
  }), false);
});

test.each([0, 1_000_001])("keeps the device day when a phone reports %i steps", (invalid) => {
  for (const [phone, watch] of [["", ""], ["multiple_sources", "watch"]] as const) {
    assert.equal(selected(steps("apple-health-kit", phone, invalid), steps("garmin", watch, 3456)), 3456);
  }
});

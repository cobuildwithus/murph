import assert from "node:assert/strict";

import { workoutSessionSchema, type WorkoutSessionMetrics } from "@murphai/contracts";
import { test } from "vitest";

import { normalizeOuraSnapshot } from "../src/device-providers/oura.ts";

function workoutMetricsFromEvent(
  event: { fields?: { workout?: unknown } } | undefined,
): WorkoutSessionMetrics | undefined {
  const result = workoutSessionSchema.safeParse(event?.fields?.workout);
  if (!result.success) {
    assert.fail(`workout contract paths: ${result.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
  }

  return result.data.metrics;
}

test("normalizeOuraSnapshot covers dailySpo2 aliasing", () => {
  const payload = normalizeOuraSnapshot({
    importedAt: "2026-03-16T10:00:00.000Z",
    personalInfo: {
      user_id: "oura-user-user-id",
    },
    dailySpo2: [
      {
        day: "2026-03-15",
        spo2_percentage: {
          average: 97.6,
        },
        breathing_disturbance_index: 1,
      },
    ],
    dailyReadiness: [
      {
        day: "2026-03-15",
        score: 78,
      },
    ],
  });

  const spo2Event = payload.events?.find((event) => event.externalRef?.facet === "spo2-average");
  const readinessEvent = payload.events?.find((event) => event.externalRef?.facet === "readiness-score");

  assert.equal(payload.accountId, "oura-user-user-id");
  assert.equal(payload.provenance?.ouraUserId, "oura-user-user-id");
  assert.equal(spo2Event?.fields?.metric, "spo2");
  assert.equal(spo2Event?.fields?.value, 97.6);
  assert.equal(readinessEvent?.fields?.value, 78);
  assert.equal("heartrate" in (payload.provenance?.importedSections as Record<string, unknown>), false);
  assert.equal(payload.samples?.length ?? 0, 0);
});

test("normalizeOuraSnapshot preserves daily resource order, fallback identity, and evidence", () => {
  const importedAt = "2026-03-16T10:00:00.000Z";
  const personalInfo = { id: "synthetic-oura-account" };
  const activity = {
    id: 42,
    day: "2026-03-14",
    timestamp: "2026-03-15T01:30:00+02:00",
    score: "80",
    steps: 42,
  };
  const dailySleep = { day: "2026-03-15", score: 90 };
  const invalidReadiness = { score: "invalid", temperature_deviation: Infinity };
  const readiness = { score: 0, temperature_deviation: "-0.2" };
  const spo2 = {
    spo2_percentage: { average: 97 },
    breathing_disturbance_index: 2,
  };
  const sleep = { average_hrv: 42 };
  const payload = normalizeOuraSnapshot({
    importedAt,
    personalInfo,
    dailyActivity: [null, false, [], {}, activity],
    dailySleep: [dailySleep],
    dailyReadiness: [invalidReadiness, readiness],
    dailySpO2: [spo2],
    sleeps: [sleep],
  });

  assert.deepEqual(payload.events?.map((event) => [
    event.externalRef?.resourceType,
    event.externalRef?.resourceId,
    event.externalRef?.facet,
    event.fields?.value,
  ]), [
    ["daily-activity", "42", "activity-score", 80],
    ["daily-activity", "42", "steps", 42],
    ["daily-sleep", "2026-03-15", "sleep-score", 90],
    ["daily-readiness", "daily-readiness-4", "readiness-score", 0],
    ["daily-readiness", "daily-readiness-4", "temperature-deviation", -0.2],
    ["daily-spo2", "daily-spo2-6", "spo2-average", 97],
    ["daily-spo2", "daily-spo2-6", "breathing-disturbance-index", 2],
    ["sleep", "sleep-8", "average-hrv", 42],
  ]);
  assert.deepEqual(payload.events?.slice(0, 7).map((event) => [
    event.occurredAt, event.recordedAt, event.dayKey, event.externalRef?.version,
  ]), [
    ["2026-03-14T23:30:00.000Z", "2026-03-14T23:30:00.000Z", "2026-03-14", "2026-03-14T23:30:00.000Z"],
    ["2026-03-14T23:30:00.000Z", "2026-03-14T23:30:00.000Z", "2026-03-14", "2026-03-14T23:30:00.000Z"],
    ["2026-03-15T00:00:00.000Z", "2026-03-15T00:00:00.000Z", "2026-03-15", undefined],
    [importedAt, importedAt, "2026-03-16", undefined],
    [importedAt, importedAt, "2026-03-16", undefined],
    [importedAt, importedAt, "2026-03-16", undefined],
    [importedAt, importedAt, "2026-03-16", undefined],
  ]);
  for (const event of payload.events?.slice(0, 7) ?? []) {
    assert.equal(event.fields?.observationGrain, "summary");
    assert.equal(event.externalRef?.system, "oura");
    assert.deepEqual(event.evidenceRoles, [
      `${event.externalRef?.resourceType}:${event.externalRef?.resourceId}`,
    ]);
  }
  assert.deepEqual(payload.evidenceParts?.map((part) => [part.role, part.fileName]), [
    ["personal-info", "personal-info.json"],
    ["daily-activity:42", "daily-activity-42.json"],
    ["daily-sleep:2026-03-15", "daily-sleep-2026-03-15.json"],
    ["daily-readiness:daily-readiness-4", "daily-readiness-daily-readiness-4.json"],
    ["daily-readiness:daily-readiness-4", "daily-readiness-daily-readiness-4.json"],
    ["daily-spo2:daily-spo2-6", "daily-spo2-daily-spo2-6.json"],
    ["sleep:sleep-8", "sleep-sleep-8.json"],
  ]);
  assert.deepEqual(payload.evidenceParts?.map((part) => part.content), [
    personalInfo, activity, dailySleep, invalidReadiness, readiness, spo2, sleep,
  ]);
  assert.deepEqual(payload.provenance?.importedSections, {
    personalInfo: true,
    dailyActivity: 2,
    dailySleep: 1,
    dailyReadiness: 2,
    dailySpO2: 1,
    sleeps: 1,
    sessions: 0,
    workouts: 0,
    deletions: 0,
  });
});

test("normalizeOuraSnapshot prefers dailySpO2 even when the primary collection is empty", () => {
  const alias = [{ day: "2026-03-15", spo2_percentage: { average: 97 } }];
  for (const dailySpO2 of [[], [{ day: "2026-03-14", spo2_percentage: { average: 98 } }]]) {
    const payload = normalizeOuraSnapshot({
      importedAt: "2026-03-16T10:00:00.000Z",
      dailySpO2,
      dailySpo2: alias,
    });
    assert.deepEqual(payload.events?.map((event) => event.fields?.value), dailySpO2.length ? [98] : []);
    assert.deepEqual(payload.evidenceParts?.map((part) => part.content), dailySpO2);
  }
});

test.each(["dailyActivity", "dailySleep", "dailyReadiness", "dailySpO2"])(
  "normalizeOuraSnapshot rejects an invalid %s timestamp before day fallback",
  (collection) => {
    assert.throws(() => normalizeOuraSnapshot({
      importedAt: "2026-03-16T10:00:00.000Z",
      [collection]: [{ timestamp: "invalid", day: "2026-03-15" }],
    }), { name: "ContractValidationError", message: "timestamp must be a valid timestamp" });
  },
);

test("normalizeOuraSnapshot preserves explicit main-sleep and nap identity without guessing unknown types", () => {
  const sleeps = [
    { id: "main", type: "sleep" },
    { id: "long", type: "long_sleep" },
    { id: "nap", type: "nap" },
    { id: "unknown", type: "other" },
    { id: "missing" },
  ].map((sleep, index) => ({
    ...sleep,
    bedtime_start: `2026-03-${String(10 + index).padStart(2, "0")}T01:00:00.000Z`,
    bedtime_end: `2026-03-${String(10 + index).padStart(2, "0")}T02:00:00.000Z`,
  }));

  const payload = normalizeOuraSnapshot({
    importedAt: "2026-03-16T10:00:00.000Z",
    sleeps,
  });
  const byId = new Map(
    payload.events
      ?.filter((event) => event.kind === "sleep_session")
      .map((event) => [event.externalRef?.resourceId, event.fields?.sleepType]),
  );

  assert.equal(byId.get("main"), "main_sleep");
  assert.equal(byId.get("long"), "main_sleep");
  assert.equal(byId.get("nap"), "nap");
  assert.equal(byId.get("unknown"), undefined);
  assert.equal(byId.get("missing"), undefined);
});

test("normalizeOuraSnapshot covers sleep deleted, rest, nap, and partial timing branches", () => {
  const payload = normalizeOuraSnapshot({
    importedAt: "2026-03-16T10:00:00.000Z",
    personalInfo: {
      userId: "oura-user-user-id-2",
    },
    sleeps: [
      {
        id: "sleep-deleted",
        type: "deleted",
        timestamp: "2026-03-15T06:50:00.000Z",
      },
      {
        id: "sleep-rest",
        type: "rest",
        bedtime_start: "2026-03-14T22:00:00.000Z",
        bedtime_end: "2026-03-15T06:00:00.000Z",
        timestamp: "2026-03-15T06:05:00.000Z",
        average_breath: 13.2,
        average_hrv: 41.4,
        average_heart_rate: 55,
      },
      {
        id: "sleep-nap",
        type: "nap",
        bedtime_start: "2026-03-15T13:00:00.000Z",
        bedtime_end: "2026-03-15T13:40:00.000Z",
        timestamp: "2026-03-15T13:45:00.000Z",
        average_breath: 12.1,
        average_hrv: 39.8,
        average_heart_rate: 58,
      },
      {
        id: "sleep-partial",
        type: "sleep",
        bedtime_start: "2026-03-15T22:00:00.000Z",
        timestamp: "2026-03-15T22:05:00.000Z",
        average_breath: 11.7,
        average_hrv: 38.1,
        average_heart_rate: 54,
      },
    ],
    sessions: [
      {
        id: "session-partial",
        type: "meditation",
        start_datetime: "2026-03-15T14:00:00.000Z",
        timestamp: "2026-03-15T14:05:00.000Z",
        heart_rate: 62,
        heart_rate_variability: 46,
      },
    ],
    workouts: [
      {
        id: "workout-partial",
        activity_type: "cycling",
        start_datetime: "2026-03-15T18:00:00.000Z",
        timestamp: "2026-03-15T18:05:00.000Z",
        calories: 320,
        distance: 4800,
      },
      {
        id: "workout-unknown-distance",
        sport_name: "Rowing",
        start_datetime: "2026-03-15T19:00:00.000Z",
        end_datetime: "2026-03-15T19:30:00.000Z",
        timestamp: "2026-03-15T19:35:00.000Z",
        calories: 290,
        distance: "not-a-number",
        distance_meter: "",
        distance_meters: null,
      },
    ],
  });

  const deletedSleepEvent = payload.events?.find(
    (event) => event.externalRef?.resourceId === "sleep-deleted" && event.externalRef?.facet === "deleted",
  );
  assert.equal(payload.accountId, "oura-user-user-id-2");
  assert.equal(payload.provenance?.ouraUserId, "oura-user-user-id-2");
  assert.equal(deletedSleepEvent?.externalRef?.resourceType, "sleep");
  assert.equal(deletedSleepEvent?.note, "Webhook event: sleep.deleted");
  assert.deepEqual(
    payload.events?.filter((event) => event.kind === "sleep_session")
      .map((event) => [event.externalRef?.resourceId, event.title]),
    [["sleep-nap", "Oura nap"]],
  );
  const activities = payload.events?.filter((event) => event.kind === "activity_session");
  assert.deepEqual(activities?.map((event) => event.externalRef?.resourceId), [
    "workout-unknown-distance",
  ]);
  assert.equal(activities?.[0]?.fields?.activityType, "rowing");
  assert.equal(activities?.[0]?.fields?.distanceKm, undefined);
  assert.deepEqual(workoutMetricsFromEvent(activities?.[0]), { activeCalories: 290 });
  for (const [resourceId, metric, value] of [
    ["sleep-rest", "average-heart-rate", 55],
    ["sleep-partial", "respiratory-rate", 11.7],
  ] as const) {
    assert.equal(payload.events?.find((event) =>
      event.externalRef?.resourceId === resourceId
      && event.kind === "observation"
      && event.fields?.metric === metric
    )?.fields?.value, value);
  }
  assert.deepEqual(payload.events?.filter((event) =>
    event.externalRef?.resourceId === "session-partial"
    || event.externalRef?.resourceId === "workout-partial"
  ), []);
  assert.equal(payload.samples?.length ?? 0, 0);
});

test("normalizeOuraSnapshot covers deletion resource and event fallbacks", () => {
  const payload = normalizeOuraSnapshot({
    importedAt: "2026-03-16T12:00:00.000Z",
    deletions: [
      {
        resourceType: "sleep",
        resourceId: "sleep-camel",
        event_type: "sleep.deleted",
      },
      {
        data_type: "session",
        objectId: "session-camel",
        sourceEventType: "session.deleted",
      },
      {
        dataType: "workout",
        object_id: "workout-snake",
        eventType: "workout.deleted",
      },
    ],
  });

  assert.deepEqual(payload.events?.map((event) => [
    event.externalRef?.resourceId,
    event.externalRef?.resourceType,
    event.externalRef?.facet,
    event.note,
  ]), [
    ["sleep-camel", "sleep", "deleted", "Webhook event: sleep.deleted"],
    ["session-camel", "session", "deleted", "Webhook event: session.deleted"],
    ["workout-snake", "workout", "deleted", "Webhook event: workout.deleted"],
  ]);
  for (const prefix of [
    "deletion:sleep:sleep.deleted:",
    "deletion:session:session.deleted:",
    "deletion:workout:workout.deleted:",
  ]) {
    assert.ok(payload.evidenceParts?.some((artifact) => artifact.role.startsWith(prefix)));
  }
});

test("Oura record emitters preserve deletion, rest, and skipped-session fallback ids", () => {
  const start = "2026-04-22T01:00:00.000Z";
  const end = "2026-04-22T02:00:00.000Z";
  const payload = normalizeOuraSnapshot({
    importedAt: "2026-04-24T12:00:00.000Z",
    dailySleep: [{ score: 0 }],
    sleeps: [
      { type: "deleted" },
      { type: "rest", bedtime_start: start, bedtime_end: end, average_hrv: 0 },
      { type: "nap", bedtime_start: start, bedtime_end: end, average_hrv: 0 },
    ],
    sessions: [
      {
        start, end: start,
        get heart_rate(): never { throw new Error("skipped session metrics must not be read"); },
      },
      { start, end, type: "meditation", heart_rate: 0 },
    ],
    workouts: [
      {
        start, end: start,
        get active_calories(): never { throw new Error("skipped workout metrics must not be read"); },
      },
      { start, end, activity: false, activity_type: "running", distance: 0, active_calories: 0 },
    ],
  });

  assert.deepEqual(payload.events?.map((event) => [
    event.externalRef?.resourceType, event.externalRef?.resourceId, event.externalRef?.facet,
  ]), [
    ["daily-sleep", "daily-sleep-1", "sleep-score"],
    ["sleep", "sleep-2", "deleted"],
    ["sleep", "sleep-3", "average-hrv"],
    ["sleep", "sleep-4", undefined],
    ["sleep", "sleep-4", "average-hrv"],
    ["session", "session-6", undefined],
    ["workout", "workout-7", undefined],
  ]);
  assert.deepEqual(payload.evidenceParts?.slice(-4).map((part) => part.role), [
    "session:session-6", "session:session-6", "workout:workout-7", "workout:workout-7",
  ]);
  assert.equal(payload.events?.[3]?.fields?.sleepType, "nap");
  assert.equal(payload.events?.at(-1)?.fields?.activityType, "false");
  assert.equal(payload.events?.at(-1)?.fields?.distanceKm, 0);
  assert.deepEqual(payload.provenance?.importedSections, {
    personalInfo: false, dailyActivity: 0, dailySleep: 1, dailyReadiness: 0,
    dailySpO2: 0, sleeps: 3, sessions: 2, workouts: 2, deletions: 0,
  });
});

test("Oura identity resolution preserves nullish priority and explicit account short-circuiting", () => {
  for (const primary of [undefined, null, false, 0]) {
    const reads: string[] = [];
    const personalInfo = {
      get id() { reads.push("id"); return primary; },
      get user_id() { reads.push("user_id"); return "synthetic-profile"; },
      get userId(): never { throw new Error("lower-priority identity must not be read"); },
    };
    const payload = normalizeOuraSnapshot({
      importedAt: "2026-04-24T12:00:00.000Z", personalInfo,
    });
    const expected = primary === false ? undefined : primary === 0 ? "0" : "synthetic-profile";
    assert.equal(payload.accountId, expected);
    assert.equal(payload.provenance?.ouraUserId, expected);
    assert.deepEqual(reads, primary === undefined || primary === null
      ? ["id", "user_id", "id", "user_id"] : ["id", "id"]);

    reads.length = 0;
    const explicit = normalizeOuraSnapshot({
      importedAt: "2026-04-24T12:00:00.000Z", accountId: 0, personalInfo,
    });
    assert.equal(explicit.accountId, "0");
    assert.equal(explicit.provenance?.ouraUserId, expected);
    assert.deepEqual(reads, primary === undefined || primary === null
      ? ["id", "user_id"] : ["id"]);
  }
});

test("Oura record emitters preserve the first getter exception and stop before later sections", () => {
  const reads: string[] = [];
  const failure = new Error("synthetic sleep failure");
  assert.throws(() => normalizeOuraSnapshot({
    importedAt: "2026-04-24T12:00:00.000Z",
    personalInfo: { get id() { reads.push("identity"); return "synthetic-profile"; } },
    sleeps: [{ get type(): never { reads.push("sleep"); throw failure; } }],
    sessions: [{ get start_datetime(): never { throw new Error("later section was read"); } }],
  }), (error: unknown) => error === failure);
  assert.deepEqual(reads, ["identity", "sleep"]);
});

test("offset sleep timestamps retain the local wake day", () => {
  const payload = normalizeOuraSnapshot({ sleeps: [{
    id: "night", bedtime_start: "2026-05-03T23:00:00+10:00",
    bedtime_end: "2026-05-04T06:00:00+10:00", total_sleep_duration: 21600,
  }] });
  assert.equal(payload.events?.find(event => event.kind === "sleep_session")?.dayKey, "2026-05-04");
  assert.equal(payload.events?.find(event => event.fields?.metric === "sleep-total-minutes")?.dayKey, "2026-05-04");
});

test("an Oura workout without a day uses the local start date of its mirrored run", () => {
  const run = { id: "morning-run", activity: "running", distance: 5800,
    start_datetime: "2026-04-22T06:20:00+10:00", end_datetime: "2026-04-22T06:56:00+10:00" };
  const event = normalizeOuraSnapshot({ workouts: [run] }).events?.[0];
  assert.equal(event?.occurredAt, "2026-04-21T20:20:00.000Z");
  assert.equal(event.dayKey, "2026-04-22");
});

test("only complete original Oura workout-HR sessions carry workout provenance", () => {
  const run = { id: "ridge-track", activity: "running", source: "workout_heart_rate",
    start_datetime: "2030-08-12T06:12:00Z", end_datetime: "2030-08-12T06:49:00Z" };
  const stamp = (flags: Record<string, unknown>) =>
    normalizeOuraSnapshot({ workouts: [{ ...run, ...flags }] }).events?.[0]?.dataOrigin?.normalizerVersion;
  for (const disqualified of [{partial:true},{source:"manual"}]) {
    const correction = normalizeOuraSnapshot({workouts:[{...run,...disqualified,end_datetime:undefined}]}).events?.[0];
    assert.ok(correction);
    assert.equal(correction.externalRef?.resourceId,run.id);
    assert.equal(correction.dataOrigin?.normalizerVersion,undefined);
  }
  assert.equal(stamp({}), "oura-workout.v1");
  for (const flags of [{ partial: true }, { offBody: true }, { is_edited: true }]) assert.equal(stamp(flags), undefined);
});

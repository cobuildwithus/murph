import assert from "node:assert/strict";
import { test } from "vitest";

import {
  assembleBrowserVaultCoreReplica,
  createBrowserVaultReplica,
  createVaultReadModel,
  parseBrowserVaultCoreShard,
  parseBrowserVaultReplica,
  splitBrowserVaultReplica,
} from "../src/browser.ts";
import { resolveCanonicalRecordClass, type CanonicalEntity } from "../src/canonical-entities.ts";
import { isRunActivity } from "../src/browser-replica/runs.ts";

function session(entityId: string, date: string, attributes: Record<string, unknown>): CanonicalEntity {
  return {
    attributes, body: null, date, entityId, experimentSlug: null, family: "event", frontmatter: null,
    kind: "activity_session", links: [], lookupIds: [entityId], occurredAt: `${date}T12:00:00.000Z`,
    path: `ledger/events/2026/${entityId}.jsonl`, primaryLookupId: entityId, recordClass: resolveCanonicalRecordClass("event"),
    relatedIds: [], status: null, stream: null, tags: [], title: null,
  };
}

function watchRun(entityId: string, date: string, start: string, km: number, provider = "garmin", extra: Record<string, unknown> = {}) {
  return session(entityId, date, {
    activityType: "Running", dayKey: date, durationMinutes: 40, startAt: `${date}T${start}:00:00.000Z`, endAt: `${date}T${start}:40:00.000Z`,
    recordedAt: `${date}T23:00:00.000Z`,
    externalRef: { facet: null, system: provider, resourceType: "activity_session", resourceId: `${entityId}-resource` },
    workout: { metrics: { distanceKm: km } }, ...extra,
  });
}

const loggedRun = (entityId: string, date: string, km: number, activityType = "run") =>
  session(entityId, date, { activityType, distanceKm: km, durationMinutes: 30, source: "manual" });

async function runDays(entities: CanonicalEntity[]) {
  const replica = await createBrowserVaultReplica({
    generatedAt: "2026-11-18T12:00:00.000Z", metricPoints: [], sourceBundleHash: "runs-projection",
    vault: createVaultReadModel({ entities, metadata: { timezone: "America/Los_Angeles" }, vaultRoot: "browser://vault" }),
  });
  return replica;
}

test("run days count a watch run and its imported mirror once, add distinct runs, and keep the larger of watch and logged runs", async () => {
  const mirror = { dataOrigin: { aggregatorProvider: "junction", originConfidence: "high", sourceInstanceId: "garmin-watch",
    sourceProviderSlug: "garmin", sourceType: "watch", version: 1 } };
  const replica = await runDays([
    watchRun("evt_watch_morning", "2026-11-14", "07", 11.46),
    watchRun("evt_watch_morning_mirror", "2026-11-14", "07", 11.46, "junction", mirror),
    watchRun("evt_watch_evening", "2026-11-14", "18", 5),
    loggedRun("evt_chat_only", "2026-11-12", 5),
    loggedRun("evt_chat_same_day", "2026-11-10", 3),
    watchRun("evt_watch_same_day", "2026-11-10", "07", 4),
    loggedRun("evt_chat_walk", "2026-11-11", 6, "walk"),
    loggedRun("evt_chat_old", "2025-11-01", 10),
    session("evt_watch_no_distance", "2026-11-09", { activityType: "running", durationMinutes: 20,
      externalRef: { facet: null, system: "garmin", resourceType: "activity_session", resourceId: "nd" } }),
  ]);
  assert.deepEqual(replica.runs, { schemaVersion: 1, days: [
    { date: "2026-11-10", km: 4 }, { date: "2026-11-12", km: 5 }, { date: "2026-11-14", km: 16.46 },
  ] });

  const shards = await splitBrowserVaultReplica(replica);
  const core = parseBrowserVaultCoreShard(JSON.parse(JSON.stringify(shards.core)));
  assert.deepEqual(assembleBrowserVaultCoreReplica(core).runs, replica.runs);
});

test("a run that rounds to no distance is left out, and the replica still parses", async () => {
  const replica = await runDays([watchRun("evt_blip", "2026-11-13", "09", 0.0002), loggedRun("evt_real", "2026-11-12", 4.2)]);
  assert.deepEqual(replica.runs?.days, [{ date: "2026-11-12", km: 4.2 }]);
  assert.deepEqual(parseBrowserVaultReplica(JSON.parse(JSON.stringify(replica))).runs, replica.runs);
  const core = parseBrowserVaultCoreShard(JSON.parse(JSON.stringify((await splitBrowserVaultReplica(replica)).core)));
  assert.deepEqual(assembleBrowserVaultCoreReplica(core).runs, replica.runs);
});

test("an older core shard without run days parses with runs unknown", async () => {
  const replica = await runDays([]);
  assert.deepEqual(replica.runs, { schemaVersion: 1, days: [] });
  const { runs: _runs, ...older } = (await splitBrowserVaultReplica(replica)).core;
  assert.equal(parseBrowserVaultCoreShard(older).runs, undefined);
});

test("run activity names", () => {
  for (const name of ["run", "Running", "trail_running", "Treadmill Run", "virtual-run", "indoor running"]) assert.ok(isRunActivity(name), name);
  for (const name of ["walk", "rowing", "Functional strength training", "brunch", "cycling", null]) assert.ok(!isRunActivity(name), String(name));
});

test("Running includes today's local run before UTC midnight", async () => {
  const run = loggedRun("evt_local", "2026-05-12", 2.5);
  run.occurredAt = "2026-05-11T22:00:00Z";
  const replica = await createBrowserVaultReplica({
    generatedAt: "2026-05-11T22:30:00Z", metricPoints: [], sourceBundleHash: "runs-projection",
    vault: createVaultReadModel({ entities: [run], metadata: { timezone: "Asia/Tokyo" }, vaultRoot: "browser://vault" }),
  });
  assert.deepEqual(replica.runs?.days, [{ date: "2026-05-12", km: 2.5 }]);
});

test("Running counts compact Strava sport types from saved sessions", async () => {
  const replica = await runDays([
    watchRun("evt_trail", "2026-11-10", "08", 3, "strava", { activityType: "trailrun" }),
    watchRun("evt_virtual", "2026-11-11", "08", 5, "strava", { activityType: "virtualrun" }),
  ]);
  assert.deepEqual(replica.runs?.days, [{ date: "2026-11-10", km: 3 }, { date: "2026-11-11", km: 5 }]);
});

test("Running adds a timed logged run that is separate from the day's watch runs", async () => {
  const date = "2026-11-12";
  const log = loggedRun("evt_evening", date, 5);
  log.attributes.workout = { startedAt: `${date}T19:00:00Z`, endedAt: `${date}T19:40:00Z` };
  const watch = watchRun("evt_morning", date, "08", 3);
  const mirror = loggedRun("evt_copy", date, 3);
  mirror.attributes.workout = { startedAt: `${date}T08:00:00Z`, endedAt: `${date}T08:40:00Z` };
  assert.deepEqual((await runDays([watch, log])).runs?.days, [{ date, km: 8 }]);
  assert.deepEqual((await runDays([watch, log, mirror])).runs?.days, [{ date, km: 8 }]);
  const afternoon = watchRun("evt_afternoon", date, "14", 4);
  mirror.attributes.distanceKm = 6;
  assert.deepEqual((await runDays([watch, afternoon, mirror])).runs?.days, [{ date, km: 10 }]);
  delete log.attributes.workout;
  assert.deepEqual((await runDays([watch, log])).runs?.days, [{ date, km: 5 }]);
});

test("completed session minutes survive the core round trip and mirrored imports count once", async () => {
  const date = "2026-11-15";
  const duplicate = { dataOrigin: { aggregatorProvider: "junction", originConfidence: "high",
    sourceInstanceId: "watch-copy", sourceProviderSlug: "garmin", sourceType: "watch", version: 1 } };
  const replica = await runDays([
    watchRun("evt_course", date, "10", 6.8), watchRun("evt_import", date, "10", 6.8, "junction", duplicate),
    loggedRun("evt_bike", "2026-11-12", 2, "cycling"),
    loggedRun("evt_indoor", "2026-11-13", 1.9, "walk"),
    { ...session("evt_completed", "2026-11-16", { interventionType: "dry-sauna", sessionStatus: "completed",
      durationMinutes: 13 }), kind: "intervention_session" },
    { ...session("evt_skipped", "2026-11-16", { interventionType: "dry-sauna", sessionStatus: "missed",
      durationMinutes: 13 }), kind: "intervention_session" },
    session("evt_live", date, { activityType: "run", durationMinutes: 12, workout: { sourceApp: "murph-live" } }),
  ]);
  const { core } = await splitBrowserVaultReplica(replica);
  const decoded = assembleBrowserVaultCoreReplica(parseBrowserVaultCoreShard(core));
  assert.deepEqual(decoded.detailedWorkouts, [{ date: "2026-11-12", minutes: 30, type: "cycling" }]);
  assert.deepEqual(decoded.activitySessions, [
    { date: "2026-11-12", minutes: 30, type: "other" },
    { date: "2026-11-13", minutes: 30, type: "walk" }, { date, minutes: 40, type: "run" },
    { date: "2026-11-16", minutes: 13, type: "sauna" },
  ]);
  const { activitySessions: _sessions, ...older } = core;
  assert.equal(parseBrowserVaultCoreShard(older).activitySessions, undefined);
});

test("deduplicated wearable strength workouts retain their minutes and provider activity aliases", async () => {
  const date = "2026-11-16";
  const workout = { activityType: "Traditional Strength Training" };
  const mirror = { ...workout, dataOrigin: { aggregatorProvider: "junction", originConfidence: "high",
    sourceInstanceId: "fixture-watch", sourceProviderSlug: "apple_health_kit", sourceType: "watch", version: 1 } };
  const replica = await runDays([
    watchRun("evt_morning_lift", date, "07", 0, "apple_health_kit", workout),
    watchRun("evt_mirror_lift", date, "07", 0, "junction", mirror),
    watchRun("evt_evening_lift", date, "18", 0, "garmin", { activityType: "weights" }),
  ]);
  assert.deepEqual(replica.detailedWorkouts, Array.from({ length: 2 }, () => ({ date, minutes: 40, type: "strength_training" })));
});


test("qualified strength sessions retain source identity and late receipts through the core shard", async () => {
  const date = "2026-11-09", reportedAt = "2026-11-17T19:00:00Z";
  const older = "2026-08-18";
  const replica = await runDays([
    watchRun("evt_verified_lift", date, "08", 0, "garmin", { activityType: " Resistance-Training ", recordedAt: reportedAt }),
    watchRun("evt_ambiguous_lift", date, "18", 0, "garmin", { activityType: "Weights or cardio" }),
    loggedRun("evt_older_lift", older, 0, "weightlifting"),
  ]);
  const { core } = await splitBrowserVaultReplica(replica);
  const decoded = assembleBrowserVaultCoreReplica(parseBrowserVaultCoreShard(core));
  assert.deepEqual(decoded.strengthSessions?.map(r => [r.id, r.date, r.minutes]), [
    ["evt_older_lift", older, 30], ["evt_verified_lift", date, 40],
  ]);
  assert.equal(decoded.strengthSessions?.[1].reportedAt, reportedAt);
  assert.equal(decoded.strengthSessions?.[1].provider, "garmin");
  assert.ok(decoded.activitySessions?.every(r => r.date !== older));
  const { strengthSessions: _strength, ...prior } = core;
  assert.equal(parseBrowserVaultCoreShard(prior).strengthSessions, undefined);
});

test("preserves qualifying originals before reconciling workout mirrors", async () => {
  const date = "2026-11-05";
  const row = (id: string, activityType: string, provider: string, recordedAt: string) =>
    watchRun(id, date, "12", 0, provider, { activityType, recordedAt });
  const early = date + "T14:00:00Z";
  const late = "2026-11-14T18:00:00Z";
  const lifts = [row("evt_first", "strength", "manual", early), row("evt_later", "strength", "garmin", late)];
  const generic = row("evt_untyped", "activity", "garmin", late);
  generic.attributes.workout = { heartRateZones: [{ zone: 1, durationMinutes: 40 }] };
  const mixed = await runDays([lifts[0], generic]);
  assert.deepEqual(mixed.strengthSessions?.map(r => r.id), ["evt_first"]);
  const copies = await runDays(lifts);
  assert.deepEqual(copies.strengthSessions?.map(r => r.reportedAt).sort(), [early, late]);
  assert.equal(copies.activitySessions?.length, 1);
});

test("maps vetted provider strength sports on stored workout records", async () => {
  const sports = [
    ["strava", "WeightTraining"], ["strava", "weighttraining"],
    ["apple_health_kit", "Traditional Strength Training"], ["apple_health", "functional-strength-training"],
    ["apple_watch", "traditionalStrengthTraining"], ["apple_health_kit", "functionalStrengthTraining"],
    ["apple_health", "HKWorkoutActivityTypeFunctionalStrengthTraining"], ["garmin", "strength_training"],
  ];
  const negatives = [["strava", "Workout"], ["apple_health", "Functional fitness"],
    ["manual", "WeightTraining"], ["garmin", "weights-or-cardio"], ["strava", "we ighttraining"]];
  const rows = [...sports, ...negatives].map(([provider, activityType], i) =>
    watchRun("evt_sport_" + i, "2026-09-14", "10", 0, provider, { activityType }));
  const sessions = (await runDays(rows)).strengthSessions;
  assert.deepEqual(sessions?.map(r => [r.id, r.type]).sort(), sports.map(([provider], i) =>
    ["evt_sport_" + i, provider === "strava" ? "weight_training" : "strength_training"]));
});

test("projects completed strength interventions on the session local day", async () => {
  const date = "2026-10-16", recordedAt = "2026-11-03T07:00:00Z";
  const intervention = (id: string, interventionType: string, sessionStatus: string) => ({
    ...session(id, "2026-10-17", { interventionType, sessionStatus, sessionLocalDate: date,
      durationMinutes: 33, recordedAt }), kind: "intervention_session",
  });
  const types = ["strength", "strength-training", "resistance_training", "weight-training", "weightlifting"];
  const publication = await runDays([...types.map((type, i) => intervention("evt_done_" + i, type, "completed")),
    intervention("evt_missed", "strength", "missed"), intervention("evt_unknown", "gym session", "completed")]);
  assert.deepEqual(publication.strengthSessions?.map(r => [r.id, r.date, r.minutes, r.reportedAt, r.receivedAt]).sort(),
    types.map((_, i) => ["evt_done_" + i, date, 33, recordedAt, recordedAt]));
});

test("drops only strength rows with impossible release dates in full and core replicas", async () => {
  const r = await runDays([]);
  const good = { date: "2026-11-10", provider: "manual", minutes: 25, reportedAt: "2026-11-11T00:40:00+01:00" };
  const rows = [good, { ...good, reportedAt: "2026-02-30" }, { ...good, reportedAt: "yesterday" },
    { ...good, receivedAt: null }, { ...good, reportedAt: 1234 }];
  const { core } = await splitBrowserVaultReplica(r);
  assert.deepEqual(parseBrowserVaultReplica({ ...r, strengthSessions: rows }).strengthSessions, [good]);
  assert.deepEqual(parseBrowserVaultCoreShard({ ...core, strengthSessions: rows }).strengthSessions, [good]);
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as corePort from "@murphai/core";
import { importDeviceProviderSnapshot } from "@murphai/importers";
import { createBrowserVaultReplica, readBrowserVaultReplicaSource } from "@murphai/query/browser-replica-server";
import { digest, projectedWorkout } from "../../src/lib/health-time/workout-source";
import { cardQuote } from "../../src/lib/health-time/owner-view";
import { createHash, randomUUID } from "node:crypto";
import { toLocalDayKey } from "@murphai/contracts";
import { BROWSER_VAULT_REPLICA_CURRENT_GENERATION } from "@murphai/contracts/browser-vault";
import { expect, vi } from "vitest";
import { GET } from "../../app/api/game/v1/health/time/route";
import * as gameFacts from "../../src/lib/health-time/game-facts";
import { createHealthPost } from "../../src/lib/health-wins/writes";
import * as gameMedia from "../../src/lib/game/media";
import { runGameCommand, mediaKeyPrefixFor } from "../../src/lib/game/service";
import * as gameAuth from "../../src/lib/game/http/auth";
import type { HostedNativeMemberAuth } from "../../src/lib/better-auth/native-auth";
import * as gameCrypto from "../../src/lib/game/crypto";
import { exactTask } from "../../src/lib/health-time/task-decision";
import { sealGameText } from "../../src/lib/game/crypto";
import { estimateGoal, earningVersions, occurrenceId, pay, replayWeek, storedPin, type Candidate } from "../../src/lib/health-time/earning-week";
import { PacedWeek } from "../../src/lib/health-time/paced-week";
import * as timeEvent from "../../src/lib/health-time/event";
import { readRunEstimate, readTime, readTimeWeek } from "../../src/lib/health-time/read";
import { prepareTimeEntries } from "../../src/lib/health-time/ledger";
import { commitTimeBatch, reconcileTime } from "../../src/lib/health-time/reconcile";
import { readWorkoutReservations } from "../../src/lib/health-time/workout-admission";
import { datedClearance } from "../../src/lib/health-time/vault-facts";
import { sealHealthTexts } from "../../src/lib/health-wins/crypto";
import { recordedActivitySummary } from "../../src/lib/health-wins/engine/recorded";
import { activitySummaryTarget } from "../../src/lib/health-wins/recorded-summary";
import type { RecordedActivitySummary } from "../../src/lib/health-wins/engine/types";
import { saveRecordedActivity } from "../../src/lib/health-wins/recorded-activities";
import type { YouInputs } from "../../src/lib/health-you/evidence";
import { offset } from "../../src/lib/health-you/engine/model";
import { buildViews } from "../../src/lib/health-you/views";
import { revokeHostedConsentScope } from "../../src/lib/legal/consent";
import { getPrisma } from "../../src/lib/prisma";

import { mondayOf } from "../../src/lib/health-you/commitments/catalog";
import { ageAt, legacyRiskAnchor, reservedLogs, snapshot } from "../../src/lib/health-you/engine";
import type { Time3Pin } from "../../src/lib/health-time/types";
import * as taskResolver from "../../src/lib/health-time/task-resolver";
import * as recorderFacts from "../../src/lib/health-time/recorder-facts";

const monday = "2030-07-01", noon = (day: string) => new Date(day + "T12:00:00Z");
function inputs(asOf: string): YouInputs {
  const history = Array.from({ length: 35 }, (_,i) => ({ date: offset(monday,i-35), type: "main", source: "garmin",
    series_method: "unspecified", asleep_min: 458 }));
  return { asOf, timeObservedAt: noon(asOf).toISOString(), timeZone: "UTC", sourceRevision: "b".repeat(64),
    historyFrom: offset(monday,-60), hasWearableData: true, hasRecentLabReport: false, markers: [],
    evidence: { profile: { age: 43, sex: "female" },
      sleep_sessions: [...history, { date: monday, key: "total-sleep-minutes", type: "main", series_method: "unspecified",
        source: "garmin", asleep_min: 460, timeSummary: true, timeSourceId: "observed-night" }],
      workouts: [...Array.from({ length: 20 }, (_,i) => ({ date: offset(monday,-28 + Math.floor(i/5)*7 + i%5),
        type: "strength_training", provider: "garmin", minutes: 32 })), { id: "relayed-lift", type: "strength_training", provider: "apple_health", minutes: 24, date: monday }] },
  };
}
function oraclePin(source: YouInputs, week: string, lift?: number): Time3Pin {
  const day = offset(week,-1), { age } = ageAt(source.evidence,week,source.asOf);
  const rows = snapshot(source.evidence,day,age,"2");
  return { version: "time-3", week, zone: source.timeZone, age, sex: "2", lane: "sessions", eligible: true,
    movement_ok: true, food_ok: false, zones_ok: false, history: lift === undefined ? {} : { lift }, schedule: { lift: 7 }, step_wear: "unknown",
    sleep_provider: "garmin", step_provider: null, reserve: reservedLogs(rows,age,new Set(["lifting","sleep","aerobic"])),
    ...legacyRiskAnchor(source.evidence,day,age,"2") };
}

async function publication(memberId: string, day: string, source = inputs(day)) {
  const db = getPrisma(), revision = randomUUID();
  const ref = { schema: "murph.hosted-browser-vault-replica-ref.v1", replicaSchema: "murph.browser-vault-replica",
    dataVersion: source.sourceRevision, sourceBundleHash: "a".repeat(64), byteLength: 128, generatedAt: source.timeObservedAt!,
    generation: BROWSER_VAULT_REPLICA_CURRENT_GENERATION, keyId: "fixture-key", runtimeRootKeyId: "fixture-root",
    objectKey: "users/browser-vault-replicas/opaque/replica.json" };
  await db.hostedWorkspace.upsert({ where: { userId: memberId }, create: { userId: memberId, browserVaultReplicaRef: ref },
    update: { browserVaultReplicaRef: ref } });
  const views = buildViews(source);
  if (!views.commitments) throw Error("Missing synthetic commitment view.");
  views.commitments.offers = [{ idea: "strength", goal: 3, last: 1, weeks: 1, threshold: null },
    { idea: "runs", goal: 1, last: 0, weeks: 1, threshold: null }];
  const time = datedClearance(source);
  const [viewsEncrypted] = await sealHealthTexts([{ memberId, table: "health_you_cache", rowId: revision, field: "views",
    value: JSON.stringify({ views, timeZone: source.timeZone, generatedAt: ref.generatedAt, timeEligible: true, timeLegacyMovementDays: time.legacyDates, timeMovementDays: time.dates, timeZoneDays: time.zones,
      publication: { dataVersion: ref.dataVersion, answerIds: [] } }) }]);
  const data = { revision, dependency: "fixture", viewsEncrypted };
  await db.healthYouCache.upsert({ where: { memberId }, create: { memberId, ...data }, update: data });
  return { inputs: source, revision, time };
}
async function dailyGame(memberId: string, zone = "UTC", task = "pushups", kind = "photo", custom = "a synthetic uncatalogued task") {
  const db = getPrisma(), id = randomUUID();
  const words = JSON.stringify({ v: 1, versions: [{ n: 1, stakes: [], tasks: [{ seat: 0, text: task }] },
    { n: 2, stakes: [], tasks: [{ seat: 0, text: custom }] },
    { n: 3, stakes: [], tasks: [{ seat: 0, text: task }] }] });
  const termsWordsEncrypted = await sealGameText({ table: "game", rowId: id, memberId, field: "terms_words" }, words);
  return db.game.create({ data: { id, status: "live", wordsOwnerMemberId: memberId, lengthDays: 14,
    termsWordsEncrypted: termsWordsEncrypted!, terms: { v: 1, versions: [0, 3, 7].map((fromDay,i) => ({
      n: i+1, fromDay, checkInKind: kind, stakes: [], schedule: { days: [0,1,2,3,4,5,6] } })) },
    players: { create: { seat: 0, memberId, dayOne: noon(monday), timeZone: zone, joinedAt: noon(offset(monday,-1)) } } } });
}

export async function earningScenario(auth: HostedNativeMemberAuth) {
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("HOSTED_AUTH_STORAGE_KEY", Buffer.alloc(32, 7).toString("base64url"));
  const db = getPrisma(), id = auth.member.id;
  const firstNameEncrypted = await sealGameText({ table: "game_profile", rowId: id, memberId: id, field: "first_name" }, "Fixture");
  await db.gameProfile.create({ data: { memberId: id, firstNameEncrypted: firstNameEncrypted!, timeZone: "UTC" } });
  const game = await dailyGame(id);
  const post = (idx: number, kind = "photo", received = idx) => db.gameEntry.create({ data: { id: randomUUID(), gameId: game.id,
    dayIndex: idx, memberId: id, attempt: 1, kind, receivedAt: noon(offset(monday,received)), mediaKeys: [randomUUID()] } });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(noon(monday));
    const first = await publication(id,monday);
    await timeEvent.reconcileTimeAfterEvent(id,{ kind: "photo", gameId: game.id, entryId: randomUUID() });
    expect(await db.healthTimeEntry.count({ where: { memberId: id } })).toBe(0);
    const initial = await reconcileTime(id,first);
    expect(initial.map(r => r.kind)).toEqual(["week_pin","occurrence"]);
    const before = await readTime(auth,{ today: monday });
    const identity = vi.spyOn(gameAuth,"requireGameMemberAuth").mockResolvedValue(auth);
    try {
      const response = await GET(new Request("https://unit.example.test/api/game/v1/health/time"));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(before);
    } finally { identity.mockRestore(); }
    const quote = before.cards.find(c => c.gameId === game.id)?.amount;
    expect(quote).toBeGreaterThan(0);
    expect(before.ideas.strength).toBeGreaterThan(0);
    expect(before.ideas).not.toHaveProperty("runs");
    const firstPhoto = await post(0);
    const started = performance.now();
    const event = timeEvent.reconcileTimeAfterEvent(id,{ kind: "photo", gameId: game.id, entryId: firstPhoto.id }).then(() => Math.round(performance.now() - started));
    const [eventMs] = await Promise.all([event,reconcileTime(id,first)]);
    console.info("Photo event reconciliation (ms)", eventMs);
    const after = await readTime(auth,{ today: monday });
    expect(after.balance-before.balance).toBe(quote);
    // An original device lift and a credited photo consume the same daily identity.
    const watchCopy: Candidate = { observedAt: noon(monday).toISOString(), sourceKind: "vault", sourceId: "synthetic-device-session", revision: "device-fixture",
      action: { kind: "strength_session", id: occurrenceId("strength_session", monday), day: monday, received: monday,
        proof: "device", provider: "garmin", original: true, complete: true, eligible_on_day: true, identity_resolved: true,
        dose: 1, minutes: 24, strength_purpose: true, start_s: noon(monday).getTime()/1000,
        end_s: noon(monday).getTime()/1000 + 24*60 },
    };
    const savedWeek = await readTimeWeek(id, monday);
    const pinned = storedPin(savedWeek.rows)!.pin;
    expect(pay(new PacedWeek(pinned), watchCopy, 4)).toBeNull();
    expect(pay(replayWeek(pinned, savedWeek.rows), watchCopy, 4)).toBeNull();
    expect(after.cards).toEqual([{ gameId: game.id, amount: 0 }]);
    expect(await reconcileTime(id,first)).toEqual([]);
    await db.gameEntry.update({ where: { id: firstPhoto.id }, data: { withdrawnAt: noon(monday) } });

    const tuesday = offset(monday,1);
    vi.setSystemTime(noon(tuesday));
    await publication(id,tuesday);
    const pending = await post(1);
    const realEvent = timeEvent.reconcileTimeAfterEvent;
    const measure = vi.spyOn(timeEvent, "reconcileTimeAfterEvent").mockImplementation(async (...args) => {
      const start = performance.now();
      await realEvent(...args);
      console.info("Recording event reconciliation (ms)", Math.round(performance.now() - start));
    });
    try {
      await saveRecordedActivity(auth, { id: randomUUID(), kind: "run", startedAt: noon(tuesday).toISOString(), movingSec: 1800, elapsedSec: 1900 });
      expect(measure).toHaveBeenCalledOnce();
    } finally { measure.mockRestore(); }
    expect((await readTime(auth,{ today: tuesday })).balance).toBe(after.balance);
    await timeEvent.reconcileTimeAfterEvent(id,{ kind: "photo", gameId: game.id, entryId: pending.id });
    const tuesdayView = await readTime(auth,{ today: tuesday });
    expect(tuesdayView.balance).toBeGreaterThan(after.balance);
    await post(2,"photo",4);

    await post(4,"words");

    const next = offset(monday,9);
    vi.setSystemTime(noon(next));
    const second = await publication(id,next);
    // A timely custom photo becomes visible between the seal scan and its locked recheck.
    const readGames = gameFacts.weekGames;
    const interleave = vi.spyOn(gameFacts,"weekGames").mockImplementationOnce(async (...args) => {
      const before = await readGames(...args);
      await post(3);
      return before;
    });
    const late = await reconcileTime(id,second).finally(() => interleave.mockRestore());
    expect(late.map(r => r.kind)).toEqual(["occurrence","week_pin"]);
    // The recording event and an unresolved publication both precede the definitive classifier response.
    await timeEvent.reconcileTimeAfterEvent(id,{ kind: "recording", recordingId: randomUUID() });
    expect((await readTimeWeek(id,monday)).rows.some(r => r.kind === "week_seal")).toBe(false);
    const resolve = vi.spyOn(taskResolver,"lookupTimeTask").mockResolvedValue(exactTask("strength session")!);
    try { expect((await reconcileTime(id,second)).map(r => r.kind)).toEqual(["occurrence","week_seal"]); }
    finally { resolve.mockRestore(); }
    expect(await reconcileTime(id,second)).toEqual([]);
    const persisted = await readTimeWeek(id,monday);
    const pin = oraclePin(first.inputs,monday,5);
    expect(pinned.history).toEqual(pin.history);
    const pure = new PacedWeek({ ...pin, schedule: { lift: 7 } });
    const qualified = { eligible_on_day: true, complete: true, identity_resolved: true };
    const sleep = pure.apply({ ...qualified, id: "sleep_duration/"+monday, day: monday, received: monday, kind: "sleep_duration",
      dose: 460/60, proof: "device", original: true, provider: "garmin", main: true });
    const expected = [sleep.credit];
    for (const d of [0,1,2,3]) {
      const day = offset(monday,d);
      expected.push(pure.apply({ ...qualified, id: "strength_session/"+day, kind: "strength_session", day, received: offset(day,d === 2 ? 2 : 0),
        dose: 1, proof: "photo", strength_purpose: true, movement_visible: true, unique_photo: true,
        own_joined: true, matched: true, credited: true, schedule_days: 7 }).credit);
    }
    const shares = expected.slice(1).map(credit => credit.standard[1]);
    expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(1);
    const seal = pure.seal(next);
    expect(seal.credit.standard[1]).toBeGreaterThan(0);
    expected.push(seal.credit);
    const restart = replayWeek(pinned,persisted.rows);
    expect(restart.balance).toEqual(seal.balance);
    expect(restart.seal(next).reason).toBe("already_sealed");
    const older = savedWeek.rows.map(row => row.kind === "week_pin" ? { ...row, state: { ...row.state, modelVersion: "prior-scorer" } } : row);
    expect(replayWeek(storedPin(older)!.pin,older).balance).toEqual(replayWeek(pinned,savedWeek.rows).balance);
    expect(persisted.rows.filter(r => r.kind === "occurrence" || r.kind === "week_seal").map(({ standard, reference, personal }) =>
      ({ standard, reference, personal }))).toEqual(expected);
    expect((await readTime(auth,{ today: next })).balance).toEqual(seal.balance.standard[1]);
    const nextQuote = (await readTime(auth, { today: next })).cards.find(c => c.gameId === game.id)?.amount;
    expect(nextQuote).toBeGreaterThan(0);
    const storedMedia = vi.spyOn(gameMedia, "statGameMedia").mockResolvedValue({ byteLength: 291, contentType: "image/jpeg" });
    const observe = vi.spyOn(timeEvent, "reconcileTimeAfterEvent").mockImplementation(async (...args) => {
      const start = performance.now();
      await realEvent(...args);
      console.info("Committed photo event reconciliation (ms)", Math.round(performance.now() - start));
    });
    try {
      const posted = await runGameCommand({ actorMemberId: id, now: noon(next), command: {
        type: "post", gameId: game.id, entryId: randomUUID(), kind: "photo", mediaKeys: [mediaKeyPrefixFor(id) + "c".repeat(64) + ".jpg"],
      } });
      expect(posted).toMatchObject({ ok: true });
      expect(observe).toHaveBeenCalledOnce();
    } finally { observe.mockRestore(); storedMedia.mockRestore(); }
    expect(await reconcileTime(id, second)).toEqual([]);
    const nextWeek = offset(monday, 7);
    const nextPin = oraclePin(second.inputs,nextWeek);
    expect(storedPin((await readTimeWeek(id,nextWeek)).rows)?.pin.history).toEqual(nextPin.history);
    const secondBook = new PacedWeek(nextPin);
    const added = secondBook.apply({ ...qualified, id: "strength_session/" + next, kind: "strength_session",
      day: next, received: next, dose: 1, proof: "photo", strength_purpose: true, movement_visible: true,
      unique_photo: true, own_joined: true, matched: true, credited: true, schedule_days: 7 }).credit;
    expect((await readTimeWeek(id, nextWeek)).rows.at(-1)).toMatchObject({ kind: "occurrence", class: "strength_session", ...added });
    expect(nextQuote).toBe(added.standard[1]);
    const final = await readTime(auth, { today: next });
    expect(final.balance).toBe(seal.balance.standard[1] + added.standard[1]);
    expect(final.groups.reduce((sum, group) => sum + group.amount, 0)).toBe(final.balance);
    const distant = offset(monday, 37);
    vi.setSystemTime(noon(distant));
    const returnVisit = await publication(id, distant);
    await timeEvent.reconcileTimeAfterEvent(id,{ kind: "photo", gameId: game.id, entryId: randomUUID() });
    // Publication alone can open or seal a week.
    const currentWeek = offset(monday, 35);
    expect((await readTimeWeek(id, currentWeek)).rows).toEqual([]);
    vi.stubEnv("MURPH_GAME_ENABLED", "false");
    expect(await reconcileTime(id, returnVisit)).toEqual([]);
    vi.stubEnv("MURPH_GAME_ENABLED", "true");
    const catchUp = await reconcileTime(id, returnVisit);
    const closed = catchUp.filter(r => r.kind === "week_seal");
    expect(closed.length).toBeGreaterThanOrEqual(1);
    expect(closed.length).toBeLessThanOrEqual(2);
    expect((await readTimeWeek(id, currentWeek)).rows[0]?.kind).toBe("week_pin");
    await reconcileTime(id, returnVisit);
    await reconcileTime(id, returnVisit);
    expect(await reconcileTime(id, returnVisit)).toEqual([]);
    const count = await db.healthTimeEntry.count({ where: { memberId: id } });
    await revokeHostedConsentScope({ memberId: id, scope: "launch.health-data", prisma: db });
    await timeEvent.reconcileTimeAfterEvent(id,{ kind: "photo", gameId: game.id, entryId: randomUUID() });
    await expect(reconcileTime(id,returnVisit)).rejects.toMatchObject({ httpStatus: 403 });
    expect(await db.healthTimeEntry.count({ where: { memberId: id } })).toBe(count);
  } finally {
    vi.useRealTimers();
    await db.game.delete({ where: { id: game.id } });
  }
}

/** Model a durable historical save using the source's server receipt time. Retry through the real PUT service. */
async function recorded(memberId: string, kind: "walk" | "ride" | "run", day: string, distanceM: number, time = "09:00", received = day, options: { id?: string; elapsedSec?: number; movingSec?: number; storedDay?: string; savedAt?: Date } = {}) {
  const summary: RecordedActivitySummary = { id: options.id ?? randomUUID(), kind, startedAt: day + "T"+time+":00Z", elapsedSec: options.elapsedSec ?? 1800,
    movingSec: options.movingSec ?? 1800, route: { distanceM, climbM: 6, splits: Array.from({ length: Math.ceil(distanceM / 1000) }, (_,i) => {
      const meters = Math.min(1000,distanceM - 1000*i);
      return { distanceM: meters, seconds: Math.floor((options.movingSec ?? 1800) * meters / distanceM) };
    }) } };
  const [summaryEncrypted] = await sealHealthTexts([{ ...activitySummaryTarget(memberId,summary.id), value: JSON.stringify(recordedActivitySummary(summary)) }]);
  await getPrisma().healthActivity.create({ data: { id: summary.id, memberId, day: options.storedDay ?? day, createdAt: options.savedAt ?? noon(received), summaryEncrypted } });
  return summary;
}

function launchInputs(day: string, restricted: boolean, stepWeek = false) {
  const input = inputs(day);
  if (restricted) input.evidence.profile = { ...input.evidence.profile, exercise_restriction: true };
  input.evidence.workouts = [{ id: "original-run", type: "run", date: monday, provider: "apple_watch", minutes: 30 }];
  input.typedWorkouts = [{ kind: "running", provider: "apple", sourceId: "original-run",
    start: monday+"T09:00:00Z", end: monday+"T09:30:00Z", movingMs:1800000, distance_m: 4750 }];
  if (stepWeek) {
    const week = offset(monday,7);
    input.evidence.daily = Array.from({ length: 43 }, (_,i) => ({ date: offset(week,i-42),
      key: "steps", source: "garmin", series_method: "wrist", steps: i === 42 ? 9015 : 6000,
      timeSummary: i === 42, timeSourceId: "wrist-day-" + i }));
  }
  return input;
}

export async function launchScenario(auth: HostedNativeMemberAuth, restricted: boolean) {
  const db = getPrisma(), member = auth.member.id;
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("HOSTED_AUTH_STORAGE_KEY", Buffer.alloc(32, 7).toString("base64url"));
  const firstNameEncrypted = await sealGameText({ table: "game_profile", rowId: member, memberId: member, field: "first_name" }, "Fixture");
  await db.gameProfile.create({ data: { memberId: member, firstNameEncrypted: firstNameEncrypted!, timeZone: "UTC" } });
  const game = await dailyGame(member);
  try {
    vi.setSystemTime(noon(monday));
    const start = await publication(member,monday,launchInputs(monday,restricted));
    await reconcileTime(member,start);
    const runBefore = await readTime(auth);
    const duplicate = await recorded(member,"run",monday,4750);
    await saveRecordedActivity(auth,duplicate);
    expect(runBefore.runLines ?? []).toHaveLength(restricted ? 0 : 1);
    const runAfter = await readTime(auth);
    expect(runAfter.runLines ?? []).toHaveLength(restricted ? 0 : 1);
    expect(runAfter.balance - runBefore.balance).toBe(0);

    const tue = offset(monday,1);
    vi.setSystemTime(noon(tue));
    await publication(member,tue,launchInputs(tue,restricted));
    const walk = await recorded(member,"walk",tue,2500);
    await saveRecordedActivity(auth,walk);
    const view = await readTime(auth);
    const quote = view.cards[0]?.amount;
    if (restricted) expect(quote).toBeNull();
    else expect(quote).toBeGreaterThan(0);
    const media = vi.spyOn(gameMedia,"statGameMedia").mockResolvedValue({ byteLength: 292, contentType: "image/jpeg" });
    try {
      const result = await runGameCommand({ actorMemberId: member, now: noon(tue), command: { type: "post", gameId: game.id,
        entryId: randomUUID(), kind: "photo", mediaKeys: [mediaKeyPrefixFor(member) + "a".repeat(64) + ".jpg"] } });
      expect(result).toMatchObject({ ok: true });
    } finally { media.mockRestore(); }
    const wed = offset(monday,2);
    vi.setSystemTime(noon(wed));
    const pub = await publication(member,wed,launchInputs(wed,restricted));
    const implausible = await recorded(member,"run",wed,20000); // 40 km/h, including a previously stored summary.
    await expect(saveRecordedActivity(auth,implausible)).rejects.toThrow("Check the recorded pace.");
    await reconcileTime(member,pub);
    expect(await reconcileTime(member,pub)).toEqual([]);
    const history = await readTimeWeek(member,monday);
    const occurrences = history.rows.filter(r => r.kind === "occurrence");
    const classes = occurrences.map(r => r.class).sort();
    expect(classes).toEqual(restricted ? ["sleep_duration"] : ["running","sleep_duration","strength_session","walking"]);
    expect(occurrences.every(r => r.settlement.state.evidence === "launch-1")).toBe(true);
    if (!restricted) {
      expect(occurrences.find(r => r.class === "running")?.sourceKind).toBe("workout");
      expect(occurrences.find(r => r.class === "walking")?.sourceKind).toBe("workout");
      expect(occurrences.find(r => r.class === "strength_session")?.standard[1]).toBe(quote);
      const actor = vi.spyOn(gameAuth,"requireGameMemberAuth").mockResolvedValue(auth);
      try {
        const res = await GET(new Request("https://unit.example.test/api/game/v1/health/time"));
        expect(res.status).toBe(200);
        const wire = await res.json();
        expect(wire.entries).toHaveLength(4);
        expect(wire.groups).toHaveLength(4);
        expect(wire.cards[0].amount).toBeGreaterThan(0);
      } finally { actor.mockRestore(); }
    }
    const replayed = replayWeek(storedPin(history.rows)!.pin,history.rows);
    expect(replayed.balance.standard[1]).toBe((await readTime(auth)).balance);

    // A new Monday can select the settled wrist stream. The same pin cannot own walking and wrist steps.
    const next = offset(monday,8);
    vi.setSystemTime(noon(next));
    const steps = await publication(member,next,launchInputs(next,restricted,true));
    await reconcileTime(member,steps);
    const nextRows = (await readTimeWeek(member,offset(monday,7))).rows;
    expect(nextRows.filter(r => r.kind === "occurrence").map(r => r.class)).toEqual(restricted ? [] : ["steps_day"]);
    const all = await readTime(auth);
    // Independent kernel examples in receipt seconds for this schedule, dose and week owner.
    const totals = Object.fromEntries(all.groups.map(group => [group.key,group.amount]));
    expect(totals).toEqual(restricted ? { sleep: 159 } : { runs: 2493, walks: 997, strength: 982, sleep: 160, steps: 1829 });
    expect(all.groups.map(g => g.key).sort()).toEqual(restricted ? ["sleep"] : ["runs","sleep","steps","strength","walks"]);
  } finally { await db.game.delete({ where: { id: game.id } }); }
}

export async function freshRecorderScenario(auth: HostedNativeMemberAuth, direct = false) {
  const db = getPrisma(), member = auth.member.id, realNow = Date.now();
  // Keep the whole synthetic walk on one local day even when this suite runs at midnight UTC.
  const zone = [ "America/New_York", "Asia/Tokyo" ].find(zone =>
    toLocalDayKey(new Date(realNow - 2100000),zone) === toLocalDayKey(new Date(realNow + 60000),zone))!;
  const clock = new Date(realNow + 60000);
  const day = toLocalDayKey(clock,zone);
  const name = await sealGameText({ table: "game_profile", rowId: member, memberId: member, field: "first_name" }, "Fixture");
  await db.gameProfile.create({ data: { memberId: member, firstNameEncrypted: name!, timeZone: zone } });
  const input: YouInputs = { ...inputs(day), timeZone: zone, historyFrom: offset(day,-70), timeObservedAt: clock.toISOString(),
    evidence: { profile: { age: 43, sex: "female" } } };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock);
  try {
    await reconcileTime(member,await publication(member,day,input));
    const activity = { id: randomUUID(), kind: "walk" as const, startedAt: new Date(realNow - 2100000).toISOString(),
      elapsedSec: 1800, movingSec: 1800, route: { distanceM: 2000, climbM: 1,
        splits: [{ distanceM: 1000, seconds: 900 }, { distanceM: 1000, seconds: 900 }] } };
    expect(await db.healthActivity.count({ where: { id: activity.id } })).toBe(0);
    const receipts = (await readTimeWeek(member,mondayOf(day))).rows;
    const card = replayWeek(storedPin(receipts)!.pin,receipts).estimate({ day, kind: "walking", dose: 30,
      id: occurrenceId("walking",day), eligible_on_day: true });
    expect(card?.standard[1]).toBe(997);
    // Swap the published pointer after loading the source, before its admission guard.
    const original = recorderFacts.weekRecordings;
    const swap = vi.spyOn(recorderFacts,"weekRecordings").mockImplementationOnce(async (...args) => {
      await publication(member,day,input);
      return original(...args);
    });
    try {
      if (direct) {
        await createHealthPost(auth,{ id: randomUUID(), activity, caption: "Circuit beside the reservoir" });
      } else await saveRecordedActivity(auth,activity);
      expect(swap).toHaveBeenCalledTimes(2);
    }
    finally { swap.mockRestore(); }
    const view = await readTime(auth);
    expect(view.entries).toMatchObject([{ day, label: "Walk", amount: 997 }]);
    expect(view.balance).toBe(card?.standard[1]);
  } finally { vi.useRealTimers(); }
}

export async function gameCalendarScenario(auth: HostedNativeMemberAuth) {
  const db = getPrisma(), member = auth.member.id;
  const games: string[] = [];
  const zone = "America/Los_Angeles";
  const name = await sealGameText({ table: "game_profile", rowId: member, memberId: member, field: "first_name" }, "Fixture");
  await db.gameProfile.create({ data: { memberId: member, timeZone: zone, firstNameEncrypted: name! } });
  const create = async (tz: string, task = "pushups", kind = "photo") => {
    const g = await dailyGame(member,tz,task,kind,task);
    games.push(g.id);
    return g.id;
  };
  const photo = (gameId: string, id: string, dayIndex: number, receivedAt: Date) =>
    db.gameEntry.create({ data: { id, gameId, dayIndex, receivedAt, memberId: member, kind: "photo", attempt: 1, mediaKeys: [randomUUID()] } });
  const publish = async (clock: Date) => {
    vi.setSystemTime(clock);
    const day = toLocalDayKey(clock,zone);
    return publication(member,day,{ ...inputs(day), timeZone: zone, timeObservedAt: clock.toISOString() });
  };
  try {
    const early = await create("Asia/Tokyo"), later = await create("Asia/Tokyo");
    const grace = await create(zone), hr = await create(zone,"pushups","heart_rate");
    const first = await photo(early,"z-"+randomUUID(),0,new Date("2030-06-30T19:00:00Z"));
    await photo(later,"a-"+randomUUID(),0,new Date("2030-06-30T19:30:00Z"));
    await db.gamePlayer.updateMany({ where: { gameId: early,memberId: member }, data: { leftAt: new Date("2030-06-30T20:00:00Z") } });
    await reconcileTime(member,await publish(noon(monday)));
    const week = await readTimeWeek(member,monday);
    expect(week.rows.find(r => r.kind === "occurrence" && r.class === "strength_session")).toMatchObject({ sourceId: first.id });
    const earlyView = await readTime(auth);
    expect(earlyView.cards.map(c => c.gameId)).not.toContain(early);
    expect(earlyView.cards.find(c => c.gameId === hr)?.amount).toBeNull();
    const clock = new Date("2030-07-08T08:00:00Z"); // 01:00 Monday in the game's zone.
    await reconcileTime(member,await publish(clock));
    const view = await readTime(auth);
    const quote = view.cards.find(c => c.gameId === grace)?.amount;
    expect(quote).toBeGreaterThan(0);
    const posted = await photo(grace,randomUUID(),6,clock);
    const opens = vi.spyOn(gameCrypto,"openGameTexts");
    const reads = vi.spyOn(db.healthTimeEntry,"findMany");
    try {
      await timeEvent.reconcileTimeAfterEvent(member,{ kind: "photo", gameId: grace, entryId: posted.id });
      expect(opens.mock.calls.flatMap(([rows]) => rows.map(r => r.rowId))).toEqual([grace]);
      expect(reads.mock.calls.some(([args]) => args?.where?.kind === "week_pin" && args.where.day && typeof args.where.day === "object" && "in" in args.where.day)).toBe(false);
    } finally { opens.mockRestore(); reads.mockRestore(); }
    const paid = (await readTimeWeek(member,monday)).rows.at(-1);
    expect(paid).toMatchObject({ day: offset(monday,6), sourceId: posted.id, standard: [0,quote,expect.any(Number)] });
    // Repeated normalized wording consumes one read. Each additional distinct cache miss is bounded.
    for (const task of ["fixture alpha","  FIXTURE alpha  ","fixture beta","fixture gamma","fixture delta","fixture epsilon"]) await create(zone,task);
    const lookup = vi.spyOn(taskResolver,"lookupTimeTask").mockResolvedValue(undefined);
    try {
      await readTime(auth);
      const keys = lookup.mock.calls.map(([text,, revision,, mode]) => {
        expect(revision).toBe(storedPin(week.rows)?.catalogVersion);
        expect(mode).toBe("cache-only");
        return text;
      });
      expect(keys).toHaveLength(4);
      expect(new Set(keys).size).toBe(4);
    } finally { lookup.mockRestore(); }
  } finally { await db.game.deleteMany({ where: { id: { in: games } } }); }
}

async function importJunctionWorkouts(vaultRoot: string, workouts: Record<string, unknown>[]) {
  await importDeviceProviderSnapshot({ provider: "junction", vaultRoot, connectionId: "club-connection", snapshot: {
    accountId: "running-club", importedAt: new Date().toISOString(), summaries: { workouts },
  } }, { corePort });
  return readTypedWorkouts(vaultRoot);
}

async function readTypedWorkouts(vaultRoot: string) {
  const replica = await createBrowserVaultReplica({ ...await readBrowserVaultReplicaSource(vaultRoot), sourceBundleHash: "fixture" });
  return replica.entities.flatMap(row => row.attributes.typedWorkout ? [projectedWorkout.parse(row.attributes.typedWorkout)] : []);
}

export async function runEstimateSettlement(auth: HostedNativeMemberAuth, minutes: number, mph: number) {
  const member = auth.member.id, week = offset(monday, 7), movingSec = minutes * 60;
  vi.setSystemTime(noon(week));
  const source = launchInputs(week, false, true);
  source.typedWorkouts = [];
  await reconcileTime(member, await publication(member, week, source));
  const before = await readTimeWeek(member, week);
  expect(storedPin(before.rows)?.pin.pace_providers).toContain("app_recorder");

  const points = await readRunEstimate(auth, new AbortController().signal);
  // Past the peak the points end and the app holds the last one; the receipt settles at or below it.
  const point = points?.find(candidate => candidate.movingSeconds === movingSec), held = point ?? points?.at(-1);
  expect(held?.amount).toBeGreaterThan(0);
  if (!point) expect(held!.movingSeconds).toBeLessThan(movingSec);
  expect((await readTimeWeek(member, week)).lastSequence).toBe(before.lastSequence);

  const elapsedSec = movingSec + 120, savedAt = new Date(+noon(week) + elapsedSec * 1000);
  vi.setSystemTime(savedAt);
  const run = await recorded(member, "run", week, mph * 1609.344 * minutes / 60, "12:00", week, { movingSec, elapsedSec, savedAt });
  await timeEvent.reconcileTimeAfterEvent(member, { kind: "recording", recordingId: run.id });
  const receipt = (await readTimeWeek(member, week)).rows.find(row => row.kind === "occurrence" && row.sourceId === digest(["app_recorder", run.id]));
  expect(receipt).toMatchObject({ standard: [0, point ? held!.amount : expect.any(Number), expect.any(Number)],
    settlement: { state: { fact: { method: "absolute" } } } });
  if (!point) expect((receipt as { standard: [number, number, number] }).standard[1]).toBeLessThanOrEqual(held!.amount);
}

export async function recorderFirstPace(auth: HostedNativeMemberAuth) {
  const member = auth.member.id, week = offset(monday, 7);
  vi.setSystemTime(noon(week));
  await getPrisma().deviceConnection.create({data: {id: randomUUID(), userId: member, provider: "junction",
    providerAccountBlindIndex: randomUUID(), connectedAt: noon(monday), sources: {create: {id: randomUUID(),
      sourceProviderSlug: "garmin", sourceInstanceKey: "run-watch", firstSeenAt: noon(monday), lastSeenAt: noon(week)}}}});
  const source = launchInputs(week, false, true);
  source.typedWorkouts = [];
  const pub = await publication(member, week, source);
  await reconcileTime(member, pub);
  const {rows} = await readTimeWeek(member, week);
  expect(rows.find(row => row.kind === "week_pin")).toMatchObject({version: 4,
    state: {pin: {version: "time-5", lane: "steps", pace_providers: ["app_recorder", "garmin"]}}});

  // At the 4 mph floor for 30 moving minutes. Including the pause would miss the floor.
  const run = await recorded(member, "run", week, 3218.688, "09:00", week, {elapsedSec: 2400, movingSec: 1800});
  await timeEvent.reconcileTimeAfterEvent(member, {kind: "recording", recordingId: run.id});
  const owner = digest(["app_recorder", run.id]);
  const beforeWatch = (await readTimeWeek(member, week)).rows;
  const winner = beforeWatch.find(row => row.kind === "occurrence" && row.class === "running");
  expect(winner).toMatchObject({sourceId: owner, settlement: {state: {fact: {method: "absolute", mv: [0,30]}}}});
  expect(winner?.kind === "occurrence" && winner.standard[1]).toBeGreaterThan(0);

  source.typedWorkouts = [{provider: "garmin", kind: "running", sourceId: "loop-watch", start: run.startedAt,
    end: week+"T09:40:00Z", movingMs: 1800000, distance_m: 3218.688}];
  const withWatch = await publication(member, week, source);
  expect(await reconcileTime(member, withWatch)).toMatchObject([{kind: "workout_alias", occurrenceId: owner, copyId: "loop-watch"}]);
  expect(await reconcileTime(member, withWatch)).toEqual([]);
  expect((await readTimeWeek(member, week)).rows.filter(row => row.kind === "occurrence")).toEqual(
    beforeWatch.filter(row => row.kind === "occurrence"));

  const next = offset(week, 1), restricted = launchInputs(next, false, true);
  vi.setSystemTime(noon(next));
  restricted.timeRestrictions = [{kind: "pulse", from: next}];
  await publication(member, next, restricted);
  const limited = await recorded(member, "run", next, 4100);
  await timeEvent.reconcileTimeAfterEvent(member, {kind: "recording", recordingId: limited.id});
  expect((await readTimeWeek(member, week)).rows.find(row => row.kind === "occurrence" && row.sourceId === digest(["app_recorder", limited.id])))
    .toMatchObject({standard: [0,0,0], settlement: {state: {fact: {method: "recorded", mv: [0,0]}}}});
}

export async function stepWeekRides(auth: HostedNativeMemberAuth, workouts: boolean) {
  const member = auth.member.id, week = offset(monday, 7);
  vi.setSystemTime(noon(week));
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("HOSTED_AUTH_STORAGE_KEY", Buffer.alloc(32, 7).toString("base64url"));
  const name = await sealGameText({table: "game_profile", rowId: member, memberId: member, field: "first_name"}, "Fixture");
  await getPrisma().gameProfile.create({data: {memberId: member, firstNameEncrypted: name!, timeZone: "UTC"}});
  await getPrisma().deviceConnection.create({data: {id: randomUUID(), userId: member, provider: "junction",
    providerAccountBlindIndex: randomUUID(), connectedAt: noon(monday), sources: {create: {id: randomUUID(),
      sourceProviderSlug: "garmin", sourceInstanceKey: "cycle-watch", firstSeenAt: noon(monday), lastSeenAt: noon(week),
      resourceAvailabilitySummaryJson: {workouts}}}}});
  const source = launchInputs(week, false, true);
  source.typedWorkouts = [];
  const pub = await publication(member, week, source);
  await reconcileTime(member, pub);
  const pin = storedPin((await readTimeWeek(member, week)).rows)!.pin;
  expect(pin).toMatchObject({version: "time-5", lane: "steps", step_provider: "garmin",
    workout_providers: workouts ? ["app_recorder", "garmin"] : ["app_recorder"], pace_providers: workouts ? ["app_recorder", "garmin"] : ["app_recorder"]});
  const ride = await recorded(member, "ride", week, 7500);
  await saveRecordedActivity(auth, ride);
  await reconcileTime(member, pub);
  const legacy = new PacedWeek({...pin, version: "time-3", lane: "steps"});
  const evidence = {kind: "cycling", id: ride.id, day: week, received: week, original: true, identity_resolved: true,
    eligible_on_day: true, complete: true};
  const recordedCredit = legacy.apply({...evidence, dose: 30, proof: "recorder_summary", provider: "app_recorder",
    elapsed_s: 1800, distance_m: 7500}).credit.standard;
  expect(recordedCredit[1]).toBeGreaterThan(0);
  const rides = async () => (await readTimeWeek(member, week)).rows.filter(r => r.kind === "occurrence" && r.class === "cycling");
  expect(await rides()).toMatchObject([{standard: recordedCredit}]);
  expect(await reconcileTime(member, pub)).toEqual([]);
  expect(await rides()).toHaveLength(1);
  if (!workouts) return;

  const day = offset(week, 1);
  vi.setSystemTime(noon(day));
  const next = launchInputs(day, false, true);
  next.typedWorkouts = [
    {kind: "cycling", sourceId: "river-ride", provider: "garmin", start: day+"T07:00:00Z", end: day+"T07:40:00Z", movingMs: null, distance_m: null},
    {kind: "running", sourceId: "track-run", provider: "garmin", start: day+"T08:00:00Z", end: day+"T08:30:00Z", movingMs: 1800000, distance_m: 4500},
  ];
  next.evidence.daily = next.evidence.daily?.filter(row => row.date !== week);
  await reconcileTime(member, await publication(member, day, next));
  const deviceCredit = legacy.apply({...evidence, id: "river-ride", day, received: day, proof: "device", provider: "garmin", dose: 40}).credit.standard;
  expect(deviceCredit[1]).toBeGreaterThan(0);
  expect(await rides()).toMatchObject([{standard: recordedCredit}, {standard: deviceCredit}]);
  const run = (await readTimeWeek(member, week)).rows.find(r => r.kind === "occurrence" && r.class === "running");
  expect(run).toMatchObject({sourceId: "track-run", settlement: {state: {fact: {method: "absolute"}}}});
  expect(run?.kind === "occurrence" && run.standard[1]).toBeGreaterThan(0);
}

export async function shortMovingRun(auth: HostedNativeMemberAuth) {
  const member = auth.member.id, nextWeek = offset(monday, 7), later = offset(monday, 9);
  const watch = {source: {slug: "garmin", type: "watch"}};
  const ride = (day: string) => ({...watch, id: "ride-"+day, sport: {slug: "cycling"},
    time_start: day+"T09:00:00Z", time_end: day+"T09:30:00Z"});
  const vaultRoot = await mkdtemp(join(tmpdir(), "short-moving-run-"));
  try {
    await corePort.initializeVault({vaultRoot});
    vi.setSystemTime(noon(monday));
    const first = inputs(monday);
    first.typedWorkouts = await importJunctionWorkouts(vaultRoot, [
      {...watch, id: "short-run", sport: {slug: "running"}, time_start: monday+"T08:00:00Z",
        time_end: monday+"T08:01:00Z", moving_time: 10, distance: 30}, ride(monday),
    ]);
    expect(first.typedWorkouts.find(row => row.kind === "running")).toMatchObject({movingMs: 10000, distance_m: 30});
    const pub = await publication(member, monday, first);
    await reconcileTime(member, pub);
    const rows = (await readTimeWeek(member, monday)).rows;
    expect(rows.find(row => row.kind === "week_pin")).toMatchObject({version: 4, state: {pin: {lane: "sessions"}}});
    expect(rows.find(row => row.kind === "occurrence" && row.class === "running")).toMatchObject({dose: 1});
    expect(rows.some(row => row.kind === "occurrence" && row.class === "cycling" && row.standard[1] > 0)).toBe(true);
    expect(await reconcileTime(member, pub)).toEqual([]);

    vi.setSystemTime(noon(later));
    const next = inputs(later);
    next.typedWorkouts = await importJunctionWorkouts(vaultRoot, [ride(later)]);
    const nextPub = await publication(member, later, next);
    await reconcileTime(member, nextPub);
    expect((await readTimeWeek(member, monday)).rows.some(row => row.kind === "week_seal")).toBe(true);
    expect((await readTimeWeek(member, nextWeek)).rows.some(row =>
      row.kind === "occurrence" && row.day === later && row.class === "cycling" && row.standard[1] > 0)).toBe(true);
    expect(await reconcileTime(member, nextPub)).toEqual([]);
  } finally { await rm(vaultRoot, {recursive: true, force: true}); }
}

export async function typedRunScenario(auth: HostedNativeMemberAuth, provider: "whoop" | "fitbit") {
  const member = auth.member.id, db = getPrisma(), week = offset(monday,7);
  vi.stubEnv("HOSTED_AUTH_STORAGE_KEY", Buffer.alloc(32, 7).toString("base64url"));
  const slug = provider === "whoop" ? "whoop_v2" : "google_health";
  const connection = await db.deviceConnection.create({ data: { id: randomUUID(), userId: member, provider: "junction",
    providerAccountBlindIndex: randomUUID(), connectedAt: noon(monday), sources: { create: { id: randomUUID(),
      sourceProviderSlug: slug, sourceInstanceKey: "fixture-strap", firstSeenAt: noon(monday), lastSeenAt: noon(week) } } } });
  const vaultRoot = await mkdtemp(join(tmpdir(), "junction-run-"));
  try {
    await corePort.initializeVault({vaultRoot});
    await db.deviceConnectionSource.create({data:{id:randomUUID(),connectionId:connection.id,sourceInstanceKey:"no-workouts",
      sourceProviderSlug:"apple",firstSeenAt:noon(monday),lastSeenAt:noon(week),resourceAvailabilitySummaryJson:{workouts:"unavailable"}}});
    await db.deviceConnectionSource.create({data:{id:randomUUID(),connectionId:connection.id,sourceInstanceKey:"null-workouts",
      sourceProviderSlug:"polar",firstSeenAt:noon(monday),lastSeenAt:noon(week),resourceAvailabilitySummaryJson:{workouts:null}}});
    await db.deviceConnectionSource.create({data:{id:randomUUID(),connectionId:connection.id,sourceInstanceKey:"run-watch",
      sourceProviderSlug:"garmin",firstSeenAt:noon(monday),lastSeenAt:noon(week)}});
    vi.setSystemTime(noon(week));
    const source = launchInputs(week,false,true);
    const wearable = (day: string, sport: string, hour: string, distance: number) => ({
      id: day + hour, source: { slug, type: "unknown" }, sport: { slug: sport },
      time_start: day+"T"+hour+":00:00Z", time_end: day+"T"+hour+":30:00Z", distance });
    if (provider === "fitbit") {
      const legacyJob = {preparedWorkoutEvidence: true, accountId: "running-club", importedAt: noon(week).toISOString(),
        summaries: {workouts: [{logType: "manual"}, {manualValuesSpecified: {distance: true}}].map((flag, index) => ({
          ...wearable(week, "running", "05", 5200), id: "manual-run-"+index, time_end: week+"T05:40:00Z",
          ...flag, workoutEvidence: {revoked: false, recorder: null},
        }))}};
      await importDeviceProviderSnapshot({provider: "junction", vaultRoot, connectionId: "club-connection", snapshot: legacyJob}, {corePort});
      expect(await readTypedWorkouts(vaultRoot)).toMatchObject([{movingMs: null}, {movingMs: null}]);
    }
    source.typedWorkouts = await importJunctionWorkouts(vaultRoot,[wearable(week,"running","09",3218.688),
      wearable(week,"running","07",3218.687), wearable(week,"walking","08",3800), {...wearable(week,"running","06",4600), edited:true}]);
    expect(source.typedWorkouts.filter(row => row.movingMs !== null).map(row => row.movingMs)).toEqual([1800000, 1800000]);
    const stale = source.typedWorkouts.map(run => ({...run, movingMs: null}));
    if (provider === "whoop") {
      await importDeviceProviderSnapshot({provider, vaultRoot, snapshot: {workouts: [{id: "native-summit",
        sport_name: "running", start: week+"T04:00:00Z", end: week+"T04:40:00Z",
        score: {distance_meter: 5200}, movingTimeMinutes: 0}]}}, {corePort});
      const native = (await readTypedWorkouts(vaultRoot)).filter(run => run.corroborationRequired);
      expect(native).toMatchObject([{movingMs: null, distance_m: 5200}]);
      await reconcileTime(member, await publication(member, week, {...source, typedWorkouts: native}));
    }
    const oldReplica = await publication(member, week, {...source, typedWorkouts: stale});
    await reconcileTime(member, oldReplica);
    expect(await reconcileTime(member, oldReplica)).toEqual([]);
    const beforeRefresh = (await readTimeWeek(member, week)).rows;
    expect(beforeRefresh.filter(row => row.kind === "workout_alias" ||
      row.kind === "occurrence" && row.class === "running")).toEqual([]);
    const pub = await publication(member,week,source);
    await reconcileTime(member,pub);
    const pin = storedPin((await readTimeWeek(member,week)).rows)!.pin;
    expect(pin).toMatchObject({ version: "time-5", lane: "steps", workout_providers: ["app_recorder",provider,"garmin"].sort(), pace_providers: ["app_recorder",provider,"garmin"].sort() });
    const quote = cardQuote({kind:"running",day:week,dose:30,distanceM:4500}, {pin,book:new PacedWeek(pin)}, {zones:[week],stepCounts:[]}, noon(week));
    expect(quote?.amount).toBeGreaterThan(0);
    expect((await readTime(auth)).runLines).toHaveLength(2);
    // An overlapping recorder copy leaves the existing run line intact.
    const recorder = await recorded(member,"run",week,4200);
    await reconcileTime(member,pub);
    const both = (await readTimeWeek(member,week)).rows.filter(r => r.kind === "occurrence" && r.class === "running");
    expect(both).toHaveLength(2);
    expect(both.filter(row => row.kind === "occurrence" && row.standard[1] > 0)).toHaveLength(1);
    const afterRecorder = (await readTimeWeek(member,week)).rows;
    const wearableOwner = source.typedWorkouts.find(run => Date.parse(run.start) === Date.parse(recorder.startedAt));
    if (!wearableOwner) throw Error("Missing overlapping wearable run.");
    expect(afterRecorder.filter(row => row.kind === "workout_alias")).toMatchObject([
      {occurrenceId: wearableOwner.sourceId, copyId: digest(["app_recorder", recorder.id])},
    ]);
    const watch = {...wearable(week,"running","09",4400), id: "track-watch", source: {slug: "garmin", type: "watch"}, moving_time: 1740};
    source.typedWorkouts = await importJunctionWorkouts(vaultRoot,[watch]);
    await reconcileTime(member,await publication(member,week,source));
    const afterWatch = (await readTimeWeek(member,week)).rows;
    expect(afterWatch.filter(row => row.kind === "occurrence" && row.class === "running" && row.standard[1] > 0)).toHaveLength(1);
    expect(afterWatch.filter(row => row.kind === "workout_alias")).toHaveLength(2);
    const next = offset(week,1);
    vi.setSystemTime(noon(next));
    const second = launchInputs(next,false,true);
    second.typedWorkouts = await importJunctionWorkouts(vaultRoot,[wearable(next,"running","10",4200)]);
    const owner = second.typedWorkouts.find(run => run.start.startsWith(next));
    if (!owner) throw Error("Missing next-day run.");
    second.typedWorkouts.unshift({...owner, sourceId: "old-replica-copy", movingMs: null});
    const nextPub = await publication(member,next,second);
    await reconcileTime(member,nextPub);
    expect((await readTimeWeek(member, week)).rows).toContainEqual(expect.objectContaining({
      kind: "workout_alias", copyId: "old-replica-copy", occurrenceId: owner.sourceId,
    }));
    const cutoff = offset(week,4);
    vi.setSystemTime(noon(cutoff));
    const closed = launchInputs(cutoff,false,true);
    closed.typedWorkouts = second.typedWorkouts;
    const final = await publication(member,cutoff,closed);
    await reconcileTime(member,final);
    expect(await reconcileTime(member,final)).toEqual([]);
    const rows = (await readTimeWeek(member,week)).rows;
    const runs = rows.filter(r => r.kind === "occurrence" && r.class === "running");
    expect(runs).toHaveLength(3);
    const below = runs.filter(row => row.kind === "occurrence" && row.standard[1] === 0);
    expect(below).toMatchObject([{settlement:{state:{fact:{method:"absolute",mv:[30,0],provider}}}}]);
    for (const run of runs.filter(row => row.kind === "occurrence" && row.standard[1] > 0)) {
      expect(run).toMatchObject({settlement:{state:{fact:{method:"absolute",mv:[0,30],provider}}}});
    }
    expect(rows.some(row => row.kind === "occurrence" && row.class === "steps_day" && row.standard[1] > 0)).toBe(true);
    expect(rows.some(r => r.kind === "occurrence" && r.class === "walking")).toBe(false);
    const view = await readTime(auth);
    expect(view.runLines).toHaveLength(3);
    expect(view.runLines?.some(e => e.effortAmount === 0)).toBe(true);
    expect(view.balance).toBe(replayWeek(pin,rows).balance.standard[1]);
  } finally { await rm(vaultRoot,{recursive:true,force:true}); await db.deviceConnection.delete({ where: { id: connection.id } }); }
}

export async function preExpansionManualFitbit(auth: HostedNativeMemberAuth) {
  const member = auth.member.id, week = offset(monday, 7);
  vi.setSystemTime(noon(week));
  const source = launchInputs(week, false, true);
  const pin = {...oraclePin(source, week), version: "time-5" as const,
    workout_providers: ["garmin", "fitbit"], pace_providers: ["garmin"]};
  await commitTimeBatch(await prepareTimeEntries(member, 0, [{kind: "week_pin", weekStart: week, version: 3,
    state: {pin, ...earningVersions}}]));
  const vaultRoot = await mkdtemp(join(tmpdir(), "fitbit-manual-"));
  try {
    await corePort.initializeVault({vaultRoot});
    const tracker = {source: {slug: "google_health", type: "watch"}, logType: "tracker", log_type: "manual"};
    const run = {sport: {slug: "running"}, time_start: week+"T08:00:00Z", time_end: week+"T08:36:00Z", distance: 5400};
    source.typedWorkouts = await importJunctionWorkouts(vaultRoot, [
      {...tracker, ...run, id: "park-loop"},
      {...tracker, id: "cycle-route", sport: {slug: "cycling"}, time_start: week+"T07:00:00Z", time_end: week+"T07:36:00Z"},
    ]);
    const publish = async () => reconcileTime(member, await publication(member, week, source));
    await publish();
    const rows = (await readTimeWeek(member, week)).rows;
    const ride = rows.find(row => row.kind === "occurrence" && row.class === "cycling");
    const owner = rows.find(row => row.kind === "occurrence" && row.class === "running");
    expect(ride?.kind === "occurrence" && ride.standard[1]).toBe(2094);
    expect(owner).toMatchObject({standard: [0,0,0], settlement: {state: {fact: {method: "recorded"}}}});
    source.typedWorkouts = await importJunctionWorkouts(vaultRoot, [
      {...run, id: "watch-loop", source: {slug: "garmin", type: "watch"}, moving_time: 1800},
    ]);
    expect(await publish()).toMatchObject([{kind: "workout_alias", occurrenceId: owner?.kind === "occurrence" && owner.sourceId}]);
    expect(await publish()).toEqual([]);
  } finally { await rm(vaultRoot, {recursive: true, force: true}); }
}

export async function preExpansionRuns(auth: HostedNativeMemberAuth, implicitPace: boolean) {
  const member = auth.member.id, week = offset(monday, 7);
  vi.setSystemTime(noon(week));
  const source = launchInputs(week, false, true);
  const pin = {...oraclePin(source, week), version: "time-5" as const, lane: implicitPace ? "steps_zones" as const : "steps" as const,
    zones_ok: true, step_provider: "garmin", workout_providers: ["app_recorder", "whoop", "garmin"],
    ...(!implicitPace && {pace_providers: ["garmin"]})};
  await commitTimeBatch(await prepareTimeEntries(member, 0, [{kind: "week_pin", weekStart: week, version: 3,
    state: {pin, ...earningVersions}}]));
  const publish = async () => reconcileTime(member, await publication(member, source.asOf, source));
  const vaultRoot = await mkdtemp(join(tmpdir(), "pre-expansion-run-"));
  try {
    await corePort.initializeVault({vaultRoot});
    const watch = {source: {slug: "garmin", type: "watch"}, sport: {slug: "running"}, distance: 5200};
    const [first] = await importJunctionWorkouts(vaultRoot, [{...watch, id: "watch-outbound",
      time_start: week+"T09:00:00Z", time_end: week+"T09:40:00Z", moving_time: 1800, logType: "manual"}]);
    if (!first) throw Error("Missing imported Garmin run.");
    source.typedWorkouts = [first];
    await publish();
    const unknown = {id: "strap-lap", sport_name: "running", source: "unknown",
      start: week+"T09:05:00Z", end: week+"T09:45:00Z", score: {distance_meter: 5200}};
    await importDeviceProviderSnapshot({provider: "whoop", vaultRoot, snapshot: {workouts: [
      unknown, {...unknown, id: "pool-laps", sport_name: "swimming", source: "whoop_v2"},
    ]}}, {corePort});
    const imported = await readTypedWorkouts(vaultRoot);
    expect(imported).toEqual([first]);
    source.typedWorkouts = imported;
    expect(await publish()).toEqual([]);
    source.typedWorkouts.push({...first, sourceId: "watch-return", start: week+"T09:42:00Z",
      end: week+"T10:22:00Z", movingMs: 2400000});
    await publish();
    const rows = (await readTimeWeek(member, week)).rows;
    expect(rows.filter(row => row.kind === "workout_alias")).toEqual([]);
    expect(rows.filter(row => row.kind === "occurrence" && row.class === "running" && row.standard[1] > 0))
      .toMatchObject([{sourceId: first.sourceId}, {sourceId: "watch-return"}]);

    const tomorrow = offset(week, 1);
    vi.setSystemTime(noon(tomorrow));
    source.asOf = tomorrow;
    source.timeObservedAt = noon(tomorrow).toISOString();
    const reimport = await importJunctionWorkouts(vaultRoot, [{id: "late-run", source: {slug: "whoop", type: "unknown"},
      sport: {slug: "running"}, time_start: tomorrow+"T05:00:00Z", time_end: tomorrow+"T05:40:00Z", distance: 5200}]);
    const reported = reimport.find(run => run.provider === "whoop");
    if (!reported) throw Error("Missing imported WHOOP run.");
    expect(reported.movingMs).toBe(2400000);
    const previous = {...reported, movingMs: null};
    expect(digest(previous)).not.toBe(digest(reported));
    source.typedWorkouts = [reported];
    const late = await publish();
    expect(late).toMatchObject([{kind: "occurrence", sourceId: reported.sourceId, standard: [0,0,0],
      settlement: {state: {revision: digest(previous), fact: {method: "recorded", mv: [0,0]}}}}]);
    const settled = (await readTimeWeek(member, week)).rows;
    for (const copy of [previous, reported]) {
      source.typedWorkouts = [copy];
      expect(await publish()).toEqual([]);
    }
    expect((await readTimeWeek(member, week)).rows).toEqual(settled);
    expect((await readTime(auth)).balance).toBe(replayWeek(pin, rows).balance.standard[1]);

    source.typedWorkouts = await importJunctionWorkouts(vaultRoot, [{...watch, id: "conflicting-motion",
      time_start: tomorrow+"T07:00:00Z", time_end: tomorrow+"T07:40:00Z", movingTimeMinutes: 0, moving_time_minutes: 20}]);
    expect(await publish()).toMatchObject([{kind: "occurrence", standard: [0,0,0],
      settlement: {state: {fact: {method: "recorded", mv: [0,0]}}}}]);

    const oldRun = await recorded(member, "run", tomorrow, 4100, "09:00");
    const {summaryEncrypted} = await getPrisma().healthActivity.findUniqueOrThrow({
      where: {id: oldRun.id}, select: {summaryEncrypted: true},
    });
    expect(await publish()).toMatchObject([{kind: "occurrence", sourceId: digest(["app_recorder", oldRun.id]), standard: [0,0,0],
      settlement: {state: {revision: createHash("sha256").update(summaryEncrypted).digest("hex"), fact: {method: "recorded", mv: [0,0]}}}}]);
    expect(await publish()).toEqual([]);
  } finally { await rm(vaultRoot, {recursive: true, force: true}); }
}

export async function legacySundayRun(auth: HostedNativeMemberAuth, deviceFirst: boolean) {
  const member = auth.member.id, sunday = offset(monday, 6), next = offset(monday, 7);
  vi.setSystemTime(noon(next));
  const source = inputs(next), legacy = oraclePin(source, monday);
  const expanded = {...oraclePin(source, next), version: "time-5", lane: "steps", step_provider: "garmin",
    zones_ok: true, workout_providers: ["whoop"], pace_providers: ["whoop"]};
  await commitTimeBatch(await prepareTimeEntries(member, 0, [legacy, expanded].map(pin => ({
    kind: "week_pin", weekStart: pin.week, version: 3, state: {pin: {...pin}, ...earningVersions},
  }))));
  const device = {kind: "running" as const, provider: "whoop" as const, sourceId: "midnight-loop",
    start: next+"T00:01:00Z", end: next+"T00:41:00Z", movingMs: 2400000, distance_m: 5200};
  source.typedWorkouts = [];
  for (const addDevice of [deviceFirst, !deviceFirst]) {
    if (addDevice) source.typedWorkouts.push(device);
    else await recorded(member, "run", sunday, 5200, "23:59", next, {elapsedSec: 2400, movingSec: 2400});
    await reconcileTime(member, await publication(member, next, source));
  }
  for (const week of [monday, next]) {
    const {rows} = await readTimeWeek(member, week);
    expect(rows.filter(row => row.kind === "workout_alias")).toHaveLength(deviceFirst && week === next ? 1 : 0);
    expect(rows.filter(row => row.kind === "occurrence" && row.class === "running" && row.standard[1] > 0))
      .toMatchObject([{day: week === monday ? sunday : next}]);
  }
}

export async function lateAliasScenario(auth: HostedNativeMemberAuth) {
  const member = auth.member.id, sunday = offset(monday,6), next = offset(monday,7);
  vi.setSystemTime(noon(monday));
  const pin = { ...oraclePin(inputs(monday),monday), version: "time-5" as const, lane: "steps_zones" as const,
    zones_ok: true, step_provider: "garmin", workout_providers: ["garmin","oura"] };
  await commitTimeBatch(await prepareTimeEntries(member,0,[{ kind: "week_pin", weekStart: monday, version: 3,
    state: { pin, ...earningVersions } }]));
  const wed = offset(next,2), thu = offset(next,3);
  const feeds = [
    { kind: "running" as const, provider: "garmin" as const, sourceId: "first-copy",
      start: sunday+"T23:58:00Z", end: next+"T00:28:00Z", movingMs:1800000, distance_m: 3650 },
    { kind: "running" as const, provider: "oura" as const, sourceId: "secondary-copy",
      start: next+"T00:01:00Z", end: next+"T00:31:00Z", movingMs:1800000, distance_m: 3650 },
  ];
  const tue = offset(wed,-1);
  vi.setSystemTime(noon(tue));
  const earlier = inputs(tue);
  earlier.typedWorkouts = [feeds[0],{...feeds[1],start:next+"T00:10:00Z",end:next+"T00:40:00Z"}];
  await publication(member,tue,earlier);
  vi.setSystemTime(new Date(wed+"T00:03:00Z"));
  const source = inputs(wed);
  source.timeRestrictions = [{ kind: "pulse", from: sunday, until: next }];
  source.timeObservedAt = wed+"T00:01:00.000Z";
  source.typedWorkouts = earlier.typedWorkouts;
  const pub = await publication(member,wed,source);
  await reconcileTime(member,{ inputs: source, revision: pub.revision });
  const before = (await readTimeWeek(member,monday)).rows;
  expect(before.some(row => row.kind === "week_seal")).toBe(true);
  expect(before.some(row => row.kind === "occurrence" && row.class === "running")).toBe(true);
  expect((await readTime(auth)).runLines).toEqual([expect.objectContaining({day:sunday})]);
  vi.setSystemTime(noon(thu));
  const after = inputs(thu);
  after.timeRestrictions = source.timeRestrictions;
  after.typedWorkouts = feeds;
  await reconcileTime(member,await publication(member,thu,after));
  const rows = (await readTimeWeek(member,monday)).rows;
  expect(rows.filter(row => row.kind === "occurrence" && row.class === "running")).toHaveLength(1);
  expect(rows.at(-1)).toMatchObject({ kind: "workout_alias", day: sunday });
  const paid = rows.find(r => r.kind === "occurrence" && r.class === "running");
  if (paid?.kind !== "occurrence") throw Error("Missing Sunday receipt.");
  expect(paid.day).toBe(sunday);
  expect(paid.standard).toEqual([0,0,0]);
  expect(paid.settlement.state.fact).toMatchObject({ method: "recorded", mv: [0,0] });
  const lookup = vi.spyOn(getPrisma().healthTimeEntry,"findMany");
  try {
    const action = { op: "workout" as const, interval: [0,1800] as [number,number], provider: "garmin", kind: "running", day: sunday, received: sunday, id: "sample", dose: 30 };
    const candidate: Candidate = { action, sourceKind: "workout", sourceId: paid.sourceId, observedAt: sunday, revision: "test" };
    await readWorkoutReservations(member,[candidate],new AbortController().signal);
    expect(lookup.mock.calls.map(([query]) => query?.where)).toEqual([{ memberId: member, lookup: { in: expect.any(Array) } }]);
    lookup.mockClear();
    await readWorkoutReservations(member,[{ ...candidate, sourceId: "unseen" }],new AbortController().signal);
    expect(lookup.mock.calls.map(([query]) => query?.where)).toEqual([
      { memberId: member, lookup: { in: expect.any(Array) } },
      { memberId: member, kind: { in: ["workout_alias","occurrence"] },
        day: { in: [-2,-1,0,1,2].map(delta => new Date(offset(sunday,delta))) } },
    ]);
  } finally { lookup.mockRestore(); }

  const moved = offset(next,28);
  vi.setSystemTime(noon(moved));
  const correction = inputs(moved);
  correction.typedWorkouts = [{ ...feeds[1], start: moved+"T05:00:00Z", end: moved+"T05:30:00Z" }];
  const latest = await publication(member,moved,correction);
  await reconcileTime(member,latest);
  expect((await readTime(auth,{ from: moved })).runLines ?? []).toEqual([]);
  const cutoff = offset(moved,3);
  vi.setSystemTime(noon(cutoff));
  const last = inputs(cutoff);
  last.typedWorkouts = correction.typedWorkouts;
  await reconcileTime(member,await publication(member,cutoff,last));
  expect((await readTimeWeek(member,moved)).rows.some(row => row.kind === "occurrence" && row.class === "running")).toBe(false);
}

export async function workoutHistoryScenario(auth: HostedNativeMemberAuth) {
  const member = auth.member.id, db = getPrisma(), first = offset(monday,7);
  await db.deviceConnection.create({ data: { id: randomUUID(), userId: member, provider: "junction",
    providerAccountBlindIndex: randomUUID(), connectedAt: noon(monday), sources: { create: { id: randomUUID(),
      sourceProviderSlug: "garmin", sourceInstanceKey: "history-watch", firstSeenAt: noon(monday), lastSeenAt: noon(first) } } } });
  const source = (day: string) => {
    const input = launchInputs(day,false,true);
    input.evidence.daily = Array.from({ length: 60 }, (_,i) => ({ date: offset(day,i-59), key: "steps",
      source: "garmin", series_method: "wrist", steps: 6100, worn_min: 1400, timeSummary: true, timeSourceId: "steps-"+i }));
    return input;
  };
  for (let i = 0; i < 4; i++) {
    const day = offset(first,7*i), cutoff = offset(day,3);
    const start = source(day);
    start.typedWorkouts = [{ provider: "garmin", kind: "running", sourceId: "weekly-"+i,
      start: day+"T09:00:00Z", end: day+"T09:30:00Z", movingMs:1800000, distance_m: 4200 }];
    vi.setSystemTime(noon(day));
    const pub = await publication(member,day,start);
    await reconcileTime(member,pub);
    vi.setSystemTime(noon(cutoff));
    const end = source(cutoff);
    end.typedWorkouts = start.typedWorkouts;
    await reconcileTime(member,await publication(member,cutoff,end));
    expect((await readTimeWeek(member,day)).rows.filter(r => r.kind === "occurrence" && r.class === "running")).toHaveLength(1);
  }
  const next = offset(first,28);
  vi.setSystemTime(noon(next));
  await reconcileTime(member,await publication(member,next,source(next)));
  expect(storedPin((await readTimeWeek(member,next)).rows)?.pin.history.zone).toBe(60);
}


export async function openLegacyRestrictionScenario(auth: HostedNativeMemberAuth) {
  const member = auth.member.id, thursday = offset(monday,3), friday = offset(monday,4);
  vi.setSystemTime(noon(friday));
  const source = inputs(friday);
  source.evidence.sleep_sessions = [];
  source.evidence.workouts = [];
  source.timeRestrictionFrom = offset(monday,1);
  source.timeRestrictions = [{kind:"movement",from:source.timeRestrictionFrom,until:offset(monday,2)}];
  source.evidence.daily = [{date:thursday,key:"steps",source:"garmin",series_method:"wrist",steps:7000,
    timeSummary:true,timeSourceId:"thursday-count"}];
  const pin = {...oraclePin(source,monday),lane:"steps",step_provider:"garmin",step_stream:"garmin|wrist"};
  await commitTimeBatch(await prepareTimeEntries(member,0,[{kind:"week_pin",weekStart:monday,version:3,state:{pin,...earningVersions}}]));
  const pub = await publication(member,friday,source);
  await reconcileTime(member,pub);
  const ride = await recorded(member,"ride",thursday,7500);
  await timeEvent.reconcileTimeAfterEvent(member,{kind:"recording",recordingId:ride.id});
  expect((await readTimeWeek(member,monday)).rows.map(r => r.kind)).toEqual(["week_pin"]);
}

export async function reversedWorkoutScenario(auth: HostedNativeMemberAuth, kind: "run" | "ride") {
  const member = auth.member.id, sunday = offset(monday,6), next = offset(monday,7);
  vi.setSystemTime(noon(monday));
  await reconcileTime(member,await publication(member,monday));
  vi.setSystemTime(noon(next));
  await recorded(member,kind,sunday,kind === "run" ? 4250 : 8900,"23:58",next);
  const source = inputs(next);
  source.typedWorkouts = [{ kind: kind === "ride" ? "running" : "cycling", provider: "garmin", sourceId: "watch-crossing",
    start: next+"T00:01:00Z", end: next+"T00:31:00Z", movingMs:1800000, distance_m: 4500 }];
  await reconcileTime(member,await publication(member,next,source));
  const rows = [...(await readTimeWeek(member,monday)).rows,...(await readTimeWeek(member,next)).rows];
  expect(rows.filter(r => r.kind === "occurrence" && ["cycling","running"].includes(r.class))).toHaveLength(1);
  expect(rows.filter(r => r.kind === "workout_alias")).toHaveLength(1);
}

export async function historicalReceiptScenario(auth: HostedNativeMemberAuth, method: "legacy" | "recorded" | "absolute") {
  const member = auth.member.id;
  let sequence = 0, dose = 0;
  for (let n = 0; n < 4; n++) {
    const week = offset(monday,7*n);
    const legacy = method === "legacy";
    const pin = { ...oraclePin(inputs(week),week), version: legacy ? "time-3" as const : "time-5" as const,
      lane: legacy ? "sessions" as const : "steps_zones" as const, step_provider: "garmin",
      zones_ok: true, workout_providers:["garmin"] };
    const start = Date.parse(week+"T07:00:00Z");
    const sourceId = legacy ? "wearable" : "loop-"+n;
    const receipt = pay(new PacedWeek(pin), {observedAt:week,sourceId,revision:"baseline",sourceKind:legacy ? "vault" : "workout",
      action:{kind:"running",dose:30,day:week,received:week,id:legacy ? occurrenceId("running",week) : sourceId,proof:"device",
        provider:"garmin",original:true,eligible_on_day:true,complete:true,identity_resolved:true,
        ...(legacy ? { op: undefined } : {op:"workout" as const,interval:[start,start+1800000] as [number,number]}),
        ...(method === "absolute" && {moving_s:1800,distance_m:800})}}, 3);
    if (!receipt) throw Error("Expected qualified run.");
    const fact = receipt.settlement.state.fact;
    if (fact && typeof fact === "object" && !Array.isArray(fact)) dose = Number(fact.dose);
    await commitTimeBatch(await prepareTimeEntries(member,sequence,[{kind:"week_pin",weekStart:week,version:3,
      state:{pin,...earningVersions}},receipt]));
    sequence += 2;
  }
  const next = offset(monday,28);
  vi.setSystemTime(noon(next));
  const source = inputs(next);
  source.evidence.workouts = [];
  await reconcileTime(member,await publication(member,next,source));
  const history = storedPin((await readTimeWeek(member,next)).rows)!.pin.history;
  if (method === "legacy") { expect(dose).toBeGreaterThan(0); expect(history.aerobic).toBe(dose); }
  else expect(history.zone).toBe(method === "recorded" ? undefined : 0);
}

export async function legacyRecorderOrder(auth: HostedNativeMemberAuth) {
  const member = auth.member.id;
  vi.setSystemTime(noon(monday));
  const source = inputs(monday), pin = {...oraclePin(source,monday)};
  await commitTimeBatch(await prepareTimeEntries(member,0,[{kind:"week_pin",weekStart:monday,version:3,state:{pin,...earningVersions}}]));
  const chosen = await recorded(member,"ride",monday,8000,"09:00",monday,{id:"01000000-0000-4000-8000-000000000001"});
  await recorded(member,"ride",monday,2400,"05:00",monday,{id:"02000000-0000-4000-8000-000000000002",movingSec:600});
  await reconcileTime(member,await publication(member,monday,source));
  expect((await readTimeWeek(member,monday)).rows.find(row => row.kind === "occurrence" && row.class === "cycling"))
    .toMatchObject({sourceId:chosen.id,dose:30});
}

export async function datedWorkoutGoals(auth: HostedNativeMemberAuth) {
  const member = auth.member.id, tuesday = offset(monday,1);
  vi.setSystemTime(noon(monday));
  const source = inputs(monday);
  // Two lift days in each prior week place the two-day quote on an increasing part of the tariff.
  source.evidence.workouts = Array.from({length:8},(_,index) => ({
    date:offset(monday,-28 + 7 * Math.floor(index/2) + index%2),type:"strength_training",provider:"garmin",minutes:28,
  }));
  const lift: NonNullable<YouInputs["typedWorkouts"]>[number] = {provider:"garmin",kind:"strength_session",sourceId:"studio",
    start:monday+"T06:00:00Z",end:monday+"T06:35:00Z",movingMs:null,distance_m:null};
  source.typedWorkouts = [lift];
  await reconcileTime(member,await publication(member,monday,source));
  const first = (await readTimeWeek(member,monday)).rows, pin = storedPin(first)!.pin;
  const quote = estimateGoal(pin,first,"strength_session",1,2,tuesday);
  expect(pin.history.lift).toBe(2);
  expect(quote).toBeGreaterThan(0);
  source.typedWorkouts.push({...lift,sourceId:"gym",start:monday+"T08:00:00Z",end:monday+"T08:32:00Z"});
  await reconcileTime(member,await publication(member,monday,source));
  const both = (await readTimeWeek(member,monday)).rows;
  expect(both.filter(row => row.kind === "occurrence" && row.class === "strength_session")).toHaveLength(2);
  expect(estimateGoal(pin,both,"strength_session",1,2,tuesday)).toBe(quote);
  expect((await readTime(auth)).groups.find(group => group.key === "strength")?.count).toBe(1);

  vi.setSystemTime(noon(tuesday));
  await publication(member,tuesday);
  // The game profile saved Monday in its western zone. The pin places the same instant on Tuesday.
  const run = await recorded(member,"run",tuesday,4100,"00:10",tuesday,{storedDay:monday});
  await timeEvent.reconcileTimeAfterEvent(member,{kind:"recording",recordingId:run.id});
  const traveled = (await readTimeWeek(member,monday)).rows;
  expect(traveled.find(row => row.kind === "occurrence" && row.class === "running")).toMatchObject({day:tuesday});
}

export async function correctedDeviceWorkout(auth: HostedNativeMemberAuth, sport: "running" | "cycling") {
  const member = auth.member.id, next = offset(monday,7);
  const vaultRoot = await mkdtemp(join(tmpdir(), "junction-correction-"));
  try {
    await corePort.initializeVault({vaultRoot});
    if (sport === "running") {
      const pins = [monday,next].map(week => {
        const pin = { ...oraclePin(inputs(week),week), version:"time-5", lane:"steps_zones", zones_ok:true,
          step_provider:"garmin", workout_providers:["garmin"], pace_providers:["garmin"] };
        return {kind:"week_pin" as const, weekStart:week, version:3, state:{pin,...earningVersions}};
      });
      await commitTimeBatch(await prepareTimeEntries(member,0,pins));
    }
    const raw = { providerWorkoutId:"river-road",sport:{slug:sport},source:{slug:"garmin",type:"watch",device_id:"river-watch"},
      moving_time:1900,distance:sport === "running" ? 4500 : 8400 };
    vi.setSystemTime(noon(monday));
    const first = inputs(monday);
    first.typedWorkouts = await importJunctionWorkouts(vaultRoot,[{...raw,connectionId:"river-connection",time_start:monday+"T06:00:00.200Z",
      time_end:monday+"T06:32:14.200Z",updated_at:monday+"T07:00:00Z"}]);
    expect(first.typedWorkouts).toHaveLength(1);
    const {sourceId} = first.typedWorkouts[0]!;
    await reconcileTime(member,await publication(member,monday,first));
    const firstRows = (await readTimeWeek(member,monday)).rows;
    expect(storedPin(firstRows)?.pin.version).toBe("time-5");
    const paid = firstRows.filter(row => row.kind === "occurrence" && row.sourceKind === "workout");
    expect(paid).toHaveLength(1);
    expect(paid[0]).toMatchObject({sourceId,class:sport});
    expect(paid[0]?.kind === "occurrence" && paid[0].standard[1]).toBeGreaterThan(0);
    if (sport === "running") expect(paid[0]).toMatchObject({settlement:{state:{fact:{method:"absolute"}}}});
    vi.setSystemTime(noon(next));
    const movedWorkouts = await importJunctionWorkouts(vaultRoot,[{...raw,time_start:next+"T06:00:00Z",time_end:next+"T06:32:14Z",updated_at:next+"T07:00:00Z"}]);
    expect(movedWorkouts.map(row => row.sourceId)).toEqual([sourceId]);
    for (const kind of [sport, sport === "cycling" ? "running" : "cycling"] as const) {
      const corrected = inputs(next);
      const moved = { ...movedWorkouts[0]!,kind };
      const peer = {...moved,sourceId:"indoor-meter",provider:"polar" as const};
      corrected.typedWorkouts = kind === sport ? [peer,moved] : [{...peer,sourceId:"second-meter"}];
      await reconcileTime(member,await publication(member,next,corrected));
    }
    const nextRows = (await readTimeWeek(member,next)).rows;
    expect(storedPin(nextRows)?.pin.version).toBe("time-5");
    const revised = nextRows.filter(row => row.kind === "workout_alias");
    expect(revised.map(row => row.occurrenceId)).toEqual([sourceId,sourceId,sourceId]);
    expect(revised.filter(row => row.revised)).toHaveLength(1);
    expect(nextRows.filter(row => row.kind === "occurrence" && row.sourceKind === "workout")).toEqual([]);
  } finally { await rm(vaultRoot,{recursive:true,force:true}); }
}

export async function travelingPins(auth: HostedNativeMemberAuth) {
  const member = auth.member.id, next = offset(monday,7);
  for (const [week,zone,sequence] of [[monday,"America/New_York",0],[next,"America/Los_Angeles",1]] as const) {
    const pin = {...oraclePin(inputs(week),week),version:"time-5",zone,lane:"sessions",workout_providers:["app_recorder"]};
    await commitTimeBatch(await prepareTimeEntries(member,sequence,[{kind:"week_pin",weekStart:week,version:3,state:{pin,...earningVersions}}]));
  }
  vi.setSystemTime(noon(next));
  const source = {...inputs(next),timeZone:"America/Los_Angeles"};
  await publication(member,next,source);
  const run = await recorded(member,"ride",next,6200,"05:30",next,{elapsedSec:2000,movingSec:2000});
  await timeEvent.reconcileTimeAfterEvent(member,{kind:"recording",recordingId:run.id});
  const winner = (await readTimeWeek(member,monday)).rows.find(row => row.kind === "occurrence");
  expect(winner).toMatchObject({class:"cycling",day:offset(next,-1),dose:2000/60});
  expect((await readTimeWeek(member,next)).rows.filter(row => row.kind === "occurrence")).toEqual([]);
  source.typedWorkouts = [{kind:"cycling",provider:"garmin",sourceId:"travel-ride",start:next+"T06:20:00Z",
    end:next+"T06:50:00Z",movingMs:1800000,distance_m:7100}];
  await reconcileTime(member,await publication(member,next,source));
  expect((await readTimeWeek(member,monday)).rows.filter(row => row.kind === "occurrence").map(row => row.day))
    .toEqual([offset(next,-1),offset(next,-1)]);
}

export async function multiweekCard(auth: HostedNativeMemberAuth) {
  const member = auth.member.id;
  vi.setSystemTime(noon(monday));
  const name = await sealGameText({memberId:member,table:"game_profile",rowId:member,field:"first_name"},"Fixture");
  await getPrisma().gameProfile.create({data:{memberId:member,timeZone:"UTC",firstNameEncrypted:name!}});
  const game = await dailyGame(member);
  const run = await dailyGame(member,"UTC","run for 25 minutes at 4 mph");
  try {
    await getPrisma().game.update({where:{id:game.id},data:{terms:{v:1,versions:[{n:1,fromDay:0,checkInKind:"photo",stakes:[],schedule:{count:4}}]}}});
    const games = await gameFacts.weekGames(member,monday,new AbortController().signal,"cards");
    const cards = await games.cards(noon(monday),() => earningVersions.catalogVersion);
    const card = cards.find(row => row.gameId === game.id)!;
    const pace = cards.find(row => row.gameId === run.id)!.plan!;
    const pacePin = {...oraclePin(inputs(monday),monday),version:"time-5" as const,lane:"steps_zones" as const,step_provider:"garmin",
      workout_providers:["garmin"],pace_providers:["garmin"],zones_ok:true};
    const quote = cardQuote(pace,{pin:pacePin,book:new PacedWeek(pacePin)},{zones:[monday],stepCounts:[]},noon(monday));
    expect(quote?.amount).toBeGreaterThan(0);
    expect(pace.distanceM).toBeCloseTo(2682.24,8);
    expect(card.plan).toBeTruthy();
    expect(card.plan).not.toHaveProperty("schedule_days");
    for (const version of ["time-3","time-5"] as const) {
      const pin = {...oraclePin(inputs(monday),monday),version};
      const book = new PacedWeek(pin);
      const price = cardQuote(card.plan!,{pin,book},{zones:[],stepCounts:[]},noon(monday))?.amount;
      expect(price).toBeGreaterThan(0);
      expect(price).toBe(book.estimate({kind:card.plan!.kind,dose:1,day:monday,eligible_on_day:true})?.standard[1]);
    }
  } finally { await getPrisma().game.deleteMany({where:{id:{in:[game.id,run.id]}}}); }
}

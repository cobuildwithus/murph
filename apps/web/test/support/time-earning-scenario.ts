import { randomUUID } from "node:crypto";
import { toLocalDayKey } from "@murphai/contracts";
import { BROWSER_VAULT_REPLICA_CURRENT_GENERATION } from "@murphai/contracts/browser-vault";
import { expect, vi } from "vitest";
import { GET } from "../../app/api/game/v1/health/time/route";
import * as gameMedia from "../../src/lib/game/media";
import { runGameCommand, mediaKeyPrefixFor } from "../../src/lib/game/service";
import * as gameAuth from "../../src/lib/game/http/auth";
import type { HostedNativeMemberAuth } from "../../src/lib/better-auth/native-auth";
import { sealGameText } from "../../src/lib/game/crypto";
import { occurrenceId, pay, replayWeek, storedPin, type Candidate } from "../../src/lib/health-time/earning-week";
import { PacedWeek } from "../../src/lib/health-time/paced-week";
import * as timeEvent from "../../src/lib/health-time/event";
import { readTime, readTimeWeek } from "../../src/lib/health-time/read";
import { reconcileTime } from "../../src/lib/health-time/reconcile";
import { buildPin, movementDays } from "../../src/lib/health-time/vault-facts";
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

const monday = "2030-07-01", noon = (day: string) => new Date(day + "T12:00:00Z");
function inputs(asOf: string): YouInputs {
  const history = Array.from({ length: 35 }, (_,i) => ({ date: offset(monday,i-35), type: "main", source: "garmin",
    series_method: "unspecified", asleep_min: 458 }));
  return { asOf, timeObservedAt: noon(asOf).toISOString(), timeZone: "UTC", sourceRevision: "b".repeat(64),
    historyFrom: offset(monday,-60), hasWearableData: true, hasRecentLabReport: false, markers: [],
    evidence: { profile: { age: 43, sex: "female" },
      sleep_sessions: [...history, { date: monday, key: "total-sleep-minutes", type: "main", series_method: "unspecified",
        source: "garmin", asleep_min: 460, timeSummary: true, timeSourceId: "observed-night" }],
      workouts: [{ id: "relayed-lift", type: "strength_training", provider: "apple_health", minutes: 24, date: monday }] },
  };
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
  views.commitments.offers = [{ idea: "strength", goal: 3, last: 1, weeks: 1, threshold: null }];
  const [viewsEncrypted] = await sealHealthTexts([{ memberId, table: "health_you_cache", rowId: revision, field: "views",
    value: JSON.stringify({ views, timeZone: source.timeZone, generatedAt: ref.generatedAt, timeEligible: true, timeMovementDays: movementDays(source),
      publication: { dataVersion: ref.dataVersion, answerIds: [] } }) }]);
  const data = { revision, dependency: "fixture", viewsEncrypted };
  await db.healthYouCache.upsert({ where: { memberId }, create: { memberId, ...data }, update: data });
  return { inputs: source, revision };
}
async function dailyGame(memberId: string) {
  const db = getPrisma(), id = randomUUID();
  const words = JSON.stringify({ v: 1, versions: [{ n: 1, stakes: [], tasks: [{ seat: 0, text: "pushups" }] },
    { n: 2, stakes: [], tasks: [{ seat: 0, text: "a synthetic uncatalogued task" }] },
    { n: 3, stakes: [], tasks: [{ seat: 0, text: "pushups" }] }] });
  const termsWordsEncrypted = await sealGameText({ table: "game", rowId: id, memberId, field: "terms_words" }, words);
  return db.game.create({ data: { id, status: "live", wordsOwnerMemberId: memberId, lengthDays: 14,
    termsWordsEncrypted: termsWordsEncrypted!, terms: { v: 1, versions: [0, 3, 7].map((fromDay,i) => ({
      n: i+1, fromDay, stakes: [], schedule: { days: [0,1,2,3,4,5,6] } })) },
    players: { create: { seat: 0, memberId, dayOne: noon(monday), timeZone: "UTC", joinedAt: noon(offset(monday,-1)) } } } });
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
    await timeEvent.reconcileTimeAfterEvent(id);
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
    const firstPhoto = await post(0);
    const started = performance.now();
    const event = timeEvent.reconcileTimeAfterEvent(id).then(() => Math.round(performance.now() - started));
    const [eventMs] = await Promise.all([event,reconcileTime(id,first)]);
    console.info("Photo event reconciliation (ms)", eventMs);
    const after = await readTime(auth,{ today: monday });
    expect(after.balance-before.balance).toBe(quote);
    // An original device lift and a credited photo consume the same daily identity.
    const watchCopy: Candidate = { sourceKind: "vault", sourceId: "synthetic-device-session", revision: "device-fixture",
      action: { kind: "strength_session", id: occurrenceId("strength_session", monday), day: monday, received: monday,
        proof: "device", provider: "garmin", original: true, complete: true, eligible_on_day: true, identity_resolved: true,
        dose: 1, minutes: 24, strength_purpose: true, start_s: noon(monday).getTime()/1000,
        end_s: noon(monday).getTime()/1000 + 24*60 },
    };
    const savedWeek = await readTimeWeek(id, monday);
    const pinned = storedPin(savedWeek.rows)!;
    expect(pay(new PacedWeek(pinned), watchCopy)?.kind).toBe("occurrence");
    expect(pay(replayWeek(pinned, savedWeek.rows), watchCopy)).toBeNull();
    expect(after.cards).toEqual([{ gameId: game.id, amount: 0 }]);
    expect(await reconcileTime(id,first)).toEqual([]);
    await db.gameEntry.update({ where: { id: firstPhoto.id }, data: { withdrawnAt: noon(monday) } });

    const tuesday = offset(monday,1);
    vi.setSystemTime(noon(tuesday));
    await publication(id,tuesday);
    await post(1);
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
    const tuesdayView = await readTime(auth,{ today: tuesday });
    expect(tuesdayView.balance).toBeGreaterThan(after.balance);
    await post(2,"photo",4);
    await post(3); // Changed terms.
    await post(4,"words");

    const next = offset(monday,9);
    vi.setSystemTime(noon(next));
    const second = await publication(id,next);
    const late = await reconcileTime(id,second);
    expect(late.map(r => r.kind)).toEqual(["occurrence","week_seal","week_pin"]);
    expect(await reconcileTime(id,second)).toEqual([]);
    const persisted = await readTimeWeek(id,monday);
    const pin = buildPin(first.inputs,monday)!;
    const pure = new PacedWeek({ ...pin, schedule: { lift: 7 } });
    const qualified = { eligible_on_day: true, complete: true, identity_resolved: true };
    const sleep = pure.apply({ ...qualified, id: "sleep_duration/"+monday, day: monday, received: monday, kind: "sleep_duration",
      dose: 460/60, proof: "device", original: true, provider: "garmin", main: true });
    const expected = [sleep.credit];
    for (const d of [0,1,2]) {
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
    expect(persisted.rows.filter(r => r.kind !== "week_pin").map(({ standard, reference, personal }) =>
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
    const secondBook = new PacedWeek({ ...buildPin(second.inputs, nextWeek)!, schedule: { lift: 7 } });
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
    await timeEvent.reconcileTimeAfterEvent(id);
    // No inputs on the event. It may close the previously pinned week, but cannot open a new one.
    const currentWeek = offset(monday, 35);
    expect((await readTimeWeek(id, currentWeek)).rows).toEqual([]);
    const catchUp = await reconcileTime(id, returnVisit);
    const closed = catchUp.filter(r => r.kind === "week_seal");
    expect(closed.length).toBeGreaterThanOrEqual(1);
    expect(closed.length).toBeLessThanOrEqual(2);
    expect((await readTimeWeek(id, currentWeek)).rows[0]?.kind).toBe("week_pin");
    await reconcileTime(id, returnVisit);
    await reconcileTime(id, returnVisit);
    expect(await reconcileTime(id, returnVisit)).toEqual([]);
    const count = await db.healthTimeEntry.count({ where: { memberId: id } });
    vi.stubEnv("MURPH_HEALTH_TIME_MEMBER_IDS","");
    expect(await reconcileTime(id,returnVisit)).toEqual([]);
    vi.stubEnv("MURPH_HEALTH_TIME_MEMBER_IDS","*");
    await revokeHostedConsentScope({ memberId: id, scope: "launch.health-data", prisma: db });
    await timeEvent.reconcileTimeAfterEvent(id);
    await expect(reconcileTime(id,returnVisit)).rejects.toMatchObject({ httpStatus: 403 });
    expect(await db.healthTimeEntry.count({ where: { memberId: id } })).toBe(count);
  } finally {
    vi.useRealTimers();
    await db.game.delete({ where: { id: game.id } });
  }
}

/** Model a durable historical save using the source's server receipt time. Retry through the real PUT service. */
async function recorded(memberId: string, kind: "walk" | "run", day: string, distanceM: number) {
  const summary: RecordedActivitySummary = { id: randomUUID(), kind, startedAt: day + "T09:00:00Z", elapsedSec: 1800,
    movingSec: 1800, route: { distanceM, climbM: 6, splits: Array.from({ length: Math.ceil(distanceM / 1000) }, (_,i) => {
      const meters = Math.min(1000,distanceM - 1000*i);
      return { distanceM: meters, seconds: Math.floor(1800 * meters / distanceM) };
    }) } };
  const [summaryEncrypted] = await sealHealthTexts([{ ...activitySummaryTarget(memberId,summary.id), value: JSON.stringify(recordedActivitySummary(summary)) }]);
  await getPrisma().healthActivity.create({ data: { id: summary.id, memberId, day, createdAt: noon(day), summaryEncrypted } });
  return summary;
}

function launchInputs(day: string, restricted: boolean, stepWeek = false) {
  const input = inputs(day);
  if (restricted) input.evidence.profile = { ...input.evidence.profile, exercise_restriction: true };
  input.evidence.workouts = [{ id: "original-run", type: "run", date: monday, provider: "apple_watch", minutes: 30 }];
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
    expect((await readTime(auth)).balance).toBe(runBefore.balance);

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
      expect(occurrences.find(r => r.class === "running")?.sourceKind).toBe("vault");
      expect(occurrences.find(r => r.class === "walking")?.sourceKind).toBe("recorder");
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
    const replayed = replayWeek(storedPin(history.rows)!,history.rows);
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

export async function freshRecorderScenario(auth: HostedNativeMemberAuth) {
  const db = getPrisma(), member = auth.member.id, realNow = Date.now();
  // Keep the whole synthetic walk on one local day even when this suite runs at midnight UTC.
  const hour = new Date(realNow).getUTCHours();
  const zone = hour < 2 || hour >= 22 ? "America/New_York" : "UTC";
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
    await saveRecordedActivity(auth,activity);
    const view = await readTime(auth);
    expect(view.entries).toMatchObject([{ day, label: "Walk", amount: 997 }]);
    expect(view.balance).toBe(997);
  } finally { vi.useRealTimers(); }
}

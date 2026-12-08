import { runEstimateSettlement, shortMovingRun, recorderFirstPace, legacySundayRun, preExpansionManualFitbit, preExpansionRuns, stepWeekRides, multiweekCard, travelingPins, correctedDeviceWorkout, datedWorkoutGoals, legacyRecorderOrder, historicalReceiptScenario, reversedWorkoutScenario, openLegacyRestrictionScenario, lateAliasScenario, workoutHistoryScenario, typedRunScenario, earningScenario, freshRecorderScenario, gameCalendarScenario, launchScenario } from "./support/time-earning-scenario";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostedNativeMemberAuth } from "../src/lib/better-auth/native-auth";
import * as healthCrypto from "../src/lib/health-wins/crypto";
import { prepareHealthProfileExport } from "../src/lib/health-profile/export";
import { prepareTimeEntries, type TimeProposal } from "../src/lib/health-time/ledger";
import { commitTimeBatch } from "../src/lib/health-time/reconcile";
import { earningVersions, occurrenceId, pay, replayWeek, storedPin } from "../src/lib/health-time/earning-week";
import { PacedWeek } from "../src/lib/health-time/paced-week";
import { readTime, readTimeWeek } from "../src/lib/health-time/read";
import { recordHostedLaunchRequiredConsent, revokeHostedConsentScope } from "../src/lib/legal/consent";
import { getPrisma } from "../src/lib/prisma";

const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (enabled && !/^postgres(?:ql)?:\/\/[^/]*@(?:localhost|127\.0\.0\.1):\d+\/murph_test(?:_[a-z0-9_]+)?$/u.test(process.env.DATABASE_URL ?? "")) {
  throw Error("Expected an isolated local test database.");
}
const members: string[] = [];
const today = "2025-03-13";
async function member(lifetimeDays = 1): Promise<HostedNativeMemberAuth> {
  const id = randomUUID(), prisma = getPrisma();
  const member = await prisma.hostedMember.create({ data: { id, billingStatus: "active" } });
  members.push(id);
  for (const scope of ["launch.legal", "launch.health-data"] as const) await recordHostedLaunchRequiredConsent({ memberId: id, scope, prisma });
  const credential = randomUUID(), now = new Date(), expiresAt = new Date(now.getTime() + lifetimeDays * 86_400_000);
  const row = await prisma.hostedAuthRecord.create({ data: {
    model: "session", id: randomUUID(), memberId: id, createdAt: now, updatedAt: now, expiresAt, payloadEncrypted: "fixture-session",
  } });
  return { kind: "better-auth", member, credential, sessionId: row.id,
    proof: { row, expiresAt, credentialDigest: createHash("sha256").update(credential).digest() } };
}
const monday = "2025-03-10", sunday = "2025-03-16";
const versions = { modelVersion: "fixture-model", catalogVersion: "fixture-catalog" };
function pin(weekStart = monday): TimeProposal {
  return { kind: "week_pin", weekStart, version: 1, state: { fixture: [true, 2, null] } };
}
function fact(amount: number, date = today, stableClass = "fixture-class"): Extract<TimeProposal, { kind: "occurrence" }> {
  return {
    kind: "occurrence", day: date, settlement: { version: 2, state: { expectedDates: 4 } },
    class: stableClass, dose: 3, unit: "fixture-unit", standard: [0, amount, amount + 6],
    reference: [0, 47, 54], personal: [0, 2, 9], sourceKind: "fixture-action", sourceId: randomUUID(), ...versions,
  };
}
function seal(amount: number, weekStart = monday): TimeProposal {
  return { kind: "week_seal", weekStart, settlement: { version: 3, state: { paid: [amount] } }, standard: [0, amount, amount + 4], ...versions };
}
async function admit(id: string, expected: number, ...rows: TimeProposal[]) {
  return getPrisma().$transaction(await prepareTimeEntries(id, expected, rows));
}
const rotate = () => {
  const keys = [1, 2].map(v => `v${v}:${Buffer.alloc(32, v).toString("base64url")}`);
  vi.stubEnv("HOSTED_CONTACT_PRIVACY_KEYS", keys.join(","));
  vi.stubEnv("HOSTED_CONTACT_PRIVACY_CURRENT_KEY_VERSION", "v2");
};

describe.skipIf(!enabled)("Time ledger on Postgres", () => {
  beforeEach(() => {
    vi.stubEnv("MURPH_GAME_ENABLED", "true");
    vi.stubEnv("HOSTED_CONTACT_PRIVACY_KEYS", `v1:${Buffer.alloc(32, 1).toString("base64url")}`);
    vi.stubEnv("HOSTED_CONTACT_PRIVACY_CURRENT_KEY_VERSION", "v1");
  });
  afterEach(async () => {
    await getPrisma().hostedMember.deleteMany({ where: { id: { in: members.splice(0) } } });
    vi.unstubAllEnvs();
  });

  it.each(["time-3","time-5"] as const)("restores a saved %s pin and its paid seconds", async version => {
    const auth = await member(), id = auth.member.id;
    const pin = { week: monday, version, zone: "UTC", sex: "2" as const, age: 48, eligible: true,
      movement_ok: true, zones_ok: true, food_ok: false, lane: "steps_zones" as const, step_provider: "apple",
      sleep_provider: null, step_wear: "unknown" as const, reserve: {}, history: {},
      gap: 0, coverage: 0, panel: 0 };
    const original = new PacedWeek(pin);
    const action = { kind: "steps_day", dose: 8150, id: "steps_day/" + today, day: today, received: today,
      proof: "device", provider: "apple", original: true, complete: true, identity_resolved: true, eligible_on_day: true };
    const payment = pay(original, { action, sourceId: "daily-count", sourceKind: "vault", revision: "one", observedAt: today }, 3)!;
    await admit(id,0,{ kind: "week_pin", weekStart: monday, version: 3, state: { pin, ...earningVersions } },payment);
    const rows = (await readTimeWeek(id,monday)).rows;
    expect(original.balance.standard[1]).toBeGreaterThan(0);
    expect(replayWeek(storedPin(rows)!.pin,rows).balance).toEqual(original.balance);
  });

  it("replays a pre-expansion pin and keeps fast reported runs on its original tariff", async () => {
    const id = (await member()).member.id;
    const frozen = {week: monday, version: "time-5" as const, zone: "UTC", sex: "2" as const, age: 48, eligible: true,
      movement_ok: true, zones_ok: true, food_ok: false, lane: "steps" as const, step_provider: "apple", sleep_provider: null,
      step_wear: "unknown" as const, reserve: {}, history: {}, gap: 0, coverage: 0, panel: 0,
      workout_providers: ["apple","fitbit","whoop"], pace_providers: ["apple"]};
    const book = new PacedWeek(frozen);
    const evidence = {day: today, received: today, eligible_on_day: true, complete: true, identity_resolved: true, proof: "device"};
    const steps = pay(book, {sourceId: "wrist", sourceKind: "vault", revision: "1", observedAt: today,
      action: {...evidence, id: occurrenceId("steps_day", today), kind: "steps_day", original: true, provider: "apple", dose: 8150}}, 3)!;
    const start = Date.parse(today + "T07:00:00Z");
    const runs = ["whoop", "fitbit"].map((provider, i) => {
      const session = {sourceId: provider, sourceKind: "workout" as const, revision: "1", observedAt: today,
        action: {...evidence, id: provider, kind: "running", provider, op: "workout" as const,
          interval: [start+i*3600000, start+i*3600000+1800000] as [number,number], movingMs: 1800000, distance_m: 4600}};
      const receipt = pay(book, session, 3)!;
      expect(receipt).toMatchObject({standard:[0,0,0], settlement:{state:{fact:{method:"recorded",mv:[0,0]}}}});
      return receipt;
    });
    await admit(id, 0, {kind:"week_pin", weekStart:monday, version:3, state:{pin:frozen, ...earningVersions}}, steps, ...runs);
    const rows = (await readTimeWeek(id, monday)).rows;
    const saved = storedPin(rows)!.pin;
    expect(saved).toEqual(frozen);
    expect(JSON.stringify(replayWeek(saved, rows).balance)).toBe('{"personal":[0,1406,2210],"reference":[0,1406,2210],"standard":[0,1406,2210]}');
  });

  it.each(["legacy","recorded","absolute"] as const)("uses qualified %s run receipts in four-week history", async method => {
    vi.useFakeTimers({toFake:["Date"]});
    vi.setSystemTime(new Date("2030-06-30T12:00:00Z"));
    try { await historicalReceiptScenario(await member(65),method); } finally { vi.useRealTimers(); }
  },30000);

  it.each([false, true])("preserves step-week ride tariffs with Garmin workouts available=%s", async available => {
    vi.useFakeTimers({toFake: ["Date"]});
    vi.setSystemTime(new Date("2030-06-30T12:00:00Z"));
    try { await stepWeekRides(await member(65), available); } finally { vi.useRealTimers(); }
  }, 30000);

  it.each(["whoop", "fitbit"] as const)("prices Junction %s runs once across wearable and recorder copies", async provider => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-06-30T12:00:00Z"));
    try { await typedRunScenario(await member(21), provider); } finally { vi.useRealTimers(); }
  },30000);

  it("keeps the old sessions tariff and reservation for manual Fitbit workouts", async () => {
    vi.useFakeTimers({toFake: ["Date"]});
    vi.setSystemTime(new Date("2030-06-30T12:00:00Z"));
    try { await preExpansionManualFitbit(await member(65)); } finally { vi.useRealTimers(); }
  }, 30000);

  it.each([false, true])("preserves pre-expansion Garmin runs and late WHOOP revisions with implicit pace=%s", async implicitPace => {
    vi.useFakeTimers({toFake: ["Date"]});
    vi.setSystemTime(new Date("2030-06-30T12:00:00Z"));
    try { await preExpansionRuns(await member(65), implicitPace); } finally { vi.useRealTimers(); }
  }, 30000);

  it.each([false, true])("retains the time-3 Sunday boundary when the device arrives first=%s", async deviceFirst => {
    vi.useFakeTimers({toFake: ["Date"]});
    vi.setSystemTime(new Date("2030-06-30T12:00:00Z"));
    try { await legacySundayRun(await member(65), deviceFirst); } finally { vi.useRealTimers(); }
  }, 30000);

  it.each(["run","ride"] as const)("reserves a cross-midnight recorder %s against the opposite device classification", async kind => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-06-30T12:00:00Z"));
    try { await reversedWorkoutScenario(await member(65),kind); } finally { vi.useRealTimers(); }
  },30000);

  it.each([[10, 4], [60, 4], [90, 6]])("settles the live estimate for %i moving minutes at %i mph", async (minutes, mph) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-06-30T12:00:00Z"));
    try { await runEstimateSettlement(await member(21), minutes, mph); } finally { vi.useRealTimers(); }
  }, 30000);

  it.each(["cycling","running"] as const)("keeps one paid Garmin %s occurrence across a connectionless correction", async sport => {
    vi.useFakeTimers({toFake:["Date"]});
    vi.setSystemTime(new Date("2030-06-30T12:00:00Z"));
    try { await correctedDeviceWorkout(await member(65),sport); } finally { vi.useRealTimers(); }
  },30000);

  it.each([["settles both weeks when a Junction run moves for ten seconds", shortMovingRun],
    ["pays a paused recorder run first and aliases its Garmin copy",recorderFirstPace],["multiweek strength card on both pins",multiweekCard],["nonstop recorder across two pin zones",travelingPins],["time-3 recorder order",legacyRecorderOrder],["distinct strength days and traveling recorder",datedWorkoutGoals],["open time-3 restriction on publication and event",openLegacyRestrictionScenario], ["arrival, seal and moved secondary",lateAliasScenario], ["four full-wear weeks of run history",workoutHistoryScenario]] as const)(
    "%s", async (_label, scenario) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2030-06-30T12:00:00Z"));
      try { await scenario(await member(65)); } finally { vi.useRealTimers(); }
    }, 30000);

  it("links each paid run entry to its run line by source ID", async () => {
    const auth = await member();
    const runs = [17, 31].map((amount, i) => ({ ...fact(amount, today, "run-" + i),
      settlement: { version: 3, state: { fact: { run: true } } } }));
    await admit(auth.member.id, 0, pin(), ...runs, fact(9));
    const view = await readTime(auth, { today });
    expect(view.entries[0]).not.toHaveProperty("runId");
    expect(view.runLines).toHaveLength(2);
    for (const entry of view.entries.slice(1)) {
      expect(entry.runId).toEqual(expect.any(String));
      expect(view.runLines).toContainEqual(expect.objectContaining({ id: entry.runId, effortAmount: entry.amount }));
    }
  });

  it("keeps twenty positive payouts visible under a newer page of zero-effort runs", async () => {
    const auth = await member(), id = auth.member.id;
    const paid = Array.from({ length: 19 }, (_,i) => fact(i+1,today,"positive-"+i));
    paid.push({ ...fact(20, today, "running"), settlement: { version: 3, state: { fact: { run: true } } } });
    const runs = Array.from({ length: 20 }, (_,i) => ({ ...fact(0,today,"run-"+i),
      settlement: { version: 3, state: { fact: { run: true, method: "recorded" } } } } as TimeProposal));
    await admit(id,0,pin(),...paid,...runs);
    const view = await readTime(auth,{ today });
    expect(view.entries.map(row => row.amount)).toEqual(paid.map((_,i) => 20-i));
    expect(view.entries[0]).not.toHaveProperty("runId");
    expect(view.runLines).toHaveLength(20);
  });

  it("reconciles dated game, vault and recording evidence across two weeks", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-06-30T12:00:00Z"));
    try { await earningScenario(await member(21)); } finally { vi.useRealTimers(); }
  }, 30000);

  it.each([false,true])("pays a quoted recording on private save or direct publish (direct=%s)", async direct => {
    await freshRecorderScenario(await member(),direct);
  });

  it("prices and pays the frozen game date across zones, departures and the Monday grace window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-06-30T12:00:00Z"));
    try { await gameCalendarScenario(await member(21)); } finally { vi.useRealTimers(); }
  },30000);

  it.each([false,true])("applies launch evidence including recorded exercise restriction %s", async restricted => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-06-30T12:00:00Z"));
    try { await launchScenario(await member(21),restricted); } finally { vi.useRealTimers(); }
  }, 60000);

  it("admits one competing batch and requires the loser to recompute, including for a partial replay", async () => {
    const auth = await member(), id = auth.member.id, db = getPrisma();
    const base = await readTimeWeek(id, monday);
    expect(base).toEqual({ lastSequence: 0, rows: [] });
    const initial = [[pin(), fact(9)], [pin(), fact(11, monday), fact(3, sunday)]];
    const writes = await Promise.all(initial.map(batch => prepareTimeEntries(id, base.lastSequence, batch)));
    const results = await Promise.all(writes.map(write => db.$transaction(write)));
    const index = results.findIndex(r => r.status === "admitted");
    const winner = results[index], other = 1 - index;
    if (winner?.status !== "admitted") throw Error("Expected one winner");
    expect(results[other]).toEqual({ status: "retry", lastSequence: initial[index].length });
    expect(winner.entries.map(e => e.inserted)).toEqual(initial[index].map(() => true));
    const next = await readTimeWeek(id, monday);
    expect(next.rows.map(row => row.sequence)).toEqual(initial[index].map((_, i) => i + 1));
    const batch = await admit(id, next.lastSequence, fact(14, today, "recomputed"));
    expect(batch.status).toBe("admitted");
    const replay = await db.$transaction(writes[index]);
    if (replay.status !== "admitted") throw Error("Expected replay");
    expect(replay.entries).toEqual(winner.entries.map(({ receipt }) => ({ inserted: false, receipt })));
    expect(replay.lastSequence).toBe(next.lastSequence + 1);
  });

  it("expires a blocked event admission in SQL while the member lock is still held", async () => {
    const db = getPrisma(), id = (await member()).member.id;
    const write = await prepareTimeEntries(id,0,[pin()]);
    await db.$transaction(async holder => {
      const [owner] = await holder.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid FROM hosted_member WHERE id=${id} FOR UPDATE`;
      const refused = commitTimeBatch(write,performance.now()+400).then(() => false,() => true);
      const waiting = async () => {
        const [row] = await db.$queryRaw<{ blocked: boolean }[]>`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND ${owner.pid}::integer=ANY(pg_blocking_pids(pid))) AS blocked`;
        return row.blocked;
      };
      await vi.waitFor(async () => expect(await waiting()).toBe(true),{ timeout: 600, interval: 10 });
      expect(await refused).toBe(true);
      await vi.waitFor(async () => expect(await waiting()).toBe(false),{ timeout: 200 });
    });
    expect((await readTimeWeek(id,monday)).rows).toEqual([]);
  });

  it("uses the first committed pin by sequence as a floor under the member lock", async () => {
    const id = (await member()).member.id;
    await admit(id,0,pin("2025-03-17"));
    expect(await admit(id,1,pin())).toEqual({ status: "retry", lastSequence: 1 });
    expect((await readTimeWeek(id,monday)).rows).toEqual([]);
  });

  it("returns the winning receipt to concurrent admissions of the same key", async () => {
    const auth = await member(), id = auth.member.id, db = getPrisma();
    await admit(id, 0, pin());
    const writes = await Promise.all([9, 22].map(amount => prepareTimeEntries(id, 1, [fact(amount)])));
    const [a, b] = await Promise.all(writes.map(write => db.$transaction(write)));
    if (a.status !== "admitted" || b.status !== "admitted") throw Error("Expected idempotent admission");
    expect(a.entries[0].inserted).not.toBe(b.entries[0].inserted);
    expect(a.entries[0].receipt).toEqual(b.entries[0].receipt);
    expect((await readTime(auth, { today })).balance).toBe(a.entries[0].inserted ? 9 : 22);
  });

  it.each(["prior-first", "current-first"])("replays the actual stored pin, occurrence and seal in %s key order", async order => {
    const auth = await member(), id = auth.member.id, db = getPrisma();
    const proposals = [pin(), fact(11), seal(7)];
    const prior = await prepareTimeEntries(id, 0, proposals);
    if (order === "current-first") rotate();
    const first = await db.$transaction(order === "prior-first" ? prior : await prepareTimeEntries(id, 0, proposals));
    rotate();
    const retry = await db.$transaction(order === "prior-first" ? await prepareTimeEntries(id, 0, [pin(), fact(41), seal(21)]) : prior);
    if (first.status !== "admitted" || retry.status !== "admitted") throw Error("Expected replay");
    for (const { receipt } of first.entries) expect(receipt.lookup).toContain(order === "prior-first" ? ":v1:" : ":v2:");
    expect(retry.entries).toEqual(first.entries.map(({ receipt }) => ({ inserted: false, receipt })));
    expect((await readTime(auth, { today: sunday })).balance).toBe(18);
  });

  it("allocates gap-free independent sequences and rolls back with the caller", async () => {
    const auth = await member(), id = auth.member.id, other = (await member()).member.id, db = getPrisma();
    const proposals = [pin(), fact(12)];
    const write = await prepareTimeEntries(id, 0, proposals);
    await expect(db.$transaction(async tx => {
      expect((await write(tx)).status).toBe("admitted");
      throw Error("fixture rollback");
    })).rejects.toThrow("fixture rollback");
    expect(await readTime(auth)).toEqual({ balance: 0, week: 0, today: 0, since: null, entries: [], groups: [], cards: [], ideas: {} });
    const first = await db.$transaction(write), second = await admit(other, 0, ...proposals);
    if (first.status !== "admitted" || second.status !== "admitted") throw Error("Expected admissions");
    expect(first.entries.map(e => e.receipt.sequence)).toEqual([1, 2]);
    expect(second.entries.map(e => e.receipt.sequence)).toEqual([1, 2]);
    for (const [i, e] of first.entries.entries()) expect(e.receipt.lookup).not.toBe(second.entries[i].receipt.lookup);
    expect((await admit(id, 2, fact(2, monday))).lastSequence).toBe(3);
    expect((await readTimeWeek(other, monday)).lastSequence).toBe(2);
  });

  it("requires the pin first, closes the week once and admits no prefix of an invalid batch", async () => {
    const auth = await member(), id = auth.member.id;
    await expect(admit(id, 0, fact(2), pin())).rejects.toThrow();
    await expect(admit(id, 0, pin(), seal(3), fact(5))).rejects.toThrow();
    expect((await readTimeWeek(id, monday)).rows).toEqual([]);
    await admit(id, 0, pin(), fact(1, monday, "week_pin"), fact(2, sunday, "week_seal"), seal(3));
    const snapshot = await readTimeWeek(id, monday);
    expect(snapshot.rows.map(r => r.kind)).toEqual(["week_pin", "occurrence", "occurrence", "week_seal"]);
    expect(snapshot.rows.map(r => r.day)).toEqual([monday, monday, sunday, sunday]);
    expect(snapshot.rows[0]).toMatchObject({ version: 1, state: { fixture: [true, 2, null] } });
    const replay = await admit(id, 0, fact(42, monday, "week_pin"));
    expect(replay).toMatchObject({ status: "admitted", entries: [{ inserted: false, receipt: { sequence: 2 } }] });
    await expect(admit(id, 4, fact(8))).rejects.toThrow();
  });

  it("uses standard seconds, preserves zero facts, and attributes a late seal to its Sunday", async () => {
    const auth = await member(), id = auth.member.id, nextMonday = "2025-03-17";
    await admit(id, 0, pin(), fact(0), fact(8, monday), pin(nextMonday), fact(6, nextMonday), seal(5));
    const historical = await readTimeWeek(id, monday);
    expect(historical.rows.map(r => r.sequence)).toEqual([1, 2, 3, 6]);
    expect(historical.rows[1]).toMatchObject({ kind: "occurrence", standard: [0, 0, 6] });
    expect(await readTime(auth, { today: sunday, from: monday, through: sunday })).toEqual({
      balance: 13, week: 13, today: 5, since: monday, groups: [{ key: "other", label: "other activities", count: 2, amount: 8 }], cards: [], ideas: {}, entries: [
        { id: 6, label: "Weekly adjustment", kind: "week_seal", day: sunday, amount: 5 },
        { id: 3, label: "Activity", kind: "occurrence", day: monday, amount: 8 },
      ],
    });
    const current = await readTime(auth, { today: nextMonday });
    expect(current).toMatchObject({ balance: 19, week: 6, today: 6 });
    expect(current.entries.map(e => e.amount)).toEqual([5, 6, 8]);
    await admit(id, 6, fact(1, nextMonday, "later"));
    expect((await readTimeWeek(id, monday)).lastSequence).toBe(7);
    expect(await readTimeWeek(id, "2025-03-24")).toEqual({ lastSequence: 7, rows: [] });
  });

  it.each(["ReadCommitted", "RepeatableRead"] as const)(
    "refuses a %s writer that read the grant before another transaction withdrew it", async isolationLevel => {
      const auth = await member(), id = auth.member.id, db = getPrisma();
      // Withdrawal must change only the grant, so locking the member cannot itself detect the stale snapshot.
      await db.hostedMember.update({ where: { id }, data: { clinicalRecordMessageMode: "off" } });
      const write = await prepareTimeEntries(id, 0, [pin(), fact(8)]);
      const transaction = db.$transaction(async tx => {
        const grant = await tx.hostedConsentGrant.findUniqueOrThrow({
          where: { memberId_scope: { memberId: id, scope: "launch.health-data" } },
        });
        expect(grant.status).toBe("granted");
        // The writer keeps this connection (and, at RepeatableRead, its snapshot) through admission.
        await revokeHostedConsentScope({ memberId: id, scope: "launch.health-data", prisma: db });
        return write(tx);
      }, { isolationLevel });
      if (isolationLevel === "RepeatableRead") await expect(transaction).rejects.toThrow("requires ReadCommitted");
      else await expect(transaction).rejects.toMatchObject({ code: "HOSTED_CONSENT_REQUIRED" });
      expect(await db.healthTimeEntry.count({ where: { memberId: id } })).toBe(0);
    },
  );

  it("replays the source's recorded date after a profile zone change", async () => {
    const auth = await member(), id = auth.member.id, db = getPrisma();
    await db.gameProfile.create({ data: { memberId: id, timeZone: "Pacific/Honolulu", firstNameEncrypted: "fixture" } });
    const action = fact(14, monday);
    await admit(id, 0, pin(), action);
    await db.gameProfile.update({ where: { memberId: id }, data: { timeZone: "Asia/Tokyo" } });
    expect(await admit(id, 2, action)).toMatchObject({
      status: "admitted", lastSequence: 2, entries: [{ inserted: false, receipt: { sequence: 2 } }],
    });
    expect(await readTime(auth, { today: monday })).toMatchObject({ balance: 14, today: 14 });
  });

  it("reconstructs the pin and a zero fact's fixed settlement inputs before the next payment", async () => {
    const auth = await member(), id = auth.member.id;
    const frozenPin = { kind: "week_pin", weekStart: monday, version: 2, state: { funded: 48 } } as const;
    const zero = fact(0);
    await admit(id, 0, frozenPin, zero);
    const week = await readTimeWeek(id, monday);
    expect(week.rows).toMatchObject([frozenPin, zero]);
    const [pricing, first] = week.rows;
    if (pricing.kind !== "week_pin" || first.kind !== "occurrence") throw Error("Expected pricing and first fact.");
    const funded = pricing.state.funded, dates = first.settlement.state.expectedDates;
    if (typeof funded !== "number" || typeof dates !== "number") throw Error("Missing fixed schedule.");
    const next = fact(funded / dates, sunday);
    const close = seal(0);
    await admit(id, week.lastSequence, next, close);
    expect((await readTimeWeek(id, monday)).rows).toMatchObject([frozenPin, zero, next, close]);
  });

  it("requires ascending existing entries before any new row, but permits full replay in any order", async () => {
    const auth = await member(), id = auth.member.id;
    const a = fact(2), b = fact(4, monday), c = fact(8, sunday);
    await admit(id, 0, pin(), a, b);
    await expect(admit(id, 3, c, a)).rejects.toThrow("ascending prefix");
    await expect(admit(id, 3, b, a, c)).rejects.toThrow("ascending prefix");
    expect((await readTimeWeek(id, monday)).lastSequence).toBe(3);
    expect(await admit(id, 0, b, a)).toMatchObject({ status: "admitted", entries: [
      { inserted: false, receipt: { sequence: 3 } }, { inserted: false, receipt: { sequence: 2 } },
    ] });
    expect(await admit(id, 3, a, b, c)).toMatchObject({ status: "admitted", entries: [
      { inserted: false, receipt: { sequence: 2 } }, { inserted: false, receipt: { sequence: 3 } },
      { inserted: true, receipt: { sequence: 4 } },
    ] });
  });

  it.each(["flag", "consent"])("checks %s before opening or sealing data and again at admission", async denial => {
    const auth = await member(), id = auth.member.id, db = getPrisma();
    await admit(id, 0, pin(), fact(3));
    const write = await prepareTimeEntries(id, 2, [seal(2)]);
    if (denial === "flag") vi.stubEnv("MURPH_GAME_ENABLED", "false");
    else await revokeHostedConsentScope({ memberId: id, scope: "launch.health-data", prisma: db });
    const open = vi.spyOn(healthCrypto, "openHealthTexts"), encrypt = vi.spyOn(healthCrypto, "sealHealthTexts");
    const error = { httpStatus: denial === "flag" ? 404 : 403 };
    await expect(readTime(auth, { today })).rejects.toMatchObject(error);
    await expect(prepareTimeEntries(id, 2, [seal(2)])).rejects.toMatchObject(error);
    await expect(db.$transaction(write)).rejects.toMatchObject(error);
    expect(open).not.toHaveBeenCalled();
    expect(encrypt).not.toHaveBeenCalled();
    expect(await db.healthTimeEntry.count({ where: { memberId: id } })).toBe(2);
  });

  it("opens the pricing snapshot strictly and skips historical pin contents for balance reads", async () => {
    const auth = await member(), id = auth.member.id, db = getPrisma();
    await admit(id, 0, pin(), fact(4));
    await db.$executeRaw`UPDATE health_time_entry SET receipt_encrypted = 'broken' WHERE member_id = ${id} AND sequence = 1`;
    await expect(readTimeWeek(id, monday)).rejects.toThrow();
    expect((await readTime(auth, { today: "2025-03-19" })).balance).toBe(4);
    await db.$executeRaw`UPDATE health_time_entry SET receipt_encrypted = 'broken' WHERE member_id = ${id} AND sequence = 2`;
    await expect(readTime(auth, { today })).rejects.toThrow();
  });

  it("exports occurrence and seal receipts in sequence after withdrawal and deletes all three kinds", async () => {
    const auth = await member(), id = auth.member.id, db = getPrisma();
    await admit(id, 0, pin(), ...Array.from({ length: 65 }, (_, i) => fact(i, today, `fixture-${i}`)), seal(3));
    expect((await readTime(auth, { today: sunday })).entries).toHaveLength(20);
    await revokeHostedConsentScope({ memberId: id, scope: "launch.health-data", prisma: db });
    await expect(admit(id, 67, pin("2025-03-17"))).rejects.toMatchObject({ code: "HOSTED_CONSENT_REQUIRED" });
    await expect(readTimeWeek(id, monday)).rejects.toMatchObject({ code: "HOSTED_CONSENT_REQUIRED" });
    const records = await prepareHealthProfileExport(id, async () => {}, true);
    const entries = [];
    for await (const line of records!()) entries.push(...(JSON.parse(line).healthTimeEntries ?? []));
    expect(entries.map(r => r.sequence)).toEqual(Array.from({ length: 66 }, (_, i) => i + 2));
    expect(entries[0]).toMatchObject({ kind: "occurrence", standard: [0, 0, 6], reference: [0, 47, 54], personal: [0, 2, 9],
      modelVersion: versions.modelVersion, catalogVersion: versions.catalogVersion });
    expect(entries.at(-1)).toMatchObject({ kind: "week_seal", day: sunday, standard: [0, 3, 7] });
    expect(entries.some(r => r.kind === "week_pin")).toBe(false);
    await db.hostedMember.delete({ where: { id } });
    expect(await db.healthTimeEntry.count({ where: { memberId: id } })).toBe(0);
  });
});

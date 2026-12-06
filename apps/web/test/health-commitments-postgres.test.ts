import { readFileSync } from "node:fs";
import { POST as startRoute } from "../app/api/game/v1/health/you/commitments/route";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toLocalDayKey } from "@murphai/contracts";
import { assertHostedNativeMemberAuthCurrentForRead, type HostedNativeMemberAuth } from "../src/lib/better-auth/native-auth";
import { recordHostedLaunchRequiredConsent } from "../src/lib/legal/consent";
import { offset } from "../src/lib/health-you/engine/model";
import { mondayOf, type Facts } from "../src/lib/health-you/commitments/catalog";
import { commitmentDetail, commitmentIdeas } from "../src/lib/health-you/commitments/page";
import * as healthCrypto from "../src/lib/health-wins/crypto";
import { prepareHealthProfileExport } from "../src/lib/health-profile/export";
import { exportCommitments } from "../src/lib/health-you/commitments/export";
import {
  actOnCommitment, readCommitment, readCommitments, setReminders, snoozeIdea, startCommitment,
} from "../src/lib/health-you/commitments/store";
import { drainCommitmentTexts } from "../src/lib/health-you/commitments/reminders";
import { readThisWeek } from "../src/lib/health-you/this-week";
import { YouReadTiming } from "../src/lib/health-you/read-timing";
import { activitySummaryTarget } from "../src/lib/health-wins/recorded-summary";
import { readCommitmentFacts } from "../src/lib/health-you/read";
import { withRecordedRuns } from "../src/lib/health-you/commitments/recorded-runs";
import { getPrisma } from "../src/lib/prisma";

vi.mock("../src/lib/hosted-crypto/domain-root-store", () => ({
  unwrapHostedDomainRootForWeb: async () => ({ rootKey: Buffer.alloc(32, 41), envelope: { rootKeyId: "fixture-commitment-root" } }),
  unwrapHostedDomainRootForWebByRootKeyId: async () => ({ rootKey: Buffer.alloc(32, 41) }),
}));
const { requireMember } = vi.hoisted(() => ({ requireMember: vi.fn() }));
vi.mock("../src/lib/game/http/auth", async original => ({
  ...await original<typeof import("../src/lib/game/http/auth")>(), requireGameMemberAuth: requireMember,
}));
const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (enabled && !/^postgres(?:ql)?:\/\/[^/]*@(?:localhost|127\.0\.0\.1):\d+\/murph_test(?:_[a-z0-9_]+)?$/u.test(process.env.DATABASE_URL ?? "")) {
  throw Error("Expected an isolated local test database.");
}
const members: string[] = [], signal = new AbortController().signal;
async function member(): Promise<HostedNativeMemberAuth> {
  const db = getPrisma(), memberId = randomUUID(), credential = randomUUID(), now = new Date();
  members.push(memberId);
  const member = await db.hostedMember.create({ data: { id: memberId, billingStatus: "active" } });
  const expiresAt = new Date(now.getTime() + 86_400_000);
  const row = await db.hostedAuthRecord.create({ data: { model: "session", id: randomUUID(), memberId, createdAt: now, updatedAt: now,
    expiresAt, payloadEncrypted: "fixture-session" } });
  for (const scope of ["launch.legal", "launch.health-data"] as const) await recordHostedLaunchRequiredConsent({ memberId, scope, prisma: db });
  return { kind: "better-auth", member, credential, sessionId: row.id, proof: { row, expiresAt, credentialDigest: createHash("sha256").update(credential).digest() } };
}
const today = () => toLocalDayKey(new Date(), "UTC");
function facts(): Facts {
  const asOf = today(), none = () => Array<number | null>(182).fill(null);
  return {
    asOf, from: offset(asOf, -181), steps: none(), rhr: none(), sleep: none(), hrv: none(), zone2: none(), bedtime: none(),
    runs: [], lifts: [], workouts: true,
    offers: [{ idea: "zone2", goal: 45, threshold: null, weeks: 3, last: 30 }],
  };
}

describe.skipIf(!enabled)("Health commitments", () => {
  beforeEach(() => vi.stubEnv("MURPH_GAME_ENABLED", "true"));
  afterEach(async () => {
    await getPrisma().hostedMember.deleteMany({ where: { id: { in: members.splice(0) } } });
    vi.unstubAllEnvs();
  });

  it("applies the migration to an open-ended goal without changing it", async () => {
    const sql = readFileSync(new URL("../prisma/migrations/20261206160000_health_commitment_ends_on/migration.sql", import.meta.url), "utf8");
    await getPrisma().$transaction(async tx => {
      await tx.$executeRawUnsafe("CREATE TEMP TABLE health_commitment (member_id text, idea_key text, stopped_at timestamptz) ON COMMIT DROP");
      await tx.$executeRawUnsafe("CREATE UNIQUE INDEX health_commitment_active_idea_key ON health_commitment(member_id, idea_key) WHERE stopped_at IS NULL");
      await tx.$executeRaw`INSERT INTO health_commitment (member_id, idea_key) VALUES ('fixture-owner', 'fixture-key')`;
      for (const statement of sql.split(";").filter(s => s.trim())) await tx.$executeRawUnsafe(statement);
      expect(await tx.$queryRaw`SELECT ends_on FROM health_commitment`).toEqual([{ ends_on: null }]);
    });
  });

  it("accepts a one-week start on the route and rejects invalid lengths", async () => {
    const auth = await member();
    vi.stubEnv("HOSTED_AUTH_STORAGE_KEY", Buffer.alloc(32, 27).toString("base64url"));
    requireMember.mockResolvedValue(auth);
    const post = (lengthWeeks: unknown) => startRoute(new Request("https://example.test/api/game/v1/health/you/commitments", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idea: "sauna", lengthWeeks }),
    }), { params: Promise.resolve({}) });
    for (const invalid of [0, 7, 1.5, "3", null]) expect((await post(invalid)).status).toBe(400);
    const response = await post(1);
    expect(response.status).toBe(200);
    const { id } = await response.json();
    expect((await readCommitment(auth.member.id, id, today(), signal)).item.endsOn).toBe(offset(mondayOf(today()), 6));
  });

  it("accepts six weeks on the route", async () => {
    const auth = await member();
    vi.stubEnv("HOSTED_AUTH_STORAGE_KEY", Buffer.alloc(32, 27).toString("base64url"));
    requireMember.mockResolvedValue(auth);
    const response = await startRoute(new Request("https://example.test/api/game/v1/health/you/commitments", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idea: "sauna", lengthWeeks: 6 }),
    }), { params: Promise.resolve({}) });
    expect(response.status).toBe(200);
    expect((await readCommitment(auth.member.id, (await response.json()).id, today(), signal)).item.endsOn).toBe(offset(mondayOf(today()), 41));
  });

  it("starts an idea once, seals what it is, and logs taps for today or yesterday only", async () => {
    const auth = await member(), memberId = auth.member.id, db = getPrisma();
    const { id, reminders } = await startCommitment(auth, "glasses", null, signal);
    expect(reminders).toBe("unasked");
    const stored = await db.healthCommitment.findUniqueOrThrow({ where: { id } });
    expect(stored.endsOn?.toISOString().slice(0, 10)).toBe(offset(mondayOf(today()), 27));
    expect(stored.ideaKey).not.toContain("glasses");
    expect(stored.specEncrypted).not.toContain("glasses");
    await expect(startCommitment(auth, "glasses", null, signal)).rejects.toMatchObject({ httpStatus: 409 });
    // Watch ideas need the member's own numbers to set the step.
    await expect(startCommitment(auth, "zone2", null, signal)).rejects.toMatchObject({ httpStatus: 409 });

    expect(await actOnCommitment(auth, id, { action: "done", date: today() }, signal)).toBe(true);
    const { item } = await readCommitment(memberId, id, today(), signal);
    expect(commitmentDetail(item, null, today(), "unasked")).toMatchObject({ tap: true, doneToday: true, figure: { big: "1 of 4" } });
    await actOnCommitment(auth, id, { action: "undo", date: today() }, signal);
    expect((await readCommitment(memberId, id, today(), signal)).item.taps.size).toBe(0);
    await expect(actOnCommitment(auth, id, { action: "done", date: offset(today(), -3) }, signal)).rejects.toMatchObject({ httpStatus: 409 });

    const page = await readCommitments(memberId, today(), signal);
    expect(page.items.map((i) => i.spec)).toEqual([{ idea: "glasses", goal: 4, threshold: null, weeks: null }]);
  });

  it("makes it easier, pauses to next week, stops, and can start the same idea again", async () => {
    const auth = await member(), memberId = auth.member.id;
    const { id } = await startCommitment(auth, "zone2", facts(), signal, 6);
    await actOnCommitment(auth, id, { action: "easier" }, signal);
    expect((await readCommitment(memberId, id, today(), signal)).item.spec).toEqual({ idea: "zone2", goal: 30, threshold: null, weeks: null });
    await actOnCommitment(auth, id, { action: "pause" }, signal);
    expect((await readCommitment(memberId, id, today(), signal)).item.pausedUntil! > today()).toBe(true);
    expect((await readCommitment(memberId, id, today(), signal)).item.endsOn).toBe(offset(mondayOf(today()), 41));
    await actOnCommitment(auth, id, { action: "resume" }, signal);
    expect((await readCommitment(memberId, id, today(), signal)).item.pausedUntil).toBeNull();
    await expect(actOnCommitment(auth, id, { action: "done", date: today() }, signal)).rejects.toMatchObject({ httpStatus: 409 });
    expect(await actOnCommitment(auth, id, { action: "stop" }, signal)).toBe(false);
    await expect(readCommitment(memberId, id, today(), signal)).rejects.toMatchObject({ httpStatus: 404 });
    const again = await startCommitment(auth, "zone2", facts(), signal);
    expect(again.id).not.toBe(id);
  });

  it("holds six at once, hides an idea put off, and keeps the member's answer about texts", async () => {
    const auth = await member(), memberId = auth.member.id;
    for (const idea of ["glasses", "sauna", "daylight", "breathing", "noDrinks"] as const) await startCommitment(auth, idea, null, signal);
    await startCommitment(auth, "zone2", facts(), signal);
    const withRuns = { ...facts(), offers: [{ idea: "runs" as const, goal: 2, threshold: null, weeks: null, last: 1 }] };
    await expect(startCommitment(auth, "runs", withRuns, signal)).rejects.toMatchObject({ httpStatus: 409 });

    const full = await readCommitments(memberId, today(), signal);
    const expired = full.items.find(i => i.spec.idea === "glasses")!;
    await getPrisma().healthCommitment.update({ where: { id: expired.id }, data: { endsOn: new Date(offset(today(), -1)) } });
    await startCommitment(auth, "glasses", null, signal);
    expect((await readCommitments(memberId, today(), signal)).items).toHaveLength(6);

    await snoozeIdea(auth, "runs");
    expect([...(await readCommitments(memberId, today(), signal)).later]).toEqual(["runs"]);

    await setReminders(auth, true);
    const row = await getPrisma().healthCommitmentReminder.findUniqueOrThrow({ where: { memberId } });
    expect(row.nextAt!.getTime()).toBeGreaterThan(Date.now());
    expect((await readCommitments(memberId, today(), signal)).reminders).toBe("on");
    await setReminders(auth, false);
    expect((await readCommitments(memberId, today(), signal)).reminders).toBe("off");
  });

  it("keeps a finished term readable for 14 local dates and keeps the reminder opt-in for a new term", async () => {
    const auth = await member(), memberId = auth.member.id, db = getPrisma();
    const end = offset(mondayOf(today()), -1);
    const { id } = await startCommitment(auth, "sauna", null, signal, 1);
    await setReminders(auth, true);
    await db.healthCommitment.update({ where: { id }, data: { startedOn: new Date(offset(end, -3)), endsOn: new Date(end) } });
    await db.healthCommitmentDay.create({ data: { commitmentId: id, date: new Date(end) } });
    expect((await readCommitments(memberId, end, signal)).items).toHaveLength(1);
    const after = await readThisWeek(memberId, today(), new Date(), signal, null, new YouReadTiming());
    expect(after.thisWeek).toEqual([]);
    expect(after.finished).toMatchObject([{ id, endsOn: end, finished: { total: 1, label: "session", weeks: 1 } }]);
    const active = await readCommitments(memberId, today(), signal);
    expect(commitmentIdeas(null, active.items, active.later).map(i => i.key)).toContain("sauna");
    for (const action of ["done", "undo"] as const) {
      await expect(actOnCommitment(auth, id, { action, date: today() }, signal)).rejects.toMatchObject({ httpStatus: 409 });
    }
    expect((await readCommitment(memberId, id, offset(end, 14), signal)).item.endsOn).toBe(end);
    await expect(readCommitment(memberId, id, offset(end, 15), signal)).rejects.toMatchObject({ httpStatus: 404 });
    expect((await readCommitments(memberId, offset(end, 15), signal, true)).finished).toEqual([]);
    await db.healthCommitmentReminder.update({ where: { memberId }, data: { nextAt: new Date() } });
    expect(await drainCommitmentTexts(signal)).toMatchObject({ checked: 1, queued: 0, errors: 0 });
    expect(await drainCommitmentTexts(signal)).toMatchObject({ checked: 0 });
    expect(await (await exportCommitments(memberId))!()).toMatchObject({ texts: "on", goals: [{ endsOn: end, stoppedAt: null }] });
    expect((await startCommitment(auth, "sauna", null, signal)).reminders).toBe("on");
  });

  it("scans only the offer window for discovery and skips the scan when snoozed", async () => {
    const auth = await member(), memberId = auth.member.id;
    const scan = vi.spyOn(getPrisma().healthActivity, "findMany");
    try {
      await readThisWeek(memberId, today(), new Date(), signal, null, new YouReadTiming());
      expect(scan).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
        day: { gte: offset(today(), -28), lte: today() },
      }) }));
      scan.mockClear();
      await snoozeIdea(auth, "runs");
      await readThisWeek(memberId, today(), new Date(), signal, null, new YouReadTiming());
      expect(scan).not.toHaveBeenCalled();
    } finally {
      scan.mockRestore();
    }
  });

  it("counts a previously saved private run live, then reconciles its watch copy", async () => {
    const auth = await member(), memberId = auth.member.id, db = getPrisma();
    const day = offset(today(), -2), start = day + "T14:00:00Z", id = randomUUID();
    const [summaryEncrypted] = await healthCrypto.sealHealthTexts([{ ...activitySummaryTarget(memberId, id),
      value: JSON.stringify({ id, kind: "run", startedAt: start, elapsedSec: 1800, movingSec: 1800,
        route: { distanceM: 4610, climbM: 18, splitSec: [400, 420, 410, 419] } }) }]);
    await db.healthActivity.create({ data: { memberId, id, day, summaryEncrypted, createdAt: new Date(day + "T15:00:00Z") } });
    const saved = await readCommitmentFacts(memberId, signal, today());
    expect(saved?.runs).toEqual([day]);
    expect(saved?.offers.find(o => o.idea === "runs")).toBeDefined();
    const watch = facts(), time = Date.parse(start);
    watch.runs = [day];
    watch.timedRuns = [{ day, interval: [time + 1000, time + 1801000], meters: 4610 }];
    const combined = await withRecordedRuns(memberId, today(), watch, signal);
    expect(combined?.runs).toEqual([day]);
    expect(combined?.runMeters).toEqual({ [day]: 4610 });
    expect(combined?.zone2).toEqual(watch.zone2);
    const [withoutDistance] = await healthCrypto.sealHealthTexts([{ ...activitySummaryTarget(memberId, id),
      value: JSON.stringify({ id, kind: "run", startedAt: start, elapsedSec: 1800, movingSec: 1800 }) }]);
    await db.healthActivity.update({ where: { id }, data: { summaryEncrypted: withoutDistance } });
    watch.timedRuns[0].meters = null;
    watch.runMeters = { [day]: 4720 };
    expect(await withRecordedRuns(memberId, today(), watch, signal)).toMatchObject({ runs: [day], runMeters: { [day]: 4720 } });
    await db.healthActivity.update({ where: { id }, data: { deletedAt: new Date() } });
    expect(await readCommitmentFacts(memberId, signal, today())).toBeNull();
  });

  it("withholds the weekly goals record if its Settings session is revoked while opening specs", async () => {
    const auth = await member(), db = getPrisma();
    await startCommitment(auth, "glasses", null, signal);
    const records = await prepareHealthProfileExport(auth.member.id, () => assertHostedNativeMemberAuthCurrentForRead(auth, db));
    const stream = records!();
    expect((await stream.next()).value).toContain('"healthProfile"');
    const open = healthCrypto.openHealthTexts;
    vi.spyOn(healthCrypto, "openHealthTexts").mockImplementationOnce(async (...args) => {
      const specs = await open(...args);
      await db.hostedAuthRecord.delete({ where: { model_id: { model: "session", id: auth.sessionId } } });
      return specs;
    });
    await expect(stream.next()).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  });

  it("exports the member's goals and removes everything with the member", async () => {
    const auth = await member(), memberId = auth.member.id, db = getPrisma();
    expect(await exportCommitments(memberId)).toBeNull();
    const { id } = await startCommitment(auth, "sauna", null, signal);
    await actOnCommitment(auth, id, { action: "done", date: today() }, signal);
    await snoozeIdea(auth, "glasses");
    await setReminders(auth, true);
    expect(await (await exportCommitments(memberId))!()).toEqual({
      goals: [{ idea: "sauna", goal: 2, threshold: null, weeks: null, startedOn: today(), endsOn: offset(mondayOf(today()), 27), pausedUntil: null, stoppedAt: null, done: [today()] }],
      putOff: [{ idea: "glasses", until: offset(today(), 14) }],
      texts: "on",
    });
    await db.hostedMember.delete({ where: { id: memberId } });
    expect(await db.healthCommitment.count({ where: { memberId } })).toBe(0);
    expect(await db.healthCommitmentDay.count({ where: { commitmentId: id } })).toBe(0);
    expect(await db.healthIdeaSnooze.count({ where: { memberId } })).toBe(0);
    expect(await db.healthCommitmentReminder.count({ where: { memberId } })).toBe(0);
  });
});

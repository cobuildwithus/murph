import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toLocalDayKey } from "@murphai/contracts";
import { assertHostedNativeMemberAuthCurrentForRead, type HostedNativeMemberAuth } from "../src/lib/better-auth/native-auth";
import { recordHostedLaunchRequiredConsent } from "../src/lib/legal/consent";
import { offset } from "../src/lib/health-you/engine/model";
import type { Facts } from "../src/lib/health-you/commitments/catalog";
import { commitmentDetail } from "../src/lib/health-you/commitments/page";
import * as healthCrypto from "../src/lib/health-wins/crypto";
import { prepareHealthProfileExport } from "../src/lib/health-profile/export";
import { exportCommitments } from "../src/lib/health-you/commitments/export";
import {
  actOnCommitment, readCommitment, readCommitments, setReminders, snoozeIdea, startCommitment,
} from "../src/lib/health-you/commitments/store";
import { getPrisma } from "../src/lib/prisma";

vi.mock("../src/lib/hosted-crypto/domain-root-store", () => ({
  unwrapHostedDomainRootForWeb: async () => ({ rootKey: Buffer.alloc(32, 41), envelope: { rootKeyId: "fixture-commitment-root" } }),
  unwrapHostedDomainRootForWebByRootKeyId: async () => ({ rootKey: Buffer.alloc(32, 41) }),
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

  it("starts an idea once, seals what it is, and logs taps for today or yesterday only", async () => {
    const auth = await member(), memberId = auth.member.id, db = getPrisma();
    const { id, reminders } = await startCommitment(auth, "glasses", null, signal);
    expect(reminders).toBe("unasked");
    const stored = await db.healthCommitment.findUniqueOrThrow({ where: { id } });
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
    const { id } = await startCommitment(auth, "zone2", facts(), signal);
    await actOnCommitment(auth, id, { action: "easier" }, signal);
    expect((await readCommitment(memberId, id, today(), signal)).item.spec).toEqual({ idea: "zone2", goal: 30, threshold: null, weeks: null });
    await actOnCommitment(auth, id, { action: "pause" }, signal);
    expect((await readCommitment(memberId, id, today(), signal)).item.pausedUntil! > today()).toBe(true);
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

    await snoozeIdea(auth, "runs");
    expect([...(await readCommitments(memberId, today(), signal)).later]).toEqual(["runs"]);

    await setReminders(auth, true);
    const row = await getPrisma().healthCommitmentReminder.findUniqueOrThrow({ where: { memberId } });
    expect(row.nextAt!.getTime()).toBeGreaterThan(Date.now());
    expect((await readCommitments(memberId, today(), signal)).reminders).toBe("on");
    await setReminders(auth, false);
    expect((await readCommitments(memberId, today(), signal)).reminders).toBe("off");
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
      goals: [{ idea: "sauna", goal: 2, threshold: null, weeks: null, startedOn: today(), pausedUntil: null, stoppedAt: null, done: [today()] }],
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

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareHealthProfileExport } from "../src/lib/health-profile/export";
import { prepareTimeEntries, type TimeProposal } from "../src/lib/health-time/ledger";
import { readTime, readTimeWeek } from "../src/lib/health-time/read";
import { recordHostedLaunchRequiredConsent, revokeHostedConsentScope } from "../src/lib/legal/consent";
import { getPrisma } from "../src/lib/prisma";

const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (enabled && !/^postgres(?:ql)?:\/\/[^/]*@(?:localhost|127\.0\.0\.1):\d+\/murph_test(?:_[a-z0-9_]+)?$/u.test(process.env.DATABASE_URL ?? "")) {
  throw Error("Expected an isolated local test database.");
}
const members: string[] = [];
const today = "2025-03-13";
async function member() {
  const id = randomUUID(), prisma = getPrisma();
  await prisma.hostedMember.create({ data: { id, billingStatus: "active" } });
  members.push(id);
  for (const scope of ["launch.legal", "launch.health-data"] as const) await recordHostedLaunchRequiredConsent({ memberId: id, scope, prisma });
  return id;
}
const monday = "2025-03-10", sunday = "2025-03-16";
const versions = { modelVersion: "fixture-model", catalogVersion: "fixture-catalog" };
function pin(weekStart = monday): TimeProposal {
  return { kind: "week_pin", weekStart, version: 1, state: { fixture: [true, 2, null] } };
}
function fact(amount: number, date = today, stableClass = "fixture-class"): TimeProposal {
  return {
    kind: "occurrence", instant: new Date(date + "T09:00:00Z"), zones: { publishedZone: "UTC" },
    class: stableClass, dose: 3, unit: "fixture-unit", standard: [0, amount, amount + 6],
    reference: [0, 47, 54], personal: [0, 2, 9], sourceKind: "fixture-action", sourceId: randomUUID(), ...versions,
  };
}
function seal(amount: number, weekStart = monday): TimeProposal {
  return { kind: "week_seal", weekStart, standard: [0, amount, amount + 4], ...versions };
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
    for (const flag of ["FEED", "YOU", "TIME"]) vi.stubEnv(`MURPH_HEALTH_${flag}_MEMBER_IDS`, "*");
    vi.stubEnv("HOSTED_CONTACT_PRIVACY_KEYS", `v1:${Buffer.alloc(32, 1).toString("base64url")}`);
    vi.stubEnv("HOSTED_CONTACT_PRIVACY_CURRENT_KEY_VERSION", "v1");
  });
  afterEach(async () => {
    await getPrisma().hostedMember.deleteMany({ where: { id: { in: members.splice(0) } } });
    vi.unstubAllEnvs();
  });

  it("admits one competing batch and requires the loser to recompute, including for a partial replay", async () => {
    const id = await member(), db = getPrisma();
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

  it("returns the winning receipt to concurrent admissions of the same key", async () => {
    const id = await member(), db = getPrisma();
    await admit(id, 0, pin());
    const writes = await Promise.all([9, 22].map(amount => prepareTimeEntries(id, 1, [fact(amount)])));
    const [a, b] = await Promise.all(writes.map(write => db.$transaction(write)));
    if (a.status !== "admitted" || b.status !== "admitted") throw Error("Expected idempotent admission");
    expect(a.entries[0].inserted).not.toBe(b.entries[0].inserted);
    expect(a.entries[0].receipt).toEqual(b.entries[0].receipt);
    expect((await readTime(id, { today })).balance).toBe(a.entries[0].inserted ? 9 : 22);
  });

  it.each(["prior-first", "current-first"])("replays the actual stored pin, occurrence and seal in %s key order", async order => {
    const id = await member(), db = getPrisma();
    const proposals = [pin(), fact(11), seal(7)];
    const prior = await prepareTimeEntries(id, 0, proposals);
    if (order === "current-first") rotate();
    const first = await db.$transaction(order === "prior-first" ? prior : await prepareTimeEntries(id, 0, proposals));
    rotate();
    const retry = await db.$transaction(order === "prior-first" ? await prepareTimeEntries(id, 0, [pin(), fact(41), seal(21)]) : prior);
    if (first.status !== "admitted" || retry.status !== "admitted") throw Error("Expected replay");
    for (const { receipt } of first.entries) expect(receipt.lookup).toContain(order === "prior-first" ? ":v1:" : ":v2:");
    expect(retry.entries).toEqual(first.entries.map(({ receipt }) => ({ inserted: false, receipt })));
    expect((await readTime(id, { today: sunday })).balance).toBe(18);
  });

  it("allocates gap-free independent sequences and rolls back with the caller", async () => {
    const id = await member(), other = await member(), db = getPrisma();
    const proposals = [pin(), fact(12)];
    const write = await prepareTimeEntries(id, 0, proposals);
    await expect(db.$transaction(async tx => {
      expect((await write(tx)).status).toBe("admitted");
      throw Error("fixture rollback");
    })).rejects.toThrow("fixture rollback");
    expect(await readTime(id)).toEqual({ balance: 0, week: 0, today: 0, entries: [] });
    const first = await db.$transaction(write), second = await admit(other, 0, ...proposals);
    if (first.status !== "admitted" || second.status !== "admitted") throw Error("Expected admissions");
    expect(first.entries.map(e => e.receipt.sequence)).toEqual([1, 2]);
    expect(second.entries.map(e => e.receipt.sequence)).toEqual([1, 2]);
    for (const [i, e] of first.entries.entries()) expect(e.receipt.lookup).not.toBe(second.entries[i].receipt.lookup);
    expect((await admit(id, 2, fact(2, monday))).lastSequence).toBe(3);
    expect((await readTimeWeek(other, monday)).lastSequence).toBe(2);
  });

  it("requires the pin first, closes the week once and admits no prefix of an invalid batch", async () => {
    const id = await member();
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
    const id = await member(), nextMonday = "2025-03-17";
    await admit(id, 0, pin(), fact(0), fact(8, monday), pin(nextMonday), fact(6, nextMonday), seal(5));
    const historical = await readTimeWeek(id, monday);
    expect(historical.rows.map(r => r.sequence)).toEqual([1, 2, 3, 6]);
    expect(historical.rows[1]).toMatchObject({ kind: "occurrence", standard: [0, 0, 6] });
    expect(await readTime(id, { today: sunday, from: monday, through: sunday })).toEqual({
      balance: 13, week: 13, today: 5, entries: [
        { class: "week_seal", kind: "week_seal", day: sunday, amount: 5 },
        { class: "fixture-class", day: monday, amount: 8 },
      ],
    });
    const current = await readTime(id, { today: nextMonday });
    expect(current).toMatchObject({ balance: 19, week: 6, today: 6 });
    expect(current.entries.map(e => e.amount)).toEqual([5, 6, 8]);
    await admit(id, 6, fact(1, nextMonday, "later"));
    expect((await readTimeWeek(id, monday)).lastSequence).toBe(7);
    expect(await readTimeWeek(id, "2025-03-24")).toEqual({ lastSequence: 7, rows: [] });
  });

  it("opens the pricing snapshot strictly and skips sealed pin contents for balance reads", async () => {
    const id = await member(), db = getPrisma();
    await admit(id, 0, pin(), fact(4));
    await db.$executeRaw`UPDATE health_time_entry SET receipt_encrypted = 'broken' WHERE member_id = ${id} AND sequence = 1`;
    await expect(readTimeWeek(id, monday)).rejects.toThrow();
    expect((await readTime(id, { today })).balance).toBe(4);
    await db.$executeRaw`UPDATE health_time_entry SET receipt_encrypted = 'broken' WHERE member_id = ${id} AND sequence = 2`;
    await expect(readTime(id, { today })).rejects.toThrow();
  });

  it("exports occurrence and seal receipts in sequence after withdrawal and deletes all three kinds", async () => {
    const id = await member(), db = getPrisma();
    await admit(id, 0, pin(), ...Array.from({ length: 65 }, (_, i) => fact(i, today, `fixture-${i}`)), seal(3));
    expect((await readTime(id, { today: sunday })).entries).toHaveLength(20);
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

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareHealthProfileExport } from "../src/lib/health-profile/export";
import { openTimeReceipts } from "../src/lib/health-time/receipt";
import { prepareTimeEntry } from "../src/lib/health-time/ledger";
import { readTime } from "../src/lib/health-time/read";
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
function prepare(id: string, amount: number, date = today, stableClass = "fixture-class") {
  return prepareTimeEntry(id, new Date(date + "T09:00:00Z"), { publishedZone: "UTC" }, {
    class: stableClass, dose: 3, unit: "fixture-unit", reference: [0, amount, amount + 6],
    personal: [0, 2, 9], sourceKind: "fixture-action", sourceId: randomUUID(),
    modelVersion: "test-model", catalogVersion: "test-catalog",
  });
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

  it("serializes competing receipts and replays the committed winner after a retry", async () => {
    const id = await member(), db = getPrisma();
    const writes = await Promise.all([prepare(id, 7), prepare(id, 19)]);
    const results = await Promise.all(writes.map(write => db.$transaction(write)));
    expect(results.map(r => r.inserted).sort()).toEqual([false, true]);
    expect(results[0].receipt).toEqual(results[1].receipt);
    const [winner] = await openTimeReceipts(id, [results[0].receipt]);
    expect(winner.reference[1]).toBe(results[0].inserted ? 7 : 19);
    expect(await db.$transaction(await prepare(id, 42))).toEqual({ inserted: false, receipt: results[0].receipt });
    expect(await db.healthTimeEntry.count({ where: { memberId: id } })).toBe(1);
  });

  it.each(["prior-first", "current-first"])("recognizes both lookup epochs in %s order", async order => {
    const id = await member(), db = getPrisma();
    const prior = await prepare(id, 11);
    if (order === "current-first") rotate();
    const first = await db.$transaction(order === "prior-first" ? prior : await prepare(id, 23));
    rotate();
    const retry = await db.$transaction(order === "prior-first" ? await prepare(id, 23) : prior);
    expect(first.receipt.lookup).toContain(order === "prior-first" ? ":v1:" : ":v2:");
    expect(retry).toEqual({ inserted: false, receipt: first.receipt });
    expect(await db.healthTimeEntry.count({ where: { memberId: id } })).toBe(1);
  });

  it("rolls back with the source and separates the same class and date across members", async () => {
    const id = await member(), other = await member(), db = getPrisma();
    const write = await prepare(id, 12);
    await expect(db.$transaction(async tx => {
      expect((await write(tx)).inserted).toBe(true);
      throw Error("fixture rollback");
    })).rejects.toThrow("fixture rollback");
    expect(await readTime(id)).toEqual({ balance: 0, week: 0, today: 0, entries: [] });
    const first = await db.$transaction(write), second = await db.$transaction(await prepare(other, 8));
    expect(first.receipt.lookup).not.toBe(second.receipt.lookup);
    expect((await readTime(id, { today })).balance).toBe(12);
  });

  it("sums reference seconds, including late old days, and bounds a day-window query", async () => {
    const id = await member(), db = getPrisma();
    for (const [date, amount] of [[today, 12], ["2025-03-10", 8], ["2025-03-09", 5]] as const) {
      await db.$transaction(await prepare(id, amount, date));
    }
    const all = await readTime(id, { today });
    expect(all).toEqual({ balance: 25, week: 20, today: 12, entries: [
      { class: "fixture-class", day: today, amount: 12 }, { class: "fixture-class", day: "2025-03-10", amount: 8 },
      { class: "fixture-class", day: "2025-03-09", amount: 5 },
    ] });
    expect((await readTime(id, { today, from: "2025-03-09", through: "2025-03-10" })).balance).toBe(13);
    await db.$executeRaw`UPDATE health_time_entry SET receipt_encrypted = 'broken' WHERE member_id = ${id} AND day = DATE '2025-03-09'`;
    await expect(readTime(id, { today })).rejects.toThrow();
    expect((await readTime(id, { today, from: "2025-03-10" })).balance).toBe(20);
  });

  it("exports every receipt after withdrawal, caps recent detail, and cascades on deletion", async () => {
    const id = await member(), db = getPrisma();
    for (let i = 0; i < 65; i++) await db.$transaction(await prepare(id, 7, today, `fixture-${i}`));
    const all = await readTime(id, { today });
    expect(all.balance).toBe(65 * 7);
    expect(all.entries).toHaveLength(20);
    await revokeHostedConsentScope({ memberId: id, scope: "launch.health-data", prisma: db });
    await expect(db.$transaction(await prepare(id, 9, "2025-03-14"))).rejects.toMatchObject({ code: "HOSTED_CONSENT_REQUIRED" });
    const records = await prepareHealthProfileExport(id, async () => {}, true);
    const entries = [];
    for await (const line of records!()) entries.push(...(JSON.parse(line).healthTimeEntries ?? []));
    expect(new Set(entries.map(r => r.class)).size).toBe(65);
    expect(entries).toHaveLength(65);
    expect(entries[0]).toMatchObject({ day: today, weekStart: "2025-03-10", reference: [0, 7, 13], personal: [0, 2, 9],
      dose: 3, unit: "fixture-unit", sourceKind: "fixture-action", sourceId: expect.any(String),
      modelVersion: "test-model", catalogVersion: "test-catalog", createdAt: expect.any(String) });
    await db.hostedMember.delete({ where: { id } });
    expect(await db.healthTimeEntry.count({ where: { memberId: id } })).toBe(0);
  });
});

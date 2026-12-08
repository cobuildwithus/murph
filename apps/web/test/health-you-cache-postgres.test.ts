import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { getPrisma } from "../src/lib/prisma";
import { BROWSER_VAULT_REPLICA_CURRENT_GENERATION } from "@murphai/contracts/browser-vault";
import { gameProofs, habitEvidence } from "../src/lib/health-you/game-habits";
vi.mock("../src/lib/game/crypto", () => ({
  openGameTexts: async (fields: { value: string }[]) => fields.map((f) => f.value),
}));
import { dependencyKey, isYouAgePinCurrent, publishCache } from "../src/lib/health-you/read";
import { saveShownWeeks } from "../src/lib/health-you/age-history";
import { MODEL_VERSION } from "../src/lib/health-you/engine";

const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (
  enabled &&
  !/^postgres(?:ql)?:\/\/[^/]*@(?:localhost|127\.0\.0\.1):\d+\/murph_test(?:_[a-z0-9_]+)?$/.test(
    process.env.DATABASE_URL ?? "",
  )
) {
  throw new Error("The private cache test requires an isolated test database.");
}
describe.skipIf(!enabled)("member cache", () => {
  it("uses the credited player's task revision, excludes self-reports and drops withdrawn proof", async () => {
    const db = getPrisma(),
      owner = randomUUID(),
      peer = randomUUID(),
      id = randomUUID();
    const start = new Date("2033-02-03T00:00:00Z"),
      clock = new Date("2033-02-08T12:00:00Z");
    await db.hostedMember.createMany({ data: [owner, peer].map((id) => ({ id, billingStatus: "active" })) });
    try {
      await db.gameProfile.createMany({
        data: [owner, peer].map((memberId) => ({
          memberId,
          firstNameEncrypted: "synthetic",
          timeZone: "UTC",
        })),
      });
      await db.game.create({
        data: {
          id,
          wordsOwnerMemberId: peer,
          status: "live",
          terms: {
            v: 1,
            versions: [0, 1].map((n) => ({ n, fromDay: n, schedule: { count: 7 }, stakes: [] })),
          },
          termsWordsEncrypted: JSON.stringify({
            v: 1,
            versions: [0, 1].map((n) => ({
              n,
              stakes: [],
              defaultTask: "Cold plunge",
              tasks: [{ seat: 1, text: n ? "8k steps" : "Strength training" }],
            })),
          }),
          players: {
            create: [peer, owner].map((memberId, seat) => ({
              memberId,
              seat,
              dayOne: start,
              joinedAt: start,
              timeZone: "UTC",
            })),
          },
        },
      });
      const ids = [0, 1, 2, 3, 4].map(() => randomUUID());
      await db.gameEntry.createMany({
        data: ids.map((idEntry, i) => ({
          id: idEntry,
          gameId: id,
          memberId: i === 3 ? peer : owner,
          dayIndex: i,
          attempt: 1,
          kind: i === 2 ? "words" : "photo",
          incomplete: i === 4,
          mediaKeys: i === 2 ? [] : ["synthetic-image"],
          receivedAt: clock,
        })),
      });
      const before = await gameProofs(db, owner, clock);
      const evidence = await habitEvidence(db, owner, before.rows, "UTC", new AbortController().signal);
      expect(evidence).toEqual([
        {
          date: "2033-02-03",
          reported_at: "2033-02-03",
          type: "strength_training",
          done: true,
          verified_by: "photo",
        },
        {
          date: "2033-02-04",
          reported_at: "2033-02-08",
          type: "step_goal",
          goal_steps: 8000,
          done: true,
          verified_by: "photo",
        },
      ]);
      await db.gameEntry.update({ where: { id: ids[0] }, data: { withdrawnAt: clock } });
      const after = await gameProofs(db, owner, clock);
      expect(after.rows).toHaveLength(1);
      expect(after.revision).not.toBe(before.revision);
    } finally {
      await db.game.deleteMany({ where: { id } });
      await db.hostedMember.deleteMany({ where: { id: { in: [owner, peer] } } });
    }
  });
  it("rejects a pin offer when the replica advances before the age cache refreshes", async () => {
    const db = getPrisma(),
      memberId = randomUUID(),
      revision = randomUUID(),
      clock = new Date();
    const ref = {
      schema: "murph.hosted-browser-vault-replica-ref.v1" as const,
      replicaSchema: "murph.browser-vault-replica" as const,
      dataVersion: "b".repeat(64),
      sourceBundleHash: "a".repeat(64),
      byteLength: 128,
      generatedAt: clock.toISOString(),
      generation: BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
      keyId: "fixture-key",
      runtimeRootKeyId: "fixture-root",
      objectKey: "users/browser-vault-replicas/opaque/replica.json",
    };
    await db.hostedMember.create({ data: { id: memberId, billingStatus: "active" } });
    try {
      await db.hostedWorkspace.create({ data: { userId: memberId, browserVaultReplicaRef: ref } });
      await db.healthYouCache.create({
        data: {
          memberId,
          revision,
          viewsEncrypted: "synthetic",
          dependency: dependencyKey(memberId, ref, "UTC", clock.toISOString().slice(0, 10)),
        },
      });
      const current = () =>
        db.$transaction((tx) => isYouAgePinCurrent(tx, memberId, { revision, timeZone: "UTC" }));
      expect(await current()).toBe(true);
      await db.hostedWorkspace.update({
        where: { userId: memberId },
        data: {
          browserVaultReplicaRef: {
            ...ref,
            dataVersion: "c".repeat(64),
          },
        },
      });
      expect(await current()).toBe(false);
    } finally {
      await db.hostedMember.delete({ where: { id: memberId } });
    }
  });
  it("prevents late publishers overwriting a winner and cascades the one cache row", async () => {
    const db = getPrisma(),
      memberId = randomUUID();
    const next = () => ({
      memberId,
      revision: randomUUID(),
      dependency: randomUUID(),
      viewsEncrypted: "synthetic-sealed-payload",
    });
    await db.hostedMember.create({ data: { id: memberId, billingStatus: "active" } });
    try {
      const first = next(),
        winner = next();
      expect(await publishCache(db, null, first)).toBe(true);
      expect(await publishCache(db, null, next())).toBe(false);
      expect(await publishCache(db, first, winner)).toBe(true);
      expect(await publishCache(db, first, next())).toBe(false);
      expect(await db.healthYouCache.findUnique({ where: { memberId } })).toEqual(winner);
    } finally {
      await db.hostedMember.delete({ where: { id: memberId } });
    }
    expect(await db.healthYouCache.count({ where: { memberId } })).toBe(0);
  });
  it("keeps one shown age per member week, replaces it with the latest model and cascades", async () => {
    const db = getPrisma(),
      memberId = randomUUID(),
      week = { memberId, table: "health_age_week", rowId: "2033-02-07", field: "point" } as const;
    await db.hostedMember.create({ data: { id: memberId, billingStatus: "active" } });
    try {
      await db.healthAgeWeek.create({
        data: { memberId, weekStart: "2033-01-31", modelVersion: "retired-model", pointEncrypted: "last week" },
      });
      await db.healthAgeWeek.create({
        data: { memberId, weekStart: week.rowId, modelVersion: "retired-model", pointEncrypted: "Monday" },
      });
      await db.$transaction((tx) => saveShownWeeks(tx, [week], ["Tuesday"]));
      await db.$transaction((tx) => saveShownWeeks(tx, [week], ["Wednesday"]));
      await db.$transaction((tx) => saveShownWeeks(tx, [{ ...week, rowId: "2033-02-14" }], ["next week"]));
      expect(
        await db.healthAgeWeek.findMany({ where: { memberId }, orderBy: { weekStart: "asc" } }),
      ).toEqual([
        { memberId, weekStart: "2033-01-31", modelVersion: "retired-model", pointEncrypted: "last week" },
        { memberId, weekStart: "2033-02-07", modelVersion: MODEL_VERSION, pointEncrypted: "Wednesday" },
        { memberId, weekStart: "2033-02-14", modelVersion: MODEL_VERSION, pointEncrypted: "next week" },
      ]);
    } finally {
      await db.hostedMember.delete({ where: { id: memberId } });
    }
    expect(await db.healthAgeWeek.count({ where: { memberId } })).toBe(0);
  });
});

it("credits a post-midnight lifting photo on its game day and rejects rendered heart-rate cards", async () => {
  const game = {
    id: "fixture-game", terms: { v: 1, versions: [{ n: 0, fromDay: 0, schedule: { count: 7 }, stakes: [] }] },
    termsWordsEncrypted: JSON.stringify({ v: 1, versions: [{ n: 0, stakes: [], defaultTask: "Lift weights", tasks: [] }] }),
    wordsOwnerMemberId: "fixture-owner",
  };
  const db = { $queryRaw: vi.fn(), game: { findMany: vi.fn().mockResolvedValue([game]) } };
  const rows = ["photo", "heart_rate"].map((kind, dayIndex) => ({
    gameId: game.id, date: "2033-05-0" + (dayIndex + 1), receivedAt: new Date("2033-05-02T00:12:00Z"),
    seat: 0, wordsRevision: "fixture", dayIndex, kind,
  }));
  db.$queryRaw.mockResolvedValue(rows);
  const proofs = await gameProofs(db, "fixture-owner", rows[0].receivedAt);
  const habits = await habitEvidence(db, "fixture-owner", proofs.rows, "UTC", new AbortController().signal);
  expect(habits.map(r => [r.date, r.reported_at, r.verified_by])).toEqual([[rows[0].date, rows[0].date, "photo"]]);
  expect(db.$queryRaw.mock.calls[0][0].join("")).toMatch(/SELECT[^;]*e\.kind[^;]*FROM game_entry/s);
});

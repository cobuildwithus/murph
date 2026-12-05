import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { readPendingMemberActions } from "../src/lib/member-actions/pending";

const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
const databaseUrl = process.env.DATABASE_URL ?? "";
if (enabled) {
  const url = new URL(databaseUrl);
  if (!["postgres:", "postgresql:"].includes(url.protocol)
    || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.search || url.hash) throw new Error("Pending member action proof requires local PostgreSQL.");
}

const db = vi.hoisted(() => ({ tx: null as unknown }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => db.tx }));
vi.mock("../src/lib/hosted-mailbox/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/hosted-mailbox/store")>(),
  // Payload encryption has its own proof; this one covers selection in SQL.
  decodeHostedMailboxStoredPayloads: async ({ entries }: { entries: { payloadInlineCiphertext: string }[] }) =>
    entries.map((row) => JSON.parse(row.payloadInlineCiphertext)),
}));

const owner = "synthetic-owner";
const other = "synthetic-other";
const now = new Date("2034-09-12T17:00:00Z");
const replicaGeneratedAt = "2034-09-12T16:00:00.000Z";
const at = (time: string) => new Date(`2034-09-12T${time}:00Z`);

type Row = [string, string, string, bigint, string, Date, Date | null, string];

function action(userId: string, laneSeq: bigint, body: Record<string, unknown>, outcome?: {
  laneSeq: bigint; status: "applied" | "rejected"; createdAt: Date; userId?: string;
}, options: { expiresAt?: Date } = {}) {
  const actionId = randomUUID();
  const occurredAt = at("15:00").toISOString();
  const payload = (kind: string, data: object, member: string) => JSON.stringify({
    kind, eventId: `${kind}:${actionId}`, userId: member, occurredAt, ...data,
  });
  const rows: Row[] = [[
    userId, "member.action.requested", `member.action.requested:${actionId}`, laneSeq,
    payload("member.action.requested", { request: { schemaVersion: 1, actionId, requestedAt: occurredAt, action: body } }, userId),
    at("15:00"), options.expiresAt ?? null, randomUUID(),
  ]];
  if (outcome) {
    const member = outcome.userId ?? userId;
    rows.push([
      member, "member.action.completed", `member.action.completed:${actionId}`, outcome.laneSeq,
      payload("member.action.completed", { outcome: {
        actionId, completedAt: outcome.createdAt.toISOString(), schemaVersion: 1, status: outcome.status,
        reason: outcome.status === "rejected" ? "meal_not_found" : null,
      } }, member),
      outcome.createdAt, null, randomUUID(),
    ]);
  }
  return { actionId, rows };
}

const sex = (value: string) => ({ kind: "demographics.set", version: 1, patch: { biologicalSex: value } });
const mealDelete = { kind: "meal.delete", version: 1, mealId: "meal_1" };

describe.skipIf(!enabled)("Postgres pending member actions", () => {
  it("selects only this member's unsettled, unrejected actions above the watermark or after the cutoff", async () => {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl, max: 1 }) });
    const settled = action(owner, 8n, sex("male"), { laneSeq: 108n, status: "applied", createdAt: at("15:30") });
    // Another member's rejection under the same action ID must not settle or reject this one.
    const pending = action(owner, 11n, sex("female"));
    const crossMember = { ...pending, rows: [...pending.rows, [
      other, "member.action.completed", `member.action.completed:${pending.actionId}`, 300n,
      JSON.stringify({ kind: "member.action.completed", eventId: `member.action.completed:${pending.actionId}`, userId: other,
        occurredAt: at("15:00").toISOString(), outcome: { actionId: pending.actionId, completedAt: at("15:10").toISOString(),
          reason: "meal_not_found", schemaVersion: 1, status: "rejected" } }),
      at("15:10"), null, randomUUID(),
    ] satisfies Row] };
    const applied = action(owner, 12n, { kind: "measurement.add", version: 1, metric: "body-height", value: 175 },
      { laneSeq: 112n, status: "applied", createdAt: at("16:30") });
    const rejected = action(owner, 13n, mealDelete, { laneSeq: 113n, status: "rejected", createdAt: at("16:30") });
    const excluded = action(owner, 14n, sex("female"));
    const expired = action(owner, 15n, mealDelete, undefined, { expiresAt: at("16:59") });
    const foreign = action(other, 20n, sex("male"));
    const rows = [settled, crossMember, applied, rejected, excluded, expired, foreign].flatMap((item) => item.rows);
    try {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`CREATE TEMP TABLE hosted_mailbox_item (
          id text, user_id text, kind text, lane text, lane_seq bigint, dedupe_key text,
          occurred_at timestamp(3), created_at timestamp(3), expires_at timestamp(3), content_retired_at timestamp(3),
          payload_schema text, payload_inline_ciphertext text, payload_bytes integer
        ) ON COMMIT DROP`;
        await tx.$executeRaw`INSERT INTO hosted_mailbox_item VALUES ${Prisma.join(rows.map(
          ([userId, kind, dedupeKey, laneSeq, payload, createdAt, expiresAt, id]) => Prisma.sql`(${id}, ${userId}, ${kind},
            'system', ${laneSeq}, ${dedupeKey}, ${createdAt}, ${createdAt}, ${expiresAt}, NULL, 'fixture', ${payload}, ${payload.length})`,
        ))}`;
        db.tx = tx;

        const strict = await readPendingMemberActions(owner, {
          memberActionsThrough: "10", replicaGeneratedAt, excludeActionIds: [excluded.actionId],
        }, now);
        expect(strict.demographics.map(({ id, applied }) => ({ id, applied })))
          .toEqual([{ id: pending.actionId, applied: false }]);
        expect(strict.measurements.map(({ id, value }) => ({ id, value }))).toEqual([{ id: applied.actionId, value: 175 }]);
        expect(strict.deletedMealIds).toEqual([]);
        expect(strict.maxPendingSeq).toBe("12");

        // Without a watermark, an outcome recorded before the replica settles the action.
        const fallback = await readPendingMemberActions(owner, {
          replicaGeneratedAt, since: at("15:15").toISOString(), excludeActionIds: [excluded.actionId],
        }, now);
        expect(fallback.demographics.map(({ id }) => id)).toEqual([pending.actionId]);
        expect(fallback.measurements.map(({ id }) => id)).toEqual([applied.actionId]);
        expect(fallback.hasSettledDemographics).toBe(true);
      });
    } finally {
      db.tx = null;
      await prisma.$disconnect();
    }
  });
});

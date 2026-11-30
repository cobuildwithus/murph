import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { readAcceptedQuizAnswers } from "../src/lib/health-you/accepted-answers";

const mocks = vi.hoisted(() => ({ query: vi.fn(), decode: vi.fn() }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({ $queryRaw: mocks.query }) }));
vi.mock("../src/lib/hosted-mailbox/store", () => ({
  decodeHostedMailboxStoredPayloads: mocks.decode, HOSTED_MAILBOX_RETENTION_MS: 30 * 86400000,
}));

const member = "synthetic-owner";
const now = new Date("2034-09-12T17:00:00Z");
const stamp = now.toISOString();

function receipt(status: "pending" | "applied" | "rejected" | "unchanged", userId = member) {
  const id = randomUUID(), requestId = randomUUID();
  const answer = { key: "sleep_initiation", value: "Sometimes" };
  const request = { schemaVersion: 1, actionId: id, requestedAt: stamp, action: {
    kind: "assessment.respond", version: 1, response: { instrument: "you-answer", instrumentVersion: 1, answer },
  } };
  const row = (kind: string, data: object) => {
    const eventId = kind + ":" + id;
    return {
      requestId, hasOutcome: status !== "pending", mailboxItemId: kind.endsWith("requested") ? requestId : randomUUID(),
      laneSeq: 3n, dedupeKey: eventId, kind, occurredAt: now, payloadSchema: "fixture",
      payloadInlineCiphertext: JSON.stringify({ kind, eventId, userId, occurredAt: stamp, ...data }),
    };
  };
  return { choice: { id, requestedAt: stamp, answer }, rows: [
    row("member.action.requested", { request }),
    ...(status === "pending" ? [] : [row("member.action.completed", { outcome: {
      actionId: id, completedAt: stamp, reason: status === "rejected" ? "check_in_changed" : null, schemaVersion: 1, status,
    } })]),
  ] };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.decode.mockImplementation(({ entries }: { entries: { payloadInlineCiphertext: string }[] }) =>
    entries.map(row => JSON.parse(row.payloadInlineCiphertext)));
});

it("opens accepted and successful receipts together, and excludes rejected or mismatched outcomes", async () => {
  const pending = receipt("pending"), applied = receipt("applied"), unchanged = receipt("unchanged");
  const rejected = receipt("rejected"), mismatched = receipt("applied");

  mocks.query.mockResolvedValue([...pending.rows, ...applied.rows.reverse(), ...unchanged.rows, ...rejected.rows,
    mismatched.rows[0], ...receipt("pending", "another-synthetic-owner").rows]);
  const result = await readAcceptedQuizAnswers(member, stamp, now, []);
  expect(result).toEqual([pending.choice, applied.choice, unchanged.choice]);
  expect(mocks.decode).toHaveBeenCalledOnce();
});

it("serves the publication without opening an empty set or a truncated backlog", async () => {
  for (const rows of [[], Array.from({ length: 129 }, () => receipt("pending").rows[0])]) {
    mocks.query.mockResolvedValue(rows);
    expect(await readAcceptedQuizAnswers(member, stamp, now, [])).toEqual([]);
  }
  expect(mocks.decode).not.toHaveBeenCalled();
});

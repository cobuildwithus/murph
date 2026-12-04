import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import {
  applyAcceptedDemographics,
  readAcceptedQuizAnswers,
  readAcceptedYouAdmissions,
} from "../src/lib/health-you/accepted-answers";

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

function demographicsReceipt(
  status: "pending" | "applied" | "rejected" | "unchanged",
  patch: { birthYear?: number | null; age?: number | null; biologicalSex?: "female" | "male" | null },
  options: { laneSeq?: bigint; outcomeCreatedAt?: Date | null; userId?: string } = {},
) {
  const id = randomUUID(), requestId = randomUUID();
  const { laneSeq = 5n, outcomeCreatedAt = status === "pending" ? null : now, userId = member } = options;
  const request = { schemaVersion: 1, actionId: id, requestedAt: stamp, action: {
    kind: "demographics.set", version: 1, patch,
  } };
  const row = (kind: string, data: object, seq: bigint) => {
    const eventId = kind + ":" + id;
    return {
      requestId, hasOutcome: status !== "pending", outcomeCreatedAt,
      mailboxItemId: kind.endsWith("requested") ? requestId : randomUUID(),
      laneSeq: seq, dedupeKey: eventId, kind, occurredAt: now, payloadSchema: "fixture",
      payloadInlineCiphertext: JSON.stringify({ kind, eventId, userId, occurredAt: stamp, ...data }),
    };
  };
  return {
    patch: { id, requestedAt: stamp, applied: status !== "pending", patch },
    rows: [
      row("member.action.requested", { request }, laneSeq),
      ...(status === "pending" ? [] : [row("member.action.completed", { outcome: {
        actionId: id, completedAt: stamp, reason: status === "rejected" ? "demographics_unresolved" : null, schemaVersion: 1, status,
      } }, laneSeq + 100n)]),
    ],
  };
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

it("opens quiz answers and lane-ordered demographics edits together, separating settled outcomes before the replica", async () => {
  const quiz = receipt("pending");
  const firstDemo = demographicsReceipt("pending", { birthYear: 1991 }, { laneSeq: 10n });
  const secondDemo = demographicsReceipt("applied", { biologicalSex: "female" }, {
    laneSeq: 12n, outcomeCreatedAt: new Date("2034-09-12T17:05:00Z"),
  });
  const settledDemo = demographicsReceipt("applied", { biologicalSex: "male" }, {
    laneSeq: 8n, outcomeCreatedAt: new Date("2034-09-12T16:30:00Z"),
  });
  const rejectedDemo = demographicsReceipt("rejected", { birthYear: 1985 }, { laneSeq: 14n });
  const mismatchedDemo = demographicsReceipt("applied", { biologicalSex: "male" }, { laneSeq: 15n });

  mocks.query.mockResolvedValue([
    ...secondDemo.rows,
    ...quiz.rows,
    ...firstDemo.rows,
    ...settledDemo.rows,
    ...rejectedDemo.rows,
    mismatchedDemo.rows[0],
    ...demographicsReceipt("pending", { biologicalSex: "male" }, { laneSeq: 16n, userId: "another-synthetic-owner" }).rows,
  ]);
  const result = await readAcceptedYouAdmissions(
    member,
    "2034-09-12T16:00:00Z",
    now,
    [],
    "2034-09-12T17:00:00Z",
  );
  expect(result).toEqual({
    answers: [quiz.choice],
    demographics: [firstDemo.patch, secondDemo.patch],
    hasSettledDemographics: true,
  });
  expect(mocks.decode).toHaveBeenCalledOnce();
});

it("overlays accepted demographics edits conservatively against exact birth years and unresolved profiles", () => {
  const resolved = {
    birthYear: 1992,
    birthYearPrecision: "exact" as const,
    biologicalSex: null,
    status: "resolved" as const,
  };
  expect(applyAcceptedDemographics(resolved, [
    { id: "1", requestedAt: stamp, applied: false, patch: { biologicalSex: "female" } },
  ], now)).toEqual({
    demographics: { ...resolved, biologicalSex: "female" },
    changed: true,
  });

  // A pending conflicting birth year against an existing exact year could conflict with a saved full DOB.
  expect(applyAcceptedDemographics(resolved, [
    { id: "2", requestedAt: stamp, applied: false, patch: { birthYear: 1990, biologicalSex: "female" } },
  ], now)).toEqual({
    demographics: resolved,
    changed: false,
  });

  // Once the runtime confirms the action applied, the new birth year and sex preview until the replica catches up.
  expect(applyAcceptedDemographics(resolved, [
    { id: "2", requestedAt: stamp, applied: true, patch: { birthYear: 1990, biologicalSex: "female" } },
  ], now)).toEqual({
    demographics: { birthYear: 1990, birthYearPrecision: "exact", biologicalSex: "female", status: "resolved" },
    changed: true,
  });

  // Clearing birth year then setting a new year composes sequentially in mailbox order.
  expect(applyAcceptedDemographics(resolved, [
    { id: "3", requestedAt: stamp, applied: false, patch: { birthYear: null } },
    { id: "4", requestedAt: stamp, applied: false, patch: { birthYear: 1988, biologicalSex: "male" } },
  ], now)).toEqual({
    demographics: { birthYear: 1988, birthYearPrecision: "exact", biologicalSex: "male", status: "resolved" },
    changed: true,
  });

  // Approximate birth years can always be refined with an exact year, and unresolved memory stays conservative.
  expect(applyAcceptedDemographics(
    { birthYear: 1992, birthYearPrecision: "approximate", biologicalSex: "female", status: "resolved" },
    [{ id: "5", requestedAt: stamp, applied: false, patch: { birthYear: 1991 } }],
    now,
  )).toEqual({
    demographics: { birthYear: 1991, birthYearPrecision: "exact", biologicalSex: "female", status: "resolved" },
    changed: true,
  });
  expect(applyAcceptedDemographics(
    { birthYear: null, birthYearPrecision: null, biologicalSex: null, status: "unresolved" },
    [{ id: "6", requestedAt: stamp, applied: false, patch: { biologicalSex: "female" } }],
    now,
  )).toEqual({
    demographics: { birthYear: null, birthYearPrecision: null, biologicalSex: null, status: "unresolved" },
    changed: false,
  });
});

it("serves the publication without opening an empty set or a truncated backlog", async () => {
  for (const rows of [[], Array.from({ length: 129 }, () => receipt("pending").rows[0])]) {
    mocks.query.mockResolvedValue(rows);
    expect(await readAcceptedQuizAnswers(member, stamp, now, [])).toEqual([]);
  }
  expect(mocks.decode).not.toHaveBeenCalled();
});

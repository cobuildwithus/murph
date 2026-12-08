import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_PENDING_MEMBER_ACTIONS,
  latestPendingCombine,
  latestPendingFoodWeek,
  overlayPendingDemographics,
  overlayPendingMealDeletions,
  overlayPendingMeasurements,
  readPendingMemberActions,
} from "../src/lib/member-actions/pending";

const mocks = vi.hoisted(() => ({ query: vi.fn(), decode: vi.fn() }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({ $queryRaw: mocks.query }) }));
vi.mock("../src/lib/hosted-mailbox/store", () => ({
  decodeHostedMailboxStoredPayloads: mocks.decode,
  HOSTED_MAILBOX_RETENTION_MS: 30 * 86400000,
}));

const member = "synthetic-owner";
const now = new Date("2034-09-12T17:00:00Z");
const stamp = now.toISOString();

function makeReceipt(
  action: Record<string, unknown>,
  options: { laneSeq: bigint; status?: "pending" | "applied" | "rejected"; outcomeCreatedAt?: Date | null } = { laneSeq: 10n },
) {
  const actionId = randomUUID();
  const requestId = randomUUID();
  const status = options.status ?? "pending";
  const row = (kind: string, data: object, seq: bigint) => {
    const eventId = `${kind}:${actionId}`;
    return {
      requestId,
      hasOutcome: status !== "pending",
      outcomeCreatedAt: options.outcomeCreatedAt ?? (status === "pending" ? null : now),
      mailboxItemId: kind.endsWith("requested") ? requestId : randomUUID(),
      laneSeq: seq,
      dedupeKey: eventId,
      kind,
      occurredAt: now,
      payloadSchema: "fixture",
      payloadInlineCiphertext: JSON.stringify({ kind, eventId, userId: member, occurredAt: stamp, ...data }),
    };
  };
  return {
    actionId,
    rows: [
      row("member.action.requested", { request: { schemaVersion: 1, actionId, requestedAt: stamp, action } }, options.laneSeq),
      ...(status === "pending" ? [] : [
        row("member.action.completed", {
          outcome: { actionId, completedAt: stamp, reason: status === "rejected" ? "meal_not_found" : null, schemaVersion: 1, status },
        }, options.laneSeq + 100n),
      ]),
    ],
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.decode.mockImplementation(({ entries }: { entries: { payloadInlineCiphertext: string }[] }) =>
    entries.map((row) => JSON.parse(row.payloadInlineCiphertext)),
  );
});

describe("unified pending member actions", () => {
  it("classifies settled vs pending actions strictly by memberActionsThrough without wall-clock comparisons", async () => {
    // Even if outcomeCreatedAt is AFTER replicaGeneratedAt (simulating clock skew!),
    // laneSeq <= memberActionsThrough proves the action is already in the replica.
    const settledDemo = makeReceipt(
      { kind: "demographics.set", version: 1, patch: { biologicalSex: "male" } },
      { laneSeq: 8n, status: "applied", outcomeCreatedAt: new Date("2034-09-12T17:30:00Z") },
    );
    const pendingDemo = makeReceipt(
      { kind: "demographics.set", version: 1, patch: { biologicalSex: "female" } },
      { laneSeq: 11n, status: "pending" },
    );
    const pendingHeight = makeReceipt(
      { kind: "measurement.add", version: 1, metric: "body-height", value: 175 },
      { laneSeq: 12n, status: "pending" },
    );
    const pendingMealDelete = makeReceipt(
      { kind: "meal.delete", version: 1, mealId: "meal_1" },
      { laneSeq: 13n, status: "pending" },
    );
    const rejectedDelete = makeReceipt(
      { kind: "meal.delete", version: 1, mealId: "meal_keep" },
      { laneSeq: 14n, status: "rejected" },
    );

    mocks.query.mockResolvedValue([
      ...pendingMealDelete.rows,
      ...settledDemo.rows,
      ...rejectedDelete.rows,
      ...pendingHeight.rows,
      ...pendingDemo.rows,
    ]);

    const result = await readPendingMemberActions(
      member,
      {
        memberActionsThrough: "10",
        replicaGeneratedAt: "2034-09-12T17:00:00Z",
        since: "2034-09-12T16:00:00Z",
      },
      now,
    );

    expect(result.maxPendingSeq).toBe("13");
    expect(result.hasSettledDemographics).toBe(true);
    expect(result.demographics).toEqual([
      { id: pendingDemo.actionId, laneSeq: "11", requestedAt: stamp, applied: false, patch: { biologicalSex: "female" } },
    ]);
    expect(result.measurements).toEqual([
      { id: pendingHeight.actionId, laneSeq: "12", requestedAt: stamp, metric: "body-height", value: 175 },
    ]);
    expect(result.deletedMealIds).toEqual(["meal_1"]);
    expect(mocks.decode).toHaveBeenCalledOnce();
    expect(Object.isFrozen(EMPTY_PENDING_MEMBER_ACTIONS)).toBe(true);
    expect(Object.isFrozen(EMPTY_PENDING_MEMBER_ACTIONS.demographics)).toBe(true);
  });

  it("does not flag orphaned requests as settled demographics and fails closed on unreadable outcomes", async () => {
    // Orphaned demographics request below memberActionsThrough with no outcome row.
    const orphaned = makeReceipt(
      { kind: "demographics.set", version: 1, patch: { biologicalSex: "male" } },
      { laneSeq: 5n, status: "pending" },
    );
    // Request with an existing outcome row that was expired/retired (hasOutcome=true, no completed row returned).
    const retiredOutcome = makeReceipt(
      { kind: "demographics.set", version: 1, patch: { biologicalSex: "female" } },
      { laneSeq: 12n, status: "applied" },
    );
    mocks.query.mockResolvedValue([...orphaned.rows, retiredOutcome.rows[0]!]);

    const result = await readPendingMemberActions(
      member,
      { memberActionsThrough: "10", replicaGeneratedAt: "2034-09-12T17:00:00Z", since: "2034-09-12T16:00:00Z" },
      now,
    );
    expect(result.hasSettledDemographics).toBe(false);
    expect(result.demographics).toEqual([]);
  });

  it("overlays demographics using birthYearSource to distinguish bare year from full DOB", () => {
    const bareYear = {
      birthYear: 1986, birthYearPrecision: "exact" as const, birthYearSource: "year" as const,
      biologicalSex: null, status: "resolved" as const,
    };
    const fullDob = {
      birthYear: 1986, birthYearPrecision: "exact" as const, birthYearSource: "dob" as const,
      biologicalSex: null, status: "resolved" as const,
    };
    const patch = [{ applied: false, requestedAt: stamp, patch: { birthYear: 1985, biologicalSex: "female" as const } }];
    // Bare birth year can be overwritten immediately; full DOB rejects atomically.
    expect(overlayPendingDemographics(bareYear, patch)).toEqual({
      demographics: { birthYear: 1985, birthYearPrecision: "exact", birthYearSource: "year", biologicalSex: "female", status: "resolved" },
      changed: true,
    });
    expect(overlayPendingDemographics(fullDob, patch)).toEqual({
      demographics: fullDob,
      changed: false,
    });
  });

  it("overlays pending measurements onto body height, weight, and VO2 max without displacing wearable day readings", () => {
    const base = {
      timeZone: "UTC",
      window: { from: "2033-09-13", through: "2034-09-12" },
      demographics: null,
      heightCm: 170,
      weightKg: 70,
      numbers: {
        restingHeartRate: null,
        sleep: null,
        steps: null,
        vo2Max: {
          unit: "mL/kg/min",
          source: "Garmin",
          reported: false,
          latest: { date: "2034-09-11", value: 45, source: "Garmin", observedAt: "2034-09-11T12:00:00Z" },
          stale: false,
          daily: [{ date: "2034-09-11", value: 45, source: "Garmin", observedAt: "2034-09-11T12:00:00Z" }],
        },
      },
    };
    const overlaid = overlayPendingMeasurements(base, [
      { id: "1", laneSeq: "1", requestedAt: "2034-09-12T10:00:00Z", metric: "body-height", value: 178 },
      { id: "2", laneSeq: "2", requestedAt: "2034-09-12T10:01:00Z", metric: "body-weight", value: 72.5 },
      // Same date as Garmin reading -> Garmin stays; out-of-range VO2 ignored; valid newer date -> manual applies.
      { id: "3", laneSeq: "3", requestedAt: "2034-09-11T15:00:00Z", metric: "estimated-vo2-max", value: 40 },
      { id: "3b", laneSeq: "4", requestedAt: "2034-09-12T14:00:00Z", metric: "estimated-vo2-max", value: 500 },
      { id: "4", laneSeq: "5", requestedAt: "2034-09-12T15:00:00Z", metric: "estimated-vo2-max", value: 47.5 },
    ], true);

    expect(overlaid.heightCm).toBe(178);
    expect(overlaid.weightKg).toBe(72.5);
    expect(overlaid.numbers.vo2Max).toMatchObject({
      reported: true,
      source: "Manual",
      latest: { date: "2034-09-12", value: 47.5, source: "Manual" },
    });
    expect(overlaid.numbers.vo2Max?.daily.map((d) => [d.date, d.value, d.source])).toEqual([
      ["2034-09-11", 45, "Garmin"],
      ["2034-09-12", 47.5, "Manual"],
    ]);
  });

  it("removes deleted meals, recomputes day macro totals, and drops empty days", () => {
    const projection = {
      schemaVersion: 1 as const,
      timeZone: "UTC",
      days: [
        {
          date: "2034-09-12", calories: 900, proteinGrams: 60, carbsGrams: 80, fatGrams: 30,
          mealCount: 2, calorieMealCount: 2,
          meals: [
            { id: "m1", eatenAt: stamp, name: "A", calories: 400, proteinGrams: 25, carbsGrams: 40, fatGrams: 10, uploadId: null },
            { id: "m2", eatenAt: stamp, name: "B", calories: 500, proteinGrams: 35, carbsGrams: 40, fatGrams: 20, uploadId: null },
          ],
        },
        {
          date: "2034-09-11", calories: 300, proteinGrams: null, carbsGrams: null, fatGrams: null,
          mealCount: 1, calorieMealCount: 1,
          meals: [
            { id: "m3", eatenAt: "2034-09-11T12:00:00Z", name: "C", calories: 300, proteinGrams: null, carbsGrams: null, fatGrams: null, uploadId: null },
          ],
        },
      ],
    };
    expect(overlayPendingMealDeletions(projection, ["m1", "m3"])).toEqual({
      schemaVersion: 1,
      timeZone: "UTC",
      days: [{
        date: "2034-09-12", calories: 500, proteinGrams: 35, carbsGrams: 40, fatGrams: 20,
        mealCount: 1, calorieMealCount: 1, meals: [projection.days[0]!.meals[1]!],
      }],
    });
  });

  it("selects the latest pending food-week and combine sessions through today", () => {
    const fw = latestPendingFoodWeek([
      { id: "fw1", laneSeq: "1", requestedAt: "2034-09-10T10:00:00Z", response: { instrument: "food-week", instrumentVersion: 1, answers: [] } },
      { id: "fw2", laneSeq: "2", requestedAt: "2034-09-12T10:00:00Z", response: { instrument: "food-week", instrumentVersion: 1, answers: [] } },
    ], "UTC", "2034-09-12");
    expect(fw?.id).toBe("fw2");

    const combine = latestPendingCombine([
      { id: "c1", laneSeq: "3", requestedAt: "2034-09-12T10:00:00Z", response: { instrument: "combine", instrumentVersion: 1, date: "2034-09-11", tests: [{ key: "grip_strength", value: 45 }] } },
      { id: "c2", laneSeq: "4", requestedAt: "2034-09-12T11:00:00Z", response: { instrument: "combine", instrumentVersion: 1, date: "2034-09-12", tests: [{ key: "grip_strength", value: 48 }] } },
    ], "2034-09-12");
    expect(combine?.id).toBe("c2");
  });
});

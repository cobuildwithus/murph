import { beforeEach, expect, it, vi } from "vitest";
import { readAgeSources, wearableArrival } from "../src/lib/health-you/sources";
import { youViewSchema } from "../src/lib/health-you/contract";
import building from "./fixtures/health-you/goldens/you-building.json";

const reads = vi.hoisted(() => ({
  accounts: vi.fn(),
  sources: vi.fn(),
  receipts: vi.fn(),
  records: vi.fn(),
}));
vi.mock("../src/lib/prisma", () => ({
  getPrisma: () => ({
    deviceConnection: { findMany: reads.accounts },
    deviceSyncSignal: { groupBy: reads.receipts },
    clinicalRecordConnection: { findMany: reads.records },
  }),
}));
vi.mock("../src/lib/device-sync/prisma-store/sources", () => ({
  PrismaHostedConnectionSourceStore: class {
    listBoundedConnectionSourcesForConnections = reads.sources;
  },
}));

const member = "fixture-owner";
const start = new Date("2032-01-07T08:00:00Z");
const after = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
beforeEach(() => {
  vi.resetAllMocks();
  reads.accounts.mockResolvedValue([
    {
      id: "fixture-account",
      provider: "junction",
      status: "active",
      connectedAt: start,
    },
  ]);
  reads.sources.mockResolvedValue(
    ["apple_health_kit", "oura", "garmin", "retired"].map((sourceProviderSlug) => ({
      connectionId: "fixture-account",
      sourceProviderSlug,
      status: sourceProviderSlug === "retired" ? "disconnected" : "connected",
      firstSeenAt: start.toISOString(),
      lastDataAt: null,
    })),
  );
  reads.receipts.mockResolvedValue([
    {
      connectionId: "fixture-account",
      sourceProviderSlug: "garmin",
      _max: { createdAt: after(3) },
    },
  ]);
  reads.records.mockResolvedValue(
    ["active", "active", "needs_reauth"].map((status, i) => ({
      status,
      displayName: ["Blue Mesa Clinic", "Grove Care", "North Hill Clinic"][i],
      connectedAt: start,
      lastSyncCompletedAt: i === 1 ? after(3) : null,
    })),
  );
});

it("serves individual sources and the stored organization names, including while the estimate is building", async () => {
  const rows = await readAgeSources(member, after(30));
  expect(rows).toEqual([
    { kind: "apple_health", displayName: "Apple Health", state: "ready" },
    { kind: "wearable", displayName: "Oura", state: "arriving" },
    { kind: "wearable", displayName: "Garmin", state: "ready" },
    {
      kind: "medical_records",
      displayName: "Blue Mesa Clinic",
      state: "arriving",
    },
    { kind: "medical_records", displayName: "Grove Care", state: "ready" },
    {
      kind: "medical_records",
      displayName: "North Hill Clinic",
      state: "needs_attention",
    },
  ]);
  expect(reads.accounts).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { userId: member, status: { not: "disconnected" } },
    }),
  );
  expect(reads.records.mock.calls[0][0].where).toMatchObject({
    memberId: member,
    disconnectedAt: null,
  });
  expect(reads.receipts.mock.calls[0][0].where).toMatchObject({
    userId: member,
    kind: "canonical_import",
    eventType: "canonical.data.sleep.imported",
  });
  expect(youViewSchema.parse({ ...building, ageSources: rows }).ageSources).toEqual(rows);
  expect(youViewSchema.parse(building)).not.toHaveProperty("ageSources");
  expect(
    youViewSchema.safeParse({
      ...building,
      ageSources: [{ ...rows[0], state: "unknown" }],
    }).success,
  ).toBe(false);
});

it("waits an hour for sleep and recovers on late data, ignoring receipts from before this connection", () => {
  expect(wearableArrival(after(59), start, after(-5), after(1))).toBe("arriving");
  expect(wearableArrival(after(60), start, null, null)).toBe("needs_attention");
  expect(wearableArrival(after(60), start, null, after(-1))).toBe("needs_attention");
  expect(wearableArrival(after(61), start, null, after(60))).toBe("ready");
  expect(wearableArrival(after(1), start, after(1), null)).toBe("ready");
});

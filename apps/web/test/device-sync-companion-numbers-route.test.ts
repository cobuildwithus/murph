import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CloudflareHostedControlBrowserVaultReplicaNotFoundError } from "@murphai/cloudflare-hosted-control/client";
import { BROWSER_VAULT_REPLICA_CURRENT_GENERATION } from "@murphai/contracts/browser-vault";
import { addDaysToIsoDate } from "@murphai/contracts";
import { normalizeMetricValue, type MetricPoint } from "@murphai/health-metrics";
import { createBrowserVaultMetricSelectionRows } from "@murphai/query/browser-replica";
import {
  getBrowserVaultMetricBucketId, parseBrowserVaultReplica, splitBrowserVaultReplica,
  type BrowserVaultMetricRow, type BrowserVaultReplica, type BrowserVaultReplicaShardSet,
} from "@murphai/query/browser-replica-client";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  auth: vi.fn(), current: vi.fn(), authority: vi.fn(), workspace: vi.fn(),
  control: vi.fn(), decode: vi.fn(), wake: vi.fn(), refresh: vi.fn(), pending: vi.fn(), prisma: vi.fn(() => ({})),
}));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: mocks.prisma }));
vi.mock("@/src/lib/hosted-onboarding/request-auth", () => ({ requireHostedMemberAuthFromBearerToken: mocks.auth }));
vi.mock("@/src/lib/better-auth/native-auth", () => ({
  assertHostedNativeMemberAuthCurrentTx: mocks.current, assertHostedNativeMemberAuthCurrentForRead: mocks.current,
}));
vi.mock("@/src/lib/hosted-onboarding/member-access", () => ({ assertActiveHostedMemberAccessAllowed: vi.fn() }));
vi.mock("@/src/lib/browser-vault/authority", () => ({ assertBrowserVaultMemberAuthority: mocks.authority }));
vi.mock("@/src/lib/hosted-workspace/store", () => ({ readHostedBrowserVaultReplicaState: mocks.workspace }));
vi.mock("@/src/lib/member-actions/pending", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/member-actions/pending")>()),
  readPendingMemberActionsBestEffort: mocks.pending,
}));
vi.mock("@/src/lib/hosted-execution/control", () => ({ readHostedExecutionControlClientIfConfigured: () => ({
  createBrowserVaultSession: mocks.control, ensureProcessing: mocks.wake, requestBrowserVaultRefresh: mocks.refresh,
}) }));
vi.mock("@/src/lib/browser-vault/loader", async () => {
  const actual = await vi.importActual<typeof import("@/src/lib/browser-vault/loader")>("@/src/lib/browser-vault/loader");
  return { ...actual, parseBrowserVaultSessionResponse: (value: unknown) => value, decodeReadyBrowserVaultSession: mocks.decode };
});
import { createBrowserVaultRouteQueryClient, selectBrowserVaultReplicaDemand } from "@/src/lib/browser-vault/loader";
import type { decodeReadyBrowserVaultSession } from "@/src/lib/browser-vault/loader";
import { GET } from "../app/api/device-sync/companion/numbers/route";
import { readCompanionHealthSeries, readProgressHealthSeries, readSavedCompanionBody } from "../src/lib/device-sync/companion-numbers";
import { readMeasureInputs } from "../src/lib/health-wins/inputs";

const savedAt = "2026-11-04T18:00:00.000Z";
const replicaRef = {
  byteLength: 128, dataVersion: "d".repeat(64), generatedAt: savedAt, generation: BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
  keyId: "browser-vault-replica:d", objectKey: "users/browser-vault-replicas/opaque/replica.json",
  replicaSchema: "murph.browser-vault-replica", runtimeRootKeyId: "udrk:runtime:test-root",
  schema: "murph.hosted-browser-vault-replica-ref.v1", sourceBundleHash: "a".repeat(64),
};
const from = "2026-08-07";
const through = "2026-11-04";
const yearFrom = "2025-11-05";
const stepsThrough = "2026-11-03";
const request = (query = "") => new Request(`https://app.example.test/api/device-sync/companion/numbers${query}`);
let shards: BrowserVaultReplicaShardSet;

function row(metricKey: string, date: string, value: number, unit: string, overrides: Partial<BrowserVaultMetricRow> = {}): BrowserVaultMetricRow {
  return {
    biomarkerKey: null, comparator: null, confidence: "high", context: { publicSourceProvider: "garmin" },
    date, grain: "day", id: `metric-row:${metricKey}:${date}`, metricKey,
    observedAt: `${date}T12:00:00.000Z`, pointIds: ["synthetic-point"], recordIds: ["synthetic-record"],
    rowSchema: "murph.browser-vault.metric-row.v1", sourceFamily: "derived",
    sourceKind: "activity-summary", sourceLabel: "Garmin", statistic: "value", unit, value, valueLabel: "private display label",
    ...overrides,
  };
}

function fixture(metricRows?: BrowserVaultMetricRow[]): BrowserVaultReplica {
  const dailyRows = [0, 1, 2, 3].flatMap(offset => [
    row("resting-heart-rate", addDaysToIsoDate(from, offset), 61.2, "bpm"),
    row("resting-heart-rate", addDaysToIsoDate(through, -offset), 58.2, "bpm"),
    row("total-sleep-minutes", addDaysToIsoDate(from, offset), 7, "hours"),
    row("total-sleep-minutes", addDaysToIsoDate(through, -offset), 450.4, "minutes"),
    row("steps", addDaysToIsoDate(from, offset), 7000.2, "count"),
    row("steps", addDaysToIsoDate(stepsThrough, -offset), 8000.2, "count"),
  ]);
  return {
    displayName: "Ava",
    assistantSummary: { highlights: [], latestDate: through }, entities: [],
    generatedAt: savedAt, generation: BROWSER_VAULT_REPLICA_CURRENT_GENERATION, labResultRows: [],
    meals: { schemaVersion: 1, timeZone: "America/New_York", days: [] },
    metricGoalProgressRows: [], metricSelectionRows: [],
    metricRows: metricRows ?? [
      ...dailyRows,
      row("estimated-vo2-max", from, 42.2, "mL/kg/min"),
      row("estimated-vo2-max", addDaysToIsoDate(from, 6), 44.2, "mL/kg/min"),
      row("estimated-vo2-max", addDaysToIsoDate(through, -6), 46.34, "mL/kg/min"),
      row("estimated-vo2-max", through, 48.34, "mL/kg/min"),
      // Older than the 90 days the change counts from, but on the chart.
      row("steps", addDaysToIsoDate(from, -30), 300, "count"),
      row("steps", addDaysToIsoDate(through, -365), 100, "count"),
      row("steps", through, 100, "count"),
      row("steps", addDaysToIsoDate(through, 1), 200, "count"),
      row("body-weight", through, 70, "kg"),
    ].reverse(),
    policy: { id: "health-vault-browser", bodyPreviewChars: 280, excludedFamilies: [], includedFamilies: [], metricLookbackDays: 365 },
    demographics: { birthYear: 1986, birthYearPrecision: "exact", biologicalSex: "female", status: "resolved", revision: "f".repeat(64) },
    schema: "murph.browser-vault-replica", searchRows: [],
    source: { dataVersion: replicaRef.dataVersion, sourceBundleHash: replicaRef.sourceBundleHash },
    sourceHealthRows: [], timelineRows: [], weeklySampleSummaries: [],
  };
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-04T19:00:00Z"));
  shards = await splitBrowserVaultReplica(parseBrowserVaultReplica(fixture()));
  mocks.auth.mockResolvedValue({ member: { id: "member_native" } });
  mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: replicaRef, version: "v1" });
  mocks.control.mockResolvedValue({ state: "ready" });
  mocks.pending.mockResolvedValue({
    maxPendingSeq: "0", quizAnswers: [], demographics: [], measurements: [],
    deletedMealIds: [], foodWeeks: [], combines: [], hasSettledDemographics: false,
  });
  // The external decryption boundary is mocked, while real saved-shard selection
  // and query construction reject absent buckets and preserve provider rows.
  mocks.decode.mockImplementation(async (input: Parameters<typeof decodeReadyBrowserVaultSession>[0]) => ({
    replicaRef,
    client: createBrowserVaultRouteQueryClient(
      selectBrowserVaultReplicaDemand(shards, input.requestedShards ?? ["core"], input.requestedMetricBuckets ?? []),
      input.requestedShards ?? ["core"], input.requestedMetricBuckets,
    ),
  }));
});

afterEach(() => {
  expect(mocks.wake).not.toHaveBeenCalled();
  expect(mocks.refresh).not.toHaveBeenCalled();
  vi.useRealTimers();
});

it("serves only the documented four saved series and comparison fields, including cloud VO2", async () => {
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json();
  expect(Object.keys(body)).toEqual(["timeZone", "savedAt", "freshness", "window", "demographics", "heightCm", "weightKg", "numbers"]);
  expect(body.heightCm).toBeNull();
  expect(body.weightKg).toBeNull();
  expect(body).toMatchObject({ timeZone: "America/New_York", savedAt, freshness: "fresh", window: { from: yearFrom, through } });
  expect(Object.keys(body.numbers)).toEqual(["restingHeartRate", "sleep", "steps", "vo2Max"]);
  for (const [name, unit, baseline, current, delta] of [
    ["restingHeartRate", "bpm", 61, 58, -3], ["sleep", "minutes", 420, 450, 30], ["steps", "steps", 7000, 8000, 1000],
  ] as const) {
    const metricThrough = name === "steps" ? stepsThrough : through;
    expect(body.numbers[name]).toEqual({
      unit, latest: { date: metricThrough, value: current, observedAt: `${metricThrough}T12:00:00.000Z` }, stale: false,
      reported: false,
      source: "Garmin",
      daily: [
        ...name === "steps" ? [{ date: addDaysToIsoDate(from, -30), value: 300 }] : [],
        ...[0, 1, 2, 3].map(offset => ({ date: addDaysToIsoDate(from, offset), value: baseline })),
        ...[3, 2, 1, 0].map(offset => ({ date: addDaysToIsoDate(metricThrough, -offset), value: current })),
      ],
      comparison: {
        baseline: { from, through: "2026-08-13", value: baseline, days: 4 },
        current: { from: addDaysToIsoDate(metricThrough, -6), through: metricThrough, value: current, days: 4 }, delta,
      },
    });
  }
  expect(body.numbers.vo2Max).toEqual({
    unit: "ml/kg/min", latest: { date: through, value: 48.3, observedAt: `${through}T12:00:00.000Z` }, stale: false,
    reported: false,
    source: "Garmin",
    daily: [{ date: from, value: 42.2 }, { date: "2026-08-13", value: 44.2 }, { date: "2026-10-29", value: 46.3 }, { date: through, value: 48.3 }],
    comparison: {
      baseline: { from, through: "2026-08-13", value: 43.2, days: 2 },
      current: { from: "2026-10-29", through, value: 47.3, days: 2 }, delta: 4.1,
    },
  });
  const buckets = [...new Set(await Promise.all([
    "resting-heart-rate", "total-sleep-minutes", "steps", "estimated-vo2-max",
  ].map(getBrowserVaultMetricBucketId)))].sort();
  const selection = { requestedShards: ["core", "metricsIndex"], requestedMetricBuckets: buckets };
  expect(mocks.control).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...selection, userId: "member_native" }));
  expect(mocks.decode).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...selection, expectedMemberId: "member_native", signal: expect.any(AbortSignal) }));
  expect(mocks.current).toHaveBeenCalledExactlyOnceWith({ member: { id: "member_native" } }, {});
  expect(mocks.authority).toHaveBeenCalledTimes(2);
});

it("reads a viewer's analyte through a labs-only session without requesting any metric buckets", async () => {
  const replica = fixture();
  replica.labResultRows = [{
    analyte: "Glucose", biomarkerKey: "biomarker:glucose", comparator: null, date: through,
    drawId: "lab-draw", fastingStatus: "fasting", flag: "normal", id: "lab-result", labName: null,
    metricKey: "glucose", normalizedUnit: "mg/dL", normalizedValue: 87, observedAt: savedAt,
    parentResultStatus: "normal", referenceRange: null, rowSchema: "murph.browser-vault.lab-result-row.v1",
    sourceLabel: null, specimenKind: "serum", textValue: null, unit: "mg/dL", value: 87,
  }];
  shards = await splitBrowserVaultReplica(parseBrowserVaultReplica(replica));
  mocks.prisma.mockReturnValue({ $transaction: (callback: (tx: object) => unknown) => callback({}) });
  const result = await readMeasureInputs(await mocks.auth(), through, "glucose", request().signal);
  expect(result).toMatchObject({ input: { labs: [{ analyte: "glucose", value: 87 }] }, observed: true });
  expect(mocks.control).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    requestedShards: ["core", "labs"], signal: expect.any(AbortSignal),
  }));
  expect(mocks.control.mock.calls[0]?.[0]).not.toHaveProperty("requestedMetricBuckets");
});

it("uses local today across midnight and DST, retaining canonical daily dates", async () => {
  vi.setSystemTime(new Date("2026-11-05T02:00:00Z"));
  const body = await (await GET(request())).json();
  expect(body.window).toEqual({ from: yearFrom, through });
  expect(body.numbers.steps.daily).toHaveLength(9);
  shards = await splitBrowserVaultReplica({ ...fixture(), meals: { schemaVersion: 1, timeZone: "Asia/Tokyo", days: [] } });
  const east = await (await GET(request())).json();
  expect(east.window).toEqual({ from: "2025-11-06", through: "2026-11-05" });
  expect(east.numbers.steps.latest).toEqual({ date: "2026-11-04", value: 100, observedAt: "2026-11-04T12:00:00.000Z" });
});

it.each([
  ["07:00:00", "2026-11-03", 8000, 11],
  ["08:00:00", "2026-11-04", 7429, 12],
])("leaves unsettled steps out at %s local while keeping today's heart rate", async (time, settledThrough, current, days) => {
  vi.setSystemTime(new Date(`2026-11-05T${time}-05:00`));
  shards = await splitBrowserVaultReplica(fixture([
    ...[0, 1, 2, 3].map(offset => row("steps", addDaysToIsoDate("2026-08-08", offset), 6000, "count")),
    ...Array.from({ length: 7 }, (_, offset) => row("steps", addDaysToIsoDate("2026-10-28", offset), 8000, "count")),
    row("steps", "2026-11-04", 4000, "count"),
    row("steps", "2026-11-05", 1000, "count"),
    row("resting-heart-rate", "2026-11-05", 59, "bpm"),
  ]));
  const body = await (await GET(request())).json();
  expect(body.window).toEqual({ from: "2025-11-06", through: "2026-11-05" });
  expect(body.numbers.steps).toMatchObject({
    latest: { date: settledThrough, value: time === "07:00:00" ? 8000 : 4000 }, stale: false,
    comparison: {
      baseline: { from: "2026-08-08", through: "2026-08-14", value: 6000, days: 4 },
      current: { from: addDaysToIsoDate(settledThrough, -6), through: settledThrough, value: current, days: 7 },
      delta: current - 6000,
    },
  });
  expect(body.numbers.steps.daily).toHaveLength(days);
  expect(body.numbers.steps.daily.every((point: { date: string }) => point.date <= settledThrough)).toBe(true);
  expect(body.numbers.restingHeartRate.latest).toEqual({ date: "2026-11-05", value: 59, observedAt: "2026-11-05T12:00:00.000Z" });
  expect(body.numbers.restingHeartRate.daily).toEqual([{ date: "2026-11-05", value: 59 }]);
});

it.each(["age", "generation"])("returns saved stale data without refreshing (%s)", async cause => {
  if (cause === "age") vi.setSystemTime(new Date("2026-11-06T19:00:00Z"));
  else mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: { ...replicaRef, generation: 16 } });
  const body = await (await GET(request())).json();
  expect(body.freshness).toBe("stale");
  expect(body.numbers.restingHeartRate.latest.value).toBe(58);
});

it.each(["missing ref", "missing object", "empty session"])("returns the Journal-style empty response for legacy %s", async cause => {
  mocks.workspace.mockResolvedValue({ browserVaultReplicaRef: { ...replicaRef, generation: 17 }, version: "v1" });
  if (cause === "missing ref") mocks.workspace.mockResolvedValue(null);
  if (cause === "missing object") mocks.control.mockRejectedValue(new CloudflareHostedControlBrowserVaultReplicaNotFoundError());
  if (cause === "empty session") mocks.control.mockResolvedValue({ state: "empty" });
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ numbers: null, demographics: null, heightCm: null, weightKg: null, freshness: "stale" });
  expect(mocks.decode).not.toHaveBeenCalled();
  if (cause === "missing ref") expect(mocks.control).not.toHaveBeenCalled();
});

it("distinguishes no data from a missing metric bucket and hides decrypt error details", async () => {
  shards = await splitBrowserVaultReplica(fixture([]));
  expect((await (await GET(request())).json()).numbers).toEqual({ restingHeartRate: null, sleep: null, steps: null, vo2Max: null });
  const bucket = await getBrowserVaultMetricBucketId("estimated-vo2-max");
  const { [bucket]: omitted, ...remaining } = shards.metricBuckets;
  expect(omitted).toBeDefined();
  mocks.decode.mockImplementationOnce(() => ({
    client: createBrowserVaultRouteQueryClient({ ...shards, metricBuckets: remaining }, ["core", "metricsIndex"], [bucket]),
  }));
  expect(await (await GET(request())).json()).toMatchObject({ error: { code: "NUMBERS_PROJECTION_UNAVAILABLE", retryable: true } });
  mocks.decode.mockRejectedValueOnce(new Error("synthetic private ciphertext locator"));
  const failed = await GET(request());
  expect(failed.status).toBe(503);
  expect(await failed.text()).not.toContain("ciphertext locator");
});

it("logs which saved-replica stage failed without its private text", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    mocks.decode.mockRejectedValueOnce(new Error("synthetic private ciphertext locator"));
    mocks.decode.mockResolvedValueOnce({ client: { replica: {} } });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await GET(request());
      expect(response.status).toBe(503);
      expect(await response.text()).not.toMatch(/replica_metrics_missing|ciphertext locator/);
    }
    delete shards.core.meals;
    expect((await GET(request())).status).toBe(503);
    const failures = logged.mock.calls.filter(([message]) => message === "Hosted onboarding route failed.");
    expect(failures.map(([, details]) => (details as { errorCauseMessage?: string }).errorCauseMessage))
      .toEqual(["Error", "replica_metrics_missing", "replica_timezone_missing"]);
    expect(JSON.stringify(logged.mock.calls)).not.toContain("ciphertext locator");
  } finally {
    logged.mockRestore();
  }
});

it("fails closed without canonical timezone metadata", async () => {
  delete shards.core.meals;
  const response = await GET(request());
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { code: "NUMBERS_PROJECTION_UNAVAILABLE" } });
});

it.each(["?memberId=another-member", "?from=2026-01-01", "?limit=7", "?refresh=1", "?x=&x=2"])("rejects undocumented parameters %s before saved-data I/O", async query => {
  const response = await GET(request(query));
  expect(response.status).toBe(400);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toMatchObject({ error: { code: "NUMBERS_INVALID_REQUEST" } });
  expect(mocks.workspace).not.toHaveBeenCalled();
});

it("requires bearer access and consent before reading the replica", async () => {
  mocks.auth.mockRejectedValueOnce(hostedOnboardingError({ code: "UNAUTHORIZED", httpStatus: 401, message: "Sign in required." }));
  expect((await GET(request())).status).toBe(401);
  expect(mocks.authority).not.toHaveBeenCalled();
  mocks.authority.mockRejectedValueOnce(hostedOnboardingError({ code: "HOSTED_CONSENT_REQUIRED", httpStatus: 403, message: "Consent required." }));
  expect((await GET(request())).status).toBe(403);
  expect(mocks.workspace).not.toHaveBeenCalled();
  expect(mocks.decode).not.toHaveBeenCalled();
});

it.each(["session", "access", "consent"])("withholds numbers when %s is lost after decryption", async kind => {
  const httpStatus = kind === "session" ? 401 : 403;
  const error = hostedOnboardingError({ code: "ACCESS_DENIED", httpStatus, message: "Access denied." });
  if (kind === "session") mocks.current.mockRejectedValue(error);
  else mocks.authority.mockResolvedValueOnce(undefined).mockRejectedValueOnce(error);
  const response = await GET(request());
  expect(mocks.decode).toHaveBeenCalledOnce();
  expect(response.status).toBe(httpStatus);
  expect(await response.text()).not.toContain("numbers");
});

it("requires distinct covered dates, ignores summary/comparator rows, and keeps one latest value per date", async () => {
  shards = await splitBrowserVaultReplica(fixture([
    ...[0, 1, 2].flatMap(offset => [
      row("steps", addDaysToIsoDate(from, offset), 100, "count"),
      row("steps", addDaysToIsoDate(stepsThrough, -offset), 200, "count"),
    ]),
    row("steps", stepsThrough, 300, "count", { observedAt: `${stepsThrough}T13:00:00Z`, sourceLabel: "WHOOP" }),
    row("steps", addDaysToIsoDate(from, 3), 900, "count", { statistic: "mean" }),
    row("steps", addDaysToIsoDate(stepsThrough, -3), 900, "count", { comparator: ">" }),
    row("steps", stepsThrough, 999, "count", { grain: "week" }),
    row("estimated-vo2-max", from, 40, "mL/kg/min"),
    row("estimated-vo2-max", through, 45, "mL/kg/min", { sourceLabel: null }),
  ]));
  const body = await (await GET(request())).json();
  expect(body.numbers.steps.daily).toHaveLength(6);
  expect(body.numbers.steps.latest).toEqual({ date: stepsThrough, value: 300, observedAt: `${stepsThrough}T13:00:00Z` });
  expect(body.numbers.steps.source).toBe("WHOOP");
  expect(body.numbers.vo2Max.source).toBeNull();
  expect(body.numbers.steps.comparison).toBeNull();
  expect(body.numbers.vo2Max.comparison).toBeNull();
  expect(body.numbers.sleep).toBeNull();
});

it("leaves out zero-step days so they do not drag the average, and keeps a day's other count", async () => {
  const whoop = { sourceLabel: "WHOOP" };
  shards = await splitBrowserVaultReplica(fixture([
    ...[0, 1, 2, 3].flatMap(offset => [
      row("steps", addDaysToIsoDate(from, offset), 6000, "count"),
      row("steps", addDaysToIsoDate(stepsThrough, -offset), 12000, "count", whoop),
    ]),
    // Days the strap counted nothing, including the latest settled day.
    row("steps", addDaysToIsoDate(stepsThrough, -4), 0, "count", whoop),
    row("steps", addDaysToIsoDate(stepsThrough, -5), 0, "count", whoop),
    // A zero from the day's top source must not erase another source's count.
    row("steps", addDaysToIsoDate(stepsThrough, -6), 9000, "count", { observedAt: `${addDaysToIsoDate(stepsThrough, -6)}T10:00:00.000Z` }),
    row("steps", addDaysToIsoDate(stepsThrough, -6), 0, "count", { ...whoop, id: "metric-row:zero", observedAt: `${addDaysToIsoDate(stepsThrough, -6)}T13:00:00.000Z` }),
  ]));
  const body = await (await GET(request())).json();
  const days = body.numbers.steps.daily as { date: string; value: number }[];
  expect(days.some(day => day.value === 0)).toBe(false);
  expect(days.find(day => day.date === addDaysToIsoDate(stepsThrough, -6))?.value).toBe(9000);
  expect(days).toHaveLength(9);
  expect(body.numbers.steps.comparison.current).toMatchObject({ value: 11400, days: 5 });
});

it("keeps a day's summary over a later raw reading, and raw readings on days without one", async () => {
  const raw = { sourceFamily: "event", sourceKind: "observation" };
  shards = await splitBrowserVaultReplica(fixture([
    row("total-sleep-minutes", from, 400, "minutes", raw),
    row("total-sleep-minutes", through, 480, "minutes", { observedAt: `${through}T00:00:00.000Z`, sourceKind: "sleep-summary" }),
    row("total-sleep-minutes", through, 90, "minutes", { ...raw, id: "metric-row:raw", observedAt: `${through}T13:00:00.000Z` }),
  ]));
  const body = await (await GET(request())).json();
  expect(body.numbers.sleep.daily).toEqual([{ date: from, value: 400 }, { date: through, value: 480 }]);
  expect(body.numbers.sleep.latest).toEqual({ date: through, value: 480, observedAt: `${through}T00:00:00.000Z` });
});

it("uses catalog stale thresholds and returns null for data older than a year or in unsupported units", async () => {
  shards = await splitBrowserVaultReplica(fixture([
    row("resting-heart-rate", addDaysToIsoDate(through, -15), 60, "bpm"),
    row("total-sleep-minutes", addDaysToIsoDate(through, -14), 420, "minutes"),
    row("steps", addDaysToIsoDate(through, -365), 8000, "count"),
    row("steps", stepsThrough, 8000, "km"),
    row("estimated-vo2-max", addDaysToIsoDate(through, -45), 45, "mL/kg/min"),
  ]));
  const body = await (await GET(request())).json();
  expect(body.numbers.restingHeartRate.stale).toBe(true);
  expect(body.numbers.sleep.stale).toBe(false);
  expect(body.numbers.vo2Max.stale).toBe(false);
  expect(body.numbers.steps).toBeNull();
  vi.setSystemTime(new Date("2026-11-05T19:00:00Z"));
  expect((await (await GET(request())).json()).numbers.vo2Max.stale).toBe(true);
});


it("returns only resolved fields without the memory revision or DOB", async () => {
  const body = await (await GET(request())).json();
  expect(body.demographics).toEqual({ birthYear: 1986, birthYearPrecision: "exact", biologicalSex: "female", status: "resolved" });
  expect(JSON.stringify(body)).not.toContain("revision");
});

it("distinguishes legacy absence, known-null and unresolved fields", async () => {
  const replica = fixture();
  replica.generation = 17;
  delete replica.demographics;
  shards = await splitBrowserVaultReplica(parseBrowserVaultReplica(replica));
  expect((await (await GET(request())).json()).demographics).toBeNull();
  for (const status of ["resolved", "unresolved"] as const) {
    replica.generation = 18;
    replica.demographics = { birthYear: null, birthYearPrecision: null, biologicalSex: null, status, revision: "e".repeat(64) };
    shards = await splitBrowserVaultReplica(parseBrowserVaultReplica(replica));
    expect((await (await GET(request())).json()).demographics).toEqual({ birthYear: null, birthYearPrecision: null, biologicalSex: null, status });
  }
  // Memory the runtime couldn't read: the numbers still come back, with
  // demographics unknown so the app falls back to the phone.
  delete replica.demographics;
  shards = await splitBrowserVaultReplica(parseBrowserVaultReplica(replica));
  const unknown = await GET(request());
  expect(unknown.status).toBe(200);
  const body = await unknown.json();
  expect(body.demographics).toBeNull();
  expect(body.numbers).not.toBeNull();
});


it.each(["missing object", "empty session"])("keeps the empty answer for a current %s, demographics unknown", async cause => {
  if (cause === "missing object") mocks.control.mockRejectedValue(new CloudflareHostedControlBrowserVaultReplicaNotFoundError());
  else mocks.control.mockResolvedValue({ state: "empty" });
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ numbers: null, demographics: null, freshness: "stale" });
});


it("does not expose the core display name in Numbers", async () => {
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(await response.text()).not.toMatch(/displayName|Ava/u);
});

function heightPoint(sourceLabel: string, date: string, value: number, unit = "cm", metricKey = "body-height"): MetricPoint {
  const { canonicalValue, canonicalUnit } = normalizeMetricValue({ metricKey, value, unit });
  return {
    schemaVersion: "murph.metric-point.v1", id: `${metricKey}:${sourceLabel}:${date}`,
    metricKey, biomarkerKey: null, value, unit,
    canonicalValue, canonicalUnit, comparator: null, confidence: "high", context: {},
    effectiveDate: date, observedAt: `${date}T12:00:00.000Z`, recordedAt: null, reportedAt: null,
    grain: "day", statistic: "value", textValue: null,
    source: { family: "event", kind: "measurement", path: "ledger/events/synthetic.jsonl", recordId: "synthetic-height", resultIndex: null },
    provenance: { dataOrigin: null, externalRef: null, labName: null, provider: null, rawRefs: [], sourceLabel },
  };
}

async function withHeightPoints(points: MetricPoint[]) {
  shards = await splitBrowserVaultReplica({
    ...fixture(),
    metricSelectionRows: createBrowserVaultMetricSelectionRows({ generatedAt: savedAt, metricPoints: points }),
  });
}

function weightPoint(sourceLabel: string, date: string, value: number, unit = "kg"): MetricPoint {
  return heightPoint(sourceLabel, date, value, unit, "body-weight");
}

it.each([0, 46, 366, 3000])("the body reader serves the same selections at %i days old", async age => {
  const date = addDaysToIsoDate(through, -age);
  await withHeightPoints([heightPoint("Manual", date, 170.4), weightPoint("Manual", date, 81.6)]);
  expect(await readSavedCompanionBody("member-ava", request().signal))
    .toEqual({ heightCm: 170.4, weightKg: 81.6 });
  expect(mocks.authority).toHaveBeenCalledTimes(2);
  expect(mocks.authority).toHaveBeenCalledWith({ memberId: "member-ava", prisma: {} });
  expect(mocks.control).toHaveBeenCalledTimes(1);
});

it.each(["absent height and weight", "absent replica"])("the body reader returns nulls for %s", async cause => {
  if (cause === "absent replica") mocks.workspace.mockResolvedValue(null);
  expect(await readSavedCompanionBody("member-ava", request().signal)).toEqual({ heightCm: null, weightKg: null });
});

it.each(["before read", "after read"])("the body reader enforces health authority %s", async phase => {
  const denied = hostedOnboardingError({ code: "HOSTED_CONSENT_REQUIRED", httpStatus: 403, message: "Permission required." });
  if (phase === "after read") mocks.authority.mockResolvedValueOnce(undefined);
  mocks.authority.mockRejectedValueOnce(denied);
  await expect(readSavedCompanionBody("member-ava", request().signal)).rejects.toBe(denied);
  expect(mocks.control).toHaveBeenCalledTimes(phase === "before read" ? 0 : 1);
});

it.each(["Manual", "WHOOP", "Junction", "Clinical record"])("serves the newest valid height from %s in cm without another bucket", async source => {
  await withHeightPoints([
    heightPoint(source, through, 67, "in"),
    heightPoint(source === "Manual" ? "WHOOP" : "Manual", addDaysToIsoDate(through, -1), 168),
    heightPoint("Invalid unit", through, 80, "kg"),
  ]);
  // Height belongs to measurements even when memory demographics are unknown.
  delete shards.core.demographics;
  const response = await GET(request());
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.heightCm).toBe(170.18);
  expect(body.demographics).toBeNull();
  const buckets = [...new Set(await Promise.all([
    "resting-heart-rate", "total-sleep-minutes", "steps", "estimated-vo2-max",
  ].map(getBrowserVaultMetricBucketId)))].sort();
  expect(mocks.control).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestedMetricBuckets: buckets }));
  expect(Object.keys(body.numbers)).toEqual(["restingHeartRate", "sleep", "steps", "vo2Max"]);
  expect(body).not.toHaveProperty("metricSelectionRows");
});

it("serves the newest valid weight in kg beside height", async () => {
  await withHeightPoints([
    weightPoint("Manual", through, 180, "lb"),
    weightPoint("WHOOP", addDaysToIsoDate(through, -1), 79),
    weightPoint("Invalid unit", through, 80, "cm"),
  ]);
  const body = await (await GET(request())).json();
  expect(body.weightKg).toBeCloseTo(81.6466, 4);
  expect(body.heightCm).toBeNull();
  await withHeightPoints([weightPoint("Manual", addDaysToIsoDate(through, -46), 80), heightPoint("Manual", through, 170)]);
  expect(await (await GET(request())).json()).toMatchObject({ heightCm: 170, weightKg: 80 });
});

it("keeps canonical same-date source precedence and latest observation within a source", async () => {
  const clinical = heightPoint("Clinical record", through, 171);
  clinical.source = { ...clinical.source, kind: "test-result" };
  const newer = { ...heightPoint("Clinical record", through, 172), source: clinical.source,
    id: "height:newer", observedAt: `${through}T13:00:00.000Z` };
  await withHeightPoints([newer, heightPoint("Manual", through, 170), clinical]);
  expect((await (await GET(request())).json()).heightCm).toBe(172);
});

it.each([
  ["no height", [], null],
  ["unusable height", [heightPoint("Manual", through, 80, "kg")], null],
  ["366 days old", [heightPoint("Manual", addDaysToIsoDate(through, -366), 170)], 170],
  ["eight years old", [heightPoint("Manual", addDaysToIsoDate(through, -3000), 170)], 170],
] as const)("handles %s: a height stands until replaced", async (_label, points, expected) => {
  await withHeightPoints([...points]);
  expect((await (await GET(request())).json()).heightCm).toBe(expected);
});

it("never exposes height or weight after health authority is revoked during decryption", async () => {
  await withHeightPoints([heightPoint("Manual", through, 170), weightPoint("Manual", through, 81.6)]);
  mocks.authority.mockResolvedValueOnce(undefined).mockRejectedValueOnce(hostedOnboardingError({
    code: "ACCESS_DENIED", httpStatus: 403, message: "Access denied.",
  }));
  const response = await GET(request());
  expect(response.status).toBe(403);
  expect(await response.text()).not.toMatch(/heightCm|weightKg|170|81\.6/u);
});


it.each(["app", "chat", "device"] as const)("reports the canonical provenance for a real %s measurement", async source => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { addMeasurement, initializeVault } = await import("@murphai/core");
  const { readVault, listMetricPoints } = await import("@murphai/query");
  const { createBrowserVaultReplica } = await import("@murphai/query/browser");
  const vaultRoot = await mkdtemp(join(tmpdir(), "numbers-provenance-"));
  const observedAt = `${through}T15:10:00.000Z`;
  try {
    await initializeVault({ vaultRoot, timezone: "America/New_York" });
    const draft = { occurredAt: observedAt, source: source === "device" ? "device" as const : "manual" as const,
      title: "VO2 max", measurements: [{ metric: "estimated-vo2-max", value: 42.5, unit: "ml/kg/min" }] };
    await addMeasurement(source === "app"
      ? { vaultRoot, onExisting: "keep", draft: { ...draft, id: "evt_01JSHY3D0V5A8XJQF8M0Q0Q0A4" } }
      : { vaultRoot, draft });
    const replica = await createBrowserVaultReplica({ vault: await readVault(vaultRoot),
      metricPoints: await listMetricPoints(vaultRoot, { metricKey: "estimated-vo2-max", limit: null }),
      generatedAt: savedAt, sourceBundleHash: "f".repeat(64) });
    shards = await splitBrowserVaultReplica(replica);
    const body = await (await GET(request())).json();
    expect(body.numbers.vo2Max).toMatchObject({ reported: source !== "device",
      latest: { date: through, value: 42.5, observedAt } });
  } finally { await rm(vaultRoot, { recursive: true, force: true }); }
});

it.each([
  { reverseIds: false, reverseInput: false }, { reverseIds: true, reverseInput: false },
  { reverseIds: false, reverseInput: true }, { reverseIds: true, reverseInput: true },
])("selects the newest real same-day reading regardless of ID and input order %j", async ({ reverseIds, reverseInput }) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { addMeasurement, initializeVault } = await import("@murphai/core");
  const { readVault, listMetricPoints } = await import("@murphai/query");
  const { createBrowserVaultReplica } = await import("@murphai/query/browser");
  const vaultRoot = await mkdtemp(join(tmpdir(), "numbers-order-"));
  const ids = ["evt_01JSHY3D0V5A8XJQF8M0Q0Q0A4", "evt_01JSHY3D0V5A8XJQF8M0Q0Q0A5"];
  if (reverseIds) ids.reverse();
  const readings = [
    { id: ids[0]!, occurredAt: `${through}T12:00:00.000Z`, value: 42.5 },
    { id: ids[1]!, occurredAt: `${through}T15:00:00.000Z`, value: 47.5 },
  ];
  if (reverseInput) readings.reverse();
  try {
    await initializeVault({ vaultRoot, timezone: "America/New_York" });
    for (const { id, occurredAt, value } of readings) {
      await addMeasurement({ vaultRoot, onExisting: "keep", draft: { id, occurredAt, source: "manual", title: "VO2 max",
        measurements: [{ metric: "estimated-vo2-max", value, unit: "ml/kg/min" }] } });
    }
    const points = await listMetricPoints(vaultRoot, { metricKey: "estimated-vo2-max", limit: null });
    if (reverseInput) points.reverse();
    shards = await splitBrowserVaultReplica(await createBrowserVaultReplica({ vault: await readVault(vaultRoot),
      metricPoints: points, generatedAt: savedAt, sourceBundleHash: "f".repeat(64) }));
    const body = await (await GET(request())).json();
    expect(body.numbers.vo2Max).toMatchObject({ reported: true,
      latest: { date: through, value: 47.5, observedAt: `${through}T15:00:00.000Z` },
      daily: [{ date: through, value: 47.5 }],
    });
  } finally { await rm(vaultRoot, { recursive: true, force: true }); }
});


it.each(["WHOOP", "Apple Watch"])("keeps every saved RHR date when Apple Health reports a newer day than %s", async source => {
  const wearableDates = [from, addDaysToIsoDate(through, -2), addDaysToIsoDate(through, -1)];
  shards = await splitBrowserVaultReplica(fixture([
    ...wearableDates.map(date => row("resting-heart-rate", date, 54, "bpm", { sourceLabel: source })),
    row("resting-heart-rate", addDaysToIsoDate(through, -3), 62, "bpm", { sourceLabel: "apple-health-kit" }),
    row("resting-heart-rate", through, 63, "bpm", { sourceLabel: "apple-health-kit" }),
  ]));
  const body = await (await GET(request())).json();
  expect(body.numbers.restingHeartRate).toMatchObject({ source: "apple-health-kit", stale: false,
    latest: { date: through, value: 63 },
    daily: [
      { date: from, value: 54 },
      { date: addDaysToIsoDate(through, -3), value: 62 },
      ...wearableDates.slice(1).map(date => ({ date, value: 54 })),
      { date: through, value: 63 },
    ],
  });
});

it.each(["apple-health-kit", "Google Health", null])("keeps %s RHR when no recent wearable reports it", async sourceLabel => {
  shards = await splitBrowserVaultReplica(fixture([
    row("resting-heart-rate", addDaysToIsoDate(through, -15), 54, "bpm", { sourceLabel: "WHOOP" }),
    row("resting-heart-rate", through, 63, "bpm", { sourceLabel }),
  ]));
  const body = await (await GET(request())).json();
  expect(body.numbers.restingHeartRate).toMatchObject({ source: sourceLabel, latest: { date: through, value: 63 } });
});


it("preserves an explicit latest manual RHR reading beside a recent wearable", async () => {
  shards = await splitBrowserVaultReplica(fixture([
    row("resting-heart-rate", addDaysToIsoDate(through, -1), 54, "bpm", { sourceLabel: "WHOOP" }),
    row("resting-heart-rate", through, 63, "bpm", { sourceLabel: "Manual", sourceKind: "measurement" }),
  ]));
  const body = await (await GET(request())).json();
  expect(body.numbers.restingHeartRate).toMatchObject({ source: "Manual", reported: true,
    latest: { date: through, value: 63 } });
});


it("keeps older devices, manual and unknown-source dates in RHR history and comparisons", async () => {
  const baseline = [0, 1, 2, 3].map(offset => ({ date: addDaysToIsoDate(from, offset), value: 60 }));
  const sources = ["Manual", "Google Health", null, "WHOOP"];
  const current = [0, 1, 2, 3].map(offset => ({ date: addDaysToIsoDate(through, offset - 3), value: 55 + offset * 2 }));
  shards = await splitBrowserVaultReplica(fixture([
    ...baseline.map(point => row("resting-heart-rate", point.date, point.value, "bpm", { sourceLabel: "Garmin" })),
    ...current.map((point, index) => row("resting-heart-rate", point.date, point.value, "bpm", {
      sourceLabel: sources[index], sourceKind: index === 0 ? "measurement" : "wearable-summary",
    })),
  ]));
  const body = await (await GET(request())).json();
  expect(body.numbers.restingHeartRate).toMatchObject({
    source: "WHOOP", reported: false, stale: false,
    latest: { date: through, value: 61 }, daily: [...baseline, ...current],
    comparison: { baseline: { value: 60, days: 4 }, current: { value: 58, days: 4 }, delta: -2 },
  });
});

it("shares canonical raw days below display rounding, including source and settled steps", async () => {
  const raw = await readCompanionHealthSeries(await mocks.auth(), new AbortController().signal);
  expect(raw?.numbers.restingHeartRate?.latest).toMatchObject({ value: 58.2, source: "Garmin" });
  expect(raw?.numbers.sleep?.unit).toBe("minutes");
  expect(raw?.numbers.sleep?.daily.find(point => point.date === from)?.value).toBe(420);
  expect(raw?.numbers.sleep?.latest.value).toBe(450.4);
  expect(raw?.numbers.steps?.latest).toMatchObject({ date: stepsThrough, value: 8000.2 });
  expect(raw?.numbers.steps?.daily.some(point => point.date === through)).toBe(false);
  expect(mocks.authority).toHaveBeenCalledTimes(2);
  expect(mocks.current).toHaveBeenCalledTimes(1);
});

it.each([
  { metrics: ["steps"] as const, keys: ["steps"] },
  { metrics: ["sleep"] as const, keys: ["total-sleep-minutes"] },
  { metrics: ["restingHeartRate", "steps", "sleep"] as const, keys: ["resting-heart-rate", "steps", "total-sleep-minutes"] },
])("transports and extracts only the requested $metrics with the admitted replica", async ({ metrics, keys }) => {
  const loaded = mocks.decode.getMockImplementation()!;
  const series = vi.fn(), height = vi.fn();
  mocks.decode.mockImplementation(async input => {
    const result = await loaded(input);
    series.mockImplementation(result.client.metrics.series.bind(result.client.metrics));
    return { client: { ...result.client, metrics: { series }, metricSelections: { get: height } } };
  });
  const snapshot = await readCompanionHealthSeries(await mocks.auth(), request().signal, metrics,
    { browserVaultReplicaRef: replicaRef, version: "7" });
  const requestedMetricBuckets = [...new Set(await Promise.all(keys.map(getBrowserVaultMetricBucketId)))].sort();
  expect(mocks.control).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestedMetricBuckets, replicaRef }));
  expect(mocks.decode).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ session: expect.objectContaining({ workspaceVersion: "7" }) }));
  expect(series.mock.calls.map(([query]) => query.metricKey)).toEqual(keys);
  expect(height).not.toHaveBeenCalled();
  expect(snapshot?.numbers[metrics[0]]?.daily.length).toBeGreaterThan(0);
  expect(mocks.workspace).not.toHaveBeenCalled();
  expect(mocks.current).toHaveBeenCalledOnce();
  expect(mocks.authority).toHaveBeenCalledTimes(2);
});

it("keeps the latest eligible Steps and Sleep when newer values exceed daily bounds", async () => {
  shards = await splitBrowserVaultReplica(fixture([
    row("steps", from, 5400, "count"), row("steps", stepsThrough, -12, "count"),
    row("total-sleep-minutes", from, 410, "minutes"), row("total-sleep-minutes", through, 1700, "minutes"),
  ]));
  const { numbers } = await (await GET(request())).json();
  expect(numbers.steps.daily).toEqual([{ date: from, value: 5400 }]);
  expect(numbers.sleep.daily).toEqual([{ date: from, value: 410 }]);
  expect(numbers.steps.latest.date).toBe(from);
  expect(numbers.sleep.latest.date).toBe(from);
});

it("excludes explicit naps from overnight sleep history", async () => {
  shards = await splitBrowserVaultReplica(fixture([
    row("total-sleep-minutes", from, 438, "minutes"),
    row("total-sleep-minutes", through, 28, "minutes", { context: { sleepType: "nap" } }),
  ]));
  const body = await (await GET(request())).json();
  expect(body.numbers.sleep.daily).toEqual([{ date: from, value: 438 }]);
});

it("reuses an exact Progress replica for covered pills after checking the caller's current authority", async () => {
  const auth = await mocks.auth();
  const counts = { replicaCacheHits: 0 };
  const read = (ids: ("steps" | "sleep")[]) => readProgressHealthSeries(auth, request().signal, ids, { counts });
  const both = await read(["steps", "sleep"]);
  expect(both?.numbers.sleep).toBeTruthy();
  vi.clearAllMocks();
  const steps = await read(["steps"]);
  expect(steps?.numbers.steps).toEqual(both?.numbers.steps);
  expect(steps?.numbers.sleep).toBeNull();
  expect(counts.replicaCacheHits).toBe(1);
  expect(mocks.control).not.toHaveBeenCalled();
  expect(mocks.workspace).toHaveBeenCalledOnce();
  expect(mocks.current).toHaveBeenCalledOnce();
  expect(mocks.authority).toHaveBeenCalledTimes(2);
  const denied = hostedOnboardingError({ code: "CONSENT_REQUIRED", httpStatus: 403, message: "Consent required." });
  mocks.authority.mockResolvedValueOnce(undefined).mockRejectedValueOnce(denied);
  await expect(read(["steps"])).rejects.toBe(denied);
  mocks.current.mockRejectedValueOnce(denied);
  await expect(read(["steps"])).rejects.toBe(denied);
  expect(mocks.control).not.toHaveBeenCalled();
  mocks.workspace.mockResolvedValueOnce(null);
  expect(await read(["steps"])).toBeNull();
  mocks.workspace.mockResolvedValueOnce({ browserVaultReplicaRef: { ...replicaRef, sourceBundleHash: "f".repeat(64) } });
  await read(["steps"]);
  expect(mocks.control).toHaveBeenCalledOnce();
  await readProgressHealthSeries({ ...auth, member: { ...auth.member, id: "second-viewer" } }, request().signal, ["steps"]);
  expect(mocks.control).toHaveBeenCalledTimes(2);
});

it("reloads uncovered metrics and recomputes the settled day across its cutoff", async () => {
  const auth = { ...await mocks.auth(), member: { id: "settled-day-viewer" } };
  const read = (id: "steps" | "sleep") => readProgressHealthSeries(auth, request().signal, [id]);
  vi.setSystemTime(new Date("2026-11-05T07:59:55-05:00"));
  const first = await read("steps");
  await read("sleep");
  expect(mocks.decode).toHaveBeenCalledTimes(2);
  vi.setSystemTime(new Date("2026-11-05T08:00:01-05:00"));
  const later = await read("steps");
  expect(mocks.decode).toHaveBeenCalledTimes(3);
  expect(later?.stepsWindow.through).not.toBe(first?.stepsWindow.through);
});

it("expires successful reads and retries a failed refill", async () => {
  vi.useRealTimers();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(savedAt));
  const auth = { ...await mocks.auth(), member: { id: "short-retention-viewer" } };
  const read = () => readProgressHealthSeries(auth, request().signal, ["steps"]);
  expect(await read()).toBeTruthy();
  vi.advanceTimersByTime(60_001);
  mocks.control.mockRejectedValueOnce(new Error("Unavailable"));
  await expect(read()).rejects.toMatchObject({ code: "NUMBERS_PROJECTION_UNAVAILABLE" });
  expect(await read()).toBeTruthy();
  expect(mocks.control).toHaveBeenCalledTimes(3);
});

it("overlays pending demographics and body/VO2 measurements on owner About You reads while keeping Progress strictly published", async () => {
  const auth = { ...await mocks.auth(), member: { id: "overlay-member" } };
  mocks.auth.mockResolvedValue(auth);
  mocks.pending.mockResolvedValue({
    maxPendingSeq: "12",
    quizAnswers: [],
    demographics: [{
      id: "d1", laneSeq: "10", requestedAt: savedAt, applied: false, patch: { biologicalSex: "male" },
    }],
    measurements: [
      { id: "m1", laneSeq: "11", requestedAt: savedAt, metric: "body-height", value: 181 },
      { id: "m2", laneSeq: "12", requestedAt: savedAt, metric: "body-weight", value: 76.5 },
    ],
    deletedMealIds: [],
    foodWeeks: [],
    combines: [],
    hasSettledDemographics: false,
  });

  const body = await (await GET(request())).json();
  expect(body.demographics).toEqual({
    birthYear: 1986, birthYearPrecision: "exact", biologicalSex: "male", status: "resolved",
  });
  expect(body.heightCm).toBe(181);
  expect(body.weightKg).toBe(76.5);

  // Authority loss after pending mailbox decryption must still reject the read.
  mocks.pending.mockImplementationOnce(async () => {
    mocks.current.mockRejectedValueOnce(hostedOnboardingError({
      code: "NATIVE_AUTH_INVALID", httpStatus: 401, message: "Session unavailable.",
    }));
    return {
      maxPendingSeq: "0", quizAnswers: [], demographics: [], measurements: [],
      deletedMealIds: [], foodWeeks: [], combines: [], hasSettledDemographics: false,
    };
  });
  expect((await GET(request())).status).toBe(401);

  // Shared Progress reads never apply speculative owner overlays.
  const progress = await readProgressHealthSeries(auth, request().signal, ["steps"]);
  expect(progress?.demographics).toEqual({
    birthYear: 1986, birthYearPrecision: "exact", biologicalSex: "female", status: "resolved",
  });
});

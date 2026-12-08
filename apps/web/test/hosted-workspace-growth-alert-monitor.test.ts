import type { HostedLinqAlert, Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(), configured: vi.fn(), upsert: vi.fn(), updateMany: vi.fn(),
}));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: () => ({
  hostedLinqAlert: { upsert: mocks.upsert, updateMany: mocks.updateMany },
}) }));
vi.mock("@/src/lib/hosted-runtime-log/database", () => ({
  getHostedRuntimeLogPool: () => ({ query: mocks.query }),
  isHostedRuntimeLogDatabaseConfigured: mocks.configured,
}));

import {
  HOSTED_WORKSPACE_GROWTH_DAILY_BYTES_THRESHOLD,
  HOSTED_WORKSPACE_GROWTH_LOOKBACK_MS,
  runHostedWorkspaceGrowthAlertMonitor,
} from "@/src/lib/hosted-runtime-log/workspace-growth-alert-monitor";

const now = new Date("2026-12-08T16:00:00Z");
const env = {
  HOSTED_LINQ_ALERT_EMAIL_FROM: "Alerts <alerts@example.test>",
  HOSTED_LINQ_ALERT_EMAILS: "operator@example.test",
  HOSTED_RUNTIME_LATENCY_ALERT_TIME_ZONE: "UTC", RESEND_API_KEY: "re_test",
};
let state: HostedLinqAlert | null;
const sendAlert = vi.fn(async () => ({ providerMessageId: "synthetic-message" }));

beforeEach(() => {
  vi.clearAllMocks();
  state = null;
  mocks.configured.mockReturnValue(true);
  mocks.query.mockResolvedValue({ rows: [] });
  mocks.upsert.mockImplementation(async ({ create }: { create: HostedLinqAlert }) => {
    state ??= { ...create, attemptCount: 0, lastAttemptedAt: null, sentAt: null,
      updatedAt: now, createdAt: now };
    return { ...state };
  });
  mocks.updateMany.mockImplementation(async ({ data }: { data: Omit<Partial<HostedLinqAlert>, "attemptCount"> & {
    attemptCount?: { increment: number };
  } }) => {
    if (!state) throw new Error("Missing synthetic alert state");
    const { attemptCount, ...fields } = data;
    state = { ...state, ...fields,
      attemptCount: state.attemptCount + (attemptCount?.increment ?? 0) };
    return { count: 1 };
  });
});

const classes = (raw: number, rawFiles: number) => [
  `class=raw,files=${rawFiles},inlineBytes=${raw},externalBytes=0,externalCount=0`,
  "class=runtime-other,files=40,inlineBytes=5000000,externalBytes=0,externalCount=0",
];

function growthRow(overrides: Record<string, unknown> = {}) {
  return { rows: [{ subjectPrefix: "abcdef01", startBytes: "100000000", middleBytes: "130000000",
    endBytes: "162000000", startFiles: "1000", endFiles: "1640",
    startClasses: classes(90_000_000, 900), endClasses: classes(150_000_000, 1500),
    growingSubjectCount: "1", ...overrides }] };
}

describe("workspace growth incident monitor", () => {
  it("stays healthy and reads the two complete UTC days when no workspace grows on both", async () => {
    expect(await runHostedWorkspaceGrowthAlertMonitor({ now, env, sendAlert }))
      .toMatchObject({ configured: true, outcome: "healthy", health: { anomalous: false } });
    expect(sendAlert).not.toHaveBeenCalled();
    expect(mocks.query).toHaveBeenCalledOnce();
    const dayStart = new Date("2026-12-06T00:00:00Z");
    expect(mocks.query.mock.calls[0]?.[1]).toEqual([
      new Date(+dayStart - HOSTED_WORKSPACE_GROWTH_LOOKBACK_MS), dayStart,
      new Date("2026-12-07T00:00:00Z"), new Date("2026-12-08T00:00:00Z"),
      HOSTED_WORKSPACE_GROWTH_DAILY_BYTES_THRESHOLD, 10,
    ]);
  });

  it("emails daily growth, the monthly rate and the fastest-growing class", async () => {
    mocks.query.mockResolvedValue(growthRow());
    const result = await runHostedWorkspaceGrowthAlertMonitor({ now, env, sendAlert });
    expect(result.outcome).toBe("alert_sent");
    expect(sendAlert).toHaveBeenCalledWith(expect.objectContaining({
      subject: "Member workspace growing too fast",
      text: expect.stringContaining("One member's workspace grew 32.0 MB yesterday and 30.0 MB the day before (UTC days), and was 162.0 MB at midnight UTC. At this rate it adds about 0.9 GB a month"),
      idempotencyKey: expect.stringMatching(/^murph\/workspace-growth\/.+\/alert$/u),
    }));
    const details = state?.detailsJson as Prisma.JsonObject;
    expect(details.message).toContain(
      "abcdef01: 162.0 MB; yesterday +32.0 MB, day before +30.0 MB; +640 files over two days; most growth in raw (+60.0 MB, +600 files).",
    );
    expect(JSON.stringify(details)).not.toMatch(/userId|memberId|@|phone|subjectKey/iu);
    expect(state?.status).toBe("growth_alerting");
  });

  it("keeps unknown class labels and malformed summaries out of the email", async () => {
    mocks.query.mockResolvedValue(growthRow({
      endClasses: ["class=private-name,files=9,inlineBytes=900000000,externalBytes=0,externalCount=0"],
      startClasses: [],
    }));
    await runHostedWorkspaceGrowthAlertMonitor({ now, env, sendAlert });
    expect(sendAlert).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringContaining("most growth in unknown (+900.0 MB, +9 files)."),
    }));
    expect(sendAlert).not.toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("private-name") }));

    vi.clearAllMocks();
    state = null;
    mocks.query.mockResolvedValue(growthRow({ endClasses: ["class=raw;rm -rf"], startClasses: null }));
    await runHostedWorkspaceGrowthAlertMonitor({ now, env, sendAlert });
    expect(sendAlert).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringContaining("+640 files over two days.\n"),
    }));
  });

  it("is disabled without alert configuration or the runtime log database", async () => {
    expect(await runHostedWorkspaceGrowthAlertMonitor({ now, env: {}, sendAlert }))
      .toEqual({ configured: false, outcome: "disabled" });
    mocks.configured.mockReturnValue(false);
    expect(await runHostedWorkspaceGrowthAlertMonitor({ now, env, sendAlert }))
      .toEqual({ configured: false, outcome: "disabled" });
    expect(mocks.query).not.toHaveBeenCalled();
  });
});

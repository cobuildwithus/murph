import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runHostedBillingStuckStateAlertMonitor: vi.fn(),
  runHostedProviderWebhookSubscriptionAlertMonitor: vi.fn(),
  runHostedToolFailureAlertMonitor: vi.fn(),
  runHostedWorkflowHeartbeatAlertMonitor: vi.fn(),
  runHostedAutomationLossAlertMonitor: vi.fn(),
  runHostedProviderRejectionAlertMonitor: vi.fn(),
  runHostedRuntimeFinalReplyDeliveryAlertMonitor: vi.fn(),
  runHostedRuntimeRunawayAlertMonitor: vi.fn(),
  runHostedWorkspaceGrowthAlertMonitor: vi.fn(),
  runHostedRuntimeTypingAlertMonitor: vi.fn(),
  runHostedDeviceImportAlertMonitor: vi.fn(),
  runHostedAiUsageOvershootAlertMonitor: vi.fn(),
  runHostedStarterAbuseAlertMonitor: vi.fn(),
  runHostedRuntimeLatencyAlertMonitor: vi.fn(),
  runHostedRuntimeProgressAlertMonitor: vi.fn(),
}));

vi.mock("@/src/lib/hosted-runtime-log/automation-loss-alert-monitor", () => ({
  runHostedAutomationLossAlertMonitor: mocks.runHostedAutomationLossAlertMonitor,
}));

vi.mock("@/src/lib/hosted-runtime-log/provider-rejection-alert-monitor", () => ({
  runHostedProviderRejectionAlertMonitor: mocks.runHostedProviderRejectionAlertMonitor,
}));

vi.mock("@/src/lib/hosted-runtime-log/runaway-alert-monitor", () => ({
  runHostedRuntimeRunawayAlertMonitor: mocks.runHostedRuntimeRunawayAlertMonitor,
}));

vi.mock("@/src/lib/hosted-runtime-log/workspace-growth-alert-monitor", () => ({
  runHostedWorkspaceGrowthAlertMonitor: mocks.runHostedWorkspaceGrowthAlertMonitor,
}));

vi.mock("@/src/lib/hosted-runtime-progress/device-import-alert-monitor", () => ({
  runHostedDeviceImportAlertMonitor: mocks.runHostedDeviceImportAlertMonitor,
}));

vi.mock("@/src/lib/hosted-runtime-latency/typing-alert-monitor", () => ({
  runHostedRuntimeTypingAlertMonitor: mocks.runHostedRuntimeTypingAlertMonitor,
}));
vi.mock("@/src/lib/hosted-execution/starter-abuse-alert-monitor", () => ({ runHostedStarterAbuseAlertMonitor: mocks.runHostedStarterAbuseAlertMonitor }));

vi.mock("@/src/lib/hosted-execution/usage-overshoot-alert-monitor", () => ({
  runHostedAiUsageOvershootAlertMonitor:
    mocks.runHostedAiUsageOvershootAlertMonitor,
}));

vi.mock("@/src/lib/hosted-runtime-latency/alert-monitor", () => ({
  runHostedRuntimeLatencyAlertMonitor:
    mocks.runHostedRuntimeLatencyAlertMonitor,
}));

vi.mock("@/src/lib/hosted-runtime-latency/final-reply-delivery-alert-monitor", () => ({
  runHostedRuntimeFinalReplyDeliveryAlertMonitor:
    mocks.runHostedRuntimeFinalReplyDeliveryAlertMonitor,
}));

vi.mock("@/src/lib/hosted-runtime-progress/alert-monitor", () => ({
  runHostedRuntimeProgressAlertMonitor:
    mocks.runHostedRuntimeProgressAlertMonitor,
}));

vi.mock("@/src/lib/hosted-operational-alert/tool-failure-monitor", () => ({
  runHostedToolFailureAlertMonitor: mocks.runHostedToolFailureAlertMonitor,
}));
vi.mock("@/src/lib/hosted-operational-alert/billing-stuck-state-monitor", () => ({
  runHostedBillingStuckStateAlertMonitor: mocks.runHostedBillingStuckStateAlertMonitor,
}));
vi.mock("@/src/lib/hosted-operational-alert/provider-webhook-subscription-monitor", () => ({
  runHostedProviderWebhookSubscriptionAlertMonitor: mocks.runHostedProviderWebhookSubscriptionAlertMonitor,
}));
vi.mock("@/src/lib/hosted-operational-alert/workflow-heartbeat-monitor", () => ({
  runHostedWorkflowHeartbeatAlertMonitor: mocks.runHostedWorkflowHeartbeatAlertMonitor,
}));

import { GET } from "@/app/api/internal/hosted-runtime/latency-alert/cron/route";

const originalCronSecret = process.env.CRON_SECRET;

describe("hosted runtime latency alert cron", () => {
  beforeEach(() => {
    mocks.runHostedToolFailureAlertMonitor.mockReset().mockResolvedValue({ configured: true, conditions: [] });
    mocks.runHostedWorkflowHeartbeatAlertMonitor.mockReset().mockResolvedValue({ configured: true, outcome: "healthy" });
    mocks.runHostedBillingStuckStateAlertMonitor.mockReset().mockResolvedValue({ configured: true, outcome: "healthy" });
    mocks.runHostedProviderWebhookSubscriptionAlertMonitor.mockReset().mockResolvedValue({ configured: true, outcome: "healthy" });
    mocks.runHostedAutomationLossAlertMonitor.mockReset();
    mocks.runHostedAutomationLossAlertMonitor.mockResolvedValue({ configured: true, health: { anomalous: false }, outcome: "healthy" });
    mocks.runHostedProviderRejectionAlertMonitor.mockReset();
    mocks.runHostedProviderRejectionAlertMonitor.mockResolvedValue({ configured: true, health: { anomalous: false }, outcome: "healthy" });
    mocks.runHostedRuntimeRunawayAlertMonitor.mockReset();
    mocks.runHostedRuntimeRunawayAlertMonitor.mockResolvedValue({ configured: true, health: { anomalous: false }, outcome: "healthy" });
    mocks.runHostedWorkspaceGrowthAlertMonitor.mockReset().mockResolvedValue({ configured: true, health: { anomalous: false }, outcome: "healthy" });
    mocks.runHostedDeviceImportAlertMonitor.mockReset();
    mocks.runHostedDeviceImportAlertMonitor.mockResolvedValue({ configured: true, conditions: [] });
    mocks.runHostedRuntimeTypingAlertMonitor.mockReset();
    mocks.runHostedRuntimeTypingAlertMonitor.mockResolvedValue({ queuedCount: 0, scanTruncated: false });
    mocks.runHostedRuntimeFinalReplyDeliveryAlertMonitor.mockReset();
    mocks.runHostedRuntimeFinalReplyDeliveryAlertMonitor.mockResolvedValue({
      deliveryScanTruncated: false,
      queuedCount: 0,
      timingScan: "complete",
    });
    process.env.CRON_SECRET = "latency-cron-secret";
    mocks.runHostedStarterAbuseAlertMonitor.mockReset();
    mocks.runHostedStarterAbuseAlertMonitor.mockResolvedValue({ configured: true, health: { anomalous: false }, outcome: "healthy" });
    mocks.runHostedAiUsageOvershootAlertMonitor.mockReset();
    mocks.runHostedAiUsageOvershootAlertMonitor.mockResolvedValue({
      configured: true,
      health: {
        anomalous: false,
      },
      outcome: "healthy",
    });
    mocks.runHostedRuntimeLatencyAlertMonitor.mockReset();
    mocks.runHostedRuntimeLatencyAlertMonitor.mockResolvedValue({
      configured: true,
      health: {
        anomalous: false,
      },
      outcome: "healthy",
    });
    mocks.runHostedRuntimeProgressAlertMonitor.mockReset();
    mocks.runHostedRuntimeProgressAlertMonitor.mockResolvedValue({
      configured: true,
      health: {
        anomalous: false,
      },
      outcome: "healthy",
    });
  });

  afterEach(() => {
    if (originalCronSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = originalCronSecret;
    }
  });

  it("runs the monitor for an authenticated Vercel cron request", async () => {
    const response = await GET(new Request(
      "https://example.test/api/internal/hosted-runtime/latency-alert/cron",
      {
        headers: {
          authorization: "Bearer latency-cron-secret",
        },
      },
    ));

    expect(response.status).toBe(200);
    expect(mocks.runHostedToolFailureAlertMonitor).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(mocks.runHostedWorkflowHeartbeatAlertMonitor).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(mocks.runHostedBillingStuckStateAlertMonitor).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(mocks.runHostedProviderWebhookSubscriptionAlertMonitor).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(mocks.runHostedRuntimeRunawayAlertMonitor).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(mocks.runHostedWorkspaceGrowthAlertMonitor).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(mocks.runHostedAutomationLossAlertMonitor).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(mocks.runHostedProviderRejectionAlertMonitor).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(await response.json()).toMatchObject({
      toolFailureAlert: { conditions: [] },
      workflowHeartbeatAlert: { outcome: "healthy" },
      billingStuckStateAlert: { outcome: "healthy" },
      providerWebhookSubscriptionAlert: { outcome: "healthy" },
      automationLossAlert: { outcome: "healthy" },
      providerRejectionAlert: { outcome: "healthy" },
      finalReplyDeliveryAlert: { queuedCount: 0, timingScan: "complete" },
      runtimeRunawayAlert: { outcome: "healthy" },
      workspaceGrowthAlert: { outcome: "healthy" },
    });
    expect(mocks.runHostedRuntimeFinalReplyDeliveryAlertMonitor).toHaveBeenCalledOnce();
    expect(mocks.runHostedDeviceImportAlertMonitor).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(mocks.runHostedRuntimeTypingAlertMonitor).toHaveBeenCalledOnce();
    expect(mocks.runHostedRuntimeLatencyAlertMonitor).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
    });
    expect(mocks.runHostedRuntimeProgressAlertMonitor).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
    });
    expect(mocks.runHostedAiUsageOvershootAlertMonitor).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
    });
  });

  it("rejects unauthenticated requests without evaluating latency", async () => {
    const response = await GET(new Request(
      "https://example.test/api/internal/hosted-runtime/latency-alert/cron",
    ));

    expect(response.status).toBe(401);
    expect(mocks.runHostedToolFailureAlertMonitor).not.toHaveBeenCalled();
    expect(mocks.runHostedWorkflowHeartbeatAlertMonitor).not.toHaveBeenCalled();
    expect(mocks.runHostedBillingStuckStateAlertMonitor).not.toHaveBeenCalled();
    expect(mocks.runHostedProviderWebhookSubscriptionAlertMonitor).not.toHaveBeenCalled();
    expect(mocks.runHostedAutomationLossAlertMonitor).not.toHaveBeenCalled();
    expect(mocks.runHostedProviderRejectionAlertMonitor).not.toHaveBeenCalled();
    expect(mocks.runHostedRuntimeRunawayAlertMonitor).not.toHaveBeenCalled();
    expect(mocks.runHostedWorkspaceGrowthAlertMonitor).not.toHaveBeenCalled();
    expect(mocks.runHostedDeviceImportAlertMonitor).not.toHaveBeenCalled();
    expect(mocks.runHostedRuntimeTypingAlertMonitor).not.toHaveBeenCalled();
    expect(mocks.runHostedRuntimeFinalReplyDeliveryAlertMonitor).not.toHaveBeenCalled();
    expect(mocks.runHostedRuntimeLatencyAlertMonitor).not.toHaveBeenCalled();
    expect(mocks.runHostedRuntimeProgressAlertMonitor).not.toHaveBeenCalled();
    expect(mocks.runHostedAiUsageOvershootAlertMonitor).not.toHaveBeenCalled();
  });

  it.each([
    { failing: "tool_failure" },
    { failing: "workflow_heartbeat" },
    { failing: "billing_stuck_state" },
    { failing: "provider_webhook_subscription" },
    { failing: "automation_loss" },
    { failing: "provider_rejection" },
    { failing: "runaway" },
    { failing: "workspace_growth" },
    { failing: "device_import" },
    {
      failing: "progress",
    },
    {
      failing: "latency",
    },
    {
      failing: "usage_overshoot",
    },
    { failing: "final_reply_delivery" },
  ] as const)(
    "awaits the sibling monitor before reporting a $failing failure",
    async ({ failing }) => {
      let releaseHeldMonitor: (() => void) | undefined;
      let heldMonitorFinished = false;
      const heldMonitor = new Promise<void>((resolve) => {
        releaseHeldMonitor = resolve;
      }).then(() => {
        heldMonitorFinished = true;
        return {
          configured: true,
          health: { anomalous: false },
          outcome: "healthy",
        };
      });
      const failedMonitor = Promise.reject(new Error(`${failing} failed`));

      mocks.runHostedToolFailureAlertMonitor.mockReturnValue(
        failing === "tool_failure" ? failedMonitor : heldMonitor,
      );
      mocks.runHostedWorkflowHeartbeatAlertMonitor.mockReturnValue(
        failing === "workflow_heartbeat" ? failedMonitor : heldMonitor,
      );
      mocks.runHostedBillingStuckStateAlertMonitor.mockReturnValue(
        failing === "billing_stuck_state" ? failedMonitor : heldMonitor,
      );
      mocks.runHostedProviderWebhookSubscriptionAlertMonitor.mockReturnValue(
        failing === "provider_webhook_subscription" ? failedMonitor : heldMonitor,
      );
      mocks.runHostedAutomationLossAlertMonitor.mockReturnValue(
        failing === "automation_loss" ? failedMonitor : heldMonitor,
      );
      mocks.runHostedProviderRejectionAlertMonitor.mockReturnValue(
        failing === "provider_rejection" ? failedMonitor : heldMonitor,
      );
      mocks.runHostedRuntimeRunawayAlertMonitor.mockReturnValue(
        failing === "runaway" ? failedMonitor : heldMonitor,
      );
      mocks.runHostedWorkspaceGrowthAlertMonitor.mockReturnValue(
        failing === "workspace_growth" ? failedMonitor : heldMonitor,
      );

      mocks.runHostedRuntimeLatencyAlertMonitor.mockReturnValue(
        failing === "latency" ? failedMonitor : heldMonitor,
      );
      mocks.runHostedRuntimeProgressAlertMonitor.mockReturnValue(
        failing === "progress" ? failedMonitor : heldMonitor,
      );
      mocks.runHostedAiUsageOvershootAlertMonitor.mockReturnValue(
        failing === "usage_overshoot" ? failedMonitor : heldMonitor,
      );

      mocks.runHostedDeviceImportAlertMonitor.mockReturnValue(
        failing === "device_import" ? failedMonitor : heldMonitor,
      );
      mocks.runHostedRuntimeFinalReplyDeliveryAlertMonitor.mockReturnValue(
        failing === "final_reply_delivery" ? failedMonitor : heldMonitor,
      );

      let routeSettled = false;
      const responsePromise = GET(new Request(
        "https://example.test/api/internal/hosted-runtime/latency-alert/cron",
        {
          headers: {
            authorization: "Bearer latency-cron-secret",
          },
        },
      )).then((response) => {
        routeSettled = true;
        return response;
      });

      await vi.waitFor(() => {
        expect(mocks.runHostedRuntimeLatencyAlertMonitor).toHaveBeenCalled();
        expect(mocks.runHostedRuntimeProgressAlertMonitor).toHaveBeenCalled();
        expect(mocks.runHostedAiUsageOvershootAlertMonitor).toHaveBeenCalled();
      });
      await Promise.resolve();
      expect(routeSettled).toBe(false);
      expect(heldMonitorFinished).toBe(false);

      releaseHeldMonitor?.();
      const response = await responsePromise;

      expect(heldMonitorFinished).toBe(true);
      expect(response.status).toBe(500);
    },
  );
});

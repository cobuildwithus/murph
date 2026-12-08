import { runHostedBillingStuckStateAlertMonitor } from "@/src/lib/hosted-operational-alert/billing-stuck-state-monitor";
import { runHostedProviderWebhookSubscriptionAlertMonitor } from "@/src/lib/hosted-operational-alert/provider-webhook-subscription-monitor";
import { runHostedToolFailureAlertMonitor } from "@/src/lib/hosted-operational-alert/tool-failure-monitor";
import { runHostedWorkflowHeartbeatAlertMonitor } from "@/src/lib/hosted-operational-alert/workflow-heartbeat-monitor";
import { runHostedStarterAbuseAlertMonitor } from "@/src/lib/hosted-execution/starter-abuse-alert-monitor";
import { requireVercelCronRequest } from "@/src/lib/hosted-execution/vercel-cron";
import { runHostedAiUsageOvershootAlertMonitor } from "@/src/lib/hosted-execution/usage-overshoot-alert-monitor";
import { jsonOk, withJsonError } from "@/src/lib/hosted-onboarding/http";
import { runHostedRuntimeLatencyAlertMonitor } from "@/src/lib/hosted-runtime-latency/alert-monitor";
import { runHostedRuntimeFinalReplyDeliveryAlertMonitor } from "@/src/lib/hosted-runtime-latency/final-reply-delivery-alert-monitor";
import { runHostedRuntimeTypingAlertMonitor } from "@/src/lib/hosted-runtime-latency/typing-alert-monitor";
import { runHostedDeviceImportAlertMonitor } from "@/src/lib/hosted-runtime-progress/device-import-alert-monitor";
import { runHostedRuntimeProgressAlertMonitor } from "@/src/lib/hosted-runtime-progress/alert-monitor";
import { runHostedAutomationLossAlertMonitor } from "@/src/lib/hosted-runtime-log/automation-loss-alert-monitor";
import { runHostedProviderRejectionAlertMonitor } from "@/src/lib/hosted-runtime-log/provider-rejection-alert-monitor";
import { runHostedRuntimeRunawayAlertMonitor } from "@/src/lib/hosted-runtime-log/runaway-alert-monitor";
import { runHostedWorkspaceGrowthAlertMonitor } from "@/src/lib/hosted-runtime-log/workspace-growth-alert-monitor";

export const GET = withJsonError(async (request: Request) => {
  requireVercelCronRequest(request);

  const [typingResult, latencyResult, progressResult, usageOvershootResult, starterAbuseResult, deviceImportResult, runawayResult, automationLossResult, providerRejectionResult, finalReplyDeliveryResult, toolFailureResult, workflowHeartbeatResult, billingStuckStateResult, providerWebhookSubscriptionResult, workspaceGrowthResult] = await Promise.allSettled([
    runHostedRuntimeTypingAlertMonitor(),
    runHostedRuntimeLatencyAlertMonitor({
      signal: request.signal,
    }),
    runHostedRuntimeProgressAlertMonitor({
      signal: request.signal,
    }),
    runHostedAiUsageOvershootAlertMonitor({
      signal: request.signal,
    }),
    runHostedStarterAbuseAlertMonitor({ signal: request.signal }),
    runHostedDeviceImportAlertMonitor({ signal: request.signal }),
    runHostedRuntimeRunawayAlertMonitor({ signal: request.signal }),
    runHostedAutomationLossAlertMonitor({ signal: request.signal }),
    runHostedProviderRejectionAlertMonitor({ signal: request.signal }),
    runHostedRuntimeFinalReplyDeliveryAlertMonitor(),
    runHostedToolFailureAlertMonitor({ signal: request.signal }),
    runHostedWorkflowHeartbeatAlertMonitor({ signal: request.signal }),
    runHostedBillingStuckStateAlertMonitor({ signal: request.signal }),
    runHostedProviderWebhookSubscriptionAlertMonitor({ signal: request.signal }),
    runHostedWorkspaceGrowthAlertMonitor({ signal: request.signal }),
  ]);

  if (typingResult.status === "rejected") {
    throw typingResult.reason;
  }
  if (latencyResult.status === "rejected") {
    throw latencyResult.reason;
  }
  if (progressResult.status === "rejected") {
    throw progressResult.reason;
  }
  if (usageOvershootResult.status === "rejected") {
    throw usageOvershootResult.reason;
  }

  if (starterAbuseResult.status === "rejected") throw starterAbuseResult.reason;

  if (deviceImportResult.status === "rejected") throw deviceImportResult.reason;
  if (runawayResult.status === "rejected") throw runawayResult.reason;
  if (automationLossResult.status === "rejected") throw automationLossResult.reason;
  if (providerRejectionResult.status === "rejected") throw providerRejectionResult.reason;
  if (finalReplyDeliveryResult.status === "rejected") throw finalReplyDeliveryResult.reason;

  if (toolFailureResult.status === "rejected") throw toolFailureResult.reason;
  if (workflowHeartbeatResult.status === "rejected") throw workflowHeartbeatResult.reason;
  if (billingStuckStateResult.status === "rejected") throw billingStuckStateResult.reason;
  if (providerWebhookSubscriptionResult.status === "rejected") throw providerWebhookSubscriptionResult.reason;
  if (workspaceGrowthResult.status === "rejected") throw workspaceGrowthResult.reason;

  return jsonOk({
    billingStuckStateAlert: billingStuckStateResult.value,
    providerWebhookSubscriptionAlert: providerWebhookSubscriptionResult.value,
    toolFailureAlert: toolFailureResult.value,
    workflowHeartbeatAlert: workflowHeartbeatResult.value,
    automationLossAlert: automationLossResult.value,
    providerRejectionAlert: providerRejectionResult.value,
    finalReplyDeliveryAlert: finalReplyDeliveryResult.value,
    runtimeRunawayAlert: runawayResult.value,
    workspaceGrowthAlert: workspaceGrowthResult.value,
    deviceImportAlert: deviceImportResult.value,
    starterAbuseAlert: starterAbuseResult.value,
    runtimeLatencyAlert: latencyResult.value,
    runtimeTypingAlert: typingResult.value,
    runtimeProgressAlert: progressResult.value,
    usageOvershootAlert: usageOvershootResult.value,
  });
});

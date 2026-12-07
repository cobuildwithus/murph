import "server-only";

import { readHostedRuntimeLatencyAlertConfig } from "../hosted-runtime-latency/alert-monitor";
import { getPrisma } from "../prisma";
import { runHostedOperationalEmailIncident, type HostedOperationalAlertMonitorSpec,
  type HostedOperationalAlertPrismaClient, type HostedOperationalAlertSend } from "./incident-email-monitor";
import {
  describeProviderWebhookProblem,
  PROVIDER_WEBHOOK_SYNC_COMMAND,
  readProviderWebhookSubscriptionHealth,
  type ProviderWebhookAdapter,
  type ProviderWebhookEnv,
  type ProviderWebhookSubscriptionHealth,
} from "./provider-webhook-subscriptions";

function buildSpec(input: {
  adapters?: readonly ProviderWebhookAdapter[];
  env: ProviderWebhookEnv;
  signal?: AbortSignal;
}): HostedOperationalAlertMonitorSpec<ProviderWebhookSubscriptionHealth, HostedOperationalAlertPrismaClient> {
  return {
    id: "hosted-provider-webhook-subscription-monitor:v1", kind: "provider_webhook_subscription_monitor",
    idempotencyScope: "murph/provider-webhook-subscriptions", subject: "Provider webhooks incomplete",
    // A subscription gap stays until someone fixes it; one reminder a day is enough.
    reminderIntervalMs: 24 * 60 * 60_000,
    status: { healthy: "provider_webhooks_healthy", alerting: "provider_webhooks_alerting",
      alertSending: "provider_webhooks_sending", alertFailed: "provider_webhooks_failed" },
    error: {
      incidentInvalidCode: "PROVIDER_WEBHOOKS_INCIDENT_INVALID", incidentInvalidMessage: "Provider webhook incident is invalid.",
      messageInvalidCode: "PROVIDER_WEBHOOKS_MESSAGE_INVALID", messageInvalidMessage: "Provider webhook message is invalid.",
      sendFailedCode: "PROVIDER_WEBHOOKS_SEND_FAILED", sendFailedMessage: "Provider webhook alert delivery failed.",
      stateInvalidCode: "PROVIDER_WEBHOOKS_STATE_INVALID", stateInvalidMessage: "Provider webhook alert state is invalid.",
      unknownSendErrorCode: "PROVIDER_WEBHOOKS_SEND_FAILED",
    },
    readHealth: ({ now }) => readProviderWebhookSubscriptionHealth({ ...input, now }),
    buildDetails: ({ health, incidentId, now, phase, message }) => ({
      schema: "murph.provider-webhook-subscription-alert.v1", health,
      incidentId, phase, lastEvaluatedAt: now.toISOString(), message: message ?? null,
    }),
    buildMessage: ({ health, now, notificationKind }) => [
      `${notificationKind === "reminder" ? "Reminder: " : ""}Provider webhook subscriptions no longer match Murph's code-owned lists, so Murph misses webhooks it acts on.`,
      ...health.problems.map(describeProviderWebhookProblem),
      `Run \`${PROVIDER_WEBHOOK_SYNC_COMMAND}\` with production credentials to see the diff, then add --apply to register the lists.`,
      `Checked ${now.toISOString()}.`,
    ].join("\n"),
  };
}

export async function runHostedProviderWebhookSubscriptionAlertMonitor(input: {
  adapters?: readonly ProviderWebhookAdapter[];
  env?: ProviderWebhookEnv;
  now?: Date;
  prisma?: HostedOperationalAlertPrismaClient;
  sendAlert?: HostedOperationalAlertSend;
  signal?: AbortSignal;
} = {}) {
  const env = input.env ?? process.env;
  const alertConfig = readHostedRuntimeLatencyAlertConfig(env);
  if (!alertConfig) return { configured: false, outcome: "disabled" as const };
  const now = input.now ?? new Date();
  const prisma = input.prisma ?? getPrisma();
  const spec = buildSpec({ adapters: input.adapters, env, signal: input.signal });
  const health = await spec.readHealth({ now, prisma });
  return { configured: true, ...await runHostedOperationalEmailIncident({
    alertConfig, initialHealth: health, initialNow: now, now: input.now,
    prisma, sendAlert: input.sendAlert, signal: input.signal, spec,
  }) };
}

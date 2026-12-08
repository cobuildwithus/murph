import "server-only";

import { readHostedRuntimeLatencyAlertConfig } from "../hosted-runtime-latency/alert-monitor";
import { getPrisma } from "../prisma";
import { runHostedOperationalEmailIncident, type HostedOperationalAlertMonitorSpec,
  type HostedOperationalAlertPrismaClient, type HostedOperationalAlertSend } from "./incident-email-monitor";
import {
  describeProviderWebhookProblem,
  PROVIDER_WEBHOOK_ADAPTERS,
  repairProviderWebhookSubscription,
  type ProviderWebhookAdapter,
  type ProviderWebhookEnv,
  type ProviderWebhookProblem,
} from "./provider-webhook-subscriptions";

type ProviderWebhookSubscriptionHealth = { anomalous: boolean; problems: ProviderWebhookProblem[]; repair: string | null };

/**
 * One incident per provider, so a second provider's gap is not hidden behind
 * an open first one. Each read first adds what the code-owned list says is
 * missing, so a deploy that lists a new type is subscribed within one pass and
 * only what Murph cannot fix itself emails.
 */
function buildSpec(input: {
  adapter: ProviderWebhookAdapter;
  env: ProviderWebhookEnv;
  signal?: AbortSignal;
}): HostedOperationalAlertMonitorSpec<ProviderWebhookSubscriptionHealth, HostedOperationalAlertPrismaClient> {
  const { provider } = input.adapter;
  const slug = provider.toLowerCase();
  return {
    id: `hosted-provider-webhook-subscription-monitor:${slug}:v1`, kind: "provider_webhook_subscription_monitor",
    idempotencyScope: `murph/provider-webhook-subscriptions/${slug}`, subject: `${provider} webhooks need attention`,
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
    readHealth: async () => {
      const { problems, repair } = await repairProviderWebhookSubscription(input.adapter, input) ?? { problems: [], repair: null };
      return { anomalous: problems.length > 0, problems, repair };
    },
    buildDetails: ({ health, incidentId, now, phase, message }) => ({
      schema: "murph.provider-webhook-subscription-alert.v1", health,
      incidentId, phase, lastEvaluatedAt: now.toISOString(), message: message ?? null,
    }),
    buildMessage: ({ health, now, notificationKind }) => [
      `${notificationKind === "reminder" ? "Reminder: " : ""}Murph may be missing ${provider} webhooks it acts on.`,
      ...health.problems.map(describeProviderWebhookProblem),
      ...(health.repair === null ? [] : [`Murph tried to fix this itself: ${health.repair}`]),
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
  // Settle every provider, so one failed email does not hide the others' results.
  const settled = await Promise.allSettled((input.adapters ?? PROVIDER_WEBHOOK_ADAPTERS).map(async (adapter) => {
    const spec = buildSpec({ adapter, env, signal: input.signal });
    const health = await spec.readHealth({ now, prisma });
    return [adapter.provider, await runHostedOperationalEmailIncident({
      alertConfig, initialHealth: health, initialNow: now, now: input.now,
      prisma, sendAlert: input.sendAlert, signal: input.signal, spec,
    })] as const;
  }));
  const failure = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failure) throw failure.reason;
  const providers = settled.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
  return { configured: true, providers: Object.fromEntries(providers) };
}

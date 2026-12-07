import "server-only";

import { readHostedRuntimeLatencyAlertConfig } from "../hosted-runtime-latency/alert-monitor";
import { getPrisma } from "../prisma";
import {
  BILLING_STUCK_CHECKOUT_PAST_EXPIRY_MS,
  BILLING_STUCK_SAVED_CARD_PENDING_MS,
  BILLING_STUCK_STRIPE_EVENT_OVERDUE_MS,
  readBillingStuckStateHealth,
  type BillingStuckStateGroup,
  type BillingStuckStateHealth,
  type BillingStuckStatePrisma,
} from "./billing-stuck-state-health";
import { runHostedOperationalEmailIncident, type HostedOperationalAlertMonitorSpec,
  type HostedOperationalAlertPrismaClient, type HostedOperationalAlertSend } from "./incident-email-monitor";

type BillingStuckStateMonitorPrisma = BillingStuckStatePrisma & HostedOperationalAlertPrismaClient;

const DESCRIPTIONS: Record<BillingStuckStateGroup["kind"], string> = {
  checkout_past_expiry:
    `Checkout purchases still open ${BILLING_STUCK_CHECKOUT_PAST_EXPIRY_MS / 60_000} minutes after their session expired`,
  saved_card_payment_pending:
    `Saved-card payments still pending after ${BILLING_STUCK_SAVED_CARD_PENDING_MS / 60_000} minutes`,
  stripe_event_overdue:
    `Stripe event receipts not retried for ${BILLING_STUCK_STRIPE_EVENT_OVERDUE_MS / 60_000} minutes past due`,
};

const spec: HostedOperationalAlertMonitorSpec<BillingStuckStateHealth, BillingStuckStateMonitorPrisma> = {
  id: "hosted-billing-stuck-state-monitor:v1", kind: "billing_stuck_state_monitor",
  idempotencyScope: "murph/billing-stuck-state", subject: "Billing state stuck",
  reminderIntervalMs: 6 * 60 * 60_000, sendDuringQuietHours: true,
  status: { healthy: "billing_stuck_state_healthy", alerting: "billing_stuck_state_alerting",
    alertSending: "billing_stuck_state_sending", alertFailed: "billing_stuck_state_failed" },
  error: {
    incidentInvalidCode: "BILLING_STUCK_STATE_INCIDENT_INVALID", incidentInvalidMessage: "Billing stuck-state incident is invalid.",
    messageInvalidCode: "BILLING_STUCK_STATE_MESSAGE_INVALID", messageInvalidMessage: "Billing stuck-state message is invalid.",
    sendFailedCode: "BILLING_STUCK_STATE_SEND_FAILED", sendFailedMessage: "Billing stuck-state alert delivery failed.",
    stateInvalidCode: "BILLING_STUCK_STATE_STATE_INVALID", stateInvalidMessage: "Billing stuck-state alert state is invalid.",
    unknownSendErrorCode: "BILLING_STUCK_STATE_SEND_FAILED",
  },
  readHealth: readBillingStuckStateHealth,
  buildDetails: ({ health, incidentId, now, phase, message }) => ({
    schema: "murph.billing-stuck-state-alert.v1", health,
    incidentId, phase, lastEvaluatedAt: now.toISOString(), message: message ?? null,
  }),
  buildMessage: ({ health, now, notificationKind }) => [
    `${notificationKind === "reminder" ? "Reminder: " : ""}Billing state is stuck where no retry, pull or sweep will move it.`,
    ...health.groups.map((group) =>
      `${DESCRIPTIONS[group.kind]}: ${group.count}; oldest ${group.oldestAt}; ids ${group.sampleIds.join(", ")}.`),
    "A member may have paid without credit, or be unable to buy again. Inspect these ids in Stripe and the database.",
    `Checked ${now.toISOString()}.`,
  ].join("\n"),
};

export async function runHostedBillingStuckStateAlertMonitor(input: {
  env?: Readonly<Record<string, string | undefined>>;
  now?: Date;
  prisma?: BillingStuckStateMonitorPrisma;
  sendAlert?: HostedOperationalAlertSend;
  signal?: AbortSignal;
} = {}) {
  const alertConfig = readHostedRuntimeLatencyAlertConfig(input.env ?? process.env);
  if (!alertConfig) return { configured: false, outcome: "disabled" as const };
  const now = input.now ?? new Date();
  const prisma = input.prisma ?? getPrisma();
  const health = await readBillingStuckStateHealth({ now, prisma });
  return { configured: true, ...await runHostedOperationalEmailIncident({
    alertConfig, initialHealth: health, initialNow: now, now: input.now,
    prisma, sendAlert: input.sendAlert, signal: input.signal, spec,
  }) };
}

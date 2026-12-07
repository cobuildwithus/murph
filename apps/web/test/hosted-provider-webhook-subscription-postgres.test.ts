import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { HostedOperationalAlertSend } from "@/src/lib/hosted-operational-alert/incident-email-monitor";
import { runHostedProviderWebhookSubscriptionAlertMonitor } from "@/src/lib/hosted-operational-alert/provider-webhook-subscription-monitor";
import type { ProviderWebhookAdapter, ProviderWebhookProblem } from "@/src/lib/hosted-operational-alert/provider-webhook-subscriptions";
import { createPrismaClient } from "@/src/lib/prisma";

const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (enabled && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(databaseUrl).hostname)) {
  throw new Error("The provider webhook monitor PostgreSQL proof requires a local DATABASE_URL.");
}

const NOW = new Date("2001-01-01T12:00:00.000Z");
const after = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const ALERT_ENV = {
  HOSTED_LINQ_ALERT_EMAIL_FROM: "Alerts <alerts@example.test>",
  HOSTED_LINQ_ALERT_EMAILS: "operator@example.test",
  HOSTED_RUNTIME_LATENCY_ALERT_TIME_ZONE: "UTC",
  RESEND_API_KEY: "re_test",
};
const MONITOR_STATE_ID = "hosted-provider-webhook-subscription-monitor:v1";

describe.skipIf(!enabled)("provider webhook subscription monitor in PostgreSQL", () => {
  let prisma: PrismaClient;
  let stripeProblems: ProviderWebhookProblem[] = [];
  const adapters: ProviderWebhookAdapter[] = [
    // A provider without a credential on this deployment reports nothing.
    { provider: "Linq", check: async () => [] },
    { provider: "Stripe", check: async () => stripeProblems },
    { provider: "Telegram", check: async () => { throw new Error("Synthetic Telegram outage."); } },
  ];

  beforeAll(async () => {
    prisma = createPrismaClient({ databaseUrl, poolMax: 2 });
  });

  afterAll(async () => {
    await prisma.hostedLinqAlert.deleteMany({ where: { id: MONITOR_STATE_ID } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.hostedLinqAlert.deleteMany({ where: { id: MONITOR_STATE_ID } });
  });

  it("emails once per gap, reminds a day later, and reports healthy once the subscriptions match", async () => {
    stripeProblems = [{
      kind: "missing_types",
      provider: "Stripe",
      types: ["payment_intent.canceled", "payment_intent.payment_failed", "payment_intent.processing", "payment_intent.succeeded"],
    }];
    adapters[2] = { provider: "Telegram", check: async () => { throw new Error("Synthetic Telegram outage."); } };
    const sendAlert = vi.fn<HostedOperationalAlertSend>(async () => ({ providerMessageId: "synthetic-message" }));
    const run = (now: Date) => runHostedProviderWebhookSubscriptionAlertMonitor({ adapters, env: ALERT_ENV, now, prisma, sendAlert });

    await expect(run(NOW)).resolves.toMatchObject({ configured: true, outcome: "alert_sent" });
    expect(sendAlert).toHaveBeenCalledOnce();
    const first = sendAlert.mock.calls[0]?.[0];
    expect(first?.subject).toContain("Provider webhooks incomplete");
    expect(first?.text.split("\n")).toEqual([
      "Provider webhook subscriptions no longer match Murph's code-owned lists, so Murph misses webhooks it acts on.",
      "Stripe: the webhook lacks 4 types Murph acts on: payment_intent.canceled, payment_intent.payment_failed, payment_intent.processing, payment_intent.succeeded.",
      "Telegram: could not read the webhook subscription.",
      "Run `pnpm --dir apps/web provider-webhooks:sync` with production credentials to see the diff, then add --apply to register the lists.",
      `Checked ${NOW.toISOString()}.`,
    ]);

    await expect(run(after(5))).resolves.toMatchObject({ outcome: "incident_active" });
    expect(sendAlert).toHaveBeenCalledOnce();

    await expect(run(after(25 * 60))).resolves.toMatchObject({ outcome: "alert_sent" });
    expect(sendAlert).toHaveBeenCalledTimes(2);
    expect(sendAlert.mock.calls[1]?.[0].text).toMatch(/^Reminder: Provider webhook subscriptions/u);

    stripeProblems = [];
    adapters[2] = { provider: "Telegram", check: async () => [] };
    await expect(run(after(25 * 60 + 5))).resolves.toMatchObject({
      health: { anomalous: false, problems: [] },
      outcome: "healthy",
    });
    const state = await prisma.hostedLinqAlert.findUniqueOrThrow({ where: { id: MONITOR_STATE_ID } });
    expect(state.status).toBe("provider_webhooks_healthy");
    expect(sendAlert).toHaveBeenCalledTimes(2);
  });
});

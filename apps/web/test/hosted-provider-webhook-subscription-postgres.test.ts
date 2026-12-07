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
const STATE_IDS = ["linq", "stripe", "telegram"].map((slug) => `hosted-provider-webhook-subscription-monitor:${slug}:v1`);

describe.skipIf(!enabled)("provider webhook subscription monitor in PostgreSQL", () => {
  let prisma: PrismaClient;
  let linqProblems: ProviderWebhookProblem[] = [];
  let stripeProblems: ProviderWebhookProblem[] = [];
  let telegramCheck: ProviderWebhookAdapter["check"] = async () => [];
  let linqSync: ProviderWebhookAdapter["sync"] = async () => "unused";
  // In this run Stripe's key cannot write webhook endpoints, so its gap stays for a person.
  const stripeSync = vi.fn<ProviderWebhookAdapter["sync"]>(async () => {
    throw Object.assign(new Error("Synthetic missing write access."), { name: "StripePermissionError", statusCode: 403 });
  });
  const adapters: ProviderWebhookAdapter[] = [
    { provider: "Linq", check: async () => linqProblems, sync: (input) => linqSync(input) },
    { provider: "Stripe", check: async () => stripeProblems, sync: stripeSync },
    { provider: "Telegram", check: (input) => telegramCheck(input), sync: async () => "unused" },
  ];

  beforeAll(async () => {
    prisma = createPrismaClient({ databaseUrl, poolMax: 2 });
  });

  afterAll(async () => {
    await prisma.hostedLinqAlert.deleteMany({ where: { id: { in: STATE_IDS } } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.hostedLinqAlert.deleteMany({ where: { id: { in: STATE_IDS } } });
  });

  it("keeps one incident per provider, so a new gap emails while another is open, then reminds and recovers", async () => {
    linqProblems = [];
    stripeProblems = [{
      kind: "missing_types",
      provider: "Stripe",
      types: ["payment_intent.canceled", "payment_intent.payment_failed", "payment_intent.processing", "payment_intent.succeeded"],
    }];
    telegramCheck = async () => { throw new Error("Synthetic Telegram outage."); };
    const sendAlert = vi.fn<HostedOperationalAlertSend>(async () => ({ providerMessageId: "synthetic-message" }));
    const run = (now: Date) => runHostedProviderWebhookSubscriptionAlertMonitor({ adapters, env: ALERT_ENV, now, prisma, sendAlert });
    const sent = () => sendAlert.mock.calls.map(([message]) => message);

    await expect(run(NOW)).resolves.toMatchObject({ configured: true, providers: {
      Linq: { outcome: "healthy" }, Stripe: { outcome: "alert_sent" }, Telegram: { outcome: "alert_sent" },
    } });
    const stripeAlert = sent().find((message) => message.subject.includes("Stripe webhooks need attention"));
    expect(stripeAlert?.text.split("\n")).toEqual([
      "Murph may be missing Stripe webhooks it acts on.",
      "Stripe: the webhook lacks 4 types Murph acts on: payment_intent.canceled, payment_intent.payment_failed, payment_intent.processing, payment_intent.succeeded.",
      "Murph tried to fix this itself: Adding them failed: StripePermissionError (HTTP 403). Add them in Stripe's webhook settings, or give its production credential webhook write access; this clears on the next check.",
      `Checked ${NOW.toISOString()}.`,
    ]);
    expect(sent().find((message) => message.subject.includes("Telegram"))?.text)
      .toContain("Telegram: could not read the webhook subscription.");
    expect(sendAlert).toHaveBeenCalledTimes(2);

    // Stripe's incident is still open; Linq's new gap is its own incident and emails at once.
    linqProblems = [{ kind: "no_endpoint", provider: "Linq", target: "https://app.example.test/api/hosted-onboarding/linq/webhook" }];
    await expect(run(after(5))).resolves.toMatchObject({ providers: {
      Linq: { outcome: "alert_sent" }, Stripe: { outcome: "incident_active" }, Telegram: { outcome: "incident_active" },
    } });
    expect(sendAlert).toHaveBeenCalledTimes(3);
    expect(sendAlert.mock.calls[2]?.[0].subject).toContain("Linq webhooks need attention");

    linqProblems = [];
    telegramCheck = async () => [];
    await expect(run(after(25 * 60))).resolves.toMatchObject({ providers: {
      Linq: { outcome: "healthy" }, Stripe: { outcome: "alert_sent" }, Telegram: { outcome: "healthy" },
    } });
    expect(sendAlert).toHaveBeenCalledTimes(4);
    expect(sendAlert.mock.calls[3]?.[0].text).toMatch(/^Reminder: Murph may be missing Stripe webhooks/u);

    stripeProblems = [];
    await expect(run(after(25 * 60 + 5))).resolves.toMatchObject({ providers: {
      Stripe: { health: { anomalous: false, problems: [] }, outcome: "healthy" },
    } });
    const states = await prisma.hostedLinqAlert.findMany({ where: { id: { in: STATE_IDS } } });
    expect(states.map((state) => state.status)).toEqual(Array(3).fill("provider_webhooks_healthy"));
    expect(sendAlert).toHaveBeenCalledTimes(4);
  });

  it("adds a newly listed type itself and stays quiet, as after a deploy that lists one", async () => {
    stripeProblems = [];
    telegramCheck = async () => [];
    linqProblems = [{ kind: "missing_types", provider: "Linq", types: ["poll.vote.added", "poll.vote.removed"] }];
    linqSync = async () => {
      linqProblems = [];
      return "Added the missing code-owned event types and payload version 2026-02-03 to 1 subscription(s).";
    };
    const sendAlert = vi.fn<HostedOperationalAlertSend>(async () => ({ providerMessageId: "synthetic-message" }));

    await expect(runHostedProviderWebhookSubscriptionAlertMonitor({ adapters, env: ALERT_ENV, now: NOW, prisma, sendAlert }))
      .resolves.toMatchObject({ configured: true, providers: {
        Linq: { health: { anomalous: false, problems: [] }, outcome: "healthy" },
      } });
    expect(sendAlert).not.toHaveBeenCalled();
    const linq = await prisma.hostedLinqAlert.findUnique({ where: { id: STATE_IDS[0] } });
    expect(linq?.status).toBe("provider_webhooks_healthy");
  });
});

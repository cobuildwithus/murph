import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../src/lib/hosted-onboarding/logging", () => ({ logHostedOnboardingDiagnostic: vi.fn() }));

import type {
  ProviderWebhookProblem,
  ProviderWebhookAdapter,
} from "../src/lib/hosted-operational-alert/provider-webhook-subscriptions";
import { syncProviderWebhooks } from "../scripts/sync-provider-webhooks";

const MISSING: ProviderWebhookProblem = { kind: "missing_types", provider: "Stripe", types: ["payment_intent.succeeded"] };

function fakeAdapter(provider: ProviderWebhookAdapter["provider"], checks: Array<ProviderWebhookProblem[] | null | Error>) {
  const check = vi.fn(async () => {
    const next = checks.length > 1 ? checks.shift() : checks[0];
    if (next instanceof Error) throw next;
    return next ?? null;
  });
  const sync = vi.fn(async () => "Set 1 endpoint(s) to the code-owned list.");
  return { check, provider, sync } satisfies ProviderWebhookAdapter;
}

describe("syncProviderWebhooks", () => {
  let lines: string[];
  const log = (line: string) => lines.push(line);

  beforeEach(() => {
    lines = [];
  });

  it("prints the diff without writing anything unless --apply is given", async () => {
    const stripe = fakeAdapter("Stripe", [[MISSING]]);
    const linq = fakeAdapter("Linq", [[]]);
    const telegram = fakeAdapter("Telegram", [null]);

    await expect(syncProviderWebhooks({ adapters: [linq, stripe, telegram], apply: false, env: {}, log })).resolves.toBe(false);
    expect(lines).toEqual([
      "Linq: in sync with the code-owned list.",
      "Stripe: the webhook lacks 1 type Murph acts on: payment_intent.succeeded.",
      "Telegram: skipped; no credential for it in this environment.",
    ]);
    expect(stripe.sync).not.toHaveBeenCalled();
  });

  it("applies only where a readable subscription differs, then checks again", async () => {
    const stripe = fakeAdapter("Stripe", [[MISSING], []]);
    const linq = fakeAdapter("Linq", [[]]);
    const telegram = fakeAdapter("Telegram", [new Error("Synthetic outage.")]);

    await expect(syncProviderWebhooks({ adapters: [linq, stripe, telegram], apply: true, env: {}, log })).resolves.toBe(false);
    expect(lines).toEqual([
      "Linq: in sync with the code-owned list.",
      "Stripe: the webhook lacks 1 type Murph acts on: payment_intent.succeeded.",
      "Stripe: Set 1 endpoint(s) to the code-owned list.",
      "Stripe: in sync with the code-owned list.",
      "Telegram: could not read the webhook subscription.",
    ]);
    expect(linq.sync).not.toHaveBeenCalled();
    expect(stripe.sync).toHaveBeenCalledOnce();
    expect(telegram.sync).not.toHaveBeenCalled();
  });

  it("reports a failed apply and the gap that remains", async () => {
    const stripe = fakeAdapter("Stripe", [[MISSING]]);
    stripe.sync.mockRejectedValueOnce(Object.assign(
      new Error("This API key lacks webhook endpoint write access."),
      { name: "StripePermissionError", statusCode: 403 },
    ));

    await expect(syncProviderWebhooks({ adapters: [stripe], apply: true, env: {}, log })).resolves.toBe(false);
    expect(lines).toEqual([
      "Stripe: the webhook lacks 1 type Murph acts on: payment_intent.succeeded.",
      "Stripe: apply failed, StripePermissionError (HTTP 403): This API key lacks webhook endpoint write access.",
      "Stripe: the webhook lacks 1 type Murph acts on: payment_intent.succeeded.",
    ]);
  });
});

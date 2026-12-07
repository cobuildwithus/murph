import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  HOSTED_STRIPE_WEBHOOK_EVENT_TYPES,
  HOSTED_STRIPE_WEBHOOK_IGNORED_EVENT_TYPES,
  HOSTED_STRIPE_WEBHOOK_PATH,
  listMissingHostedStripeWebhookEventTypes,
} from "@murphai/hosted-execution/stripe-webhook-events";
import { describe, expect, it } from "vitest";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STRIPE_EVENT_TYPE_LITERAL =
  /["'`]((?:checkout\.session|customer\.subscription|subscription_schedule|invoice|payment_intent|charge\.dispute|charge|refund)\.[a-z_]+(?:\.[a-z_]+)?)["'`]/gu;

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const fullPath = path.join(dir, name);
    if (statSync(fullPath).isDirectory()) {
      return listSourceFiles(fullPath);
    }
    return /\.(?:ts|tsx)$/u.test(name) ? [fullPath] : [];
  });
}

function readHandledStripeEventTypes(): Map<string, string[]> {
  const handled = new Map<string, string[]>();
  for (const file of [
    ...listSourceFiles(path.join(appDir, "src")),
    ...listSourceFiles(path.join(appDir, "app")),
  ]) {
    for (const match of readFileSync(file, "utf8").matchAll(STRIPE_EVENT_TYPE_LITERAL)) {
      const type = match[1];
      if (!type) {
        continue;
      }
      handled.set(type, [...(handled.get(type) ?? []), path.relative(appDir, file)]);
    }
  }
  return handled;
}

describe("hosted Stripe webhook event contract", () => {
  const handled = readHandledStripeEventTypes();
  const required = new Set<string>(HOSTED_STRIPE_WEBHOOK_EVENT_TYPES);
  const ignored = new Set<string>(HOSTED_STRIPE_WEBHOOK_IGNORED_EVENT_TYPES);

  it("requires a subscription for every Stripe event type the source handles", () => {
    // A handler for a type production never receives fails silently in prod,
    // as a saved-card payment_intent.succeeded did. Add the type to the list.
    const unlisted = [...handled.keys()]
      .filter((type) => !required.has(type) && !ignored.has(type))
      .map((type) => `${type} (${handled.get(type)?.join(", ")})`);
    expect(unlisted).toEqual([]);
  });

  it("lists only types some source handles", () => {
    expect(
      [...required, ...ignored].filter((type) => !handled.has(type)),
    ).toEqual([]);
  });

  it("keeps the list sorted, unique and disjoint from ignored types", () => {
    expect([...HOSTED_STRIPE_WEBHOOK_EVENT_TYPES]).toEqual(
      [...new Set(HOSTED_STRIPE_WEBHOOK_EVENT_TYPES)].sort(),
    );
    expect([...ignored].filter((type) => required.has(type))).toEqual([]);
  });

  it("serves the webhook at the shared path", () => {
    expect(
      statSync(path.join(appDir, "app", HOSTED_STRIPE_WEBHOOK_PATH, "route.ts")).isFile(),
    ).toBe(true);
  });

  it("names missing subscriptions, treating a wildcard endpoint as complete", () => {
    expect(listMissingHostedStripeWebhookEventTypes(["*"])).toEqual([]);
    expect(
      listMissingHostedStripeWebhookEventTypes(HOSTED_STRIPE_WEBHOOK_EVENT_TYPES),
    ).toEqual([]);
    expect(
      listMissingHostedStripeWebhookEventTypes(
        HOSTED_STRIPE_WEBHOOK_EVENT_TYPES.filter((type) => !type.startsWith("payment_intent.")),
      ),
    ).toEqual([
      "payment_intent.canceled",
      "payment_intent.payment_failed",
      "payment_intent.processing",
      "payment_intent.succeeded",
    ]);
  });
});

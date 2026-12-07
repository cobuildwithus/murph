import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  HOSTED_LINQ_WEBHOOK_EVENT_TYPES,
  HOSTED_LINQ_WEBHOOK_IGNORED_EVENT_TYPES,
  HOSTED_LINQ_WEBHOOK_PATH,
  HOSTED_RETELL_WEBHOOK_EVENT_TYPES,
  HOSTED_RETELL_WEBHOOK_PATH,
  HOSTED_STRIPE_WEBHOOK_EVENT_TYPES,
  HOSTED_STRIPE_WEBHOOK_IGNORED_EVENT_TYPES,
  HOSTED_STRIPE_WEBHOOK_PATH,
  HOSTED_TELEGRAM_WEBHOOK_PATH,
  HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES,
  listMissingProviderWebhookTypes,
} from "@murphai/hosted-execution/provider-webhook-events";
import { describe, expect, it } from "vitest";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = path.resolve(appDir, "../..");
const webSourceDirs = [path.join(appDir, "src"), path.join(appDir, "app")];

interface ProviderWebhookContract {
  provider: string;
  required: readonly string[];
  ignored: readonly string[];
  path: string;
  sourceDirs: readonly string[];
  /** Group 1 is a webhook type the source names. */
  literal: RegExp;
  /** Listed types too generic for `literal` to find in source. */
  unscanned?: readonly string[];
}

const CONTRACTS: readonly ProviderWebhookContract[] = [
  {
    provider: "Stripe",
    required: HOSTED_STRIPE_WEBHOOK_EVENT_TYPES,
    ignored: HOSTED_STRIPE_WEBHOOK_IGNORED_EVENT_TYPES,
    path: HOSTED_STRIPE_WEBHOOK_PATH,
    sourceDirs: webSourceDirs,
    literal:
      /["'`]((?:checkout\.session|customer\.subscription|subscription_schedule|invoice|payment_intent|charge\.dispute|charge|refund)\.[a-z_]+(?:\.[a-z_]+)?)["'`]/gu,
  },
  {
    provider: "Linq",
    required: HOSTED_LINQ_WEBHOOK_EVENT_TYPES,
    ignored: HOSTED_LINQ_WEBHOOK_IGNORED_EVENT_TYPES,
    path: HOSTED_LINQ_WEBHOOK_PATH,
    sourceDirs: webSourceDirs,
    literal: /["'`]((?:message|reaction|participant|chat|phone_number|poll)\.[a-z_]+(?:\.[a-z_]+)?)["'`]/gu,
  },
  {
    provider: "Telegram",
    required: HOSTED_TELEGRAM_WEBHOOK_UPDATE_TYPES,
    ignored: [],
    path: HOSTED_TELEGRAM_WEBHOOK_PATH,
    sourceDirs: [...webSourceDirs, path.join(repoDir, "packages/messaging-ingress/src")],
    // Bot API `Update` fields other than the generic `message` and `poll`.
    literal:
      /\b(business_connection|business_message|callback_query|channel_post|chat_boost|chat_join_request|chat_member|chosen_inline_result|deleted_business_messages|edited_business_message|edited_channel_post|edited_message|inline_query|message_reaction_count|message_reaction|my_chat_member|poll_answer|pre_checkout_query|purchased_paid_media|removed_chat_boost|shipping_query)\b/gu,
    unscanned: ["message", "poll"],
  },
  {
    provider: "Retell",
    required: HOSTED_RETELL_WEBHOOK_EVENT_TYPES,
    ignored: [],
    path: HOSTED_RETELL_WEBHOOK_PATH,
    sourceDirs: webSourceDirs,
    literal:
      /["'`](call_started|call_ended|call_analyzed|transcript_updated|transfer_started|transfer_bridged|transfer_cancelled|transfer_ended)["'`]/gu,
  },
];

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const fullPath = path.join(dir, name);
    if (statSync(fullPath).isDirectory()) {
      return listSourceFiles(fullPath);
    }
    return /\.(?:ts|tsx)$/u.test(name) ? [fullPath] : [];
  });
}

function readHandledTypes(contract: ProviderWebhookContract): Map<string, string[]> {
  const handled = new Map<string, string[]>();
  for (const file of contract.sourceDirs.flatMap(listSourceFiles)) {
    for (const match of readFileSync(file, "utf8").matchAll(contract.literal)) {
      const type = match[1];
      if (type) {
        handled.set(type, [...(handled.get(type) ?? []), path.relative(repoDir, file)]);
      }
    }
  }
  return handled;
}

describe.each(CONTRACTS)("$provider webhook contract", (contract) => {
  const handled = readHandledTypes(contract);
  const required = new Set<string>(contract.required);
  const ignored = new Set<string>(contract.ignored);

  it("requires a subscription for every type the source handles", () => {
    // A handler for a type production never receives fails silently, as a
    // saved-card payment_intent.succeeded did. Add the type to the list.
    const unlisted = [...handled.keys()]
      .filter((type) => !required.has(type) && !ignored.has(type))
      .map((type) => `${type} (${[...new Set(handled.get(type))].join(", ")})`);
    expect(unlisted).toEqual([]);
  });

  it("lists only types some source handles", () => {
    const unscanned = new Set(contract.unscanned);
    expect(
      [...required, ...ignored].filter((type) => !handled.has(type) && !unscanned.has(type)),
    ).toEqual([]);
  });

  it("keeps the list sorted, unique and disjoint from ignored types", () => {
    expect([...contract.required]).toEqual([...new Set(contract.required)].sort());
    expect([...ignored].filter((type) => required.has(type))).toEqual([]);
  });

  it("serves the webhook at the listed path", () => {
    expect(statSync(path.join(appDir, "app", contract.path, "route.ts")).isFile()).toBe(true);
  });
});

describe("listMissingProviderWebhookTypes", () => {
  it("names missing types, treating a wildcard subscription as complete", () => {
    expect(listMissingProviderWebhookTypes(HOSTED_STRIPE_WEBHOOK_EVENT_TYPES, ["*"])).toEqual([]);
    expect(
      listMissingProviderWebhookTypes(HOSTED_STRIPE_WEBHOOK_EVENT_TYPES, HOSTED_STRIPE_WEBHOOK_EVENT_TYPES),
    ).toEqual([]);
    expect(
      listMissingProviderWebhookTypes(
        HOSTED_STRIPE_WEBHOOK_EVENT_TYPES,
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

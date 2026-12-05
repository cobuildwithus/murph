import { createHmac } from "node:crypto";

import { readHostedContactPrivacyKeyring } from "./env";
import {
  normalizeHostedEmailAddress,
  normalizeHostedOpaqueInput,
  normalizeHostedTelegramUsernameForLookup,
} from "./contact-normalization";
import { maskPhoneNumber, normalizePhoneNumber } from "./phone";

export {
  normalizeHostedEmailAddress,
  normalizeHostedOpaqueInput,
  normalizeHostedTelegramUsernameForLookup,
} from "./contact-normalization";

const HOSTED_BLIND_INDEX_PREFIX = "hbidx";
const HOSTED_OPAQUE_ID_PREFIX = "hbid";
const MASKED_PHONE_HINT_PATTERN = /^\*{3}\s+\d{4}$/u;
const HOSTED_BLIND_INDEX_PATTERN =
  /^(?<prefix>hbidx):(?<kind>[a-z0-9-]+):(?<version>v[0-9]+):(?<digest>[0-9a-f]+)$/u;

export type HostedBlindIndexKind =
  | "assistant-input"
  | "custom-connection-action"
  | "email"
  | "external-thread"
  | "external-thread-identity"
  | "group-disclosure-permission"
  | "health-time-task"
  | "health-time"
  | "health-idea"
  | "profile-factor"
  | "game-audience"
  | "linq-chat"
  | "linq-message"
  | "phone"
  | "stripe-billing-event"
  | "stripe-checkout-session"
  | "stripe-customer"
  | "stripe-price"
  | "stripe-subscription"
  | "stripe-subscription-item"
  | "stripe-subscription-schedule"
  | "telegram-poll"
  | "telegram-message"
  | "telegram-username"
  | "telegram-user"
  | "wallet-address";

export interface HostedBlindIndexParts {
  digest: string;
  kind: string;
  prefix: typeof HOSTED_BLIND_INDEX_PREFIX;
  version: string;
}

export function createHostedAssistantInputLookupKey(
  value: string | null | undefined,
): string | null {
  return createHostedLookupKey("assistant-input", normalizeHostedOpaqueInput(value));
}

export function createHostedAssistantInputLookupKeyReadCandidates(
  value: string | null | undefined,
): string[] {
  return createHostedLookupKeyReadCandidates(
    "assistant-input",
    normalizeHostedOpaqueInput(value),
  );
}

export function createHostedGroupDisclosurePermissionLookupKey(
  value: string | null | undefined,
): string | null {
  return createHostedLookupKey(
    "group-disclosure-permission",
    normalizeHostedOpaqueInput(value),
  );
}

export function createHostedGroupDisclosurePermissionLookupKeyReadCandidates(
  value: string | null | undefined,
): string[] {
  return createHostedLookupKeyReadCandidates(
    "group-disclosure-permission",
    normalizeHostedOpaqueInput(value),
  );
}

export function createHostedPhoneLookupKey(value: string | null | undefined): string | null {
  return createHostedLookupKey("phone", normalizePhoneNumber(value));
}

export function profileFactorLookupKeys(memberId: string, factor: string) {
  const value = JSON.stringify([memberId, factor]);
  return { current: createHostedLookupKey("profile-factor", value)!, candidates: createHostedLookupKeyReadCandidates("profile-factor", value) };
}

export function healthTimeTaskLookupKeys(text: string) {
  return { current: createHostedLookupKey("health-time-task", text)!, candidates: createHostedLookupKeyReadCandidates("health-time-task", text) };
}

export function healthTimeLookupKeys(memberId: string, identity: readonly ["occurrence", string, string] | readonly ["week_pin" | "week_seal", string]) {
  const value = JSON.stringify([memberId, ...identity]);
  return { current: createHostedLookupKey("health-time", value)!, candidates: createHostedLookupKeyReadCandidates("health-time", value) };
}

/** One member's Health page idea, so stored commitments and snoozes don't name it. */
export function healthIdeaLookupKeys(memberId: string, idea: string) {
  const value = JSON.stringify([memberId, idea]);
  return { current: createHostedLookupKey("health-idea", value)!, candidates: createHostedLookupKeyReadCandidates("health-idea", value) };
}

/** Exact normalized handle set, serialized by the game audience owner. */
export function createHostedGameAudienceLookupKeys(value: string): { current: string; candidates: string[] } {
  return { current: createHostedLookupKey("game-audience", value)!, candidates: createHostedLookupKeyReadCandidates("game-audience", value) };
}

/** One custom connection action's identity, canonically serialized by the custom connection owner. */
export function createHostedCustomConnectionActionLookupKeys(value: string): { current: string; candidates: string[] } {
  return {
    current: createHostedLookupKey("custom-connection-action", value)!,
    candidates: createHostedLookupKeyReadCandidates("custom-connection-action", value),
  };
}

export function createHostedPhoneLookupKeyReadCandidates(
  value: string | null | undefined,
): string[] {
  return createHostedLookupKeyReadCandidates("phone", normalizePhoneNumber(value));
}

export function createHostedTelegramUserLookupKey(value: string | null | undefined): string | null {
  return createHostedLookupKey("telegram-user", normalizeHostedOpaqueInput(value));
}

export function createHostedTelegramUserLookupKeyReadCandidates(
  value: string | null | undefined,
): string[] {
  return createHostedLookupKeyReadCandidates("telegram-user", normalizeHostedOpaqueInput(value));
}

export function createHostedTelegramUsernameLookupKey(
  value: string | null | undefined,
): string | null {
  return createHostedLookupKey(
    "telegram-username",
    normalizeHostedTelegramUsernameForLookup(value),
  );
}

export function createHostedTelegramUsernameLookupKeyReadCandidates(
  value: string | null | undefined,
): string[] {
  return createHostedLookupKeyReadCandidates(
    "telegram-username",
    normalizeHostedTelegramUsernameForLookup(value),
  );
}

export function createHostedEmailLookupKey(value: string | null | undefined): string | null {
  return createHostedLookupKey("email", normalizeHostedEmailAddress(value));
}

export function createHostedEmailLookupKeyReadCandidates(
  value: string | null | undefined,
): string[] {
  return createHostedLookupKeyReadCandidates("email", normalizeHostedEmailAddress(value));
}


export function createHostedLinqChatLookupKey(value: string | number | null | undefined): string | null {
  return createHostedLookupKey("linq-chat", normalizeHostedOpaqueInput(value));
}

export function createHostedLinqChatLookupKeyReadCandidates(
  value: string | number | null | undefined,
): string[] {
  return createHostedLookupKeyReadCandidates("linq-chat", normalizeHostedOpaqueInput(value));
}

export function createHostedLinqMessageLookupKey(value: string | number | null | undefined): string | null {
  return createHostedLookupKey("linq-message", normalizeHostedOpaqueInput(value));
}

export function createHostedLinqMessageLookupKeyReadCandidates(
  value: string | number | null | undefined,
): string[] {
  return createHostedLookupKeyReadCandidates("linq-message", normalizeHostedOpaqueInput(value));
}

/**
 * Telegram message ids repeat across chats, so the blind index must cover the
 * chat too. Linq message ids are provider-global and keep their own namespace,
 * which also keeps the two channels' keys from ever colliding.
 */
function normalizeHostedTelegramMessageLookupInput(input: {
  chatId: string | number | null | undefined;
  messageId: string | number | null | undefined;
}): string | null {
  const chatId = normalizeHostedOpaqueInput(input.chatId);
  const messageId = normalizeHostedOpaqueInput(input.messageId);

  if (!chatId || !messageId) {
    return null;
  }
  return `${chatId}:${messageId}`;
}

export function createHostedTelegramMessageLookupKey(input: {
  chatId: string | number | null | undefined;
  messageId: string | number | null | undefined;
}): string | null {
  return createHostedLookupKey(
    "telegram-message",
    normalizeHostedTelegramMessageLookupInput(input),
  );
}

export function createHostedTelegramMessageLookupKeyReadCandidates(input: {
  chatId: string | number | null | undefined;
  messageId: string | number | null | undefined;
}): string[] {
  return createHostedLookupKeyReadCandidates(
    "telegram-message",
    normalizeHostedTelegramMessageLookupInput(input),
  );
}

export const HOSTED_EXTERNAL_THREAD_CHANNELS = [
  "email",
  "linq",
  "telegram",
] as const;

export type HostedExternalThreadChannel =
  (typeof HOSTED_EXTERNAL_THREAD_CHANNELS)[number];

export function createHostedExternalThreadLookupKey(input: {
  accountLookupKey: string | null | undefined;
  channel: string | null | undefined;
  threadId: string | number | null | undefined;
}): string | null {
  return createHostedLookupKey(
    "external-thread",
    normalizeHostedExternalThreadLookupInput(input),
  );
}

export function createHostedExternalThreadLookupKeyReadCandidates(input: {
  accountLookupKey: string | null | undefined;
  channel: string | null | undefined;
  threadId: string | number | null | undefined;
}): string[] {
  return createHostedLookupKeyReadCandidates(
    "external-thread",
    normalizeHostedExternalThreadLookupInput(input),
  );
}

export function createHostedExternalThreadIdentityLookupKey(input: {
  channel: string | null | undefined;
  threadId: string | number | null | undefined;
}): string | null {
  return createHostedLookupKey(
    "external-thread-identity",
    normalizeHostedExternalThreadIdentityLookupInput(input),
  );
}

export function createHostedExternalThreadIdentityLookupKeyReadCandidates(input: {
  channel: string | null | undefined;
  threadId: string | number | null | undefined;
}): string[] {
  return createHostedLookupKeyReadCandidates(
    "external-thread-identity",
    normalizeHostedExternalThreadIdentityLookupInput(input),
  );
}

export function isHostedExternalThreadChannel(
  value: string | null | undefined,
): value is HostedExternalThreadChannel {
  return normalizeHostedExternalThreadChannel(value) !== null;
}

export function createHostedStripeCustomerLookupKey(value: string | null | undefined): string | null {
  return createHostedLookupKey("stripe-customer", normalizeHostedOpaqueInput(value));
}

export function createHostedStripePriceLookupKey(value: string | null | undefined): string | null {
  return createHostedLookupKey("stripe-price", normalizeHostedOpaqueInput(value));
}

export function createHostedStripeCustomerLookupKeyReadCandidates(
  value: string | null | undefined,
): string[] {
  return createHostedLookupKeyReadCandidates("stripe-customer", normalizeHostedOpaqueInput(value));
}

export function createHostedStripeSubscriptionLookupKey(value: string | null | undefined): string | null {
  return createHostedLookupKey("stripe-subscription", normalizeHostedOpaqueInput(value));
}

export function createHostedStripeSubscriptionLookupKeyReadCandidates(
  value: string | null | undefined,
): string[] {
  return createHostedLookupKeyReadCandidates(
    "stripe-subscription",
    normalizeHostedOpaqueInput(value),
  );
}

export function createHostedStripeSubscriptionItemLookupKey(
  value: string | null | undefined,
): string | null {
  return createHostedLookupKey("stripe-subscription-item", normalizeHostedOpaqueInput(value));
}

export function createHostedStripeSubscriptionItemLookupKeyReadCandidates(
  value: string | null | undefined,
): string[] {
  return createHostedLookupKeyReadCandidates(
    "stripe-subscription-item",
    normalizeHostedOpaqueInput(value),
  );
}

export function createHostedStripeSubscriptionScheduleLookupKey(
  value: string | null | undefined,
): string | null {
  return createHostedLookupKey("stripe-subscription-schedule", normalizeHostedOpaqueInput(value));
}

export function createHostedStripeSubscriptionScheduleLookupKeyReadCandidates(
  value: string | null | undefined,
): string[] {
  return createHostedLookupKeyReadCandidates(
    "stripe-subscription-schedule",
    normalizeHostedOpaqueInput(value),
  );
}

export function createHostedStripeCheckoutSessionLookupKey(value: string | null | undefined): string | null {
  return createHostedLookupKey("stripe-checkout-session", normalizeHostedOpaqueInput(value));
}

export function createHostedStripeCheckoutSessionLookupKeyReadCandidates(
  value: string | null | undefined,
): string[] {
  return createHostedLookupKeyReadCandidates(
    "stripe-checkout-session",
    normalizeHostedOpaqueInput(value),
  );
}

export function createHostedStripeBillingEventLookupKey(value: string | null | undefined): string | null {
  return createHostedLookupKey("stripe-billing-event", normalizeHostedOpaqueInput(value));
}

export function createHostedStripeBillingEventLookupKeyReadCandidates(
  value: string | null | undefined,
): string[] {
  return createHostedLookupKeyReadCandidates(
    "stripe-billing-event",
    normalizeHostedOpaqueInput(value),
  );
}

export function hostedLookupKeyMatchesValue(input: {
  expectedLookupKey: string | null | undefined;
  kind: HostedBlindIndexKind;
  normalizedValue: string | null;
}): boolean {
  const expectedLookupKey = normalizeHostedOpaqueInput(input.expectedLookupKey);

  if (!expectedLookupKey || !input.normalizedValue) {
    return false;
  }

  return createHostedLookupKeyReadCandidates(input.kind, input.normalizedValue)
    .includes(expectedLookupKey);
}

export function hostedPhoneLookupKeyMatchesValue(
  phoneNumber: string | null | undefined,
  expectedLookupKey: string | null | undefined,
): boolean {
  return hostedLookupKeyMatchesValue({
    expectedLookupKey,
    kind: "phone",
    normalizedValue: normalizePhoneNumber(phoneNumber),
  });
}

export function hostedEmailLookupKeyMatchesValue(
  address: string | null | undefined,
  expectedLookupKey: string | null | undefined,
): boolean {
  return hostedLookupKeyMatchesValue({
    expectedLookupKey,
    kind: "email",
    normalizedValue: normalizeHostedEmailAddress(address),
  });
}

export function parseHostedBlindIndex(value: string | null | undefined): HostedBlindIndexParts | null {
  if (typeof value !== "string") {
    return null;
  }

  const match = value.trim().match(HOSTED_BLIND_INDEX_PATTERN);

  if (!match?.groups) {
    return null;
  }

  return {
    digest: match.groups.digest,
    kind: match.groups.kind,
    prefix: HOSTED_BLIND_INDEX_PREFIX,
    version: match.groups.version,
  };
}

export function readHostedContactPrivacyCurrentVersion(): string {
  return readHostedPrivacyKeyring().currentVersion;
}

/** An unpadded digest for opaque IDs whose wire format supplies its own prefix. */
export function createHostedOpaqueDigest(kind: string, value: string): string {
  return digestHostedPrivacyValue(kind, readHostedContactPrivacyCurrentVersion(), value, "base64url");
}

export function createHostedOpaqueIdentifier(
  kind: string,
  value: string | number | null | undefined,
): string | null {
  const normalized = normalizeHostedOpaqueInput(value);

  if (!normalized) {
    return null;
  }

  const currentVersion = readHostedContactPrivacyCurrentVersion();

  if (normalized.startsWith(`${HOSTED_OPAQUE_ID_PREFIX}:${kind}:${currentVersion}:`)) {
    return normalized;
  }

  if (normalized.startsWith(`${HOSTED_OPAQUE_ID_PREFIX}:`)) {
    return normalized;
  }

  return `${HOSTED_OPAQUE_ID_PREFIX}:${kind}:${currentVersion}:${digestHostedPrivacyValue(kind, currentVersion, normalized)}`;
}

export function readHostedPhoneHint(value: string | null | undefined): string {
  const normalized = normalizeHostedOpaqueInput(value);

  if (normalized && MASKED_PHONE_HINT_PATTERN.test(normalized)) {
    return normalized;
  }

  return maskPhoneNumber(normalized);
}

function normalizeHostedExternalThreadLookupInput(input: {
  accountLookupKey: string | null | undefined;
  channel: string | null | undefined;
  threadId: string | number | null | undefined;
}): string | null {
  const accountLookupKey = normalizeHostedOpaqueInput(input.accountLookupKey);
  const channel = normalizeHostedExternalThreadChannel(input.channel);
  const threadId = normalizeHostedOpaqueInput(input.threadId);

  return accountLookupKey && channel && threadId
    ? `${channel}:${accountLookupKey}:${threadId}`
    : null;
}

function normalizeHostedExternalThreadIdentityLookupInput(input: {
  channel: string | null | undefined;
  threadId: string | number | null | undefined;
}): string | null {
  const channel = normalizeHostedExternalThreadChannel(input.channel);
  const threadId = normalizeHostedOpaqueInput(input.threadId);

  return channel && threadId ? `${channel}:${threadId}` : null;
}

function normalizeHostedExternalThreadChannel(
  value: string | null | undefined,
): HostedExternalThreadChannel | null {
  const normalized = value?.trim().toLowerCase() ?? "";

  switch (normalized) {
    case "email":
    case "linq":
    case "telegram":
      return normalized;
    default:
      return null;
  }
}

function createHostedLookupKey(
  kind: HostedBlindIndexKind,
  normalizedValue: string | null,
): string | null {
  if (!normalizedValue) {
    return null;
  }

  const { currentVersion } = readHostedPrivacyKeyring();
  return createHostedBlindIndex(kind, normalizedValue, currentVersion);
}

function createHostedLookupKeyReadCandidates(
  kind: HostedBlindIndexKind,
  normalizedValue: string | null,
): string[] {
  if (!normalizedValue) {
    return [];
  }

  const { readVersions } = readHostedPrivacyKeyring();
  return [...new Set(readVersions.map((version) => createHostedBlindIndex(kind, normalizedValue, version)))];
}

function createHostedBlindIndex(
  kind: HostedBlindIndexKind,
  value: string,
  version: string,
): string {
  return `${HOSTED_BLIND_INDEX_PREFIX}:${kind}:${version}:${digestHostedPrivacyValue(kind, version, value)}`;
}

function digestHostedPrivacyValue(kind: string, version: string, value: string, encoding: "hex" | "base64url" = "hex"): string {
  return createHmac("sha256", deriveHostedPrivacyKey(`blind-index:${kind}`, version))
    .update(value)
    .digest(encoding);
}

function deriveHostedPrivacyKey(purpose: string, version: string): Buffer {
  const keyMaterial = readHostedPrivacyKeyring().keysByVersion[version];

  if (!keyMaterial) {
    throw new TypeError(`Hosted contact privacy keyring is missing ${version}.`);
  }

  return createHmac("sha256", keyMaterial)
    .update(`hosted-contact-privacy:${version}:${purpose}`)
    .digest();
}

function readHostedPrivacyKeyring(): {
  currentVersion: string;
  keysByVersion: Readonly<Record<string, Buffer>>;
  readVersions: readonly string[];
} {
  return readHostedContactPrivacyKeyring(process.env);
}

export function createHostedTelegramPollLookupKey(value: string): string | null {
  return createHostedLookupKey("telegram-poll", normalizeHostedOpaqueInput(value));
}

export function createHostedTelegramPollLookupKeyReadCandidates(value: string): string[] {
  return createHostedLookupKeyReadCandidates("telegram-poll", normalizeHostedOpaqueInput(value));
}

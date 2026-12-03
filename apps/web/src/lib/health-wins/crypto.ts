import "server-only";
import {
  openHostedUserSecureBoxBytes,
  openHostedUserSecureBoxStrings,
  sealHostedUserSecureBoxBytes,
  sealHostedUserSecureBoxStrings,
} from "../hosted-crypto/secure-box";
import type { FrozenHealthCard } from "./card-options";

const scope = "health-post";
const lane = "hosted-member-private-field";

export interface HealthSealTarget {
  memberId: string;
  table: "health_you_cache" | "health_age_week" | "health_profile_pin" | "health_commitment" | "health_activity" | "health_post" | "health_post_comment" | "health_post_attachment" | "health_win_set";
  rowId: string;
  field: string;
}

function aad({ table, rowId, field }: HealthSealTarget) {
  return { purpose: scope, table, rowId, field };
}

type HealthTextEntry = HealthSealTarget & { value: string };

/** One write belongs to one author. Unwrap the root once, before acquiring a database lock. */
export async function sealHealthTexts(entries: readonly HealthTextEntry[], signal?: AbortSignal): Promise<string[]> {
  if (!entries.length) return [];
  const memberId = entries[0].memberId;
  if (entries.some(entry => entry.memberId !== memberId)) throw new Error("Mixed health content owners in one write.");
  return sealHostedUserSecureBoxStrings({
    lane, userId: memberId, signal,
    entries: entries.map(entry => ({ aad: aad(entry), scope, value: entry.value })),
  });
}

function openFields(entries: readonly HealthTextEntry[], signal?: AbortSignal, invalidValue?: "return-null") {
  return openHostedUserSecureBoxStrings({
    lane, signal, invalidValue,
    entries: entries.map(entry => ({ aad: aad(entry), scope, userId: entry.memberId, value: entry.value })),
  });
}

export async function openHealthTexts(entries: readonly HealthTextEntry[], signal?: AbortSignal): Promise<string[]> {
  if (!entries.length) return [];
  const values = await openFields(entries, signal);
  return values.map(value => {
    if (value === null) throw new Error("Missing sealed health content.");
    return value;
  });
}

/** Unreadable stored values come back null; root and provider failures still throw. */
export async function openHealthTextsOrNull(entries: readonly HealthTextEntry[], signal?: AbortSignal) {
  return entries.length ? openFields(entries, signal, "return-null") : [];
}

/** The list reader omits the entire post if any field is unreadable. */
export async function openHealthPostPageTexts(entries: readonly HealthTextEntry[]) {
  return entries.length ? openFields(entries, undefined, "return-null") : [];
}

function photoBinding(memberId: string, id: string) {
  return { lane, scope, userId: memberId, aad: aad({ memberId, table: "health_post_attachment", rowId: id, field: "bytes" }) } as const;
}

export function sealHealthPhoto({ memberId, id, value }: { memberId: string; id: string; value: Uint8Array }) {
  return sealHostedUserSecureBoxBytes({ ...photoBinding(memberId, id), value });
}

export function openHealthPhoto({ memberId, id, value }: { memberId: string; id: string; value: string }) {
  return openHostedUserSecureBoxBytes({ ...photoBinding(memberId, id), value });
}

/** A post's frozen cards. Each is sealed at its position. */
export async function openHealthPostCards(memberId: string, postId: string, encrypted: readonly string[]) {
  const target = { memberId, table: "health_post", rowId: postId } as const;
  const opened = await openHealthTexts(encrypted.map((value, index) => ({ ...target, field: `card:${index}`, value })));
  return opened.map(text => JSON.parse(text) as FrozenHealthCard);
}

// A run post's painting, bound to its author and post.
function paintingBinding(memberId: string, postId: string) {
  return { lane, scope, userId: memberId, aad: aad({ memberId, table: "health_post", rowId: postId, field: "painting" }) } as const;
}

export function sealHealthPainting({ memberId, postId, value }: { memberId: string; postId: string; value: Uint8Array }) {
  return sealHostedUserSecureBoxBytes({ ...paintingBinding(memberId, postId), value });
}

export function openHealthPainting({ memberId, postId, value }: { memberId: string; postId: string; value: string }) {
  return openHostedUserSecureBoxBytes({ ...paintingBinding(memberId, postId), value });
}

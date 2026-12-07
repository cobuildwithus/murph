import "server-only";

import {
  openHostedUserSecureBoxBytes,
  openHostedUserSecureBoxStrings,
  sealHostedUserSecureBoxBytes,
  sealHostedUserSecureBoxString,
  sealHostedUserSecureBoxStrings,
} from "../hosted-crypto/secure-box";

/**
 * Game words (names, tasks, stakes, labels, captions, workout data, report notes) are
 * sealed under one member's key and bound to where they're stored. Seal
 * before a transaction starts; the key unwrap can call KMS.
 */
export interface GameSealTarget {
  /** Whose key: the profile owner, the game's creator, the poster, the label owner. */
  memberId: string;
  table: "game" | "game_contact_label" | "game_entry" | "game_profile" | "game_report" | "game_reply";
  /** Labels bind to their owner, so an invite's label can move to its row as-is. */
  rowId: string;
  field: string;
}

const LANE = "hosted-member-private-field" as const;
const SCOPE = "weekly-game";

function aad(target: GameSealTarget) {
  return { field: target.field, purpose: SCOPE, rowId: target.rowId, table: target.table };
}

export async function sealGameText(target: GameSealTarget, value: string | null | undefined): Promise<string | null> {
  return sealHostedUserSecureBoxString({ aad: aad(target), lane: LANE, scope: SCOPE, userId: target.memberId, value });
}

/** Seal the present fields with one owner root and keep absent fields in position. */
export async function sealGameTexts(memberId: string, fields: readonly (Omit<GameSealTarget, "memberId"> & { value: string | null | undefined })[]) {
  const values = await sealHostedUserSecureBoxStrings({ lane: LANE, userId: memberId,
    entries: fields.flatMap(field => field.value == null ? [] : [{ aad: aad({ ...field, memberId }), scope: SCOPE, value: field.value }]),
  });
  let index = 0;
  return fields.map(field => field.value == null ? null : values[index++]);
}

/** `return-null` reads an unreadable stored value as null; a key or provider failure still fails the batch. */
export async function openGameTexts(
  entries: ReadonlyArray<GameSealTarget & { value: string | null | undefined }>,
  signal?: AbortSignal,
  invalidValue?: "return-null",
): Promise<Array<string | null>> {
  signal?.throwIfAborted();
  if (entries.length === 0) return [];
  const values = await openHostedUserSecureBoxStrings({
    entries: entries.map((entry) => ({ aad: aad(entry), scope: SCOPE, userId: entry.memberId, value: entry.value })),
    lane: LANE,
    signal,
    invalidValue,
  });
  signal?.throwIfAborted();
  return values;
}

/** A photo is sealed under its uploader's key and bound to its own content key. */
function mediaAad(key: string) {
  return { field: "bytes", purpose: SCOPE, rowId: key, table: "game_media" };
}

export async function sealGameMedia(input: { bytes: Uint8Array; key: string; ownerMemberId: string }): Promise<string> {
  return sealHostedUserSecureBoxBytes({ aad: mediaAad(input.key), lane: LANE, scope: SCOPE, userId: input.ownerMemberId, value: input.bytes });
}

export async function openGameMedia(input: { envelope: string; key: string; ownerMemberId: string }): Promise<Uint8Array> {
  return openHostedUserSecureBoxBytes({ aad: mediaAad(input.key), lane: LANE, scope: SCOPE, userId: input.ownerMemberId, value: input.envelope });
}

export function labelTarget(ownerMemberId: string, field: "name" | "relationship"): GameSealTarget {
  return { field, memberId: ownerMemberId, rowId: ownerMemberId, table: "game_contact_label" };
}

import "server-only";

import { createHash, randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { HostedNativeMemberAuth } from "../better-auth/native-auth";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { assertGameMemberAuthCurrentForRead, assertGameMemberAuthCurrentTx } from "../game/http/auth";
import { progressMediaStore, purgeProgressMedia } from "../game/progress/media-store";
import { hostedOnboardingError } from "../hosted-onboarding/errors";
import { HOSTED_ONBOARDING_TRANSACTION_OPTIONS, lockHostedMemberRow, readHostedMemberSuspensionAfterLockTx } from "../hosted-onboarding/shared";
import { getPrisma } from "../prisma";
import { newPrivateImageKey, purgePrivateImage, signedPrivateImage, stagePrivateImage, type PrivateImageVariant } from "../private-images";
import { findVisibleHealthPost } from "./audience";
import { openHealthPhoto, openHealthTexts } from "./crypto";

type CleanupDb = Pick<PrismaClient, "healthPostAttachment">;
const maxUnpublishedPhotos = 20;
export const attachmentKeys = { id: true, memberId: true, imageKey: true, migrationImageKey: true, storageKeyEncrypted: true } as const;
type AttachmentKeys = Prisma.HealthPostAttachmentGetPayload<{ select: typeof attachmentKeys }>;
const keyField = (memberId: string, id: string, value: string) => ({
  memberId, table: "health_post_attachment", rowId: id, field: "storage_key", value,
} as const);
const missing = () => hostedOnboardingError({
  code: "HEALTH_PHOTO_NOT_FOUND", httpStatus: 404, message: "That photo is unavailable.",
});
const conflict = () => hostedOnboardingError({
  code: "HEALTH_PHOTO_CONFLICT", httpStatus: 409, message: "That photo has changed. Choose another photo.",
});

async function withUploadAuthority<T>(auth: HostedNativeMemberAuth, run: (tx: Prisma.TransactionClient) => Promise<T>) {
  return getPrisma().$transaction(async tx => {
    // Current session proof locks the member, fencing registration against account suspension.
    await assertGameMemberAuthCurrentTx(auth, tx);
    await assertBrowserVaultMemberAuthority({ memberId: auth.member.id, prisma: tx });
    return run(tx);
  }, HOSTED_ONBOARDING_TRANSACTION_OPTIONS);
}

/** Reserved keys survive failed uploads. The same owner and UUID can retry the store's immutable write. */
export async function uploadHealthPhoto(auth: HostedNativeMemberAuth, id: string, bytes: Uint8Array): Promise<void> {
  const memberId = auth.member.id;
  const proposedKey = newPrivateImageKey();
  const row = await withUploadAuthority(auth, async tx => {
    const reserved = { id, memberId, kind: "photo", imageKey: proposedKey, migrationImageKey: null, storageKeyEncrypted: null };
    const created = await tx.healthPostAttachment.createMany({ data: [{ ...reserved, status: "pending" }], skipDuplicates: true });
    if (!created.count) {
      return tx.healthPostAttachment.findFirst({ where: { id, memberId, kind: "photo", status: { not: "retired" } }, select: attachmentKeys });
    }
    // The member lock serializes reservations. An excess insert rolls back before any bytes reach storage.
    const unpublished = await tx.healthPostAttachment.count({
      where: { memberId, kind: "photo", postId: null, status: { in: ["pending", "ready"] } }, take: maxUnpublishedPhotos + 1,
    });
    if (unpublished > maxUnpublishedPhotos) throw hostedOnboardingError({
      code: "HEALTH_PHOTO_LIMIT", httpStatus: 409, message: "Post or discard an uploaded photo before adding another.",
    });
    return reserved;
  });
  if (!row) throw conflict();
  let imageKey = row.imageKey;
  if (!imageKey) {
    // A pre-deploy draft may have reserved its R2 key but never uploaded bytes.
    const legacy = await legacyPhotoObject(row);
    if (legacy && legacy.hash !== createHash("sha256").update(bytes).digest("hex")) throw conflict();
    if (!legacy) {
      const claimed = await withUploadAuthority(auth, tx => tx.healthPostAttachment.updateMany({
        where: { ...row, migrationImageKey: null, status: "pending" }, data: { imageKey: proposedKey },
      }));
      if (!claimed.count) throw conflict();
      imageKey = proposedKey;
    }
  }
  if (imageKey) await stagePrivateImage(memberId, imageKey, bytes);
  await withUploadAuthority(auth, async tx => {
    const identity = { id: row.id, memberId, imageKey, kind: "photo" };
    const changed = await tx.healthPostAttachment.updateMany({ where: { ...identity, status: "pending" }, data: { status: "ready" } });
    if (changed.count) return;
    if (!await tx.healthPostAttachment.findFirst({ where: { ...identity, status: { in: ["ready", "published"] } }, select: { id: true } })) throw conflict();
  });
}

/** Called by the post creator in the same transaction as its insert. */
export async function publishHealthAttachmentTx(tx: Prisma.TransactionClient, memberId: string, postId: string, id: string) {
  const result = await tx.healthPostAttachment.updateMany({
    where: { memberId, id, kind: "photo", postId: null, status: "ready" }, data: { postId, status: "published" },
  });
  if (!result.count) throw conflict();
}

export async function retireHealthPostAttachmentTx(tx: Prisma.TransactionClient, memberId: string, postId: string, kind?: "painting") {
  await tx.healthPostAttachment.updateMany({ where: { memberId, postId, kind, status: { not: "retired" } }, data: { status: "retired" } });
}

async function legacyPhotoKey(row: AttachmentKeys) {
  if (!row.storageKeyEncrypted) throw missing();
  const [key] = await openHealthTexts([keyField(row.memberId, row.id, row.storageKeyEncrypted)]);
  return key!;
}

async function legacyPhotoObject(row: AttachmentKeys) {
  return progressMediaStore().readProgressPic({ userId: row.memberId, mediaId: await legacyPhotoKey(row) });
}

export async function readLegacyHealthPhoto(row: AttachmentKeys) {
  const stored = await legacyPhotoObject(row);
  if (!stored) return null;
  return openHealthPhoto({ memberId: row.memberId, id: row.id, value: stored.envelope });
}

export async function purgeLegacyHealthPhoto(row: AttachmentKeys) {
  await purgeProgressMedia(row.memberId, await legacyPhotoKey(row));
}

/** Both locators remain replayable until both purges succeed. */
export async function purgeRetiredHealthAttachment(db: CleanupDb, row: AttachmentKeys) {
  if (row.migrationImageKey) await purgePrivateImage(row.memberId, row.migrationImageKey);
  if (row.imageKey) await purgePrivateImage(row.memberId, row.imageKey);
  if (row.storageKeyEncrypted) await purgeLegacyHealthPhoto(row);
  return db.healthPostAttachment.deleteMany({ where: { ...row, status: "retired" } });
}

export async function purgeRetiredHealthAttachments(memberId: string, postId: string) {
  const db = getPrisma();
  const take = 50;
  for (;;) {
    const rows = await db.healthPostAttachment.findMany({ where: { memberId, postId, status: "retired" }, select: attachmentKeys, take });
    for (const row of rows) await purgeRetiredHealthAttachment(db, row);
    if (rows.length < take) return;
  }
}

/** A retry fences any unfinished stage. Its late publisher can only update its own pending row. */
export async function cleanPaintingReservations(memberId: string, postId: string) {
  await getPrisma().healthPostAttachment.updateMany({
    where: { memberId, postId, kind: "painting", status: "pending" }, data: { status: "retired" },
  });
  await purgeRetiredHealthAttachments(memberId, postId);
}

export async function reservePainting(memberId: string, postId: string, version: number, paintingEncrypted: string | null) {
  const slot = { id: randomUUID(), memberId, postId, kind: "painting", imageKey: newPrivateImageKey() };
  return getPrisma().$transaction(async tx => {
    await lockHostedMemberRow(tx, memberId, { noKeyUpdate: true });
    if (await readHostedMemberSuspensionAfterLockTx(tx, memberId) !== "active") return null;
    // Serialize admission with route removal and deletion, in parent then attachment order.
    const post = await tx.healthPost.updateMany({
      where: { id: postId, authorMemberId: memberId, deletedAt: null, version, paintingEncrypted }, data: { version },
    });
    if (!post.count) return null;
    const reserved = await tx.healthPostAttachment.createMany({ data: [{ ...slot, status: "pending" }], skipDuplicates: true });
    return reserved.count ? slot : null;
  });
}

type PaintingSlot = NonNullable<Awaited<ReturnType<typeof reservePainting>>>;

export function publishPainting(slot: PaintingSlot, version: number, paintingEncrypted: string | null) {
  return getPrisma().$transaction(async tx => {
    const pending = { id: slot.id, imageKey: slot.imageKey, status: "pending" };
    const updated = await tx.healthPost.updateMany({
      where: { id: slot.postId, authorMemberId: slot.memberId, deletedAt: null, version, paintingEncrypted, attachments: { some: pending } },
      data: paintingEncrypted === null ? { version } : { paintingEncrypted: null },
    });
    if (!updated.count) return false;
    // A concurrent retirement rolls back the parent update too.
    await tx.healthPostAttachment.update({ where: pending, data: { status: "published" } });
    return true;
  });
}

export async function discardPaintingReservation(slot: PaintingSlot) {
  await getPrisma().healthPostAttachment.updateMany({
    where: { id: slot.id, status: "pending" }, data: { status: "retired" },
  });
  await purgeRetiredHealthAttachments(slot.memberId, slot.postId);
}

/** The composer can discard an unfinished upload even after consent withdrawal. Published photos retire with their post. */
export async function discardHealthPhoto(auth: HostedNativeMemberAuth, id: string) {
  const memberId = auth.member.id, db = getPrisma();
  const row = await db.$transaction(async tx => {
    await assertGameMemberAuthCurrentTx(auth, tx);
    const row = await tx.healthPostAttachment.findFirst({ where: { id, memberId, kind: "photo" }, select: { ...attachmentKeys, postId: true } });
    if (!row) return null;
    if (row.postId) throw hostedOnboardingError({
      code: "HEALTH_PHOTO_PUBLISHED", httpStatus: 409, message: "Delete the post to remove its photo.",
    });
    const retired = await tx.healthPostAttachment.updateMany({ where: row, data: { status: "retired" } });
    if (!retired.count) throw conflict();
    return row;
  });
  if (row) await purgeRetiredHealthAttachment(db, row);
}

export async function readHealthPhoto(auth: HostedNativeMemberAuth, id: string, variant: PrivateImageVariant) {
  const db = getPrisma(), viewerId = auth.member.id;
  const row = await db.healthPostAttachment.findFirst({ where: { id, kind: "photo", status: "published" }, select: { ...attachmentKeys, postId: true } });
  if (!row?.postId) throw missing();
  const postId = row.postId;
  const post = await findVisibleHealthPost(db, viewerId, postId);
  if (!post || post.authorMemberId !== row.memberId) throw missing();

  const image = row.imageKey ? await signedPrivateImage(row.memberId, row.imageKey, variant) : await readLegacyHealthPhoto(row);
  if (!image) throw missing();
  try {
    await db.$transaction(async tx => {
      await assertGameMemberAuthCurrentForRead(auth, tx);
      const bound = await tx.healthPostAttachment.findFirst({ where: { ...row, status: "published" }, select: { id: true } });
      const current = bound && await findVisibleHealthPost(tx, viewerId, postId);
      if (!current || current.authorMemberId !== row.memberId || current.version !== post.version) throw missing();
    });
    return image;
  } catch (error) {
    if (image instanceof Uint8Array) image.fill(0);
    throw error;
  }
}

/** Account suspension has fenced new registrations. Purge a bounded page before any cascade or key destruction. */
export async function deleteHealthAttachmentsForAccount(memberIds: readonly string[], db: CleanupDb) {
  const pageSize = 50;
  for (const memberId of memberIds) {
    const rows = await db.healthPostAttachment.findMany({
      where: { memberId }, orderBy: { id: "asc" }, take: pageSize + 1, select: { id: true },
    });
    if (rows.length === 0) continue;
    const page = rows.slice(0, pageSize);
    const retired = await db.healthPostAttachment.updateManyAndReturn({
      where: { memberId, id: { in: page.map(row => row.id) } }, data: { status: "retired" }, select: attachmentKeys,
    });
    for (const row of retired) await purgeRetiredHealthAttachment(db, row);
    if (rows.length > pageSize) throw hostedOnboardingError({
      code: "HEALTH_PHOTO_CLEANUP_PENDING", httpStatus: 503, retryable: true,
      message: "Photo cleanup is underway. Retry account deletion.",
    });
  }
}

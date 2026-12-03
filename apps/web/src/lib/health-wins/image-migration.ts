import "server-only";
import { getPrisma } from "../prisma";
import { newPrivateImageKey, purgePrivateImage, signedPrivateImage, stagePrivateImage } from "../private-images";
import { openHealthPainting } from "./crypto";
import {
  attachmentKeys, cleanPaintingReservations, discardPaintingReservation, publishPainting,
  purgeLegacyHealthPhoto, purgeRetiredHealthAttachment, readLegacyHealthPhoto, reservePainting,
} from "./media";

async function stageVerified(memberId: string, key: string, bytes: Uint8Array) {
  try {
    await stagePrivateImage(memberId, key, bytes);
  } finally {
    bytes.fill(0);
  }
  const delivery = await signedPrivateImage(memberId, key, "photo");
  if (!delivery) throw new Error("Staged image is unavailable.");
  try {
    const response = await fetch(delivery.url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000) });
    await response.body?.cancel();
    if (response.status === 200 && /^image\//iu.test(response.headers.get("content-type") ?? "")) return;
  } catch {
    // Fetch errors may contain the signed URL.
  }
  throw new Error("Staged image delivery could not be verified.");
}

// More than the 20 draft slots, so pending legacy uploads with no bytes cannot hide live photos.
const pageSize = 25;
const photosToMove = (memberId: string) => getPrisma().healthPostAttachment.findMany({
  where: { memberId, kind: "photo", storageKeyEncrypted: { not: null } },
  select: { ...attachmentKeys, status: true }, orderBy: { id: "asc" }, take: pageSize,
});

async function migratePhoto(row: Awaited<ReturnType<typeof photosToMove>>[number]) {
  const db = getPrisma();
  if (row.status === "retired") {
    const removed = await purgeRetiredHealthAttachment(db, row);
    return removed.count ? "purged" : "skipped";
  }
  let imageKey = row.imageKey;
  if (!imageKey) {
    const bytes = await readLegacyHealthPhoto(row);
    // An interrupted old upload with no bytes can still be resumed by the composer.
    if (!bytes && row.status === "pending") return "pending";
    if (!bytes) throw new Error("Legacy photo is unavailable.");
    imageKey = row.migrationImageKey ?? newPrivateImageKey();
    const live = { id: row.id, memberId: row.memberId, kind: "photo", imageKey: null,
      storageKeyEncrypted: row.storageKeyEncrypted, status: { not: "retired" } };
    if (!row.migrationImageKey) {
      const reserved = await db.healthPostAttachment.updateMany({
        where: { ...live, migrationImageKey: null }, data: { migrationImageKey: imageKey },
      });
      if (!reserved.count) {
        bytes.fill(0);
        return "skipped";
      }
    }
    // Reuse this exclusive key after interruption. It cannot be served before verification.
    await stageVerified(row.memberId, imageKey, bytes);
    const changed = await db.healthPostAttachment.updateMany({
      where: { ...live, migrationImageKey: imageKey }, data: { imageKey, migrationImageKey: null },
    });
    if (!changed.count) {
      // A concurrent retry can have elected the very same reservation.
      const winner = await db.healthPostAttachment.findUnique({ where: { id: row.id }, select: { imageKey: true } });
      if (winner?.imageKey !== imageKey) await purgePrivateImage(row.memberId, imageKey);
      return "skipped";
    }
  }
  await purgeLegacyHealthPhoto(row);
  const cleared = await db.healthPostAttachment.updateMany({
    where: { id: row.id, memberId: row.memberId, imageKey, storageKeyEncrypted: row.storageKeyEncrypted, status: { not: "retired" } },
    data: { storageKeyEncrypted: null },
  });
  return cleared.count ? "migrated" : "skipped";
}

async function migratePainting(memberId: string, postId: string) {
  // Open one inline JPEG at a time, at the same version used to publish its replacement.
  const post = await getPrisma().healthPost.findFirst({
    where: { id: postId, authorMemberId: memberId, deletedAt: null },
    select: { id: true, version: true, paintingEncrypted: true },
  });
  if (!post?.paintingEncrypted) return false;
  await cleanPaintingReservations(memberId, post.id);
  const slot = await reservePainting(memberId, post.id, post.version, post.paintingEncrypted);
  if (!slot) return false;
  let published = false;
  try {
    const bytes = await openHealthPainting({ memberId, postId: post.id, value: post.paintingEncrypted });
    await stageVerified(memberId, slot.imageKey, bytes);
    published = await publishPainting(slot, post.version, post.paintingEncrypted);
    return published;
  } finally {
    if (!published) await discardPaintingReservation(slot);
  }
}

export async function migrateHealthImages(memberId: string) {
  const photos = { migrated: 0, purged: 0, pending: 0, skipped: 0 };
  for (const row of await photosToMove(memberId)) photos[await migratePhoto(row)]++;
  const posts = await getPrisma().healthPost.findMany({
    where: { authorMemberId: memberId, deletedAt: null, paintingEncrypted: { not: null } },
    select: { id: true }, orderBy: { id: "asc" }, take: pageSize,
  });
  let paintings = 0;
  for (const post of posts) if (await migratePainting(memberId, post.id)) paintings++;
  return { photos, paintings };
}

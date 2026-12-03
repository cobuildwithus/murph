import 'server-only';
import type { Prisma, PrismaClient } from '@prisma/client';
import { hostedOnboardingError } from '../../hosted-onboarding/errors';
import { purgePrivateImage } from '../../private-images';
import { purgeProgressMedia, shareMediaKeys, type ShareMediaKeys } from './media-store';

const MAX_SHARES = 10_000;
type ShareCleanupDb = { gameProgressShare: Pick<PrismaClient['gameProgressShare'], 'count' | 'updateManyAndReturn'> };
type ShareOwner = { memberId: string };
type PhotoDb = { gameProgressSharePhoto: Pick<PrismaClient['gameProgressSharePhoto'], 'findMany' | 'updateMany' | 'deleteMany'> };

async function checkShareCount(db: ShareCleanupDb, where: ShareOwner) {
  const count = await db.gameProgressShare.count({ where, take: MAX_SHARES + 1 });
  if (count > MAX_SHARES) throw hostedOnboardingError({ code: 'PROGRESS_SHARE_DELETION_INCOMPLETE', httpStatus: 503,
    retryable: true, message: 'Picture cleanup could not load completely. Try again.' });
}

// Capture both keys at retirement, including any image elected by a concurrent migration.
function retireShares(db: ShareCleanupDb, where: ShareOwner) {
  return db.gameProgressShare.updateManyAndReturn({ where, data: { status: 'retired' }, select: shareMediaKeys });
}

/** Caller holds the member fence. Retired rows retain keys for explicit cleanup replay. */
export async function retireProgressSharesTx(tx: Prisma.TransactionClient, where: ShareOwner) {
  await checkShareCount(tx, where);
  return retireShares(tx, where);
}

export async function purgeProgressShareMedia(memberId: string, row: ShareMediaKeys) {
  if (row.imageKey) await purgePrivateImage(memberId, row.imageKey);
  await purgeProgressMedia(memberId, row.storageKey);
}

export async function purgeProgressShares(memberId: string, rows: readonly ShareMediaKeys[]): Promise<void> {
  for (const row of rows) await purgeProgressShareMedia(memberId, row);
}

/** Suspension has fenced admission. Purge all derived keys before member cascades. */
export async function deleteProgressSharesForAccount(memberIds: readonly string[], db: ShareCleanupDb): Promise<void> {
  for (const memberId of memberIds) await checkShareCount(db, { memberId });
  for (const memberId of memberIds) await purgeProgressShares(memberId, await retireShares(db, { memberId }));
}

// The medal photo's copies (share-photo.ts). Rows are forgotten only once their bytes are purged.

/** Turn off: the caller holds the member fence and purges after commit. */
export async function retireSharePhotosTx(tx: Prisma.TransactionClient, memberId: string): Promise<void> {
  await tx.gameProgressSharePhoto.updateMany({ where: { memberId, status: { not: 'retired' } }, data: { status: 'retired' } });
}

/** Purges each retired copy, then forgets it. Tombstones keep a deleted key from coming back. */
export async function purgeRetiredSharePhotos(memberId: string, db: PhotoDb) {
  let purged = 0;
  for (;;) {
    const rows = await db.gameProgressSharePhoto.findMany({ where: { memberId, status: 'retired' }, select: shareMediaKeys, take: 100 });
    if (rows.length === 0) return purged;
    for (const row of rows) {
      await purgeProgressShareMedia(memberId, row);
      purged += (await db.gameProgressSharePhoto.deleteMany({ where: { storageKey: row.storageKey, status: 'retired' } })).count;
    }
  }
}

/** Suspension has fenced admission. Purge every copy before member cascades. */
export async function deleteSharePhotosForAccount(memberIds: readonly string[], db: PhotoDb): Promise<void> {
  for (const memberId of memberIds) {
    await db.gameProgressSharePhoto.updateMany({ where: { memberId }, data: { status: 'retired' } });
    await purgeRetiredSharePhotos(memberId, db);
  }
}

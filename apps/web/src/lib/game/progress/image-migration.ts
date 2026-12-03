import 'server-only';
import { getPrisma } from '../../prisma';
import { newPrivateImageKey, purgePrivateImage, stageVerified } from '../../private-images';
import { openProgressShareMedia, purgeProgressMedia, shareMediaKeys, type ShareMediaKeys } from './media-store';
import { purgeProgressShareMedia, purgeRetiredSharePhotos } from './share-cleanup';

async function migrateLiveImage(memberId: string, row: ShareMediaKeys, status: 'current' | 'ready') {
  if (row.imageKey) {
    // The primary key is also the legacy locator. Repeat the purge even after an acknowledgement was lost.
    await purgeProgressMedia(memberId, row.storageKey);
    return 'skipped';
  }

  const bytes = await openProgressShareMedia(memberId, row, status === 'current' ? 'game_progress_share_photo' : 'game_progress_share');
  if (!bytes) throw new Error('Legacy medal image is unavailable.');
  const imageKey = newPrivateImageKey();
  try {
    await stageVerified(memberId, imageKey, bytes);
  } catch (error) {
    await purgePrivateImage(memberId, imageKey);
    throw error;
  }

  const db = getPrisma();
  const change = { where: { memberId, storageKey: row.storageKey, imageKey: null, status }, data: { imageKey } };
  const elected = status === 'current' ? await db.gameProgressSharePhoto.updateMany(change) : await db.gameProgressShare.updateMany(change);
  if (!elected.count) {
    await purgePrivateImage(memberId, imageKey);
    return 'skipped';
  }
  await purgeProgressMedia(memberId, row.storageKey);
  return 'migrated';
}

export async function migrateMedalImages(memberId: string) {
  const db = getPrisma();
  const medalPhotos = { migrated: 0, purged: await purgeRetiredSharePhotos(memberId, db), skipped: 0 };
  const photo = await db.gameProgressSharePhoto.findFirst({ where: { memberId, status: 'current' }, select: shareMediaKeys });
  if (photo) medalPhotos[await migrateLiveImage(memberId, photo, 'current')]++;

  const medalPictures = { migrated: 0, purged: 0, skipped: 0 };
  const rows = await db.gameProgressShare.findMany({
    where: { memberId, status: { in: ['ready', 'retired', 'failed'] } },
    select: { ...shareMediaKeys, status: true }, orderBy: { storageKey: 'asc' }, take: 10_001,
  });
  if (rows.length > 10_000) throw new Error('Medal picture migration exceeds the account share limit.');
  for (const row of rows) {
    if (row.status === 'ready') medalPictures[await migrateLiveImage(memberId, row, 'ready')]++;
    else {
      await purgeProgressShareMedia(memberId, row);
      medalPictures.purged++;
    }
  }
  return { medalPhotos, medalPictures };
}

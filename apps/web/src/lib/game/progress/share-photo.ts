import 'server-only';
import sharp from 'sharp';
import { randomBytes } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { newPrivateImageKey, signedPrivateImage, stagePrivateImage, type PrivateImageVariant } from '../../private-images';
import { hostedOnboardingError } from '../../hosted-onboarding/errors';
import { HOSTED_ONBOARDING_TRANSACTION_OPTIONS, lockHostedMemberRow } from '../../hosted-onboarding/shared';
import { getPrisma } from '../../prisma';
import { readGameMedia } from '../media';
import { openProgressShareMedia, shareMediaKeys, type ShareMediaKeys } from './media-store';
import { purgeRetiredSharePhotos } from './share-cleanup';
import { readProgressShareConsent } from './share-consent';
import { prepareShareJpeg } from './share-image';
import type { BeforeProgressMutation } from './state';

/** Where the medal photo comes from. The server resolves profile and post keys itself. */
export type SharePhotoSource = { from: 'profile' } | { from: 'post'; entryId: string } | { from: 'bytes'; bytes: Uint8Array };

const noPhoto = () => hostedOnboardingError({ code: 'PROGRESS_SHARE_PHOTO_NOT_FOUND', httpStatus: 404, message: 'That photo is not available.' });
const unavailable = () => hostedOnboardingError({ code: 'PROGRESS_SHARE_PHOTO_UNAVAILABLE', httpStatus: 503, retryable: true,
  message: 'Your photo could not be saved. Try again.' });
const turnedOff = () => hostedOnboardingError({ code: 'PROGRESS_SHARE_PHOTO_OFF', httpStatus: 409, message: 'Pictures of you are off.' });

function withMember<T>(memberId: string, beforeMutationTx: BeforeProgressMutation, run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return getPrisma().$transaction(async tx => {
    await lockHostedMemberRow(tx, memberId);
    await beforeMutationTx(tx);
    if ((await readProgressShareConsent({ memberId, prisma: tx })).decision !== 'allowed') throw turnedOff();
    return run(tx);
  }, HOSTED_ONBOARDING_TRANSACTION_OPTIONS);
}

async function sourceBytes(memberId: string, source: SharePhotoSource): Promise<Uint8Array> {
  if (source.from === 'bytes') return source.bytes;
  const db = getPrisma();
  const key = source.from === 'profile'
    ? (await db.gameProfile.findUnique({ where: { memberId }, select: { photoKey: true } }))?.photoKey
    : (await db.gameEntry.findFirst({ where: { id: source.entryId, memberId, kind: 'photo', withdrawnAt: null }, select: { mediaKeys: true } }))?.mediaKeys[0];
  if (!key) throw noPhoto();
  const media = await readGameMedia(key).catch(() => { throw unavailable(); });
  if (!media) throw noPhoto();
  return media.bytes;
}

/** The pick: ownership before the store write, then one swap retires every other live copy. */
export async function putSharePhoto(memberId: string, source: SharePhotoSource, beforeMutationTx: BeforeProgressMutation): Promise<void> {
  const original = await sourceBytes(memberId, source);
  let prepared: Buffer;
  try {
    const image = sharp(original, { limitInputPixels: 40_000_000 }).resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true });
    prepared = await prepareShareJpeg(image);
  } catch {
    throw hostedOnboardingError({ code: 'PROGRESS_SHARE_PHOTO_INVALID', httpStatus: 400, message: 'Choose another photo. This one could not be prepared.' });
  }
  finally { original.fill(0); }
  const storageKey = `progress/${randomBytes(16).toString('hex')}.jpg`;
  const imageKey = newPrivateImageKey();
  try {
    await withMember(memberId, beforeMutationTx, tx => tx.gameProgressSharePhoto.create({ data: { storageKey, imageKey, memberId, status: 'pending' } }));
    await stagePrivateImage(memberId, imageKey, prepared);
    await withMember(memberId, beforeMutationTx, async tx => {
      const mine = await tx.gameProgressSharePhoto.updateMany({ where: { storageKey, status: 'pending' }, data: { status: 'current' } });
      if (mine.count !== 1) throw hostedOnboardingError({ code: 'PROGRESS_SHARE_PHOTO_SUPERSEDED', httpStatus: 409,
        message: 'Your photo selection changed. Open the picker to see the current photo.' });
      await tx.gameProgressSharePhoto.updateMany({ where: { memberId, status: { not: 'retired' }, storageKey: { not: storageKey } }, data: { status: 'retired' } });
    });
  } catch (error) {
    await getPrisma().gameProgressSharePhoto.updateMany({ where: { storageKey, status: 'pending' }, data: { status: 'retired' } }).catch(() => undefined);
    await purgeRetiredSharePhotos(memberId, getPrisma()).catch(() => undefined);
    throw error;
  } finally { prepared.fill(0); }
  // The pick is saved. A failed purge keeps its retired rows, which the next pick, Turn off or account deletion replays.
  await purgeRetiredSharePhotos(memberId, getPrisma()).catch(() => undefined);
}

async function currentSharePhoto(memberId: string) {
  const db = getPrisma();
  if ((await readProgressShareConsent({ memberId, prisma: db })).decision !== 'allowed') return null;
  return db.gameProgressSharePhoto.findFirst({ where: { memberId, status: 'current' }, select: shareMediaKeys });
}

export function openSharePhoto(memberId: string, row: ShareMediaKeys) {
  return openProgressShareMedia(memberId, row, 'game_progress_share_photo');
}

export async function readSharePhoto(memberId: string, variant: PrivateImageVariant) {
  const row = await currentSharePhoto(memberId);
  if (!row) throw noPhoto();
  const image = row.imageKey ? await signedPrivateImage(memberId, row.imageKey, variant) : await openSharePhoto(memberId, row);
  if (!image) throw noPhoto();
  try {
    if ((await currentSharePhoto(memberId))?.storageKey !== row.storageKey) throw noPhoto();
    return image;
  } catch (error) {
    if (image instanceof Uint8Array) image.fill(0);
    throw error;
  }
}

import 'server-only';
import { hostedProgressPicObjectKey } from '@murphai/hosted-execution/storage-paths';
import { readHostedExecutionControlClientIfConfigured } from '../../hosted-execution/control';
import { openHostedUserSecureBoxBytes } from '../../hosted-crypto/secure-box';
import { readPrivateImage } from '../../private-images';
import { hostedOnboardingError } from '../../hosted-onboarding/errors';

export function progressMediaStore() {
  const control = readHostedExecutionControlClientIfConfigured();
  if (!control) throw hostedOnboardingError({ code: 'PROGRESS_PIC_UNAVAILABLE', httpStatus: 503, retryable: true, message: 'Pictures could not load. Try again.' });
  return control;
}

/** Pictures and generated shares use the same permanent, exclusive-key tombstones. */
export async function purgeProgressMedia(memberId: string, storageKey: string): Promise<void> {
  try {
    await progressMediaStore().purgeRuntimeResource({ userId: memberId, resource: { kind: 'game_progress_pic',
      objectKey: hostedProgressPicObjectKey({ userId: memberId, mediaId: storageKey }) } });
  } catch {
    throw hostedOnboardingError({ code: 'PROGRESS_PIC_UNAVAILABLE', httpStatus: 503, retryable: true,
      message: 'Pictures could not be deleted. Try again.' });
  }
}

export const shareMediaKeys = { storageKey: true, imageKey: true } as const;
export type ShareMediaKeys = { storageKey: string; imageKey: string | null };

export async function openProgressShareMedia(memberId: string, row: ShareMediaKeys, table: 'game_progress_share' | 'game_progress_share_photo') {
  if (row.imageKey) return readPrivateImage(memberId, row.imageKey);
  const stored = await progressMediaStore().readProgressPic({ userId: memberId, mediaId: row.storageKey });
  if (!stored) return null;
  const bytes = await openHostedUserSecureBoxBytes({
    userId: memberId, lane: 'hosted-member-private-field', scope: 'game-progress',
    aad: { purpose: 'game-progress', table, rowId: row.storageKey, field: 'bytes' }, value: stored.envelope,
  });
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

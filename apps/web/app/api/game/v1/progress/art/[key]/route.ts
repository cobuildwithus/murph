import { requireGameMemberAuth } from '@/src/lib/game/http/auth';
import { gameNotFound } from '@/src/lib/game/http/errors';
import { readArtBytes } from '@/src/lib/game/progress/place-art';
import { imageResponse, imageVariant } from '@/src/lib/private-images';
import { withJsonError } from '@/src/lib/hosted-onboarding/http';

/** Shared place art. Its key is versioned and its bytes never change once ready. */
export const GET = withJsonError(async (request: Request, context: { params: Promise<{ key: string }> }) => {
  await requireGameMemberAuth(request);
  const { key } = await context.params;
  if (!/^(?:poster|map):v1:[A-Za-z0-9._:-]{1,200}$/u.test(key)) throw gameNotFound();
  const image = await readArtBytes(key, imageVariant(request));
  if (!image) throw gameNotFound();
  const response = imageResponse(image);
  if (image instanceof Uint8Array) response.headers.set('Cache-Control', 'private, max-age=31536000, immutable');
  return response;
});

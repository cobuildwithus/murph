import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readPrivateImage } from '../src/lib/private-images';

const sign = vi.hoisted(() => vi.fn());
vi.mock('../src/lib/hosted-execution/control', () => ({
  readHostedExecutionControlClientIfConfigured: () => ({ privateImageDelivery: sign }),
}));

const url = 'https://imagedelivery.net/fixture/photo?sig=private-test-signature&exp=1';
const download = vi.fn();
const read = () => readPrivateImage('owner', 'x/fixture');
const limit = 4 * 1024 * 1024;
beforeEach(() => {
  sign.mockReset().mockResolvedValue({ url, expiresAt: 'soon' });
  download.mockReset();
  vi.stubGlobal('fetch', download);
});

describe('server-side private image reads', () => {
  it('reads a bounded JPEG rendition with a 15 second deadline and no forwarded credentials', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    download.mockResolvedValue(new Response(new Uint8Array(limit), { headers: { 'Content-Type': 'image/jpeg' } }));
    expect((await read())?.byteLength).toBe(limit);
    expect(sign).toHaveBeenCalledWith({ userId: 'owner', mediaId: 'x/fixture', variant: 'photo' });
    expect(timeout).toHaveBeenCalledWith(15_000);
    expect(download).toHaveBeenCalledWith(url, { headers: { Accept: 'image/jpeg' }, cache: 'no-store', redirect: 'error', signal: expect.any(AbortSignal) });
  });

  it('returns null when the pointer or delivery is missing', async () => {
    sign.mockResolvedValueOnce(null);
    expect(await read()).toBeNull();
    expect(download).not.toHaveBeenCalled();
    download.mockResolvedValue(new Response(null, { status: 404 }));
    expect(await read()).toBeNull();
  });

  it.each(['declared', 'streamed'])('rejects an oversized %s body and cancels the read', async size => {
    const cancel = vi.fn();
    const stream = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(64 * 1024)); }, cancel });
    const headers = new Headers({ 'Content-Type': 'image/jpeg' });
    if (size === 'declared') headers.set('Content-Length', String(limit + 1));
    download.mockResolvedValue(new Response(stream, { headers }));
    await expect(read()).rejects.toMatchObject({ code: 'GAME_MEDIA_UNAVAILABLE' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('drops fetch errors that contain the signed URL', async () => {
    download.mockRejectedValue(new Error(url));
    await expect(read()).rejects.toMatchObject({ code: 'GAME_MEDIA_UNAVAILABLE', cause: undefined });
    await expect(read()).rejects.toThrow(/^Game media isn't available here yet\.$/u);
  });
});

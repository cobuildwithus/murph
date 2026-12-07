import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCloudflareHostedControlClient } from '@murphai/cloudflare-hosted-control/client';
import { readPrivateImage, signedPrivateImage } from '../src/lib/private-images';

const { sign, control } = vi.hoisted(() => ({ sign: vi.fn(), control: vi.fn() }));
vi.mock('../src/lib/hosted-execution/control', () => ({
  readHostedExecutionControlClientIfConfigured: control,
}));

const url = 'https://imagedelivery.net/fixture/photo?sig=private-test-signature&exp=1';
const download = vi.fn();
const read = () => readPrivateImage('owner', 'x/fixture');
const limit = 4 * 1024 * 1024;
beforeEach(() => {
  control.mockReset().mockReturnValue({ privateImageDelivery: sign });
  sign.mockReset().mockResolvedValue({ url, expiresAt: 'soon' });
  download.mockReset();
  vi.stubGlobal('fetch', download);
});

describe('server-side private image reads', () => {
  it('aborts the control fetch when its signing budget expires', async () => {
    const aborted = vi.fn();
    control.mockImplementation((timeoutMs: number) => createCloudflareHostedControlClient({
      baseUrl: 'https://control.example.test',
      getBearerToken: async () => 'synthetic-proof',
      timeoutMs,
      fetchImpl: async (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { aborted(); reject(init.signal?.reason); }, { once: true });
      }),
    }));
    await expect(signedPrivateImage('owner', 'x/00000000-0000-4000-8000-000000000001', 'photo', 30))
      .rejects.toMatchObject({ code: 'GAME_MEDIA_UNAVAILABLE' });
    expect(aborted).toHaveBeenCalledOnce();
  });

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

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteProgressSharesForAccount } from '../src/lib/game/progress/share-cleanup';

const mocks = vi.hoisted(() => ({ purge: vi.fn() }));
vi.mock('../src/lib/game/progress/media-store', async original => ({ ...await original<object>(), purgeProgressMedia: mocks.purge }));
beforeEach(() => { vi.resetAllMocks(); });

describe('Progress share cleanup bounds', () => {
  it.each([0, 1, 10_000])('purges %i reserved keys serially after retirement, retaining rows until cascade', async count => {
    const checkCount = vi.fn().mockResolvedValue(count);
    const updateManyAndReturn = vi.fn().mockResolvedValue(Array.from({ length: count }, (_, i) => ({ storageKey: `progress/${i}.jpg` })));
    let active = 0, peak = 0;
    mocks.purge.mockImplementation(async () => { active++; peak = Math.max(peak, active); await Promise.resolve(); active--; });
    await deleteProgressSharesForAccount(['owner'], { gameProgressShare: { count: checkCount, updateManyAndReturn } });
    expect(checkCount).toHaveBeenCalledOnce();
    expect(checkCount).toHaveBeenCalledWith({ where: { memberId: 'owner' }, take: 10_001 });
    expect(updateManyAndReturn).toHaveBeenCalledWith({ where: { memberId: 'owner' }, data: { status: 'retired' }, select: { storageKey: true, imageKey: true } });
    expect(mocks.purge).toHaveBeenCalledTimes(count);
    expect(peak).toBe(count ? 1 : 0);
    if (count) expect(updateManyAndReturn.mock.invocationCallOrder[0]).toBeLessThan(mocks.purge.mock.invocationCallOrder[0]!);
  });

  it('admits the complete account collection before retiring or purging any member', async () => {
    const checkCount = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(10_001);
    const updateManyAndReturn = vi.fn();
    await expect(deleteProgressSharesForAccount(['owner', 'group-owner'], { gameProgressShare: { count: checkCount, updateManyAndReturn } }))
      .rejects.toMatchObject({ code: 'PROGRESS_SHARE_DELETION_INCOMPLETE', httpStatus: 503 });
    expect(updateManyAndReturn).not.toHaveBeenCalled(); expect(mocks.purge).not.toHaveBeenCalled();
  });

  it('surfaces purge failure and retains the failed key for a later explicit deletion', async () => {
    const keys = [{ storageKey: 'progress/one.jpg' }, { storageKey: 'progress/two.jpg' }];
    const db = { gameProgressShare: { count: vi.fn().mockResolvedValue(keys.length), updateManyAndReturn: vi.fn().mockResolvedValue(keys) } };
    mocks.purge.mockRejectedValueOnce(new Error('synthetic cleanup failure'));
    await expect(deleteProgressSharesForAccount(['owner'], db)).rejects.toThrow('synthetic cleanup failure');
    expect(mocks.purge).toHaveBeenCalledTimes(1);
    await deleteProgressSharesForAccount(['owner'], db);
    expect(mocks.purge.mock.calls.map(call => call[1])).toEqual(['progress/one.jpg', 'progress/one.jpg', 'progress/two.jpg']);
  });
});

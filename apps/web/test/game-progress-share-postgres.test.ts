import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { beforeEach, afterEach, afterAll, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ after: vi.fn(), make: vi.fn(), sign: vi.fn(), readLegacy: vi.fn(), putLegacy: vi.fn(), purgeImage: vi.fn(), readProfile: vi.fn(), stage: vi.fn(), purge: vi.fn(), height: vi.fn() }));
vi.mock('../src/lib/device-sync/companion-numbers', () => ({ readSavedCompanionBody: mocks.height }));
vi.mock('../src/lib/hosted-ops/access', () => ({ requireHostedOpsRequestAccess: vi.fn() }));
vi.mock('next/server', async original => ({ ...await original<object>(), after: mocks.after }));
vi.mock('../src/lib/game/progress/share-image', async original => ({ ...await original<object>(), makeShareImage: mocks.make }));
vi.mock('../src/lib/game/media', () => ({ readGameMedia: mocks.readProfile }));
vi.mock('../src/lib/hosted-execution/control', () => ({ readHostedExecutionControlClientIfConfigured: () => ({
  readProgressPic: mocks.readLegacy, putProgressPic: mocks.putLegacy, putPrivateImage: mocks.stage,
  privateImageDelivery: mocks.sign, purgePrivateImage: mocks.purgeImage,
}) }));
vi.mock('../src/lib/game/progress/media-store', async original => ({ ...await original<object>(), purgeProgressMedia: mocks.purge }));
import { getPrisma } from '../src/lib/prisma';
import { POST as migrateImages } from '../app/api/ops/image-migration/route';
import { migrateMedalImages } from '../src/lib/game/progress/image-migration';
import * as secureBox from '../src/lib/hosted-crypto/secure-box';
import * as roots from '../src/lib/hosted-crypto/domain-root-store';
import { HOSTED_DOMAIN_ROOT_KEY_ENVELOPE_SCHEMA, type HostedCryptoDomain, type HostedDomainRootKeyEnvelopeV1 } from '@murphai/runtime-state';
import { assertHostedAuthSessionCurrentTx } from '../src/lib/better-auth/session';
import { recordHostedLaunchRequiredConsent, revokeHostedConsentScope } from '../src/lib/legal/consent';
import { readProgressShare, startProgressShare, readProgressShareImage, type ShareRequest } from '../src/lib/game/progress/shares';
import { decideProgressShareConsent } from '../src/lib/game/progress/share-consent';
import { putSharePhoto, readSharePhoto } from '../src/lib/game/progress/share-photo';
import { sealProgress, progressLookup } from '../src/lib/game/progress/crypto';
import { ShareImageError } from '../src/lib/game/progress/share-image';
import { shareViewSchema } from '../src/lib/game/progress/contract';
import type { Candidate } from '../src/lib/game/progress/registry';
import { lockHostedMemberRow } from '../src/lib/hosted-onboarding/shared';

const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === '1';
if (enabled && !/^postgres(?:ql)?:\/\/[^/]*@(?:127\.0\.0\.1|localhost):\d+\/murph_test_[a-z0-9_]+$/u.test(process.env.DATABASE_URL ?? '')) throw new Error('Share proof needs an isolated loopback test database.');
const db = getPrisma(), members: string[] = [];
const stored = new Map<string, Buffer>(), legacy = new Map<string, string>(), tombstones = new Set<string>();
let tasks: (() => Promise<void>)[] = [], source: Buffer, reference: Uint8Array | undefined, output: Buffer | undefined;
const key = (userId: string, mediaId: string) => `${userId}:${mediaId}`;
beforeEach(async () => {
  vi.resetAllMocks(); tasks = []; stored.clear(); legacy.clear(); tombstones.clear(); reference = undefined; output = undefined;
  mocks.height.mockResolvedValue({ heightCm: null, weightKg: null });
  // Keep real byte encryption/AAD; replace only the provider-backed root lookup.
  const root = async ({ userId, domain }: { userId: string; domain: HostedCryptoDomain }) => {
    const envelope: HostedDomainRootKeyEnvelopeV1 = { userId, domain, rootKeyId: 'synthetic-root', generation: 1,
      schema: HOSTED_DOMAIN_ROOT_KEY_ENVELOPE_SCHEMA, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', wraps: [],
      authoritySignature: { alg: 'GCP-KMS-EC-P256-SHA256', keyVersionName: 'synthetic-key', signedAt: '2026-11-01T00:00:00Z', signature: 'synthetic' } };
    return { envelope, rootKey: Buffer.alloc(32, 17) };
  };
  vi.spyOn(roots, 'unwrapHostedDomainRootForWeb').mockImplementation(root);
  vi.spyOn(roots, 'unwrapHostedDomainRootForWebByRootKeyId').mockImplementation(root);
  source = await sharp({ create: { width: 30, height: 40, channels: 3, background: '#96afba' } }).jpeg().toBuffer();
  mocks.readProfile.mockImplementation(async () => ({ bytes: Buffer.from(source), contentType: 'image/jpeg' }));
  mocks.after.mockImplementation(task => tasks.push(task));
  mocks.readLegacy.mockImplementation(async ({ userId, mediaId }) => {
    const envelope = legacy.get(key(userId, mediaId));
    return envelope ? { envelope } : null;
  });
  mocks.stage.mockImplementation(async ({ userId, mediaId, bytes }) => {
    const id = key(userId, mediaId);
    if (tombstones.has(id)) throw new Error('synthetic tombstone');
    stored.set(id, Buffer.from(bytes));
  });
  mocks.sign.mockImplementation(async ({ userId, mediaId }) => stored.has(key(userId, mediaId)) ? delivery(userId, mediaId) : null);
  vi.stubGlobal('fetch', async (url: string) => {
    const bytes = stored.get(decodeURIComponent(new URL(url).pathname.slice(1)));
    return bytes ? new Response(new Uint8Array(bytes), { headers: { 'Content-Type': 'image/jpeg' } }) : new Response(null, { status: 404 });
  });
  mocks.purgeImage.mockImplementation(async ({ userId, mediaId }) => {
    const id = key(userId, mediaId); tombstones.add(id); stored.delete(id);
  });
  mocks.purge.mockImplementation(async (userId, mediaId) => { const id = key(userId, mediaId); tombstones.add(id); legacy.delete(id); });
  mocks.make.mockImplementation(async bytes => { reference = bytes; output = Buffer.from(source); return output; });
});
function delivery(memberId: string, imageKey: string) {
  return { url: `https://imagedelivery.net/${encodeURIComponent(key(memberId, imageKey))}?sig=test&exp=1`, expiresAt: '2026-12-04T00:05:00Z' };
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(async () => { if (enabled) await db.hostedMember.deleteMany({ where: { id: { in: members } } }); });

async function fixture(measureId = 'pushups.reps', { photo = true } = {}) {
  const memberId = randomUUID(), sourceKey = `profile/${randomUUID()}.jpg`;
  members.push(memberId);
  await db.hostedMember.create({ data: { id: memberId, billingStatus: measureId === 'sleep' || measureId === 'steps' ? 'active' : 'not_started' } });
  const now = new Date(), credential = 'synthetic-session-proof';
  const row = await db.hostedAuthRecord.create({ data: { model: 'session', id: randomUUID(), memberId, payloadEncrypted: 'synthetic-sealed-session',
    createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 86400000) } });
  const beforeMutationTx: ShareRequest['beforeMutationTx'] = tx => assertHostedAuthSessionCurrentTx({ prisma: tx, memberId, sessionId: row.id, credential,
    proof: { row, expiresAt: row.expiresAt!, credentialDigest: createHash('sha256').update(credential).digest() } });
  await db.gameProfile.create({ data: { memberId, photoKey: sourceKey, firstNameEncrypted: 'synthetic-sealed-name', timeZone: 'UTC' } });
  if (measureId === 'sleep' || measureId === 'steps') {
    await recordHostedLaunchRequiredConsent({ memberId, prisma: db, scope: 'launch.legal' });
    await recordHostedLaunchRequiredConsent({ memberId, prisma: db, scope: 'launch.health-data' });
  }
  const decide = (decision: 'allow' | 'deny') => decideProgressShareConsent({ memberId, decision, prisma: db, beforeMutationTx });
  const award = async (name: string, kind = measureId === 'steps' ? 'route' : measureId === 'sleep' ? 'time' : 'landmark') => {
    const awardId = progressLookup(memberId, 'award', [name]);
    const candidate: Candidate = { key: name, kind, measureId, subjectMemberId: null, on: '2026-11-01',
      data: kind === 'route' ? { from: 'Bath', to: 'Bristol', distanceM: 16093.44, startTotal: 0 } : {
        noun: 'PRIVATE_TASK_SENTINEL', rung: { at: 15766, target: { kind: kind === 'time' ? 'time' : 'height', id: kind === 'time' ? 'godwit' : 'mont-blanc' } } } };
    const dataEncrypted = await sealProgress({ memberId, table: 'game_progress_award', rowId: awardId, field: 'data' }, candidate);
    await db.gameProgressAward.create({ data: { memberId, lookup: awardId, dataEncrypted, earnedOn: new Date('2026-11-01') } });
    return { memberId, awardId, beforeMutationTx, units: 'us' as const };
  };
  const input = await award('first');
  const share = () => db.gameProgressShare.findFirst({ where: { memberId, awardLookup: input.awardId }, orderBy: { createdAt: 'desc' } });
  const pick = () => putSharePhoto(memberId, { from: 'profile' }, beforeMutationTx);
  const photos = () => db.gameProgressSharePhoto.findMany({ where: { memberId }, orderBy: { createdAt: 'asc' } });
  // The medal photo: one real pick, then a clean slate for the source and store mocks.
  if (photo) { await pick(); mocks.readProfile.mockClear(); mocks.stage.mockClear(); mocks.sign.mockClear(); }
  return { memberId, sourceKey, input, award, decide, share, pick, photos, sessionId: row.id };
}

describe.skipIf(!enabled)('stored award share admission and publication', () => {
  it.each(['height', 'missing', 'read failure'])('generates after admission with %s and keeps height out of the card', async state => {
    const f = await fixture(), before = await readProgressShare(f.input);
    const admitted = await startProgressShare(f.input);
    expect(mocks.height).not.toHaveBeenCalled();
    mocks.height.mockImplementationOnce(async () => {
      expect(await f.share()).toMatchObject({ status: 'generating' });
      // This lock can be acquired only after the share's authority transaction releases it.
      await db.$transaction(tx => lockHostedMemberRow(tx, f.memberId), { timeout: 1000 });
      if (state === 'read failure') throw new Error('PRIVATE_REPLICA_SENTINEL');
      return state === 'height' ? { heightCm: 170.4, weightKg: 81.6 } : { heightCm: null, weightKg: null };
    });
    await tasks[0]();
    expect(mocks.height).toHaveBeenCalledExactlyOnceWith(f.memberId, expect.any(AbortSignal));
    expect(mocks.make).toHaveBeenCalledTimes(1);
    const prompt = mocks.make.mock.calls[0][1] as string;
    expect(prompt.includes('The person is 5 ft 7 in (170 cm) tall and weighs 180 lb (82 kg). Make their body match this height and weight.')).toBe(state === 'height');
    expect(prompt).not.toContain('PRIVATE_REPLICA_SENTINEL');
    expect(await f.share()).toMatchObject({ status: 'ready', failureCode: null });
    expect(before.card.line).not.toBe('');
    expect(admitted.card).toEqual(before.card);
    const ready = shareViewSchema.parse(await readProgressShare(f.input));
    expect(ready.presentation.state).toBe('photo');
    expect(ready.card).toEqual({ ...before.card, line: '' });
    expect(await startProgressShare(f.input)).toEqual(ready);
    expect(mocks.height).toHaveBeenCalledTimes(1);
  });
  it.each(['session', 'health consent'])('rechecks %s after the height read before provider dispatch', async authority => {
    const f = await fixture();
    await recordHostedLaunchRequiredConsent({ memberId: f.memberId, prisma: db, scope: 'launch.health-data' });
    await startProgressShare(f.input);
    mocks.height.mockImplementationOnce(async () => {
      if (authority === 'session') await db.hostedAuthRecord.delete({ where: { model_id: { model: 'session', id: f.sessionId } } });
      else await revokeHostedConsentScope({ memberId: f.memberId, prisma: db, scope: 'launch.health-data' });
      return { heightCm: 170, weightKg: 81.6 };
    });
    await tasks[0]();
    expect(mocks.make).not.toHaveBeenCalled();
    expect(await f.share()).toMatchObject({ status: 'failed' });
  });
  it('allows an unrecorded choice, serves the medal when off and never invents a grant', async () => {
    const f = await fixture();
    expect((await readProgressShare(f.input)).presentation).toEqual({ state: 'available' });
    await f.decide('deny');
    expect((await startProgressShare(f.input)).presentation).toEqual({ state: 'medal' });
    expect(await f.share()).toBeNull(); expect(tasks).toHaveLength(0);
    expect(await db.hostedConsentGrant.count({ where: { memberId: f.memberId } })).toBe(0);
  });
  it('resolves simultaneous opens once, keeps saved dates and signs the saved picture', async () => {
    const f = await fixture(); await f.decide('allow');
    let release!: () => void, reads = 0;
    const bothReading = new Promise<void>(resolve => { release = resolve; }), read = mocks.sign.getMockImplementation()!;
    mocks.sign.mockImplementation(async request => { if (++reads <= 2) { if (reads === 2) release(); await bothReading; } return read(request); });
    const before = await db.gameProgressAward.findMany({ where: { memberId: f.memberId } });
    const [a, b] = await Promise.all([startProgressShare(f.input), startProgressShare(f.input)]);
    expect(a.presentation.state).toBe('generating'); expect(b.presentation).toEqual(a.presentation); expect(tasks).toHaveLength(1);
    expect(reads).toBe(2);
    await tasks[0](); expect(mocks.make).toHaveBeenCalledTimes(1);
    const row = (await f.share())!; expect(row.status).toBe('ready');
    expect(stored.get(key(f.memberId, row.imageKey!))).toEqual(source);
    expect(mocks.putLegacy).not.toHaveBeenCalled();
    expect(reference!.every(byte => byte === 0)).toBe(true); expect(output!.every(byte => byte === 0)).toBe(true);
    expect(await readProgressShareImage(f.input, 'photo')).toEqual(delivery(f.memberId, row.imageKey!));
    expect((await startProgressShare(f.input)).presentation.state).toBe('photo'); expect(tasks).toHaveLength(1);
    expect(await db.gameProgressAward.findMany({ where: { memberId: f.memberId } })).toEqual(before);
    expect(await db.gameProgressPic.count({ where: { memberId: f.memberId } })).toBe(0);
  });
  it('GET never starts a picture: only POST spends an attempt', async () => {
    const f = await fixture(); await f.decide('allow');
    for (let n = 0; n < 3; n++) expect((await readProgressShare(f.input)).presentation).toEqual({ state: 'available' });
    expect(await f.share()).toBeNull(); expect(tasks).toHaveLength(0);
    expect(mocks.readProfile).not.toHaveBeenCalled(); expect(mocks.make).not.toHaveBeenCalled(); expect(mocks.stage).not.toHaveBeenCalled();
    expect((await startProgressShare(f.input)).presentation.state).toBe('generating'); expect(tasks).toHaveLength(1);
  });
  it('admits only one different-award attempt concurrently; the other is later until that one is made', async () => {
    const f = await fixture(); await f.decide('allow'); const other = await f.award('second');
    const views = await Promise.all([startProgressShare(f.input), startProgressShare(other)]);
    expect(views.map(view => view.presentation.state).sort()).toEqual(['generating', 'later']);
    expect(await db.gameProgressShare.count({ where: { memberId: f.memberId } })).toBe(1); expect(tasks).toHaveLength(1);
    const admitted = (await db.gameProgressShare.findFirstOrThrow({ where: { memberId: f.memberId } })).createdAt.getTime();
    const waiting = views.find(view => view.presentation.state === 'later')!, again = waiting.awardId === f.input.awardId ? f.input : other;
    expect(Date.parse((waiting.presentation as { availableAt: string }).availableAt)).toBe(admitted + 240_000);
    expect((await readProgressShare(again)).presentation.state).toBe('later');
    await tasks[0]();
    expect((await readProgressShare(again)).presentation).toEqual({ state: 'available' });
  });
  it('a sixth picture in a day is later on GET and POST, reads no photo and starts once the day has passed', async () => {
    const f = await fixture(); await f.decide('allow');
    for (let n = 0; n < 5; n++) { await startProgressShare(await f.award(`made-${n}`)); await tasks.at(-1)!(); }
    expect(await db.gameProgressShare.count({ where: { memberId: f.memberId, status: 'ready' } })).toBe(5);
    // Made 23 hours ago, so the day passes within the session's life.
    const madeAt = Date.now() - 23 * 3_600_000;
    await db.gameProgressShare.updateMany({ where: { memberId: f.memberId }, data: { createdAt: new Date(madeAt) } });
    mocks.sign.mockClear();
    const later = await readProgressShare(f.input);
    expect(later.presentation.state).toBe('later');
    const availableAt = Date.parse((later.presentation as { availableAt: string }).availableAt);
    expect(availableAt).toBe(madeAt + 86_400_000);
    expect((await startProgressShare(f.input)).presentation).toEqual(later.presentation);
    expect(await f.share()).toBeNull(); expect(tasks).toHaveLength(5); expect(mocks.sign).not.toHaveBeenCalled();
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(availableAt);
    expect((await readProgressShare(f.input)).presentation).toEqual({ state: 'available' });
    expect((await startProgressShare(f.input)).presentation.state).toBe('generating');
  });
  it.each(['missing', 'store failure'])('a medal photo copy %s spends no attempt and keeps the pick', async phase => {
    const f = await fixture(); await f.decide('allow');
    if (phase === 'missing') mocks.sign.mockResolvedValueOnce(null);
    else mocks.sign.mockRejectedValueOnce(new Error('PRIVATE_SOURCE_SENTINEL'));
    await expect(startProgressShare(f.input)).rejects.toMatchObject({ httpStatus: 503 });
    expect(await f.share()).toBeNull(); expect(tasks).toHaveLength(0);
    expect((await f.photos()).map(row => row.status)).toEqual(['current']);
  });
  it('starts from the private medal photo: no game media read, no Progress pics, no recorded choice', async () => {
    const f = await fixture('sleep');
    await startProgressShare(f.input);
    expect(mocks.readProfile).not.toHaveBeenCalled();
    await tasks[0]();
    expect((await f.share())!.status).toBe('ready');
    expect(Buffer.from(reference!).every(byte => byte === 0)).toBe(true);
    expect(await db.gameProgressPic.count({ where: { memberId: f.memberId } })).toBe(0);
  });
  it('needs_photo until a pick, and the pick never touches the profile photo', async () => {
    const f = await fixture('pushups.reps', { photo: false });
    expect((await readProgressShare(f.input)).presentation).toEqual({ state: 'needs_photo' });
    expect((await startProgressShare(f.input)).presentation).toEqual({ state: 'needs_photo' });
    expect(await f.share()).toBeNull(); expect(tasks).toHaveLength(0);
    await f.pick();
    expect(mocks.readProfile).toHaveBeenCalledExactlyOnceWith(f.sourceKey);
    expect((await db.gameProfile.findUniqueOrThrow({ where: { memberId: f.memberId } })).photoKey).toBe(f.sourceKey);
    expect((await readProgressShare(f.input)).presentation).toEqual({ state: 'available' });
    await startProgressShare(f.input); await tasks[0]();
    expect((await f.share())!.status).toBe('ready');
  });
  it('a new pick between the photo read and admission spends no attempt', async () => {
    const f = await fixture();
    const download = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string) => { const result = await download(url); await f.pick(); return result; });
    await expect(startProgressShare(f.input)).rejects.toMatchObject({ httpStatus: 503 });
    expect(await f.share()).toBeNull(); expect(tasks).toHaveLength(0);
  });
  it.each([[5, 0, 4, 1], [30, 2, 29, 30], [31, 2, 29, 30]])('%i persisted attempts aged %i days are later before insertion or effects', async (count, days, nth, windowDays) => {
    const f = await fixture(); await f.decide('allow');
    const createdAt: number[] = [];
    for (let n = 0; n < count; n++) {
      const other = await f.award(`budget-${n}`);
      createdAt.unshift(Date.now() - days * 86400000);
      await db.gameProgressShare.create({ data: { memberId: f.memberId, awardLookup: other.awardId,
        storageKey: `progress/${randomUUID()}.jpg`, status: n % 2 ? 'retired' : 'failed', createdAt: new Date(createdAt[0]) } });
    }
    const view = await startProgressShare(f.input);
    expect(view.presentation.state).toBe('later');
    expect(Date.parse((view.presentation as { availableAt: string }).availableAt)).toBe(createdAt[nth] + windowDays * 86400000);
    expect((await readProgressShare(f.input)).presentation).toEqual(view.presentation);
    expect(await f.share()).toBeNull(); expect(tasks).toHaveLength(0); expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.stage).not.toHaveBeenCalled(); expect(mocks.purge).not.toHaveBeenCalled();
  });
  it.each(['generation_failed', 'refused', 'timeout'] as const)('terminal %s is a medal with no repeat dispatch', async code => {
    const f = await fixture(); await f.decide('allow');
    mocks.make.mockRejectedValue(new ShareImageError(code));
    await startProgressShare(f.input); await tasks[0]();
    expect(await f.share()).toMatchObject({ status: 'failed', failureCode: code });
    mocks.sign.mockRejectedValue(new Error('Duplicate POST must not read source bytes'));
    expect((await startProgressShare(f.input)).presentation).toEqual({ state: 'medal' });
    expect(tasks).toHaveLength(1); expect(mocks.purge).toHaveBeenCalledTimes(1);
  });
  it('an expired process is a medal and a late callback never dispatches', async () => {
    const f = await fixture(); await f.decide('allow'); await startProgressShare(f.input);
    const started = (await f.share())!.createdAt;
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(started.getTime() + 240000);
    expect((await startProgressShare(f.input)).presentation).toEqual({ state: 'medal' });
    await tasks[0](); expect(mocks.make).not.toHaveBeenCalled(); expect(await f.share()).toMatchObject({ failureCode: 'timeout' });
  });
  it.each(['before-dispatch', 'after-provider', 'after-stage'])('deny/regrant at %s cannot revive the old attempt', async phase => {
    const f = await fixture(); await f.decide('allow'); await startProgressShare(f.input);
    const revoke = async () => { await f.decide('deny'); await f.decide('allow'); };
    if (phase === 'before-dispatch') await revoke();
    if (phase === 'after-provider') mocks.make.mockImplementationOnce(async bytes => { reference = bytes; await revoke(); output = Buffer.from(source); return output; });
    if (phase === 'after-stage') {
      const stage = mocks.stage.getMockImplementation()!;
      mocks.stage.mockImplementationOnce(async request => { await stage(request); await revoke(); });
    }
    await tasks[0](); expect(await f.share()).toMatchObject({ status: 'retired' });
    expect((await readProgressShare(f.input)).presentation).toEqual({ state: 'medal' });
    await expect(readProgressShareImage(f.input, 'photo')).rejects.toMatchObject({ httpStatus: 404 });
    if (phase === 'before-dispatch') expect(mocks.make).not.toHaveBeenCalled();
    expect(stored.has(key(f.memberId, (await f.share())!.imageKey!))).toBe(false);
  });
  it.each(['before-dispatch', 'after-provider', 'ready'])('profile removal at %s leaves admitted pictures alone', async phase => {
    const f = await fixture(); await startProgressShare(f.input);
    const remove = () => db.gameProfile.update({ where: { memberId: f.memberId }, data: { photoKey: null } });
    if (phase === 'before-dispatch') await remove();
    if (phase === 'after-provider') mocks.make.mockImplementationOnce(async () => { await remove(); return Buffer.from(source); });
    await tasks[0]();
    if (phase === 'ready') await remove();
    expect(await f.share()).toMatchObject({ status: 'ready' });
    expect((await readProgressShare(f.input)).presentation.state).toBe('photo');
    expect(await readProgressShareImage(f.input, 'photo')).toEqual(delivery(f.memberId, (await db.gameProgressShare.findFirstOrThrow({ where: { memberId: f.memberId, status: 'ready' } })).imageKey!));
    expect((await startProgressShare(f.input)).presentation.state).toBe('photo');
    expect(mocks.make).toHaveBeenCalledTimes(1);
  });
  it('account suspension during pre-admission source access blocks the insert', async () => {
    const f = await fixture(); await f.decide('allow');
    const read = mocks.sign.getMockImplementation()!;
    mocks.sign.mockImplementationOnce(async request => { await db.hostedMember.update({ where: { id: f.memberId }, data: { suspendedAt: new Date() } }); return read(request); });
    await expect(startProgressShare(f.input)).rejects.toMatchObject({ code: 'HOSTED_MEMBER_SUSPENDED' });
    expect(await f.share()).toBeNull(); expect(tasks).toHaveLength(0);
  });
  it('session revocation after admission blocks dispatch', async () => {
    const f = await fixture(); await f.decide('allow'); await startProgressShare(f.input);
    await db.hostedAuthRecord.delete({ where: { model_id: { model: 'session', id: f.sessionId } } });
    await tasks[0](); expect(mocks.make).not.toHaveBeenCalled(); expect(await f.share()).toMatchObject({ status: 'failed' });
  });
  it('deadline reached during staging rejects ready publication', async () => {
    const f = await fixture(); await f.decide('allow'); await startProgressShare(f.input);
    const started = (await f.share())!.createdAt, put = mocks.stage.getMockImplementation()!;
    mocks.stage.mockImplementationOnce(async request => { await put(request); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(started.getTime() + 240000); });
    await tasks[0](); expect(await f.share()).toMatchObject({ status: 'failed', failureCode: 'timeout' });
    expect(stored.has(key(f.memberId, (await f.share())!.imageKey!))).toBe(false);
  });
  it('refuses a signed picture when consent changes during signing', async () => {
    const f = await fixture(); await startProgressShare(f.input); await tasks[0]();
    const sign = mocks.sign.getMockImplementation()!;
    mocks.sign.mockImplementationOnce(async request => { const signed = await sign(request); await f.decide('deny'); return signed; });
    await expect(readProgressShareImage(f.input, 'avatar')).rejects.toMatchObject({ httpStatus: 404 });
    expect(mocks.sign).toHaveBeenLastCalledWith({ userId: f.memberId, mediaId: (await f.share())!.imageKey, variant: 'avatar' });
  });
  it.each(['sleep', 'steps'])('%s withdrawal blocks even a cached card and image', async measure => {
    const f = await fixture(measure); await f.decide('allow'); await startProgressShare(f.input); await tasks[0]();
    await revokeHostedConsentScope({ memberId: f.memberId, prisma: db, scope: 'launch.health-data' });
    await expect(readProgressShare(f.input)).rejects.toMatchObject({ httpStatus: 403 });
    await expect(readProgressShareImage(f.input, 'photo')).rejects.toMatchObject({ httpStatus: 403 });
  });
  it('launch health withdrawal blocks exercise dispatch without imposing a paid gate', async () => {
    const f = await fixture(); await f.decide('allow'); await startProgressShare(f.input);
    await recordHostedLaunchRequiredConsent({ memberId: f.memberId, prisma: db, scope: 'launch.health-data' });
    await revokeHostedConsentScope({ memberId: f.memberId, prisma: db, scope: 'launch.health-data' });
    await tasks[0](); expect(mocks.make).not.toHaveBeenCalled();
  });
  it('opaque activity and unearned, unsupported or foreign awards never generate', async () => {
    const f = await fixture('h012345abcdef.reps'); await f.decide('allow');
    expect((await startProgressShare(f.input)).presentation).toEqual({ state: 'medal' });
    const other = await fixture(), unsupported = await f.award('friend', 'friend');
    for (const input of [{ ...f.input, awardId: 'unearned' }, { ...f.input, awardId: other.input.awardId }, unsupported]) {
      await expect(startProgressShare(input)).rejects.toMatchObject({ httpStatus: 404, code: 'PROGRESS_SHARE_NOT_FOUND' });
    }
    expect(tasks).toHaveLength(0);
  });
  it('purge failure is visible, leaves a terminal row and never starts another generation', async () => {
    const f = await fixture(); await f.decide('allow'); await startProgressShare(f.input);
    mocks.make.mockRejectedValue(new Error('PRIVATE_PROVIDER_SENTINEL'));
    mocks.purge.mockRejectedValueOnce(new Error('PRIVATE_STORAGE_SENTINEL'));
    await expect(tasks[0]()).rejects.toMatchObject({ code: 'PROGRESS_UNAVAILABLE', httpStatus: 503 });
    expect(await f.share()).toMatchObject({ status: 'failed', failureCode: 'generation_failed' });
    expect((await startProgressShare(f.input)).presentation).toEqual({ state: 'medal' });
    // Turn off purges the failed attempt's key again and the medal photo's copy.
    await f.decide('deny'); expect(mocks.purge).toHaveBeenCalledTimes(3);
  });
});

describe.skipIf(!enabled)('Change photo attempts', () => {
  const made = async (f: Awaited<ReturnType<typeof fixture>>) => {
    await startProgressShare(f.input); await tasks.at(-1)!();
    const view = await readProgressShare(f.input);
    expect(view.presentation.state).toBe('photo');
    return (view.presentation as { attempt: string }).attempt;
  };
  it('makes exactly one new picture, keeps the old one until it is ready, and a retry starts nothing', async () => {
    const f = await fixture(), first = await made(f), old = (await f.share())!;
    await f.pick();
    const [a, b] = await Promise.all([startProgressShare(f.input, first), startProgressShare(f.input, first)]);
    expect(a.presentation.state).toBe('generating'); expect(b.presentation).toEqual(a.presentation); expect(tasks).toHaveLength(2);
    expect(stored.has(key(f.memberId, old.imageKey!))).toBe(true);
    await tasks[1]();
    const now = await readProgressShare(f.input), attempt = (now.presentation as { attempt: string }).attempt;
    expect(now.presentation.state).toBe('photo'); expect(attempt).not.toBe(first);
    expect(await db.gameProgressShare.findUnique({ where: { storageKey: old.storageKey } })).toMatchObject({ status: 'retired' });
    expect(stored.has(key(f.memberId, old.imageKey!))).toBe(false);
    expect((await startProgressShare(f.input, first)).presentation).toEqual(now.presentation);
    expect(tasks).toHaveLength(2); expect(mocks.make).toHaveBeenCalledTimes(2);
    expect(await db.gameProgressShare.count({ where: { memberId: f.memberId } })).toBe(2);
  });
  it('serves the ready image while its replacement is generating', async () => {
    const f = await fixture(), first = await made(f);
    await startProgressShare(f.input, first);
    expect((await readProgressShare(f.input)).presentation.state).toBe('generating');
    expect(await readProgressShareImage(f.input, 'photo')).toEqual(delivery(f.memberId, (await db.gameProgressShare.findFirstOrThrow({ where: { memberId: f.memberId, status: 'ready' } })).imageKey!));
  });
  it('withholds a signed picture if its replacement publishes during signing', async () => {
    const f = await fixture(), first = await made(f);
    await startProgressShare(f.input, first);
    const sign = mocks.sign.getMockImplementation()!;
    mocks.sign.mockImplementationOnce(async request => { const signed = await sign(request); await tasks[1](); return signed; });
    await expect(readProgressShareImage(f.input, 'photo')).rejects.toMatchObject({ httpStatus: 404 });
  });
  it('a failed Change photo shows the picture it would have replaced', async () => {
    const f = await fixture(), first = await made(f);
    mocks.make.mockRejectedValueOnce(new ShareImageError('refused'));
    await startProgressShare(f.input, first); await tasks[1]();
    const view = await readProgressShare(f.input);
    expect(view.presentation).toMatchObject({ state: 'photo', attempt: first });
    expect(await readProgressShareImage(f.input, 'photo')).toEqual(delivery(f.memberId, (await db.gameProgressShare.findFirstOrThrow({ where: { memberId: f.memberId, status: 'ready' } })).imageKey!));
  });
  it('says when Change photo can next make one and spends nothing before then', async () => {
    const f = await fixture(); await made(f);
    for (let n = 0; n < 4; n++) await made({ ...f, input: await f.award(`more-${n}`) });
    const view = await readProgressShare(f.input), presentation = view.presentation as { attempt: string; availableAt?: string };
    expect(presentation.availableAt).toBeDefined();
    expect((await startProgressShare(f.input, presentation.attempt)).presentation).toEqual(view.presentation);
    expect(tasks).toHaveLength(5);
  });
  it('Turn off retires every attempt and purges every key', async () => {
    const f = await fixture(), first = await made(f);
    await f.pick(); await startProgressShare(f.input, first); await tasks[1]();
    await f.decide('deny');
    const rows = await db.gameProgressShare.findMany({ where: { memberId: f.memberId } });
    expect(rows.map(row => row.status)).toEqual(['retired', 'retired']);
    for (const row of rows) {
      expect(tombstones.has(key(f.memberId, row.storageKey))).toBe(true);
      expect(tombstones.has(key(f.memberId, row.imageKey!))).toBe(true);
    }
  });
});

describe.skipIf(!enabled)('medal photo copies', () => {
  it('a second pick retires and forgets the first copy; GET returns the current one', async () => {
    const f = await fixture(), [first] = await f.photos();
    await f.pick();
    const rows = await f.photos();
    expect(rows.map(row => row.status)).toEqual(['current']); expect(rows[0]!.storageKey).not.toBe(first!.storageKey);
    expect(tombstones.has(key(f.memberId, first!.storageKey))).toBe(true);
    expect(tombstones.has(key(f.memberId, first!.imageKey!))).toBe(true);
    expect(await readSharePhoto(f.memberId, 'avatar')).toEqual(delivery(f.memberId, rows[0]!.imageKey!));
    expect(mocks.sign).toHaveBeenLastCalledWith({ userId: f.memberId, mediaId: rows[0]!.imageKey, variant: 'avatar' });
    expect(mocks.putLegacy).not.toHaveBeenCalled();
  });
  it('withholds a signed photo when a different selection wins during signing', async () => {
    const f = await fixture();
    const sign = mocks.sign.getMockImplementation()!;
    mocks.sign.mockImplementationOnce(async request => { const signed = await sign(request); await f.pick(); return signed; });
    await expect(readSharePhoto(f.memberId, 'photo')).rejects.toMatchObject({ httpStatus: 404 });
  });
  it('a failed purge keeps the retired row, and Turn off purges it', async () => {
    const f = await fixture();
    mocks.purge.mockRejectedValueOnce(new Error('PRIVATE_STORAGE_SENTINEL'));
    await f.pick();
    expect((await f.photos()).map(row => row.status).sort()).toEqual(['current', 'retired']);
    await f.decide('deny');
    expect(await f.photos()).toEqual([]);
    await expect(readSharePhoto(f.memberId, 'photo')).rejects.toMatchObject({ httpStatus: 404 });
  });
  it('a store failure retires and purges the request\'s own copy', async () => {
    const f = await fixture(), [first] = await f.photos();
    mocks.stage.mockRejectedValueOnce(new Error('PRIVATE_STORAGE_SENTINEL'));
    await expect(f.pick()).rejects.toThrow();
    expect((await f.photos()).map(row => row.storageKey)).toEqual([first!.storageKey]);
    expect(mocks.purge).toHaveBeenCalledTimes(1);
  });
  it('accepts a noisy JPEG within the published upload limits', async () => {
    const f = await fixture('pushups.reps', { photo: false });
    const width = 2048, height = 2048;
    const pixels = createHash('shake256', { outputLength: width * height * 3 }).update('texture').digest();
    const bytes = await sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg({ quality: 45 }).toBuffer();
    expect(bytes.byteLength).toBeLessThan(2 * 1024 * 1024);
    await putSharePhoto(f.memberId, { from: 'bytes', bytes }, f.input.beforeMutationTx);
    expect(stored.get(key(f.memberId, (await f.photos())[0]!.imageKey!))!.byteLength).toBeLessThanOrEqual(2 * 1024 * 1024);
  });
  it('reports a superseded pick when a second upload publishes first', async () => {
    const f = await fixture(), put = mocks.stage.getMockImplementation()!;
    mocks.stage.mockImplementationOnce(async request => { await put(request); await f.pick(); });
    await expect(f.pick()).rejects.toMatchObject({ httpStatus: 409, code: 'PROGRESS_SHARE_PHOTO_SUPERSEDED' });
    expect((await f.photos()).map(row => row.status)).toEqual(['current']);
  });
  it('a pick after Turn off is refused and stores nothing', async () => {
    const f = await fixture('pushups.reps', { photo: false });
    await f.decide('deny');
    await expect(f.pick()).rejects.toMatchObject({ httpStatus: 409, code: 'PROGRESS_SHARE_PHOTO_OFF' });
    expect(await f.photos()).toEqual([]); expect(mocks.stage).not.toHaveBeenCalled();
  });
  it('a Turn off during the upload wins: the copy is purged and the pick fails', async () => {
    const f = await fixture('pushups.reps', { photo: false }), put = mocks.stage.getMockImplementation()!;
    mocks.stage.mockImplementationOnce(async request => { await put(request); await f.decide('deny'); });
    await expect(f.pick()).rejects.toMatchObject({ code: 'PROGRESS_SHARE_PHOTO_OFF' });
    expect(await f.photos()).toEqual([]); expect(stored.size).toBe(0);
  });
  it('another member\'s or a missing post is not a source', async () => {
    const f = await fixture('pushups.reps', { photo: false });
    await expect(putSharePhoto(f.memberId, { from: 'post', entryId: 'entry-not-mine' }, f.input.beforeMutationTx)).rejects.toMatchObject({ httpStatus: 404 });
    expect(mocks.readProfile).not.toHaveBeenCalled(); expect(await f.photos()).toEqual([]);
  });
});

async function legacyImage(f: Awaited<ReturnType<typeof fixture>>, kind: 'photo' | 'picture') {
  const storageKey = `progress/${randomUUID()}.jpg`;
  const table = kind === 'photo' ? 'game_progress_share_photo' : 'game_progress_share';
  const envelope = await secureBox.sealHostedUserSecureBoxBytes({
    userId: f.memberId, lane: 'hosted-member-private-field', scope: 'game-progress',
    aad: { purpose: 'game-progress', table, rowId: storageKey, field: 'bytes' }, value: source,
  });
  legacy.set(key(f.memberId, storageKey), envelope);
  const data = { memberId: f.memberId, storageKey };
  if (kind === 'photo') await db.gameProgressSharePhoto.create({ data: { ...data, status: 'current' } });
  else await db.gameProgressShare.create({ data: { ...data, status: 'ready', awardLookup: f.input.awardId } });
  return storageKey;
}

describe.skipIf(!enabled)('medal image migration', () => {
  it('reports conversions for both medal kinds on the same Ops action and skips them on replay', async () => {
    const f = await fixture('pushups.reps', { photo: false });
    await legacyImage(f, 'photo');
    await legacyImage(f, 'picture');
    const migrate = async () => {
      const response = await migrateImages(new Request('https://example.test/api/ops/image-migration', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ memberId: f.memberId }),
      }));
      expect(response.ok).toBe(true);
      return response.json();
    };
    const moved = { migrated: 1, purged: 0, skipped: 0 };
    expect(await migrate()).toMatchObject({ medalPhotos: moved, medalPictures: moved, photos: { migrated: 0 }, paintings: 0 });
    const replayed = { migrated: 0, purged: 0, skipped: 1 };
    expect(await migrate()).toMatchObject({ medalPhotos: replayed, medalPictures: replayed });
    expect(mocks.stage).toHaveBeenCalledTimes(2);
    expect(mocks.purge).toHaveBeenCalledTimes(4);
  });

  it.each(['photo', 'picture'] as const)('recovers a legacy %s after stage, election and the old purge', async kind => {
    const f = await fixture('pushups.reps', { photo: false });
    const storageKey = await legacyImage(f, kind);
    const where = { storageKey };
    const row = () => kind === 'photo' ? db.gameProgressSharePhoto.findUniqueOrThrow({ where }) : db.gameProgressShare.findUniqueOrThrow({ where });
    const read = () => kind === 'photo' ? readSharePhoto(f.memberId, 'photo') : readProgressShareImage(f.input, 'photo');
    expect(await read()).toEqual(source);
    const migrate = () => migrateMedalImages(f.memberId);
    // Losing the process after verification leaves only the creator tag for this first key.
    if (kind === 'photo') vi.spyOn(db.gameProgressSharePhoto, 'updateMany').mockRejectedValueOnce(new Error('interrupted'));
    else vi.spyOn(db.gameProgressShare, 'updateMany').mockRejectedValueOnce(new Error('interrupted'));
    await expect(migrate()).rejects.toThrow('interrupted');
    expect((await row()).imageKey).toBeNull();
    expect(legacy.has(key(f.memberId, storageKey))).toBe(true);
    mocks.purge.mockRejectedValueOnce(new Error('purge unavailable'));
    await expect(migrate()).rejects.toThrow('purge unavailable');
    const elected = (await row()).imageKey!;
    const attempts = mocks.stage.mock.calls.map(([input]) => input.mediaId);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).not.toBe(elected);
    expect(attempts[1]).toBe(elected);
    expect(await read()).toEqual(delivery(f.memberId, elected));

    const purge = mocks.purge.getMockImplementation()!;
    mocks.purge.mockImplementationOnce(async (owner, id) => { await purge(owner, id); throw new Error('acknowledgement lost'); });
    await expect(migrate()).rejects.toThrow('acknowledgement lost');
    expect(legacy.has(key(f.memberId, storageKey))).toBe(false);
    for (let n = 0; n < 2; n++) {
      expect(await migrate()).toMatchObject({ medalPhotos: { migrated: 0 }, medalPictures: { migrated: 0 } });
    }
    expect(await row()).toMatchObject({ storageKey, imageKey: elected });
    expect(mocks.stage).toHaveBeenCalledTimes(2);
    if (kind === 'photo') {
      mocks.make.mockImplementationOnce(async bytes => { expect(bytes).toEqual(source); return Buffer.from(source); });
      await startProgressShare(f.input); await tasks[0]();
      expect(await f.share()).toMatchObject({ status: 'ready' });
    }
  });

  it.each(['photo', 'picture'] as const)('purges a losing %s election and replays terminal cleanup', async kind => {
    const f = await fixture('pushups.reps', { photo: false });
    const storageKey = await legacyImage(f, kind);
    const where = { storageKey };
    const sign = mocks.sign.getMockImplementation()!;
    mocks.sign.mockImplementationOnce(async request => {
      if (kind === 'photo') await db.gameProgressSharePhoto.update({ where, data: { status: 'retired' } });
      else await db.gameProgressShare.update({ where, data: { status: 'failed', failureCode: 'timeout' } });
      return sign(request);
    });
    const counts = kind === 'photo' ? 'medalPhotos' : 'medalPictures';
    expect((await migrateMedalImages(f.memberId))[counts]).toMatchObject({ skipped: 1, migrated: 0 });
    expect(mocks.purgeImage).toHaveBeenCalledExactlyOnceWith({ userId: f.memberId, mediaId: mocks.stage.mock.calls[0][0].mediaId });
    expect(mocks.purge).not.toHaveBeenCalled();
    expect((await migrateMedalImages(f.memberId))[counts]).toMatchObject({ purged: 1, migrated: 0 });
    expect(mocks.purge).toHaveBeenCalledWith(f.memberId, storageKey);
    if (kind === 'photo') expect(await f.photos()).toEqual([]);
    else expect(await f.share()).toMatchObject({ status: 'failed', failureCode: 'timeout', storageKey, imageKey: null });
  });
});

describe.skipIf(!enabled)('shared place art Ops migration', () => {
  const poster = 'poster:v1:ops-copy', story = 'story:v1:ops-copy', map = 'map:v1:ops-copy';
  const where = { key: poster };
  const post = (body: object = { placeArt: true }) => migrateImages(new Request('https://example.test/api/ops/image-migration', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  const migrate = async () => {
    const response = await post();
    expect(response.status).toBe(200);
    return response.json();
  };
  afterEach(async () => { await db.gamePlaceArt.deleteMany({ where: { key: { in: [poster, story, map] } } }); });

  it('rejects the storage owner on the member path', async () => {
    const memberId = 'shared:place-art';
    expect((await post({ memberId })).status).toBe(400);
    expect((await post({ placeArt: true, memberId: 'hbm_fixture' })).status).toBe(400);
    expect((await post({ placeArt: false })).status).toBe(400);
    expect(mocks.stage).not.toHaveBeenCalled();
  });

  it('copies stories once and purges only the image that loses a concurrent copy', async () => {
    const json = JSON.stringify({ title: 'Harbor cliffs', facts: ['A lighthouse marks the harbor entrance.', 'The cliffs shelter a small cove.', 'Fishing boats use the stone quay.'] });
    await db.gamePlaceArt.createMany({ data: [
      { key: poster, kind: 'poster', status: 'ready', bytes: new Uint8Array(source) },
      { key: story, kind: 'story', status: 'ready', bytes: Buffer.from(json) },
      { key: map, kind: 'map', status: 'failed', failureCode: 'refused' },
    ] });
    const sign = mocks.sign.getMockImplementation()!;
    mocks.sign.mockImplementationOnce(async input => {
      expect(await migrate()).toEqual({ stories: 0, images: { migrated: 1, skipped: 0 } });
      return sign(input);
    });
    expect(await migrate()).toEqual({ stories: 1, images: { migrated: 0, skipped: 1 } });
    const [loser, winner] = mocks.stage.mock.calls.map(([input]) => input.mediaId);
    expect(loser).not.toBe(winner);
    expect(mocks.purgeImage).toHaveBeenCalledExactlyOnceWith({ userId: 'shared:place-art', mediaId: loser });
    expect(stored.get(key('shared:place-art', winner))).toEqual(source);
    expect(await db.gamePlaceArt.findUniqueOrThrow({ where })).toMatchObject({ imageKey: winner, bytes: null });
    expect(await db.gamePlaceArt.findUniqueOrThrow({ where: { key: story } })).toMatchObject({ storyJson: json, bytes: null });
    expect(await db.gamePlaceArt.findUniqueOrThrow({ where: { key: map } })).toMatchObject({ status: 'failed', failureCode: 'refused', imageKey: null });
    expect(await migrate()).toEqual({ stories: 0, images: { migrated: 0, skipped: 0 } });
    expect(mocks.stage).toHaveBeenCalledTimes(2);
  });

  it('retries from bytes after an interrupted stage and keeps a committed key after a lost response', async () => {
    await db.gamePlaceArt.create({ data: { ...where, kind: 'poster', status: 'ready', bytes: new Uint8Array(source) } });
    vi.spyOn(db.gamePlaceArt, 'updateMany').mockRejectedValueOnce(new Error('interrupted after verification'));
    expect((await post()).ok).toBe(false);
    const legacy = await db.gamePlaceArt.findUniqueOrThrow({ where });
    expect(legacy.imageKey).toBeNull();
    expect(Buffer.from(legacy.bytes!)).toEqual(source);

    // The copy commits, then the process loses the response before checking for the next row.
    vi.spyOn(db.gamePlaceArt, 'findFirst').mockResolvedValueOnce(legacy).mockRejectedValueOnce(new Error('interrupted after commit'));
    expect((await post()).ok).toBe(false);
    const [abandoned, elected] = mocks.stage.mock.calls.map(([input]) => input.mediaId);
    expect(elected).toBeTruthy();
    expect(elected).not.toBe(abandoned);
    expect(await db.gamePlaceArt.findUniqueOrThrow({ where })).toMatchObject({ imageKey: elected, bytes: null });
    expect(await migrate()).toEqual({ stories: 0, images: { migrated: 0, skipped: 0 } });
    expect(mocks.stage).toHaveBeenCalledTimes(2);
    expect(stored.get(key('shared:place-art', elected))).toEqual(source);
    expect(mocks.purgeImage).not.toHaveBeenCalled();
  });
});

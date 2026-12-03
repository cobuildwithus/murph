import { createHash } from "node:crypto";
import sharp, { type Metadata } from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE, GET, PUT } from "../app/api/game/v1/health/photos/[id]/route";
import { deleteHealthAttachmentsForAccount } from "../src/lib/health-wins/media";
import { getPrisma } from "../src/lib/prisma";

const mocks = vi.hoisted(() => ({
  find: vi.fn(), many: vi.fn(), retire: vi.fn(), create: vi.fn(), count: vi.fn(), update: vi.fn(), remove: vi.fn(),
  post: vi.fn(), reauth: vi.fn(), readAuth: vi.fn(), openKey: vi.fn(), openPhoto: vi.fn(), delivery: vi.fn(), purgeImage: vi.fn(),
  read: vi.fn(), put: vi.fn(), purge: vi.fn(), authority: vi.fn(), flag: vi.fn(),
}));
const db = {
  healthPostAttachment: {
    findFirst: mocks.find, findMany: mocks.many, updateManyAndReturn: mocks.retire, createMany: mocks.create, count: mocks.count, updateMany: mocks.update, deleteMany: mocks.remove,
  },
  $transaction: (run: (tx: object) => Promise<unknown>) => run(db),
};
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => db }));
vi.mock("../src/lib/game/http/auth", () => ({
  requireGameMemberAuth: async () => ({ member: { id: "reader" } }), assertGameMemberAuthCurrentTx: mocks.reauth,
  assertGameMemberAuthCurrentForRead: mocks.readAuth,
}));
vi.mock("../src/lib/health-wins/flag", () => ({ assertHealthFeedEnabled: mocks.flag }));
vi.mock("../src/lib/browser-vault/authority", () => ({ assertBrowserVaultMemberAuthority: mocks.authority }));
vi.mock("../src/lib/health-wins/audience", () => ({ findVisibleHealthPost: mocks.post }));
vi.mock("../src/lib/health-wins/crypto", () => ({
  openHealthTexts: mocks.openKey, openHealthPhoto: mocks.openPhoto,
}));
vi.mock("../src/lib/hosted-execution/control", () => ({
  readHostedExecutionControlClientIfConfigured: () => ({
    putPrivateImage: mocks.put, privateImageDelivery: mocks.delivery, purgePrivateImage: mocks.purgeImage,
  }),
}));
vi.mock("../src/lib/game/progress/media-store", () => ({
  progressMediaStore: () => ({ readProgressPic: mocks.read }), purgeProgressMedia: mocks.purge,
}));
const photoId = "7daa778d-cc02-4190-a954-957d74950342";
const binding = { id: photoId, memberId: "poster", postId: "post", storageKeyEncrypted: "sealed-key" };
const post = { id: "post", authorMemberId: "poster", version: 1 };
const context = { params: Promise.resolve({ id: photoId }) };
const url = "https://example.test/api/game/v1/health/photos/" + photoId;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.openKey.mockImplementation(async (entries: unknown[]) => entries.map(() => "synthetic-object-key"));
  mocks.read.mockResolvedValue({ envelope: "sealed-photo" });
  mocks.find.mockResolvedValue(binding);
  mocks.update.mockResolvedValue({ count: 1 });
  mocks.create.mockResolvedValue({ count: 1 });
  mocks.count.mockResolvedValue(1);
  mocks.post.mockResolvedValue(post);
});

describe("health photo upload, serving and retirement", () => {
  it("registers before storage and makes the oriented, metadata-free JPEG ready to publish", async () => {
    const input = await sharp({ create: { width: 4, height: 6, channels: 3, background: "teal" } })
      .withMetadata({ orientation: 6 }).jpeg().toBuffer();
    let metadata: Metadata | undefined;
    mocks.put.mockImplementation(async ({ bytes, sha256 }) => {
      metadata = await sharp(bytes).metadata();
      expect(sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    });
    mocks.find.mockResolvedValue({ ...binding, memberId: "reader", postId: null });
    const response = await PUT(new Request(url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: new Uint8Array(input) }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ attachmentId: photoId });
    expect(metadata).toMatchObject({ width: 6, height: 4 });
    expect(metadata?.exif).toBeUndefined();
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({
      data: [{ id: photoId, memberId: "reader", kind: "photo", status: "pending", migrationImageKey: null, storageKeyEncrypted: null, imageKey: expect.stringMatching(/^x\/[0-9a-f-]{36}$/u) }],
    }));
    expect(mocks.create.mock.invocationCallOrder[0]).toBeLessThan(mocks.put.mock.invocationCallOrder[0]!);
    expect(mocks.put.mock.invocationCallOrder[0]).toBeLessThan(mocks.update.mock.invocationCallOrder[0]!);
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "ready" } }));
  });

  it("returns a conflict before writing photo bytes when the member's drafts are full", async () => {
    const input = await sharp({ create: { width: 2, height: 3, channels: 3, background: "blue" } }).jpeg().toBuffer();
    mocks.count.mockResolvedValue(21);
    const response = await PUT(new Request(url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: new Uint8Array(input) }), context);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "HEALTH_PHOTO_LIMIT" } });
    expect(mocks.put).not.toHaveBeenCalled();
    expect(mocks.count).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ kind: "photo" }) }));
  });

  it("discards a draft after consent withdrawal, with a retryable purge boundary", async () => {
    mocks.find.mockResolvedValue({ id: photoId, memberId: "reader", postId: null, storageKeyEncrypted: "sealed-key" });
    mocks.authority.mockRejectedValue(new Error("Withdrawn"));
    mocks.purge.mockRejectedValueOnce(new Error("Unavailable"));
    expect((await DELETE(new Request(url), context)).status).toBe(503);
    expect(mocks.remove).not.toHaveBeenCalled();
    expect((await DELETE(new Request(url), context)).status).toBe(200);
    expect(mocks.purge).toHaveBeenCalledTimes(2);
    expect(mocks.authority).not.toHaveBeenCalled();
    expect(mocks.remove).toHaveBeenCalledOnce();
  });

  it("keeps a published photo tied to its post", async () => {
    mocks.find.mockResolvedValue({ ...binding, memberId: "reader" });
    expect((await DELETE(new Request(url), context)).status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.purge).not.toHaveBeenCalled();
  });

  it("checks the live parent before opening any key", async () => {
    mocks.post.mockResolvedValue(null);
    const response = await GET(new Request(url), context);
    expect(response.status).toBe(404);
    expect(mocks.openKey).not.toHaveBeenCalled();
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("zeros decrypted bytes when the viewer loses access during the read", async () => {
    const privateBytes = Uint8Array.of(5, 8);
    mocks.post.mockResolvedValueOnce(post).mockResolvedValueOnce(null);
    mocks.openPhoto.mockResolvedValue(privateBytes);
    const response = await GET(new Request(url), context);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(privateBytes).toEqual(Uint8Array.of(0, 0));
    expect(mocks.readAuth).toHaveBeenCalledOnce();
    expect(mocks.reauth).not.toHaveBeenCalled();
  });

  it("returns published bytes only after the parent and attachment recheck", async () => {
    mocks.openPhoto.mockResolvedValue(Uint8Array.of(2, 7));
    const response = await GET(new Request(url), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.of(2, 7));
    expect(mocks.post).toHaveBeenCalledTimes(2);
  });

  it("serves signed photos after rechecking the binding and rejects unknown variants", async () => {
    const delivery = { url: "https://imagedelivery.net/example/photo?sig=fixture&exp=1", expiresAt: "2031-01-01T00:00:00Z" };
    mocks.find.mockResolvedValue({ ...binding, imageKey: "x/fixture" });
    mocks.delivery.mockResolvedValue(delivery);
    const request = (variant: string) => GET(new Request(url + "?delivery=signed&variant=" + variant), context);
    expect((await request("face")).status).toBe(400);
    expect(mocks.delivery).not.toHaveBeenCalled();
    const response = await request("avatar");
    expect(await response.json()).toEqual(delivery);
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(mocks.delivery).toHaveBeenCalledExactlyOnceWith({ userId: "poster", mediaId: "x/fixture", variant: "avatar" });
    mocks.find.mockResolvedValueOnce({ ...binding, imageKey: "x/fixture" }).mockResolvedValueOnce(null);
    expect((await request("photo")).status).toBe(404);
  });

  it("keeps ownership on failed purge and deletes its row only after a successful retry", async () => {
    const row = { id: photoId, memberId: "poster", imageKey: "x/photo", storageKeyEncrypted: "sealed-key" };
    const painting = { id: "painting", memberId: "poster", imageKey: "x/painting", storageKeyEncrypted: null };
    mocks.many.mockResolvedValue([row, painting]);
    mocks.retire.mockResolvedValue([row, painting]);
    mocks.purge.mockRejectedValueOnce(new Error("Unavailable"));
    await expect(deleteHealthAttachmentsForAccount(["poster"], getPrisma())).rejects.toThrow("Unavailable");
    expect(mocks.retire).toHaveBeenCalledWith(expect.objectContaining({ where: { memberId: "poster", id: { in: [photoId, painting.id] } }, data: { status: "retired" } }));
    expect(mocks.remove).not.toHaveBeenCalled();
    await deleteHealthAttachmentsForAccount(["poster"], getPrisma());
    expect(mocks.purge).toHaveBeenCalledTimes(2);
    expect(mocks.purgeImage).toHaveBeenCalledWith({ userId: "poster", mediaId: painting.imageKey });
    expect(mocks.purgeImage).toHaveBeenCalledWith({ userId: "poster", mediaId: row.imageKey });
    expect(mocks.remove).toHaveBeenCalledWith({ where: { ...row, status: "retired" } });
  });
});

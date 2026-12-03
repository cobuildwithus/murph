import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createGameImageStore, deleteGameImagesForUser, GameImageConflictError, GameImageInvalidError, type GameImagesBinding } from "../src/game-image-store.ts";
import { assertPrivateGameImageVariants } from "../scripts/deploy-game-images.ts";
import { gameImageRoutes } from "../src/worker/route-handlers/game-images.ts";
import { gameMediaRoutes } from "../src/worker/route-handlers/game-media.ts";
import { hostedGameMediaObjectKey, hostedGameMediaUserPrefix } from "../src/storage-paths.ts";
import { deleteHostedUserR2DataBeforeStateDeletion } from "../src/user-runner/user-data-deletion.ts";
import { readHostedExecutionEnvironment } from "../src/env.ts";
import { createHostedExecutionTestEnv } from "./hosted-execution-fixtures.ts";
import type { WorkerRouteContext } from "../src/worker-routes/shared.ts";
import { MemoryEncryptedR2Bucket } from "./test-helpers.ts";

const deploymentOrigin = "https://runner.example.test";
const bytes = new Uint8Array([255, 216, 255, 224, 1, 2, 3]);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const mediaId = `${sha256}.jpg`;
const exclusiveId = "x/72f6db2e-0367-4da1-a8aa-41e23dd50327";
const tombstone = { schema: "murph.game-image-tombstone.v1" };

class IndexBucket extends MemoryEncryptedR2Bucket {
  async list({ prefix = "", limit = 1000 }: { prefix?: string; limit?: number }) {
    const keys = [...this.objects.keys()].filter(key => key.startsWith(prefix));
    return { objects: keys.slice(0, limit).map(key => ({ key })), truncated: keys.length > limit };
  }
  readonly reads: string[] = [];
  override async get(key: string) {
    this.reads.push(key);
    const etag = this.etag(key);
    const object = await super.get(key);
    return object && { ...object, etag };
  }
  private etag(key: string) {
    const value = this.objects.get(key);
    return value === undefined ? undefined : createHash("sha256").update(value).digest("hex");
  }
  // Like R2: the stored object, or null when an `onlyIf` condition failed.
  override async put(key: string, value: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }): Promise<unknown> {
    const condition = options?.onlyIf;
    if (condition?.etagDoesNotMatch === "*" && this.objects.has(key)) return null;
    if (condition?.etagMatches !== undefined && this.etag(key) !== condition.etagMatches) return null;
    return super.put(key, value);
  }
}

function provider() {
  const stored = new Map<string, { creator: string }>();
  const info = vi.fn<GameImagesBinding["info"]>(async () => ({ format: "image/jpeg", width: 1280, height: 720 }));
  const sign = vi.fn<ReturnType<GameImagesBinding["hosted"]["image"]>["signedUrl"]>(async () => "https://imagedelivery.net/account/image/gamephoto?exp=9999999999&sig=synthetic");
  const deleted = vi.fn(async (id: string) => stored.delete(id));
  const upload = vi.fn(async (_bytes: ArrayBuffer, options: { creator: string; requireSignedURLs: true }) => {
    const id = randomUUID();
    stored.set(id, { creator: options.creator });
    return { id, requireSignedURLs: Boolean(options.requireSignedURLs) };
  });
  const images: GameImagesBinding = { info, hosted: {
    upload,
    image: (id) => ({ delete: () => deleted(id), signedUrl: sign }),
    list: async ({ creator, limit }) => {
      const all = [...stored].filter(([, value]) => value.creator === creator);
      return { images: all.slice(0, limit).map(([id, value]) => ({ id, creator: value.creator })), listComplete: all.length <= limit };
    },
  } };
  return { images, info, upload, sign, deleted, stored };
}

function exclusiveStore() {
  const bucket = new IndexBucket(), p = provider(), userId = "synthetic-owner";
  const store = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId });
  return { store, bucket, p, userId };
}

describe("private game Images", () => {
  it.each([exclusiveId.replace("db", "DB"), exclusiveId.replace("x/", "X/"), exclusiveId.replace("4da1", "1da1"), exclusiveId.replace("a8aa", "78aa"),
    exclusiveId.slice(2), exclusiveId + ".jpg", exclusiveId + "/extra", "x/" + mediaId, " " + exclusiveId])(
    "rejects a malformed exclusive id %s before accessing the index", async invalid => {
      const { store, bucket } = exclusiveStore();
      await expect(store.stat(invalid)).rejects.toThrow();
      await expect(store.upload(invalid, bytes, sha256)).rejects.toThrow();
      await expect(store.purge(invalid)).rejects.toThrow();
      expect(bucket.reads).toEqual([]);
      expect(bucket.objects.size).toBe(0);
    },
  );

  it("keeps the existing game pointer path and isolates identical bytes under exclusive keys", async () => {
    const { store, p, bucket, userId } = exclusiveStore();
    const secondId = `x/${randomUUID()}`;
    await store.upload(mediaId, bytes);
    await expect(store.stat(exclusiveId)).resolves.toBeNull();
    await expect(store.delivery(exclusiveId, "photo")).resolves.toBeNull();
    await store.upload(exclusiveId, bytes, sha256);
    await store.upload(secondId, bytes, sha256);
    const gameKey = (await hostedGameMediaObjectKey({ mediaId, userId })).replace(/\.json\.enc$/u, ".image.json");
    const prefix = await hostedGameMediaUserPrefix({ userId });
    expect([...bucket.objects.keys()]).toEqual([gameKey, `${prefix}${exclusiveId}.image.json`, `${prefix}${secondId}.image.json`]);
    expect(p.stored.size).toBe(3);
    await expect(store.purge(mediaId)).rejects.toThrow("exclusive");
    await store.purge(exclusiveId);
    expect(p.stored.size).toBe(2);
    await expect(store.delivery(mediaId, "photo")).resolves.not.toBeNull();
    await expect(store.delivery(secondId, "photo")).resolves.not.toBeNull();
  });

  it("verifies an exclusive JPEG's digest on every upload and rejects a different payload", async () => {
    const { store, p, bucket } = exclusiveStore();
    for (const size of [0, 4 * 1024 * 1024 + 1]) {
      await expect(store.upload(exclusiveId, new Uint8Array(size), sha256)).rejects.toThrow("size is invalid");
    }
    for (const invalid of [undefined, "bad-digest", "0".repeat(64)]) {
      await expect(store.upload(exclusiveId, bytes, invalid)).rejects.toBeInstanceOf(GameImageInvalidError);
    }
    expect(p.info).not.toHaveBeenCalled();
    p.info.mockResolvedValueOnce({ format: "image/heic", width: 10, height: 10 });
    await expect(store.upload(exclusiveId, bytes, sha256)).rejects.toBeInstanceOf(GameImageInvalidError);
    expect(bucket.objects.size).toBe(0);
    await store.upload(exclusiveId, bytes, sha256.toUpperCase());
    await store.upload(exclusiveId, bytes, sha256);
    const different = new Uint8Array([1, 2]);
    await expect(store.upload(exclusiveId, different, sha256)).rejects.toBeInstanceOf(GameImageInvalidError);
    await expect(store.upload(exclusiveId, different, createHash("sha256").update(different).digest("hex")))
      .rejects.toBeInstanceOf(GameImageConflictError);
    expect(p.upload).toHaveBeenCalledExactlyOnceWith(bytes.buffer, expect.objectContaining({ filename: "game.jpg", requireSignedURLs: true }));
    expect(JSON.parse([...bucket.objects.values()][0]!)).toMatchObject({ sha256, byteLength: bytes.length });
  });

  it("rejects a conflicting concurrent upload after deleting its losing provider object", async () => {
    const { store, p, bucket } = exclusiveStore();
    const different = new Uint8Array([1, 2]);
    const upload = p.upload.getMockImplementation()!;
    p.upload.mockImplementationOnce(async (...args) => {
      await store.upload(exclusiveId, bytes, sha256);
      return upload(...args);
    });
    await expect(store.upload(exclusiveId, different, createHash("sha256").update(different).digest("hex")))
      .rejects.toBeInstanceOf(GameImageConflictError);
    expect([...p.stored.keys()]).toEqual([JSON.parse([...bucket.objects.values()][0]!).imageId]);
    await expect(store.stat(exclusiveId)).resolves.toEqual({ byteLength: bytes.length });
    expect(bucket.objects.size).toBe(1);
  });

  it.each([true, false])("permanently tombstones an exclusive key, initially present=%s", async present => {
    const { store, bucket, p } = exclusiveStore();
    if (present) await store.upload(exclusiveId, bytes, sha256);
    await store.purge(exclusiveId);
    await store.purge(exclusiveId);
    expect([...bucket.objects.values()].map(value => JSON.parse(value))).toEqual([tombstone]);
    await expect(store.stat(exclusiveId)).resolves.toBeNull();
    await expect(store.delivery(exclusiveId, "photo")).resolves.toBeNull();
    await expect(store.upload(exclusiveId, bytes, sha256)).rejects.toThrow("purged");
    expect(p.stored.size).toBe(0);
    expect(p.deleted).toHaveBeenCalledTimes(present ? 1 : 0);
    expect(p.sign).not.toHaveBeenCalled();
  });

  it.each([true, false])("retains the cleanup id across a failed delete, already gone=%s", async gone => {
    const { store, bucket, p } = exclusiveStore();
    await store.upload(exclusiveId, bytes, sha256);
    const [imageId] = p.stored.keys();
    p.deleted.mockImplementationOnce(async id => {
      if (gone) p.stored.delete(id);
      throw new Error("Synthetic provider failure.");
    });
    await expect(store.purge(exclusiveId)).rejects.toThrow("Synthetic provider failure");
    expect([...bucket.objects.values()].map(value => JSON.parse(value))).toEqual([{ ...tombstone, imageId }]);
    await expect(store.stat(exclusiveId)).resolves.toBeNull();
    await expect(store.delivery(exclusiveId, "photo")).resolves.toBeNull();
    await expect(store.upload(exclusiveId, bytes, sha256)).rejects.toThrow("purged");
    await store.purge(exclusiveId);
    expect(p.deleted.mock.calls).toEqual([[imageId], [imageId]]);
    expect(p.stored.size).toBe(0);
    expect([...bucket.objects.values()].map(value => JSON.parse(value))).toEqual([tombstone]);
  });

  it("disposes of a provider upload when purge wins pointer creation", async () => {
    const { store, bucket, p } = exclusiveStore();
    const upload = p.upload.getMockImplementation()!;
    p.upload.mockImplementationOnce(async (...args) => {
      const image = await upload(...args);
      await store.purge(exclusiveId);
      expect([...bucket.objects.keys()].some(key => key.startsWith("game-image-uploads/"))).toBe(true);
      return image;
    });
    await expect(store.upload(exclusiveId, bytes, sha256)).rejects.toThrow("purged");
    expect(p.stored.size).toBe(0);
    expect([...bucket.objects.values()].map(value => JSON.parse(value))).toEqual([tombstone]);
  });

  it("retries the missing-pointer condition when upload publishes before purge", async () => {
    const { store, bucket, p } = exclusiveStore();
    const put = bucket.put.bind(bucket);
    vi.spyOn(bucket, "put").mockImplementation(async (key, value, options) => {
      if (value === JSON.stringify(tombstone) && options?.onlyIf?.etagDoesNotMatch === "*") {
        await store.upload(exclusiveId, bytes, sha256);
      }
      return put(key, value, options);
    });
    await store.purge(exclusiveId);
    expect(p.deleted).toHaveBeenCalledTimes(1);
    expect(p.stored.size).toBe(0);
    expect([...bucket.objects.values()].map(value => JSON.parse(value))).toEqual([tombstone]);
  });

  it("releases a confirmed-private loser's receipt so account deletion can sweep the orphan", async () => {
    const { store, bucket, p, userId } = exclusiveStore();
    const upload = p.upload.getMockImplementation()!;
    p.upload.mockImplementationOnce(async (...args) => {
      await store.purge(exclusiveId);
      return upload(...args);
    });
    p.deleted.mockRejectedValueOnce(new Error("Synthetic cleanup failure."));
    await expect(store.upload(exclusiveId, bytes, sha256)).rejects.toThrow("Synthetic cleanup failure");
    expect(p.stored.size).toBe(1);
    const [orphanId] = p.stored.keys();
    expect(p.deleted.mock.calls).toEqual([[orphanId]]);
    expect([...bucket.objects.values()].map(value => JSON.parse(value))).toEqual([tombstone]);
    await expect(store.delivery(exclusiveId, "photo")).resolves.toBeNull();
    await deleteGameImagesForUser(p.images, userId, bucket, deploymentOrigin);
    expect(p.deleted.mock.calls).toEqual([[orphanId], [orphanId]]);
    expect(p.stored.size).toBe(0);
  });

  it("rechecks the live pointer ETag when a concurrent purge finishes first", async () => {
    const { store, bucket, p } = exclusiveStore();
    await store.upload(exclusiveId, bytes, sha256);
    const [key] = bucket.objects.keys();
    const put = bucket.put.bind(bucket);
    let intervened = false;
    vi.spyOn(bucket, "put").mockImplementation(async (target, value, options) => {
      if (target === key && !intervened) {
        intervened = true;
        await store.purge(exclusiveId);
      }
      return put(target, value, options);
    });
    await store.purge(exclusiveId);
    expect(p.deleted).toHaveBeenCalledTimes(1);
    expect([...bucket.objects.values()].map(value => JSON.parse(value))).toEqual([tombstone]);
  });

  it("identifies a mismatched content key before inspection or storage", async () => {
    const bucket = new IndexBucket(), p = provider();
    const store = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "synthetic-owner" });
    const uploading = store.upload(mediaId, new Uint8Array([1]));
    await expect(uploading).rejects.toBeInstanceOf(GameImageInvalidError);
    await expect(uploading).rejects.toThrow("Game image content key does not match.");
    expect(p.info).not.toHaveBeenCalled();
    expect(p.upload).not.toHaveBeenCalled();
    expect(bucket.objects.size).toBe(0);
  });

  it.each([
    ["invalid image", Object.assign(new Error("synthetic private provider detail"), { code: 9412 }), "content is invalid"],
    ["inspection outage", new Error("synthetic private provider detail"), "inspection failed"],
  ])("keeps %s failures outside upload admission so account deletion can finish", async (_label, error, message) => {
    const bucket = new IndexBucket(), p = provider();
    p.info.mockRejectedValueOnce(error);
    const store = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "member_leo" });
    const uploading = store.upload(mediaId, bytes);
    await expect(uploading).rejects.toThrow(message);
    if (_label === "invalid image") await expect(uploading).rejects.toBeInstanceOf(GameImageInvalidError);
    else await expect(uploading).rejects.not.toBeInstanceOf(GameImageInvalidError);
    expect(p.upload).not.toHaveBeenCalled();
    expect(bucket.objects.size).toBe(0);
    await expect(deleteGameImagesForUser(p.images, "member_leo", bucket, deploymentOrigin)).resolves.toBeUndefined();
  });

  it.each([
    { format: "image/svg+xml" },
    { format: "image/gif", width: 1280, height: 720 },
    { format: "image/heic", width: 1280, height: 720 },
    { format: "image/jpeg", width: 12_001, height: 1 },
    { format: "image/jpeg", width: 11_000, height: 11_000 },
    { format: "image/jpeg", width: 0, height: 720 },
    { format: "image/jpeg", width: 1280.5, height: 720 },
  ])("rejects unsupported or oversized raster metadata before admitting uploads: %j", async (info) => {
    const bucket = new IndexBucket(), p = provider();
    p.info.mockResolvedValueOnce(info);
    const uploading = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "member_leo" }).upload(mediaId, bytes);
    await expect(uploading).rejects.toThrow("content is invalid");
    await expect(uploading).rejects.toBeInstanceOf(GameImageInvalidError);
    expect(p.upload).not.toHaveBeenCalled();
    expect(bucket.objects.size).toBe(0);
  });

  it("accepts HEIC raster inspection without changing its content address", async () => {
    const bucket = new IndexBucket(), p = provider();
    p.info.mockResolvedValueOnce({ format: "image/heic", width: 4032, height: 3024 });
    const store = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "member_leo" });
    await store.upload(mediaId.replace(".jpg", ".heic"), bytes);
    expect(p.upload).toHaveBeenCalledExactlyOnceWith(bytes.buffer, expect.objectContaining({ filename: "game.heic" }));
    expect(await new Response(p.info.mock.calls[0]![0]).arrayBuffer()).toEqual(bytes.buffer);
  });

  it("fences an upload whose inspection finishes after account deletion", async () => {
    const bucket = new IndexBucket(), p = provider();
    let release!: () => void, started!: () => void;
    const inspecting = new Promise<void>(resolve => { started = resolve; });
    const barrier = new Promise<void>(resolve => { release = resolve; });
    p.info.mockImplementationOnce(async () => {
      started(); await barrier;
      return { format: "image/jpeg", width: 1280, height: 720 };
    });
    const uploading = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "member_leo" }).upload(mediaId, bytes);
    await inspecting;
    await deleteGameImagesForUser(p.images, "member_leo", bucket, deploymentOrigin);
    release();
    await expect(uploading).rejects.toThrow("owner was deleted");
    expect(p.upload).not.toHaveBeenCalled();
    expect([...bucket.objects.keys()].some(key => key.startsWith("game-image-uploads/"))).toBe(false);
  });

  it.each(["", "not-an-origin", "file:///tmp", "https://user:password@runner.example.test"])("rejects invalid deployment scope %s before storage", (origin) => {
    const bucket = new IndexBucket(), p = provider();
    expect(() => createGameImageStore({ deploymentOrigin: origin, bucket, images: p.images, userId: "member_leo" }))
      .toThrow("deployment origin is invalid");
    expect(bucket.objects.size).toBe(0);
  });

  it("keeps only opaque provider pointers in R2 and signs a fixed variant for five minutes", async () => {
    const bucket = new IndexBucket(), p = provider();
    const store = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "member_leo" });
    await store.upload(mediaId, bytes);
    const [pointerKey] = [...bucket.objects.keys()];
    // A won conditional write is its own confirmation: the pointer is read
    // once before the upload (is it already stored?) and never again.
    expect(bucket.reads.filter(key => key === pointerKey)).toHaveLength(1);
    await store.upload(mediaId, bytes);
    expect(p.upload).toHaveBeenCalledTimes(1);
    expect(p.upload.mock.calls[0]?.[1]).toMatchObject({ requireSignedURLs: true });
    expect(p.upload.mock.calls[0]?.[1].creator).not.toContain("member_leo");
    const [pointer] = [...bucket.objects.values()];
    expect(JSON.parse(pointer!)).toEqual({ schema: "murph.game-image.v1", imageId: expect.any(String), byteLength: bytes.length });
    expect(pointer).not.toContain("sig=");
    await expect(store.stat(mediaId)).resolves.toEqual({ byteLength: bytes.length });
    await expect(store.delivery(mediaId, "avatar")).resolves.toMatchObject({ url: expect.stringContaining("imagedelivery.net") });
    expect(p.sign).toHaveBeenCalledWith({ variant: "gameavatar", expiresIn: 300 });
    await store.delivery(mediaId, "photo");
    expect(p.sign).toHaveBeenLastCalledWith({ variant: "gamephoto", expiresIn: 300 });
    await store.delivery(mediaId, "face");
    expect(p.sign).toHaveBeenLastCalledWith({ variant: "gameface", expiresIn: 300 });
    await store.delivery(mediaId, "thumb");
    expect(p.sign).toHaveBeenLastCalledWith({ variant: "gamethumb", expiresIn: 300 });
  });

  it("returns a stored copy without waiting on the inspection that ran alongside it", async () => {
    const bucket = new IndexBucket(), p = provider();
    const store = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "member_leo" });
    await store.upload(mediaId, bytes);
    p.info.mockRejectedValueOnce(new Error("synthetic inspection outage"));
    await expect(store.upload(mediaId, bytes)).resolves.toBeUndefined();
    expect(p.upload).toHaveBeenCalledTimes(1);
  });

  it("replies once the pointer is stored and clears its receipt after the reply", async () => {
    const bucket = new IndexBucket(), p = provider();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const remove = bucket.delete.bind(bucket);
    vi.spyOn(bucket, "delete").mockImplementation(async (key) => { await held; return remove(key); });
    const after: Promise<unknown>[] = [];
    const store = createGameImageStore({
      deploymentOrigin, bucket, images: p.images, userId: "member_leo", executionCtx: { waitUntil: work => { after.push(work); } },
    });
    const receipts = () => [...bucket.objects.keys()].filter(key => key.startsWith("game-image-uploads/"));
    await store.upload(mediaId, bytes);
    await expect(store.stat(mediaId)).resolves.toEqual({ byteLength: bytes.length });
    expect(receipts()).toHaveLength(1);
    release();
    await Promise.all(after);
    expect(receipts()).toHaveLength(0);
  });

  it("signs provider-valid variants accepted by deployment admission", async () => {
    const bucket = new IndexBucket(), p = provider();
    const store = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "member_leo" });
    await store.upload(mediaId, bytes);
    await store.delivery(mediaId, "avatar");
    await store.delivery(mediaId, "photo");
    await store.delivery(mediaId, "face");
    expect(p.sign).toHaveBeenLastCalledWith({ variant: "gameface", expiresIn: 300 });
    await store.delivery(mediaId, "thumb");
    const signedVariants = p.sign.mock.calls.map(([options]) => options.variant);
    expect(signedVariants).toEqual(["gameavatar", "gamephoto", "gameface", "gamethumb"]);
    const variants = Object.fromEntries(signedVariants.map((id, index) => {
      expect(id).toMatch(/^[a-zA-Z0-9]+$/u);
      const pixels = [600, 1600, 240, 480][index];
      return [id, { id, neverRequireSignedURLs: false,
        options: { width: pixels, height: id === "gamethumb" ? 640 : pixels,
          fit: id === "gamethumb" || id === "gameface" ? "crop" : "scale-down", metadata: "none" } }];
    }));
    await expect(assertPrivateGameImageVariants({
      CLOUDFLARE_ACCOUNT_ID: "synthetic-account", CLOUDFLARE_API_TOKEN: "synthetic-token",
    }, async () => Response.json({ success: true, result: { variants } }))).resolves.toBeUndefined();
  });

  it("elects one provider image for concurrent upload retries and deletes the loser", async () => {
    const bucket = new IndexBucket(), p = provider();
    const store = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "member_leo" });
    // Hold both requests inside the provider so neither sees a completed pointer.
    const original = p.upload.getMockImplementation()!;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    p.upload.mockImplementation(async (...args) => {
      if (p.upload.mock.calls.length === 2) release();
      await barrier;
      return original(...args);
    });
    await Promise.all([store.upload(mediaId, bytes), store.upload(mediaId, bytes)]);
    expect(p.upload).toHaveBeenCalledTimes(2);
    expect(p.stored.size).toBe(1);
    expect(p.deleted).toHaveBeenCalledTimes(1);
    const pointer = JSON.parse([...bucket.objects.values()][0]!);
    expect(p.stored.has(pointer.imageId)).toBe(true);
  });

  it("rejects a mismatched content hash and never finds another owner's pointer", async () => {
    const bucket = new IndexBucket(), p = provider();
    const leo = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "member_leo" });
    await expect(leo.upload(mediaId, new Uint8Array([1]))).rejects.toThrow("content key");
    expect(p.upload).not.toHaveBeenCalled();
    await leo.upload(mediaId, bytes);
    const ava = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "member_ava" });
    await expect(ava.stat(mediaId)).resolves.toBeNull();
    await expect(ava.delivery(mediaId, "photo")).resolves.toBeNull();
    expect(p.sign).not.toHaveBeenCalled();
  });

  it("deletes an upload when the provider does not confirm private access", async () => {
    const p = provider();
    p.upload.mockResolvedValueOnce({ id: randomUUID(), requireSignedURLs: false });
    const bucket = new IndexBucket();
    await expect(createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "member_leo" }).upload(mediaId, bytes))
      .rejects.toThrow("privacy");
    expect(p.deleted).toHaveBeenCalledTimes(1);
    expect(bucket.objects.size).toBe(0);
  });

  it("keeps the ordinary receipt when deletion of a privacy-unconfirmed image fails", async () => {
    const { store, bucket, p, userId } = exclusiveStore();
    const id = randomUUID();
    p.upload.mockResolvedValueOnce({ id, requireSignedURLs: false });
    p.deleted.mockRejectedValueOnce(new Error("Synthetic cleanup failure."));
    await expect(store.upload(exclusiveId, bytes, sha256)).rejects.toThrow("Synthetic cleanup failure");
    expect(p.deleted).toHaveBeenCalledExactlyOnceWith(id);
    expect([...bucket.objects.values()].map(value => JSON.parse(value))).toEqual([{ schema: "murph.game-image-upload.v1" }]);
    await expect(deleteGameImagesForUser(p.images, userId, bucket, deploymentOrigin)).rejects.toThrow("not drained");
  });

  it("rejects unsigned URLs and unexpected delivery origins", async () => {
    const p = provider(), bucket = new IndexBucket();
    const store = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "member_leo" });
    await store.upload(mediaId, bytes);
    for (const url of ["https://imagedelivery.net/account/id/photo", "https://other.example.test/image?sig=x&exp=1"]) {
      p.sign.mockResolvedValueOnce(url);
      await expect(store.delivery(mediaId, "photo")).rejects.toThrow("delivery URL");
    }
  });

  it("account deletion removes referenced and orphaned images, preserving other members", async () => {
    const { p, bucket, store, userId } = exclusiveStore();
    await store.upload(mediaId, bytes);
    await store.upload(exclusiveId, bytes, sha256);
    await store.purge(`x/${randomUUID()}`);
    const creator = p.upload.mock.calls[0]![1].creator;
    p.stored.set(randomUUID(), { creator });
    const other = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "synthetic-neighbor" });
    await other.upload(exclusiveId, bytes, sha256);
    await deleteGameImagesForUser(p.images, userId, bucket, deploymentOrigin);
    const cleanup = await deleteHostedUserR2DataBeforeStateDeletion({ bucket, userId });
    expect(cleanup.deletedObjectCount).toBe(3);
    await expect(store.stat(exclusiveId)).resolves.toBeNull();
    await expect(other.stat(exclusiveId)).resolves.toEqual({ byteLength: bytes.length });
    await expect(store.purge(exclusiveId)).rejects.toThrow("owner was deleted");
    const prefix = await hostedGameMediaUserPrefix({ userId });
    expect([...bucket.objects.keys()].some(key => key.startsWith(prefix))).toBe(false);
    expect(p.stored.size).toBe(1);
    expect([...p.stored.values()][0]?.creator).not.toBe(creator);
    await expect(deleteGameImagesForUser(undefined, userId, bucket, deploymentOrigin)).rejects.toThrow("unavailable");
  });

  it("isolates account-wide Images deletion between deployment origins", async () => {
    const p = provider(), productionBucket = new IndexBucket(), previewBucket = new IndexBucket();
    const production = createGameImageStore({ deploymentOrigin, bucket: productionBucket,
      images: p.images, userId: "member_leo" });
    const previewOrigin = "https://preview.example.test";
    const preview = createGameImageStore({ deploymentOrigin: previewOrigin, bucket: previewBucket,
      images: p.images, userId: "member_leo" });
    await production.upload(mediaId, bytes);
    await preview.upload(mediaId, bytes);
    const productionCreator = p.upload.mock.calls[0]![1].creator;
    expect(p.upload.mock.calls[1]![1].creator).not.toBe(productionCreator);
    await deleteGameImagesForUser(p.images, "member_leo", previewBucket, previewOrigin);
    expect([...p.stored.values()]).toEqual([{ creator: productionCreator }]);
    await expect(production.delivery(mediaId, "photo")).resolves.not.toBeNull();
    // A different deployment's fence must not reject production uploads.
    const otherBytes = Uint8Array.from([...bytes.slice(0, -1), 9]);
    const otherMediaId = `${createHash("sha256").update(otherBytes).digest("hex")}.jpg`;
    await production.upload(otherMediaId, otherBytes);
    expect(p.stored.size).toBe(2);
  });

  it("drains an admitted upload before deletion and rejects delayed uploads afterwards", async () => {
    const p = provider(), bucket = new IndexBucket();
    const original = p.upload.getMockImplementation()!;
    let release!: () => void, started!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    p.upload.mockImplementation(async (...args) => { started(); await barrier; return original(...args); });
    const store = createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "member_leo" });
    const uploading = store.upload(mediaId, bytes);
    await entered;
    await expect(deleteGameImagesForUser(p.images, "member_leo", bucket, deploymentOrigin)).rejects.toThrow("not drained");
    release(); await uploading;
    await deleteGameImagesForUser(p.images, "member_leo", bucket, deploymentOrigin);
    expect(p.stored.size).toBe(0);
    // Simulate the subsequent ordinary account R2 pointer cleanup.
    for (const key of bucket.objects.keys()) if (key.endsWith(".image.json")) await bucket.delete(key);
    await expect(store.upload(mediaId, bytes)).rejects.toThrow("owner was deleted");
    expect(p.upload).toHaveBeenCalledTimes(1);
  });

  it("retains an ambiguous upload receipt so deletion cannot silently skip it", async () => {
    const p = provider(), bucket = new IndexBucket();
    p.upload.mockRejectedValueOnce(new Error("synthetic lost response"));
    await expect(createGameImageStore({ deploymentOrigin, bucket, images: p.images, userId: "member_leo" }).upload(mediaId, bytes)).rejects.toThrow();
    await expect(deleteGameImagesForUser(p.images, "member_leo", bucket, deploymentOrigin)).rejects.toThrow("not drained");
  });

  it("retains the receipt when a conditional write fails and its winner cannot be found", async () => {
    const { store, bucket, p, userId } = exclusiveStore();
    const put = bucket.put.bind(bucket);
    vi.spyOn(bucket, "put").mockImplementation((key, value, options) =>
      options?.onlyIf?.etagDoesNotMatch === "*" ? Promise.resolve(null) : put(key, value, options));
    await expect(store.upload(exclusiveId, bytes, sha256)).rejects.toThrow("storage was not confirmed");
    expect(p.deleted).not.toHaveBeenCalled();
    await expect(deleteGameImagesForUser(p.images, userId, bucket, deploymentOrigin)).rejects.toThrow("not drained");
  });

  it("composes stage, stat, delivery and exclusive purge through the bound Worker routes", async () => {
    const p = provider(), bucket = new IndexBucket();
    const configured = createHostedExecutionTestEnv();
    const unused = { getByName() { throw new Error("Unexpected runtime access"); } };
    async function call(path: string, options: { body?: Uint8Array; variant?: string; owner?: string; id?: string; digest?: string; type?: string } = {}) {
      const url = new URL(`/internal/users/member_leo/${path}`, deploymentOrigin);
      const route = [...gameImageRoutes, ...gameMediaRoutes].find(candidate => candidate.match(url.pathname))!;
      const params = route.match(url.pathname)!;
      const headers = new Headers({ "x-murph-game-media-id": options.id ?? mediaId, "x-hosted-execution-user-id": options.owner ?? "member_leo",
        "content-type": options.type ?? "image/jpeg", "x-murph-image-variant": options.variant ?? "avatar" });
      if (options.digest) headers.set("x-murph-image-sha256", options.digest);
      const request = new Request(url, {
        method: route.methods[0], headers, ...(options.body ? { body: new Uint8Array(options.body) } : {}),
      });
      const context: WorkerRouteContext = { request, url, environment: readHostedExecutionEnvironment(configured),
        env: { ...configured, CF_PUBLIC_BASE_URL: deploymentOrigin, BUNDLES: bucket, GAME_IMAGES: p.images, RUNNER_CONTAINER: unused, RUNNER_CONTAINER_SMOKE: unused } };
      const denied = await route.beforeMethod?.(context, params);
      return denied ?? await route.handle(context, params);
    }
    expect((await call("game-images/stage", { body: bytes, owner: "member_ava" })).status).toBe(401);
    expect(p.upload).not.toHaveBeenCalled();
    expect((await call("game-images/stage", { body: bytes })).status).toBe(200);
    expect(await (await call("game-images/stat")).json()).toEqual({ byteLength: bytes.length });
    expect((await call("game-images/delivery", { variant: "public" })).status).toBe(400);
    expect((await call("game-images/delivery", { variant: "toString" })).status).toBe(400);
    expect(p.sign).not.toHaveBeenCalled();
    for (const variant of ["avatar", "photo", "thumb", "face"]) {
      const delivered = await call("game-images/delivery", { variant });
      expect(delivered.status).toBe(200);
      expect(delivered.headers.get("cache-control")).toBe("private, no-store");
      expect(await delivered.json()).toMatchObject({ url: expect.stringContaining("sig=") });
      expect(p.sign).toHaveBeenLastCalledWith({ variant: `game${variant}`, expiresIn: 300 });
    }
    const exclusive = { id: exclusiveId, digest: sha256 };
    expect((await call("game-images/stage", { id: exclusiveId, body: bytes })).status).toBe(400);
    expect((await call("game-images/stage", { ...exclusive, body: bytes, type: "image/heic" })).status).toBe(400);
    expect((await call("game-images/stage", { ...exclusive, body: bytes })).status).toBe(200);
    expect((await call("game-images/purge")).status).toBe(400);
    expect((await call("game-images/purge", { ...exclusive, owner: "synthetic-neighbor" })).status).toBe(401);
    expect((await call("game-images/stat", exclusive)).status).toBe(200);
    for (const operation of ["stage", "read", "stat", "delete"]) {
      expect((await call(`game-media/${operation}`, { id: exclusiveId })).status).toBe(400);
    }
    expect(await (await call("game-images/purge", exclusive)).json()).toEqual({ deleted: true });
    expect((await call("game-images/stat", exclusive)).status).toBe(404);
    expect((await call("game-images/delivery", exclusive)).status).toBe(404);
    expect((await call("game-images/stage", { ...exclusive, body: bytes })).status).toBe(409);
  });

  it("keeps the Images routes behind the existing owner-bound Vercel OIDC gate", () => {
    expect(gameImageRoutes).toHaveLength(4);
    for (const route of gameImageRoutes) {
      expect(route.authorization).toBe("vercel-oidc");
      expect(route.authorizeBeforeMethod).toBe(true);
      expect(route.beforeMethod).toBeTypeOf("function");
    }
  });
});

import { isExclusiveImageId } from "@murphai/cloudflare-hosted-control/routes";
import { requireR2DeletionCapabilities } from "./user-runner/r2-delete.ts";
import type { R2BucketLike } from "./bundle-store.ts";
import { hostedGameMediaObjectKey, hostedGameMediaUserPrefix, requireHostedGameMediaId } from "./storage-paths.ts";

/** The hosted Images binding, narrowed to this owner's public operations. */
export interface GameImagesBinding {
  info(stream: ReadableStream<Uint8Array>): Promise<
    { format: string; width?: number; height?: number }
  >;
  hosted: {
    upload(bytes: ArrayBuffer, options: { requireSignedURLs: true; creator: string; filename: string }): Promise<{
      id: string; requireSignedURLs: boolean;
    }>;
    image(id: string): {
      signedUrl(options: { variant: string; expiresIn: number }): Promise<string>;
      delete(): Promise<boolean>;
    };
    list(options: { creator: string; limit: number }): Promise<{
      images: Array<{ id: string; creator?: string }>; listComplete: boolean;
    }>;
  };
}

export class GameImageInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GameImageInvalidError";
  }
}

export class GameImageConflictError extends Error {
  override name = "GameImageConflictError";
}

export const GAME_IMAGE_DELIVERY_SECONDS = 300;
export const GAME_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
export type GameImageVariant = "face" | "thumb" | "avatar" | "photo";
const VARIANTS: Record<GameImageVariant, string> = { face: "gameface", thumb: "gamethumb", avatar: "gameavatar", photo: "gamephoto" };

export function isGameImageVariant(value: string | null): value is GameImageVariant {
  return value !== null && Object.hasOwn(VARIANTS, value);
}

const POINTER_SUFFIX = ".image.json";
const TOMBSTONE = { schema: "murph.game-image-tombstone.v1" } as const;
const IF_ABSENT = { etagDoesNotMatch: "*" } as const;
type Pointer = { imageId: string; byteLength: number } & (
  { schema: "murph.game-image.v1" } | { schema: "murph.game-image.v2"; sha256: string }
);
type IndexEntry = Pointer | (typeof TOMBSTONE & { imageId?: string });

export function requireGameImageId(mediaId: string): string {
  return isExclusiveImageId(mediaId) ? mediaId : requireHostedGameMediaId(mediaId);
}

/** Cloudflare Images owns the bytes. R2 elects the live pointer and fences retirement. */
export function createGameImageStore(input: {
  bucket: R2BucketLike; images: GameImagesBinding; userId: string; deploymentOrigin: string;
  /** The Worker's context: its `waitUntil` lets work finish after the reply. Awaited when absent. */
  executionCtx?: { waitUntil(work: Promise<unknown>): void };
}) {
  const origin = requireDeploymentOrigin(input.deploymentOrigin);
  const pointerKey = async (mediaId: string) => isExclusiveImageId(mediaId)
    ? `${await hostedGameMediaUserPrefix({ userId: input.userId })}${mediaId}${POINTER_SUFFIX}`
    : (await hostedGameMediaObjectKey({ mediaId, userId: input.userId })).replace(/\.json\.enc$/u, POINTER_SUFFIX);
  const read = async (key: string) => {
    const object = await input.bucket.get(key);
    if (!object) return null;
    return { entry: parsePointer(JSON.parse(new TextDecoder().decode(await object.arrayBuffer()))), etag: object.etag };
  };
  const livePointer = async (mediaId: string) => {
    const stored = await read(await pointerKey(mediaId));
    return stored && stored.entry.schema !== TOMBSTONE.schema ? stored.entry : null;
  };
  const write = (key: string, entry: IndexEntry, onlyIf: typeof IF_ABSENT | { etagMatches: string }) =>
    input.bucket.put(key, JSON.stringify(entry), { onlyIf, httpMetadata: { contentType: "application/json" } });

  // Register before checking the permanent account fence, including for purges
  // that could create a tombstone after account cleanup swept the member prefix.
  async function beginMutation() {
    const { delete: remove } = requireR2DeletionCapabilities(input.bucket);
    const paths = await uploadPaths(input.userId, origin);
    const receipt = `${paths.pending}${crypto.randomUUID()}.json`;
    await input.bucket.put(receipt, JSON.stringify({ schema: "murph.game-image-upload.v1" }));
    if (await input.bucket.get(paths.deleted)) {
      await remove(receipt);
      throw new Error("Game image owner was deleted.");
    }
    return { creator: paths.creator, clear: () => remove(receipt) };
  }

  return {
    async stat(mediaId: string) {
      const pointer = await livePointer(mediaId);
      return pointer ? { byteLength: pointer.byteLength } : null;
    },
    async upload(mediaId: string, bytes: Uint8Array, expectedSha256?: string) {
      const key = await pointerKey(mediaId);
      if (bytes.length === 0 || bytes.length > GAME_IMAGE_MAX_BYTES) throw new RangeError("Game image size is invalid.");
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))),
        (byte) => byte.toString(16).padStart(2, "0")).join("");
      const exclusive = isExclusiveImageId(mediaId);
      const expectedDigest = exclusive ? expectedSha256?.toLowerCase() : mediaId.split(".")[0];
      if (hash !== expectedDigest) throw new GameImageInvalidError("Game image content key does not match.");
      const pointerDigest = exclusive ? hash : undefined;
      // Inspect while looking for a stored copy, which returns without needing
      // the answer. Inspect before durable upload admission: invalid input and
      // inspection outages cannot leave a receipt that blocks account cleanup.
      // No image is stored by this operation. Hosted upload failures remain ambiguous.
      const inspected = requireValidImage(input.images, bytes, mediaId);
      inspected.catch(() => undefined);
      const existing = await read(key);
      if (existing) return confirmUpload(existing.entry, pointerDigest);
      await inspected;
      const admission = await beginMutation();
      // Keep the receipt on an ambiguous provider/write failure. Never let
      // account deletion claim success while an upload may still complete.
      const uploaded = await input.images.hosted.upload(new Uint8Array(bytes).buffer, {
        creator: admission.creator, filename: `game.${mediaId.endsWith(".heic") ? "heic" : "jpg"}`,
        requireSignedURLs: true,
      });
      if (!uploaded.requireSignedURLs || !isImageId(uploaded.id)) {
        if (isImageId(uploaded.id)) {
          await input.images.hosted.image(uploaded.id).delete();
          await admission.clear();
        }
        throw new Error("Game image privacy was not confirmed.");
      }
      const reference = { byteLength: bytes.length, imageId: uploaded.id };
      const pointer: Pointer = exclusive
        ? { ...reference, schema: "murph.game-image.v2", sha256: hash }
        : { ...reference, schema: "murph.game-image.v1" };
      const created = await write(key, pointer, IF_ABSENT);
      if (!created) {
        const winner = await read(key);
        if (!winner) throw new Error("Game image storage was not confirmed.");
        try {
          if (winner.entry.schema === TOMBSTONE.schema || winner.entry.imageId !== uploaded.id) {
            await input.images.hosted.image(uploaded.id).delete();
          }
        } finally {
          // Election is settled. The creator sweep can remove a surviving private loser.
          await admission.clear();
        }
        return confirmUpload(winner.entry, pointerDigest);
      }
      // The image is stored once its pointer is. Clearing the receipt can
      // finish after the reply: a receipt left behind makes account deletion
      // wait, as after any ambiguous upload, and never leaves an image behind.
      const cleared = admission.clear();
      if (input.executionCtx) input.executionCtx.waitUntil(cleared);
      else await cleared;
    },
    async purge(mediaId: string) {
      if (!isExclusiveImageId(mediaId)) throw new GameImageInvalidError("Purge requires an exclusive image id.");
      const key = await pointerKey(mediaId);
      const admission = await beginMutation();
      try {
        // Each competing write advances the key from absent to live to retired,
        // or directly from absent to retired. A failed condition rereads that state.
        for (;;) {
          const current = await read(key);
          if (!current) {
            if (await write(key, TOMBSTONE, IF_ABSENT)) return;
            continue;
          }
          const { entry, etag } = current;
          if (!etag) throw new Error("Game image pointer ETag is missing.");
          if (entry.schema !== TOMBSTONE.schema) {
            await write(key, { ...TOMBSTONE, imageId: entry.imageId }, { etagMatches: etag });
            continue;
          }
          if (!entry.imageId) return;
          // A false result means the image was already deleted by a prior attempt.
          await input.images.hosted.image(entry.imageId).delete();
          if (await write(key, TOMBSTONE, { etagMatches: etag })) return;
        }
      } finally {
        await admission.clear();
      }
    },
    async delivery(mediaId: string, variant: GameImageVariant) {
      const pointer = await livePointer(mediaId);
      if (!pointer) return null;
      const url = await input.images.hosted.image(pointer.imageId).signedUrl({
        expiresIn: GAME_IMAGE_DELIVERY_SECONDS, variant: VARIANTS[variant],
      });
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || parsed.hostname !== "imagedelivery.net" || parsed.port
        || parsed.username || parsed.password || !parsed.searchParams.get("sig") || !parsed.searchParams.get("exp")) {
        throw new Error("Game image delivery URL is invalid.");
      }
      return { url, expiresAt: new Date(Date.now() + GAME_IMAGE_DELIVERY_SECONDS * 1000).toISOString() };
    },
  };
}

function confirmUpload(entry: IndexEntry, sha256: string | undefined): void {
  if (entry.schema === TOMBSTONE.schema) throw new GameImageConflictError("Game image was purged.");
  const storedDigest = entry.schema === "murph.game-image.v2" ? entry.sha256 : undefined;
  if (sha256 !== storedDigest) throw new GameImageConflictError("Game image already contains different bytes.");
}

async function requireValidImage(images: GameImagesBinding, bytes: Uint8Array, mediaId: string): Promise<void> {
  let info: Awaited<ReturnType<GameImagesBinding["info"]>>;
  try { info = await images.info(new Blob([new Uint8Array(bytes)]).stream()); }
  catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === 9412) {
      throw new GameImageInvalidError("Game image content is invalid.");
    }
    throw new Error("Game image inspection failed.");
  }
  const formats = mediaId.endsWith(".heic") ? ["image/heic", "image/heif"] : ["image/jpeg"];
  // Match the hosted provider's documented raster limits before storage.
  // Its metadata API does not expose animation/frame counts.
  if (!formats.includes(info.format) || typeof info.width !== "number" || typeof info.height !== "number"
    || !Number.isSafeInteger(info.width) || !Number.isSafeInteger(info.height)
    || info.width <= 0 || info.height <= 0 || info.width > 12_000 || info.height > 12_000
    || info.width * info.height > 100_000_000) throw new GameImageInvalidError("Game image content is invalid.");
}

function isImageId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(value);
}

function parsePointer(value: unknown): IndexEntry {
  if (typeof value !== "object" || value === null || !("schema" in value)) throw new TypeError("Game image index is invalid.");
  if (value.schema === TOMBSTONE.schema && !("imageId" in value)) return TOMBSTONE;
  if (!("imageId" in value) || !isImageId(value.imageId)) throw new TypeError("Game image index is invalid.");
  if (value.schema === TOMBSTONE.schema) return { ...TOMBSTONE, imageId: value.imageId };
  if (!("byteLength" in value) || typeof value.byteLength !== "number" || !Number.isSafeInteger(value.byteLength)
    || value.byteLength <= 0 || value.byteLength > GAME_IMAGE_MAX_BYTES) throw new TypeError("Game image index is invalid.");
  const pointer = { imageId: value.imageId, byteLength: value.byteLength };
  if (value.schema === "murph.game-image.v1") return { schema: value.schema, ...pointer };
  if (value.schema === "murph.game-image.v2" && "sha256" in value && typeof value.sha256 === "string" && /^[a-f0-9]{64}$/u.test(value.sha256)) {
    return { schema: value.schema, sha256: value.sha256, ...pointer };
  }
  throw new TypeError("Game image index is invalid.");
}

/** Reuse the opaque storage namespace; never send a member identifier to Images. */
async function gameImageCreator(userId: string, deploymentOrigin: string): Promise<string> {
  const origin = requireDeploymentOrigin(deploymentOrigin);
  const scope = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(origin))),
    byte => byte.toString(16).padStart(2, "0")).join("");
  return `${scope}_${(await hostedGameMediaUserPrefix({ userId })).replaceAll("/", "_")}`;
}

function requireDeploymentOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Game image deployment origin is invalid."); }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    throw new Error("Game image deployment origin is invalid.");
  }
  return url.origin;
}

async function uploadPaths(userId: string, deploymentOrigin: string) {
  const creator = await gameImageCreator(userId, deploymentOrigin);
  // Separate from the deleted data prefix: this minimal opaque guard must
  // survive deletion so a request delayed before admission cannot recreate data.
  return { creator, deleted: `game-image-deletions/${creator}.json`, pending: `game-image-uploads/${creator}/` };
}

/** Runs after existing account deactivation and runtime drain, before R2/state
 * deletion. Includes failed-upload orphans, not just referenced images.
 * Bounded batches fail retryably; successful earlier deletions remain gone.
 */
export async function deleteGameImagesForUser(images: GameImagesBinding | undefined, userId: string, bucket: R2BucketLike, deploymentOrigin: string): Promise<void> {
  if (!images) throw new Error("Game image deletion binding is unavailable.");
  const { list } = requireR2DeletionCapabilities(bucket);
  const paths = await uploadPaths(userId, deploymentOrigin);
  await bucket.put(paths.deleted, JSON.stringify({ schema: "murph.game-image-deletion.v1" }));
  const pending = await list({ prefix: paths.pending, limit: 1 });
  if (pending.objects.length || pending.truncated) throw new Error("Game image uploads have not drained.");
  const creator = paths.creator;
  for (let batch = 0; batch < 10; batch += 1) {
    const page = await images.hosted.list({ creator, limit: 100 });
    if (page.images.some((image) => image.creator !== creator || !isImageId(image.id))) {
      throw new Error("Game image deletion ownership is invalid.");
    }
    // Reread the first page after deletion, avoiding a cursor over a changing set.
    for (let offset = 0; offset < page.images.length; offset += 5) {
      await Promise.all(page.images.slice(offset, offset + 5).map((image) => images.hosted.image(image.id).delete()));
    }
    if (page.images.length === 0 && page.listComplete) return;
  }
  throw new Error("Game image deletion requires another bounded pass.");
}

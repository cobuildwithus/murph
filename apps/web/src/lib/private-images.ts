import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { readCloudflareHostedControlHttpError } from "@murphai/cloudflare-hosted-control/client";
import { readRawBodyBuffer } from "./http";
import { gameMediaUnavailable, invalidGameRequest } from "./game/http/errors";
import { readHostedExecutionControlClientIfConfigured } from "./hosted-execution/control";

export type PrivateImageVariant = "photo" | "avatar";
export type PrivateImageDelivery = { url: string; expiresAt: string };

export function newPrivateImageKey() {
  return `x/${randomUUID()}`;
}

function control(timeoutMs?: number) {
  const client = readHostedExecutionControlClientIfConfigured(timeoutMs);
  if (!client) throw gameMediaUnavailable();
  return client;
}

export function imageUploadError(error: unknown) {
  const refusal = readCloudflareHostedControlHttpError(error);
  if (refusal?.status === 400) return invalidGameRequest("The upload isn't a valid image.");
  if (refusal?.status === 413) return invalidGameRequest("The image is too large.");
  return gameMediaUnavailable(error);
}

export async function stagePrivateImage(owner: string, key: string, bytes: Uint8Array) {
  const client = control();
  try {
    await client.putPrivateImage({ userId: owner, mediaId: key, bytes, sha256: createHash("sha256").update(bytes).digest("hex") });
  } catch (error) {
    throw imageUploadError(error);
  }
}

export function assertImageDeliveryURL(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Game image delivery URL is invalid."); }
  if (url.protocol !== "https:" || url.hostname !== "imagedelivery.net" || url.port || url.username || url.password
    || !url.searchParams.get("sig") || !url.searchParams.get("exp")) throw new Error("Game image delivery URL is invalid.");
}

export async function signedPrivateImage(owner: string, key: string, variant: PrivateImageVariant, timeoutMs?: number) {
  try {
    const delivery = await control(timeoutMs).privateImageDelivery({ userId: owner, mediaId: key, variant });
    if (delivery) assertImageDeliveryURL(delivery.url);
    return delivery;
  } catch {
    throw gameMediaUnavailable();
  }
}

export async function purgePrivateImage(owner: string, key: string) {
  try {
    await control().purgePrivateImage({ userId: owner, mediaId: key });
  } catch {
    throw gameMediaUnavailable();
  }
}

export function imageVariant(request: Request) {
  const variant = new URL(request.url).searchParams.get("variant") ?? "photo";
  if (variant !== "avatar" && variant !== "photo") throw invalidGameRequest("Choose a photo or avatar rendition.");
  return variant;
}

/** A signed link is a five-minute bearer capability: never stored by a cache. */
export function imageResponse(image: Uint8Array | PrivateImageDelivery) {
  const headers = { "Cache-Control": "private, no-store" };
  if (!(image instanceof Uint8Array)) return Response.json(image, { headers: { ...headers, "Referrer-Policy": "no-referrer" } });
  try {
    return new Response(new Uint8Array(image), { headers: { ...headers, "Content-Type": "image/jpeg", "X-Content-Type-Options": "nosniff" } });
  } finally {
    image.fill(0);
  }
}

/** Read the signed photo rendition without forwarding credentials or exposing the URL in errors. */
export async function readPrivateImage(owner: string, key: string): Promise<Buffer | null> {
  const delivery = await signedPrivateImage(owner, key, "photo");
  if (!delivery) return null;
  let response: Response | undefined;
  try {
    response = await fetch(delivery.url, {
      headers: { Accept: "image/jpeg" }, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 404) return null;
    if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "image/jpeg") {
      throw gameMediaUnavailable();
    }
    const bytes = await readRawBodyBuffer(response, { limitBytes: 4 * 1024 * 1024 });
    if (!bytes.length) throw gameMediaUnavailable();
    return bytes;
  } catch {
    throw gameMediaUnavailable();
  } finally {
    await response?.body?.cancel().catch(() => undefined);
  }
}

export async function stageVerified(memberId: string, key: string, bytes: Uint8Array) {
  try {
    await stagePrivateImage(memberId, key, bytes);
  } finally {
    bytes.fill(0);
  }
  const verified = await readPrivateImage(memberId, key);
  if (!verified) throw new Error("Staged image is unavailable.");
  verified.fill(0);
}

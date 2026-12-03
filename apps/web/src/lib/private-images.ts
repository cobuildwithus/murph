import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { readCloudflareHostedControlHttpError } from "@murphai/cloudflare-hosted-control/client";
import { gameMediaUnavailable, invalidGameRequest } from "./game/http/errors";
import { readHostedExecutionControlClientIfConfigured } from "./hosted-execution/control";

export type PrivateImageVariant = "photo" | "avatar";

export function newPrivateImageKey() {
  return `x/${randomUUID()}`;
}

function control() {
  const client = readHostedExecutionControlClientIfConfigured();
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

export async function signedPrivateImage(owner: string, key: string, variant: PrivateImageVariant) {
  try {
    const delivery = await control().privateImageDelivery({ userId: owner, mediaId: key, variant });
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

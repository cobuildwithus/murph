import { requireCloudflareHostedControlUserId } from "./user-id.ts";

export const CLOUDFLARE_HOSTED_CONTROL_BROWSER_VAULT_REPLICA_NOT_FOUND_CODE =
  "BROWSER_VAULT_REPLICA_NOT_FOUND";
export const CLOUDFLARE_HOSTED_CONTROL_MEAL_PHOTO_CAPTURE_ID_HEADER =
  "x-murph-meal-photo-capture-id";
export const CLOUDFLARE_HOSTED_CONTROL_MEAL_PHOTO_KEY_HEADER =
  "x-murph-meal-photo-key";
export const CLOUDFLARE_HOSTED_CONTROL_MEAL_PHOTO_SHA256_HEADER =
  "x-murph-meal-photo-sha256";
/** A stored image's name: a game photo's `<sha256 of the plaintext>.<jpg|heic>`,
 * kept until account deletion, or an exclusive `x/<uuid>` that can be purged alone. */
export const CLOUDFLARE_HOSTED_CONTROL_GAME_MEDIA_ID_HEADER =
  "x-murph-game-media-id";
/** The SHA-256 an exclusive image's bytes must have; a game photo's name carries its own. */
export const CLOUDFLARE_HOSTED_CONTROL_IMAGE_SHA256_HEADER = "x-murph-image-sha256";

/** An exclusive image: one product row owns it, and its own purge removes it. */
export function isExclusiveImageId(value: string): boolean {
  return /^x\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value);
}

export const CLOUDFLARE_HOSTED_CONTROL_USER_ROUTE_SPECS = {
  progressPicStage: { method: "POST", suffix: "progress-pics/stage" },
  progressPicRead: { method: "GET", suffix: "progress-pics/read" },
  recapMediaStage: { method: "POST", suffix: "recap-media/stage" },
  recapMediaRead: { method: "GET", suffix: "recap-media/read" },
  browserVaultSession: {
    method: "POST",
    suffix: "browser-vault/session",
  },
  gameImageStage: { method: "POST", suffix: "game-images/stage" },
  gameImageDelivery: { method: "GET", suffix: "game-images/delivery" },
  gameImageStat: { method: "GET", suffix: "game-images/stat" },
  gameImagePurge: { method: "DELETE", suffix: "game-images/purge" },
  gameMediaDelete: {
    method: "DELETE",
    suffix: "game-media/delete",
  },
  gameMediaRead: {
    method: "GET",
    suffix: "game-media/read",
  },
  gameMediaStage: {
    method: "POST",
    suffix: "game-media/stage",
  },
  gameMediaStat: {
    method: "GET",
    suffix: "game-media/stat",
  },
  mealThumbnailDelivery: { method: "POST", suffix: "meal-photos/thumbnails" },
  clinicalBatchBegin: { method: "POST", suffix: "clinical-batches/begin" },
  clinicalBatchStage: { method: "POST", suffix: "clinical-batches/stage" },
  clinicalBatchRead: { method: "GET", suffix: "clinical-batches/read" },
  clinicalBatchDelete: { method: "DELETE", suffix: "clinical-batches/delete" },
  mealPhotoStage: {
    method: "POST",
    suffix: "meal-photos/stage",
  },
  mealPhotoDelete: {
    method: "DELETE",
    suffix: "meal-photos/delete",
  },
  runtimeEnsureProcessing: {
    method: "POST",
    suffix: "runtime/ensure-processing",
  },
  runtimeHealthDataConsentReconcile: {
    method: "POST",
    suffix: "runtime/health-data-consent",
  },
  telegramUsageLimitNotice: {
    method: "POST",
    suffix: "telegram/usage-limit-notice",
  },
  runtimeResourcePurge: {
    method: "POST",
    suffix: "runtime/resource-purge",
  },
  userDataDelete: {
    method: "POST",
    suffix: "account-data/delete",
  },
  status: {
    method: "GET",
    suffix: "status",
  },
} as const;

export type CloudflareHostedControlUserRouteName =
  keyof typeof CLOUDFLARE_HOSTED_CONTROL_USER_ROUTE_SPECS;

export type CloudflareHostedControlUserRouteParams = Readonly<Record<string, string>>;

export function buildCloudflareHostedControlRuntimeResourcePurgePath(userId: string): string {
  return buildCloudflareHostedControlUserRoutePath("runtimeResourcePurge", userId);
}

export function buildCloudflareHostedControlUserStatusPath(userId: string): string {
  return buildCloudflareHostedControlUserRoutePath("status", userId);
}

export function buildCloudflareHostedControlRuntimeEnsureProcessingPath(userId: string): string {
  return buildCloudflareHostedControlUserRoutePath("runtimeEnsureProcessing", userId);
}

export function buildCloudflareHostedControlRuntimeHealthDataConsentPath(
  userId: string,
): string {
  return buildCloudflareHostedControlUserRoutePath(
    "runtimeHealthDataConsentReconcile",
    userId,
  );
}

export function buildCloudflareHostedControlTelegramUsageLimitNoticePath(userId: string): string {
  return buildCloudflareHostedControlUserRoutePath("telegramUsageLimitNotice", userId);
}

export function buildCloudflareHostedControlUserDataDeletionPath(userId: string): string {
  return buildCloudflareHostedControlUserRoutePath("userDataDelete", userId);
}

export function buildCloudflareHostedControlBrowserVaultSessionPath(userId: string): string {
  return buildCloudflareHostedControlUserRoutePath("browserVaultSession", userId);
}

export function buildCloudflareClinicalBatchPath(
  operation: "clinicalBatchBegin" | "clinicalBatchStage" | "clinicalBatchRead" | "clinicalBatchDelete", userId: string,
): string {
  return buildCloudflareHostedControlUserRoutePath(operation, userId);
}

export function buildCloudflareHostedControlMealPhotoStagePath(userId: string): string {
  return buildCloudflareHostedControlUserRoutePath("mealPhotoStage", userId);
}

export function buildCloudflareHostedControlMealPhotoDeletePath(userId: string): string {
  return buildCloudflareHostedControlUserRoutePath("mealPhotoDelete", userId);
}

export function buildCloudflareHostedControlGameMediaPath(
  routeName: "gameMediaDelete" | "gameMediaRead" | "gameMediaStage" | "gameMediaStat" | "gameImageStage" | "gameImageDelivery" | "gameImageStat" | "gameImagePurge" | "recapMediaRead" | "recapMediaStage" | "progressPicRead" | "progressPicStage",
  userId: string,
): string {
  return buildCloudflareHostedControlUserRoutePath(routeName, userId);
}

export function matchCloudflareHostedControlUserRoutePath(
  routeName: CloudflareHostedControlUserRouteName,
  pathname: string,
): CloudflareHostedControlUserRouteParams | null {
  const prefix = "/internal/users/";
  const suffix = `/${CLOUDFLARE_HOSTED_CONTROL_USER_ROUTE_SPECS[routeName].suffix}`;

  if (!pathname.startsWith(prefix) || !pathname.endsWith(suffix)) {
    return null;
  }

  const userId = pathname.slice(prefix.length, pathname.length - suffix.length);

  if (!userId || userId.includes("/")) {
    return null;
  }

  return { userId };
}

function buildCloudflareHostedControlUserRoutePath(
  routeName: CloudflareHostedControlUserRouteName,
  userId: string,
): string {
  const normalizedUserId = requireCloudflareHostedControlUserId(userId);
  return `/internal/users/${encodeURIComponent(normalizedUserId)}/${
    CLOUDFLARE_HOSTED_CONTROL_USER_ROUTE_SPECS[routeName].suffix
  }`;
}

export function buildCloudflareHostedControlMealThumbnailDeliveryPath(userId: string): string {
  return buildCloudflareHostedControlUserRoutePath("mealThumbnailDelivery", userId);
}

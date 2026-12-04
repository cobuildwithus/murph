import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  CLOUDFLARE_HOSTED_CONTROL_USER_ROUTE_SPECS,
  buildCloudflareHostedControlBrowserVaultSessionPath,
  buildCloudflareHostedControlGameMediaPath,
  buildCloudflareHostedControlMealPhotoDeletePath,
  buildCloudflareHostedControlMealPhotoStagePath,
  buildCloudflareHostedControlRuntimeEnsureProcessingPath,
  buildCloudflareHostedControlRuntimeHealthDataConsentPath,
  buildCloudflareHostedControlRuntimeResourcePurgePath,
  buildCloudflareHostedControlTelegramUsageLimitNoticePath,
  buildCloudflareHostedControlUserDataDeletionPath,
  buildCloudflareHostedControlUserStatusPath,
  matchCloudflareHostedControlUserRoutePath,
} from "../src/routes.ts";

describe("cloudflare hosted control routes", () => {
  it("builds the narrowed internal routes with encoded identifiers", () => {
    expect(buildCloudflareHostedControlBrowserVaultSessionPath("user/a b")).toBe(
      "/internal/users/user%2Fa%20b/browser-vault/session",
    );
    expect(buildCloudflareHostedControlUserStatusPath("user/a b")).toBe(
      "/internal/users/user%2Fa%20b/status",
    );
    expect(buildCloudflareHostedControlRuntimeEnsureProcessingPath("user/a b")).toBe(
      "/internal/users/user%2Fa%20b/runtime/ensure-processing",
    );
    expect(buildCloudflareHostedControlRuntimeHealthDataConsentPath("user/a b")).toBe(
      "/internal/users/user%2Fa%20b/runtime/health-data-consent",
    );
    expect(buildCloudflareHostedControlTelegramUsageLimitNoticePath("user/a b")).toBe(
      "/internal/users/user%2Fa%20b/telegram/usage-limit-notice",
    );
    expect(buildCloudflareHostedControlUserDataDeletionPath("user/a b")).toBe(
      "/internal/users/user%2Fa%20b/account-data/delete",
    );
    expect(buildCloudflareHostedControlMealPhotoStagePath("user/a b")).toBe(
      "/internal/users/user%2Fa%20b/meal-photos/stage",
    );
    expect(buildCloudflareHostedControlMealPhotoDeletePath("user/a b")).toBe(
      "/internal/users/user%2Fa%20b/meal-photos/delete",
    );
    for (const [routeName, suffix] of [
      ["gameMediaDelete", "game-media/delete"],
      ["gameImageStage", "game-images/stage"],
      ["gameImageDelivery", "game-images/delivery"],
      ["gameImageStat", "game-images/stat"],
      ["gameImagePurge", "game-images/purge"],
      ["gameMediaRead", "game-media/read"],
      ["gameMediaStage", "game-media/stage"],
      ["gameMediaStat", "game-media/stat"],
      ["recapMediaStage", "recap-media/stage"],
      ["recapMediaRead", "recap-media/read"],
      ["progressPicStage", "progress-pics/stage"],
      ["progressPicRead", "progress-pics/read"],
    ] as const) {
      const built = buildCloudflareHostedControlGameMediaPath(routeName, "user/a b");
      expect(built).toBe(`/internal/users/user%2Fa%20b/${suffix}`);
      expect(matchCloudflareHostedControlUserRoutePath(routeName, built)).toEqual({ userId: "user%2Fa%20b" });
    }
  });

  it("rejects blank user identifiers before building routes", () => {
    for (const buildPath of [
      buildCloudflareHostedControlBrowserVaultSessionPath,
      buildCloudflareHostedControlMealPhotoDeletePath,
      buildCloudflareHostedControlMealPhotoStagePath,
      buildCloudflareHostedControlUserDataDeletionPath,
      buildCloudflareHostedControlRuntimeEnsureProcessingPath,
      buildCloudflareHostedControlRuntimeHealthDataConsentPath,
      buildCloudflareHostedControlTelegramUsageLimitNoticePath,
      buildCloudflareHostedControlUserStatusPath,
    ]) {
      expect(() => buildPath("  \t")).toThrow("Cloudflare hosted control userId must not be blank.");
    }
  });

  it("feeds every exported builder output into the shared worker matcher shape", () => {
    const userId = "user/a b";
    const encodedUserId = "user%2Fa%20b";

    expect(
      matchCloudflareHostedControlUserRoutePath(
        "mealPhotoDelete",
        buildCloudflareHostedControlMealPhotoDeletePath(userId),
      ),
    ).toEqual({ userId: encodedUserId });
    expect(
      matchCloudflareHostedControlUserRoutePath(
        "mealPhotoStage",
        buildCloudflareHostedControlMealPhotoStagePath(userId),
      ),
    ).toEqual({ userId: encodedUserId });
    expect(
      matchCloudflareHostedControlUserRoutePath(
        "browserVaultSession",
        buildCloudflareHostedControlBrowserVaultSessionPath(userId),
      ),
    ).toEqual({ userId: encodedUserId });
    expect(
      matchCloudflareHostedControlUserRoutePath(
        "runtimeEnsureProcessing",
        buildCloudflareHostedControlRuntimeEnsureProcessingPath(userId),
      ),
    ).toEqual({ userId: encodedUserId });
    expect(
      matchCloudflareHostedControlUserRoutePath(
        "runtimeHealthDataConsentReconcile",
        buildCloudflareHostedControlRuntimeHealthDataConsentPath(userId),
      ),
    ).toEqual({ userId: encodedUserId });
    expect(
      matchCloudflareHostedControlUserRoutePath(
        "runtimeResourcePurge",
        buildCloudflareHostedControlRuntimeResourcePurgePath(userId),
      ),
    ).toEqual({ userId: encodedUserId });
    expect(
      matchCloudflareHostedControlUserRoutePath(
        "telegramUsageLimitNotice",
        buildCloudflareHostedControlTelegramUsageLimitNoticePath(userId),
      ),
    ).toEqual({ userId: encodedUserId });
    expect(
      matchCloudflareHostedControlUserRoutePath(
        "userDataDelete",
        buildCloudflareHostedControlUserDataDeletionPath(userId),
      ),
    ).toEqual({ userId: encodedUserId });
    expect(
      matchCloudflareHostedControlUserRoutePath(
        "status",
        buildCloudflareHostedControlUserStatusPath(userId),
      ),
    ).toEqual({ userId: encodedUserId });
    expect(
      matchCloudflareHostedControlUserRoutePath("status", "/internal/users/user_123/run"),
    ).toBeNull();
    expect(
      matchCloudflareHostedControlUserRoutePath("status", "/internal/users//status"),
    ).toBeNull();
    expect(CLOUDFLARE_HOSTED_CONTROL_USER_ROUTE_SPECS).toEqual({
      progressPicStage: { method: "POST", suffix: "progress-pics/stage" },
      progressPicRead: { method: "GET", suffix: "progress-pics/read" },
      recapMediaStage: { method: "POST", suffix: "recap-media/stage" },
      recapMediaRead: { method: "GET", suffix: "recap-media/read" },
      browserVaultSession: { method: "POST", suffix: "browser-vault/session" },
      clinicalBatchBegin: { method: "POST", suffix: "clinical-batches/begin" },
      clinicalBatchDelete: { method: "DELETE", suffix: "clinical-batches/delete" },
      clinicalBatchRead: { method: "GET", suffix: "clinical-batches/read" },
      clinicalBatchStage: { method: "POST", suffix: "clinical-batches/stage" },
      gameMediaDelete: { method: "DELETE", suffix: "game-media/delete" },
      gameImageStage: { method: "POST", suffix: "game-images/stage" },
      gameImageDelivery: { method: "GET", suffix: "game-images/delivery" },
      gameImageStat: { method: "GET", suffix: "game-images/stat" },
      gameImagePurge: { method: "DELETE", suffix: "game-images/purge" },
      gameMediaRead: { method: "GET", suffix: "game-media/read" },
      gameMediaStage: { method: "POST", suffix: "game-media/stage" },
      gameMediaStat: { method: "GET", suffix: "game-media/stat" },
      mealPhotoDelete: { method: "DELETE", suffix: "meal-photos/delete" },
      mealThumbnailDelivery: { method: "POST", suffix: "meal-photos/thumbnails" },
      mealPhotoStage: { method: "POST", suffix: "meal-photos/stage" },
      runtimeEnsureProcessing: { method: "POST", suffix: "runtime/ensure-processing" },
      runtimeResourcePurge: { method: "POST", suffix: "runtime/resource-purge" },
      runtimeHealthDataConsentReconcile: {
        method: "POST",
        suffix: "runtime/health-data-consent",
      },
      status: { method: "GET", suffix: "status" },
      telegramUsageLimitNotice: { method: "POST", suffix: "telegram/usage-limit-notice" },
      userDataDelete: { method: "POST", suffix: "account-data/delete" },
    });
    expect(Object.values(CLOUDFLARE_HOSTED_CONTROL_USER_ROUTE_SPECS)).not.toContainEqual(
      expect.objectContaining({ suffix: "run" }),
    );
  });

  it("publishes only the surviving focused subpath exports", async () => {
    const packageJsonPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "package.json",
    );
    const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8")) as {
      exports?: Record<string, unknown>;
      main?: string;
      types?: string;
    };

    expect(Object.keys(packageJson.exports ?? {}).sort()).toEqual([
      "./client",
      "./device-webhook-queue",
      "./routes",
      "./runtime-root-rewrap",
    ]);
    expect(packageJson).not.toHaveProperty("main");
    expect(packageJson).not.toHaveProperty("types");
    await expect(access(new URL("../src/index.ts", import.meta.url))).rejects.toThrow();
  });

  it("rejects removed subpaths while keeping the surviving ones importable", async () => {
    const importBySpecifier = new Function(
      "specifier",
      "return import(specifier);",
    ) as (specifier: string) => Promise<unknown>;
    const routesModule = await import("@murphai/cloudflare-hosted-control/routes");

    await expect(
      importBySpecifier(["@murphai", "cloudflare-hosted-control"].join("/")),
    ).rejects.toThrow();
    await expect(import("@murphai/cloudflare-hosted-control/client")).resolves.toMatchObject({
      createCloudflareHostedControlClient: expect.any(Function),
      CloudflareHostedControlMalformedResponseError: expect.any(Function),
    });
    expect(Object.keys(routesModule).sort()).toEqual([
      "CLOUDFLARE_HOSTED_CONTROL_BROWSER_VAULT_REPLICA_NOT_FOUND_CODE",
      "CLOUDFLARE_HOSTED_CONTROL_GAME_MEDIA_ID_HEADER",
      "CLOUDFLARE_HOSTED_CONTROL_IMAGE_SHA256_HEADER",
      "CLOUDFLARE_HOSTED_CONTROL_MEAL_PHOTO_CAPTURE_ID_HEADER",
      "CLOUDFLARE_HOSTED_CONTROL_MEAL_PHOTO_KEY_HEADER",
      "CLOUDFLARE_HOSTED_CONTROL_MEAL_PHOTO_SHA256_HEADER",
      "CLOUDFLARE_HOSTED_CONTROL_USER_ROUTE_SPECS",
      "buildCloudflareClinicalBatchPath",
      "buildCloudflareHostedControlBrowserVaultSessionPath",
      "buildCloudflareHostedControlGameMediaPath",
      "buildCloudflareHostedControlMealPhotoDeletePath",
      "buildCloudflareHostedControlMealPhotoStagePath",
      "buildCloudflareHostedControlMealThumbnailDeliveryPath",
      "buildCloudflareHostedControlRuntimeEnsureProcessingPath",
      "buildCloudflareHostedControlRuntimeHealthDataConsentPath",
      "buildCloudflareHostedControlRuntimeResourcePurgePath",
      "buildCloudflareHostedControlTelegramUsageLimitNoticePath",
      "buildCloudflareHostedControlUserDataDeletionPath",
      "buildCloudflareHostedControlUserStatusPath",
      "isExclusiveImageId",
      "matchCloudflareHostedControlUserRoutePath",
    ]);
    expect(routesModule).toMatchObject({
      buildCloudflareHostedControlBrowserVaultSessionPath: expect.any(Function),
      buildCloudflareHostedControlMealPhotoDeletePath: expect.any(Function),
      buildCloudflareHostedControlMealPhotoStagePath: expect.any(Function),
      buildCloudflareHostedControlRuntimeHealthDataConsentPath: expect.any(Function),
      buildCloudflareHostedControlRuntimeResourcePurgePath: expect.any(Function),
      buildCloudflareHostedControlTelegramUsageLimitNoticePath: expect.any(Function),
      buildCloudflareHostedControlUserDataDeletionPath: expect.any(Function),
      buildCloudflareHostedControlUserStatusPath: expect.any(Function),
      matchCloudflareHostedControlUserRoutePath: expect.any(Function),
    });
    await expect(importBySpecifier("@murphai/cloudflare-hosted-control/contracts")).rejects.toThrow();
    await expect(importBySpecifier("@murphai/cloudflare-hosted-control/parsers")).rejects.toThrow();
  });
});

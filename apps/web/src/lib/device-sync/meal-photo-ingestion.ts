import "server-only";

import {
  buildHostedExecutionMealPhotoCapturedWake,
  type HostedExecutionMealPhotoCapturedWake,
} from "@murphai/hosted-execution";
import type { Prisma, PrismaClient } from "@prisma/client";

import {
  ingestCompanionUpload,
  type CompanionUploadResult,
} from "./companion-upload";
import type { ValidatedMealPhotoUpload } from "./meal-photo-capture";
import { appendHostedMealPhotoMailboxEnvelopeTx } from "../hosted-mailbox/store";

export async function ingestCompanionMealPhoto(input: {
  assertCurrentAuthorityTx: (tx: Prisma.TransactionClient) => Promise<void>;
  directRouteRequiredMessage: string;
  eventId: string;
  memberId: string;
  prisma: PrismaClient;
  upload: ValidatedMealPhotoUpload;
}): Promise<CompanionUploadResult> {
  const { upload } = input;
  return await ingestCompanionUpload<HostedExecutionMealPhotoCapturedWake>({
    assertCurrentAuthorityTx: input.assertCurrentAuthorityTx,
    eventId: input.eventId,
    kind: {
      async appendTx(append) {
        const { captureReceipt, claimedMealPhotoKey, ...appended } =
          await appendHostedMealPhotoMailboxEnvelopeTx(append);
        return {
          ...appended,
          claimedStagingKey: claimedMealPhotoKey,
          ...(captureReceipt ? { conflictDetails: { captureReceipt } } : {}),
        };
      },
      buildWake: ({ route, staged }) => buildHostedExecutionMealPhotoCapturedWake({
        uploadId: upload.uploadId,
        byteLength: staged.byteLength,
        captureId: upload.captureId,
        capturedAt: upload.capturedAt,
        directRoute: route.directRoute,
        eventId: input.eventId,
        mealPhotoKey: staged.mealPhotoKey,
        memberId: input.memberId,
        occurredAt: upload.capturedAt,
        sha256: staged.sha256,
      }),
      claims: (wake, stagingKey) =>
        wake?.kind === "meal-photo.captured" && wake.mealPhoto.mealPhotoKey === stagingKey,
      errors: {
        conflict: {
          code: "MEAL_PHOTO_DEDUPE_CONFLICT",
          message: "Meal photo upload conflicts with an earlier capture.",
        },
        routeRequired: {
          code: "MEAL_PHOTO_CAPTURE_DIRECT_ROUTE_REQUIRED",
          message: input.directRouteRequiredMessage,
        },
        storageUnavailable: {
          code: "MEAL_PHOTO_STORAGE_UNAVAILABLE",
          message: "Meal photo storage is temporarily unavailable.",
        },
      },
    },
    memberId: input.memberId,
    prisma: input.prisma,
    upload: {
      bytes: upload.bytes,
      captureId: upload.captureId,
      contentType: "image/jpeg",
      sha256: upload.sha256,
    },
  });
}

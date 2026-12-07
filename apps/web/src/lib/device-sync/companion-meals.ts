import { RequestBodyTooLargeError } from "@murphai/hosted-execution/request-input";
import "server-only";

import { randomUUID } from "node:crypto";
import { companionMealIdSchema, type CompanionMeal, type CompanionMealsProjection } from "@murphai/contracts";
import { assessBrowserVaultReplicaFreshness, createHostedMediaReferenceId } from "@murphai/hosted-execution";
import { parseHostedBrowserVaultReplicaRef } from "@murphai/hosted-execution/parsers";
import { generateHostedUserRecipientMlKem768KeyPair } from "@murphai/runtime-state";
import { assertHostedNativeMemberAuthCurrentForRead } from "../better-auth/native-auth";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { decodeReadyBrowserVaultSession, parseBrowserVaultSessionResponse } from "../browser-vault/loader";
import { readHostedExecutionControlClientIfConfigured } from "../hosted-execution/control";
import { hostedOnboardingError, isHostedOnboardingError } from "../hosted-onboarding/errors";
import { requireHostedMemberAuthFromBearerToken } from "../hosted-onboarding/request-auth";
import { readHostedBrowserVaultReplicaState } from "../hosted-workspace/store";
import { submitCompanionMemberAction } from "./companion-member-actions";
import { getPrisma } from "../prisma";
import { readRawBodyBuffer } from "../http";
import { recoverCompanionMealUploadIds } from "./companion-meal-upload-links";
import { describeCompanionProjectionFailure } from "./companion-projection-failure";
import {
  EMPTY_PENDING_MEMBER_ACTIONS,
  overlayPendingMealDeletions,
  readPendingMemberActionsBestEffort,
} from "../member-actions/pending";

export function mealApiError(code: string, httpStatus: number, message: string) {
  return hostedOnboardingError({ code, httpStatus, message, retryable: httpStatus === 503 });
}

// The stage reaches route logs as the error cause, never the response body.
function projectionUnavailable(stage: string) {
  return hostedOnboardingError({
    cause: stage, code: "MEALS_PROJECTION_UNAVAILABLE", httpStatus: 503, retryable: true,
    message: "Saved meals are temporarily unavailable.",
  });
}

/** Saved meals with queued removals applied; `overlayPending: false` returns them as saved. */
export async function readCompanionMeals(request: Request, { overlayPending = true } = {}) {
  const prisma = getPrisma();
  const auth = await requireHostedMemberAuthFromBearerToken(request, prisma);
  await assertBrowserVaultMemberAuthority({ memberId: auth.member.id, prisma });
  const snapshot = await loadSavedMeals(auth.member.id, request.signal);
  const pending = overlayPending
    ? await readPendingMemberActionsBestEffort(
      auth.member.id,
      {
        memberActionsThrough: snapshot.memberActionsThrough,
        replicaGeneratedAt: snapshot.savedAt,
      },
      new Date(),
      request.signal,
    )
    : EMPTY_PENDING_MEMBER_ACTIONS;
  // External ciphertext loading cannot preserve access after consent/session loss.
  await assertHostedNativeMemberAuthCurrentForRead(auth, prisma);
  await assertBrowserVaultMemberAuthority({ memberId: auth.member.id, prisma });
  return {
    auth,
    prisma,
    savedAt: snapshot.savedAt,
    entities: snapshot.entities,
    projection: overlayPendingMealDeletions(snapshot.projection, pending.deletedMealIds),
  };
}

async function loadSavedMeals(memberId: string, signal: AbortSignal): Promise<{
  savedAt: string;
  memberActionsThrough?: string;
  projection: CompanionMealsProjection;
  entities: Array<{ family: string; kind: string; attributes: Record<string, unknown> }>;
}> {
  try {
    const workspace = await readHostedBrowserVaultReplicaState({ userId: memberId });
    const replicaRef = parseHostedBrowserVaultReplicaRef(workspace?.browserVaultReplicaRef ?? null, "Companion meals replica");
    const control = readHostedExecutionControlClientIfConfigured();
    // A generation-17 Meals projection is also evidence that this member's
    // runtime has the meal.delete consumer. Never enqueue against legacy data.
    if (!replicaRef) throw projectionUnavailable("replica_ref_missing");
    if ((replicaRef.generation ?? 0) < 17) throw projectionUnavailable("replica_legacy");
    if (!control) throw projectionUnavailable("control_unconfigured");
    const keys = await generateHostedUserRecipientMlKem768KeyPair();
    const session = parseBrowserVaultSessionResponse({
      ...await control.createBrowserVaultSession({
        browserPublicKeyJwk: keys.publicKeyJwk, replicaRef, requestedShards: ["core"], userId: memberId,
      }),
      freshness: assessBrowserVaultReplicaFreshness({ now: new Date().toISOString(), replicaRef }).freshness,
      refreshPending: false,
      deviceSyncImportPending: false,
      workspaceVersion: workspace?.version ?? null,
    });
    if (session.state !== "ready") throw projectionUnavailable("session_not_ready");
    const loaded = await decodeReadyBrowserVaultSession({ session, privateKeyJwk: keys.privateKeyJwk, expectedMemberId: memberId, signal });
    const replica = loaded.client.replica;
    if (!replica.meals || (replica.generation ?? 0) < 17) throw projectionUnavailable("replica_meals_missing");
    const memberActionsThrough = replica.memberActionsThrough ?? replicaRef.memberActionsThrough;
    return {
      savedAt: replica.generatedAt,
      ...(memberActionsThrough === undefined ? {} : { memberActionsThrough }),
      projection: replica.meals,
      entities: replica.entities,
    };
  } catch (error) {
    // Keep this read's own stage; every other failure stays a retryable 503.
    if (isHostedOnboardingError(error) && error.code === "MEALS_PROJECTION_UNAVAILABLE") throw error;
    // Do not log decrypt errors, meal contents, signed URLs, or private paths.
    throw projectionUnavailable(describeCompanionProjectionFailure(error));
  }
}

export function readMealPage(requestUrl: string) {
  const params = new URL(requestUrl).searchParams;
  if ([...params.keys()].some(key => !["cursor", "limit"].includes(key))
    || params.getAll("cursor").length > 1 || params.getAll("limit").length > 1) {
    throw mealApiError("MEALS_INVALID_REQUEST", 400, "Use one cursor and limit.");
  }
  const cursor = params.get("cursor");
  if (cursor !== null && (!/^\d{4}-\d{2}-\d{2}$/u.test(cursor)
    || !Number.isFinite(Date.parse(`${cursor}T00:00:00Z`))
    || new Date(`${cursor}T00:00:00Z`).toISOString().slice(0, 10) !== cursor)) {
    throw mealApiError("MEALS_INVALID_CURSOR", 400, "The meals cursor is invalid.");
  }
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? 7 : Number(rawLimit);
  if ((rawLimit !== null && !/^\d{1,2}$/u.test(rawLimit)) || !Number.isInteger(limit) || limit < 1 || limit > 31) {
    throw mealApiError("MEALS_INVALID_REQUEST", 400, "Limit must be between 1 and 31 days.");
  }
  return { cursor, limit };
}

export function requireProjectedMeal(projection: CompanionMealsProjection, id: string) {
  const valid = companionMealIdSchema.safeParse(id);
  const meal = valid.success ? projection.days.find(day => day.meals.some(meal => meal.id === id))?.meals.find(meal => meal.id === id) : undefined;
  if (!meal) throw mealApiError("MEAL_NOT_FOUND", 404, "That meal is not available.");
  return meal;
}

export async function queueCompanionMealRemoval(request: Request, id: string) {
  // Check the saved meals, so a retried removal finds a meal whose first removal is still queued.
  const { auth, prisma, projection } = await readCompanionMeals(request, { overlayPending: false });
  requireProjectedMeal(projection, id);
  try {
    await readRawBodyBuffer(request, { limitBytes: 0 });
  } catch (error) {
    if (!(error instanceof RequestBodyTooLargeError)) throw error;
    throw mealApiError("MEALS_INVALID_REQUEST", 400, "Meal removal does not accept a body.");
  }
  try {
    return await submitCompanionMemberAction({
      auth, prisma,
      request: {
        action: { kind: "meal.delete", version: 1, mealId: id },
        actionId: randomUUID(), requestedAt: new Date().toISOString(), schemaVersion: 1,
      },
    });
  } catch (error) {
    if (isHostedOnboardingError(error) && (error.httpStatus === 401 || error.httpStatus === 403)) throw error;
    throw mealApiError("MEAL_REMOVAL_UNAVAILABLE", 503, "Meal removal is temporarily unavailable.");
  }
}

/** Sign only meals selected for this response, then recheck live owner authority. */
export async function presentCompanionMeals(state: Awaited<ReturnType<typeof readCompanionMeals>>, meals: CompanionMeal[]) {
  const selected = meals.map(meal => ({ ...meal }));
  const lookedUpReceipts = await recoverCompanionMealUploadIds({
    memberId: state.auth.member.id, prisma: state.prisma, meals: selected, entities: state.entities,
  });
  const descriptors = new Map<string, { mediaId: string; sha256: string; byteSize: number }>();
  for (const meal of meals) {
    if (!meal.thumbnail) continue;
    const mediaId = createHostedMediaReferenceId({ ...meal.thumbnail, mediaKind: "image" });
    descriptors.set(mediaId, { mediaId, sha256: meal.thumbnail.sha256, byteSize: meal.thumbnail.byteSize });
  }
  const control = readHostedExecutionControlClientIfConfigured();
  const deliveries = descriptors.size && control
    ? await control.mealThumbnailDeliveries({ userId: state.auth.member.id, photos: [...descriptors.values()] }) : null;
  const urls = new Map(deliveries?.map(delivery => [delivery.mediaId, delivery.url]) ?? []);
  if (lookedUpReceipts || (descriptors.size && control)) {
    await assertHostedNativeMemberAuthCurrentForRead(state.auth, state.prisma);
    await assertBrowserVaultMemberAuthority({ memberId: state.auth.member.id, prisma: state.prisma });
  }
  return selected.map(({ thumbnail, ...meal }) => {
    const url = thumbnail ? urls.get(createHostedMediaReferenceId({ ...thumbnail, mediaKind: "image" })) : undefined;
    return { ...meal, photo: url && thumbnail ? { url, width: thumbnail.width, height: thumbnail.height } : null };
  });
}

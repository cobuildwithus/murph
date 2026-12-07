import "server-only";

import type {
  CompanionFileType,
  HostedExecutionWake,
} from "@murphai/hosted-execution/contracts";
import type { Prisma, PrismaClient } from "@prisma/client";

import {
  runWithHostedDomainRootProviderCallsDisabled,
  runWithFreshHostedDomainRootUnwrapCache,
} from "../hosted-crypto/domain-root-unwrap-cache";
import { readHostedExecutionControlClientIfConfigured } from "../hosted-execution/control";
import { formatHostedExecutionSafeLogErrorDetails } from "../hosted-execution/logging";
import {
  readHostedMailboxWakeAfterDedupeLockTx,
  readHostedMailboxWakeByDedupeKey,
  runWithPreparedHostedMailboxItemAppendCrypto,
  type AppendHostedMailboxItemResult,
  type PreparedHostedMailboxItemAppendCrypto,
} from "../hosted-mailbox/store";
import { signalHostedMailboxAppendRuntime } from "../hosted-orchestration/signal-runtime";
import { hostedOnboardingError, isHostedOnboardingError } from "../hosted-onboarding/errors";
import { HOSTED_ONBOARDING_TRANSACTION_OPTIONS } from "../hosted-onboarding/shared";
import {
  assertPreparedHostedMemberDirectRouteTx,
  prepareCurrentHostedMemberDirectRoute,
  type PreparedHostedMemberDirectRoute,
} from "../hosted-routing/member-direct-route";

export interface StagedCompanionUpload {
  byteLength: number;
  mealPhotoKey: string;
  sha256: string;
}

/** What one kind of app upload (a meal photo, a lab file) adds to the shared seam. */
export interface CompanionUploadKind<TWake extends HostedExecutionWake> {
  appendTx(input: {
    envelope: TWake;
    prepared: PreparedHostedMailboxItemAppendCrypto;
    tx: Prisma.TransactionClient;
  }): Promise<AppendHostedMailboxItemResult & {
    claimedStagingKey: string;
    /** Set only for the member's own earlier upload, which is re-signaled. */
    conflictDetails?: Record<string, unknown>;
  }>;
  buildWake(input: {
    route: Pick<PreparedHostedMemberDirectRoute, "contactLookupKey" | "directRoute">;
    staged: StagedCompanionUpload;
  }): TWake;
  claims(wake: HostedExecutionWake | null, stagingKey: string): boolean;
  errors: Record<"conflict" | "routeRequired" | "storageUnavailable", {
    code: string;
    message: string;
  }>;
}

export interface CompanionUploadResult {
  accepted: true;
  duplicate: boolean;
}

/**
 * Stages one upload, appends its wake to the member's mailbox under current
 * authority and direct route, and wakes the runtime. Only metadata reaches
 * Postgres, Temporal and the mailbox; the bytes stay in encrypted staging.
 */
export async function ingestCompanionUpload<TWake extends HostedExecutionWake>(input: {
  assertCurrentAuthorityTx: (tx: Prisma.TransactionClient) => Promise<void>;
  eventId: string;
  kind: CompanionUploadKind<TWake>;
  memberId: string;
  prisma: PrismaClient;
  upload: { bytes: Buffer; captureId: string; contentType: CompanionFileType; sha256: string };
}): Promise<CompanionUploadResult> {
  const { errors } = input.kind;
  const preparedDirectRoute = await prepareCurrentHostedMemberDirectRoute({
    memberId: input.memberId,
    prisma: input.prisma,
  });
  if (!preparedDirectRoute) {
    throw hostedOnboardingError({ ...errors.routeRequired, httpStatus: 409, retryable: false });
  }

  const storageUnavailable = () =>
    hostedOnboardingError({ ...errors.storageUnavailable, httpStatus: 503, retryable: true });
  const control = readHostedExecutionControlClientIfConfigured();
  if (!control) {
    throw storageUnavailable();
  }

  const staged = await control.stageMealPhoto({ ...input.upload, userId: input.memberId })
    .catch((error: unknown) => {
      // A staged copy whose response was lost expires through the lifecycle rule.
      console.warn("Companion upload staging failed; the app was asked to retry.", {
        ...formatHostedExecutionSafeLogErrorDetails(error, { code: "COMPANION_UPLOAD_STAGING_FAILED" }),
      });
      throw storageUnavailable();
    });
  const envelope = input.kind.buildWake({ route: preparedDirectRoute, staged });
  const deleteStaged = () => control.deleteMealPhoto({
    mealPhotoKey: staged.mealPhotoKey,
    userId: input.memberId,
  });

  let appended: Awaited<ReturnType<CompanionUploadKind<TWake>["appendTx"]>>;
  try {
    appended = await runWithPreparedHostedMailboxItemAppendCrypto({
      prepareExisting: async () => {
        await readHostedMailboxWakeByDedupeKey({
          dedupeKey: input.eventId,
          prisma: input.prisma,
          userId: input.memberId,
        });
      },
      append: (prepared) => input.prisma.$transaction(
        (tx) => runWithHostedDomainRootProviderCallsDisabled(async () => {
          await input.assertCurrentAuthorityTx(tx);
          await assertPreparedHostedMemberDirectRouteTx({
            prepared: preparedDirectRoute,
            prisma: tx,
            routeRequired: errors.routeRequired,
          });
          return await input.kind.appendTx({ envelope, prepared, tx });
        }),
        HOSTED_ONBOARDING_TRANSACTION_OPTIONS,
      ),
      prisma: input.prisma,
      userId: input.memberId,
    });
    if (appended.dedupeConflict) {
      if (appended.conflictDetails) {
        // The first request may also have lost its post-commit wake response.
        await signalAcceptedUpload({
          expectedUserId: input.memberId,
          mailboxItemId: appended.item.id,
        });
      }
      throw hostedOnboardingError({
        ...errors.conflict,
        httpStatus: 422,
        ...(appended.conflictDetails ? { details: appended.conflictDetails } : {}),
      });
    }
  } catch (error) {
    await deleteUnclaimedStaging({ ...input, deleteStaged, stagingKey: staged.mealPhotoKey });
    throw error;
  }

  if (appended.claimedStagingKey !== staged.mealPhotoKey) {
    await deleteStagingOrRetain(deleteStaged);
  }

  // Re-signal exact duplicates too: an earlier request may have committed the
  // mailbox row and then lost its runtime wake response.
  await signalAcceptedUpload({
    expectedUserId: input.memberId,
    mailboxItemId: appended.item.id,
  });

  return { accepted: true, duplicate: appended.duplicate };
}

async function signalAcceptedUpload(
  input: Parameters<typeof signalHostedMailboxAppendRuntime>[0],
): Promise<void> {
  try {
    await signalHostedMailboxAppendRuntime(input);
  } catch (error) {
    // The upload is durably accepted. Inactive runtime access is expected for
    // lapsed members; the existing sweeper resumes pending work after recovery.
    if (!isHostedOnboardingError(error) || error.code !== "HOSTED_RUNTIME_USER_INACTIVE") {
      throw error;
    }
  }
}

async function deleteUnclaimedStaging(input: {
  deleteStaged: () => Promise<void>;
  eventId: string;
  kind: Pick<CompanionUploadKind<HostedExecutionWake>, "claims">;
  memberId: string;
  prisma: PrismaClient;
  stagingKey: string;
}): Promise<void> {
  try {
    const claimed = await runWithFreshHostedDomainRootUnwrapCache(async () => {
      await readHostedMailboxWakeByDedupeKey({
        dedupeKey: input.eventId,
        prisma: input.prisma,
        userId: input.memberId,
      });
      return input.prisma.$transaction(
        (tx) => runWithHostedDomainRootProviderCallsDisabled(
          async () => await readHostedMailboxWakeAfterDedupeLockTx({
            dedupeKey: input.eventId,
            tx,
            userId: input.memberId,
          }),
        ),
        HOSTED_ONBOARDING_TRANSACTION_OPTIONS,
      );
    });
    if (input.kind.claims(claimed, input.stagingKey)) {
      return;
    }
  } catch {
    console.warn("Companion upload staging ownership was ambiguous; lifecycle cleanup retained it.");
    return;
  }
  await deleteStagingOrRetain(input.deleteStaged);
}

async function deleteStagingOrRetain(deleteStaged: () => Promise<void>): Promise<void> {
  try {
    await deleteStaged();
  } catch {
    console.warn("Companion upload staging cleanup failed; lifecycle cleanup retained it.");
  }
}

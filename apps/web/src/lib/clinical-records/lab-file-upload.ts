import "server-only";

import { createHash } from "node:crypto";

import {
  COMPANION_FILE_MAX_BYTES,
  sniffCompanionFileType,
  type CompanionFileType,
  type HostedExecutionCompanionConversationMessagePayload,
  type HostedExecutionConversationMessageWake,
  type HostedExecutionWake,
} from "@murphai/hosted-execution/contracts";
import { RequestBodyTooLargeError } from "@murphai/hosted-execution/request-input";
import type { Prisma, PrismaClient } from "@prisma/client";

import type { HostedNativeMemberAuth } from "../better-auth/native-auth";
import {
  ingestCompanionUpload,
  type CompanionUploadKind,
  type CompanionUploadResult,
} from "../device-sync/companion-upload";
import {
  assertCurrentCompanionUploadAuthorityTx,
  readCompanionUploadCaptureId,
} from "../device-sync/companion-upload-request";
import { readHostedAiUsageGate } from "../hosted-execution/usage-allowance";
import { readRawBodyBuffer } from "../http";
import {
  appendHostedStagedUploadMailboxEnvelopeTx,
  countRecentHostedMailboxItems,
} from "../hosted-mailbox/store";
import { hostedOnboardingError } from "../hosted-onboarding/errors";

const LAB_FILE_EVENT_PREFIX = "companion-file:lab:";
/** Sent with the file in the member's voice, so Murph reads it as lab results. */
const LAB_FILE_TEXT = "Here are my lab results.";
/** Each file starts a Murph turn; a long paper report is a handful of photos. */
const LAB_FILE_HOURLY_LIMIT = 20;

type LabFileWake = HostedExecutionConversationMessageWake & {
  message: HostedExecutionCompanionConversationMessagePayload;
};

/**
 * A lab report from the app reaches Murph as if the member had texted it:
 * the file and one line arrive on their direct route, and Murph replies there.
 */
export async function sendCompanionLabFile(input: {
  auth: HostedNativeMemberAuth;
  prisma: PrismaClient;
  request: Request;
}): Promise<CompanionUploadResult> {
  const memberId = input.auth.member.id;
  const ids = readCompanionUploadCaptureId({ memberId, namespace: "lab-file", request: input.request });
  if (!ids) {
    throw labFileError("LAB_FILE_UPLOAD_INVALID", 400, "Each file needs a UUID Idempotency-Key header.");
  }
  const eventId = `${LAB_FILE_EVENT_PREFIX}${ids.captureId}`;
  await assertLabFileUsageAvailable({ memberId, prisma: input.prisma });
  const bytes = await readLabFileBody(input.request);
  const contentType = sniffCompanionFileType(bytes);
  if (!contentType) {
    throw labFileError("LAB_FILE_TYPE_UNSUPPORTED", 415, "Send a PDF or a photo of your results.");
  }

  return await ingestCompanionUpload({
    assertCurrentAuthorityTx: async (tx) => {
      await assertCurrentCompanionUploadAuthorityTx({ auth: input.auth, prisma: tx });
      // Counted under the member lock, so parallel uploads cannot all pass.
      await assertLabFileHourlyLimitTx({ eventId, memberId, tx });
    },
    eventId,
    kind: labFileUploadKind({ contentType, eventId, memberId }),
    memberId,
    prisma: input.prisma,
    upload: {
      bytes,
      captureId: ids.captureId,
      contentType,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  });
}

function labFileUploadKind(input: {
  contentType: CompanionFileType;
  eventId: string;
  memberId: string;
}): CompanionUploadKind<LabFileWake> {
  return {
    async appendTx(append) {
      const appended = await appendHostedStagedUploadMailboxEnvelopeTx({
        ...append,
        sameUpload: (existing): existing is LabFileWake => isSameLabFile(existing, append.envelope),
      });
      return { ...appended, claimedStagingKey: appended.accepted.message.file.stagingKey };
    },
    buildWake: ({ route, staged }) => ({
      eventId: input.eventId,
      kind: "conversation.message",
      message: {
        channel: "companion",
        ...(route.contactLookupKey ? { contactLookupKey: route.contactLookupKey } : {}),
        directRoute: route.directRoute,
        file: {
          byteLength: staged.byteLength,
          contentType: input.contentType,
          sha256: staged.sha256,
          stagingKey: staged.mealPhotoKey,
        },
        text: LAB_FILE_TEXT,
      },
      occurredAt: new Date().toISOString(),
      userId: input.memberId,
    }),
    claims: (wake, stagingKey) => wake?.kind === "conversation.message"
      && wake.message.channel === "companion"
      && wake.message.file.stagingKey === stagingKey,
    errors: {
      conflict: {
        code: "LAB_FILE_DEDUPE_CONFLICT",
        message: "This Idempotency-Key was already used for a different file.",
      },
      routeRequired: {
        code: "LAB_FILE_DIRECT_ROUTE_REQUIRED",
        message: "Connect iMessage, Telegram, or email first so Murph can text you back.",
      },
      storageUnavailable: {
        code: "LAB_FILE_STORAGE_UNAVAILABLE",
        message: "Murph can't take files right now. Try again in a few minutes.",
      },
    },
  };
}

/**
 * Over the usage limit, Murph would hold the file without a reply: the texted
 * limit notice needs an inbound message to answer, and an upload has none.
 * So the app is told now, and the member can send the file again later.
 */
async function assertLabFileUsageAvailable(input: {
  memberId: string;
  prisma: PrismaClient;
}): Promise<void> {
  const gate = await readHostedAiUsageGate({ memberId: input.memberId, prisma: input.prisma });
  if (!gate.allowed && gate.reason === "ai_usage_limit_exceeded") {
    throw labFileError(
      "LAB_FILE_USAGE_LIMIT",
      402,
      "You've used all your Murph usage for now, so Murph can't read this yet. Try again once you have more.",
      true,
    );
  }
}

async function assertLabFileHourlyLimitTx(input: {
  eventId: string;
  memberId: string;
  tx: Prisma.TransactionClient;
}): Promise<void> {
  const recentUploads = await countRecentHostedMailboxItems({
    dedupeKeyPrefix: LAB_FILE_EVENT_PREFIX,
    excludeDedupeKey: input.eventId,
    kind: "conversation.message",
    prisma: input.tx,
    since: new Date(Date.now() - 60 * 60_000),
    userId: input.memberId,
  });
  if (recentUploads >= LAB_FILE_HOURLY_LIMIT) {
    throw labFileError(
      "LAB_FILE_RATE_LIMITED",
      429,
      "You've sent a lot of files this hour. Try again later.",
      true,
    );
  }
}

/** A retry is the same file and line; its staging key and receipt time may differ. */
function isSameLabFile(existing: HostedExecutionWake, requested: LabFileWake): boolean {
  if (existing.kind !== "conversation.message" || existing.message.channel !== "companion") {
    return false;
  }
  const { file, text } = existing.message;
  return existing.userId === requested.userId
    && text === requested.message.text
    && file.byteLength === requested.message.file.byteLength
    && file.contentType === requested.message.file.contentType
    && file.sha256 === requested.message.file.sha256;
}

async function readLabFileBody(request: Request): Promise<Buffer> {
  try {
    return await readRawBodyBuffer(request, { limitBytes: COMPANION_FILE_MAX_BYTES });
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      throw labFileError("LAB_FILE_TOO_LARGE", 413, "This file is over 4 MB. Text it to Murph instead.");
    }
    throw error;
  }
}

function labFileError(code: string, httpStatus: number, message: string, retryable = false) {
  return hostedOnboardingError({ code, httpStatus, message, retryable });
}

import { parseInput, RequestBodyTooLargeError } from "@murphai/hosted-execution/request-input";
import { committedHostedMailboxWake } from "@/src/lib/hosted-mailbox/projection";

import {
  buildHostedExecutionEmailConversationMessageWake,
  parseHostedEmailIngressWakeAppendRequest,
} from "@murphai/hosted-execution";

import {
  requireHostedCloudflareCallbackRequest,
} from "@/src/lib/hosted-execution/cloudflare-callback-auth";
import {
  appendHostedMailboxEnvelopeWithPreparedCryptoTx,
  runWithPreparedHostedMailboxItemAppendCrypto,
} from "@/src/lib/hosted-mailbox/store";
import {
  signalHostedMailboxAppendRuntime,
} from "@/src/lib/hosted-orchestration/signal-runtime";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { parseRequestJson, readRawBodyBuffer, requireJsonObject } from "@/src/lib/http";
import { jsonOk, withJsonError } from "@/src/lib/hosted-onboarding/http";
import { lockHostedMemberRow } from "@/src/lib/hosted-onboarding/shared";
import { interactionMemberId } from "@/src/lib/hosted-execution/runtime-dormancy";
import { getPrisma } from "@/src/lib/prisma";

const HOSTED_EMAIL_INGRESS_CALLBACK_MAX_BODY_BYTES = 64 * 1024;

export const POST = withJsonError(async (request: Request) => {
  const payloadText = await readBoundedHostedEmailIngressText(request);
  const userId = await requireHostedCloudflareCallbackRequest(request, {
    payloadText,
    maxBodyBytes: HOSTED_EMAIL_INGRESS_CALLBACK_MAX_BODY_BYTES,
  });
  const body = parseInput(requireJsonObject(payloadText.trim() ? parseRequestJson(payloadText) : {}), parseHostedEmailIngressWakeAppendRequest);
  const envelope = buildHostedExecutionEmailConversationMessageWake({
    ...(body.assistantStyleSettingsAuthorized === undefined
      ? {}
      : { assistantStyleSettingsAuthorized: body.assistantStyleSettingsAuthorized }),
    ...(body.attachmentSummaries === undefined ? {} : { attachmentSummaries: body.attachmentSummaries }),
    ...(body.cc === undefined ? {} : { cc: body.cc }),
    eventId: body.eventId,
    ...(body.from === undefined ? {} : { from: body.from }),
    identityId: body.identityId,
    ...(body.messageId === undefined ? {} : { messageId: body.messageId }),
    occurredAt: body.occurredAt,
    rawMessageKey: body.rawMessageKey,
    ...(body.selfAddress === undefined ? {} : { selfAddress: body.selfAddress }),
    ...(body.subject === undefined ? {} : { subject: body.subject }),
    ...(body.textPreview === undefined ? {} : { textPreview: body.textPreview }),
    ...(body.threadKey === undefined ? {} : { threadKey: body.threadKey }),
    ...(body.threadIsDirect === undefined
      ? {}
      : { threadIsDirect: body.threadIsDirect }),
    ...(body.threadTarget === undefined ? {} : { threadTarget: body.threadTarget }),
    ...(body.to === undefined ? {} : { to: body.to }),
    userId,
  });

  const prisma = getPrisma();
  const response = await runWithPreparedHostedMailboxItemAppendCrypto({
    prisma,
    signal: request.signal,
    userId,
    append: (prepared) => prisma.$transaction(async (tx) => {
      if (interactionMemberId(envelope)) await lockHostedMemberRow(tx, userId, { noKeyUpdate: true });
      return appendHostedMailboxEnvelopeWithPreparedCryptoTx({ envelope, prepared, tx });
    }),
  });
  await signalHostedMailboxAppendRuntime(committedHostedMailboxWake(response.item, userId));

  return jsonOk(response);
});

async function readBoundedHostedEmailIngressText(request: Request): Promise<string> {
  try {
    return (await readRawBodyBuffer(request, {
      limitBytes: HOSTED_EMAIL_INGRESS_CALLBACK_MAX_BODY_BYTES,
    })).toString("utf8");
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      throw hostedOnboardingError({
        code: "HOSTED_EMAIL_INGRESS_CALLBACK_BODY_TOO_LARGE",
        message: "Hosted email ingress callback body is too large.",
        httpStatus: 413,
      });
    }

    throw error;
  }
}

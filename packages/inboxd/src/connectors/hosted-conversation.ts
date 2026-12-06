import type { InboundCapture } from "../contracts/capture.ts";
import {
  normalizeParsedEmailMessage,
  type NormalizeParsedEmailMessageInput,
} from "./email/normalize-parsed.ts";
import { parseRawEmailMessage } from "./email/parsed.ts";
import {
  normalizeHostedLinqConversationMessage,
  type LinqAttachmentDownloadDriver,
  type NormalizeHostedLinqConversationMessageInput,
} from "./linq/normalize.ts";
import {
  normalizeHostedTelegramMessage,
  type NormalizeHostedTelegramMessageInput,
  type TelegramAttachmentDownloadDriver,
} from "./telegram/normalize.ts";

export type {
  LinqAttachmentDownloadDriver,
  NormalizeHostedLinqConversationMessageInput,
  NormalizeHostedTelegramMessageInput,
  TelegramAttachmentDownloadDriver,
};

export type NormalizeHostedEmailConversationInput = Omit<
  NormalizeParsedEmailMessageInput,
  "message"
> & {
  rawMessage: Uint8Array | ArrayBuffer | string;
};

/** The trusted runtime supplies normalized text, not browser transcript events. */
export function normalizeHostedVoiceConversationCapture(input: {
  callId: string;
  inputId: string;
  text: string;
  occurredAt: string;
}): InboundCapture {
  return {
    source: "voice",
    externalId: input.inputId,
    accountId: null,
    thread: { id: input.callId, isDirect: true },
    actor: { isSelf: false },
    occurredAt: input.occurredAt,
    receivedAt: input.occurredAt,
    text: input.text,
    attachments: [],
    raw: {},
  };
}

/**
 * A file the member sent from the app, on the direct thread Murph replies in.
 * Missing bytes leave the attachment unavailable, like a failed provider download.
 */
export function normalizeHostedCompanionConversationCapture(input: {
  data: Uint8Array | null;
  eventId: string;
  fileName: string;
  mime: string;
  occurredAt: string;
  source: "email" | "linq" | "telegram";
  text: string;
  threadId: string;
}): InboundCapture {
  return {
    source: input.source,
    externalId: input.eventId,
    accountId: null,
    thread: { id: input.threadId, isDirect: true },
    actor: { isSelf: false },
    occurredAt: input.occurredAt,
    receivedAt: input.occurredAt,
    text: input.text,
    attachments: [{
      kind: input.mime === "application/pdf" ? "document" : "image",
      mime: input.mime,
      fileName: input.fileName,
      byteSize: input.data?.byteLength ?? null,
      data: input.data,
    }],
    raw: {},
  };
}

export async function normalizeHostedLinqConversationCapture(
  input: NormalizeHostedLinqConversationMessageInput,
): Promise<InboundCapture> {
  return normalizeHostedLinqConversationMessage(input);
}

export async function normalizeHostedTelegramConversationCapture(
  input: NormalizeHostedTelegramMessageInput,
): Promise<InboundCapture> {
  return normalizeHostedTelegramMessage(input);
}

export async function normalizeHostedEmailConversationCapture({
  rawMessage,
  ...input
}: NormalizeHostedEmailConversationInput): Promise<InboundCapture> {
  return normalizeParsedEmailMessage({
    ...input,
    message: parseRawEmailMessage(rawMessage),
  });
}

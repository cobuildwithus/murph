import { parseInput } from "@murphai/hosted-execution/request-input";
import { ContractValidationError } from "@murphai/contracts/validation-error";
import { interactionMemberId, recordRuntimeMemberInteraction } from "../hosted-execution/runtime-dormancy";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  HOSTED_MAILBOX_ITEM_PAYLOAD_SCHEMA,
  HOSTED_MAILBOX_KINDS,
  HOSTED_MAILBOX_LANES,
  HOSTED_MAILBOX_PAYLOAD_SCHEMA,
  isHostedRetiredMailboxKind,
  type HostedMailboxItem,
  type HostedMailboxKind,
  type HostedMailboxLane,
  type HostedMailboxLaneConsumed,
  type HostedMailboxLaneHighWater,
  type HostedMailboxPayload,
  type HostedMailboxPayloadFetchResponse,
} from "@murphai/hosted-execution/runtime-control";
import {
  createHostedMailboxAssistantInputId,
  readHostedConversationAssistantIdentifierSecret,
} from "@murphai/hosted-execution/assistant-identifiers";
import {
  getHostedSystemMailboxModelFreeKinds,
  HOSTED_SYSTEM_MAILBOX_MODEL_FREE_NOTIFICATION_DEDUPE_KEY_PREFIXES,
} from "@murphai/hosted-execution/orchestration-control";
import { parseHostedExecutionWake } from "@murphai/hosted-execution/parsers";
import type {
  HostedExecutionConversationMessageWake,
  HostedExecutionDeviceSyncWake,
  HostedExecutionMealPhotoCapturedWake,
  HostedExecutionWake,
} from "@murphai/hosted-execution/contracts";
import type {
  HostedRuntimeSubscriptionAction,
} from "@murphai/hosted-execution/subscription";
import {
  getHostedCryptoDomainForLane,
  parseHostedEmailThreadTarget,
} from "@murphai/runtime-state";
import { Prisma, type PrismaClient } from "@prisma/client";

import {
  prepareHostedDomainRootForWeb,
  revalidatePreparedHostedDomainRootForWebTx,
  HostedDomainRootPreparationMismatchError,
  type PreparedHostedDomainRootForWeb,
} from "../hosted-crypto/domain-root-store";
import {
  runWithFreshHostedDomainRootUnwrapCache,
  runWithHostedDomainRootUnwrapCache,
  type CachedUnwrappedHostedDomainRoot,
} from "../hosted-crypto/domain-root-unwrap-cache";
import { normalizeNullableString } from "../primitives";
import { getPrisma } from "../prisma";
import { advanceHostedMailboxLaneConsumedSeq } from "./lane-counter-store";
import {
  createHostedAssistantInputLookupKey,
  createHostedAssistantInputLookupKeyReadCandidates,
  createHostedExternalThreadIdentityLookupKeyReadCandidates,
} from "../hosted-onboarding/contact-privacy";
import { hostedOnboardingError } from "../hosted-onboarding/errors";
import {
  acquireHostedLinqChatOwnershipLockTx,
  type HostedLinqChatOwnershipLock,
} from "../hosted-routing/linq-chat-ownership-lock";
import {
  decryptHostedMailboxPayloadStrings,
  decryptHostedMailboxPayloadStringsWithPreparedRoots,
  decryptHostedMailboxPayloadString,
  encryptHostedMailboxPayloadString,
  encryptPreparedHostedMailboxPayloadString,
  prewarmHostedMailboxPayloadActiveRoot,
  prewarmHostedMailboxPayloadStrings,
  type HostedMailboxPayloadCryptoMetadata,
  encryptHostedMailboxPayloadStringFromPreparedRoot,
  type HostedMailboxPayloadStorage,
} from "./encryption";
import { hashHostedMailboxStoredPayload } from "./fingerprint";
import {
  type HostedMailboxStoreClient,
  type HostedMailboxItemRecord,
  requireNonEmptyString,
  normalizeHostedMailboxDate,
  HOSTED_MAILBOX_RETENTION_MS,
  requireHostedMailboxLane,
  normalizeHostedMailboxSeq,
  projectHostedMailboxItem,
  type HostedMailboxItemRow,
  isHostedMailboxItemExpired,
  requireHostedMailboxKind,
} from "./projection";
export {
  fetchHostedRuntimeMailboxProjection,
  type HostedMailboxRuntimeFetchLaneCursor,
  type HostedMailboxStoreClient,
  type FetchHostedRuntimeMailboxProjectionResult,
  type HostedMailboxItemRecord,
  HOSTED_MAILBOX_RETENTION_MS,
  projectHostedMailboxItem,
  type HostedMailboxItemRow,
  tryMarkHostedMailboxConversationAiUsageDenied,
} from "./projection";

export {
  HOSTED_MAILBOX_KINDS,
  HOSTED_MAILBOX_LANES,
  HOSTED_MAILBOX_ITEM_PAYLOAD_SCHEMA,
  HOSTED_MAILBOX_PAYLOAD_SCHEMA,
};

export const HOSTED_MAILBOX_PENDING_CURRENT_SENDER_ASK_RETENTION_DISPOSITION =
  "assistant_ask.current_sender_pending";
export type HostedMailboxMutationTx = Prisma.TransactionClient;

export interface HostedMailboxPayloadRow {
  mailboxItemId: string;
  userId: string;
  payloadCiphertext: string;
  payloadSchema: string;
  createdAt: Date;
}
export type HostedMailboxItemRecordWithRetention = HostedMailboxItemRecord & {
  contentRetiredAt: string | null;
};
export type HostedMailboxPayloadRecord = HostedMailboxPayload;

export interface HostedMailboxItemCheckpointRecord {
  id: string;
  lane: HostedMailboxLane;
  laneSeq: string;
  occurredAt: string;
  userId: string;
}

export interface AppendHostedMailboxItemResult {
  duplicate: boolean;
  dedupeConflict: boolean;
  inserted: boolean;
  item: HostedMailboxItemRecord;
}

export interface AppendHostedScheduledDeviceSyncWakeResult
  extends AppendHostedMailboxItemResult {
  runtimeOwnedRetiredDuplicate: boolean;
}

interface AppendHostedMailboxItemInternalResult
  extends AppendHostedMailboxItemResult {
  runtimeOwnedRetiredDuplicate?: true;
}

export interface HostedMailboxSourceConversationEntry {
  contentAvailable: boolean;
  itemId: string;
  userId: string;
  wake: HostedExecutionConversationMessageWake | null;
}

export interface HostedMailboxSourceConversationPreparationRow {
  causalSeq: bigint | null;
  createdAt: Date;
  dedupeKey: string;
  expiresAt: Date | null;
  itemId: string;
  kind: string;
  lane: string;
  laneSeq: bigint;
  occurredAt: Date;
  payloadInlineCiphertext: string | null;
  payloadRef: string | null;
  payloadSchema: string;
  sidecarMailboxItemId: string | null;
  sidecarPayloadCiphertext: string | null;
  sidecarPayloadSchema: string | null;
  sidecarUserId: string | null;
  sourceMessageLookupKey: string | null;
  userId: string;
}

export interface HostedMailboxSourceConversationPreparation {
  preparedAt: Date;
  rows: readonly HostedMailboxSourceConversationPreparationRow[];
  sourceMessageLookupKeys: readonly string[];
}

export class HostedMailboxSourceConversationPreparationMismatchError extends Error {
  constructor() {
    super("Hosted mailbox source conversation changed after preparation.");
    this.name = "HostedMailboxSourceConversationPreparationMismatchError";
  }
}

export function isHostedMailboxSourceConversationPreparationMismatchError(
  error: unknown,
): error is HostedMailboxSourceConversationPreparationMismatchError {
  return error instanceof HostedMailboxSourceConversationPreparationMismatchError;
}

export type HostedMailboxProducerEnvelope = HostedExecutionWake;

export type PreparedHostedMailboxEnvelopeAppend =
  | {
      dedupeKey: string;
      existingItemId: string;
      itemKind: HostedMailboxKind;
      lane: HostedMailboxLane;
      mode: "existing";
      payloadBytes: number;
      payloadHash: string;
      payloadSchema: string;
      userId: string;
    }
  | {
      assistantInputLookupKey: string | null;
      dedupeKey: string;
      expiresAt: Date | null;
      itemId: string;
      itemKind: HostedMailboxKind;
      lane: HostedMailboxLane;
      occurredAt: Date;
      payloadBytes: number;
      payloadHash: string;
      payloadSchema: string;
      payloadStorage: HostedMailboxEncryptedPayloadStorage;
      sourceMessageLookupKey: string | null;
      userId: string;
      interactionMemberId: string | null;
      mode: "prepared";
    };

interface AppendHostedMailboxItemBaseInput {
  dedupeKey: string;
  expiresAt?: Date | string | null;
  kind: HostedMailboxKind | string;
  lane: HostedMailboxLane | string;
  occurredAt: Date | string;
  payloadSchema?: string | null;
  payloadSerializedJson: string;
  userId: string;
}

interface AppendHostedMailboxItemInternalInput extends AppendHostedMailboxItemBaseInput {
  acceptRuntimeOwnedRetiredDuplicate?: boolean;
  itemId?: string;
  sourceMessageLookupKey?: string | null;
}

interface NormalizedHostedMailboxAppendInput {
  dedupeKey: string;
  expiresAt: Date | null;
  kind: HostedMailboxKind;
  lane: HostedMailboxLane;
  occurredAt: Date;
  payloadBytes: number;
  payloadHash: string;
  payloadSchema: string;
  serialized: string;
  userId: string;
}

type HostedMailboxAppendEncryptionOwner =
  | { mode: "legacy-transaction" }
  | {
      mode: "prepared-root";
      prepared: PreparedHostedMailboxItemAppendCrypto;
    };

type HostedMailboxPayloadEncryptionOwner =
  | {
      mode: "legacy-provider-capable";
      prisma: HostedMailboxStoreClient;
    }
  | {
      mode: "prepared-root-local-only";
      root: Promise<CachedUnwrappedHostedDomainRoot>;
      rootKeyId: string;
    };

const HOSTED_MAILBOX_APPEND_CRYPTO_DOMAIN =
  getHostedCryptoDomainForLane("mailbox-payload");
const HOSTED_MAILBOX_APPEND_CRYPTO_PREPARATION_ATTEMPTS = 2;
export type PreparedHostedMailboxItemAppendCrypto =
  PreparedHostedDomainRootForWeb;

/**
 * Provider-capable mailbox crypto preparation. The returned token contains
 * crypto identity only, grants no member/workspace/route authority, and is
 * usable solely while the exact unwrapped ingress root remains in the
 * surrounding request-scoped cache.
 */
export async function prepareHostedMailboxItemAppendCrypto(input: {
  prisma: PrismaClient;
  signal?: AbortSignal;
  userId: string;
}): Promise<PreparedHostedMailboxItemAppendCrypto> {
  const userId = requireNonEmptyString(input.userId, "Hosted mailbox userId");
  return prepareHostedDomainRootForWeb({
    domain: HOSTED_MAILBOX_APPEND_CRYPTO_DOMAIN,
    prepareMissing: false,
    prisma: input.prisma,
    signal: input.signal,
    reason: "hosted-mailbox.append-payload",
    userId,
  });
}

/**
 * Owns the bounded preparation lifecycle for transaction-local mailbox
 * appends. Provider-capable active-root work and any exact retained-root read
 * finish before `append` opens its owner transaction; exact root drift retries
 * the whole preparation once with a fresh request cache.
 */
export async function runWithPreparedHostedMailboxItemAppendCrypto<TResult>(
  input: {
    append: (
      prepared: PreparedHostedMailboxItemAppendCrypto,
    ) => Promise<TResult>;
    prepareExisting?: () => Promise<void>;
    prisma: PrismaClient;
    signal?: AbortSignal;
    userId: string;
  },
): Promise<TResult> {
  const userId = requireNonEmptyString(input.userId, "Hosted mailbox userId");
  for (
    let attempt = 0;
    attempt < HOSTED_MAILBOX_APPEND_CRYPTO_PREPARATION_ATTEMPTS;
    attempt += 1
  ) {
    const runAttempt = async () => {
      const prepared = await prepareHostedMailboxItemAppendCrypto({
        prisma: input.prisma,
        signal: input.signal,
        userId,
      });
      await input.prepareExisting?.();
      return input.append(prepared);
    };

    try {
      return await (attempt === 0
        ? runWithHostedDomainRootUnwrapCache(runAttempt)
        : runWithFreshHostedDomainRootUnwrapCache(runAttempt));
    } catch (error) {
      if (!(error instanceof HostedDomainRootPreparationMismatchError)) {
        throw error;
      }
      if (
        attempt + 1
        >= HOSTED_MAILBOX_APPEND_CRYPTO_PREPARATION_ATTEMPTS
      ) {
        throw error;
      }
    }
  }

  throw new Error(
    "Hosted mailbox append crypto preparation retry exhausted unexpectedly.",
  );
}

async function revalidatePreparedHostedMailboxAppendCryptoTx(input: {
  prepared: PreparedHostedMailboxItemAppendCrypto;
  tx: HostedMailboxMutationTx;
  userId: string;
}): Promise<{
  root: Promise<CachedUnwrappedHostedDomainRoot>;
  rootKeyId: string;
}> {
  const prepared = input.prepared;
  if (
    !prepared
    || typeof prepared !== "object"
    || prepared.domain !== HOSTED_MAILBOX_APPEND_CRYPTO_DOMAIN
    || prepared.userId !== input.userId
    || typeof prepared.rootKeyId !== "string"
    || prepared.rootKeyId.trim().length === 0
  ) {
    throw new TypeError(
      "Hosted mailbox append prepared crypto identity does not match the append.",
    );
  }
  return revalidatePreparedHostedDomainRootForWebTx({
    prepared,
    tx: input.tx,
  });
}

async function appendHostedMailboxItemWithEncryptionTx(
  input: AppendHostedMailboxItemInternalInput & {
    assistantInputLookupKey: string | null;
    encryption: HostedMailboxAppendEncryptionOwner;
    tx: HostedMailboxMutationTx;
  },
): Promise<AppendHostedMailboxItemInternalResult> {
  const normalized = normalizeHostedMailboxAppendInput(input);
  const {
    dedupeKey,
    expiresAt,
    kind,
    lane,
    occurredAt,
    payloadBytes,
    payloadHash,
    payloadSchema,
    serialized,
    userId,
  } = normalized;
  const sourceMessageLookupKey = input.sourceMessageLookupKey === undefined
    || input.sourceMessageLookupKey === null
    ? null
    : requireNonEmptyString(
        input.sourceMessageLookupKey,
        "Hosted mailbox sourceMessageLookupKey",
      );
  const payloadEncryption = input.encryption.mode === "prepared-root"
    ? {
        mode: "prepared-root-local-only" as const,
        ...await revalidatePreparedHostedMailboxAppendCryptoTx({
          prepared: input.encryption.prepared,
          tx: input.tx,
          userId,
        }),
      }
    : {
        mode: "legacy-provider-capable" as const,
        prisma: input.tx,
      };
  await acquireHostedMailboxDedupeAppendLockTx({
    dedupeKey,
    tx: input.tx,
    userId,
  });
  const existing = await findHostedMailboxItemByDedupeKeyTx({
    dedupeKey,
    tx: input.tx,
    userId,
  });

  if (existing) {
    const duplicate = await classifyHostedMailboxDuplicateTx({
      acceptRuntimeOwnedRetiredDuplicate:
        input.acceptRuntimeOwnedRetiredDuplicate === true,
      existing,
      normalized,
      tx: input.tx,
    });
    recordHostedMailboxDedupeConflictLog({
      dedupeConflict: duplicate.dedupeConflict,
      existing,
      kind,
      lane,
      payloadBytes,
      payloadHash,
      payloadSchema,
    });

    return {
      duplicate: true,
      dedupeConflict: duplicate.dedupeConflict,
      inserted: false,
      item: await hydrateHostedMailboxItemTx({
        record: existing,
      }),
      ...(duplicate.runtimeOwnedRetiredDuplicate
        ? { runtimeOwnedRetiredDuplicate: true }
        : {}),
    };
  }

  const itemId = input.itemId === undefined
    ? randomUUID()
    : requireHostedMailboxItemId(input.itemId);
  const { causalSeq, laneSeq } = await allocateHostedMailboxSequencesTx({
    lane,
    tx: input.tx,
    userId,
  });
  const payloadStorage = await encryptHostedMailboxPayloadStorage({
    dedupeKey,
    encryption: payloadEncryption,
    itemId,
    kind,
    lane,
    laneSeq,
    occurredAt,
    payloadBytes,
    payloadSchema,
    serialized,
    userId,
  });
  const inserted = await input.tx.$queryRaw<HostedMailboxItemRow[]>`
    INSERT INTO hosted_mailbox_item (
      id,
      user_id,
      assistant_input_lookup_key,
      source_message_lookup_key,
      causal_seq,
      lane,
      lane_seq,
      dedupe_key,
      kind,
      occurred_at,
      payload_schema,
      payload_inline_ciphertext,
      payload_ref,
      payload_bytes,
      payload_hash,
      consumed_at,
      expires_at,
      updated_at
    )
    VALUES (
      ${itemId},
      ${userId},
      ${input.assistantInputLookupKey},
      ${sourceMessageLookupKey},
      ${causalSeq},
      ${lane},
      ${laneSeq},
      ${dedupeKey},
      ${kind},
      ${occurredAt},
      ${payloadSchema},
      ${payloadStorage.payloadInlineCiphertext},
      ${payloadStorage.payloadRef},
      ${payloadBytes},
      ${payloadHash},
      NULL,
      ${expiresAt},
      NOW()
    )
    ON CONFLICT (user_id, dedupe_key) DO NOTHING
    RETURNING
      id,
      user_id AS "userId",
      assistant_input_lookup_key AS "assistantInputLookupKey",
      source_message_lookup_key AS "sourceMessageLookupKey",
      causal_seq AS "causalSeq",
      lane,
      lane_seq AS "laneSeq",
      dedupe_key AS "dedupeKey",
      kind,
      occurred_at AS "occurredAt",
      payload_schema AS "payloadSchema",
      payload_inline_ciphertext AS "payloadInlineCiphertext",
      payload_ref AS "payloadRef",
      payload_bytes AS "payloadBytes",
      payload_hash AS "payloadHash",
      consumed_at AS "consumedAt",
      expires_at AS "expiresAt",
      created_at AS "createdAt",
      updated_at AS "updatedAt"
  `;
  const item = inserted[0] ?? null;

  if (!item) {
    const concurrentExisting = await findHostedMailboxItemByDedupeKeyTx({
      dedupeKey,
      tx: input.tx,
      userId,
    });

    if (!concurrentExisting) {
      throw new Error("Hosted mailbox append conflict could not be resolved.");
    }

    const duplicate = await classifyHostedMailboxDuplicateTx({
      acceptRuntimeOwnedRetiredDuplicate:
        input.acceptRuntimeOwnedRetiredDuplicate === true,
      existing: concurrentExisting,
      normalized,
      tx: input.tx,
    });
    recordHostedMailboxDedupeConflictLog({
      dedupeConflict: duplicate.dedupeConflict,
      existing: concurrentExisting,
      kind,
      lane,
      payloadBytes,
      payloadHash,
      payloadSchema,
    });

    return {
      duplicate: true,
      dedupeConflict: duplicate.dedupeConflict,
      inserted: false,
      item: await hydrateHostedMailboxItemTx({
        record: concurrentExisting,
      }),
      ...(duplicate.runtimeOwnedRetiredDuplicate
        ? { runtimeOwnedRetiredDuplicate: true }
        : {}),
    };
  }

  if (payloadStorage.storage === "ref") {
    await input.tx.hostedMailboxPayload.create({
      data: {
        mailboxItemId: item.id,
        payloadCiphertext: payloadStorage.payloadCiphertext,
        payloadSchema: HOSTED_MAILBOX_PAYLOAD_SCHEMA,
        userId,
      },
    });
  }

  return {
    duplicate: false,
    dedupeConflict: false,
    inserted: true,
    item: await hydrateHostedMailboxItemTx({
      record: item,
    }),
  };
}

export async function appendHostedMailboxEnvelopeTx(input: {
  envelope: HostedMailboxProducerEnvelope;
  tx: HostedMailboxMutationTx;
}): Promise<AppendHostedMailboxItemResult> {
  return appendHostedMailboxEnvelopeInternalTx({
    ...input,
    encryption: { mode: "legacy-transaction" },
  });
}

/**
 * Scheduled v3 device-sync wakes retain one stable identity while their
 * runtime-owned continuation remains active. Once retention removes the
 * imported payload, Web reuses only the runtime's exact sequence owner.
 */
export async function appendHostedScheduledDeviceSyncWakeEnvelopeTx(input: {
  envelope: HostedExecutionDeviceSyncWake;
  prepared: PreparedHostedMailboxItemAppendCrypto;
  tx: HostedMailboxMutationTx;
}): Promise<AppendHostedScheduledDeviceSyncWakeResult> {
  let result = await appendHostedMailboxEnvelopeInternalTx({
    acceptRuntimeOwnedRetiredDuplicate:
      isHostedScheduledDeviceSyncWakeV3(input.envelope),
    encryption: { mode: "prepared-root", prepared: input.prepared },
    envelope: input.envelope,
    tx: input.tx,
  });

  if (result.duplicate && !result.dedupeConflict && isHostedScheduledDeviceSyncWakeV3(input.envelope)) {
    const recoveryFrontier = await readHostedScheduledDeviceSyncRecoveryFrontierTx({
      envelope: input.envelope,
      item: result.item,
      tx: input.tx,
    });
    if (recoveryFrontier !== null) {
      // The original dedupe lock stays held through this successor append.
      // Consumed history is immutable; the frontier gives recovery one identity.
      result = await appendHostedMailboxEnvelopeInternalTx({
        encryption: { mode: "prepared-root", prepared: input.prepared },
        envelope: {
          ...input.envelope,
          eventId: `${input.envelope.eventId}:consumed-recovery:${recoveryFrontier}`,
        },
        tx: input.tx,
      });
    }
  }

  return {
    ...result,
    runtimeOwnedRetiredDuplicate:
      result.runtimeOwnedRetiredDuplicate === true,
  };
}

async function readHostedScheduledDeviceSyncRecoveryFrontierTx(input: {
  envelope: HostedExecutionDeviceSyncWake;
  item: HostedMailboxItem;
  tx: HostedMailboxMutationTx;
}): Promise<string | null> {
  const rows = await input.tx.$queryRaw<Array<{ frontier: string }>>`
    SELECT counters.consumed_seq::text AS frontier
    FROM hosted_mailbox_lane_counter counters
    JOIN hosted_workspace workspace ON workspace.user_id = counters.user_id
    JOIN device_connection connection ON connection.user_id = counters.user_id
    WHERE counters.user_id = ${input.envelope.userId}
      AND counters.lane = 'system'
      AND counters.consumed_seq = counters.next_seq - 1
      AND counters.consumed_seq >= ${BigInt(input.item.laneSeq)}
      AND workspace.redacted_status_json->>'hostedMailboxSystemHandledThroughSeq' = counters.consumed_seq::text
      AND workspace.redacted_status_json->>'hostedMailboxSystemImportedSeq' = counters.consumed_seq::text
      AND COALESCE(workspace.redacted_status_json->'hostedMailboxSystemFirstPendingSeq', 'null'::jsonb) = 'null'::jsonb
      AND COALESCE(workspace.redacted_status_json->'hostedMailboxSystemDeviceSyncContinuationSeqs', '[]'::jsonb) = '[]'::jsonb
      AND (workspace.next_wake_at IS NULL OR workspace.next_wake_at <= NOW() AT TIME ZONE 'UTC')
      AND connection.id = ${input.envelope.connectionId}
      AND connection.provider = ${input.envelope.provider}
      AND connection.status = 'active'
      AND connection.connected_at = ${new Date(input.envelope.expectedConnectedAt!)}
      AND connection.next_reconcile_at = ${new Date(input.envelope.hint!.nextReconcileAt!)}
      AND connection.next_reconcile_at <= NOW() AT TIME ZONE 'UTC'
  `;
  return rows[0]?.frontier ?? null;
}

/**
 * Transaction-safe envelope append surface for callers that prepared mailbox
 * crypto before opening their owner transaction. Envelope target and workspace
 * authority remain transaction-owned; the prepared token supplies only the
 * exact local ingress-root capability used by the final append.
 */
export async function appendHostedMailboxEnvelopeWithPreparedCryptoTx(input: {
  linqChatLock?: HostedLinqChatOwnershipLock;
  envelope: HostedMailboxProducerEnvelope;
  expiresAt?: Date | string | null;
  itemId?: string;
  prepared: PreparedHostedMailboxItemAppendCrypto;
  sourceMessageLookupKey?: string;
  tx: HostedMailboxMutationTx;
}): Promise<AppendHostedMailboxItemResult> {
  const itemId = input.itemId === undefined
    ? undefined
    : requireHostedMailboxItemId(input.itemId);
  if (itemId !== undefined && itemId !== input.envelope.eventId) {
    throw new TypeError(
      "Hosted mailbox item identity must equal the envelope event id.",
    );
  }
  return appendHostedMailboxEnvelopeInternalTx({
    ...input,
    ...(itemId === undefined ? {} : { itemId }),
    encryption: {
      mode: "prepared-root",
      prepared: input.prepared,
    },
  });
}

export async function prepareHostedMailboxEnvelopeAppend(input: {
  envelope: HostedMailboxProducerEnvelope;
  prisma: PrismaClient;
}): Promise<PreparedHostedMailboxEnvelopeAppend> {
  const envelope = input.envelope;
  const lane = resolveHostedMailboxLaneForKind(envelope.kind);
  const encodedPayload = serializeHostedMailboxPayload(envelope);
  const metadata = deriveHostedMailboxStoredPayloadMetadata({
    payloadSerializedJson: encodedPayload.serialized,
    userId: envelope.userId,
  });
  const payloadSchema = HOSTED_MAILBOX_ITEM_PAYLOAD_SCHEMA;
  const assistantInputLookupKey = envelope.kind === "conversation.message"
    ? requireNonEmptyString(
        createHostedAssistantInputLookupKey(createHostedMailboxAssistantInputId({
          dedupeKey: envelope.eventId,
          eventId: envelope.eventId,
          lane,
          secret: readHostedConversationAssistantIdentifierSecret(envelope),
          userId: envelope.userId,
        })) ?? "",
        "Hosted mailbox assistant input lookup key",
      )
    : null;
  const reserved = await input.prisma.$transaction(async (tx) => {
    await ensureHostedMailboxWorkspaceTx({ envelope, tx });
    await acquireHostedMailboxDedupeAppendLockTx({
      dedupeKey: envelope.eventId,
      tx,
      userId: envelope.userId,
    });
    const existing = await findHostedMailboxItemByDedupeKeyTx({
      dedupeKey: envelope.eventId,
      tx,
      userId: envelope.userId,
    });
    if (existing) {
      if (hasHostedMailboxDedupeConflict({
        existing,
        kind: requireHostedMailboxWritableKind(envelope.kind),
        lane,
        payloadBytes: metadata.payloadBytes,
        payloadHash: metadata.payloadHash,
        payloadSchema,
      })) {
        throw new TypeError("Hosted mailbox prepared append conflicts with an existing event.");
      }
      return { existingItemId: existing.id } as const;
    }
    return { prepared: true } as const;
  });
  if ("existingItemId" in reserved) {
    if (typeof reserved.existingItemId !== "string") {
      throw new TypeError("Hosted mailbox existing item id is missing.");
    }
    return {
      dedupeKey: envelope.eventId,
      existingItemId: requireNonEmptyString(
        reserved.existingItemId,
        "Hosted mailbox existing item id",
      ),
      itemKind: requireHostedMailboxWritableKind(envelope.kind),
      lane,
      mode: "existing",
      payloadBytes: metadata.payloadBytes,
      payloadHash: metadata.payloadHash,
      payloadSchema,
      userId: envelope.userId,
    };
  }
  const itemId = randomUUID();
  const occurredAt = requireDate(envelope.occurredAt, "Hosted mailbox occurredAt");
  const payloadStorage = await encryptHostedMailboxPayloadStorage({
    dedupeKey: envelope.eventId,
    encryption: {
      mode: "legacy-provider-capable",
      prisma: input.prisma,
    },
    itemId,
    kind: requireHostedMailboxWritableKind(envelope.kind),
    lane,
    occurredAt,
    payloadBytes: metadata.payloadBytes,
    payloadSchema,
    serialized: metadata.serialized,
    userId: envelope.userId,
  });
  return {
    assistantInputLookupKey,
    dedupeKey: envelope.eventId,
    expiresAt: null,
    itemId,
    itemKind: requireHostedMailboxWritableKind(envelope.kind),
    lane,
    occurredAt,
    payloadBytes: metadata.payloadBytes,
    payloadHash: metadata.payloadHash,
    payloadSchema,
    payloadStorage,
    sourceMessageLookupKey: null,
    userId: envelope.userId,
    interactionMemberId: interactionMemberId(envelope),
    mode: "prepared",
  };
}

export async function appendPreparedHostedMailboxEnvelopeTx(input: {
  prepared: PreparedHostedMailboxEnvelopeAppend;
  tx: HostedMailboxMutationTx;
}): Promise<{ mailboxItemId: string }> {
  if (input.prepared.mode === "existing") {
    await acquireHostedMailboxDedupeAppendLockTx({
      dedupeKey: input.prepared.dedupeKey,
      tx: input.tx,
      userId: input.prepared.userId,
    });
    const existing = await findHostedMailboxItemByDedupeKeyTx({
      dedupeKey: input.prepared.dedupeKey,
      tx: input.tx,
      userId: input.prepared.userId,
    });
    if (
      !existing
      || existing.id !== input.prepared.existingItemId
      || hasHostedMailboxDedupeConflict({
        existing,
        kind: input.prepared.itemKind,
        lane: input.prepared.lane,
        payloadBytes: input.prepared.payloadBytes,
        payloadHash: input.prepared.payloadHash,
        payloadSchema: input.prepared.payloadSchema,
      })
    ) {
      throw new TypeError("Hosted mailbox existing prepared append changed before commit.");
    }
    return { mailboxItemId: existing.id };
  }
  const prepared = input.prepared;
  await acquireHostedMailboxDedupeAppendLockTx({
    dedupeKey: prepared.dedupeKey,
    tx: input.tx,
    userId: prepared.userId,
  });
  const existing = await findHostedMailboxItemByDedupeKeyTx({
    dedupeKey: prepared.dedupeKey,
    tx: input.tx,
    userId: prepared.userId,
  });
  if (existing) {
    if (hasHostedMailboxDedupeConflict({
      existing,
      kind: prepared.itemKind,
      lane: prepared.lane,
      payloadBytes: prepared.payloadBytes,
      payloadHash: prepared.payloadHash,
      payloadSchema: prepared.payloadSchema,
    })) {
      throw new TypeError("Hosted mailbox prepared append changed before commit.");
    }
    return { mailboxItemId: existing.id };
  }
  const { causalSeq, laneSeq } = await allocateHostedMailboxSequencesTx({
    lane: prepared.lane,
    tx: input.tx,
    userId: prepared.userId,
  });
  const rows = await input.tx.$queryRaw<Array<{ id: string }>>`
    INSERT INTO hosted_mailbox_item (
      id, user_id, assistant_input_lookup_key, source_message_lookup_key,
      causal_seq, lane, lane_seq, dedupe_key, kind, occurred_at,
      payload_schema, payload_inline_ciphertext, payload_ref, payload_bytes,
      payload_hash, consumed_at, expires_at, updated_at
    ) VALUES (
      ${prepared.itemId}, ${prepared.userId}, ${prepared.assistantInputLookupKey},
      ${prepared.sourceMessageLookupKey}, ${causalSeq}, ${prepared.lane},
      ${laneSeq}, ${prepared.dedupeKey}, ${prepared.itemKind},
      ${prepared.occurredAt}, ${prepared.payloadSchema},
      ${prepared.payloadStorage.payloadInlineCiphertext},
      ${prepared.payloadStorage.payloadRef}, ${prepared.payloadBytes},
      ${prepared.payloadHash}, NULL, ${prepared.expiresAt}, NOW()
    )
    ON CONFLICT (user_id, dedupe_key) DO NOTHING
    RETURNING id
  `;
  const mailboxItemId = rows[0]?.id;
  if (!mailboxItemId) {
    throw new Error("Hosted mailbox prepared append conflict could not be resolved.");
  }
  if (prepared.payloadStorage.storage === "ref") {
    await input.tx.hostedMailboxPayload.create({
      data: {
        mailboxItemId,
        payloadCiphertext: prepared.payloadStorage.payloadCiphertext,
        payloadSchema: HOSTED_MAILBOX_PAYLOAD_SCHEMA,
        userId: prepared.userId,
      },
    });
  }
  if (prepared.interactionMemberId) await recordRuntimeMemberInteraction(input.tx, prepared.interactionMemberId, prepared.occurredAt, prepared.userId);
  return { mailboxItemId };
}

export async function appendHostedMailboxEnvelopeWithSourceMessageTx(input: {
  linqChatLock?: HostedLinqChatOwnershipLock;
  envelope: HostedMailboxProducerEnvelope;
  sourceMessageLookupKey: string;
  tx: HostedMailboxMutationTx;
}): Promise<AppendHostedMailboxItemResult> {
  return appendHostedMailboxEnvelopeInternalTx({
    ...input,
    encryption: { mode: "legacy-transaction" },
  });
}

export async function appendHostedMailboxEnvelopeWithIdentityTx(input: {
  envelope: HostedMailboxProducerEnvelope;
  expiresAt: Date | string | null;
  itemId: string;
  tx: HostedMailboxMutationTx;
}): Promise<AppendHostedMailboxItemResult> {
  const itemId = requireHostedMailboxItemId(input.itemId);
  if (itemId !== input.envelope.eventId) {
    throw new TypeError("Hosted mailbox item identity must equal the envelope event id.");
  }
  return appendHostedMailboxEnvelopeInternalTx({
    ...input,
    encryption: { mode: "legacy-transaction" },
    itemId,
  });
}

async function appendHostedMailboxEnvelopeInternalTx(input: {
  linqChatLock?: HostedLinqChatOwnershipLock;
  acceptRuntimeOwnedRetiredDuplicate?: boolean;
  encryption: HostedMailboxAppendEncryptionOwner;
  envelope: HostedMailboxProducerEnvelope;
  expiresAt?: Date | string | null;
  itemId?: string;
  sourceMessageLookupKey?: string | null;
  tx: HostedMailboxMutationTx;
}): Promise<AppendHostedMailboxItemInternalResult> {
  const envelope = input.envelope;
  await ensureHostedMailboxWorkspaceTx({ envelope, linqChatLock: input.linqChatLock, tx: input.tx });
  const encodedPayload = serializeHostedMailboxPayload(envelope);
  const lane = resolveHostedMailboxLaneForKind(envelope.kind);
  const assistantInputLookupKey = envelope.kind === "conversation.message"
    ? requireNonEmptyString(
        createHostedAssistantInputLookupKey(createHostedMailboxAssistantInputId({
          dedupeKey: envelope.eventId,
          eventId: envelope.eventId,
          lane,
          secret: readHostedConversationAssistantIdentifierSecret(envelope),
          userId: envelope.userId,
        })) ?? "",
        "Hosted mailbox assistant input lookup key",
      )
    : null;

  const result = await appendHostedMailboxItemWithEncryptionTx({
    ...(input.acceptRuntimeOwnedRetiredDuplicate === undefined
      ? {}
      : {
          acceptRuntimeOwnedRetiredDuplicate:
            input.acceptRuntimeOwnedRetiredDuplicate,
        }),
    assistantInputLookupKey,
    dedupeKey: envelope.eventId,
    ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
    kind: envelope.kind,
    lane,
    occurredAt: envelope.occurredAt,
    payloadSerializedJson: encodedPayload.serialized,
    ...(input.sourceMessageLookupKey === undefined
      ? {}
      : { sourceMessageLookupKey: input.sourceMessageLookupKey }),
    encryption: input.encryption,
    tx: input.tx,
    userId: envelope.userId,
  });
  const memberId = result.inserted && interactionMemberId(envelope);
  if (memberId) await recordRuntimeMemberInteraction(input.tx, memberId, new Date(envelope.occurredAt), envelope.userId);
  return result;
}

/**
 * Appends the wake for one staged app upload. Each attempt stages its own
 * object, so a retry of the same upload re-appends the first accepted wake and
 * its staging instead of conflicting on the new staging key.
 */
export async function appendHostedStagedUploadMailboxEnvelopeTx<
  TWake extends HostedMailboxProducerEnvelope,
>(input: {
  envelope: TWake;
  prepared: PreparedHostedMailboxItemAppendCrypto;
  sameUpload(existing: HostedExecutionWake): existing is TWake;
  tx: HostedMailboxMutationTx;
}): Promise<AppendHostedMailboxItemResult & {
  accepted: TWake;
  existing: HostedExecutionWake | null;
}> {
  await acquireHostedMailboxDedupeAppendLockTx({
    dedupeKey: input.envelope.eventId,
    tx: input.tx,
    userId: input.envelope.userId,
  });
  const existing = await readHostedMailboxWakeByDedupeKey({
    dedupeKey: input.envelope.eventId,
    prisma: input.tx,
    userId: input.envelope.userId,
  });
  const accepted = existing && input.sameUpload(existing) ? existing : input.envelope;
  const appended = await appendHostedMailboxEnvelopeWithPreparedCryptoTx({
    envelope: accepted,
    prepared: input.prepared,
    tx: input.tx,
  });
  return { ...appended, accepted, existing };
}

export async function appendHostedMealPhotoMailboxEnvelopeTx(input: {
  envelope: HostedExecutionMealPhotoCapturedWake;
  prepared: PreparedHostedMailboxItemAppendCrypto;
  tx: HostedMailboxMutationTx;
}): Promise<AppendHostedMailboxItemResult & {
  claimedMealPhotoKey: string;
  captureReceipt?: { captureId: string; capturedAt: string };
}> {
  const { accepted, existing, ...appended } = await appendHostedStagedUploadMailboxEnvelopeTx({
    ...input,
    sameUpload: (existing): existing is HostedExecutionMealPhotoCapturedWake =>
      existing.kind === "meal-photo.captured" && hasSameMealPhotoCapture(existing, input.envelope),
  });
  return {
    ...appended,
    claimedMealPhotoKey: accepted.mealPhoto.mealPhotoKey,
    // A retry may render an edited version of a photo whose first response was
    // lost. Preserve strict payload binding, but let its authenticated owner
    // recover the original acceptance without replacing or re-enqueuing it.
    ...(appended.dedupeConflict
      && existing?.kind === "meal-photo.captured"
      && existing.userId === input.envelope.userId
      && existing.eventId === input.envelope.eventId
      && existing.mealPhoto.captureId === input.envelope.mealPhoto.captureId
      ? { captureReceipt: {
        captureId: existing.mealPhoto.captureId,
        capturedAt: existing.mealPhoto.capturedAt,
      } }
      : {}),
  };
}

function hasSameMealPhotoCapture(
  existing: HostedExecutionMealPhotoCapturedWake,
  requested: HostedExecutionMealPhotoCapturedWake,
): boolean {
  return existing.eventId === requested.eventId
    && existing.userId === requested.userId
    && existing.occurredAt === requested.occurredAt
    && existing.mealPhoto.byteLength === requested.mealPhoto.byteLength
    && existing.mealPhoto.captureId === requested.mealPhoto.captureId
    && existing.mealPhoto.capturedAt === requested.mealPhoto.capturedAt
    && existing.mealPhoto.sha256 === requested.mealPhoto.sha256;
}

async function ensureHostedMailboxWorkspaceTx(input: {
  envelope: HostedMailboxProducerEnvelope;
  linqChatLock?: HostedLinqChatOwnershipLock;
  tx: HostedMailboxMutationTx;
}): Promise<void> {
  const { envelope, tx } = input;
  const userId = envelope.userId;
  if (envelope.kind === "conversation.message" && envelope.message.channel === "linq") {
    const { linqMessage, routeAuthority } = envelope.message;
    const ownsMessageTarget = routeAuthority?.channel === "linq"
      && routeAuthority.containerMemberId === userId
      && routeAuthority.threadId === linqMessage.chatId;
    if (linqMessage.threadIsDirect === false && !ownsMessageTarget) {
      throwHostedMailboxGroupWorkspaceTargetMismatch();
    }

    await acquireHostedLinqChatOwnershipLockTx({
      chatId: linqMessage.chatId,
      held: input.linqChatLock,
      tx,
    });
    const keys = createHostedExternalThreadIdentityLookupKeyReadCandidates({
      channel: "linq",
      threadId: linqMessage.chatId,
    });
    // Keep a fresh post-lock route check, including writes by this transaction.
    // Read workspace existence in the same snapshot without locking checkpoints.
    const [target] = await tx.$queryRaw<Array<{
      containerMemberId: string | null;
      workspaceExists: boolean;
    }>>`SELECT
      (SELECT container_member_id FROM hosted_thread_route
       WHERE channel = 'linq' AND thread_identity_lookup_key = ANY(${keys}::text[])
       LIMIT 1) AS "containerMemberId",
      EXISTS (SELECT 1 FROM hosted_workspace WHERE user_id = ${userId}) AS "workspaceExists"
    `;
    if (!target) throwHostedMailboxGroupWorkspaceTargetMismatch();
    if (target.containerMemberId !== null && (!ownsMessageTarget || target.containerMemberId !== userId)) {
      throwHostedMailboxGroupWorkspaceTargetMismatch();
    }
    if (target.containerMemberId === null && (linqMessage.threadIsDirect === false || routeAuthority)) {
      throwHostedMailboxGroupWorkspaceTargetMismatch();
    }
    if (target.workspaceExists) return;
  } else {
    if (envelope.kind === "conversation.message") {
      await assertHostedEmailMailboxWorkspaceTargetTx({ envelope, tx });
    }
    const existing = await tx.hostedWorkspace.findUnique({
      select: { userId: true },
      where: { userId },
    });
    if (existing) return;
  }

  // Even ON CONFLICT DO NOTHING can wait behind a concurrent checkpoint.
  // Only issue it on a cold miss.
  await tx.hostedWorkspace.createMany({
    data: [{ userId }],
    skipDuplicates: true,
  });
}

async function assertHostedEmailMailboxWorkspaceTargetTx(input: {
  envelope: HostedExecutionConversationMessageWake;
  tx: HostedMailboxMutationTx;
}): Promise<void> {
  const message = input.envelope.message;
  if (message.channel !== "email") {
    return;
  }

  const threadTarget = parseHostedEmailThreadTarget(message.threadTarget);
  if (threadTarget?.targetKind !== "group" || !threadTarget.groupId) {
    return;
  }

  const group = await input.tx.hostedGroup.findUnique({
    select: {
      runtimeMemberId: true,
    },
    where: {
      id: threadTarget.groupId,
    },
  });
  if (group?.runtimeMemberId !== input.envelope.userId) {
    throwHostedMailboxGroupWorkspaceTargetMismatch();
  }

  const container = await input.tx.hostedThreadContainer.findUnique({
    select: {
      memberId: true,
    },
    where: {
      memberId: input.envelope.userId,
    },
  });
  if (!container) {
    throwHostedMailboxGroupWorkspaceTargetMismatch();
  }
}

function throwHostedMailboxGroupWorkspaceTargetMismatch(): never {
  throw hostedOnboardingError({
    code: "HOSTED_GROUP_WORKSPACE_TARGET_MISMATCH",
    httpStatus: 409,
    message:
      "Hosted group conversation mailbox target does not match its persisted runtime container.",
    retryable: true,
  });
}

function isHostedMailboxRootClient(
  client: HostedMailboxStoreClient,
): client is PrismaClient {
  return "$transaction" in client;
}

export async function readHostedMailboxMaxSeqByLane(input: {
  lanes?: readonly (HostedMailboxLane | string)[];
  prisma?: HostedMailboxStoreClient;
  userId: string;
}): Promise<HostedMailboxLaneHighWater[]> {
  const prisma = input.prisma ?? getPrisma();
  const userId = requireNonEmptyString(input.userId, "Hosted mailbox userId");
  const lanes = input.lanes ?? HOSTED_MAILBOX_LANES;
  const now = new Date();
  const seenLanes = new Set<HostedMailboxLane>();
  const result: HostedMailboxLaneHighWater[] = [];

  for (const rawLane of lanes) {
    const lane = requireHostedMailboxLane(rawLane);

    if (seenLanes.has(lane)) {
      throw new ContractValidationError(`Hosted mailbox lane ${JSON.stringify(lane)} was requested more than once.`);
    }

    seenLanes.add(lane);

    const row = await prisma.hostedMailboxItem.findFirst({
      orderBy: {
        laneSeq: "desc",
      },
      select: {
        laneSeq: true,
        updatedAt: true,
      },
      where: {
        ...buildHostedMailboxLiveItemWhere(now),
        lane,
        userId,
      },
    });

    result.push({
      lane,
      maxSeq: row?.laneSeq.toString() ?? "0",
      maxUpdatedAt: row?.updatedAt.toISOString() ?? null,
    });
  }

  return result;
}

export async function readHostedMailboxFirstLiveSystemItemAfterSeq(input: {
  assistantExecutionBlocked?: boolean;
  afterSeq: bigint | number | string;
  at: Date;
  modelFreeOnly?: true;
  prisma?: HostedMailboxStoreClient;
  userId: string;
}): Promise<{
  dedupeKey: string;
  kind: HostedMailboxKind;
  laneSeq: string;
} | null> {
  const prisma = input.prisma ?? getPrisma();
  const userId = requireNonEmptyString(input.userId, "Hosted mailbox userId");
  const afterSeq = normalizeHostedMailboxSeq(
    input.afterSeq,
    "Hosted mailbox system frontier afterSeq",
  );
  const row = await prisma.hostedMailboxItem.findFirst({
    orderBy: {
      laneSeq: "asc",
    },
    select: {
      dedupeKey: true,
      kind: true,
      laneSeq: true,
    },
    where: {
      ...buildHostedMailboxLiveItemWhere(input.at),
      ...(input.modelFreeOnly
        ? {
            AND: [{
              OR: [
                { kind: { in: getHostedSystemMailboxModelFreeKinds(input.assistantExecutionBlocked).filter(
                  (kind) => kind !== "assistant.notification.requested",
                ) } },
                ...HOSTED_SYSTEM_MAILBOX_MODEL_FREE_NOTIFICATION_DEDUPE_KEY_PREFIXES.map(
                  (prefix) => ({
                    kind: "assistant.notification.requested",
                    dedupeKey: { startsWith: prefix, not: prefix },
                  }),
                ),
              ],
            }],
          }
        : {}),
      lane: "system",
      laneSeq: {
        gt: afterSeq,
      },
      userId,
    },
  });

  return row
    ? {
        dedupeKey: row.dedupeKey,
        kind: requireHostedMailboxKind(row.kind),
        laneSeq: row.laneSeq.toString(),
      }
    : null;
}

export async function readHostedMailboxFirstLiveMemberActionAfterSeq(input: {
  afterSeq: bigint | number | string;
  at: Date;
  prisma?: HostedMailboxStoreClient;
  userId: string;
}): Promise<{ laneSeq: string } | null> {
  const prisma = input.prisma ?? getPrisma();
  const userId = requireNonEmptyString(input.userId, "Hosted mailbox userId");
  const afterSeq = normalizeHostedMailboxSeq(
    input.afterSeq,
    "Hosted mailbox member action frontier afterSeq",
  );
  const row = await prisma.hostedMailboxItem.findFirst({
    orderBy: {
      laneSeq: "asc",
    },
    select: {
      laneSeq: true,
    },
    where: {
      ...buildHostedMailboxLiveItemWhere(input.at),
      kind: "member.action.requested",
      lane: "system",
      laneSeq: {
        gt: afterSeq,
      },
      userId,
    },
  });

  return row ? { laneSeq: row.laneSeq.toString() } : null;
}

export async function readHostedMailboxConsumedSeqByLane(input: {
  lanes?: readonly (HostedMailboxLane | string)[];
  prisma?: HostedMailboxStoreClient;
  userId: string;
}): Promise<HostedMailboxLaneConsumed[]> {
  const prisma = input.prisma ?? getPrisma();
  const userId = requireNonEmptyString(input.userId, "Hosted mailbox userId");
  const lanes = input.lanes ?? HOSTED_MAILBOX_LANES;
  const result: HostedMailboxLaneConsumed[] = [];

  for (const rawLane of lanes) {
    const lane = requireHostedMailboxLane(rawLane);
    const row = await prisma.hostedMailboxLaneCounter.findUnique({
      where: {
        userId_lane: {
          lane,
          userId,
        },
      },
    });
    const consumedSeq = row?.consumedSeq ?? 0n;

    result.push({
      consumedSeq: (await resolveHostedMailboxEffectiveConsumedSeq({
        consumedSeq,
        lane,
        prisma,
        userId,
      })).toString(),
      lane,
    });
  }

  return result;
}

/** System checkpoints advance the lane floor without stamping the item. */
export async function isHostedMailboxItemConsumed(input: {
  item: Pick<HostedMailboxItemRecord, "lane" | "laneSeq" | "userId">;
  prisma?: HostedMailboxStoreClient;
}): Promise<boolean> {
  const [progress] = await readHostedMailboxConsumedSeqByLane({
    lanes: [input.item.lane],
    prisma: input.prisma,
    userId: input.item.userId,
  });
  return BigInt(input.item.laneSeq) <= BigInt(progress.consumedSeq);
}

export async function advanceHostedMailboxConsumedSeqByLane(input: {
  lanes: readonly { consumedSeq: bigint | number | string; lane: HostedMailboxLane | string }[];
  prisma?: HostedMailboxStoreClient;
  userId: string;
}): Promise<HostedMailboxLaneConsumed[]> {
  const prisma = input.prisma ?? getPrisma();
  const userId = requireNonEmptyString(input.userId, "Hosted mailbox userId");
  const result: HostedMailboxLaneConsumed[] = [];

  const seenLanes = new Set<HostedMailboxLane>();

  for (const entry of input.lanes) {
    const lane = requireHostedMailboxLane(entry.lane);
    if (seenLanes.has(lane)) {
      throw new ContractValidationError(`Hosted mailbox lane ${JSON.stringify(lane)} was consumed more than once.`);
    }
    seenLanes.add(lane);
    const requestedSeq = normalizeHostedMailboxSeq(
      entry.consumedSeq,
      "Hosted mailbox consumedSeq",
    );
    const consumedSeq = await advanceHostedMailboxLaneConsumedSeq({
      consumedSeq: requestedSeq,
      lane,
      prisma,
      userId,
    });

    result.push({
      consumedSeq: consumedSeq.toString(),
      lane,
    });
  }

  return result;
}

export async function readHostedMailboxLatestPendingConversationItem(input: {
  afterSeq: bigint | number | string;
  prisma?: HostedMailboxStoreClient;
  userId: string;
}): Promise<HostedMailboxItemRecord | null> {
  const prisma = input.prisma ?? getPrisma();
  const userId = requireNonEmptyString(input.userId, "Hosted mailbox userId");
  const afterSeq = normalizeHostedMailboxSeq(
    input.afterSeq,
    "Hosted mailbox pending conversation afterSeq",
  );
  const row = await prisma.hostedMailboxItem.findFirst({
    orderBy: {
      laneSeq: "desc",
    },
    where: {
      consumedAt: null,
      kind: "conversation.message",
      ...buildHostedMailboxLiveItemWhere(new Date()),
      lane: "conversation",
      laneSeq: {
        gt: afterSeq,
      },
      userId,
    },
  });

  return row ? projectHostedMailboxItem(row) : null;
}

export async function hasHostedMailboxAutomationEngagementSince(input: {
  prisma?: HostedMailboxStoreClient;
  since: Date;
  userId: string;
}): Promise<boolean> {
  const prisma = input.prisma ?? getPrisma();
  const userId = requireNonEmptyString(input.userId, "Hosted mailbox userId");
  // Accepted ingress metadata outlives message content: structural retention
  // covers the engagement window even after a conversation is consumed.
  const row = await prisma.hostedMailboxItem.findFirst({
    select: {
      id: true,
    },
    where: {
      createdAt: {
        gte: input.since,
      },
      OR: [
        { kind: "meal-photo.captured", lane: "system" },
        {
          OR: [
            { dedupeKey: { startsWith: "telegram:update:" } },
            { dedupeKey: { startsWith: "email:" } },
          ],
          kind: "conversation.message",
          lane: "conversation",
        },
      ],
      userId,
    },
  });

  return row !== null;
}

/** Counts a member's recent items from one producer; a retry of `excludeDedupeKey` is not new. */
export async function countRecentHostedMailboxItems(input: {
  dedupeKeyPrefix: string;
  excludeDedupeKey: string;
  kind: HostedExecutionWake["kind"];
  prisma?: HostedMailboxStoreClient;
  since: Date;
  userId: string;
}): Promise<number> {
  return (input.prisma ?? getPrisma()).hostedMailboxItem.count({
    where: {
      createdAt: { gte: input.since },
      dedupeKey: { not: input.excludeDedupeKey, startsWith: input.dedupeKeyPrefix },
      kind: input.kind,
      userId: input.userId,
    },
  });
}

export async function readHostedMailboxItemByDedupeKey(input: {
  dedupeKey: string;
  prisma?: HostedMailboxStoreClient;
  userId: string;
}): Promise<HostedMailboxItemRecord | null> {
  const prisma = input.prisma ?? getPrisma();
  const record = await findHostedMailboxItemByDedupeKeyTx({
    dedupeKey: input.dedupeKey,
    tx: prisma,
    userId: input.userId,
  });

  return record
    ? hydrateHostedMailboxItemTx({
      record,
    })
    : null;
}

export async function readHostedMailboxWakeByDedupeKey(input: {
  dedupeKey: string;
  prisma?: HostedMailboxStoreClient;
  userId: string;
}): Promise<HostedExecutionWake | null> {
  const prisma = input.prisma ?? getPrisma();
  const item = await readHostedMailboxItemByDedupeKey({
    dedupeKey: input.dedupeKey,
    prisma,
    userId: input.userId,
  });
  return readHostedMailboxItemWake(prisma, item);
}

export async function readHostedMailboxSourceConversationPreparation(input: {
  preparedAt?: Date;
  prisma?: HostedMailboxStoreClient;
  sourceMessageLookupKeys: readonly string[];
}): Promise<HostedMailboxSourceConversationPreparation> {
  const sourceMessageLookupKeys = normalizeHostedMailboxSourceMessageLookupKeys(
    input.sourceMessageLookupKeys,
  );
  const preparedAt = input.preparedAt ?? new Date();
  return {
    preparedAt,
    rows: sourceMessageLookupKeys.length === 0
      ? []
      : await readHostedMailboxSourceConversationRows({
          prisma: input.prisma ?? getPrisma(),
          sourceMessageLookupKeys,
        }),
    sourceMessageLookupKeys,
  };
}

export async function prewarmHostedMailboxSourceConversationPreparation(input: {
  preparation: HostedMailboxSourceConversationPreparation;
  prisma?: HostedMailboxStoreClient;
}): Promise<void> {
  const payloadEntries = input.preparation.rows.flatMap((row) => {
    const payload = buildHostedMailboxSourceConversationPayloadEntry({
      availableAt: input.preparation.preparedAt,
      row,
    });
    return payload ? [payload.crypto] : [];
  });

  let firstError: unknown;
  let hasError = false;
  try {
    await prewarmHostedMailboxPayloadStrings({
      entries: payloadEntries,
      prisma: input.prisma,
    });
  } catch (error) {
    firstError = error;
    hasError = true;
  }

  const sourceUserIds = new Set(input.preparation.rows.map((row) => row.userId));
  const appendUserId = input.preparation.rows.length <= 6 && sourceUserIds.size === 1
    ? input.preparation.rows[0]?.userId ?? null
    : null;
  if (appendUserId) {
    try {
      await prewarmHostedMailboxPayloadActiveRoot({
        prisma: input.prisma,
        userId: appendUserId,
      });
    } catch (error) {
      if (!hasError) {
        firstError = error;
        hasError = true;
      }
    }
  }

  if (hasError) {
    throw firstError;
  }
}

export async function readHostedMailboxSourceConversationEntriesTx(input: {
  preparation: HostedMailboxSourceConversationPreparation;
  sourceMessageLookupKeys: readonly string[];
  tx: HostedMailboxMutationTx;
}): Promise<HostedMailboxSourceConversationEntry[]> {
  const sourceMessageLookupKeys = normalizeHostedMailboxSourceMessageLookupKeys(
    input.sourceMessageLookupKeys,
  );
  if (
    !isDeepStrictEqual(
      sourceMessageLookupKeys,
      input.preparation.sourceMessageLookupKeys,
    )
  ) {
    throw new TypeError("Hosted mailbox source preparation does not match its lookup keys.");
  }
  if (sourceMessageLookupKeys.length === 0) {
    return [];
  }

  // Edit planners hold this lock from the lineage read through correction
  // append. Ordinary source-indexed appends do not take it: an edit that races
  // an uncommitted original sees a missing source and uses the bounded provider
  // retry path after the original commits.
  await acquireHostedMailboxSourceMessageLocksTx({
    sourceMessageLookupKeys,
    tx: input.tx,
  });
  const rows = await readHostedMailboxSourceConversationRows({
    prisma: input.tx,
    sourceMessageLookupKeys,
  });
  if (!isDeepStrictEqual(rows, input.preparation.rows)) {
    throw new HostedMailboxSourceConversationPreparationMismatchError();
  }

  const availableAt = new Date();
  const payloads = rows.map((row) =>
    buildHostedMailboxSourceConversationPayloadEntry({ availableAt, row })
  );
  const decrypted = await decryptHostedMailboxPayloadStringsWithPreparedRoots({
    entries: payloads.flatMap((payload) => payload ? [payload.crypto] : []),
  });
  let decryptedIndex = 0;
  return rows.map((row, rowIndex) => {
    const payload = payloads[rowIndex];
    const serialized = payload ? decrypted[decryptedIndex++] ?? null : null;
    if (!serialized) {
      return {
        contentAvailable: false,
        itemId: row.itemId,
        userId: row.userId,
        wake: null,
      };
    }
    const wake = parseHostedExecutionWake(JSON.parse(serialized));
    const conversationWake = wake.kind === "conversation.message"
      ? wake
      : null;
    return {
      contentAvailable: conversationWake !== null,
      itemId: row.itemId,
      userId: row.userId,
      wake: conversationWake,
    };
  });
}

const HOSTED_MAILBOX_SOURCE_CONVERSATION_MAX_ROWS = 7;
const HOSTED_MAILBOX_SOURCE_MESSAGE_MAX_LOOKUP_KEYS = 2;

async function readHostedMailboxSourceConversationRows(input: {
  prisma: HostedMailboxStoreClient;
  sourceMessageLookupKeys: readonly string[];
}): Promise<HostedMailboxSourceConversationPreparationRow[]> {
  return input.prisma.$queryRaw<HostedMailboxSourceConversationPreparationRow[]>(
    Prisma.sql`
      SELECT
        item.id AS "itemId",
        item.user_id AS "userId",
        item.source_message_lookup_key AS "sourceMessageLookupKey",
        item.causal_seq AS "causalSeq",
        item.lane,
        item.lane_seq AS "laneSeq",
        item.dedupe_key AS "dedupeKey",
        item.kind,
        item.occurred_at AS "occurredAt",
        item.payload_schema AS "payloadSchema",
        item.payload_inline_ciphertext AS "payloadInlineCiphertext",
        item.payload_ref AS "payloadRef",
        item.created_at AS "createdAt",
        item.expires_at AS "expiresAt",
        payload.mailbox_item_id AS "sidecarMailboxItemId",
        payload.user_id AS "sidecarUserId",
        payload.payload_ciphertext AS "sidecarPayloadCiphertext",
        payload.payload_schema AS "sidecarPayloadSchema"
      FROM hosted_mailbox_item AS item
      LEFT JOIN hosted_mailbox_payload AS payload
        ON payload.mailbox_item_id = item.id
       AND item.payload_inline_ciphertext IS NULL
       AND (
         item.payload_ref = item.id
         OR item.payload_ref = ${HOSTED_MAILBOX_PAYLOAD_REF_PREFIX} || item.id
       )
      WHERE item.kind = 'conversation.message'
        AND item.source_message_lookup_key IN (${Prisma.join(input.sourceMessageLookupKeys)})
      ORDER BY item.causal_seq ASC NULLS FIRST, item.id ASC
      LIMIT ${HOSTED_MAILBOX_SOURCE_CONVERSATION_MAX_ROWS}
    `,
  );
}

function buildHostedMailboxSourceConversationPayloadEntry(input: {
  availableAt: Date;
  row: HostedMailboxSourceConversationPreparationRow;
}): {
  crypto: HostedMailboxPayloadCryptoMetadata & {
    value: string;
  };
} | null {
  if (isHostedMailboxItemExpired(input.row, input.availableAt)) {
    return null;
  }
  const inlineCiphertext = normalizeNullableString(
    input.row.payloadInlineCiphertext,
  );
  if (inlineCiphertext) {
    return {
      crypto: {
        dedupeKey: input.row.dedupeKey,
        itemId: input.row.itemId,
        kind: input.row.kind,
        lane: input.row.lane,
        laneSeq: input.row.laneSeq,
        occurredAt: input.row.occurredAt.toISOString(),
        payloadSchema: input.row.payloadSchema,
        payloadStorage: "inline",
        userId: input.row.userId,
        value: inlineCiphertext,
      },
    };
  }

  const payloadRef = normalizeNullableString(input.row.payloadRef);
  const sidecarCiphertext = normalizeNullableString(
    input.row.sidecarPayloadCiphertext,
  );
  if (
    !payloadRef
    || resolveHostedMailboxPayloadRef(payloadRef) !== input.row.itemId
    || input.row.sidecarMailboxItemId !== input.row.itemId
    || input.row.sidecarUserId !== input.row.userId
    || !sidecarCiphertext
  ) {
    return null;
  }
  return {
    crypto: {
      dedupeKey: input.row.dedupeKey,
      itemId: input.row.itemId,
      kind: input.row.kind,
      lane: input.row.lane,
      laneSeq: input.row.laneSeq,
      occurredAt: input.row.occurredAt.toISOString(),
      payloadSchema: HOSTED_MAILBOX_PAYLOAD_SCHEMA,
      payloadStorage: "sidecar",
      userId: input.row.userId,
      value: sidecarCiphertext,
    },
  };
}

export async function readHostedMailboxWakeByItemId(input: {
  availableAt?: Date;
  mailboxItemId: string;
  prisma?: HostedMailboxStoreClient;
}): Promise<HostedExecutionWake | null> {
  const prisma = input.prisma ?? getPrisma();
  const item = await readHostedMailboxLiveItemById({
    availableAt: input.availableAt ?? new Date(),
    mailboxItemId: input.mailboxItemId,
    prisma,
  });
  return readHostedMailboxItemWake(prisma, item);
}

async function readHostedMailboxItemWake(
  prisma: HostedMailboxStoreClient,
  item: HostedMailboxItemRecord | null,
): Promise<HostedExecutionWake | null> {
  if (!item) {
    return null;
  }
  const payload = item.payloadRef
    ? await readHostedMailboxPayload({
        item,
        payloadRef: item.payloadRef,
        prisma,
      })
    : null;
  const decoded = await decodeHostedMailboxStoredPayload({
    dedupeKey: item.dedupeKey,
    kind: item.kind,
    lane: item.lane,
    laneSeq: item.laneSeq,
    mailboxItemId: item.id,
    occurredAt: item.occurredAt,
    payloadCiphertext: payload?.payloadCiphertext ?? null,
    payloadInlineCiphertext: item.payloadInlineCiphertext,
    payloadSchema: item.payloadSchema,
    prisma,
    userId: item.userId,
  });
  return decoded ? parseHostedExecutionWake(decoded) : null;
}

export async function readHostedMailboxWakeAfterDedupeLockTx(input: {
  dedupeKey: string;
  tx: HostedMailboxMutationTx;
  userId: string;
}): Promise<HostedExecutionWake | null> {
  await acquireHostedMailboxDedupeAppendLockTx({
    dedupeKey: input.dedupeKey,
    tx: input.tx,
    userId: input.userId,
  });
  return await readHostedMailboxWakeByDedupeKey({
    dedupeKey: input.dedupeKey,
    prisma: input.tx,
    userId: input.userId,
  });
}

export async function readHostedMailboxUserIdsByKind(input: {
  kind: HostedMailboxKind | string;
  prisma?: HostedMailboxStoreClient;
  userIds: readonly string[];
}): Promise<ReadonlySet<string>> {
  const prisma = input.prisma ?? getPrisma();
  const kind = requireHostedMailboxKind(input.kind);
  const userIds = [
    ...new Set(
      input.userIds.map((userId) =>
        requireNonEmptyString(userId, "Hosted mailbox userId")
      ),
    ),
  ];
  if (userIds.length === 0) {
    return new Set();
  }

  const records = await prisma.hostedMailboxItem.groupBy({
    by: ["userId"],
    where: {
      kind,
      userId: { in: userIds },
    },
  });

  return new Set(records.map((record) => record.userId));
}

export async function readHostedMailboxItemCheckpointById(input: {
  mailboxItemId: string;
  prisma?: HostedMailboxStoreClient;
}): Promise<HostedMailboxItemCheckpointRecord | null> {
  const prisma = input.prisma ?? getPrisma();
  const mailboxItemId = requireNonEmptyString(
    input.mailboxItemId,
    "Hosted mailbox item id",
  );

  const record = await prisma.hostedMailboxItem.findUnique({
    select: {
      id: true,
      lane: true,
      laneSeq: true,
      occurredAt: true,
      userId: true,
    },
    where: {
      id: mailboxItemId,
    },
  });

  return record
    ? {
      id: record.id,
      lane: requireHostedMailboxLane(record.lane),
      laneSeq: record.laneSeq.toString(),
      occurredAt: record.occurredAt.toISOString(),
      userId: record.userId,
    }
    : null;
}

export async function readHostedMailboxItemById(input: {
  mailboxItemId: string;
  prisma?: HostedMailboxStoreClient;
}): Promise<HostedMailboxItemRecordWithRetention | null> {
  const prisma = input.prisma ?? getPrisma();
  const mailboxItemId = requireNonEmptyString(
    input.mailboxItemId,
    "Hosted mailbox item id",
  );

  const record = await prisma.hostedMailboxItem.findUnique({
    where: {
      id: mailboxItemId,
    },
  });

  return record
    ? {
        ...projectHostedMailboxItem(record),
        contentRetiredAt: record.contentRetiredAt?.toISOString() ?? null,
      }
    : null;
}

export async function readHostedMailboxLiveItemById(input: {
  availableAt: Date;
  mailboxItemId: string;
  prisma?: HostedMailboxStoreClient;
}): Promise<HostedMailboxItemRecord | null> {
  const prisma = input.prisma ?? getPrisma();
  const mailboxItemId = requireNonEmptyString(
    input.mailboxItemId,
    "Hosted live mailbox item id",
  );
  const record = await prisma.hostedMailboxItem.findFirst({
    where: {
      id: mailboxItemId,
      ...buildHostedMailboxLiveItemWhere(input.availableAt),
    },
  });

  return record
    ? projectHostedMailboxItem(record, {
        payloadAvailabilityAt: input.availableAt,
      })
    : null;
}

export async function readHostedMailboxPreviousLiveConversationWake(input: {
  availableAt: Date;
  excludeEventId: string;
  prisma?: HostedMailboxStoreClient;
  userId: string;
}): Promise<HostedExecutionWake | null> {
  const prisma = input.prisma ?? getPrisma();
  // Conversation appends use the event ID as their unique per-member dedupe
  // key. Skip only that replay, never an intervening message on another chat.
  const record = await prisma.hostedMailboxItem.findFirst({
    orderBy: { laneSeq: "desc" },
    where: {
      ...buildHostedMailboxLiveItemWhere(input.availableAt),
      dedupeKey: { not: requireNonEmptyString(input.excludeEventId, "Hosted mailbox event id") },
      kind: "conversation.message",
      lane: "conversation",
      userId: requireNonEmptyString(input.userId, "Hosted mailbox userId"),
    },
  });
  return readHostedMailboxItemWake(prisma, record
    ? projectHostedMailboxItem(record, { payloadAvailabilityAt: input.availableAt })
    : null);
}

export async function fetchHostedMailboxPayload(input: {
  item: HostedMailboxItemRecord | null;
  payloadRef?: string | null;
  prisma?: HostedMailboxStoreClient;
}): Promise<HostedMailboxPayloadFetchResponse> {
  const payloadResult = await readHostedMailboxPayloadAvailability(input);

  return {
    fetchedAt: new Date().toISOString(),
    payload: payloadResult.payload,
    unavailable: payloadResult.payload
      ? null
      : {
        code: payloadResult.unavailableCode,
        retryable: payloadResult.retryable,
      },
  };
}

export async function readHostedMailboxPayload(input: {
  item: HostedMailboxItemRecord;
  payloadRef?: string | null;
  prisma?: HostedMailboxStoreClient;
}): Promise<HostedMailboxPayloadRecord | null> {
  return (await readHostedMailboxPayloadAvailability(input)).payload;
}

async function readHostedMailboxPayloadAvailability(input: {
  item: HostedMailboxItemRecord | null;
  payloadRef?: string | null;
  prisma?: HostedMailboxStoreClient;
}): Promise<{
  payload: HostedMailboxPayloadRecord | null;
  retryable: boolean;
  unavailableCode: "expired" | "not_found";
}> {
  const item = input.item;
  const payloadRef = normalizeNullableString(input.payloadRef);
  if (!item || (payloadRef && resolveHostedMailboxPayloadRef(payloadRef) !== item.id)) {
    return {
      payload: null,
      retryable: false,
      unavailableCode: "not_found",
    };
  }

  const fetchedAt = new Date();
  if (isHostedMailboxItemExpired({
    createdAt: new Date(item.createdAt),
    expiresAt: item.expiresAt ? new Date(item.expiresAt) : null,
  }, fetchedAt)) {
    return {
      payload: null,
      retryable: false,
      unavailableCode: "expired",
    };
  }

  const prisma = input.prisma ?? getPrisma();
  const row = await prisma.hostedMailboxPayload.findFirst({
    where: {
      mailboxItem: buildHostedMailboxLiveItemWhere(fetchedAt),
      mailboxItemId: item.id,
      userId: item.userId,
    },
  });

  return {
    payload: row ? projectHostedMailboxPayload(row) : null,
    retryable: row === null,
    unavailableCode: "not_found",
  };
}

export async function findHostedMailboxItemByDedupeKeyTx(input: {
  dedupeKey: string;
  tx: HostedMailboxStoreClient;
  userId: string;
}): Promise<HostedMailboxItemRow | null> {
  const dedupeKey = normalizeNullableString(input.dedupeKey);

  if (!dedupeKey) {
    return null;
  }

  return input.tx.hostedMailboxItem.findUnique({
    where: {
      userId_dedupeKey: {
        dedupeKey,
        userId: input.userId,
      },
    },
  });
}

export interface HostedMailboxConversationInputAuthority {
  causalSeq: string;
  occurredAt: string;
}

export type HostedMailboxSubscriptionActionClaimResult =
  | "claimed"
  | "conflict"
  | "replayed";

export async function claimHostedMailboxConversationSubscriptionAction(input: {
  action: HostedRuntimeSubscriptionAction;
  actionClaim?: string;
  assistantInputId: string;
  memberId: string;
  prisma?: HostedMailboxStoreClient;
}): Promise<HostedMailboxSubscriptionActionClaimResult | null> {
  const prisma = input.prisma ?? getPrisma();

  if (isHostedMailboxRootClient(prisma)) {
    return prisma.$transaction((tx) =>
      claimHostedMailboxConversationSubscriptionActionTx({
        ...input,
        tx,
      })
    );
  }

  return claimHostedMailboxConversationSubscriptionActionTx({
    ...input,
    tx: prisma,
  });
}

async function claimHostedMailboxConversationSubscriptionActionTx(input: {
  action: HostedRuntimeSubscriptionAction;
  actionClaim?: string;
  assistantInputId: string;
  memberId: string;
  tx: HostedMailboxMutationTx;
}): Promise<HostedMailboxSubscriptionActionClaimResult | null> {
  const assistantInputId = normalizeNullableString(input.assistantInputId);
  const memberId = normalizeNullableString(input.memberId);
  const actionClaim = normalizeNullableString(
    input.actionClaim ?? input.action,
  );
  const assistantInputLookupKeys = assistantInputId
    ? createHostedAssistantInputLookupKeyReadCandidates(assistantInputId)
    : [];

  if (
    assistantInputLookupKeys.length === 0
    || !memberId
    || !actionClaim
    || actionClaim.length > 512
  ) {
    return null;
  }

  const now = new Date();
  const authorityWhere = {
    assistantInputLookupKey: {
      in: assistantInputLookupKeys,
    },
    causalSeq: {
      not: null,
    },
    kind: "conversation.message",
    lane: "conversation",
    ...buildHostedMailboxLiveItemWhere(now),
    userId: memberId,
  } as const;
  const rows = await input.tx.hostedMailboxItem.findMany({
    select: {
      id: true,
      subscriptionActionClaim: true,
    },
    take: 2,
    where: authorityWhere,
  });

  const row = rows[0];
  if (!row || rows.length !== 1) {
    return null;
  }
  if (row.subscriptionActionClaim === actionClaim) {
    return "replayed";
  }
  if (row.subscriptionActionClaim !== null) {
    return "conflict";
  }

  const claimed = await input.tx.hostedMailboxItem.updateMany({
    data: {
      subscriptionActionClaim: actionClaim,
    },
    where: {
      ...authorityWhere,
      id: row.id,
      subscriptionActionClaim: null,
    },
  });
  if (claimed.count === 1) {
    return "claimed";
  }

  const raced = await input.tx.hostedMailboxItem.findFirst({
    select: {
      subscriptionActionClaim: true,
    },
    where: {
      ...authorityWhere,
      id: row.id,
    },
  });
  if (raced?.subscriptionActionClaim === actionClaim) {
    return "replayed";
  }
  return raced?.subscriptionActionClaim ? "conflict" : null;
}

export async function readHostedMailboxConversationInputAuthorityByAssistantInputIdTx(input: {
  assistantInputId: string;
  memberId: string;
  prisma: HostedMailboxStoreClient;
}): Promise<HostedMailboxConversationInputAuthority | null> {
  const assistantInputId = normalizeNullableString(input.assistantInputId);
  const memberId = normalizeNullableString(input.memberId);
  const assistantInputLookupKeys = assistantInputId
    ? createHostedAssistantInputLookupKeyReadCandidates(assistantInputId)
    : [];

  if (assistantInputLookupKeys.length === 0 || !memberId) {
    return null;
  }

  const rows = await input.prisma.hostedMailboxItem.findMany({
    select: {
      causalSeq: true,
      occurredAt: true,
    },
    take: 2,
    where: {
      assistantInputLookupKey: {
        in: assistantInputLookupKeys,
      },
      causalSeq: {
        not: null,
      },
      kind: "conversation.message",
      lane: "conversation",
      ...buildHostedMailboxLiveItemWhere(new Date()),
      userId: memberId,
    },
  });

  const causalSeq = rows[0]?.causalSeq;
  const occurredAt = rows[0]?.occurredAt;
  if (
    rows.length !== 1
    || causalSeq === undefined
    || causalSeq === null
    || occurredAt === undefined
  ) {
    return null;
  }

  return {
    causalSeq: causalSeq.toString(),
    occurredAt: occurredAt.toISOString(),
  };
}

export async function readHostedMailboxConversationWakeByAssistantInputId(input: {
  assistantInputId: string;
  availableAt?: Date;
  memberId: string;
  prisma?: HostedMailboxStoreClient;
}): Promise<HostedExecutionConversationMessageWake | null> {
  const prisma = input.prisma ?? getPrisma();
  const assistantInputId = normalizeNullableString(input.assistantInputId);
  const memberId = normalizeNullableString(input.memberId);
  const assistantInputLookupKeys = assistantInputId
    ? createHostedAssistantInputLookupKeyReadCandidates(assistantInputId)
    : [];
  const availableAt = input.availableAt ?? new Date();

  if (assistantInputLookupKeys.length === 0 || !memberId) {
    return null;
  }

  const rows = await prisma.hostedMailboxItem.findMany({
    select: {
      id: true, userId: true, lane: true, laneSeq: true, dedupeKey: true, kind: true,
      occurredAt: true, payloadSchema: true, payloadInlineCiphertext: true, payloadRef: true,
      payloadBytes: true, consumedAt: true, expiresAt: true, createdAt: true, updatedAt: true,
    },
    take: 2,
    where: {
      assistantInputLookupKey: { in: assistantInputLookupKeys },
      kind: "conversation.message",
      lane: "conversation",
      ...buildHostedMailboxLiveItemWhere(availableAt),
      userId: memberId,
    },
  });
  if (rows.length !== 1 || !rows[0]) {
    return null;
  }

  const wake = await readHostedMailboxItemWake(prisma, projectHostedMailboxItem(rows[0], {
    payloadAvailabilityAt: availableAt,
  }));
  return wake?.kind === "conversation.message" ? wake : null;
}

async function allocateHostedMailboxSequencesTx(input: {
  lane: HostedMailboxLane;
  tx: HostedMailboxMutationTx;
  userId: string;
}): Promise<{ causalSeq: bigint; laneSeq: bigint }> {
  // Consume each preceding result to enforce lock -> causal -> lane ordering.
  // ON CONFLICT updates the latest counter even if the lock waits past our snapshot.
  const rows = await input.tx.$queryRaw<Array<{ causalSeq: bigint; laneSeq: bigint }>>`
    WITH causal_lock AS MATERIALIZED (
      SELECT pg_advisory_xact_lock(hashtext(${input.userId}), hashtext('mailbox-causal-seq'))
    ), causal AS (
      INSERT INTO hosted_mailbox_lane_counter (user_id, lane, next_seq, updated_at)
      SELECT ${input.userId}, 'causal', 2, NOW() FROM causal_lock
      ON CONFLICT (user_id, lane)
      DO UPDATE SET next_seq = hosted_mailbox_lane_counter.next_seq + 1,
                    updated_at = NOW()
      RETURNING user_id, next_seq - 1 AS seq
    ), lane AS (
      INSERT INTO hosted_mailbox_lane_counter (user_id, lane, next_seq, updated_at)
      SELECT user_id, ${input.lane}, 2, NOW() FROM causal
      ON CONFLICT (user_id, lane)
      DO UPDATE SET next_seq = hosted_mailbox_lane_counter.next_seq + 1,
                    updated_at = NOW()
      RETURNING next_seq - 1 AS seq
    )
    SELECT causal.seq AS "causalSeq", lane.seq AS "laneSeq" FROM causal CROSS JOIN lane
  `;

  if (rows.length !== 1) {
    throw new Error("Hosted mailbox sequence allocation failed.");
  }

  return rows[0];
}

export async function acquireHostedMailboxCausalAppendLockTx(input: {
  tx: HostedMailboxMutationTx;
  userId: string;
}): Promise<void> {
  await input.tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtext(${input.userId}), hashtext('mailbox-causal-seq'))
  `;
}

async function acquireHostedMailboxDedupeAppendLockTx(input: {
  dedupeKey: string;
  tx: HostedMailboxMutationTx;
  userId: string;
}): Promise<void> {
  await input.tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtext(${input.userId}), hashtext(${input.dedupeKey}))
  `;
}

/**
 * Serializes direct Telegram admission across mutable member bindings, then
 * reads retained owners by metadata only. `(user_id, dedupe_key)` is unique, so
 * two rows prove two owners. The literal LIKE selects the partial index.
 */
export async function lockAndReadHostedTelegramUpdateOwnerIdsTx(input: {
  eventId: string;
  tx: HostedMailboxMutationTx;
}): Promise<string[]> {
  await input.tx.$executeRaw`
    SELECT pg_advisory_xact_lock(
      hashtext('mailbox-telegram-update'),
      hashtext(${input.eventId})
    )
  `;
  const rows = await input.tx.$queryRaw<Array<{ user_id: string }>>`
    SELECT "user_id" FROM "hosted_mailbox_item"
    WHERE "dedupe_key" = ${input.eventId}
      AND "dedupe_key" LIKE 'telegram:update:%'
    LIMIT 2
  `;
  return rows.map((row) => row.user_id);
}

export async function acquireHostedMailboxSourceMessageLocksTx(input: {
  sourceMessageLookupKeys: readonly string[];
  tx: HostedMailboxMutationTx;
}): Promise<void> {
  const sourceMessageLookupKeys = normalizeHostedMailboxSourceMessageLookupKeys(
    input.sourceMessageLookupKeys,
  );
  for (const sourceMessageLookupKey of sourceMessageLookupKeys) {
    await input.tx.$executeRaw`
      SELECT pg_advisory_xact_lock(
        hashtext('mailbox-source-message'),
        hashtext(${sourceMessageLookupKey})
      )
    `;
  }
}

function normalizeHostedMailboxSourceMessageLookupKeys(
  values: readonly string[],
): string[] {
  const normalized = [...new Set(values.map((value) =>
    requireNonEmptyString(value, "Hosted mailbox sourceMessageLookupKey")
  ))].sort();
  if (normalized.length > HOSTED_MAILBOX_SOURCE_MESSAGE_MAX_LOOKUP_KEYS) {
    throw new TypeError(
      `Hosted mailbox source lookup accepts at most ${HOSTED_MAILBOX_SOURCE_MESSAGE_MAX_LOOKUP_KEYS} privacy versions.`,
    );
  }
  return normalized;
}

function recordHostedMailboxDedupeConflictLog(input: {
  dedupeConflict: boolean;
  existing: HostedMailboxItemRow;
  kind: HostedMailboxKind;
  lane: HostedMailboxLane;
  payloadBytes: number;
  payloadHash: string | null;
  payloadSchema: string;
}): void {
  if (!input.dedupeConflict) {
    return;
  }

  // The mailbox row is already the durable append authority. Keep only this
  // rare mismatch in platform logs, with content-free metadata, so optional
  // diagnostics cannot add work to or abort the canonical transaction.
  console.warn(
    "Hosted mailbox dedupe conflict.",
    summarizeHostedMailboxDedupeConflictForLog(input),
  );
}

function summarizeHostedMailboxDedupeConflictForLog(input: {
  existing: HostedMailboxItemRow;
  kind: HostedMailboxKind;
  lane: HostedMailboxLane;
  payloadBytes: number;
  payloadHash: string | null;
  payloadSchema: string;
}) {
  return {
    component: "mailbox",
    eventCode: "mailbox.dedupe_conflict",
    existingBytes: input.existing.payloadBytes ?? null,
    existingHasHash: input.existing.payloadHash != null,
    existingKind: input.existing.kind,
    existingLane: input.existing.lane,
    existingSchema: input.existing.payloadSchema,
    requestedBytes: input.payloadBytes,
    requestedHasHash: input.payloadHash != null,
    requestedKind: input.kind,
    requestedLane: input.lane,
    requestedSchema: input.payloadSchema,
  };
}

export async function hydrateHostedMailboxItemTx(input: {
  record: HostedMailboxItemRow;
}): Promise<HostedMailboxItemRecord> {
  return projectHostedMailboxItem(input.record);
}

export function projectHostedMailboxPayload(
  record: HostedMailboxPayloadRow,
): HostedMailboxPayloadRecord {
  return {
    createdAt: record.createdAt.toISOString(),
    mailboxItemId: record.mailboxItemId,
    payloadCiphertext: record.payloadCiphertext,
    payloadSchema: record.payloadSchema,
    userId: record.userId,
  };
}

interface HostedMailboxStoredPayloadDecodeEntry {
  dedupeKey: string;
  kind: string;
  lane: string;
  laneSeq: bigint | number | string;
  mailboxItemId: string;
  occurredAt: string;
  payloadCiphertext?: string | null;
  payloadInlineCiphertext?: string | null;
  payloadSchema?: string | null;
  userId: string;
}

export async function decodeHostedMailboxStoredPayload(
  input: HostedMailboxStoredPayloadDecodeEntry & {
    prisma?: HostedMailboxStoreClient;
  },
): Promise<unknown | null> {
  const encrypted = buildHostedMailboxStoredPayloadDecryptEntry(input);
  if (!encrypted) {
    return null;
  }
  const serialized = await decryptHostedMailboxPayloadString({
    ...encrypted,
    prisma: input.prisma,
  });
  return serialized ? JSON.parse(serialized) : null;
}

export async function decodeHostedMailboxStoredPayloads(input: {
  entries: readonly HostedMailboxStoredPayloadDecodeEntry[];
  prisma?: HostedMailboxStoreClient;
}): Promise<Array<unknown | null>> {
  const encrypted = input.entries.map(buildHostedMailboxStoredPayloadDecryptEntry);
  const serialized = await decryptHostedMailboxPayloadStrings({
    entries: encrypted.flatMap((entry) => entry ? [entry] : []),
    prisma: input.prisma,
  });
  let serializedIndex = 0;
  return encrypted.map((entry) => {
    if (!entry) {
      return null;
    }
    const value = serialized[serializedIndex++] ?? null;
    return value ? JSON.parse(value) : null;
  });
}

function buildHostedMailboxStoredPayloadDecryptEntry(
  input: HostedMailboxStoredPayloadDecodeEntry,
): (HostedMailboxPayloadCryptoMetadata & { value: string }) | null {
  const inlineCiphertext = normalizeNullableString(input.payloadInlineCiphertext);
  const refCiphertext = normalizeNullableString(input.payloadCiphertext);
  const payloadSchema = normalizeNullableString(input.payloadSchema)
    ?? HOSTED_MAILBOX_ITEM_PAYLOAD_SCHEMA;
  if (inlineCiphertext) {
    return {
      dedupeKey: input.dedupeKey,
      itemId: input.mailboxItemId,
      kind: input.kind,
      lane: input.lane,
      laneSeq: input.laneSeq,
      occurredAt: input.occurredAt,
      payloadSchema,
      payloadStorage: "inline",
      userId: input.userId,
      value: inlineCiphertext,
    };
  }

  return refCiphertext
    ? {
        dedupeKey: input.dedupeKey,
        itemId: input.mailboxItemId,
        kind: input.kind,
        lane: input.lane,
        laneSeq: input.laneSeq,
        occurredAt: input.occurredAt,
        payloadSchema: HOSTED_MAILBOX_PAYLOAD_SCHEMA,
        payloadStorage: "sidecar",
        userId: input.userId,
        value: refCiphertext,
      }
    : null;
}

export function resolveHostedMailboxLaneForKind(kind: string): HostedMailboxLane {
  return kind === "conversation.message" ? "conversation" : "system";
}

interface HostedMailboxStoredPayloadMetadata {
  payloadBytes: number;
  payloadHash: string;
  serialized: string;
}

type HostedMailboxEncryptedPayloadStorage =
  | {
    payloadCiphertext: null;
    payloadInlineCiphertext: string;
    payloadRef: null;
    storage: "inline";
  }
  | {
    payloadCiphertext: string;
    payloadInlineCiphertext: null;
    payloadRef: string;
    storage: "ref";
  };

// Keep active conversation messages stageable from the mailbox item itself.
// Sidecar payloads remain available for unusually large system/background work,
// but normal Linq/Telegram/email conversation wakes should not depend on a second fetch.
const HOSTED_MAILBOX_MAX_INLINE_PAYLOAD_BYTES = 128 * 1024;
const HOSTED_MAILBOX_PAYLOAD_REF_PREFIX = "hosted-mailbox-payload:";

function serializeHostedMailboxPayload(value: unknown): Pick<HostedMailboxStoredPayloadMetadata, "serialized"> {
  const serialized = JSON.stringify(value);

  if (typeof serialized !== "string" || serialized.length === 0) {
    throw new TypeError("Hosted mailbox payload must serialize to a non-empty JSON string.");
  }

  return {
    serialized,
  };
}

function deriveHostedMailboxStoredPayloadMetadata(input: {
  payloadSerializedJson: string;
  userId: string;
}): HostedMailboxStoredPayloadMetadata {
  const serialized = requireHostedMailboxSerializedPayload(input.payloadSerializedJson);
  const payloadBytes = Buffer.byteLength(serialized, "utf8");
  const payloadHash = hashHostedMailboxStoredPayload({
    serialized,
    userId: input.userId,
  });

  return {
    payloadBytes,
    payloadHash,
    serialized,
  };
}

function normalizeHostedMailboxAppendInput(
  input: AppendHostedMailboxItemBaseInput,
): NormalizedHostedMailboxAppendInput {
  const userId = requireNonEmptyString(input.userId, "Hosted mailbox userId");
  const lane = requireHostedMailboxLane(input.lane);
  const dedupeKey = requireNonEmptyString(
    input.dedupeKey,
    "Hosted mailbox dedupeKey",
  );
  const kind = requireHostedMailboxWritableKind(input.kind);
  const occurredAt = new Date(
    parseInput(input.occurredAt, () => requireDate(input.occurredAt, "Hosted mailbox occurredAt")).getTime(),
  );
  const expiresAt = input.expiresAt === undefined || input.expiresAt === null
    ? null
    : new Date(
        requireDate(input.expiresAt, "Hosted mailbox expiresAt").getTime(),
      );
  const payloadSchema = normalizeNullableString(input.payloadSchema)
    ?? HOSTED_MAILBOX_ITEM_PAYLOAD_SCHEMA;
  const payloadMetadata = deriveHostedMailboxStoredPayloadMetadata({
    payloadSerializedJson: input.payloadSerializedJson,
    userId,
  });

  return {
    dedupeKey,
    expiresAt,
    kind,
    lane,
    occurredAt,
    payloadBytes: payloadMetadata.payloadBytes,
    payloadHash: payloadMetadata.payloadHash,
    payloadSchema,
    serialized: payloadMetadata.serialized,
    userId,
  };
}

async function encryptHostedMailboxPayloadStorage(input: {
  dedupeKey: string;
  encryption: HostedMailboxPayloadEncryptionOwner;
  itemId: string;
  kind: HostedMailboxKind;
  lane: HostedMailboxLane;
  laneSeq?: bigint;
  occurredAt: Date;
  payloadBytes: number;
  payloadSchema: string;
  serialized: string;
  userId: string;
}): Promise<HostedMailboxEncryptedPayloadStorage> {
  const payloadStorage: HostedMailboxPayloadStorage = input.payloadBytes <= HOSTED_MAILBOX_MAX_INLINE_PAYLOAD_BYTES
    ? "inline"
    : "sidecar";
  const aadPayloadSchema = payloadStorage === "inline"
    ? input.payloadSchema
    : HOSTED_MAILBOX_PAYLOAD_SCHEMA;
  const encryptionInput = {
    dedupeKey: input.dedupeKey,
    itemId: input.itemId,
    kind: input.kind,
    lane: input.lane,
    occurredAt: input.occurredAt.toISOString(),
    payloadSchema: aadPayloadSchema,
    payloadStorage,
    userId: input.userId,
    value: input.serialized,
  };
  const ciphertext = input.laneSeq === undefined
    ? await encryptPreparedHostedMailboxPayloadString(encryptionInput)
    : input.encryption.mode === "prepared-root-local-only"
    ? await encryptHostedMailboxPayloadStringFromPreparedRoot({
        ...encryptionInput,
        laneSeq: input.laneSeq,
        preparedRoot: input.encryption.root,
        preparedRootKeyId: input.encryption.rootKeyId,
      })
    : await encryptHostedMailboxPayloadString({
        ...encryptionInput,
        laneSeq: input.laneSeq,
        prisma: input.encryption.prisma,
      });

  if (!ciphertext) {
    throw new TypeError("Hosted mailbox payload encryption returned an empty ciphertext.");
  }

  return payloadStorage === "inline"
    ? {
      payloadCiphertext: null,
      payloadInlineCiphertext: ciphertext,
      payloadRef: null,
      storage: "inline",
    }
    : {
      payloadCiphertext: ciphertext,
      payloadInlineCiphertext: null,
      payloadRef: `${HOSTED_MAILBOX_PAYLOAD_REF_PREFIX}${input.itemId}`,
      storage: "ref",
    };
}

function requireHostedMailboxSerializedPayload(value: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError("Hosted mailbox item requires serialized payload JSON for encrypted append.");
  }

  return value;
}

function hasHostedMailboxDedupeConflict(input: {
  existing: Pick<HostedMailboxItemRow, "kind" | "lane" | "payloadBytes" | "payloadHash" | "payloadSchema">;
  kind: string;
  lane: string;
  payloadBytes: number;
  payloadHash?: string | null;
  payloadSchema: string;
}): boolean {
  return (
    input.existing.kind !== input.kind
    || input.existing.lane !== input.lane
    || input.existing.payloadBytes !== input.payloadBytes
    || normalizeNullableString(input.existing.payloadHash) !== normalizeNullableString(input.payloadHash)
    || input.existing.payloadSchema !== input.payloadSchema
  );
}

async function classifyHostedMailboxDuplicateTx(input: {
  acceptRuntimeOwnedRetiredDuplicate: boolean;
  existing: HostedMailboxItemRow;
  normalized: NormalizedHostedMailboxAppendInput;
  tx: HostedMailboxMutationTx;
}): Promise<{
  dedupeConflict: boolean;
  runtimeOwnedRetiredDuplicate: boolean;
}> {
  const exactDedupeConflict = hasHostedMailboxDedupeConflict({
    existing: input.existing,
    kind: input.normalized.kind,
    lane: input.normalized.lane,
    payloadBytes: input.normalized.payloadBytes,
    payloadHash: input.normalized.payloadHash,
    payloadSchema: input.normalized.payloadSchema,
  });
  const runtimeOwnedRetiredDuplicate = exactDedupeConflict
    && input.acceptRuntimeOwnedRetiredDuplicate
    && await hasHostedMailboxRuntimeImportedRetiredDuplicateTx(input);

  return {
    dedupeConflict: exactDedupeConflict && !runtimeOwnedRetiredDuplicate,
    runtimeOwnedRetiredDuplicate,
  };
}

function isHostedScheduledDeviceSyncWakeV3(
  envelope: HostedExecutionDeviceSyncWake,
): boolean {
  const connectionId = normalizeNullableString(envelope.connectionId);
  const expectedConnectedAt = normalizeNullableString(
    envelope.expectedConnectedAt,
  );
  const nextReconcileAt = normalizeNullableString(
    envelope.hint?.nextReconcileAt,
  );
  const provider = normalizeNullableString(envelope.provider);
  const hintKeys = envelope.hint === null || envelope.hint === undefined
    ? []
    : Object.keys(envelope.hint).sort();

  if (
    !connectionId
    || !expectedConnectedAt
    || !nextReconcileAt
    || !provider
    || envelope.reason !== "reconcile_due"
    || envelope.occurredAt !== nextReconcileAt
    || envelope.hint?.occurredAt !== nextReconcileAt
    || hintKeys.length !== 2
    || hintKeys[0] !== "nextReconcileAt"
    || hintKeys[1] !== "occurredAt"
  ) {
    return false;
  }

  return envelope.eventId === [
    "device-sync",
    "scheduled-reconcile",
    "v3",
    connectionId,
    expectedConnectedAt,
    nextReconcileAt,
  ].join(":");
}

async function hasHostedMailboxRuntimeImportedRetiredDuplicateTx(input: {
  existing: HostedMailboxItemRow;
  normalized: NormalizedHostedMailboxAppendInput;
  tx: HostedMailboxMutationTx;
}): Promise<boolean> {
  const rows = await input.tx.$queryRaw<Array<{ accepted: boolean }>>`
    SELECT EXISTS (
      SELECT 1
      FROM "hosted_mailbox_item" AS item
      JOIN "hosted_workspace" AS workspace
        ON workspace."user_id" = item."user_id"
      JOIN "hosted_mailbox_lane_counter" AS lane_counter
        ON lane_counter."user_id" = item."user_id"
        AND lane_counter."lane" = item."lane"
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN jsonb_typeof(
            workspace."redacted_status_json"
              -> 'hostedMailboxSystemImportedSeq'
          ) = 'string'
            AND (
              workspace."redacted_status_json"
                ->> 'hostedMailboxSystemImportedSeq'
            ) ~ '^(0|[1-9][0-9]{0,18})$'
            AND (
              length(
                workspace."redacted_status_json"
                  ->> 'hostedMailboxSystemImportedSeq'
              ) < 19
              OR (
                workspace."redacted_status_json"
                  ->> 'hostedMailboxSystemImportedSeq'
              ) <= '9223372036854775807'
            )
            THEN (
              workspace."redacted_status_json"
                ->> 'hostedMailboxSystemImportedSeq'
            )::bigint
          ELSE NULL
        END AS system_imported_seq
      ) AS runtime_progress
      WHERE item."id" = ${input.existing.id}
        AND item."user_id" = ${input.normalized.userId}
        AND item."dedupe_key" = ${input.normalized.dedupeKey}
        AND item."kind" = ${input.normalized.kind}
        AND item."lane" = ${input.normalized.lane}
        AND item."occurred_at" = ${input.normalized.occurredAt}
        AND item."payload_schema" = ${input.normalized.payloadSchema}
        AND item."expires_at" IS NOT DISTINCT FROM ${input.normalized.expiresAt}
        AND item."assistant_input_lookup_key" IS NULL
        AND item."source_message_lookup_key" IS NULL
        AND item."payload_inline_ciphertext" IS NULL
        AND item."payload_ref" IS NULL
        AND item."payload_bytes" IS NULL
        AND item."payload_hash" IS NULL
        AND item."content_retired_at" IS NOT NULL
        AND item."retention_disposition" IS NULL
        AND (
          (
            item."lane_seq" = lane_counter."consumed_seq" + 1::bigint
            AND workspace."redacted_status_json"
              -> 'hostedMailboxSystemFirstPendingSeq'
              = to_jsonb(item."lane_seq"::text)
          )
          OR (
            jsonb_typeof(
              workspace."redacted_status_json"
                -> 'hostedMailboxSystemDeviceSyncContinuationSeqs'
            ) = 'array'
            AND (
              workspace."redacted_status_json"
                -> 'hostedMailboxSystemDeviceSyncContinuationSeqs'
            ) ? item."lane_seq"::text
          )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM "hosted_mailbox_payload" AS payload
          WHERE payload."mailbox_item_id" = item."id"
        )
        AND runtime_progress.system_imported_seq >= item."lane_seq"
        AND runtime_progress.system_imported_seq
          <= lane_counter."next_seq" - 1::bigint
    ) AS accepted
  `;

  return rows[0]?.accepted === true;
}

export function resolveHostedMailboxPayloadRef(payloadRef: string): string {
  return payloadRef.startsWith(HOSTED_MAILBOX_PAYLOAD_REF_PREFIX)
    ? payloadRef.slice(HOSTED_MAILBOX_PAYLOAD_REF_PREFIX.length)
    : payloadRef;
}

async function resolveHostedMailboxEffectiveConsumedSeq(input: {
  consumedSeq: bigint;
  lane: HostedMailboxLane;
  prisma: HostedMailboxStoreClient;
  userId: string;
}): Promise<bigint> {
  const now = new Date();
  const oldestRetained = await input.prisma.hostedMailboxItem.findFirst({
    select: { laneSeq: true },
    orderBy: {
      laneSeq: "asc",
    },
    where: {
      ...buildHostedMailboxLiveItemWhere(now),
      lane: input.lane,
      userId: input.userId,
    },
  });

  if (!oldestRetained || oldestRetained.laneSeq === 0n) {
    return input.consumedSeq;
  }

  const retainedFloor = oldestRetained.laneSeq - 1n;
  return input.consumedSeq > retainedFloor ? input.consumedSeq : retainedFloor;
}

export function buildHostedMailboxLiveItemWhere(at: Date): {
  createdAt: { gt: Date };
  OR: [{ expiresAt: null }, { expiresAt: { gt: Date } }];
} {
  return {
    createdAt: {
      gt: new Date(at.getTime() - HOSTED_MAILBOX_RETENTION_MS),
    },
    OR: [
      {
        expiresAt: null,
      },
      {
        expiresAt: {
          gt: at,
        },
      },
    ],
  };
}

function requireHostedMailboxWritableKind(value: string): HostedMailboxKind {
  const kind = requireHostedMailboxKind(value);

  if (isHostedRetiredMailboxKind(kind)) {
    throw new ContractValidationError("Hosted mailbox retired kinds are read-only.");
  }

  return kind;
}

function requireHostedMailboxItemId(value: string): string {
  const itemId = requireNonEmptyString(value, "Hosted mailbox item id");
  if (itemId.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(itemId)) {
    throw new ContractValidationError("Hosted mailbox item id is invalid.");
  }
  return itemId;
}

function requireDate(value: Date | string, label: string): Date {
  const date = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw new ContractValidationError(`${label} must be a valid ISO-8601 timestamp.`);
  }

  return date;
}

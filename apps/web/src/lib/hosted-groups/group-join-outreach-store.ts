import { ContractValidationError } from "@murphai/contracts/validation-error";
import "server-only";

import { Prisma } from "@prisma/client";

import { sha256Hex } from "../primitives";
import {
  createHostedLinqChatLookupKeyReadCandidates,
  createHostedLinqMessageLookupKeyReadCandidates,
  createHostedPhoneLookupKey,
  createHostedPhoneLookupKeyReadCandidates,
} from "../hosted-onboarding/contact-privacy";
import {
  markHostedLinqDeliverySkippedTx,
} from "../hosted-onboarding/linq-delivery-store";
import { normalizePhoneNumber } from "../hosted-onboarding/phone";
import { generateHostedGroupJoinOutreachId } from "../hosted-onboarding/shared";
import {
  decryptHostedGroupJoinOutreachPhoneNumber,
  encryptHostedGroupJoinOutreachPhoneNumber,
} from "./group-join-outreach-phone-codec";

type HostedGroupJoinOutreachDrainLockClient =
  Pick<Prisma.TransactionClient, "$executeRaw">;
type HostedGroupJoinOutreachReplyAuthorityClient =
  Pick<
    Prisma.TransactionClient,
    | "$executeRaw"
    | "hostedGroupJoinOutreach"
    | "hostedGroupMember"
    | "hostedLinqDelivery"
  >;

const HOSTED_GROUP_JOIN_OUTREACH_REACTION_REMOVED_REASON = "reaction_removed";
export const HOSTED_GROUP_JOIN_OUTREACH_DELIVERY_SOURCE =
  "hosted_group_join_outreach";
export const HOSTED_GROUP_JOIN_OUTREACH_TEMPLATE = "group_join_outreach";
const HOSTED_GROUP_JOIN_OUTREACH_IDEMPOTENCY_PREFIX = "group-join-outreach:";
const HOSTED_GROUP_JOIN_SIGNUP_DELIVERY_LIVE_STATUSES = [
  "attempted",
  "provider_dispatch_started",
  "accepted",
  "delivered",
] as const;

export function buildHostedGroupJoinOutreachIdempotencyKey(
  outreachId: string,
): string {
  return `${HOSTED_GROUP_JOIN_OUTREACH_IDEMPOTENCY_PREFIX}${outreachId}`;
}

export async function acquireHostedGroupJoinOutreachDrainLockTx(
  tx: HostedGroupJoinOutreachDrainLockClient,
): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtext('hosted_group_join_outreach_drain'))
  `;
}

export type EnqueueHostedGroupJoinOutreachTxResult =
  | { kind: "already_recorded"; outreachId: string }
  | { kind: "enqueued"; outreachId: string };

export async function enqueueHostedGroupJoinOutreachTx(input: {
  offerId: string;
  participantPhoneNumber: string;
  requestedAt: Date;
  tx: Prisma.TransactionClient;
}): Promise<EnqueueHostedGroupJoinOutreachTxResult> {
  const participantPhoneNumber = normalizePhoneNumber(input.participantPhoneNumber);
  if (!participantPhoneNumber) {
    throw new ContractValidationError("Hosted group join outreach requires a phone number.");
  }

  const participantPhoneLookupKey = createHostedPhoneLookupKey(
    participantPhoneNumber,
  );
  const participantPhoneLookupKeyReadCandidates =
    createHostedPhoneLookupKeyReadCandidates(participantPhoneNumber);
  if (!participantPhoneLookupKey) {
    throw new TypeError("Hosted group join outreach requires a phone lookup key.");
  }

  // The database sees only a one-way digest, never the participant phone.
  const idempotencyLockKey = sha256Hex(
    `${input.offerId}\0${participantPhoneNumber}`,
  );
  await input.tx.$executeRaw`
    SELECT pg_advisory_xact_lock(
      hashtext('hosted_group_join_outreach'),
      hashtext(${idempotencyLockKey})
    )
  `;

  const existing = await input.tx.hostedGroupJoinOutreach.findFirst({
    where: {
      offerId: input.offerId,
      participantPhoneLookupKey: {
        in: participantPhoneLookupKeyReadCandidates,
      },
    },
    select: { id: true },
  });
  if (existing) {
    return { kind: "already_recorded", outreachId: existing.id };
  }

  const outreachId = generateHostedGroupJoinOutreachId();
  const created = await input.tx.hostedGroupJoinOutreach.createMany({
    data: [{
      id: outreachId,
      nextAttemptAt: input.requestedAt,
      offerId: input.offerId,
      participantPhoneEncrypted: encryptHostedGroupJoinOutreachPhoneNumber({
        outreachId,
        phoneNumber: participantPhoneNumber,
      }),
      participantPhoneLookupKey,
      requestedAt: input.requestedAt,
    }],
    skipDuplicates: true,
  });
  if (created.count === 1) {
    return { kind: "enqueued", outreachId };
  }

  const concurrent = await input.tx.hostedGroupJoinOutreach.findFirst({
    where: {
      offerId: input.offerId,
      participantPhoneLookupKey: {
        in: participantPhoneLookupKeyReadCandidates,
      },
    },
    select: { id: true },
  });
  if (!concurrent) {
    throw new Error(
      "Hosted group join outreach conflict did not preserve an idempotency row.",
    );
  }
  return { kind: "already_recorded", outreachId: concurrent.id };
}

export type RevokeHostedGroupJoinOutreachTxResult =
  | { kind: "dispatch_started" }
  | { kind: "not_pending" }
  | { kind: "revoked" };

/**
 * Terminalizes a not-yet-dispatched outreach when the participant removes the
 * reaction that created it.
 *
 * Removal is the only obvious undo at this entry point, so a withdrawal that
 * lands before the sweep must prevent the private text. Writing the terminal row
 * even when none exists yet is deliberate: providers can deliver a removal ahead
 * of its own delayed add, and the shared unique offer-participant identity then
 * makes the late add converge on this already-recorded refusal instead of
 * sending. Once dispatch has started there is nothing to revoke, and the same
 * terminal row keeps a later re-like from opening a second thread.
 */
export async function revokeHostedGroupJoinOutreachForRemovedReactionTx(input: {
  allowMissingRowTombstone: boolean;
  now: Date;
  offerId: string;
  participantPhoneNumber: string;
  tx: Prisma.TransactionClient;
}): Promise<RevokeHostedGroupJoinOutreachTxResult> {
  const participantPhoneNumber = normalizePhoneNumber(
    input.participantPhoneNumber,
  );
  if (!participantPhoneNumber) {
    return { kind: "not_pending" };
  }

  const participantPhoneLookupKey = createHostedPhoneLookupKey(
    participantPhoneNumber,
  );
  const participantPhoneLookupKeyReadCandidates =
    createHostedPhoneLookupKeyReadCandidates(participantPhoneNumber);
  if (!participantPhoneLookupKey) {
    return { kind: "not_pending" };
  }

  await acquireHostedGroupJoinOutreachDrainLockTx(input.tx);
  await input.tx.$executeRaw`
    SELECT pg_advisory_xact_lock(
      hashtext('hosted_group_join_outreach'),
      hashtext(${sha256Hex(`${input.offerId}\0${participantPhoneNumber}`)})
    )
  `;

  const existing = await input.tx.hostedGroupJoinOutreach.findFirst({
    where: {
      offerId: input.offerId,
      participantPhoneLookupKey: {
        in: participantPhoneLookupKeyReadCandidates,
      },
    },
    select: {
      deliveries: {
        orderBy: { attemptedAt: "desc" },
        select: {
          acceptedAt: true,
          deliveredAt: true,
          failedAt: true,
          skippedAt: true,
          status: true,
        },
        where: {
          source: HOSTED_GROUP_JOIN_OUTREACH_DELIVERY_SOURCE,
          template: HOSTED_GROUP_JOIN_OUTREACH_TEMPLATE,
        },
      },
      id: true,
    },
  });

  if (existing) {
    if (existing.deliveries.some((delivery) => delivery.skippedAt === null)) {
      return { kind: "dispatch_started" };
    }
    if (existing.deliveries.length > 0) {
      return { kind: "not_pending" };
    }
    await markHostedGroupJoinOutreachSkippedDeliveryTx({
      now: input.now,
      outreachId: existing.id,
      reason: HOSTED_GROUP_JOIN_OUTREACH_REACTION_REMOVED_REASON,
      tx: input.tx,
    });
    return { kind: "revoked" };
  }

  // Only a recipient who could actually have been texted needs the
  // remove-before-add tombstone. Writing one for a refused region would store an
  // encrypted phone for someone this feature declines before accepting any work.
  if (!input.allowMissingRowTombstone) {
    return { kind: "not_pending" };
  }

  const outreachId = generateHostedGroupJoinOutreachId();
  await input.tx.hostedGroupJoinOutreach.createMany({
    data: [{
      id: outreachId,
      nextAttemptAt: input.now,
      offerId: input.offerId,
      participantPhoneEncrypted: encryptHostedGroupJoinOutreachPhoneNumber({
        outreachId,
        phoneNumber: participantPhoneNumber,
      }),
      participantPhoneLookupKey,
      requestedAt: input.now,
    }],
    skipDuplicates: true,
  });
  await markHostedGroupJoinOutreachSkippedDeliveryTx({
    now: input.now,
    outreachId,
    reason: HOSTED_GROUP_JOIN_OUTREACH_REACTION_REMOVED_REASON,
    tx: input.tx,
  });
  return { kind: "revoked" };
}

export async function markHostedGroupJoinOutreachSkippedDeliveryTx(input: {
  now: Date;
  outreachId: string;
  reason: string;
  tx: Prisma.TransactionClient;
}): Promise<void> {
  await markHostedLinqDeliverySkippedTx({
    groupJoinOutreachId: input.outreachId,
    idempotencyKey: buildHostedGroupJoinOutreachIdempotencyKey(input.outreachId),
    prisma: input.tx,
    reason: input.reason,
    skippedAt: input.now,
    source: HOSTED_GROUP_JOIN_OUTREACH_DELIVERY_SOURCE,
    sourceRef: input.outreachId,
    targetKind: "participant",
    template: HOSTED_GROUP_JOIN_OUTREACH_TEMPLATE,
  });
}

export function readHostedGroupJoinOutreachParticipantPhone(input: {
  encrypted: string;
  outreachId: string;
}): string | null {
  try {
    return normalizePhoneNumber(
      decryptHostedGroupJoinOutreachPhoneNumber({
        encrypted: input.encrypted,
        outreachId: input.outreachId,
      }),
    );
  } catch {
    return null;
  }
}

export async function readHostedGroupJoinOutreachReplyContextTx(input: {
  linqChatId: string;
  participantMemberId?: string | null;
  participantPhoneNumber: string;
  recipientPhoneNumber: string | null;
  replyToMessageId?: string | null;
  sourceEventId?: string | null;
  tx: Prisma.TransactionClient;
}): Promise<{ joinCode: string; outreachId: string } | null> {
  const participantPhoneNumber = normalizePhoneNumber(
    input.participantPhoneNumber,
  );
  if (!participantPhoneNumber) {
    return null;
  }

  const participantPhoneLookupKeys = createHostedPhoneLookupKeyReadCandidates(
    participantPhoneNumber,
  );
  const linqChatLookupKeys = createHostedLinqChatLookupKeyReadCandidates(
    input.linqChatId,
  );
  const recipientPhoneLookupKeys = createHostedPhoneLookupKeyReadCandidates(
    input.recipientPhoneNumber,
  );
  const replyToMessageLookupKeys =
    createHostedLinqMessageLookupKeyReadCandidates(input.replyToMessageId);
  if (
    participantPhoneLookupKeys.length === 0
    || linqChatLookupKeys.length === 0
  ) {
    return null;
  }

  const eventId = input.sourceEventId?.trim();
  const participantMemberId = input.participantMemberId?.trim();
  const [context] = await input.tx.$queryRaw<{ joinCode: string; outreachId: string }[]>`
    SELECT trim(g.join_code) AS "joinCode", outreach.id AS "outreachId"
    FROM hosted_linq_delivery d
    JOIN hosted_group_join_outreach outreach ON outreach.id = d.group_join_outreach_id
    JOIN hosted_group_join_offer offer ON offer.id = outreach.offer_id
    JOIN hosted_group g ON g.id = offer.group_id
    JOIN hosted_member runtime ON runtime.id = g.runtime_member_id
    WHERE d.source = ${HOSTED_GROUP_JOIN_OUTREACH_DELIVERY_SOURCE}
      AND d.template = ${HOSTED_GROUP_JOIN_OUTREACH_TEMPLATE}
      AND (d.accepted_at IS NOT NULL OR d.delivered_at IS NOT NULL OR d.status IN ('accepted', 'delivered'))
      AND outreach.participant_phone_lookup_key IN (${Prisma.join(participantPhoneLookupKeys)})
      AND (d.linq_chat_lookup_key IN (${Prisma.join(linqChatLookupKeys)})
        ${recipientPhoneLookupKeys.length ? Prisma.sql`OR (d.linq_chat_lookup_key IS NULL
          AND d.phone_number_lookup_key IN (${Prisma.join(recipientPhoneLookupKeys)}))` : Prisma.empty})
      ${replyToMessageLookupKeys.length ? Prisma.sql`AND d.message_lookup_key IN (${Prisma.join(replyToMessageLookupKeys)})` : Prisma.empty}
      AND offer.revoked_at IS NULL AND runtime.suspended_at IS NULL AND trim(g.join_code) <> ''
      ${participantMemberId ? Prisma.sql`AND NOT EXISTS (
        SELECT 1 FROM hosted_group_member gm
        WHERE gm.group_id = g.id AND gm.member_id = ${participantMemberId}
      )` : Prisma.empty}
      AND NOT EXISTS (
        SELECT 1 FROM hosted_linq_delivery signup
        WHERE signup.group_join_outreach_id = outreach.id
          AND signup.template IN ('invite_signup', 'invite_signup_fallback')
          AND signup.status IN (${Prisma.join(HOSTED_GROUP_JOIN_SIGNUP_DELIVERY_LIVE_STATUSES)})
          ${eventId ? Prisma.sql`AND (signup.source_ref IS NULL OR signup.source_ref NOT LIKE ${`%:e${sha256Hex(eventId).slice(0, 32)}%`})` : Prisma.empty}
      )
    ORDER BY (d.linq_chat_lookup_key IS NOT NULL) DESC, d.attempted_at DESC, d.id DESC
    LIMIT 1
  `;
  return context ?? null;
}

export async function readHostedGroupJoinOutreachReplyDeliveryContextTx(input: {
  excludeSignupDeliveryId?: string | null;
  memberId?: string | null;
  outreachId: string;
  tx: HostedGroupJoinOutreachReplyAuthorityClient;
}): Promise<
  | { joinCode: string; kind: "already_member" }
  | { joinCode: string; kind: "available" }
  | null
> {
  await acquireHostedGroupJoinOutreachDrainLockTx(input.tx);

  const outreach = await input.tx.hostedGroupJoinOutreach.findFirst({
    where: {
      deliveries: {
        some: {
          source: HOSTED_GROUP_JOIN_OUTREACH_DELIVERY_SOURCE,
          template: HOSTED_GROUP_JOIN_OUTREACH_TEMPLATE,
          OR: [
            { acceptedAt: { not: null } },
            { deliveredAt: { not: null } },
            { status: { in: ["accepted", "delivered"] } },
          ],
        },
      },
      id: input.outreachId,
    },
    select: {
      offer: {
        select: {
          revokedAt: true,
          group: {
            select: {
              id: true,
              joinCode: true,
              runtimeMember: {
                select: {
                  suspendedAt: true,
                },
              },
              runtimeMemberId: true,
            },
          },
        },
      },
    },
  });
  if (!outreach) {
    return null;
  }
  const joinCode = readHostedGroupJoinOutreachOfferJoinCode(outreach.offer);
  if (!joinCode) {
    return null;
  }
  if (await hasHostedGroupMembershipTx({
    groupId: outreach.offer.group.id,
    memberId: input.memberId,
    tx: input.tx,
  })) {
    return { joinCode, kind: "already_member" };
  }
  if (await hasHostedGroupJoinOutreachLiveSignupDeliveryTx({
    excludeDeliveryId: input.excludeSignupDeliveryId,
    outreachId: input.outreachId,
    tx: input.tx,
  })) {
    return null;
  }
  return { joinCode, kind: "available" };
}

async function hasHostedGroupJoinOutreachLiveSignupDeliveryTx(input: {
  excludeDeliveryId?: string | null;
  outreachId: string;
  tx: Pick<Prisma.TransactionClient, "hostedLinqDelivery">;
}): Promise<boolean> {
  const delivery = await input.tx.hostedLinqDelivery.findFirst({
    where: {
      ...(input.excludeDeliveryId
        ? { id: { not: input.excludeDeliveryId } }
        : {}),
      groupJoinOutreachId: input.outreachId,
      template: {
        in: ["invite_signup", "invite_signup_fallback"],
      },
      status: { in: [...HOSTED_GROUP_JOIN_SIGNUP_DELIVERY_LIVE_STATUSES] },
    },
    select: { id: true },
  });
  return Boolean(delivery);
}

async function hasHostedGroupMembershipTx(input: {
  groupId: string;
  memberId?: string | null;
  tx: Pick<Prisma.TransactionClient, "hostedGroupMember">;
}): Promise<boolean> {
  const memberId = input.memberId?.trim() ?? "";
  if (!memberId) {
    return false;
  }
  const membership = await input.tx.hostedGroupMember.findUnique({
    where: {
      groupId_memberId: {
        groupId: input.groupId,
        memberId,
      },
    },
    select: { id: true },
  });
  return Boolean(membership);
}

function readHostedGroupJoinOutreachOfferJoinCode(input: {
  group: {
    joinCode: string | null;
    runtimeMember: {
      suspendedAt: Date | null;
    } | null;
    runtimeMemberId: string | null;
  };
  revokedAt: Date | null;
}): string | null {
  return !input.revokedAt
    && input.group.runtimeMemberId
    && input.group.runtimeMember?.suspendedAt === null
    ? input.group.joinCode?.trim() ?? null
    : null;
}

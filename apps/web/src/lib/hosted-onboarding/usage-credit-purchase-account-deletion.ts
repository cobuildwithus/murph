import type Stripe from "stripe";

import {
  HostedUsageCreditPurchaseStatus,
  type HostedUsageCreditPurchase,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";

import { coerceStripeObjectId } from "./billing";
import {
  createHostedStripeCheckoutSessionLookupKey,
  hostedLookupKeyMatchesValue,
} from "./contact-privacy";
import { hostedOnboardingError, isHostedOnboardingError } from "./errors";
import { logHostedOnboardingDiagnostic } from "./logging";
import { requireHostedStripeApiMode } from "./runtime";
import {
  HOSTED_ONBOARDING_TRANSACTION_OPTIONS,
  lockHostedMemberRow,
  type HostedOnboardingReadClient,
} from "./shared";
import {
  assertHostedUsageCreditStripeSessionMatchesPurchase,
  buildHostedUsageCreditCheckoutIdempotencyKey,
  buildHostedUsageCreditInvariantError,
  buildHostedUsageCreditStripeUnavailableError,
  decryptHostedUsageCreditPurchaseStripeField,
  encryptHostedUsageCreditPurchaseStripeField,
  HOSTED_USAGE_CREDIT_PURCHASE_STRIPE_PRIVATE_FIELDS,
  isDefinitiveHostedUsageCreditStripeRequestRejection,
  isHostedUsageCreditCheckoutFinalNoPayment,
  projectHostedUsageCreditStripeSessionState,
  reconstructHostedUsageCreditStripeCheckoutRequest,
  requireHostedUsageCreditEncryptedValue,
  requireHostedUsageCreditLookupKey,
  requireHostedUsageCreditPurchasePayerMemberId,
  retrieveAndExpireHostedUsageCreditStripeSession,
} from "./usage-credit-purchase-stripe";
import {
  lockHostedUsageCreditPurchaseReservationOwnersTx,
  readHostedUsageCreditPurchaseMemberLockOrder,
} from "./usage-credit-purchase-reservation-lock";
import { logHostedStripeFailure } from "./stripe-error-log";
import {
  cancelHostedUsageCreditDirectPayment,
  canCancelHostedUsageCreditDirectPayment,
} from "./usage-credit-saved-card-payment";
import { getPrisma } from "../prisma";

export async function closeHostedUsageCreditPurchasesForAccountDeletion(input: {
  memberIds: readonly string[];
  now?: Date;
  prisma?: PrismaClient;
}): Promise<void> {
  const memberIds = [...new Set(input.memberIds)].sort();
  if (memberIds.length === 0) {
    return;
  }

  const now = input.now ?? new Date();
  const prisma = input.prisma ?? getPrisma();
  const purchases = await prisma.hostedUsageCreditPurchase.findMany({
    orderBy: { id: "asc" },
    where: buildHostedUsageCreditAccountDeletionScope(memberIds),
  });

  for (const listedPurchase of purchases) {
    assertHostedUsageCreditPurchaseHasCurrentAccountDeletionOwnership({
      memberIds,
      purchase: listedPurchase,
    });
    if (isHostedUsageCreditPurchaseSafeForAccountDeletion(listedPurchase)) {
      continue;
    }
    const purchase = await prepareHostedUsageCreditPurchaseForAccountDeletion({
      memberIds,
      prisma,
      purchase: listedPurchase,
    });
    assertHostedUsageCreditPurchaseHasCurrentAccountDeletionOwnership({
      memberIds,
      purchase,
    });
    if (isHostedUsageCreditPurchaseSafeForAccountDeletion(purchase)) {
      continue;
    }
    if (purchase.status === HostedUsageCreditPurchaseStatus.payment_pending) {
      if (!canCancelHostedUsageCreditDirectPayment(purchase)) {
        throw buildHostedUsageCreditAccountDeletionPaymentPendingError();
      }
      const { stripe, stripeLiveMode } = requireHostedStripeApiMode();
      if (stripeLiveMode !== purchase.stripeLiveMode) {
        throw hostedOnboardingError({
          code: "HOSTED_USAGE_CREDIT_STRIPE_MODE_MISMATCH",
          httpStatus: 500,
          message: "Usage-credit checkout is temporarily unavailable.",
        });
      }
      const reconciledDirectPayment =
        await cancelHostedUsageCreditDirectPayment({
          ...(purchase.beneficiaryMemberId !== purchase.payerMemberId
            ? {
                memberLockOrder:
                  await readHostedUsageCreditPurchaseMemberLockOrder({
                    beneficiaryMemberId: purchase.beneficiaryMemberId,
                    prisma,
                    payerMemberId:
                      requireHostedUsageCreditPurchasePayerMemberId(purchase),
                  }),
              }
            : {}),
          now,
          prisma,
          purchase,
          stripe,
        });
      if (isHostedUsageCreditPurchaseSafeForAccountDeletion(
        reconciledDirectPayment,
      )) {
        continue;
      }
      if (
        reconciledDirectPayment.status ===
        HostedUsageCreditPurchaseStatus.payment_pending
      ) {
        throw buildHostedUsageCreditAccountDeletionPaymentPendingError();
      }
      throw buildHostedUsageCreditAccountDeletionUnresolvedError();
    }

    const resolution = await resolveHostedUsageCreditStripeSessionForAccountDeletion({
      now,
      prisma,
      purchase,
    });
    const reconciled = resolution.kind === "session"
      ? await persistHostedUsageCreditAccountDeletionSessionState({
          now,
          prisma,
          purchase,
          session: resolution.session,
        })
      : await releaseProvenAbsentHostedUsageCreditReservation({
          now,
          prisma,
          purchase,
        });
    if (isHostedUsageCreditPurchaseSafeForAccountDeletion(reconciled)) {
      continue;
    }
    if (reconciled.status === HostedUsageCreditPurchaseStatus.payment_pending) {
      throw buildHostedUsageCreditAccountDeletionPaymentPendingError();
    }
    throw buildHostedUsageCreditAccountDeletionUnresolvedError();
  }
}

const STRIPE_CHECKOUT_SESSION_MAX_LIFETIME_MS = 24 * 60 * 60 * 1_000;
const HOSTED_USAGE_CREDIT_UNBOUND_RESERVATION_RELEASE_LIMIT = 5;
// Stripe's own `checkout.session.expired` event settles a Session whose create
// response was lost; prove absence only after that delivery has had an hour.
const HOSTED_USAGE_CREDIT_UNBOUND_RESERVATION_PROOF_DELAY_MS = 60 * 60 * 1_000;

const unboundHostedUsageCreditReservation = {
  grantSlotReleasedAt: null,
  paidAt: null,
  payerMemberId: { not: null },
  status: {
    in: [
      HostedUsageCreditPurchaseStatus.created,
      HostedUsageCreditPurchaseStatus.expired,
      HostedUsageCreditPurchaseStatus.payment_failed,
    ],
  },
  stripeChargeLookupKey: null,
  stripeCheckoutSessionIdEncrypted: null,
  stripeCheckoutSessionLookupKey: null,
  stripePaymentIntentLookupKey: null,
} satisfies Prisma.HostedUsageCreditPurchaseWhereInput;

/**
 * Local expiry and an unbound refill failure keep a purchase's grant slot
 * reserved, because a lost Checkout create response may still hold a payable
 * Session and no local fact can end that doubt. An unbound saved-card
 * PaymentIntent is never confirmed, so it cannot hold money. Once the frozen
 * expiry has passed, the account-deletion absence proof settles the Session
 * question for live members too: a found Session is reconciled from Stripe's
 * state, and proven absence frees the slot.
 */
export async function releaseUnboundHostedUsageCreditReservations(input: {
  now?: Date;
  prisma?: PrismaClient;
} = {}): Promise<{ attempted: number; released: number }> {
  const now = input.now ?? new Date();
  const prisma = input.prisma ?? getPrisma();
  const { stripeLiveMode } = requireHostedStripeApiMode();
  const purchases = await prisma.hostedUsageCreditPurchase.findMany({
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: HOSTED_USAGE_CREDIT_UNBOUND_RESERVATION_RELEASE_LIMIT,
    where: {
      ...unboundHostedUsageCreditReservation,
      checkoutExpiresAt: {
        lte: new Date(
          now.getTime() - HOSTED_USAGE_CREDIT_UNBOUND_RESERVATION_PROOF_DELAY_MS,
        ),
      },
      stripeLiveMode,
    },
  });

  let released = 0;
  for (const purchase of purchases) {
    try {
      const resolution =
        await resolveHostedUsageCreditStripeSessionForAccountDeletion({
          now,
          prisma,
          purchase,
        });
      const reconciled = resolution.kind === "session"
        ? await persistHostedUsageCreditAccountDeletionSessionState({
            now,
            prisma,
            purchase,
            session: resolution.session,
          })
        : await releaseProvenAbsentHostedUsageCreditReservation({
            now,
            prisma,
            purchase,
          });
      if (reconciled.grantSlotReleasedAt !== null) {
        released += 1;
      }
    } catch (error) {
      logHostedOnboardingDiagnostic(
        "hosted-usage-credit.unbound-reservation-release",
        {
          kind: "purchase_failed",
          purchaseId: purchase.id,
          reason: isHostedOnboardingError(error) ? error.code : "unhandled",
        },
      );
      // Rotate the row behind untouched work; a later sweep retries it.
      await prisma.hostedUsageCreditPurchase.updateMany({
        data: { updatedAt: now },
        where: {
          id: purchase.id,
          reconciliationVersion: purchase.reconciliationVersion,
        },
      });
    }
  }
  return { attempted: purchases.length, released };
}

/**
 * Stripe proved no Session exists for this reference-free purchase, so it can
 * take no money: free its slot. Account deletion and the minute sweep share
 * this one release.
 */
async function releaseProvenAbsentHostedUsageCreditReservation(input: {
  now: Date;
  prisma: PrismaClient;
  purchase: HostedUsageCreditPurchase;
}): Promise<HostedUsageCreditPurchase> {
  const { now, purchase } = input;
  const payerMemberId = requireHostedUsageCreditPurchasePayerMemberId(purchase);
  return input.prisma.$transaction(async (tx) => {
    await lockHostedUsageCreditPurchaseReservationOwnersTx({
      beneficiaryMemberId: purchase.beneficiaryMemberId,
      memberLockOrder: await readHostedUsageCreditPurchaseMemberLockOrder({
        beneficiaryMemberId: purchase.beneficiaryMemberId,
        prisma: tx,
        payerMemberId,
      }),
      payerMemberId,
      tx,
    });
    const current = await tx.hostedUsageCreditPurchase.findUnique({
      where: { id: purchase.id },
    });
    if (
      !current ||
      current.payerMemberId !== payerMemberId ||
      current.beneficiaryMemberId !== purchase.beneficiaryMemberId
    ) {
      throw buildHostedUsageCreditAccountDeletionUnresolvedError();
    }
    if (
      isHostedUsageCreditPurchaseSafeForAccountDeletion(current) ||
      current.status === HostedUsageCreditPurchaseStatus.payment_pending
    ) {
      return current;
    }
    const released = await tx.hostedUsageCreditPurchase.updateMany({
      data: {
        grantSlotReleasedAt: now,
        lastReconciledAt: now,
        reconciliationVersion: { increment: 1n },
        // An expired or failed row keeps its status: a refill failure still
        // drives its recovery notice, and recovery reacquires capacity.
        ...(current.status === HostedUsageCreditPurchaseStatus.created
          ? {
              status: HostedUsageCreditPurchaseStatus.expired,
              terminalAt: now,
            }
          : {}),
        updatedAt: now,
      },
      where: {
        ...unboundHostedUsageCreditReservation,
        id: current.id,
        payerMemberId,
        reconciliationVersion: purchase.reconciliationVersion,
      },
    });
    if (released.count !== 1) {
      throw buildHostedUsageCreditAccountDeletionUnresolvedError();
    }
    const reconciled = await tx.hostedUsageCreditPurchase.findUnique({
      where: { id: current.id },
    });
    if (!reconciled) {
      throw buildHostedUsageCreditAccountDeletionUnresolvedError();
    }
    return reconciled;
  }, HOSTED_ONBOARDING_TRANSACTION_OPTIONS);
}

export async function assertHostedUsageCreditPurchasesReadyForAccountDeletionTx(
  input: {
    memberIds: readonly string[];
    now?: Date;
    prisma?: HostedOnboardingReadClient;
  },
): Promise<void> {
  const memberIds = [...new Set(input.memberIds)].sort();
  if (memberIds.length === 0) {
    return;
  }

  const prisma = input.prisma ?? getPrisma();
  const purchases = await prisma.hostedUsageCreditPurchase.findMany({
    select: {
      beneficiaryMemberId: true,
      groupSponsorshipAuthorizationId: true,
      groupSponsorshipChargeOrdinal: true,
      grantSlotReleasedAt: true,
      id: true,
      lastReconciledAt: true,
      paidAt: true,
      payerMemberId: true,
      status: true,
      stripeChargeIdEncrypted: true,
      stripeChargeLookupKey: true,
      stripeCheckoutSessionIdEncrypted: true,
      stripeCheckoutSessionLookupKey: true,
      stripeCheckoutUrlEncrypted: true,
      stripeCustomerIdEncrypted: true,
      stripePaymentIntentIdEncrypted: true,
      stripePaymentIntentLookupKey: true,
      stripePriceIdEncrypted: true,
      terminalAt: true,
    },
    where: buildHostedUsageCreditAccountDeletionScope(memberIds),
  });
  let expectedDetachedCount = 0;
  for (const purchase of purchases) {
    assertHostedUsageCreditPurchaseHasCurrentAccountDeletionOwnership({
      memberIds,
      purchase,
    });
    if (!isHostedUsageCreditPurchaseSafeForAccountDeletion(purchase)) {
      throw buildHostedUsageCreditAccountDeletionUnresolvedError();
    }
    if (
      purchase.payerMemberId
      && memberIds.includes(purchase.payerMemberId)
      && !memberIds.includes(purchase.beneficiaryMemberId)
    ) {
      expectedDetachedCount += 1;
    }
  }

  const detached = await prisma.hostedUsageCreditPurchase.updateMany({
    data: {
      payerMemberId: null,
      reconciliationVersion: {
        increment: 1n,
      },
      stripeChargeIdEncrypted: null,
      stripeCheckoutSessionIdEncrypted: null,
      stripeCheckoutUrlEncrypted: null,
      stripeCustomerIdEncrypted: null,
      stripePaymentIntentIdEncrypted: null,
      stripePriceIdEncrypted: null,
      updatedAt: input.now ?? new Date(),
    },
    where: {
      beneficiaryMemberId: { notIn: memberIds },
      payerMemberId: { in: memberIds },
      status: {
        in: [
          HostedUsageCreditPurchaseStatus.expired,
          HostedUsageCreditPurchaseStatus.fulfilled,
          HostedUsageCreditPurchaseStatus.payment_failed,
        ],
      },
    },
  });
  if (detached.count !== expectedDetachedCount) {
    throw buildHostedUsageCreditAccountDeletionUnresolvedError();
  }
}

async function resolveHostedUsageCreditStripeSessionForAccountDeletion(input: {
  now: Date;
  prisma: PrismaClient;
  purchase: HostedUsageCreditPurchase;
}): Promise<
  | { kind: "absent_after_expiry" }
  | { kind: "session"; session: Stripe.Checkout.Session }
> {
  const { stripe, stripeLiveMode } = requireHostedStripeApiMode();
  if (stripeLiveMode !== input.purchase.stripeLiveMode) {
    throw hostedOnboardingError({
      code: "HOSTED_USAGE_CREDIT_STRIPE_MODE_MISMATCH",
      httpStatus: 500,
      message: "Usage-credit checkout is temporarily unavailable.",
    });
  }
  const payerMemberId = requireHostedUsageCreditPurchasePayerMemberId(
    input.purchase,
  );

  const sessionId = await decryptHostedUsageCreditPurchaseStripeField({
    field: HOSTED_USAGE_CREDIT_PURCHASE_STRIPE_PRIVATE_FIELDS.checkoutSessionId,
    payerMemberId,
    prisma: input.prisma,
    value: input.purchase.stripeCheckoutSessionIdEncrypted,
  });
  let resolvedSessionId = sessionId;
  if (sessionId) {
    if (
      !hostedLookupKeyMatchesValue({
        expectedLookupKey: input.purchase.stripeCheckoutSessionLookupKey,
        kind: "stripe-checkout-session",
        normalizedValue: sessionId,
      })
    ) {
      throw buildHostedUsageCreditInvariantError("checkout_session_identity_invalid");
    }
  } else {
    if (input.purchase.stripeCheckoutSessionLookupKey) {
      throw buildHostedUsageCreditInvariantError("checkout_session_identity_invalid");
    }
    const checkoutRequest = await reconstructHostedUsageCreditStripeCheckoutRequest({
      prisma: input.prisma,
      purchase: input.purchase,
    });
    let replayedSession: Stripe.Checkout.Session | null = null;
    try {
      replayedSession = await stripe.checkout.sessions.create(checkoutRequest, {
        idempotencyKey: buildHostedUsageCreditCheckoutIdempotencyKey(input.purchase.id),
      });
    } catch (error) {
      // Stripe ends a Session within 24 hours of creating it. Once the frozen
      // expiry has passed, or while it still lies beyond that lifetime (an
      // automatic refill freezes its period end), no Session for these exact
      // parameters can be open or still being created, so a definitive
      // rejection is final and the Customer's Session list settles absence.
      const expiresInMs =
        input.purchase.checkoutExpiresAt.getTime() - input.now.getTime();
      if (
        (
          expiresInMs <= 0 ||
          expiresInMs > STRIPE_CHECKOUT_SESSION_MAX_LIFETIME_MS
        ) &&
        isDefinitiveHostedUsageCreditStripeRequestRejection(error)
      ) {
        // Expired-checkout recovery absorbs this rejection, so record it here.
        logHostedStripeFailure({
          error,
          operationName: "checkout.sessions.create.deletion-replay",
        });
        const matchedSession = await findHostedUsageCreditStripeSessionForExpiredAttempt({
          checkoutRequest,
          purchase: input.purchase,
          stripe,
        });
        if (!matchedSession) {
          return { kind: "absent_after_expiry" };
        }
        resolvedSessionId = matchedSession.id;
      } else {
        throw buildHostedUsageCreditStripeUnavailableError(
          error,
          "checkout.sessions.create.deletion-replay",
        );
      }
    }
    if (replayedSession) {
      assertHostedUsageCreditStripeSessionMatchesPurchase({
        purchase: input.purchase,
        session: replayedSession,
      });
      resolvedSessionId = replayedSession.id;
    }
  }

  if (!resolvedSessionId) {
    throw buildHostedUsageCreditInvariantError("checkout_session_identity_invalid");
  }
  return {
    kind: "session",
    session: await retrieveAndExpireHostedUsageCreditStripeSession({
      purchase: input.purchase,
      sessionId: resolvedSessionId,
      stripe,
    }),
  };
}

async function findHostedUsageCreditStripeSessionForExpiredAttempt(input: {
  checkoutRequest: Stripe.Checkout.SessionCreateParams;
  purchase: HostedUsageCreditPurchase;
  stripe: Stripe;
}): Promise<Stripe.Checkout.Session | null> {
  const customerId = coerceStripeObjectId(input.checkoutRequest.customer);
  if (!customerId) {
    throw buildHostedUsageCreditInvariantError("checkout_customer_missing");
  }

  let matchedSession: Stripe.Checkout.Session | null = null;
  let startingAfter: string | undefined;
  const seenPageBoundaries = new Set<string>();
  while (true) {
    let page: Stripe.ApiList<Stripe.Checkout.Session>;
    try {
      const listParams: Stripe.Checkout.SessionListParams = {
        created: {
          gte: Math.max(
            0,
            Math.floor(input.purchase.createdAt.getTime() / 1_000) - 1,
          ),
          lte: Math.floor(input.purchase.checkoutExpiresAt.getTime() / 1_000),
        },
        customer: customerId,
        limit: 100,
      };
      if (startingAfter) {
        listParams.starting_after = startingAfter;
      }
      page = await input.stripe.checkout.sessions.list(listParams);
    } catch (error) {
      throw buildHostedUsageCreditStripeUnavailableError(
        error,
        "checkout.sessions.list.deletion-recovery",
      );
    }

    for (const session of page.data) {
      if (
        session.client_reference_id !== input.purchase.id &&
        session.metadata?.purchaseId !== input.purchase.id
      ) {
        continue;
      }
      assertHostedUsageCreditStripeSessionMatchesPurchase({
        purchase: input.purchase,
        session,
      });
      if (matchedSession && matchedSession.id !== session.id) {
        throw buildHostedUsageCreditInvariantError("multiple_checkout_sessions");
      }
      matchedSession = session;
    }

    if (!page.has_more) {
      return matchedSession;
    }
    const pageBoundary = page.data.at(-1)?.id;
    if (!pageBoundary || seenPageBoundaries.has(pageBoundary)) {
      throw buildHostedUsageCreditInvariantError("checkout_session_list_invalid");
    }
    seenPageBoundaries.add(pageBoundary);
    startingAfter = pageBoundary;
  }
}

async function prepareHostedUsageCreditPurchaseForAccountDeletion(input: {
  memberIds: readonly string[];
  prisma: PrismaClient;
  purchase: HostedUsageCreditPurchase;
}): Promise<HostedUsageCreditPurchase> {
  return input.prisma.$transaction(async (tx) => {
    const ownedMemberIds = [
      input.purchase.beneficiaryMemberId,
      input.purchase.payerMemberId,
    ].filter(
      (memberId): memberId is string =>
        memberId !== null && input.memberIds.includes(memberId),
    );
    for (const memberId of [...new Set(ownedMemberIds)].sort()) {
      await lockHostedMemberRow(tx, memberId);
    }
    const current = await tx.hostedUsageCreditPurchase.findUnique({
      where: { id: input.purchase.id },
    });
    if (!current) {
      throw buildHostedUsageCreditAccountDeletionUnresolvedError();
    }
    assertHostedUsageCreditPurchaseHasCurrentAccountDeletionOwnership({
      memberIds: input.memberIds,
      purchase: current,
    });
    const currentOwnedMemberIds = [
      current.beneficiaryMemberId,
      current.payerMemberId,
    ].filter(
      (memberId): memberId is string =>
        memberId !== null && input.memberIds.includes(memberId),
    );
    for (const memberId of [...new Set(currentOwnedMemberIds)]) {
      const member = await tx.hostedMember.findUnique({
        select: { suspendedAt: true },
        where: { id: memberId },
      });
      if (!member?.suspendedAt) {
        throw buildHostedUsageCreditAccountDeletionUnresolvedError();
      }
    }
    return current;
  }, HOSTED_ONBOARDING_TRANSACTION_OPTIONS);
}

async function persistHostedUsageCreditAccountDeletionSessionState(input: {
  now: Date;
  prisma: PrismaClient;
  purchase: HostedUsageCreditPurchase;
  session: Stripe.Checkout.Session;
}): Promise<HostedUsageCreditPurchase> {
  assertHostedUsageCreditStripeSessionMatchesPurchase({
    purchase: input.purchase,
    session: input.session,
  });
  const providerState = projectHostedUsageCreditStripeSessionState(input.session);
  if (providerState === "checkout_open") {
    throw buildHostedUsageCreditInvariantError("stripe_session_remained_open");
  }
  const sessionLookupKey = requireHostedUsageCreditLookupKey(
    createHostedStripeCheckoutSessionLookupKey(input.session.id),
    "checkout_session",
  );
  const payerMemberId = requireHostedUsageCreditPurchasePayerMemberId(
    input.purchase,
  );
  const [stripeCheckoutSessionIdEncrypted, stripeCheckoutUrlEncrypted] =
    await Promise.all([
      encryptHostedUsageCreditPurchaseStripeField({
        field: HOSTED_USAGE_CREDIT_PURCHASE_STRIPE_PRIVATE_FIELDS.checkoutSessionId,
        payerMemberId,
        prisma: input.prisma,
        value: input.session.id,
      }),
      encryptHostedUsageCreditPurchaseStripeField({
        field: HOSTED_USAGE_CREDIT_PURCHASE_STRIPE_PRIVATE_FIELDS.checkoutUrl,
        payerMemberId,
        prisma: input.prisma,
        value: null,
      }),
    ]);
  const nextStatus = providerState === "expired"
    ? HostedUsageCreditPurchaseStatus.expired
    : HostedUsageCreditPurchaseStatus.payment_pending;
  return input.prisma.$transaction(async (tx) => {
    if (providerState === "expired") {
      await lockHostedUsageCreditPurchaseReservationOwnersTx({
        beneficiaryMemberId: input.purchase.beneficiaryMemberId,
        memberLockOrder:
          await readHostedUsageCreditPurchaseMemberLockOrder({
            beneficiaryMemberId: input.purchase.beneficiaryMemberId,
            prisma: tx,
            payerMemberId,
          }),
        payerMemberId,
        tx,
      });
    } else {
      await lockHostedMemberRow(tx, payerMemberId);
    }
    const current = await tx.hostedUsageCreditPurchase.findUnique({
      where: { id: input.purchase.id },
    });
    if (
      !current ||
      current.payerMemberId !== payerMemberId ||
      current.beneficiaryMemberId !== input.purchase.beneficiaryMemberId
    ) {
      throw buildHostedUsageCreditAccountDeletionUnresolvedError();
    }
    if (
      current.grantSlotReleasedAt !== null &&
      (
        current.paidAt !== null ||
        !isHostedUsageCreditCheckoutFinalNoPayment({
          session: input.session,
          status: current.status,
        })
      )
    ) {
      throw buildHostedUsageCreditInvariantError(
        "checkout_release_state_invalid",
      );
    }
    const providerFinalReleaseRequired =
      providerState === "expired" &&
      current.grantSlotReleasedAt === null &&
      current.status !== HostedUsageCreditPurchaseStatus.fulfilled;
    if (
      isHostedUsageCreditPurchaseSafeForAccountDeletion(current) &&
      !providerFinalReleaseRequired
    ) {
      return current;
    }
    if (
      current.status === HostedUsageCreditPurchaseStatus.payment_pending &&
      !providerFinalReleaseRequired
    ) {
      return current;
    }
    if (current.reconciliationVersion !== input.purchase.reconciliationVersion) {
      throw buildHostedUsageCreditAccountDeletionUnresolvedError();
    }
    if (
      current.stripeCheckoutSessionIdEncrypted !==
        input.purchase.stripeCheckoutSessionIdEncrypted ||
      current.stripeCheckoutSessionLookupKey !==
        input.purchase.stripeCheckoutSessionLookupKey
    ) {
      throw buildHostedUsageCreditInvariantError("checkout_session_identity_changed");
    }

    const updated = await tx.hostedUsageCreditPurchase.updateMany({
      data: {
        ...(providerState === "expired"
          ? { grantSlotReleasedAt: input.now }
          : {}),
        lastReconciledAt: input.now,
        reconciliationVersion: { increment: 1n },
        status: nextStatus,
        stripeCheckoutSessionIdEncrypted: requireHostedUsageCreditEncryptedValue(
          stripeCheckoutSessionIdEncrypted,
          "checkout_session",
        ),
        stripeCheckoutSessionLookupKey: sessionLookupKey,
        stripeCheckoutUrlEncrypted,
        terminalAt: providerState === "expired" ? input.now : null,
        updatedAt: input.now,
      },
      where: {
        id: current.id,
        ...(providerState === "expired"
          ? { grantSlotReleasedAt: null, paidAt: null }
          : {}),
        payerMemberId: current.payerMemberId,
        reconciliationVersion: input.purchase.reconciliationVersion,
        status: {
          in: [
            HostedUsageCreditPurchaseStatus.created,
            HostedUsageCreditPurchaseStatus.checkout_open,
            HostedUsageCreditPurchaseStatus.payment_pending,
            HostedUsageCreditPurchaseStatus.expired,
            HostedUsageCreditPurchaseStatus.payment_failed,
          ],
        },
      },
    });
    if (updated.count !== 1) {
      throw buildHostedUsageCreditAccountDeletionUnresolvedError();
    }
    const reconciled = await tx.hostedUsageCreditPurchase.findUnique({
      where: { id: current.id },
    });
    if (!reconciled) {
      throw buildHostedUsageCreditAccountDeletionUnresolvedError();
    }
    return reconciled;
  }, HOSTED_ONBOARDING_TRANSACTION_OPTIONS);
}

function buildHostedUsageCreditAccountDeletionScope(
  memberIds: readonly string[],
): Prisma.HostedUsageCreditPurchaseWhereInput {
  return {
    OR: [
      { beneficiaryMemberId: { in: [...memberIds] } },
      { payerMemberId: { in: [...memberIds] } },
    ],
  };
}

function assertHostedUsageCreditPurchaseHasCurrentAccountDeletionOwnership(input: {
  memberIds: readonly string[];
  purchase: Pick<
    HostedUsageCreditPurchase,
    "beneficiaryMemberId" | "payerMemberId"
  >;
}): void {
  if (
    !input.memberIds.includes(input.purchase.beneficiaryMemberId)
    && (
      input.purchase.payerMemberId === null
      || !input.memberIds.includes(input.purchase.payerMemberId)
    )
  ) {
    throw buildHostedUsageCreditAccountDeletionUnresolvedError();
  }
}

function isHostedUsageCreditPurchaseSafeForAccountDeletion(input: Pick<
  HostedUsageCreditPurchase,
  | "groupSponsorshipAuthorizationId"
  | "groupSponsorshipChargeOrdinal"
  | "grantSlotReleasedAt"
  | "lastReconciledAt"
  | "paidAt"
  | "payerMemberId"
  | "status"
  | "stripeChargeIdEncrypted"
  | "stripeChargeLookupKey"
  | "stripeCheckoutSessionIdEncrypted"
  | "stripeCheckoutSessionLookupKey"
  | "stripeCheckoutUrlEncrypted"
  | "stripeCustomerIdEncrypted"
  | "stripePaymentIntentIdEncrypted"
  | "stripePaymentIntentLookupKey"
  | "stripePriceIdEncrypted"
  | "terminalAt"
>): boolean {
  if (!input.lastReconciledAt || !input.terminalAt) {
    return false;
  }

  // A refill charge with no Stripe reference at all; read only by the
  // payment_failed arms below.
  const isUnboundAutomaticRefill =
    input.groupSponsorshipAuthorizationId !== null &&
    input.groupSponsorshipChargeOrdinal !== null &&
    input.groupSponsorshipChargeOrdinal > 0 &&
    input.paidAt === null &&
    input.stripeChargeIdEncrypted === null &&
    input.stripeChargeLookupKey === null &&
    input.stripeCheckoutSessionIdEncrypted === null &&
    input.stripeCheckoutSessionLookupKey === null &&
    input.stripeCheckoutUrlEncrypted === null &&
    input.stripePaymentIntentIdEncrypted === null &&
    input.stripePaymentIntentLookupKey === null;

  if (input.payerMemberId === null) {
    const privateReferencesCleared =
      input.stripeChargeIdEncrypted === null
      && input.stripeCheckoutSessionIdEncrypted === null
      && input.stripeCheckoutUrlEncrypted === null
      && input.stripeCustomerIdEncrypted === null
      && input.stripePaymentIntentIdEncrypted === null
      && input.stripePriceIdEncrypted === null;
    if (!privateReferencesCleared) {
      return false;
    }
    switch (input.status) {
      case HostedUsageCreditPurchaseStatus.expired:
        return input.grantSlotReleasedAt !== null && input.paidAt === null;
      case HostedUsageCreditPurchaseStatus.payment_failed:
        return isUnboundAutomaticRefill ||
          input.stripeCheckoutSessionLookupKey !== null;
      case HostedUsageCreditPurchaseStatus.fulfilled:
        return Boolean(
          input.paidAt
          && input.stripeChargeLookupKey
          && input.stripePaymentIntentLookupKey,
        );
      case HostedUsageCreditPurchaseStatus.created:
      case HostedUsageCreditPurchaseStatus.checkout_open:
      case HostedUsageCreditPurchaseStatus.payment_pending:
        return false;
    }
  }

  const hasSessionProof = Boolean(
    input.stripeCheckoutSessionIdEncrypted &&
    input.stripeCheckoutSessionLookupKey,
  );
  const hasNoSessionProof =
    input.stripeCheckoutSessionIdEncrypted === null &&
    input.stripeCheckoutSessionLookupKey === null;
  if (!hasSessionProof && !hasNoSessionProof) {
    return false;
  }

  switch (input.status) {
    case HostedUsageCreditPurchaseStatus.expired:
      return input.grantSlotReleasedAt !== null && input.paidAt === null;
    case HostedUsageCreditPurchaseStatus.payment_failed:
      // A Checkout failure releases its slot as it fails. A refill failure has
      // no provider event left, so deletion proves absence and releases it
      // while the payer's keys still exist; it is never detached holding one.
      return hasSessionProof || (
        isUnboundAutomaticRefill &&
        input.grantSlotReleasedAt !== null
      );
    case HostedUsageCreditPurchaseStatus.fulfilled:
      return Boolean(
        (hasSessionProof || hasNoSessionProof) &&
        input.paidAt &&
        input.stripeChargeIdEncrypted &&
        input.stripeChargeLookupKey &&
        input.stripePaymentIntentIdEncrypted &&
        input.stripePaymentIntentLookupKey,
      );
    case HostedUsageCreditPurchaseStatus.created:
    case HostedUsageCreditPurchaseStatus.checkout_open:
    case HostedUsageCreditPurchaseStatus.payment_pending:
      return false;
  }
}

function buildHostedUsageCreditAccountDeletionPaymentPendingError() {
  return hostedOnboardingError({
    code: "ACCOUNT_DELETION_USAGE_CREDIT_PAYMENT_PENDING",
    httpStatus: 409,
    message: "A usage-credit payment is still processing. Retry account deletion after it settles.",
    retryable: true,
  });
}

function buildHostedUsageCreditAccountDeletionUnresolvedError() {
  return hostedOnboardingError({
    code: "ACCOUNT_DELETION_USAGE_CREDIT_UNRESOLVED",
    httpStatus: 503,
    message: "A usage-credit checkout could not be safely closed. Retry account deletion.",
    retryable: true,
  });
}

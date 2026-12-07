import type { Prisma, PrismaClient } from "@prisma/client";
import type Stripe from "stripe";

import { coerceStripeObjectId } from "./billing";
import { withHostedMemberStripeMutationLock } from "./hosted-member-billing-store";
import { requireHostedStripeApiMode } from "./runtime";
import { lockHostedMemberRow, normalizeNullableString } from "./shared";
import { readHostedUsageCreditPurchaseMemberLockOrder } from "./usage-credit-purchase-reservation-lock";
import {
  HOSTED_USAGE_CREDIT_CHECKOUT_PURPOSE,
  HOSTED_USAGE_CREDIT_SAVED_CARD_PURPOSE,
  parseHostedUsageCreditCheckoutRequestPolicyVersion,
} from "./usage-credit-offers";
import {
  isHostedUsageCreditCheckoutEvent,
  isHostedUsageCreditCheckoutReleaseEvent,
  prepareHostedUsageCreditCheckoutEvent,
  reconcileHostedUsageCreditCheckoutEventTx,
  type HostedUsageCreditPreparedCheckoutEvent,
} from "./usage-credit-stripe-checkout-reconciliation";
import {
  isHostedUsageCreditDirectPaymentEvent,
  prepareHostedUsageCreditDirectPaymentEvent,
  reconcileHostedUsageCreditDirectPaymentEventTx,
  type HostedUsageCreditPreparedDirectPaymentEvent,
} from "./usage-credit-stripe-direct-payment-reconciliation";
import {
  isHostedUsageCreditFinancialReversalEvent,
  prepareHostedUsageCreditFinancialEvent,
  readHostedUsageCreditFinancialEventPaymentReferences,
  reconcileHostedUsageCreditFinancialEventTx,
  resolveHostedUsageCreditFinancialEventKind,
  type HostedUsageCreditPreparedFinancialEvent,
} from "./usage-credit-stripe-financial-reconciliation";
import {
  readHostedUsageCreditSavedCardPurchaseId,
  readStringRecord,
} from "./usage-credit-stripe-payment-proof";
import {
  buildHostedUsageCreditStripeRetryableError,
  findHostedUsageCreditPurchaseById,
  findHostedUsageCreditPurchaseByPaymentReference,
  HOSTED_USAGE_CREDIT_PURCHASE_SELECT,
  HOSTED_USAGE_CREDIT_STRIPE_PREPARATION_BUDGET,
  HostedUsageCreditStripeRetryableError,
  isHostedUsageCreditStripeRetryableError,
  isRetryableHostedUsageCreditDependencyError,
  readHostedUsageCreditStripe,
  runHostedUsageCreditDatabaseOperation,
  throwIfHostedUsageCreditPreparationAborted,
  type HostedUsageCreditPurchaseForReconciliation,
  type HostedUsageCreditPurchaseReadClient,
  type HostedUsageCreditStripePreparationContext,
  withHostedUsageCreditStripePreparationBudget,
} from "./usage-credit-stripe-reconciliation-context";

export {
  HOSTED_USAGE_CREDIT_STRIPE_PREPARATION_BUDGET,
  HostedUsageCreditStripeRetryableError,
  isHostedUsageCreditStripeRetryableError,
};

type HostedUsageCreditStripeEventCandidate = {
  beneficiaryMemberId: string;
  eventKind: "checkout" | "direct_payment" | "dispute" | "refund";
  purchaseId: string;
};

export type HostedUsageCreditStripeReconcileResult =
  | {
      handled: false;
    }
  | {
      beneficiaryMemberId: string;
      granted: boolean;
      handled: true;
      purchaseId: string;
      wakeRequired: boolean;
    }
  | {
      beneficiaryMemberId: null;
      granted: false;
      handled: true;
      purchaseId: string;
      wakeRequired: false;
    };

type HostedUsageCreditPreparedStripeEvent =
  | {
      eventKind: "checkout";
      reconciliationVersion: bigint;
      value: HostedUsageCreditPreparedCheckoutEvent;
    }
  | {
      eventKind: "direct_payment";
      reconciliationVersion: bigint;
      value: HostedUsageCreditPreparedDirectPaymentEvent;
    }
  | {
      eventKind: "dispute" | "refund";
      reconciliationVersion: bigint;
      value: HostedUsageCreditPreparedFinancialEvent;
    };

type HostedUsageCreditPreparedReconciliation =
  | {
      kind: "handled";
      result: Extract<
        HostedUsageCreditStripeReconcileResult,
        { handled: true }
      >;
    }
  | {
      kind: "unhandled";
    }
  | {
      candidate: HostedUsageCreditStripeEventCandidate;
      kind: "prepared";
      firstMemberId: string;
      prepared: HostedUsageCreditPreparedStripeEvent;
    };

export async function reconcileHostedUsageCreditStripeEvent(input: {
  event: Stripe.Event;
  prisma: PrismaClient;
}): Promise<HostedUsageCreditStripeReconcileResult> {
  const stripeMode = shouldGuardHostedUsageCreditStripeEvent(input.event)
    ? requireHostedStripeApiMode()
    : null;
  if (!stripeMode) {
    return { handled: false };
  }
  if (stripeMode.stripeLiveMode !== input.event.livemode) {
    throw new Error("Usage-credit Stripe event environment did not match.");
  }
  const preparation = await withHostedUsageCreditStripePreparationBudget({
    run: (context) => prepareHostedUsageCreditStripeReconciliation({
      context,
      event: input.event,
      prisma: input.prisma,
    }),
    stripe: stripeMode.stripe,
  });
  if (preparation.kind === "handled") {
    return preparation.result;
  }
  if (preparation.kind === "unhandled") {
    return { handled: false };
  }
  const { candidate, firstMemberId, prepared } = preparation;

  let reconciliation: Awaited<
    ReturnType<typeof reconcileHostedUsageCreditCheckoutEventTx>
  >;
  try {
    reconciliation = await withHostedMemberStripeMutationLock({
      memberId: firstMemberId,
      prisma: input.prisma,
      run: async (tx) => {
        if (firstMemberId !== candidate.beneficiaryMemberId) {
          await lockHostedMemberRow(tx, candidate.beneficiaryMemberId);
        }
        const purchase = await runHostedUsageCreditDatabaseOperation({
          read: () => tx.hostedUsageCreditPurchase.findUnique({
            select: HOSTED_USAGE_CREDIT_PURCHASE_SELECT,
            where: {
              id: candidate.purchaseId,
            },
          }),
        });
        if (
          !purchase ||
          purchase.beneficiaryMemberId !== candidate.beneficiaryMemberId
        ) {
          throw new Error(
            "Usage-credit purchase ownership changed before Stripe reconciliation.",
          );
        }
        if (
          purchase.reconciliationVersion !== prepared.reconciliationVersion ||
          await readStripeReconciliationFirstMemberId(input.event, purchase, tx) !== firstMemberId
        ) {
          throw buildHostedUsageCreditStripeRetryableError(
            new Error(
              "Usage-credit Stripe preparation became stale before reconciliation.",
            ),
          );
        }

        if (prepared.eventKind === "checkout") {
          return reconcileHostedUsageCreditCheckoutEventTx({
            event: input.event,
            expectedReconciliationVersion: prepared.reconciliationVersion,
            prepared: prepared.value,
            purchase,
            tx,
          });
        }
        if (prepared.eventKind === "direct_payment") {
          return reconcileHostedUsageCreditDirectPaymentEventTx({
            event: input.event,
            expectedReconciliationVersion: prepared.reconciliationVersion,
            prepared: prepared.value,
            purchase,
            tx,
          });
        }
        return reconcileHostedUsageCreditFinancialEventTx({
          event: input.event,
          eventKind: prepared.eventKind,
          expectedReconciliationVersion: prepared.reconciliationVersion,
          prepared: prepared.value,
          purchase,
          tx,
        });
      },
    });
  } catch (error) {
    if (isRetryableHostedUsageCreditDependencyError(error)) {
      throw buildHostedUsageCreditStripeRetryableError(error);
    }
    throw error;
  }

  return {
    beneficiaryMemberId: candidate.beneficiaryMemberId,
    granted: reconciliation.granted,
    handled: true,
    purchaseId: candidate.purchaseId,
    wakeRequired: reconciliation.wakeRequired,
  };
}

// Choose before the transaction wrapper takes its first member lock. A nested
// reservation helper cannot reorder a beneficiary lock already held by Stripe.
async function readStripeReconciliationFirstMemberId(
  event: Stripe.Event,
  purchase: HostedUsageCreditPurchaseForReconciliation,
  prisma: PrismaClient | Prisma.TransactionClient,
): Promise<string> {
  if (
    isHostedUsageCreditCheckoutReleaseEvent(event.type) &&
    purchase.payerMemberId &&
    await readHostedUsageCreditPurchaseMemberLockOrder({
      beneficiaryMemberId: purchase.beneficiaryMemberId,
      prisma,
      payerMemberId: purchase.payerMemberId,
    }) === "payer_first"
  ) {
    return purchase.payerMemberId;
  }
  return purchase.beneficiaryMemberId;
}

async function prepareHostedUsageCreditStripeReconciliation(input: {
  context: HostedUsageCreditStripePreparationContext;
  event: Stripe.Event;
  prisma: PrismaClient;
}): Promise<HostedUsageCreditPreparedReconciliation> {
  const deletedExpiredCheckout =
    await reconcileDeletedExpiredUsageCreditCheckout({
      context: input.context,
      event: input.event,
      prisma: input.prisma,
    });
  if (deletedExpiredCheckout) {
    return { kind: "handled", result: deletedExpiredCheckout };
  }
  const candidate = await resolveHostedUsageCreditStripeEventCandidate({
    context: input.context,
    event: input.event,
    prisma: input.prisma,
  });
  if (!candidate) {
    return { kind: "unhandled" };
  }
  const purchase = await findHostedUsageCreditPurchaseById({
    prisma: input.prisma,
    purchaseId: candidate.purchaseId,
  });
  throwIfHostedUsageCreditPreparationAborted(input.context.signal);
  if (purchase.beneficiaryMemberId !== candidate.beneficiaryMemberId) {
    throw new Error(
      "Usage-credit purchase ownership changed before Stripe preparation.",
    );
  }
  const prepared = await prepareHostedUsageCreditStripeEvent({
    candidate,
    context: input.context,
    event: input.event,
    prisma: input.prisma,
    purchase,
  });
  if (prepared) {
    return {
      candidate,
      kind: "prepared",
      firstMemberId: await readStripeReconciliationFirstMemberId(input.event, purchase, input.prisma),
      prepared,
    };
  }
  if (
    candidate.eventKind === "direct_payment" &&
    (
      input.event.type === "payment_intent.succeeded" ||
      input.event.type === "payment_intent.processing"
    )
  ) {
    throw buildHostedUsageCreditStripeRetryableError(
      new Error(
        "Direct usage-credit payment event arrived before its exact intent was bound.",
      ),
    );
  }
  if (candidate.eventKind === "direct_payment") {
    return {
      kind: "handled",
      result: {
        beneficiaryMemberId: candidate.beneficiaryMemberId,
        granted: false,
        handled: true,
        purchaseId: candidate.purchaseId,
        wakeRequired: false,
      },
    };
  }
  return { kind: "unhandled" };
}

async function reconcileDeletedExpiredUsageCreditCheckout(input: {
  context: HostedUsageCreditStripePreparationContext;
  event: Stripe.Event;
  prisma: HostedUsageCreditPurchaseReadClient;
}): Promise<Extract<
  HostedUsageCreditStripeReconcileResult,
  { beneficiaryMemberId: null }
> | null> {
  if (input.event.type !== "checkout.session.expired") {
    return null;
  }
  const eventSession = input.event.data.object as Stripe.Checkout.Session;
  if (
    normalizeNullableString(eventSession.metadata?.purpose) !==
      HOSTED_USAGE_CREDIT_CHECKOUT_PURPOSE
  ) {
    return null;
  }
  const purchaseId = readHostedUsageCreditPurchaseIdFromMetadata(
    eventSession.metadata,
  );
  const purchase = await runHostedUsageCreditDatabaseOperation({
    read: () => input.prisma.hostedUsageCreditPurchase.findUnique({
      select: { id: true },
      where: { id: purchaseId },
    }),
  });
  if (purchase) {
    return null;
  }

  const sessionId = normalizeNullableString(eventSession.id);
  if (!sessionId) {
    throw new Error("Deleted usage-credit expiry did not include a Session.");
  }
  const session = await readHostedUsageCreditStripe({
    context: input.context,
    operationName: "checkout.sessions.retrieve.usage-credit-reconciliation",
    read: (options) =>
      input.context.stripe.checkout.sessions.retrieve(
        sessionId,
        undefined,
        options,
      ),
  });
  const eventPolicyVersion =
    parseHostedUsageCreditCheckoutRequestPolicyVersion(
      eventSession.metadata?.policyVersion ?? "",
    );
  if (!eventPolicyVersion) {
    throw new Error(
      "Deleted usage-credit Checkout did not have a supported policy.",
    );
  }
  const expectedMetadata = {
    policyVersion: eventPolicyVersion,
    purchaseId,
    purpose: HOSTED_USAGE_CREDIT_CHECKOUT_PURPOSE,
  };
  const eventMetadata = readStringRecord(eventSession.metadata);
  const liveMetadata = readStringRecord(session.metadata);
  const metadataMatches = (metadata: Record<string, string> | null) =>
    metadata !== null &&
    Object.keys(metadata).length === Object.keys(expectedMetadata).length &&
    Object.entries(expectedMetadata).every(
      ([key, value]) => metadata[key] === value,
    );
  if (
    normalizeNullableString(session.id) !== sessionId ||
    eventSession.livemode !== input.event.livemode ||
    session.livemode !== input.event.livemode ||
    session.mode !== "payment" ||
    session.status !== "expired" ||
    session.payment_status !== "unpaid" ||
    normalizeNullableString(eventSession.client_reference_id) !== purchaseId ||
    normalizeNullableString(session.client_reference_id) !== purchaseId ||
    !metadataMatches(eventMetadata) ||
    !metadataMatches(liveMetadata)
  ) {
    throw new Error(
      "Deleted usage-credit Checkout did not have safe expired state.",
    );
  }
  return {
    beneficiaryMemberId: null,
    granted: false,
    handled: true,
    purchaseId,
    wakeRequired: false,
  };
}

async function resolveHostedUsageCreditStripeEventCandidate(input: {
  context: HostedUsageCreditStripePreparationContext;
  event: Stripe.Event;
  prisma: HostedUsageCreditPurchaseReadClient;
}): Promise<HostedUsageCreditStripeEventCandidate | null> {
  if (isHostedUsageCreditCheckoutEvent(input.event.type)) {
    const session = input.event.data.object as Stripe.Checkout.Session;
    if (
      normalizeNullableString(session.metadata?.purpose) !==
      HOSTED_USAGE_CREDIT_CHECKOUT_PURPOSE
    ) {
      return null;
    }

    const purchaseId = readHostedUsageCreditPurchaseIdFromMetadata(
      session.metadata,
    );
    const purchase = await findHostedUsageCreditPurchaseById({
      prisma: input.prisma,
      purchaseId,
    });
    return {
      beneficiaryMemberId: purchase.beneficiaryMemberId,
      eventKind: "checkout",
      purchaseId: purchase.id,
    };
  }

  if (isHostedUsageCreditDirectPaymentEvent(input.event.type)) {
    const paymentIntent = input.event.data.object as Stripe.PaymentIntent;
    const purchaseId = readHostedUsageCreditSavedCardPurchaseId(
      paymentIntent.metadata,
    );
    if (!purchaseId) {
      return null;
    }
    const purchase = await findHostedUsageCreditPurchaseById({
      prisma: input.prisma,
      purchaseId,
    });
    return {
      beneficiaryMemberId: purchase.beneficiaryMemberId,
      eventKind: "direct_payment",
      purchaseId: purchase.id,
    };
  }

  if (!isHostedUsageCreditFinancialReversalEvent(input.event.type)) {
    return null;
  }

  const {
    chargeId,
    paymentIntentId: eventPaymentIntentId,
  } = readHostedUsageCreditFinancialEventPaymentReferences(input.event);
  const indexedPurchase = await findHostedUsageCreditPurchaseByPaymentReference({
    chargeId,
    paymentIntentId: eventPaymentIntentId,
    prisma: input.prisma,
  });
  if (indexedPurchase) {
    return {
      beneficiaryMemberId: indexedPurchase.beneficiaryMemberId,
      eventKind: resolveHostedUsageCreditFinancialEventKind(input.event.type),
      purchaseId: indexedPurchase.id,
    };
  }

  const charge = chargeId
    ? await readHostedUsageCreditStripe({
        context: input.context,
        operationName: "charges.retrieve.usage-credit-reconciliation",
        read: (options) =>
          input.context.stripe.charges.retrieve(chargeId, undefined, options),
      })
    : null;
  const paymentIntentId = eventPaymentIntentId ?? coerceStripeObjectId(
    charge?.payment_intent,
  );
  const paymentIntent = paymentIntentId
    ? await readHostedUsageCreditStripe({
        context: input.context,
        operationName: "paymentIntents.retrieve.usage-credit-reconciliation",
        read: (options) =>
          input.context.stripe.paymentIntents.retrieve(
            paymentIntentId,
            undefined,
            options,
          ),
      })
    : null;
  const metadata = paymentIntent?.metadata ?? charge?.metadata;
  const purpose = normalizeNullableString(metadata?.purpose);
  if (
    purpose !== HOSTED_USAGE_CREDIT_CHECKOUT_PURPOSE &&
    purpose !== HOSTED_USAGE_CREDIT_SAVED_CARD_PURPOSE
  ) {
    return null;
  }

  const purchaseId = readHostedUsageCreditPurchaseIdFromMetadata(metadata);
  const purchase = await findHostedUsageCreditPurchaseById({
    prisma: input.prisma,
    purchaseId,
  });
  return {
    beneficiaryMemberId: purchase.beneficiaryMemberId,
    eventKind: resolveHostedUsageCreditFinancialEventKind(input.event.type),
    purchaseId: purchase.id,
  };
}

async function prepareHostedUsageCreditStripeEvent(input: {
  candidate: HostedUsageCreditStripeEventCandidate;
  context: HostedUsageCreditStripePreparationContext;
  event: Stripe.Event;
  prisma: PrismaClient;
  purchase: HostedUsageCreditPurchaseForReconciliation;
}): Promise<HostedUsageCreditPreparedStripeEvent | null> {
  if (input.candidate.eventKind === "checkout") {
    return {
      eventKind: "checkout",
      reconciliationVersion: input.purchase.reconciliationVersion,
      value: await prepareHostedUsageCreditCheckoutEvent({
        context: input.context,
        event: input.event,
        prisma: input.prisma,
        purchase: input.purchase,
      }),
    };
  }
  if (input.candidate.eventKind === "direct_payment") {
    const directPayment =
      await prepareHostedUsageCreditDirectPaymentEvent({
        context: input.context,
        event: input.event,
        prisma: input.prisma,
        purchase: input.purchase,
      });
    return directPayment ? {
      eventKind: "direct_payment",
      reconciliationVersion: input.purchase.reconciliationVersion,
      value: directPayment,
    } : null;
  }
  return {
    eventKind: input.candidate.eventKind,
    reconciliationVersion: input.purchase.reconciliationVersion,
    value: await prepareHostedUsageCreditFinancialEvent({
      context: input.context,
      event: input.event,
      eventKind: input.candidate.eventKind,
      prisma: input.prisma,
      purchase: input.purchase,
    }),
  };
}

function readHostedUsageCreditPurchaseIdFromMetadata(
  metadata: Stripe.Metadata | null | undefined,
): string {
  const purchaseId = normalizeNullableString(metadata?.purchaseId);
  if (!purchaseId) {
    throw new Error("Stripe usage-credit metadata did not include a purchase.");
  }
  return purchaseId;
}

function shouldGuardHostedUsageCreditStripeEvent(event: Stripe.Event): boolean {
  if (isHostedUsageCreditFinancialReversalEvent(event.type)) {
    return true;
  }
  if (isHostedUsageCreditDirectPaymentEvent(event.type)) {
    return readHostedUsageCreditSavedCardPurchaseId(
      (event.data.object as Stripe.PaymentIntent).metadata,
    ) !== null;
  }
  if (!isHostedUsageCreditCheckoutEvent(event.type)) {
    return false;
  }
  const session = event.data.object as Stripe.Checkout.Session;
  return normalizeNullableString(session.metadata?.purpose) ===
    HOSTED_USAGE_CREDIT_CHECKOUT_PURPOSE;
}

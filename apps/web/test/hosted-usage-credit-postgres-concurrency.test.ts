import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  HostedGroupSponsorshipAuthorizationStatus,
  HostedUsageCreditPurchaseStatus,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";
import pg from "pg";
import type Stripe from "stripe";
import { beforeAll, describe, expect, it, vi } from "vitest";

const usageCreditFinancialStripeMocks = vi.hoisted(() => ({
  stripe: {
    checkout: {
      sessions: {
        create: vi.fn(),
        list: vi.fn(),
        retrieve: vi.fn(),
        listLineItems: vi.fn(),
      },
    },
    charges: {
      retrieve: vi.fn(),
    },
    disputes: {
      list: vi.fn(),
      retrieve: vi.fn(),
    },
    paymentIntents: {
      retrieve: vi.fn(),
    },
    refunds: {
      list: vi.fn(),
      retrieve: vi.fn(),
    },
  },
}));

vi.mock("@/src/lib/hosted-onboarding/runtime", async () => {
  const actual = await vi.importActual<
    typeof import("@/src/lib/hosted-onboarding/runtime")
  >("@/src/lib/hosted-onboarding/runtime");

  return {
    ...actual,
    requireHostedStripeApiMode: () => ({
      stripe: usageCreditFinancialStripeMocks.stripe,
      stripeLiveMode: false,
    }),
  };
});

import {
  appendHostedUsageCreditGrantTx,
  grantHostedUsageCreditForPurchaseTx,
  lockHostedUsageCreditBeneficiaryTx,
  readHostedUsageCreditProjection,
  settleHostedUsageCreditForUsageTx,
} from "@/src/lib/hosted-execution/usage-credits";
import {
  HOSTED_USAGE_CREDIT_MAX_OCCUPIED_GRANT_SLOTS,
  readHostedUsageCreditGrantCapacityTx,
} from "@/src/lib/hosted-execution/usage-credit-grant-capacity";
import {
  decodeHostedMailboxStoredPayload,
} from "@/src/lib/hosted-mailbox/store";
import {
  setHostedSecureBoxStringTestCodecForTests,
} from "@/src/lib/hosted-crypto/secure-box";
import {
  bindArmedHostedUsageReferralToNewContainerTx,
  handleHostedUsageReferralGroupTool,
  HOSTED_USAGE_REFERRAL_BENEFICIARY_30D_CAP_USD_MICROS,
  HOSTED_USAGE_REFERRAL_GROUP_REWARD_USD_MICROS,
  HOSTED_USAGE_REFERRAL_PERSON_REWARD_USD_MICROS,
  HOSTED_USAGE_REFERRAL_POLICY_VERSION,
  observeHostedUsageReferralInboundTx,
  reconcileHostedUsageReferralRewardAfterCommit,
} from "@/src/lib/hosted-growth/usage-referral";
import {
  activateHostedGroupSponsorshipAuthorizationForPurchaseTx,
  admitHostedGroupSponsorshipRefillTx,
  createHostedGroupSponsorshipAuthorizationTx,
  cancelHostedGroupSponsorshipsForPayerAccountDeletionTx,
  hasHostedGroupSponsorshipPaymentAuthorityTx,
  prepareHostedGroupSponsorshipRecoveryTx,
} from "@/src/lib/hosted-groups/group-sponsorship-authorization";
import {
  createHostedExternalThreadIdentityLookupKey,
  createHostedExternalThreadLookupKey,
  createHostedPhoneLookupKey,
  createHostedStripeBillingEventLookupKey,
  createHostedStripeCustomerLookupKey,
  createHostedStripeCheckoutSessionLookupKey,
  createHostedStripePriceLookupKey,
} from "@/src/lib/hosted-onboarding/contact-privacy";
import {
  getHostedAiUsageMonthlyAllowanceUsdMicros,
} from "@/src/lib/hosted-onboarding/billing-plans";
import {
  upsertHostedMemberHomeLinqBindingTx,
} from "@/src/lib/hosted-onboarding/hosted-member-routing-store";
import { assertHostedUsageCreditPurchasesReadyForAccountDeletionTx, closeHostedUsageCreditPurchasesForAccountDeletion } from "@/src/lib/hosted-onboarding/usage-credit-purchase-account-deletion";
import {
  lockHostedUsageCreditPurchaseReservationOwnersTx,
} from "@/src/lib/hosted-onboarding/usage-credit-purchase-reservation-lock";
import { requireHostedUsageCreditLookupKey } from "@/src/lib/hosted-onboarding/usage-credit-purchase-stripe";
import { expireHostedUsageCreditCheckout } from "@/src/lib/hosted-onboarding/usage-credit-purchase-status-service";
import { persistHostedAccountDeletionCleanupTx } from "@/src/lib/hosted-privacy/account-deletion-cleanup";
import { bindHostedUsageCreditStripeReferencesTx } from "@/src/lib/hosted-onboarding/usage-credit-stripe-reconciliation-context";
import {
  isHostedUsageCreditStripeRetryableError,
  reconcileHostedUsageCreditStripeEvent,
} from "@/src/lib/hosted-onboarding/usage-credit-stripe-reconciliation";
import {
  buildHostedThreadDeliveryRoute,
  sealHostedThreadDeliveryRoute,
} from "@/src/lib/hosted-routing/thread-delivery-route";
import {
  resolveHostedAssistantNotificationDestination,
} from "@/src/lib/hosted-routing/assistant-notification-destination";
import { getHostedUsageCreditOfferDefinition } from "@/src/lib/hosted-onboarding/usage-credit-offers";
import { createPrismaClient } from "@/src/lib/prisma";

const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
const runPostgresConcurrencyProof =
  process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
const detachedDirectProofMigrationSql = readFileSync(
  new URL(
    "../prisma/migrations/20260727040000_relax_hosted_usage_credit_detached_direct_proof/migration.sql",
    import.meta.url,
  ),
  "utf8",
);
const detachedAutomaticRefillFailureMigrationSql = readFileSync(
  new URL(
    "../prisma/migrations/20260810050000_relax_detached_automatic_refill_failure/migration.sql",
    import.meta.url,
  ),
  "utf8",
);
const starterUsageMigrationSql = readFileSync(
  new URL(
    "../prisma/migrations/20260807204000_non_expiring_starter_usage/migration.sql",
    import.meta.url,
  ),
  "utf8",
);
const starterUsageConstraintMigrationStatements = [
  extractRequiredMigrationStatement(
    starterUsageMigrationSql,
    /ALTER TABLE "hosted_usage_credit_entry"[\s\S]*?NOT VALID;/u,
    "Starter usage-credit ledger checks",
  ),
  extractRequiredMigrationStatement(
    starterUsageMigrationSql,
    /ALTER TABLE "hosted_usage_credit_entry"\s+VALIDATE CONSTRAINT "hosted_usage_credit_entry_amount_direction_valid",\s+VALIDATE CONSTRAINT "hosted_usage_credit_entry_source_shape_valid";/u,
    "Starter usage-credit ledger check validation",
  ),
];
const composableUsageReferralMissionsMigrationSql = readFileSync(
  new URL(
    "../prisma/migrations/20260729190000_composable_usage_referral_missions/migration.sql",
    import.meta.url,
  ),
  "utf8",
);
const armedPolicyIndexMigrationSql =
  composableUsageReferralMissionsMigrationSql.match(
    /CREATE UNIQUE INDEX "hosted_usage_referral_one_armed_policy_per_referrer"[\s\S]*?;/,
  )?.[0];
if (!armedPolicyIndexMigrationSql) {
  throw new Error(
    "Composable usage-referral migration is missing the armed-policy index statement.",
  );
}
const purchaseGrantResynchronizationContractMigrationSql = readFileSync(
  new URL(
    "../prisma/contract-migrations/20260728031000_resynchronize_hosted_usage_credit_purchase_grants/migration.sql",
    import.meta.url,
  ),
  "utf8",
);
const grantSlotReleaseMigrationSql = readFileSync(
  new URL(
    "../prisma/migrations/20260810150000_hosted_usage_credit_grant_slot_release/migration.sql",
    import.meta.url,
  ),
  "utf8",
);
const providerFinalReservationBackfillSql = extractRequiredMigrationStatement(
  grantSlotReleaseMigrationSql,
  /UPDATE "hosted_usage_credit_purchase"[\s\S]*?;/u,
  "provider-final purchase reservation backfill",
);
const grantProjectionRuntimeMigrationStatements = [
  extractRequiredMigrationStatement(
    grantSlotReleaseMigrationSql,
    /CREATE FUNCTION enforce_hosted_usage_credit_grant_identity\(\)[\s\S]*?\$\$;/u,
    "grant identity function",
  ),
  extractRequiredMigrationStatement(
    grantSlotReleaseMigrationSql,
    /CREATE TRIGGER "hosted_usage_credit_grant_identity_insert"[\s\S]*?;/u,
    "grant identity insert trigger",
  ),
  extractRequiredMigrationStatement(
    grantSlotReleaseMigrationSql,
    /CREATE TRIGGER "hosted_usage_credit_grant_identity_update"[\s\S]*?;/u,
    "grant identity update trigger",
  ),
  extractRequiredMigrationStatement(
    grantSlotReleaseMigrationSql,
    /CREATE INDEX "hosted_usage_credit_grant_beneficiary_active_fifo_idx"[\s\S]*?;/u,
    "active grant FIFO index",
  ),
  extractRequiredMigrationStatement(
    grantSlotReleaseMigrationSql,
    /CREATE INDEX "hosted_usage_credit_purchase_beneficiary_reserved_slot_idx"[\s\S]*?;/u,
    "purchase reservation index",
  ),
];

if (
  runPostgresConcurrencyProof &&
  (!databaseUrl || !isClearlyLocalPostgresUrl(databaseUrl))
) {
  throw new Error(
    "The usage-credit PostgreSQL concurrency proof requires a local DATABASE_URL.",
  );
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

type UsageCreditFixture = {
  beneficiaryMemberId: string;
  firstClient: PrismaClient;
  observer: PrismaClient;
  payerMemberId: string;
  purchaseId: string;
  secondClient: PrismaClient;
  thirdClient: PrismaClient;
};

type PostgreSqlExplainPlanNode = {
  "Actual Rows"?: number;
  "Index Name"?: string;
  "Node Type": string;
  "Relation Name"?: string;
  Plans?: PostgreSqlExplainPlanNode[];
};

type SeededBoundedUsageCreditHistory = {
  firstActiveEntryId: string;
  historyCount: number;
  initialLedgerVersion: bigint;
  secondActiveEntryId: string;
};

type SeededFinancialRestorationCapacity = {
  charge: Stripe.Charge;
  dispute: Stripe.Dispute;
  event: Stripe.Event;
  paymentIntent: Stripe.PaymentIntent;
  refund: Stripe.Refund;
  secondActiveEntryId: string;
  targetGrantEntryId: string;
};

function defineStripeFixture<T extends { id: string; object: string }>(
  value: Pick<T, "id" | "object"> & Partial<Omit<T, "id" | "object">>,
): T {
  // Stripe response types include fields outside the reconciliation path under
  // test. Keep the partial-response assertion at this single fixture boundary.
  return value as T;
}

const transactionOptions = {
  maxWait: 10_000,
  timeout: 15_000,
} as const;

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function stringifyWarningValue(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

async function createUsageCreditFixture(input: {
  crossOwner?: boolean;
  directTerminalCrossOwner?: boolean;
  terminalCrossOwner?: boolean;
} = {}): Promise<UsageCreditFixture> {
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required for the PostgreSQL concurrency proof.");
  }

  const fixtureId = randomUUID();
  const beneficiaryMemberId = `member_usage_credit_lock_${fixtureId}`;
  const terminalCrossOwner =
    input.terminalCrossOwner || input.directTerminalCrossOwner;
  const payerMemberId = input.crossOwner || terminalCrossOwner
    ? `member_usage_credit_payer_${fixtureId}`
    : beneficiaryMemberId;
  const purchaseId = `hucp_usage_credit_lock_${fixtureId}`;
  const observer = createPrismaClient({ databaseUrl, poolMax: 1 });
  const firstClient = createPrismaClient({ databaseUrl, poolMax: 1 });
  const secondClient = createPrismaClient({ databaseUrl, poolMax: 1 });
  const thirdClient = createPrismaClient({ databaseUrl, poolMax: 1 });

  await observer.hostedMember.create({
    data: {
      billingStatus: "active",
      id: beneficiaryMemberId,
    },
  });
  if (payerMemberId !== beneficiaryMemberId) {
    await observer.hostedMember.create({
      data: {
        billingStatus: "active",
        id: payerMemberId,
      },
    });
  }
  await observer.hostedUsageCreditPurchase.create({
    data: {
      beneficiaryMemberId,
      cashAmountMinor: 500,
      cashCurrency: "usd",
      checkoutCancelUrl: "https://example.test/settings?usage=cancelled",
      checkoutExpiresAt: new Date("2026-07-16T12:30:00.000Z"),
      checkoutRequestPolicyVersion: "hosted-usage-credit-checkout-v1",
      checkoutSuccessUrl: "https://example.test/settings?usage=return",
      clientRequestKey: `request:${fixtureId}`,
      grantUsdMicros: 5_000_000n,
      id: purchaseId,
      offerCode: "usage_5_usd",
      payerMemberId,
      ...(terminalCrossOwner
        ? {
            lastReconciledAt: new Date("2026-07-16T12:05:00.000Z"),
            paidAt: new Date("2026-07-16T12:05:00.000Z"),
            remainingCreditUsdMicros: 5_000_000n,
            status: HostedUsageCreditPurchaseStatus.fulfilled,
            stripeChargeIdEncrypted: `encrypted-charge:${fixtureId}`,
            stripeChargeLookupKey: `charge-lookup:${fixtureId}`,
            ...(input.directTerminalCrossOwner
              ? {}
              : {
                  stripeCheckoutSessionIdEncrypted:
                    `encrypted-session:${fixtureId}`,
                  stripeCheckoutSessionLookupKey: `session-lookup:${fixtureId}`,
                  stripeCheckoutUrlEncrypted: `encrypted-url:${fixtureId}`,
                }),
            stripePaymentIntentIdEncrypted: `encrypted-payment-intent:${fixtureId}`,
            stripePaymentIntentLookupKey: `payment-intent-lookup:${fixtureId}`,
            terminalAt: new Date("2026-07-16T12:05:00.000Z"),
          }
        : {}),
      stripeCustomerIdEncrypted: `encrypted-customer:${fixtureId}`,
      stripeCustomerLookupKey: `customer-lookup:${fixtureId}`,
      stripeLiveMode: false,
      stripePriceIdEncrypted: `encrypted-price:${fixtureId}`,
      stripePriceLookupKey: `price-lookup:${fixtureId}`,
    },
  });

  return {
    beneficiaryMemberId,
    firstClient,
    observer,
    payerMemberId,
    purchaseId,
    secondClient,
    thirdClient,
  };
}

async function seedActivePurchaseGrantFragments(input: {
  count: number;
  fixture: UsageCreditFixture;
  grantUsdMicros?: bigint;
}): Promise<{
  entryIds: string[];
  purchaseIds: string[];
  totalUsdMicros: bigint;
}> {
  if (
    !Number.isSafeInteger(input.count)
    || input.count <= 0
    || input.count > HOSTED_USAGE_CREDIT_MAX_OCCUPIED_GRANT_SLOTS + 1
  ) {
    throw new TypeError("Active purchase-grant fixture count is out of bounds.");
  }
  const grantUsdMicros = input.grantUsdMicros ?? 1_000_000n;
  const fixtureId = randomUUID();
  const paidAt = new Date("2026-07-16T12:00:00.000Z");
  const purchaseIds = Array.from(
    { length: input.count },
    (_, index) => `hucp_settlement_${fixtureId}_${index}`,
  );
  const entryIds = Array.from(
    { length: input.count },
    (_, index) => `huce_settlement_${fixtureId}_${index}`,
  );
  const totalUsdMicros = grantUsdMicros * BigInt(input.count);

  await input.fixture.observer.$transaction(async (tx) => {
    await tx.hostedUsageCreditPurchase.createMany({
      data: purchaseIds.map((purchaseId, index) => ({
        beneficiaryMemberId: input.fixture.beneficiaryMemberId,
        cashAmountMinor: 100,
        cashCurrency: "usd",
        checkoutCancelUrl: "https://example.test/settings?usage=cancelled",
        checkoutExpiresAt: new Date("2026-07-16T13:00:00.000Z"),
        checkoutRequestPolicyVersion: "hosted-usage-credit-checkout-v1",
        checkoutSuccessUrl: "https://example.test/settings?usage=return",
        clientRequestKey: `settlement:${fixtureId}:${index}`,
        grantUsdMicros,
        id: purchaseId,
        offerCode: "usage_test_fragment",
        paidAt,
        payerMemberId: input.fixture.beneficiaryMemberId,
        remainingCreditUsdMicros: grantUsdMicros,
        status: HostedUsageCreditPurchaseStatus.fulfilled,
        stripeCustomerIdEncrypted: `encrypted-customer:${fixtureId}:${index}`,
        stripeCustomerLookupKey: `customer:${fixtureId}:${index}`,
        stripeLiveMode: false,
        stripePriceIdEncrypted: `encrypted-price:${fixtureId}:${index}`,
        stripePriceLookupKey: `price:${fixtureId}:${index}`,
        terminalAt: paidAt,
      })),
    });
    await tx.hostedUsageCreditEntry.createMany({
      data: entryIds.map((entryId, index) => ({
        amountUsdMicros: grantUsdMicros,
        beneficiaryMemberId: input.fixture.beneficiaryMemberId,
        beneficiarySequence: BigInt(index + 1),
        effectiveAt: paidAt,
        id: entryId,
        kind: "purchase_grant",
        purchaseId: purchaseIds[index],
        semanticSourceKey:
          `hosted-usage-credit:purchase:${purchaseIds[index]}:grant:v1`,
      })),
    });
    await tx.hostedUsageCreditGrant.createMany({
      data: entryIds.map((entryId, index) => ({
        beneficiaryMemberId: input.fixture.beneficiaryMemberId,
        beneficiarySequence: BigInt(index + 1),
        entryId,
        remainingUsdMicros: grantUsdMicros,
      })),
    });
    await tx.hostedMember.update({
      data: {
        usageCreditBalanceUsdMicros: totalUsdMicros,
        usageCreditLedgerVersion: BigInt(input.count),
      },
      where: { id: input.fixture.beneficiaryMemberId },
    });
  }, transactionOptions);

  return { entryIds, purchaseIds, totalUsdMicros };
}

async function seedFinancialRestorationCapacity(input: {
  fixture: UsageCreditFixture;
}): Promise<SeededFinancialRestorationCapacity> {
  const seededActive = await seedActivePurchaseGrantFragments({
    count: HOSTED_USAGE_CREDIT_MAX_OCCUPIED_GRANT_SLOTS,
    fixture: input.fixture,
  });
  const fixtureId = randomUUID().replaceAll("-", "");
  const paidAt = new Date("2026-07-16T12:00:00.000Z");
  const financialEffectiveAt = new Date("2026-07-16T12:10:00.000Z");
  const customerId = `cus_financial_${fixtureId}`;
  const priceId = `price_financial_${fixtureId}`;
  const paymentIntentId = `pi_financial_${fixtureId}`;
  const chargeId = `ch_financial_${fixtureId}`;
  const refundId = `re_financial_${fixtureId}`;
  const disputeId = `dp_financial_${fixtureId}`;
  const targetGrantEntryId = `huce_financial_grant_${fixtureId}`;
  const initialRefundEntryId = `huce_financial_refund_${fixtureId}`;
  const secondActiveEntryId = seededActive.entryIds[1];
  if (!secondActiveEntryId) {
    throw new Error("Financial restoration fixture lacked a second active grant.");
  }
  const lookupKey = (
    value: string | null,
    label: string,
  ): string => {
    if (!value) {
      throw new Error(`Financial restoration fixture lacked ${label}.`);
    }
    return value;
  };

  await input.fixture.observer.$transaction(async (tx) => {
    await tx.hostedUsageCreditPurchase.update({
      data: {
        checkoutRequestPolicyVersion: "hosted-usage-credit-checkout-v4",
        grantSlotReleasedAt: null,
        lastReconciledAt: financialEffectiveAt,
        paidAt,
        payerMemberId: null,
        reconciliationVersion: 0n,
        remainingCreditUsdMicros: 0n,
        status: HostedUsageCreditPurchaseStatus.fulfilled,
        stripeChargeIdEncrypted: null,
        stripeChargeLookupKey: lookupKey(
          createHostedStripeBillingEventLookupKey(chargeId),
          "Charge lookup key",
        ),
        stripeCheckoutSessionIdEncrypted: null,
        stripeCheckoutSessionLookupKey: null,
        stripeCheckoutUrlEncrypted: null,
        stripeCustomerIdEncrypted: null,
        stripeCustomerLookupKey: lookupKey(
          createHostedStripeCustomerLookupKey(customerId),
          "Customer lookup key",
        ),
        stripePaymentIntentIdEncrypted: null,
        stripePaymentIntentLookupKey: lookupKey(
          createHostedStripeBillingEventLookupKey(paymentIntentId),
          "PaymentIntent lookup key",
        ),
        stripePriceIdEncrypted: null,
        stripePriceLookupKey: lookupKey(
          createHostedStripePriceLookupKey(priceId),
          "Price lookup key",
        ),
        terminalAt: paidAt,
      },
      where: { id: input.fixture.purchaseId },
    });
    await tx.hostedUsageCreditEntry.create({
      data: {
        amountUsdMicros: 5_000_000n,
        beneficiaryMemberId: input.fixture.beneficiaryMemberId,
        beneficiarySequence: 33n,
        effectiveAt: paidAt,
        id: targetGrantEntryId,
        kind: "purchase_grant",
        purchaseId: input.fixture.purchaseId,
        semanticSourceKey:
          `hosted-usage-credit:purchase:${input.fixture.purchaseId}:grant:v1`,
      },
    });
    await tx.hostedUsageCreditGrant.create({
      data: {
        beneficiaryMemberId: input.fixture.beneficiaryMemberId,
        beneficiarySequence: 33n,
        entryId: targetGrantEntryId,
        remainingUsdMicros: 0n,
      },
    });
    await tx.hostedUsageCreditEntry.create({
      data: {
        amountUsdMicros: -5_000_000n,
        beneficiaryMemberId: input.fixture.beneficiaryMemberId,
        beneficiarySequence: 34n,
        effectiveAt: financialEffectiveAt,
        id: initialRefundEntryId,
        kind: "refund_adjustment",
        parentGrantEntryId: targetGrantEntryId,
        purchaseId: input.fixture.purchaseId,
        semanticSourceKey:
          `hosted-usage-credit:refund:purchase:${input.fixture.purchaseId}:net:0:to:5000000:ledger:34:v2`,
        sourceReferenceLookupKey: lookupKey(
          createHostedStripeBillingEventLookupKey(refundId),
          "Refund lookup key",
        ),
      },
    });
    await tx.hostedMember.update({
      data: {
        usageCreditBalanceUsdMicros: seededActive.totalUsdMicros,
        usageCreditLedgerVersion: 34n,
      },
      where: { id: input.fixture.beneficiaryMemberId },
    });
  }, transactionOptions);

  const paymentIntent = defineStripeFixture<Stripe.PaymentIntent>({
    amount: 500,
    amount_received: 500,
    created: Math.floor(paidAt.getTime() / 1000),
    currency: "usd",
    customer: customerId,
    id: paymentIntentId,
    latest_charge: chargeId,
    livemode: false,
    metadata: {
      policyVersion: "hosted-usage-credit-checkout-v4",
      purchaseId: input.fixture.purchaseId,
      purpose: "hosted_usage_credit_saved_card",
    },
    object: "payment_intent",
    status: "succeeded",
  });
  const charge = defineStripeFixture<Stripe.Charge>({
    amount: 500,
    amount_refunded: 0,
    created: Math.floor(paidAt.getTime() / 1000),
    currency: "usd",
    customer: customerId,
    id: chargeId,
    livemode: false,
    object: "charge",
    paid: true,
    payment_intent: paymentIntentId,
  });
  const refund = defineStripeFixture<Stripe.Refund>({
    amount: 500,
    charge: chargeId,
    created: Math.floor(financialEffectiveAt.getTime() / 1000),
    currency: "usd",
    id: refundId,
    object: "refund",
    payment_intent: paymentIntentId,
    status: "failed",
  });
  const dispute = defineStripeFixture<Stripe.Dispute>({
    amount: 500,
    balance_transactions: [
      defineStripeFixture<Stripe.BalanceTransaction>({
        amount: -500,
        currency: "usd",
        id: `txn_financial_${fixtureId}`,
        object: "balance_transaction",
        source: disputeId,
      }),
    ],
    charge: chargeId,
    created: Math.floor(financialEffectiveAt.getTime() / 1000),
    currency: "usd",
    id: disputeId,
    livemode: false,
    object: "dispute",
    payment_intent: paymentIntentId,
  });
  const event = defineStripeFixture<Stripe.Event>({
    api_version: "2025-03-31.basil",
    created: Math.floor(financialEffectiveAt.getTime() / 1000),
    data: {
      object: refund,
    },
    id: `evt_financial_${fixtureId}`,
    livemode: false,
    object: "event",
    pending_webhooks: 0,
    request: {
      id: null,
      idempotency_key: null,
    },
    type: "refund.failed",
  });

  return {
    charge,
    dispute,
    event,
    paymentIntent,
    refund,
    secondActiveEntryId,
    targetGrantEntryId,
  };
}

function configureFinancialRestorationStripe(input: {
  disputes?: Stripe.Dispute[];
  seeded: SeededFinancialRestorationCapacity;
}): void {
  const stripe = usageCreditFinancialStripeMocks.stripe;
  stripe.charges.retrieve.mockReset();
  stripe.disputes.list.mockReset();
  stripe.disputes.retrieve.mockReset();
  stripe.paymentIntents.retrieve.mockReset();
  stripe.refunds.list.mockReset();
  stripe.refunds.retrieve.mockReset();

  stripe.charges.retrieve.mockResolvedValue(input.seeded.charge);
  stripe.disputes.list.mockResolvedValue({
    data: input.disputes ?? [],
    has_more: false,
    object: "list",
    url: "/v1/disputes",
  });
  stripe.disputes.retrieve.mockResolvedValue(input.seeded.dispute);
  stripe.paymentIntents.retrieve.mockResolvedValue(input.seeded.paymentIntent);
  stripe.refunds.list.mockResolvedValue({
    data: [input.seeded.refund],
    has_more: false,
    object: "list",
    url: "/v1/refunds",
  });
  stripe.refunds.retrieve.mockResolvedValue(input.seeded.refund);
}

async function readFinancialRestorationState(input: {
  fixture: UsageCreditFixture;
  seeded: SeededFinancialRestorationCapacity;
}) {
  const [
    member,
    targetGrant,
    purchase,
    activeGrantCount,
    grantCount,
    adjustments,
  ] = await Promise.all([
    input.fixture.observer.hostedMember.findUniqueOrThrow({
      select: {
        usageCreditBalanceUsdMicros: true,
        usageCreditLedgerVersion: true,
      },
      where: { id: input.fixture.beneficiaryMemberId },
    }),
    input.fixture.observer.hostedUsageCreditGrant.findUniqueOrThrow({
      select: { remainingUsdMicros: true },
      where: { entryId: input.seeded.targetGrantEntryId },
    }),
    input.fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
      select: {
        lastReconciledAt: true,
        reconciliationVersion: true,
        remainingCreditUsdMicros: true,
      },
      where: { id: input.fixture.purchaseId },
    }),
    input.fixture.observer.hostedUsageCreditGrant.count({
      where: {
        beneficiaryMemberId: input.fixture.beneficiaryMemberId,
        remainingUsdMicros: { gt: 0n },
      },
    }),
    input.fixture.observer.hostedUsageCreditGrant.count({
      where: {
        beneficiaryMemberId: input.fixture.beneficiaryMemberId,
      },
    }),
    input.fixture.observer.hostedUsageCreditEntry.findMany({
      orderBy: { beneficiarySequence: "asc" },
      select: {
        amountUsdMicros: true,
        beneficiarySequence: true,
        kind: true,
      },
      where: {
        kind: { in: ["dispute_adjustment", "refund_adjustment"] },
        purchaseId: input.fixture.purchaseId,
      },
    }),
  ]);

  return {
    activeGrantCount,
    adjustments,
    grantCount,
    member,
    purchase,
    targetGrant,
  };
}

async function seedBoundedUsageCreditHistory(input: {
  activeGrantCount: number;
  fixture: UsageCreditFixture;
  historyCount: number;
}): Promise<SeededBoundedUsageCreditHistory> {
  if (
    !Number.isSafeInteger(input.historyCount)
    || input.historyCount < 1_000
    || !Number.isSafeInteger(input.activeGrantCount)
    || input.activeGrantCount < 2
    || input.activeGrantCount
      > HOSTED_USAGE_CREDIT_MAX_OCCUPIED_GRANT_SLOTS
  ) {
    throw new TypeError("Bounded usage-credit history fixture is invalid.");
  }

  const fixtureKey = randomUUID().replaceAll("-", "");
  const effectiveAt = new Date("2026-07-16T10:00:00.000Z");
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query({
      text: `
        WITH
        consumed AS (
          SELECT generated.series
          FROM generate_series(1, $3::integer) AS generated(series)
        ),
        released AS (
          SELECT generated.series
          FROM generate_series(1, $3::integer) AS generated(series)
        ),
        active AS (
          SELECT generated.series
          FROM generate_series(1, $4::integer) AS generated(series)
        ),
        purchase_rows AS (
          SELECT
            'hucp_history_consumed_' || $2 || '_' || consumed.series AS id,
            'history-consumed:' || $2 || ':' || consumed.series
              AS "clientRequestKey",
            'fulfilled'::"HostedUsageCreditPurchaseStatus" AS status,
            0::bigint AS "remainingUsdMicros",
            $5::timestamp(3) AS "paidAt",
            $5::timestamp(3) AS "terminalAt",
            NULL::timestamp(3) AS "grantSlotReleasedAt",
            'consumed'::text AS category
          FROM consumed

          UNION ALL

          SELECT
            'hucp_history_released_' || $2 || '_' || released.series,
            'history-released:' || $2 || ':' || released.series,
            'expired'::"HostedUsageCreditPurchaseStatus",
            0::bigint,
            NULL::timestamp(3),
            $5::timestamp(3),
            $5::timestamp(3),
            'released'::text
          FROM released

          UNION ALL

          SELECT
            'hucp_history_active_' || $2 || '_' || active.series,
            'history-active:' || $2 || ':' || active.series,
            'fulfilled'::"HostedUsageCreditPurchaseStatus",
            1000000::bigint,
            $5::timestamp(3),
            $5::timestamp(3),
            NULL::timestamp(3),
            'active'::text
          FROM active
        )
        INSERT INTO "hosted_usage_credit_purchase" (
          "id",
          "payer_member_id",
          "beneficiary_member_id",
          "offer_code",
          "cash_currency",
          "cash_amount_minor",
          "grant_usd_micros",
          "remaining_credit_usd_micros",
          "client_request_key",
          "checkout_request_policy_version",
          "status",
          "stripe_live_mode",
          "stripe_price_lookup_key",
          "stripe_price_id_encrypted",
          "stripe_customer_lookup_key",
          "stripe_customer_id_encrypted",
          "checkout_success_url",
          "checkout_cancel_url",
          "checkout_expires_at",
          "paid_at",
          "terminal_at",
          "grant_slot_released_at",
          "last_reconciled_at",
          "created_at",
          "updated_at"
        )
        SELECT
          purchase_rows.id,
          $1,
          $1,
          'usage_history_fixture',
          'usd',
          100,
          1000000,
          purchase_rows."remainingUsdMicros",
          purchase_rows."clientRequestKey",
          'hosted-usage-credit-checkout-v1',
          purchase_rows.status,
          false,
          'price:' || purchase_rows.category || ':' || purchase_rows.id,
          'encrypted-price:' || purchase_rows.id,
          'customer:' || purchase_rows.category || ':' || purchase_rows.id,
          'encrypted-customer:' || purchase_rows.id,
          'https://example.test/settings?usage=return',
          'https://example.test/settings?usage=cancelled',
          $5::timestamp(3) + INTERVAL '1 hour',
          purchase_rows."paidAt",
          purchase_rows."terminalAt",
          purchase_rows."grantSlotReleasedAt",
          purchase_rows."terminalAt",
          $5::timestamp(3),
          $5::timestamp(3)
        FROM purchase_rows
      `,
      values: [
        input.fixture.beneficiaryMemberId,
        fixtureKey,
        input.historyCount,
        input.activeGrantCount,
        effectiveAt,
      ],
    });
    await client.query({
      text: `
        WITH
        consumed AS (
          SELECT generated.series
          FROM generate_series(1, $3::integer) AS generated(series)
        ),
        active AS (
          SELECT generated.series
          FROM generate_series(1, $4::integer) AS generated(series)
        ),
        entry_rows AS (
          SELECT
            'huce_history_consumed_' || $2 || '_' || consumed.series AS id,
            consumed.series::bigint AS "beneficiarySequence",
            'purchase_grant'::"HostedUsageCreditEntryKind" AS kind,
            1000000::bigint AS "amountUsdMicros",
            'history:grant:consumed:' || $2 || ':' || consumed.series
              AS "semanticSourceKey",
            'hucp_history_consumed_' || $2 || '_' || consumed.series
              AS "purchaseId",
            NULL::text AS "parentGrantEntryId",
            NULL::text AS "sourceUsageId"
          FROM consumed

          UNION ALL

          SELECT
            'huce_history_debit_' || $2 || '_' || consumed.series,
            $3::bigint + consumed.series,
            'usage_debit'::"HostedUsageCreditEntryKind",
            -1000000::bigint,
            'history:debit:consumed:' || $2 || ':' || consumed.series,
            'hucp_history_consumed_' || $2 || '_' || consumed.series,
            'huce_history_consumed_' || $2 || '_' || consumed.series,
            'usage_history_consumed_' || $2 || '_' || consumed.series
          FROM consumed

          UNION ALL

          SELECT
            'huce_history_active_' || $2 || '_' || active.series,
            ($3::bigint * 2) + active.series,
            'purchase_grant'::"HostedUsageCreditEntryKind",
            1000000::bigint,
            'history:grant:active:' || $2 || ':' || active.series,
            'hucp_history_active_' || $2 || '_' || active.series,
            NULL::text,
            NULL::text
          FROM active
        )
        INSERT INTO "hosted_usage_credit_entry" (
          "id",
          "beneficiary_member_id",
          "beneficiary_sequence",
          "kind",
          "amount_usd_micros",
          "effective_at",
          "semantic_source_key",
          "purchase_id",
          "parent_grant_entry_id",
          "source_usage_id",
          "created_at"
        )
        SELECT
          entry_rows.id,
          $1,
          entry_rows."beneficiarySequence",
          entry_rows.kind,
          entry_rows."amountUsdMicros",
          $5::timestamp(3),
          entry_rows."semanticSourceKey",
          entry_rows."purchaseId",
          entry_rows."parentGrantEntryId",
          entry_rows."sourceUsageId",
          $5::timestamp(3)
        FROM entry_rows
      `,
      values: [
        input.fixture.beneficiaryMemberId,
        fixtureKey,
        input.historyCount,
        input.activeGrantCount,
        effectiveAt,
      ],
    });
    await client.query({
      text: `
        WITH
        consumed AS (
          SELECT generated.series
          FROM generate_series(1, $3::integer) AS generated(series)
        ),
        active AS (
          SELECT generated.series
          FROM generate_series(1, $4::integer) AS generated(series)
        ),
        grant_rows AS (
          SELECT
            'huce_history_consumed_' || $2 || '_' || consumed.series AS id,
            consumed.series::bigint AS "beneficiarySequence",
            0::bigint AS "remainingUsdMicros"
          FROM consumed

          UNION ALL

          SELECT
            'huce_history_active_' || $2 || '_' || active.series,
            ($3::bigint * 2) + active.series,
            1000000::bigint
          FROM active
        )
        INSERT INTO "hosted_usage_credit_grant" (
          "entry_id",
          "beneficiary_member_id",
          "beneficiary_sequence",
          "remaining_usd_micros",
          "created_at",
          "updated_at"
        )
        SELECT
          grant_rows.id,
          $1,
          grant_rows."beneficiarySequence",
          grant_rows."remainingUsdMicros",
          $5::timestamp(3),
          $5::timestamp(3)
        FROM grant_rows
      `,
      values: [
        input.fixture.beneficiaryMemberId,
        fixtureKey,
        input.historyCount,
        input.activeGrantCount,
        effectiveAt,
      ],
    });
    await client.query({
      text: `
        UPDATE "hosted_member"
        SET
          "usage_credit_balance_usd_micros" = $3::bigint * 1000000,
          "usage_credit_ledger_version" = ($2::bigint * 2) + $3::bigint,
          "updated_at" = $4::timestamp(3)
        WHERE "id" = $1
      `,
      values: [
        input.fixture.beneficiaryMemberId,
        input.historyCount,
        input.activeGrantCount,
        effectiveAt,
      ],
    });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }

  return {
    firstActiveEntryId: `huce_history_active_${fixtureKey}_1`,
    historyCount: input.historyCount,
    initialLedgerVersion:
      (BigInt(input.historyCount) * 2n) + BigInt(input.activeGrantCount),
    secondActiveEntryId: `huce_history_active_${fixtureKey}_2`,
  };
}

function findPostgreSqlPlanNode(
  root: PostgreSqlExplainPlanNode,
  predicate: (node: PostgreSqlExplainPlanNode) => boolean,
): PostgreSqlExplainPlanNode | null {
  if (predicate(root)) {
    return root;
  }
  for (const child of root.Plans ?? []) {
    const match = findPostgreSqlPlanNode(child, predicate);
    if (match) {
      return match;
    }
  }
  return null;
}

function readPostgreSqlExplainRoot(
  rows: Array<{ "QUERY PLAN": unknown }>,
): PostgreSqlExplainPlanNode {
  const document = rows[0]?.["QUERY PLAN"];
  if (
    !Array.isArray(document)
    || typeof document[0] !== "object"
    || document[0] === null
    || !("Plan" in document[0])
  ) {
    throw new Error("PostgreSQL EXPLAIN returned an invalid JSON document.");
  }
  return (document[0] as { Plan: PostgreSqlExplainPlanNode }).Plan;
}

async function createRewardedUsageReferralFixture(input: {
  beneficiaryMemberId: string;
  observer: PrismaClient;
  rewardUsdMicros: bigint;
}): Promise<string> {
  const fixtureId = randomUUID();
  const referralId = `hur_settlement_${fixtureId}`;
  const armedAt = new Date("2026-07-16T11:00:00.000Z");
  const targetBoundAt = new Date("2026-07-16T11:05:00.000Z");
  const qualifiedAt = new Date("2026-07-16T11:10:00.000Z");

  await input.observer.hostedUsageReferral.create({
    data: {
      armedAt,
      beneficiaryMemberId: input.beneficiaryMemberId,
      expiresAt: new Date("2026-07-17T11:00:00.000Z"),
      id: referralId,
      policyCode: "new_person_activation_v1",
      policyVersion: HOSTED_USAGE_REFERRAL_POLICY_VERSION,
      qualifiedAt,
      referrerMemberId: input.beneficiaryMemberId,
      referrerSubjectKey: "authenticated-member",
      rewardedAt: new Date("2026-07-16T11:15:00.000Z"),
      rewardUsdMicros: input.rewardUsdMicros,
      status: "rewarded",
      targetBoundAt,
    },
  });

  return referralId;
}

async function cleanupUsageCreditFixture(
  fixture: UsageCreditFixture,
  input: { referralIds?: string[] } = {},
): Promise<void> {
  try {
    await fixture.observer.hostedUsageCreditGrant.deleteMany({
      where: { beneficiaryMemberId: fixture.beneficiaryMemberId },
    });
    await fixture.observer.hostedUsageCreditEntry.deleteMany({
      where: { beneficiaryMemberId: fixture.beneficiaryMemberId },
    });
    if (input.referralIds && input.referralIds.length > 0) {
      await fixture.observer.hostedUsageReferral.deleteMany({
        where: { id: { in: input.referralIds } },
      });
    }
    await fixture.observer.hostedUsageCreditPurchase.deleteMany({
      where: { beneficiaryMemberId: fixture.beneficiaryMemberId },
    });
    await fixture.observer.hostedMember.deleteMany({
      where: {
        id: {
          in: [...new Set([
            fixture.beneficiaryMemberId,
            fixture.payerMemberId,
          ])],
        },
      },
    });
  } finally {
    await Promise.all([
      fixture.firstClient.$disconnect(),
      fixture.secondClient.$disconnect(),
      fixture.thirdClient.$disconnect(),
      fixture.observer.$disconnect(),
    ]);
  }
}

async function readBackendPid(tx: Prisma.TransactionClient): Promise<number> {
  const rows = await tx.$queryRaw<Array<{ pid: number }>>`
    SELECT pg_backend_pid() AS pid
  `;
  const pid = rows[0]?.pid;
  if (typeof pid !== "number") {
    throw new Error("Expected a PostgreSQL backend pid.");
  }
  return pid;
}

async function waitForBlockedBackend(input: {
  observer: PrismaClient;
  pid: number;
}): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const rows = await input.observer.$queryRaw<Array<{ blocked: boolean }>>`
      SELECT cardinality(pg_blocking_pids(${input.pid})) > 0 AS blocked
    `;
    if (rows[0]?.blocked === true) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Expected the PostgreSQL transaction to wait on a held lock.");
}

function extractRequiredMigrationStatement(
  migrationSql: string,
  pattern: RegExp,
  label: string,
): string {
  const statement = migrationSql.match(pattern)?.[0];
  if (!statement) {
    throw new Error(`Grant-slot migration is missing ${label}.`);
  }
  return statement;
}

async function applyGrantProjectionRuntimeMigration(
  client: pg.Client,
): Promise<void> {
  await client.query(`
    DROP TRIGGER IF EXISTS "hosted_usage_credit_grant_identity_insert"
      ON "hosted_usage_credit_grant";
    DROP TRIGGER IF EXISTS "hosted_usage_credit_grant_identity_update"
      ON "hosted_usage_credit_grant";
    DROP FUNCTION IF EXISTS enforce_hosted_usage_credit_grant_identity();
    DROP INDEX IF EXISTS
      "hosted_usage_credit_grant_beneficiary_active_fifo_idx";
    DROP INDEX IF EXISTS
      "hosted_usage_credit_purchase_beneficiary_reserved_slot_idx";
  `);
  for (const statement of grantProjectionRuntimeMigrationStatements) {
    await client.query(statement);
  }
}

async function applyPurchaseGrantResynchronizationContractMigration(
  client: pg.Client,
): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query(
      purchaseGrantResynchronizationContractMigrationSql,
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

function isClearlyLocalPostgresUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    return false;
  }
  const hostOverrides = parsed.searchParams.getAll("host");
  if (hostOverrides.length > 1) {
    return false;
  }
  const effectiveHost = (hostOverrides[0] || parsed.hostname).toLowerCase();
  return ["127.0.0.1", "::1", "[::1]", "localhost"].includes(effectiveHost)
    || effectiveHost.startsWith("/");
}

describe.skipIf(!runPostgresConcurrencyProof)(
  "hosted usage-credit PostgreSQL serialization",
  () => {
    beforeAll(async () => {
      const client = new pg.Client({ connectionString: databaseUrl });
      await client.connect();
      try {
        await client.query(detachedDirectProofMigrationSql);
        await client.query(detachedAutomaticRefillFailureMigrationSql);
        for (const statement of starterUsageConstraintMigrationStatements) {
          await client.query(statement);
        }
        await applyGrantProjectionRuntimeMigration(client);
        const armedPolicyIndex = await client.query<{ present: boolean }>(`
          SELECT EXISTS (
            SELECT 1
            FROM pg_indexes
            WHERE schemaname = current_schema()
              AND indexname =
                'hosted_usage_referral_one_armed_policy_per_referrer'
          ) AS "present"
        `);
        if (armedPolicyIndex.rows[0]?.present !== true) {
          await client.query(armedPolicyIndexMigrationSql);
        }
      } finally {
        await client.end();
      }
    });

    it("backfills only historically provider-verifiable expired reservations", async () => {
      const fixture = await createUsageCreditFixture({ crossOwner: true });
      const fixtureKey = randomUUID().replaceAll("-", "");
      const terminalAt = new Date("2026-07-16T12:30:00.000Z");
      const reconciledAt = new Date("2026-07-16T12:31:00.000Z");
      const ids = {
        exactAbsentSession: `hucp_backfill_absent_${fixtureKey}`,
        exactIntent: `hucp_backfill_intent_${fixtureKey}`,
        exactSession: `hucp_backfill_session_${fixtureKey}`,
        localExpiry: `hucp_backfill_local_${fixtureKey}`,
        recoverableFailure: `hucp_backfill_failure_${fixtureKey}`,
      } as const;
      const rollback = new Error("rollback provider-final backfill proof");

      try {
        await expect(fixture.observer.$transaction(async (tx) => {
          const basePurchase = (
            id: string,
            suffix: string,
          ): Prisma.HostedUsageCreditPurchaseCreateManyInput => ({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            cashAmountMinor: 500,
            cashCurrency: "usd",
            checkoutCancelUrl: "https://example.test/settings?usage=cancelled",
            checkoutExpiresAt: new Date("2026-07-16T12:15:00.000Z"),
            checkoutRequestPolicyVersion: "hosted-usage-credit-checkout-v1",
            checkoutSuccessUrl: "https://example.test/settings?usage=return",
            clientRequestKey: `backfill:${fixtureKey}:${suffix}`,
            grantUsdMicros: 5_000_000n,
            id,
            offerCode: "usage_5_usd",
            payerMemberId: fixture.payerMemberId,
            status: HostedUsageCreditPurchaseStatus.expired,
            stripeCustomerIdEncrypted: `encrypted-customer:${fixtureKey}`,
            stripeCustomerLookupKey: `customer:${fixtureKey}`,
            stripeLiveMode: false,
            stripePriceIdEncrypted: `encrypted-price:${fixtureKey}`,
            stripePriceLookupKey: `price:${fixtureKey}`,
            terminalAt,
          });
          const authorizationId = `hgsa_backfill_${fixtureKey}`;
          const periodStartedAt = new Date("2026-07-01T00:00:00.000Z");
          await tx.hostedGroupSponsorshipAuthorization.create({
            data: {
              anchorDay: 1,
              anchorEndOfMonth: false,
              beneficiaryMemberId: fixture.beneficiaryMemberId,
              id: authorizationId,
              monthlyCapMinor: 1_000,
              payerMemberId: fixture.payerMemberId,
              periodEndsAt: new Date("2026-08-01T00:00:00.000Z"),
              periodStartedAt,
              status: HostedGroupSponsorshipAuthorizationStatus.active,
            },
          });
          await tx.hostedUsageCreditPurchase.createMany({
            data: [
              {
                ...basePurchase(ids.exactSession, "session"),
                stripeCheckoutSessionLookupKey: `session:${fixtureKey}`,
              },
              {
                ...basePurchase(ids.exactIntent, "intent"),
                lastReconciledAt: reconciledAt,
                payerMemberId: null,
                stripeCustomerIdEncrypted: null,
                stripePaymentIntentLookupKey: `payment-intent:${fixtureKey}`,
                stripePriceIdEncrypted: null,
              },
              {
                ...basePurchase(ids.exactAbsentSession, "absent"),
                lastReconciledAt: reconciledAt,
              },
              {
                ...basePurchase(ids.localExpiry, "local"),
                groupSponsorshipAuthorizationId: authorizationId,
                groupSponsorshipChargeOrdinal: 1,
                groupSponsorshipPeriodStartedAt: periodStartedAt,
                lastReconciledAt: reconciledAt,
              },
              {
                ...basePurchase(ids.recoverableFailure, "failure"),
                lastReconciledAt: reconciledAt,
                status: HostedUsageCreditPurchaseStatus.payment_failed,
                stripeCheckoutSessionIdEncrypted:
                  `encrypted-failed-session:${fixtureKey}`,
                stripeCheckoutSessionLookupKey: `failed-session:${fixtureKey}`,
              },
            ],
          });

          await tx.$executeRawUnsafe(providerFinalReservationBackfillSql);
          await tx.$executeRawUnsafe(providerFinalReservationBackfillSql);
          const rows = await tx.hostedUsageCreditPurchase.findMany({
            orderBy: { id: "asc" },
            select: { grantSlotReleasedAt: true, id: true },
            where: { id: { in: Object.values(ids) } },
          });
          expect(rows).toEqual([
            {
              grantSlotReleasedAt: reconciledAt,
              id: ids.exactAbsentSession,
            },
            { grantSlotReleasedAt: reconciledAt, id: ids.exactIntent },
            { grantSlotReleasedAt: terminalAt, id: ids.exactSession },
            { grantSlotReleasedAt: null, id: ids.recoverableFailure },
            { grantSlotReleasedAt: null, id: ids.localExpiry },
          ].sort((left, right) => left.id.localeCompare(right.id)));
          throw rollback;
        }, transactionOptions)).rejects.toBe(rollback);
      } finally {
        await cleanupUsageCreditFixture(fixture);
      }
    });

    it("installs validated amount and source checks for every database enum kind", async () => {
      const client = new pg.Client({ connectionString: databaseUrl });
      await client.connect();
      try {
        const enumResult = await client.query<{ enumLabel: string }>(`
          SELECT enum_value.enumlabel AS "enumLabel"
          FROM pg_type AS enum_type
          INNER JOIN pg_enum AS enum_value
            ON enum_value.enumtypid = enum_type.oid
          WHERE enum_type.typname = 'HostedUsageCreditEntryKind'
          ORDER BY enum_value.enumsortorder
        `);
        const constraintResult = await client.query<{
          convalidated: boolean;
          definition: string;
          name: string;
        }>(`
          SELECT
            constraint_row.conname AS "name",
            constraint_row.convalidated AS "convalidated",
            pg_get_constraintdef(constraint_row.oid, true) AS "definition"
          FROM pg_constraint AS constraint_row
          WHERE constraint_row.conrelid = 'hosted_usage_credit_entry'::regclass
            AND constraint_row.conname IN (
              'hosted_usage_credit_entry_amount_direction_valid',
              'hosted_usage_credit_entry_source_shape_valid'
            )
          ORDER BY constraint_row.conname
        `);
        const constraintsByName = new Map(
          constraintResult.rows.map((row) => [row.name, row]),
        );
        const enumLabels = enumResult.rows.map(({ enumLabel }) => enumLabel);

        expect(new Set(enumLabels)).toEqual(new Set([
          "starter_grant",
          "purchase_grant",
          "referral_grant",
          "usage_debit",
          "refund_adjustment",
          "dispute_adjustment",
        ]));
        expect([...constraintsByName.keys()]).toEqual([
          "hosted_usage_credit_entry_amount_direction_valid",
          "hosted_usage_credit_entry_source_shape_valid",
        ]);
        for (const constraint of constraintsByName.values()) {
          expect(constraint.convalidated).toBe(true);
          for (const enumLabel of enumLabels) {
            expect(constraint.definition).toContain(`'${enumLabel}'`);
          }
        }
      } finally {
        await client.end();
      }
    });

    it("resynchronizes purchase grant projections without touching referral grants and is replay-safe", async () => {
      const fixtureId = randomUUID();
      const memberId = `member_usage_credit_resync_${fixtureId}`;
      const missingPurchaseId = `hucp_resync_missing_${fixtureId}`;
      const stalePurchaseId = `hucp_resync_stale_${fixtureId}`;
      const missingEntryId = `huce_resync_missing_${fixtureId}`;
      const staleEntryId = `huce_resync_stale_${fixtureId}`;
      const referralId = `hur_resync_${fixtureId}`;
      const referralEntryId = `huce_resync_referral_${fixtureId}`;
      const observer = createPrismaClient({ databaseUrl, poolMax: 1 });
      const now = new Date();
      const targetBoundAt = new Date(now.getTime() - 3 * 60_000);
      const qualifiedAt = new Date(now.getTime() - 2 * 60_000);
      const rewardedAt = new Date(now.getTime() - 60_000);
      let referralGrantBefore: {
        beneficiaryMemberId: string;
        beneficiarySequence: bigint;
        createdAt: Date;
        remainingUsdMicros: bigint;
        updatedAt: Date;
      } | null = null;

      try {
        await observer.hostedMember.create({
          data: { billingStatus: "active", id: memberId },
        });
        await observer.hostedUsageCreditPurchase.createMany({
          data: [
            {
              beneficiaryMemberId: memberId,
              cashAmountMinor: 500,
              cashCurrency: "usd",
              checkoutCancelUrl: "https://example.test/settings?usage=cancelled",
              checkoutExpiresAt: new Date(now.getTime() + 60 * 60_000),
              checkoutRequestPolicyVersion: "hosted-usage-credit-checkout-v1",
              checkoutSuccessUrl: "https://example.test/settings?usage=return",
              clientRequestKey: `resync-missing:${fixtureId}`,
              grantUsdMicros: 5_000_000n,
              id: missingPurchaseId,
              offerCode: "usage_5_usd",
              payerMemberId: memberId,
              remainingCreditUsdMicros: 4_000_000n,
              status: HostedUsageCreditPurchaseStatus.fulfilled,
              stripeCustomerIdEncrypted:
                `encrypted-customer-missing:${fixtureId}`,
              stripeCustomerLookupKey: `customer-missing:${fixtureId}`,
              stripeLiveMode: false,
              stripePriceIdEncrypted: `encrypted-price-missing:${fixtureId}`,
              stripePriceLookupKey: `price-missing:${fixtureId}`,
            },
            {
              beneficiaryMemberId: memberId,
              cashAmountMinor: 500,
              cashCurrency: "usd",
              checkoutCancelUrl: "https://example.test/settings?usage=cancelled",
              checkoutExpiresAt: new Date(now.getTime() + 60 * 60_000),
              checkoutRequestPolicyVersion: "hosted-usage-credit-checkout-v1",
              checkoutSuccessUrl: "https://example.test/settings?usage=return",
              clientRequestKey: `resync-stale:${fixtureId}`,
              grantUsdMicros: 5_000_000n,
              id: stalePurchaseId,
              offerCode: "usage_5_usd",
              payerMemberId: memberId,
              remainingCreditUsdMicros: 3_000_000n,
              status: HostedUsageCreditPurchaseStatus.fulfilled,
              stripeCustomerIdEncrypted:
                `encrypted-customer-stale:${fixtureId}`,
              stripeCustomerLookupKey: `customer-stale:${fixtureId}`,
              stripeLiveMode: false,
              stripePriceIdEncrypted: `encrypted-price-stale:${fixtureId}`,
              stripePriceLookupKey: `price-stale:${fixtureId}`,
            },
          ],
        });
        await observer.hostedUsageReferral.create({
          data: {
            armedAt: new Date(now.getTime() - 4 * 60_000),
            beneficiaryMemberId: memberId,
            expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
            id: referralId,
            policyCode: "new_person_activation_v1",
            policyVersion: HOSTED_USAGE_REFERRAL_POLICY_VERSION,
            qualifiedAt,
            referrerMemberId: memberId,
            referrerSubjectKey: "authenticated-member",
            rewardedAt,
            rewardUsdMicros:
              HOSTED_USAGE_REFERRAL_PERSON_REWARD_USD_MICROS,
            status: "rewarded",
            targetBoundAt,
          },
        });
        await observer.hostedUsageCreditEntry.createMany({
          data: [
            {
              amountUsdMicros: 5_000_000n,
              beneficiaryMemberId: memberId,
              beneficiarySequence: 1n,
              effectiveAt: now,
              id: missingEntryId,
              kind: "purchase_grant",
              purchaseId: missingPurchaseId,
              semanticSourceKey: `purchase:${missingPurchaseId}`,
            },
            {
              amountUsdMicros: 5_000_000n,
              beneficiaryMemberId: memberId,
              beneficiarySequence: 2n,
              effectiveAt: now,
              id: staleEntryId,
              kind: "purchase_grant",
              purchaseId: stalePurchaseId,
              semanticSourceKey: `purchase:${stalePurchaseId}`,
            },
            {
              amountUsdMicros:
                HOSTED_USAGE_REFERRAL_PERSON_REWARD_USD_MICROS,
              beneficiaryMemberId: memberId,
              beneficiarySequence: 3n,
              effectiveAt: now,
              id: referralEntryId,
              kind: "referral_grant",
              referralId,
              semanticSourceKey: `referral:${referralId}`,
            },
          ],
        });
        await observer.hostedUsageCreditGrant.createMany({
          data: [
            {
              beneficiaryMemberId: memberId,
              beneficiarySequence: 2n,
              entryId: staleEntryId,
              remainingUsdMicros: 1_000_000n,
            },
            {
              beneficiaryMemberId: memberId,
              beneficiarySequence: 3n,
              entryId: referralEntryId,
              remainingUsdMicros:
                HOSTED_USAGE_REFERRAL_PERSON_REWARD_USD_MICROS,
            },
          ],
        });
        referralGrantBefore =
          await observer.hostedUsageCreditGrant.findUniqueOrThrow({
            select: {
              beneficiaryMemberId: true,
              beneficiarySequence: true,
              createdAt: true,
              remainingUsdMicros: true,
              updatedAt: true,
            },
            where: { entryId: referralEntryId },
          });

        const client = new pg.Client({ connectionString: databaseUrl });
        await client.connect();
        try {
          await applyPurchaseGrantResynchronizationContractMigration(client);
          await applyPurchaseGrantResynchronizationContractMigration(client);
          await expect(client.query({
            text: `
              UPDATE "hosted_usage_credit_grant"
              SET "beneficiary_sequence" = "beneficiary_sequence" + 1
              WHERE "entry_id" = $1
            `,
            values: [missingEntryId],
          })).rejects.toThrow(
            "Hosted usage-credit grant canonical identity is immutable.",
          );
        } finally {
          await client.end();
        }

        await expect(observer.hostedUsageCreditGrant.findMany({
          orderBy: { entryId: "asc" },
          select: {
            beneficiaryMemberId: true,
            beneficiarySequence: true,
            entryId: true,
            remainingUsdMicros: true,
          },
          where: {
            entryId: {
              in: [missingEntryId, staleEntryId, referralEntryId],
            },
          },
        })).resolves.toEqual([
          {
            beneficiaryMemberId: memberId,
            beneficiarySequence: 1n,
            entryId: missingEntryId,
            remainingUsdMicros: 4_000_000n,
          },
          {
            beneficiaryMemberId: memberId,
            beneficiarySequence: 3n,
            entryId: referralEntryId,
            remainingUsdMicros:
              HOSTED_USAGE_REFERRAL_PERSON_REWARD_USD_MICROS,
          },
          {
            beneficiaryMemberId: memberId,
            beneficiarySequence: 2n,
            entryId: staleEntryId,
            remainingUsdMicros: 3_000_000n,
          },
        ]);
        await expect(
          observer.hostedUsageCreditGrant.findUniqueOrThrow({
            select: {
              beneficiaryMemberId: true,
              beneficiarySequence: true,
              createdAt: true,
              remainingUsdMicros: true,
              updatedAt: true,
            },
            where: { entryId: referralEntryId },
          }),
        ).resolves.toEqual(referralGrantBefore);
      } finally {
        await observer.hostedUsageCreditGrant.deleteMany({
          where: {
            entryId: { in: [missingEntryId, staleEntryId, referralEntryId] },
          },
        });
        await observer.hostedUsageCreditEntry.deleteMany({
          where: {
            id: { in: [missingEntryId, staleEntryId, referralEntryId] },
          },
        });
        await observer.hostedUsageReferral.deleteMany({
          where: { id: referralId },
        });
        await observer.hostedUsageCreditPurchase.deleteMany({
          where: { id: { in: [missingPurchaseId, stalePurchaseId] } },
        });
        await observer.hostedMember.deleteMany({ where: { id: memberId } });
        await observer.$disconnect();
      }
    });

    it("waits for an in-flight debit before resynchronizing purchase grant projections", async () => {
      const fixture = await createUsageCreditFixture();
      const paidAt = new Date("2026-07-16T12:12:00.000Z");
      const debitApplied = createDeferred();
      const releaseDebit = createDeferred();
      const resyncClient = new pg.Client({ connectionString: databaseUrl });
      let debitTransaction: Promise<Awaited<ReturnType<
        typeof settleHostedUsageCreditForUsageTx
      >>> | null = null;
      let resync: Promise<void> | null = null;

      try {
        await fixture.firstClient.$transaction((tx) =>
          grantHostedUsageCreditForPurchaseTx({
            paidAt,
            purchaseId: fixture.purchaseId,
            tx,
          }), transactionOptions
        );
        debitTransaction = fixture.secondClient.$transaction(async (tx) => {
          const result = await settleHostedUsageCreditForUsageTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            debitUsdMicros: 1_000_000n,
            effectiveAt: new Date("2026-07-16T12:13:00.000Z"),
            sourceUsageId: `usage_resync_race_${randomUUID()}`,
            tx,
          });
          debitApplied.resolve();
          await releaseDebit.promise;
          return result;
        }, transactionOptions);
        await Promise.race([debitApplied.promise, debitTransaction]);

        await resyncClient.connect();
        const pidResult = await resyncClient.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid",
        );
        const resyncPid = pidResult.rows[0]?.pid;
        if (typeof resyncPid !== "number") {
          throw new Error("Expected a contract-migration PostgreSQL backend pid.");
        }
        resync =
          applyPurchaseGrantResynchronizationContractMigration(resyncClient);
        await waitForBlockedBackend({
          observer: fixture.observer,
          pid: resyncPid,
        });

        releaseDebit.resolve();
        await expect(debitTransaction).resolves.toMatchObject({
          debitedUsdMicros: 1_000_000n,
        });
        await expect(resync).resolves.toBeUndefined();

        await expect(Promise.all([
          fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
            select: { remainingCreditUsdMicros: true },
            where: { id: fixture.purchaseId },
          }),
          fixture.observer.hostedUsageCreditGrant.findFirstOrThrow({
            select: { remainingUsdMicros: true },
            where: {
              entry: {
                kind: "purchase_grant",
                purchaseId: fixture.purchaseId,
              },
            },
          }),
          fixture.observer.hostedUsageCreditEntry.count({
            where: {
              kind: "usage_debit",
              purchaseId: fixture.purchaseId,
            },
          }),
        ])).resolves.toEqual([
          { remainingCreditUsdMicros: 4_000_000n },
          { remainingUsdMicros: 4_000_000n },
          1,
        ]);
      } finally {
        releaseDebit.resolve();
        await Promise.allSettled([
          ...(debitTransaction ? [debitTransaction] : []),
          ...(resync ? [resync] : []),
        ]);
        await resyncClient.end().catch(() => undefined);
        await cleanupUsageCreditFixture(fixture);
      }
    });

    it("grants one ledger entry when two grant replays race", async () => {
      const fixture = await createUsageCreditFixture();
      const paidAt = new Date("2026-07-16T12:01:00.000Z");
      const firstGranted = createDeferred();
      const releaseFirstGrant = createDeferred();
      const replayPid = createDeferred<number>();
      let replayTransaction: Promise<Awaited<ReturnType<
        typeof grantHostedUsageCreditForPurchaseTx
      >>> | null = null;
      const firstTransaction = fixture.firstClient.$transaction(async (tx) => {
        const grant = await grantHostedUsageCreditForPurchaseTx({
          paidAt,
          purchaseId: fixture.purchaseId,
          tx,
        });
        firstGranted.resolve();
        await releaseFirstGrant.promise;
        return grant;
      }, transactionOptions);

      try {
        await Promise.race([firstGranted.promise, firstTransaction]);
        replayTransaction = fixture.secondClient.$transaction(async (tx) => {
          replayPid.resolve(await readBackendPid(tx));
          return grantHostedUsageCreditForPurchaseTx({
            paidAt,
            purchaseId: fixture.purchaseId,
            tx,
          });
        }, transactionOptions);

        await waitForBlockedBackend({
          observer: fixture.observer,
          pid: await replayPid.promise,
        });
        releaseFirstGrant.resolve();

        const firstGrant = await firstTransaction;
        await expect(replayTransaction).resolves.toEqual({
          balanceUsdMicros: 5_000_000n,
          entryId: firstGrant.entryId,
          granted: false,
          ledgerVersion: 1n,
        });
        expect(firstGrant).toMatchObject({
          balanceUsdMicros: 5_000_000n,
          granted: true,
          ledgerVersion: 1n,
        });
        await expect(fixture.observer.hostedUsageCreditEntry.findMany({
          select: {
            amountUsdMicros: true,
            beneficiarySequence: true,
            kind: true,
          },
          where: { beneficiaryMemberId: fixture.beneficiaryMemberId },
        })).resolves.toEqual([{
          amountUsdMicros: 5_000_000n,
          beneficiarySequence: 1n,
          kind: "purchase_grant",
        }]);
      } finally {
        releaseFirstGrant.resolve();
        await Promise.allSettled([
          firstTransaction,
          ...(replayTransaction ? [replayTransaction] : []),
        ]);
        await cleanupUsageCreditFixture(fixture);
      }
    });

    it("rolls back a grant and permits member-row deletion after fulfillment", async () => {
      const fixture = await createUsageCreditFixture();
      const paidAt = new Date("2026-07-16T12:08:00.000Z");

      try {
        await expect(fixture.firstClient.$transaction(async (tx) => {
          await grantHostedUsageCreditForPurchaseTx({
            paidAt,
            purchaseId: fixture.purchaseId,
            tx,
          });
          throw new Error("force growth aggregate rollback");
        }, transactionOptions)).rejects.toThrow(
          "force growth aggregate rollback",
        );
        await expect(
          fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
            select: {
              status: true,
            },
            where: {
              id: fixture.purchaseId,
            },
          }),
        ).resolves.toEqual({
          status: HostedUsageCreditPurchaseStatus.created,
        });

        await expect(fixture.firstClient.$transaction((tx) =>
          grantHostedUsageCreditForPurchaseTx({
            paidAt,
            purchaseId: fixture.purchaseId,
            tx,
          }), transactionOptions)
        ).resolves.toMatchObject({
          granted: true,
        });
        await expect(fixture.secondClient.$transaction((tx) =>
          grantHostedUsageCreditForPurchaseTx({
            paidAt,
            purchaseId: fixture.purchaseId,
            tx,
          }), transactionOptions)
        ).resolves.toMatchObject({
          granted: false,
        });
        await fixture.thirdClient.$transaction(async (tx) => {
          await tx.hostedUsageCreditGrant.deleteMany({
            where: {
              entry: {
                beneficiaryMemberId: fixture.beneficiaryMemberId,
              },
            },
          });
          await tx.hostedUsageCreditEntry.deleteMany({
            where: {
              beneficiaryMemberId: fixture.beneficiaryMemberId,
            },
          });
          await tx.hostedUsageCreditPurchase.deleteMany({
            where: {
              beneficiaryMemberId: fixture.beneficiaryMemberId,
            },
          });
          await tx.hostedMember.deleteMany({
            where: {
              id: fixture.beneficiaryMemberId,
            },
          });
        }, transactionOptions);

        await expect(Promise.all([
          fixture.observer.hostedMember.count({
            where: {
              id: fixture.beneficiaryMemberId,
            },
          }),
          fixture.observer.hostedUsageCreditPurchase.count({
            where: {
              beneficiaryMemberId: fixture.beneficiaryMemberId,
            },
          }),
          fixture.observer.hostedUsageCreditGrant.count({
            where: {
              entry: {
                beneficiaryMemberId: fixture.beneficiaryMemberId,
              },
            },
          }),
          fixture.observer.hostedUsageCreditEntry.count({
            where: {
              beneficiaryMemberId: fixture.beneficiaryMemberId,
            },
          }),
        ])).resolves.toEqual([0, 0, 0, 0]);
      } finally {
        await cleanupUsageCreditFixture(fixture);
      }
    });

    it("holds the beneficiary lock while a grant waits on its purchase row", async () => {
      const fixture = await createUsageCreditFixture();
      const purchaseLocked = createDeferred();
      const releasePurchase = createDeferred();
      const grantPid = createDeferred<number>();
      const beneficiaryPid = createDeferred<number>();
      let grantTransaction: Promise<Awaited<ReturnType<
        typeof grantHostedUsageCreditForPurchaseTx
      >>> | null = null;
      let beneficiaryTransaction: Promise<Awaited<ReturnType<
        typeof lockHostedUsageCreditBeneficiaryTx
      >>> | null = null;
      const purchaseTransaction = fixture.firstClient.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT "id"
          FROM "hosted_usage_credit_purchase"
          WHERE "id" = ${fixture.purchaseId}
          FOR UPDATE
        `;
        purchaseLocked.resolve();
        await releasePurchase.promise;
      }, transactionOptions);

      try {
        await Promise.race([purchaseLocked.promise, purchaseTransaction]);
        grantTransaction = fixture.secondClient.$transaction(async (tx) => {
          grantPid.resolve(await readBackendPid(tx));
          return grantHostedUsageCreditForPurchaseTx({
            paidAt: new Date("2026-07-16T12:01:00.000Z"),
            purchaseId: fixture.purchaseId,
            tx,
          });
        }, transactionOptions);
        await waitForBlockedBackend({
          observer: fixture.observer,
          pid: await grantPid.promise,
        });

        beneficiaryTransaction = fixture.thirdClient.$transaction(async (tx) => {
          beneficiaryPid.resolve(await readBackendPid(tx));
          return lockHostedUsageCreditBeneficiaryTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            tx,
          });
        }, transactionOptions);
        await waitForBlockedBackend({
          observer: fixture.observer,
          pid: await beneficiaryPid.promise,
        });

        releasePurchase.resolve();
        await purchaseTransaction;
        await expect(grantTransaction).resolves.toMatchObject({
          balanceUsdMicros: 5_000_000n,
          granted: true,
          ledgerVersion: 1n,
        });
        await expect(beneficiaryTransaction).resolves.toMatchObject({
          balanceUsdMicros: 5_000_000n,
          beneficiaryMemberId: fixture.beneficiaryMemberId,
          ledgerVersion: 1n,
        });
      } finally {
        releasePurchase.resolve();
        await Promise.allSettled([
          purchaseTransaction,
          ...(grantTransaction ? [grantTransaction] : []),
          ...(beneficiaryTransaction ? [beneficiaryTransaction] : []),
        ]);
        await cleanupUsageCreditFixture(fixture);
      }
    });

    it("makes usage settlement wait for a concurrent grant before debiting it", async () => {
      const fixture = await createUsageCreditFixture();
      const paidAt = new Date("2026-07-16T12:02:00.000Z");
      const grantWritten = createDeferred();
      const releaseGrant = createDeferred();
      const settlementPid = createDeferred<number>();
      let settlementTransaction: Promise<Awaited<ReturnType<
        typeof settleHostedUsageCreditForUsageTx
      >>> | null = null;
      const grantTransaction = fixture.firstClient.$transaction(async (tx) => {
        const grant = await grantHostedUsageCreditForPurchaseTx({
          paidAt,
          purchaseId: fixture.purchaseId,
          tx,
        });
        grantWritten.resolve();
        await releaseGrant.promise;
        return grant;
      }, transactionOptions);

      try {
        await Promise.race([grantWritten.promise, grantTransaction]);
        settlementTransaction = fixture.secondClient.$transaction(async (tx) => {
          settlementPid.resolve(await readBackendPid(tx));
          return settleHostedUsageCreditForUsageTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            debitUsdMicros: 3_000_000n,
            effectiveAt: new Date("2026-07-16T12:03:00.000Z"),
            sourceUsageId: `usage:${fixture.purchaseId}`,
            tx,
          });
        }, transactionOptions);

        await waitForBlockedBackend({
          observer: fixture.observer,
          pid: await settlementPid.promise,
        });
        releaseGrant.resolve();

        await expect(grantTransaction).resolves.toMatchObject({
          balanceUsdMicros: 5_000_000n,
          granted: true,
          ledgerVersion: 1n,
        });
        await expect(settlementTransaction).resolves.toEqual({
          absorbedUsdMicros: 0n,
          balanceUsdMicros: 2_000_000n,
          debitedUsdMicros: 3_000_000n,
          ledgerVersion: 2n,
        });
        await expect(readHostedUsageCreditProjection({
          beneficiaryMemberId: fixture.beneficiaryMemberId,
          prisma: fixture.observer,
        })).resolves.toEqual({
          balanceUsdMicros: 2_000_000n,
          ledgerVersion: 2n,
        });
        await expect(fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
          select: { remainingCreditUsdMicros: true },
          where: { id: fixture.purchaseId },
        })).resolves.toEqual({ remainingCreditUsdMicros: 2_000_000n });
      } finally {
        releaseGrant.resolve();
        await Promise.allSettled([
          grantTransaction,
          ...(settlementTransaction ? [settlementTransaction] : []),
        ]);
        await cleanupUsageCreditFixture(fixture);
      }
    });

    it("settles mixed purchase and referral grants FIFO with coupled projections", async () => {
      const fixture = await createUsageCreditFixture();
      const paidAt = new Date("2026-07-16T12:20:00.000Z");
      const sourceUsageId = `usage_mixed_fifo_${randomUUID()}`;
      let referralId: string | null = null;

      try {
        const purchaseGrant = await fixture.firstClient.$transaction((tx) =>
          grantHostedUsageCreditForPurchaseTx({
            paidAt,
            purchaseId: fixture.purchaseId,
            tx,
          }), transactionOptions
        );
        const createdReferralId = await createRewardedUsageReferralFixture({
          beneficiaryMemberId: fixture.beneficiaryMemberId,
          observer: fixture.observer,
          rewardUsdMicros: 3_000_000n,
        });
        referralId = createdReferralId;
        const referralGrant = await fixture.secondClient.$transaction(async (tx) => {
          const lockedBeneficiary = await lockHostedUsageCreditBeneficiaryTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            tx,
          });
          return appendHostedUsageCreditGrantTx({
            effectiveAt: new Date("2026-07-16T12:21:00.000Z"),
            grantUsdMicros: 3_000_000n,
            lockedBeneficiary,
            semanticSourceKey:
              `hosted-usage-credit:referral:${createdReferralId}:grant:v1`,
            source: { kind: "referral", referralId: createdReferralId },
            tx,
          });
        }, transactionOptions);

        await expect(fixture.thirdClient.$transaction((tx) =>
          settleHostedUsageCreditForUsageTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            debitUsdMicros: 6_000_000n,
            effectiveAt: new Date("2026-07-16T12:22:00.000Z"),
            sourceUsageId,
            tx,
          }), transactionOptions
        )).resolves.toEqual({
          absorbedUsdMicros: 0n,
          balanceUsdMicros: 2_000_000n,
          debitedUsdMicros: 6_000_000n,
          ledgerVersion: 4n,
        });

        const [member, purchase, grants, debits] = await Promise.all([
          fixture.observer.hostedMember.findUniqueOrThrow({
            select: {
              usageCreditBalanceUsdMicros: true,
              usageCreditLedgerVersion: true,
            },
            where: { id: fixture.beneficiaryMemberId },
          }),
          fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
            select: {
              remainingCreditUsdMicros: true,
              status: true,
            },
            where: { id: fixture.purchaseId },
          }),
          fixture.observer.hostedUsageCreditEntry.findMany({
            orderBy: { beneficiarySequence: "asc" },
            select: {
              beneficiarySequence: true,
              grant: { select: { remainingUsdMicros: true } },
              id: true,
              kind: true,
              purchaseId: true,
              referralId: true,
            },
            where: { id: { in: [purchaseGrant.entryId, referralGrant.entryId] } },
          }),
          fixture.observer.hostedUsageCreditEntry.findMany({
            orderBy: { beneficiarySequence: "asc" },
            select: {
              amountUsdMicros: true,
              beneficiarySequence: true,
              parentGrantEntryId: true,
              purchaseId: true,
              referralId: true,
              sourceUsageId: true,
            },
            where: {
              kind: "usage_debit",
              sourceUsageId,
            },
          }),
        ]);

        expect(member).toEqual({
          usageCreditBalanceUsdMicros: 2_000_000n,
          usageCreditLedgerVersion: 4n,
        });
        expect(purchase).toEqual({
          remainingCreditUsdMicros: 0n,
          status: HostedUsageCreditPurchaseStatus.fulfilled,
        });
        expect(grants).toEqual([
          {
            beneficiarySequence: 1n,
            grant: { remainingUsdMicros: 0n },
            id: purchaseGrant.entryId,
            kind: "purchase_grant",
            purchaseId: fixture.purchaseId,
            referralId: null,
          },
          {
            beneficiarySequence: 2n,
            grant: { remainingUsdMicros: 2_000_000n },
            id: referralGrant.entryId,
            kind: "referral_grant",
            purchaseId: null,
            referralId,
          },
        ]);
        expect(debits).toEqual([
          {
            amountUsdMicros: -5_000_000n,
            beneficiarySequence: 3n,
            parentGrantEntryId: purchaseGrant.entryId,
            purchaseId: fixture.purchaseId,
            referralId: null,
            sourceUsageId,
          },
          {
            amountUsdMicros: -1_000_000n,
            beneficiarySequence: 4n,
            parentGrantEntryId: referralGrant.entryId,
            purchaseId: null,
            referralId,
            sourceUsageId,
          },
        ]);
      } finally {
        await cleanupUsageCreditFixture(fixture, {
          referralIds: referralId ? [referralId] : [],
        });
      }
    });

    it("keeps active scans index-bounded across large consumed and released history", async () => {
      const fixture = await createUsageCreditFixture();
      const sourceUsageId = `usage_bounded_history_${randomUUID()}`;
      let referralId: string | null = null;

      try {
        const seeded = await seedBoundedUsageCreditHistory({
          activeGrantCount: 31,
          fixture,
          historyCount: 4_096,
        });
        const createdReferralId = await createRewardedUsageReferralFixture({
          beneficiaryMemberId: fixture.beneficiaryMemberId,
          observer: fixture.observer,
          rewardUsdMicros: 1_000_000n,
        });
        referralId = createdReferralId;

        const planClient = new pg.Client({ connectionString: databaseUrl });
        await planClient.connect();
        let activePlan: PostgreSqlExplainPlanNode | null = null;
        let reservationPlan: PostgreSqlExplainPlanNode | null = null;
        try {
          await planClient.query('ANALYZE "hosted_usage_credit_grant"');
          await planClient.query('ANALYZE "hosted_usage_credit_entry"');
          await planClient.query('ANALYZE "hosted_usage_credit_purchase"');
          const activePlanResult = await planClient.query<{
            "QUERY PLAN": unknown;
          }>({
            text: `
              EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
              WITH
              settlement_input AS MATERIALIZED (
                SELECT $1::text AS "beneficiaryMemberId"
              ),
              bounded_active_grants AS MATERIALIZED (
                SELECT
                  grant_projection."entry_id" AS "entryId",
                  grant_projection."beneficiary_member_id"
                    AS "beneficiaryMemberId",
                  grant_projection."beneficiary_sequence"
                    AS "beneficiarySequence"
                FROM "hosted_usage_credit_grant" AS grant_projection
                CROSS JOIN settlement_input
                WHERE grant_projection."beneficiary_member_id"
                    = settlement_input."beneficiaryMemberId"
                  AND grant_projection."remaining_usd_micros" > 0
                ORDER BY grant_projection."beneficiary_sequence" ASC
                LIMIT 33
              )
              SELECT
                COUNT(*)::integer AS "activeGrantCount",
                COUNT(*) FILTER (
                  WHERE canonical_entry."id" IS NULL
                    OR canonical_entry."beneficiary_member_id"
                      IS DISTINCT FROM active_grant."beneficiaryMemberId"
                    OR canonical_entry."beneficiary_sequence"
                      IS DISTINCT FROM active_grant."beneficiarySequence"
                )::integer AS "grantInvariantFailureCount"
              FROM bounded_active_grants AS active_grant
              LEFT JOIN "hosted_usage_credit_entry" AS canonical_entry
                ON canonical_entry."id" = active_grant."entryId"
            `,
            values: [fixture.beneficiaryMemberId],
          });
          const reservationPlanResult = await planClient.query<{
            "QUERY PLAN": unknown;
          }>({
            text: `
              EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
              SELECT purchase_reservation."id"
              FROM "hosted_usage_credit_purchase" AS purchase_reservation
              WHERE purchase_reservation."beneficiary_member_id" = $1
                AND purchase_reservation."status" <> 'fulfilled'
                AND purchase_reservation."grant_slot_released_at" IS NULL
              ORDER BY purchase_reservation."id" ASC
              LIMIT 33
            `,
            values: [fixture.beneficiaryMemberId],
          });
          activePlan = readPostgreSqlExplainRoot(activePlanResult.rows);
          reservationPlan = readPostgreSqlExplainRoot(
            reservationPlanResult.rows,
          );
        } finally {
          await planClient.end();
        }
        if (!activePlan || !reservationPlan) {
          throw new Error("PostgreSQL bounded-scan plans were not captured.");
        }

        const activeIndexNode = findPostgreSqlPlanNode(
          activePlan,
          (node) => node["Index Name"]
            === "hosted_usage_credit_grant_beneficiary_active_fifo_idx",
        );
        const activeLimitNode = findPostgreSqlPlanNode(
          activePlan,
          (node) => node["Node Type"] === "Limit",
        );
        const reservationIndexNode = findPostgreSqlPlanNode(
          reservationPlan,
          (node) => node["Index Name"]
            === "hosted_usage_credit_purchase_beneficiary_reserved_slot_idx",
        );
        const reservationLimitNode = findPostgreSqlPlanNode(
          reservationPlan,
          (node) => node["Node Type"] === "Limit",
        );

        expect(activeIndexNode?.["Actual Rows"]).toBe(31);
        expect(activeLimitNode?.["Actual Rows"]).toBeLessThanOrEqual(33);
        expect(reservationIndexNode?.["Actual Rows"]).toBe(1);
        expect(reservationLimitNode?.["Actual Rows"]).toBeLessThanOrEqual(33);
        expect(findPostgreSqlPlanNode(
          activePlan,
          (node) => node["Node Type"] === "Seq Scan"
            && [
              "hosted_usage_credit_entry",
              "hosted_usage_credit_grant",
            ].includes(node["Relation Name"] ?? ""),
        )).toBeNull();
        expect(findPostgreSqlPlanNode(
          reservationPlan,
          (node) => node["Node Type"] === "Seq Scan"
            && node["Relation Name"] === "hosted_usage_credit_purchase",
        )).toBeNull();

        const readCapacity = (client: PrismaClient) =>
          client.$transaction(async (tx) => {
            const lockedBeneficiary = await lockHostedUsageCreditBeneficiaryTx({
              beneficiaryMemberId: fixture.beneficiaryMemberId,
              tx,
            });
            return readHostedUsageCreditGrantCapacityTx({
              expectedPurchaseId: fixture.purchaseId,
              lockedBeneficiary,
              tx,
            });
          }, transactionOptions);

        await expect(readCapacity(fixture.firstClient)).resolves.toEqual({
          expectedPurchaseOwnsReservation: true,
          state: "at_capacity",
        });

        await expect(fixture.secondClient.$transaction((tx) =>
          settleHostedUsageCreditForUsageTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            debitUsdMicros: 1_000_000n,
            effectiveAt: new Date("2026-07-16T10:01:00.000Z"),
            sourceUsageId,
            tx,
          }), transactionOptions
        )).resolves.toEqual({
          absorbedUsdMicros: 0n,
          balanceUsdMicros: 30_000_000n,
          debitedUsdMicros: 1_000_000n,
          ledgerVersion: seeded.initialLedgerVersion + 1n,
        });

        await expect(Promise.all([
          fixture.observer.hostedUsageCreditGrant.findUniqueOrThrow({
            select: {
              beneficiaryMemberId: true,
              beneficiarySequence: true,
              remainingUsdMicros: true,
            },
            where: { entryId: seeded.firstActiveEntryId },
          }),
          fixture.observer.hostedUsageCreditGrant.findUniqueOrThrow({
            select: {
              beneficiaryMemberId: true,
              beneficiarySequence: true,
              remainingUsdMicros: true,
            },
            where: { entryId: seeded.secondActiveEntryId },
          }),
          fixture.observer.hostedUsageCreditEntry.findMany({
            select: {
              amountUsdMicros: true,
              parentGrantEntryId: true,
            },
            where: { kind: "usage_debit", sourceUsageId },
          }),
        ])).resolves.toEqual([
          {
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            beneficiarySequence: BigInt(seeded.historyCount * 2 + 1),
            remainingUsdMicros: 0n,
          },
          {
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            beneficiarySequence: BigInt(seeded.historyCount * 2 + 2),
            remainingUsdMicros: 1_000_000n,
          },
          [{
            amountUsdMicros: -1_000_000n,
            parentGrantEntryId: seeded.firstActiveEntryId,
          }],
        ]);
        await expect(readCapacity(fixture.firstClient)).resolves.toEqual({
          expectedPurchaseOwnsReservation: true,
          state: "available",
        });

        const appendedReferralGrant = await fixture.thirdClient.$transaction(
          async (tx) => {
            const lockedBeneficiary = await lockHostedUsageCreditBeneficiaryTx({
              beneficiaryMemberId: fixture.beneficiaryMemberId,
              tx,
            });
            return appendHostedUsageCreditGrantTx({
              effectiveAt: new Date("2026-07-16T10:02:00.000Z"),
              grantUsdMicros: 1_000_000n,
              lockedBeneficiary,
              semanticSourceKey:
                `hosted-usage-credit:referral:${createdReferralId}:grant:v1`,
              source: { kind: "referral", referralId: createdReferralId },
              tx,
            });
          },
          transactionOptions,
        );
        expect(appendedReferralGrant).toMatchObject({
          balanceUsdMicros: 31_000_000n,
          granted: true,
          ledgerVersion: seeded.initialLedgerVersion + 2n,
        });
        await expect(readCapacity(fixture.firstClient)).resolves.toEqual({
          expectedPurchaseOwnsReservation: true,
          state: "at_capacity",
        });

        await expect(Promise.all([
          fixture.observer.hostedMember.findUniqueOrThrow({
            select: {
              usageCreditBalanceUsdMicros: true,
              usageCreditLedgerVersion: true,
            },
            where: { id: fixture.beneficiaryMemberId },
          }),
          fixture.observer.hostedUsageCreditGrant.count({
            where: {
              beneficiaryMemberId: fixture.beneficiaryMemberId,
              remainingUsdMicros: { gt: 0n },
            },
          }),
          fixture.observer.hostedUsageCreditPurchase.count({
            where: {
              beneficiaryMemberId: fixture.beneficiaryMemberId,
              grantSlotReleasedAt: { not: null },
            },
          }),
          fixture.observer.hostedUsageCreditGrant.findUniqueOrThrow({
            select: {
              beneficiaryMemberId: true,
              beneficiarySequence: true,
            },
            where: { entryId: appendedReferralGrant.entryId },
          }),
        ])).resolves.toEqual([
          {
            usageCreditBalanceUsdMicros: 31_000_000n,
            usageCreditLedgerVersion: seeded.initialLedgerVersion + 2n,
          },
          31,
          seeded.historyCount,
          {
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            beneficiarySequence: seeded.initialLedgerVersion + 2n,
          },
        ]);
      } finally {
        await cleanupUsageCreditFixture(fixture, {
          referralIds: referralId ? [referralId] : [],
        });
      }
    }, 60_000);

    it("settles exactly 32 active grant fragments in one usage call", async () => {
      const fixture = await createUsageCreditFixture();
      const sourceUsageId = `usage_32_fragments_${randomUUID()}`;

      try {
        await fixture.observer.hostedUsageCreditPurchase.delete({
          where: { id: fixture.purchaseId },
        });
        const seeded = await seedActivePurchaseGrantFragments({
          count: 32,
          fixture,
        });

        await expect(fixture.firstClient.$transaction((tx) =>
          settleHostedUsageCreditForUsageTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            debitUsdMicros: seeded.totalUsdMicros,
            effectiveAt: new Date("2026-07-16T12:30:00.000Z"),
            sourceUsageId,
            tx,
          }), transactionOptions
        )).resolves.toEqual({
          absorbedUsdMicros: 0n,
          balanceUsdMicros: 0n,
          debitedUsdMicros: 32_000_000n,
          ledgerVersion: 64n,
        });

        const [member, grants, purchases, debits] = await Promise.all([
          fixture.observer.hostedMember.findUniqueOrThrow({
            select: {
              usageCreditBalanceUsdMicros: true,
              usageCreditLedgerVersion: true,
            },
            where: { id: fixture.beneficiaryMemberId },
          }),
          fixture.observer.hostedUsageCreditGrant.findMany({
            orderBy: { entryId: "asc" },
            select: {
              entryId: true,
              remainingUsdMicros: true,
            },
            where: { entryId: { in: seeded.entryIds } },
          }),
          fixture.observer.hostedUsageCreditPurchase.findMany({
            orderBy: { id: "asc" },
            select: {
              id: true,
              remainingCreditUsdMicros: true,
              status: true,
            },
            where: { id: { in: seeded.purchaseIds } },
          }),
          fixture.observer.hostedUsageCreditEntry.findMany({
            orderBy: { beneficiarySequence: "asc" },
            select: {
              amountUsdMicros: true,
              beneficiarySequence: true,
              parentGrantEntryId: true,
            },
            where: {
              kind: "usage_debit",
              sourceUsageId,
            },
          }),
        ]);

        expect(member).toEqual({
          usageCreditBalanceUsdMicros: 0n,
          usageCreditLedgerVersion: 64n,
        });
        expect(grants).toHaveLength(32);
        expect(grants.every(({ remainingUsdMicros }) =>
          remainingUsdMicros === 0n)).toBe(true);
        expect(purchases).toHaveLength(32);
        expect(purchases.every((purchase) =>
          purchase.remainingCreditUsdMicros === 0n
          && purchase.status === HostedUsageCreditPurchaseStatus.fulfilled))
          .toBe(true);
        expect(debits).toHaveLength(32);
        expect(debits.map(({ beneficiarySequence }) => beneficiarySequence))
          .toEqual(Array.from({ length: 32 }, (_, index) => BigInt(index + 33)));
        expect(debits.map(({ parentGrantEntryId }) => parentGrantEntryId))
          .toEqual(seeded.entryIds);
        expect(debits.reduce(
          (total, { amountUsdMicros }) => total + amountUsdMicros,
          0n,
        )).toBe(-32_000_000n);
      } finally {
        await cleanupUsageCreditFixture(fixture);
      }
    });

    it("rolls back a corrupt 33-grant settlement without any coupled mutation", async () => {
      const fixture = await createUsageCreditFixture();
      const sourceUsageId = `usage_33_fragments_${randomUUID()}`;

      try {
        await fixture.observer.hostedUsageCreditPurchase.delete({
          where: { id: fixture.purchaseId },
        });
        const seeded = await seedActivePurchaseGrantFragments({
          count: 33,
          fixture,
        });
        const readCoupledState = async () => {
          const [member, grants, purchases, debits] = await Promise.all([
            fixture.observer.hostedMember.findUniqueOrThrow({
              select: {
                updatedAt: true,
                usageCreditBalanceUsdMicros: true,
                usageCreditLedgerVersion: true,
              },
              where: { id: fixture.beneficiaryMemberId },
            }),
            fixture.observer.hostedUsageCreditGrant.findMany({
              orderBy: { entryId: "asc" },
              select: {
                entryId: true,
                remainingUsdMicros: true,
                updatedAt: true,
              },
              where: { entryId: { in: seeded.entryIds } },
            }),
            fixture.observer.hostedUsageCreditPurchase.findMany({
              orderBy: { id: "asc" },
              select: {
                id: true,
                remainingCreditUsdMicros: true,
                status: true,
                updatedAt: true,
              },
              where: { id: { in: seeded.purchaseIds } },
            }),
            fixture.observer.hostedUsageCreditEntry.findMany({
              select: { id: true },
              where: {
                kind: "usage_debit",
                sourceUsageId,
              },
            }),
          ]);
          return { debits, grants, member, purchases };
        };
        const before = await readCoupledState();

        await expect(fixture.firstClient.$transaction((tx) =>
          settleHostedUsageCreditForUsageTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            debitUsdMicros: 1_000_000n,
            effectiveAt: new Date("2026-07-16T12:40:00.000Z"),
            sourceUsageId,
            tx,
          }), transactionOptions
        )).rejects.toThrow(
          "Hosted usage-credit settlement exceeds the temporary active grant limit.",
        );

        await expect(readCoupledState()).resolves.toEqual(before);
      } finally {
        await cleanupUsageCreditFixture(fixture);
      }
    });

    it("retries a slot-33 financial restore, then restores that event once after one slot is consumed", async () => {
      const fixture = await createUsageCreditFixture();
      const firstUsageId = `usage_financial_capacity_first_${randomUUID()}`;
      const secondUsageId = `usage_financial_capacity_second_${randomUUID()}`;

      try {
        const seeded = await seedFinancialRestorationCapacity({ fixture });
        configureFinancialRestorationStripe({ seeded });
        const before = await readFinancialRestorationState({ fixture, seeded });
        expect(before).toMatchObject({
          activeGrantCount: 32,
          adjustments: [
            {
              amountUsdMicros: -5_000_000n,
              beneficiarySequence: 34n,
              kind: "refund_adjustment",
            },
          ],
          grantCount: 33,
          member: {
            usageCreditBalanceUsdMicros: 32_000_000n,
            usageCreditLedgerVersion: 34n,
          },
          purchase: {
            reconciliationVersion: 0n,
            remainingCreditUsdMicros: 0n,
          },
          targetGrant: { remainingUsdMicros: 0n },
        });

        let retryableError: unknown;
        try {
          await reconcileHostedUsageCreditStripeEvent({
            event: seeded.event,
            prisma: fixture.firstClient,
          });
        } catch (error) {
          retryableError = error;
        }
        expect(isHostedUsageCreditStripeRetryableError(retryableError))
          .toBe(true);
        expect(retryableError).toMatchObject({
          message:
            "Usage-credit financial restoration exceeds occupied grant capacity.",
          name: "HostedUsageCreditStripeRetryableError",
        });
        await expect(readFinancialRestorationState({ fixture, seeded }))
          .resolves.toEqual(before);

        await expect(fixture.secondClient.$transaction((tx) =>
          settleHostedUsageCreditForUsageTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            debitUsdMicros: 1_000_000n,
            effectiveAt: new Date("2026-07-16T12:20:00.000Z"),
            sourceUsageId: firstUsageId,
            tx,
          }), transactionOptions
        )).resolves.toEqual({
          absorbedUsdMicros: 0n,
          balanceUsdMicros: 31_000_000n,
          debitedUsdMicros: 1_000_000n,
          ledgerVersion: 35n,
        });
        expect((await readFinancialRestorationState({ fixture, seeded }))
          .activeGrantCount).toBe(31);

        configureFinancialRestorationStripe({ seeded });
        await expect(reconcileHostedUsageCreditStripeEvent({
          event: seeded.event,
          prisma: fixture.firstClient,
        })).resolves.toEqual({
          beneficiaryMemberId: fixture.beneficiaryMemberId,
          granted: false,
          handled: true,
          purchaseId: fixture.purchaseId,
          wakeRequired: true,
        });

        const restored = await readFinancialRestorationState({ fixture, seeded });
        expect(restored).toMatchObject({
          activeGrantCount: 32,
          grantCount: 33,
          member: {
            usageCreditBalanceUsdMicros: 36_000_000n,
            usageCreditLedgerVersion: 36n,
          },
          purchase: {
            reconciliationVersion: 1n,
            remainingCreditUsdMicros: 5_000_000n,
          },
          targetGrant: { remainingUsdMicros: 5_000_000n },
        });
        expect(restored.adjustments).toEqual([
          {
            amountUsdMicros: -5_000_000n,
            beneficiarySequence: 34n,
            kind: "refund_adjustment",
          },
          {
            amountUsdMicros: 5_000_000n,
            beneficiarySequence: 36n,
            kind: "refund_adjustment",
          },
        ]);

        await expect(fixture.thirdClient.$transaction((tx) =>
          settleHostedUsageCreditForUsageTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            debitUsdMicros: 500_000n,
            effectiveAt: new Date("2026-07-16T12:30:00.000Z"),
            sourceUsageId: secondUsageId,
            tx,
          }), transactionOptions
        )).resolves.toEqual({
          absorbedUsdMicros: 0n,
          balanceUsdMicros: 35_500_000n,
          debitedUsdMicros: 500_000n,
          ledgerVersion: 37n,
        });
        await expect(Promise.all([
          fixture.observer.hostedUsageCreditGrant.findUniqueOrThrow({
            select: { remainingUsdMicros: true },
            where: { entryId: seeded.targetGrantEntryId },
          }),
          fixture.observer.hostedUsageCreditGrant.findUniqueOrThrow({
            select: { remainingUsdMicros: true },
            where: { entryId: seeded.secondActiveEntryId },
          }),
        ])).resolves.toEqual([
          { remainingUsdMicros: 5_000_000n },
          { remainingUsdMicros: 500_000n },
        ]);
      } finally {
        await cleanupUsageCreditFixture(fixture);
      }
    }, 60_000);

    it("allows an intermediate financial restore when the converged snapshot ends at 32 slots", async () => {
      const fixture = await createUsageCreditFixture();
      const sourceUsageId = `usage_financial_transient_${randomUUID()}`;

      try {
        const seeded = await seedFinancialRestorationCapacity({ fixture });
        configureFinancialRestorationStripe({
          disputes: [seeded.dispute],
          seeded,
        });

        await expect(reconcileHostedUsageCreditStripeEvent({
          event: seeded.event,
          prisma: fixture.firstClient,
        })).resolves.toEqual({
          beneficiaryMemberId: fixture.beneficiaryMemberId,
          granted: false,
          handled: true,
          purchaseId: fixture.purchaseId,
          wakeRequired: true,
        });

        const finalState = await readFinancialRestorationState({
          fixture,
          seeded,
        });

        expect(finalState.member).toEqual({
          usageCreditBalanceUsdMicros: 32_000_000n,
          usageCreditLedgerVersion: 36n,
        });
        expect(finalState.targetGrant).toEqual({ remainingUsdMicros: 0n });
        expect(finalState.purchase).toMatchObject({
          reconciliationVersion: 1n,
          remainingCreditUsdMicros: 0n,
        });
        expect(finalState.activeGrantCount).toBe(32);
        expect(finalState.grantCount).toBe(33);
        expect(finalState.adjustments).toEqual([
          {
            amountUsdMicros: -5_000_000n,
            beneficiarySequence: 34n,
            kind: "refund_adjustment",
          },
          {
            amountUsdMicros: 5_000_000n,
            beneficiarySequence: 35n,
            kind: "refund_adjustment",
          },
          {
            amountUsdMicros: -5_000_000n,
            beneficiarySequence: 36n,
            kind: "dispute_adjustment",
          },
        ]);

        await expect(fixture.secondClient.$transaction((tx) =>
          settleHostedUsageCreditForUsageTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            debitUsdMicros: 1_000_000n,
            effectiveAt: new Date("2026-07-16T12:30:00.000Z"),
            sourceUsageId,
            tx,
          }), transactionOptions
        )).resolves.toEqual({
          absorbedUsdMicros: 0n,
          balanceUsdMicros: 31_000_000n,
          debitedUsdMicros: 1_000_000n,
          ledgerVersion: 37n,
        });
      } finally {
        await cleanupUsageCreditFixture(fixture);
      }
    }, 60_000);

    it("replaces an exact purchase reservation at the 32-slot boundary", async () => {
      const fixture = await createUsageCreditFixture();
      const paidAt = new Date("2026-07-16T12:50:00.000Z");
      let referralId: string | null = null;

      try {
        const seeded = await seedActivePurchaseGrantFragments({
          count: 31,
          fixture,
        });
        const createdReferralId = await createRewardedUsageReferralFixture({
          beneficiaryMemberId: fixture.beneficiaryMemberId,
          observer: fixture.observer,
          rewardUsdMicros: 1_000_000n,
        });
        referralId = createdReferralId;

        await expect(fixture.firstClient.$transaction(async (tx) => {
          const lockedBeneficiary = await lockHostedUsageCreditBeneficiaryTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            tx,
          });
          return readHostedUsageCreditGrantCapacityTx({
            expectedPurchaseId: fixture.purchaseId,
            lockedBeneficiary,
            tx,
          });
        }, transactionOptions)).resolves.toEqual({
          expectedPurchaseOwnsReservation: true,
          state: "at_capacity",
        });

        await expect(fixture.secondClient.$transaction((tx) =>
          grantHostedUsageCreditForPurchaseTx({
            paidAt,
            purchaseId: fixture.purchaseId,
            tx,
          }), transactionOptions
        )).resolves.toMatchObject({
          balanceUsdMicros: seeded.totalUsdMicros + 5_000_000n,
          granted: true,
          ledgerVersion: 32n,
        });

        await expect(fixture.firstClient.$transaction(async (tx) => {
          const lockedBeneficiary = await lockHostedUsageCreditBeneficiaryTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            tx,
          });
          return readHostedUsageCreditGrantCapacityTx({
            expectedPurchaseId: fixture.purchaseId,
            lockedBeneficiary,
            tx,
          });
        }, transactionOptions)).resolves.toEqual({
          expectedPurchaseOwnsReservation: false,
          state: "at_capacity",
        });

        await expect(fixture.thirdClient.$transaction(async (tx) => {
          const lockedBeneficiary = await lockHostedUsageCreditBeneficiaryTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            tx,
          });
          return appendHostedUsageCreditGrantTx({
            effectiveAt: new Date("2026-07-16T12:51:00.000Z"),
            grantUsdMicros: 1_000_000n,
            lockedBeneficiary,
            semanticSourceKey:
              `hosted-usage-credit:referral:${createdReferralId}:grant:v1`,
            source: { kind: "referral", referralId: createdReferralId },
            tx,
          });
        }, transactionOptions)).rejects.toThrow(
          "Hosted usage-credit active grant capacity is full.",
        );

        await expect(Promise.all([
          fixture.observer.hostedMember.findUniqueOrThrow({
            select: {
              usageCreditBalanceUsdMicros: true,
              usageCreditLedgerVersion: true,
            },
            where: { id: fixture.beneficiaryMemberId },
          }),
          fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
            select: {
              remainingCreditUsdMicros: true,
              status: true,
            },
            where: { id: fixture.purchaseId },
          }),
          fixture.observer.hostedUsageCreditGrant.count({
            where: {
              entry: { beneficiaryMemberId: fixture.beneficiaryMemberId },
              remainingUsdMicros: { gt: 0n },
            },
          }),
          fixture.observer.hostedUsageCreditEntry.count({
            where: { referralId: createdReferralId },
          }),
        ])).resolves.toEqual([
          {
            usageCreditBalanceUsdMicros: 36_000_000n,
            usageCreditLedgerVersion: 32n,
          },
          {
            remainingCreditUsdMicros: 5_000_000n,
            status: HostedUsageCreditPurchaseStatus.fulfilled,
          },
          32,
          0,
        ]);
      } finally {
        await cleanupUsageCreditFixture(fixture, {
          referralIds: referralId ? [referralId] : [],
        });
      }
    });

    it("serializes provider-final reservation release before payer and next-grant admission", async () => {
      const fixture = await createUsageCreditFixture({ crossOwner: true });
      const releaseAt = new Date("2026-07-16T12:52:00.000Z");
      const payerLocked = createDeferred();
      const releasePayer = createDeferred();
      const releasePid = createDeferred<number>();
      const admissionPid = createDeferred<number>();
      let referralId: string | null = null;
      let payerTransaction: Promise<void> | null = null;
      let releaseTransaction: Promise<{
        capacity: Awaited<ReturnType<
          typeof readHostedUsageCreditGrantCapacityTx
        >>;
        releasedAt: Date;
      }> | null = null;
      let admissionTransaction: Promise<{
        capacityBeforeGrant: Awaited<ReturnType<
          typeof readHostedUsageCreditGrantCapacityTx
        >>;
        grant: Awaited<ReturnType<typeof appendHostedUsageCreditGrantTx>>;
      }> | null = null;

      try {
        await seedActivePurchaseGrantFragments({ count: 31, fixture });
        const createdReferralId = await createRewardedUsageReferralFixture({
          beneficiaryMemberId: fixture.beneficiaryMemberId,
          observer: fixture.observer,
          rewardUsdMicros: 1_000_000n,
        });
        referralId = createdReferralId;

        await expect(fixture.observer.$transaction(async (tx) => {
          const lockedBeneficiary = await lockHostedUsageCreditBeneficiaryTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            tx,
          });
          return readHostedUsageCreditGrantCapacityTx({
            expectedPurchaseId: fixture.purchaseId,
            lockedBeneficiary,
            tx,
          });
        }, transactionOptions)).resolves.toEqual({
          expectedPurchaseOwnsReservation: true,
          state: "at_capacity",
        });

        payerTransaction = fixture.secondClient.$transaction(async (tx) => {
          await lockHostedUsageCreditBeneficiaryTx({
            beneficiaryMemberId: fixture.payerMemberId,
            tx,
          });
          payerLocked.resolve();
          await releasePayer.promise;
        }, transactionOptions);
        await Promise.race([payerLocked.promise, payerTransaction]);

        releaseTransaction = fixture.firstClient.$transaction(async (tx) => {
          releasePid.resolve(await readBackendPid(tx));
          await lockHostedUsageCreditPurchaseReservationOwnersTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            memberLockOrder: "beneficiary_first",
            payerMemberId: fixture.payerMemberId,
            tx,
          });
          const current =
            await tx.hostedUsageCreditPurchase.findUniqueOrThrow({
              where: { id: fixture.purchaseId },
            });
          if (current.grantSlotReleasedAt !== null) {
            return {
              capacity: {
                expectedPurchaseOwnsReservation: false,
                state: "available" as const,
              },
              releasedAt: current.grantSlotReleasedAt,
            };
          }
          const released = await tx.hostedUsageCreditPurchase.updateMany({
            data: {
              grantSlotReleasedAt: releaseAt,
              lastReconciledAt: releaseAt,
              reconciliationVersion: { increment: 1n },
              status: HostedUsageCreditPurchaseStatus.expired,
              terminalAt: releaseAt,
              updatedAt: releaseAt,
            },
            where: {
              grantSlotReleasedAt: null,
              id: current.id,
              reconciliationVersion: current.reconciliationVersion,
              status: HostedUsageCreditPurchaseStatus.created,
            },
          });
          expect(released.count).toBe(1);
          const lockedBeneficiary = await lockHostedUsageCreditBeneficiaryTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            tx,
          });
          return {
            capacity: await readHostedUsageCreditGrantCapacityTx({
              expectedPurchaseId: fixture.purchaseId,
              lockedBeneficiary,
              tx,
            }),
            releasedAt: releaseAt,
          };
        }, transactionOptions);
        await waitForBlockedBackend({
          observer: fixture.observer,
          pid: await releasePid.promise,
        });

        admissionTransaction = fixture.thirdClient.$transaction(async (tx) => {
          admissionPid.resolve(await readBackendPid(tx));
          const lockedBeneficiary = await lockHostedUsageCreditBeneficiaryTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            tx,
          });
          const capacityBeforeGrant =
            await readHostedUsageCreditGrantCapacityTx({
              lockedBeneficiary,
              tx,
            });
          const grant = await appendHostedUsageCreditGrantTx({
            effectiveAt: new Date("2026-07-16T12:53:00.000Z"),
            grantUsdMicros: 1_000_000n,
            lockedBeneficiary,
            semanticSourceKey:
              `hosted-usage-credit:referral:${createdReferralId}:grant:v1`,
            source: { kind: "referral", referralId: createdReferralId },
            tx,
          });
          return { capacityBeforeGrant, grant };
        }, transactionOptions);
        await waitForBlockedBackend({
          observer: fixture.observer,
          pid: await admissionPid.promise,
        });

        releasePayer.resolve();
        await expect(payerTransaction).resolves.toBeUndefined();
        await expect(releaseTransaction).resolves.toEqual({
          capacity: {
            expectedPurchaseOwnsReservation: false,
            state: "available",
          },
          releasedAt: releaseAt,
        });
        await expect(admissionTransaction).resolves.toMatchObject({
          capacityBeforeGrant: {
            expectedPurchaseOwnsReservation: false,
            state: "available",
          },
          grant: {
            balanceUsdMicros: 32_000_000n,
            granted: true,
            ledgerVersion: 32n,
          },
        });

        const duplicateAt = new Date(releaseAt.getTime() + 60_000);
        await expect(fixture.firstClient.$transaction(async (tx) => {
          await lockHostedUsageCreditPurchaseReservationOwnersTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            memberLockOrder: "beneficiary_first",
            payerMemberId: fixture.payerMemberId,
            tx,
          });
          const current =
            await tx.hostedUsageCreditPurchase.findUniqueOrThrow({
              select: { grantSlotReleasedAt: true },
              where: { id: fixture.purchaseId },
            });
          if (current.grantSlotReleasedAt === null) {
            await tx.hostedUsageCreditPurchase.update({
              data: {
                grantSlotReleasedAt: duplicateAt,
                status: HostedUsageCreditPurchaseStatus.expired,
                terminalAt: duplicateAt,
              },
              where: { id: fixture.purchaseId },
            });
            return duplicateAt;
          }
          return current.grantSlotReleasedAt;
        }, transactionOptions)).resolves.toEqual(releaseAt);

        await expect(Promise.all([
          fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
            select: {
              grantSlotReleasedAt: true,
              reconciliationVersion: true,
              status: true,
            },
            where: { id: fixture.purchaseId },
          }),
          fixture.observer.hostedUsageCreditGrant.count({
            where: {
              beneficiaryMemberId: fixture.beneficiaryMemberId,
              remainingUsdMicros: { gt: 0n },
            },
          }),
          fixture.observer.$transaction(async (tx) => {
            const lockedBeneficiary = await lockHostedUsageCreditBeneficiaryTx({
              beneficiaryMemberId: fixture.beneficiaryMemberId,
              tx,
            });
            return readHostedUsageCreditGrantCapacityTx({
              expectedPurchaseId: fixture.purchaseId,
              lockedBeneficiary,
              tx,
            });
          }, transactionOptions),
        ])).resolves.toEqual([
          {
            grantSlotReleasedAt: releaseAt,
            reconciliationVersion: 1n,
            status: HostedUsageCreditPurchaseStatus.expired,
          },
          32,
          {
            expectedPurchaseOwnsReservation: false,
            state: "at_capacity",
          },
        ]);
      } finally {
        releasePayer.resolve();
        await Promise.allSettled([
          ...(payerTransaction ? [payerTransaction] : []),
          ...(releaseTransaction ? [releaseTransaction] : []),
          ...(admissionTransaction ? [admissionTransaction] : []),
        ]);
        await cleanupUsageCreditFixture(fixture, {
          referralIds: referralId ? [referralId] : [],
        });
      }
    }, 60_000);

    it("keeps local, recoverable, and Checkout-fallback reservations occupied", async () => {
      const fixture = await createUsageCreditFixture({ crossOwner: true });
      const localExpiryAt = new Date("2026-07-16T12:54:00.000Z");
      const failureAt = new Date("2026-07-16T12:55:00.000Z");
      const paymentIntentLookupKey =
        `payment-intent-fallback:${randomUUID()}`;
      const readCapacity = (client: PrismaClient) =>
        client.$transaction(async (tx) => {
          const lockedBeneficiary = await lockHostedUsageCreditBeneficiaryTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            tx,
          });
          return readHostedUsageCreditGrantCapacityTx({
            expectedPurchaseId: fixture.purchaseId,
            lockedBeneficiary,
            tx,
          });
        }, transactionOptions);

      try {
        await seedActivePurchaseGrantFragments({ count: 31, fixture });
        await fixture.observer.hostedUsageCreditPurchase.update({
          data: {
            status: HostedUsageCreditPurchaseStatus.expired,
            terminalAt: localExpiryAt,
            updatedAt: localExpiryAt,
          },
          where: { id: fixture.purchaseId },
        });
        await expect(readCapacity(fixture.firstClient)).resolves.toEqual({
          expectedPurchaseOwnsReservation: true,
          state: "at_capacity",
        });

        await fixture.observer.hostedUsageCreditPurchase.update({
          data: {
            lastReconciledAt: failureAt,
            status: HostedUsageCreditPurchaseStatus.payment_failed,
            terminalAt: failureAt,
            updatedAt: failureAt,
          },
          where: { id: fixture.purchaseId },
        });
        await expect(readCapacity(fixture.firstClient)).resolves.toEqual({
          expectedPurchaseOwnsReservation: true,
          state: "at_capacity",
        });

        await fixture.observer.hostedUsageCreditPurchase.update({
          data: {
            lastReconciledAt: failureAt,
            status: HostedUsageCreditPurchaseStatus.payment_pending,
            stripePaymentIntentIdEncrypted: "encrypted-fallback-intent",
            stripePaymentIntentLookupKey: paymentIntentLookupKey,
            terminalAt: null,
            updatedAt: failureAt,
          },
          where: { id: fixture.purchaseId },
        });
        await fixture.secondClient.$transaction(async (tx) => {
          await lockHostedUsageCreditPurchaseReservationOwnersTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            memberLockOrder: "beneficiary_first",
            payerMemberId: fixture.payerMemberId,
            tx,
          });
          const current =
            await tx.hostedUsageCreditPurchase.findUniqueOrThrow({
              where: { id: fixture.purchaseId },
            });
          const releasedToCheckout =
            await tx.hostedUsageCreditPurchase.updateMany({
              data: {
                lastReconciledAt: null,
                reconciliationVersion: { increment: 1n },
                status: HostedUsageCreditPurchaseStatus.created,
                stripeChargeIdEncrypted: null,
                stripeChargeLookupKey: null,
                stripePaymentIntentIdEncrypted: null,
                stripePaymentIntentLookupKey: null,
                terminalAt: null,
                updatedAt: new Date(failureAt.getTime() + 1_000),
              },
              where: {
                grantSlotReleasedAt: null,
                id: current.id,
                reconciliationVersion: current.reconciliationVersion,
                status: HostedUsageCreditPurchaseStatus.payment_pending,
                stripePaymentIntentLookupKey: paymentIntentLookupKey,
              },
            });
          expect(releasedToCheckout.count).toBe(1);
        }, transactionOptions);

        await expect(Promise.all([
          readCapacity(fixture.firstClient),
          fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
            select: {
              grantSlotReleasedAt: true,
              status: true,
              stripePaymentIntentLookupKey: true,
            },
            where: { id: fixture.purchaseId },
          }),
        ])).resolves.toEqual([
          {
            expectedPurchaseOwnsReservation: true,
            state: "at_capacity",
          },
          {
            grantSlotReleasedAt: null,
            status: HostedUsageCreditPurchaseStatus.created,
            stripePaymentIntentLookupKey: null,
          },
        ]);
      } finally {
        await cleanupUsageCreditFixture(fixture);
      }
    });

    it("lets account deletion remove ownership before a waiting grant can append", async () => {
      const fixture = await createUsageCreditFixture();
      const memberLocked = createDeferred();
      const releaseDeletion = createDeferred();
      const grantPid = createDeferred<number>();
      let grantTransaction: Promise<Awaited<ReturnType<
        typeof grantHostedUsageCreditForPurchaseTx
      >>> | null = null;
      const deletionTransaction = fixture.firstClient.$transaction(async (tx) => {
        await lockHostedUsageCreditBeneficiaryTx({
          beneficiaryMemberId: fixture.beneficiaryMemberId,
          tx,
        });
        memberLocked.resolve();
        await releaseDeletion.promise;
        await tx.hostedUsageCreditGrant.deleteMany({
          where: {
            entry: { beneficiaryMemberId: fixture.beneficiaryMemberId },
          },
        });
        await tx.hostedUsageCreditEntry.deleteMany({
          where: { beneficiaryMemberId: fixture.beneficiaryMemberId },
        });
        await tx.hostedUsageCreditPurchase.deleteMany({
          where: { beneficiaryMemberId: fixture.beneficiaryMemberId },
        });
        await tx.hostedMember.deleteMany({
          where: { id: fixture.beneficiaryMemberId },
        });
      }, transactionOptions);

      try {
        await Promise.race([memberLocked.promise, deletionTransaction]);
        grantTransaction = fixture.secondClient.$transaction(async (tx) => {
          grantPid.resolve(await readBackendPid(tx));
          return grantHostedUsageCreditForPurchaseTx({
            paidAt: new Date("2026-07-16T12:04:00.000Z"),
            purchaseId: fixture.purchaseId,
            tx,
          });
        }, transactionOptions);

        await waitForBlockedBackend({
          observer: fixture.observer,
          pid: await grantPid.promise,
        });
        // Expect the refusal before it can arrive: it lands as soon as the deletion commits.
        const refused = expect(grantTransaction).rejects.toThrow(
          "Hosted usage-credit beneficiary does not exist.",
        );
        releaseDeletion.resolve();

        await deletionTransaction;
        await refused;
        await expect(Promise.all([
          fixture.observer.hostedMember.count({
            where: { id: fixture.beneficiaryMemberId },
          }),
          fixture.observer.hostedUsageCreditPurchase.count({
            where: { beneficiaryMemberId: fixture.beneficiaryMemberId },
          }),
          fixture.observer.hostedUsageCreditGrant.count({
            where: {
              entry: { beneficiaryMemberId: fixture.beneficiaryMemberId },
            },
          }),
          fixture.observer.hostedUsageCreditEntry.count({
            where: { beneficiaryMemberId: fixture.beneficiaryMemberId },
          }),
        ])).resolves.toEqual([0, 0, 0, 0]);
      } finally {
        releaseDeletion.resolve();
        await Promise.allSettled([
          deletionTransaction,
          ...(grantTransaction ? [grantTransaction] : []),
        ]);
        await cleanupUsageCreditFixture(fixture);
      }
    });

    it("rejects payer-era Stripe references after cross-owner detachment", async () => {
      const fixture = await createUsageCreditFixture({ terminalCrossOwner: true });
      const preparedAt = new Date("2026-07-16T12:06:00.000Z");
      const preparedVersion = 0n;
      const payerEraReferences = {
        stripeChargeIdEncrypted: "encrypted:prepared-charge",
        stripeChargeLookupKey: "charge-lookup:prepared",
        stripeCheckoutSessionIdEncrypted: "encrypted:prepared-session",
        stripeCheckoutSessionLookupKey: "session-lookup:prepared",
        stripePaymentIntentIdEncrypted: "encrypted:prepared-payment-intent",
        stripePaymentIntentLookupKey: "payment-intent-lookup:prepared",
      };

      try {
        await fixture.firstClient.$transaction(async (tx) => {
          await assertHostedUsageCreditPurchasesReadyForAccountDeletionTx({
            memberIds: [fixture.payerMemberId],
            now: preparedAt,
            prisma: tx,
          });
          await tx.hostedMember.delete({
            where: { id: fixture.payerMemberId },
          });
        }, transactionOptions);

        await expect(fixture.secondClient.$transaction(async (tx) =>
          bindHostedUsageCreditStripeReferencesTx({
            expectedReconciliationVersion: preparedVersion,
            lastReconciledAt: preparedAt,
            privateReferences: payerEraReferences,
            purchaseId: fixture.purchaseId,
            tx,
          }), transactionOptions)
        ).rejects.toThrow(
          "Usage-credit purchase changed before Stripe references were bound.",
        );

        await expect(fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
          select: {
            payerMemberId: true,
            reconciliationVersion: true,
            stripeChargeIdEncrypted: true,
            stripeChargeLookupKey: true,
            stripeCheckoutSessionIdEncrypted: true,
            stripePaymentIntentIdEncrypted: true,
          },
          where: { id: fixture.purchaseId },
        })).resolves.toMatchObject({
          payerMemberId: null,
          reconciliationVersion: 1n,
          stripeChargeIdEncrypted: null,
          stripeCheckoutSessionIdEncrypted: null,
          stripePaymentIntentIdEncrypted: null,
        });

        await fixture.thirdClient.$transaction((tx) =>
          bindHostedUsageCreditStripeReferencesTx({
            expectedReconciliationVersion: 1n,
            lastReconciledAt: new Date("2026-07-16T12:07:00.000Z"),
            privateReferences: {
              ...payerEraReferences,
              stripeChargeIdEncrypted: null,
              stripeCheckoutSessionIdEncrypted: null,
              stripePaymentIntentIdEncrypted: null,
            },
            purchaseId: fixture.purchaseId,
            tx,
          }), transactionOptions);

        await expect(fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
          select: {
            payerMemberId: true,
            reconciliationVersion: true,
            stripeChargeIdEncrypted: true,
            stripeChargeLookupKey: true,
            stripeCheckoutSessionIdEncrypted: true,
            stripePaymentIntentIdEncrypted: true,
          },
          where: { id: fixture.purchaseId },
        })).resolves.toEqual({
          payerMemberId: null,
          reconciliationVersion: 2n,
          stripeChargeIdEncrypted: null,
          stripeChargeLookupKey: "charge-lookup:prepared",
          stripeCheckoutSessionIdEncrypted: null,
          stripePaymentIntentIdEncrypted: null,
        });
        await expect(fixture.observer.hostedUsageCreditEntry.count({
          where: { beneficiaryMemberId: fixture.beneficiaryMemberId },
        })).resolves.toBe(0);
      } finally {
        await cleanupUsageCreditFixture(fixture);
      }
    });

    it("issues an idempotent consumable referral grant without a purchase", async () => {
      const fixtureId = randomUUID();
      const referrerMemberId = `member_usage_referral_${fixtureId}`;
      const targetContainerMemberId = `member_usage_referral_target_${fixtureId}`;
      const referralId = `hur_usage_referral_${fixtureId}`;
      const observer = createPrismaClient({ databaseUrl, poolMax: 1 });
      const now = new Date();

      try {
        await observer.hostedMember.createMany({
          data: [
            {
              billingStatus: "active",
              id: referrerMemberId,
            },
            {
              billingStatus: "not_started",
              id: targetContainerMemberId,
            },
          ],
        });
        await observer.hostedThreadContainer.create({
          data: {
            memberId: targetContainerMemberId,
            ownerMemberId: referrerMemberId,
          },
        });
        await observer.hostedUsageReferral.create({
          data: {
            armedAt: new Date(now.getTime() - 30 * 60_000),
            beneficiaryMemberId: referrerMemberId,
            expiresAt: new Date(now.getTime() - 60_000),
            firstHumanMessageAt: new Date(now.getTime() - 15 * 60_000),
            humanMessageCount: 15,
            id: referralId,
            lastHumanMessageAt: new Date(now.getTime() - 5 * 60_000),
            nonReferrerMessageCount: 8,
            observedEventKeysJson: ["event_1"],
            observedSpeakerKeysJson: ["speaker_1", "speaker_2"],
            policyCode: "active_group_v1",
            policyVersion: HOSTED_USAGE_REFERRAL_POLICY_VERSION,
            qualifiedAt: new Date(now.getTime() - 5 * 60_000),
            referrerMemberId,
            referrerSubjectKey: "authenticated-member",
            rewardUsdMicros: HOSTED_USAGE_REFERRAL_GROUP_REWARD_USD_MICROS,
            status: "target_bound",
            targetBoundAt: new Date(now.getTime() - 20 * 60_000),
            targetContainerMemberId,
          },
        });

        await expect(reconcileHostedUsageReferralRewardAfterCommit({
          prisma: observer,
          referralId,
        })).resolves.toBeNull();
        await expect(reconcileHostedUsageReferralRewardAfterCommit({
          prisma: observer,
          referralId,
        })).resolves.toBeNull();
        await expect(observer.$transaction((tx) =>
          settleHostedUsageCreditForUsageTx({
            beneficiaryMemberId: referrerMemberId,
            debitUsdMicros: 1_500_000n,
            effectiveAt: now,
            sourceUsageId: `usage:${referralId}`,
            tx,
          }), transactionOptions)
        ).resolves.toEqual({
          absorbedUsdMicros: 0n,
          balanceUsdMicros: 2_000_000n,
          debitedUsdMicros: 1_500_000n,
          ledgerVersion: 2n,
        });

        await expect(Promise.all([
          observer.hostedMember.findUniqueOrThrow({
            select: {
              usageCreditBalanceUsdMicros: true,
              usageCreditLedgerVersion: true,
            },
            where: { id: referrerMemberId },
          }),
          observer.hostedUsageCreditGrant.findMany({
            select: {
              entry: {
                select: {
                  amountUsdMicros: true,
                  kind: true,
                  parentGrantEntryId: true,
                  purchaseId: true,
                  referralId: true,
                },
              },
              remainingUsdMicros: true,
            },
            where: {
              entry: { beneficiaryMemberId: referrerMemberId },
            },
          }),
          observer.hostedUsageCreditEntry.findMany({
            orderBy: { beneficiarySequence: "asc" },
            select: {
              amountUsdMicros: true,
              beneficiarySequence: true,
              kind: true,
              parentGrantEntryId: true,
              purchaseId: true,
              referralId: true,
            },
            where: { beneficiaryMemberId: referrerMemberId },
          }),
          observer.hostedUsageReferral.findUniqueOrThrow({
            select: {
              observedEventKeysJson: true,
              observedSpeakerKeysJson: true,
              rewardedAt: true,
              status: true,
            },
            where: { id: referralId },
          }),
        ])).resolves.toEqual([
          {
            usageCreditBalanceUsdMicros:
              2_000_000n,
            usageCreditLedgerVersion: 2n,
          },
          [{
            entry: {
              amountUsdMicros:
                HOSTED_USAGE_REFERRAL_GROUP_REWARD_USD_MICROS,
              kind: "referral_grant",
              parentGrantEntryId: null,
              purchaseId: null,
              referralId,
            },
            remainingUsdMicros: 2_000_000n,
          }],
          [
            {
              amountUsdMicros:
                HOSTED_USAGE_REFERRAL_GROUP_REWARD_USD_MICROS,
              beneficiarySequence: 1n,
              kind: "referral_grant",
              parentGrantEntryId: null,
              purchaseId: null,
              referralId,
            },
            {
              amountUsdMicros: -1_500_000n,
              beneficiarySequence: 2n,
              kind: "usage_debit",
              parentGrantEntryId: expect.any(String),
              purchaseId: null,
              referralId,
            },
          ],
          {
            observedEventKeysJson: null,
            observedSpeakerKeysJson: null,
            rewardedAt: expect.any(Date),
            status: "rewarded",
          },
        ]);
      } finally {
        await observer.hostedUsageCreditGrant.deleteMany({
          where: {
            entry: { beneficiaryMemberId: referrerMemberId },
          },
        });
        await observer.hostedUsageCreditEntry.deleteMany({
          where: { beneficiaryMemberId: referrerMemberId },
        });
        await observer.hostedUsageReferral.deleteMany({
          where: { id: referralId },
        });
        await observer.hostedThreadContainer.deleteMany({
          where: { memberId: targetContainerMemberId },
        });
        await observer.hostedMember.deleteMany({
          where: { id: { in: [referrerMemberId, targetContainerMemberId] } },
        });
        await observer.$disconnect();
      }
    });

    it("enforces policy-scoped referral uniqueness in PostgreSQL", async () => {
      const fixtureId = randomUUID();
      const referrerMemberId = `member_usage_referral_policy_${fixtureId}`;
      const otherBeneficiaryMemberId =
        `member_usage_referral_policy_destination_${fixtureId}`;
      const targetContainerMemberId =
        `member_usage_referral_policy_target_${fixtureId}`;
      const prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 24 * 60 * 60_000);
      const activeGroupReferralId =
        `hur_usage_referral_policy_group_${fixtureId}`;
      const newPersonReferralId =
        `hur_usage_referral_policy_person_${fixtureId}`;

      try {
        await prisma.hostedMember.createMany({
          data: [
            {
              billingStatus: "active",
              id: referrerMemberId,
            },
            {
              billingStatus: "not_started",
              id: targetContainerMemberId,
            },
            {
              billingStatus: "active",
              id: otherBeneficiaryMemberId,
            },
          ],
        });
        await prisma.hostedThreadContainer.create({
          data: {
            memberId: targetContainerMemberId,
            ownerMemberId: referrerMemberId,
          },
        });
        await prisma.hostedUsageReferral.createMany({
          data: [
            {
              armedAt: now,
              beneficiaryMemberId: referrerMemberId,
              expiresAt,
              id: activeGroupReferralId,
              policyCode: "active_group_v1",
              policyVersion: HOSTED_USAGE_REFERRAL_POLICY_VERSION,
              referrerMemberId,
              referrerSubjectKey: "authenticated-member",
              rewardUsdMicros:
                HOSTED_USAGE_REFERRAL_GROUP_REWARD_USD_MICROS,
              status: "armed",
            },
            {
              armedAt: now,
              beneficiaryMemberId: referrerMemberId,
              expiresAt,
              id: newPersonReferralId,
              policyCode: "new_person_activation_v1",
              policyVersion: HOSTED_USAGE_REFERRAL_POLICY_VERSION,
              referrerMemberId,
              referrerSubjectKey: "authenticated-member",
              rewardUsdMicros:
                HOSTED_USAGE_REFERRAL_PERSON_REWARD_USD_MICROS,
              status: "armed",
            },
          ],
        });
        await expect(prisma.hostedUsageReferral.create({
          data: {
            armedAt: now,
            beneficiaryMemberId: otherBeneficiaryMemberId,
            expiresAt,
            id: `hur_usage_referral_policy_duplicate_${fixtureId}`,
            policyCode: "active_group_v1",
            policyVersion: HOSTED_USAGE_REFERRAL_POLICY_VERSION,
            referrerMemberId,
            referrerSubjectKey: "authenticated-member",
            rewardUsdMicros:
              HOSTED_USAGE_REFERRAL_GROUP_REWARD_USD_MICROS,
            status: "armed",
          },
        })).rejects.toMatchObject({ code: "P2002" });

        await expect(prisma.hostedUsageReferral.updateMany({
          data: {
            status: "target_bound",
            targetBoundAt: now,
            targetContainerMemberId,
          },
          where: {
            id: {
              in: [activeGroupReferralId, newPersonReferralId],
            },
          },
        })).resolves.toMatchObject({ count: 2 });
        await expect(prisma.hostedUsageReferral.create({
          data: {
            armedAt: now,
            beneficiaryMemberId: referrerMemberId,
            expiresAt,
            id: `hur_usage_referral_target_duplicate_${fixtureId}`,
            policyCode: "active_group_v1",
            policyVersion: HOSTED_USAGE_REFERRAL_POLICY_VERSION,
            referrerMemberId,
            referrerSubjectKey: "authenticated-member",
            rewardUsdMicros:
              HOSTED_USAGE_REFERRAL_GROUP_REWARD_USD_MICROS,
            status: "target_bound",
            targetBoundAt: now,
            targetContainerMemberId,
          },
        })).rejects.toMatchObject({ code: "P2002" });
        await expect(prisma.hostedUsageReferral.create({
          data: {
            armedAt: now,
            beneficiaryMemberId: otherBeneficiaryMemberId,
            expiresAt,
            id: `hur_usage_referral_policy_future_${fixtureId}`,
            policyCode: "active_group_v1",
            policyVersion: HOSTED_USAGE_REFERRAL_POLICY_VERSION,
            referrerMemberId,
            referrerSubjectKey: "authenticated-member",
            rewardUsdMicros:
              HOSTED_USAGE_REFERRAL_GROUP_REWARD_USD_MICROS,
            status: "armed",
          },
        })).resolves.toMatchObject({
          beneficiaryMemberId: otherBeneficiaryMemberId,
          policyCode: "active_group_v1",
          status: "armed",
        });

        const indexes = await prisma.$queryRaw<Array<{
          indexDefinition: string;
          indexName: string;
        }>>`
          SELECT
            indexdef AS "indexDefinition",
            indexname AS "indexName"
          FROM pg_indexes
          WHERE schemaname = current_schema()
            AND tablename = 'hosted_usage_referral'
            AND indexname IN (
              'hosted_usage_referral_one_armed_policy_per_referrer',
              'hosted_usage_referral_target_policy_key',
              'hosted_usage_referral_one_armed_per_referrer',
              'hosted_usage_referral_target_container_key'
            )
          ORDER BY indexname
        `;
        expect(indexes.map(({ indexName }) => indexName)).toEqual([
          "hosted_usage_referral_one_armed_policy_per_referrer",
          "hosted_usage_referral_target_policy_key",
        ]);
        expect(indexes[0]?.indexDefinition).toContain(
          "(referrer_member_id, policy_code)",
        );
        expect(indexes[0]?.indexDefinition).toContain(
          "WHERE (status = 'armed'",
        );
        expect(indexes[1]?.indexDefinition).toContain(
          "(target_container_member_id, policy_code)",
        );
      } finally {
        await prisma.hostedUsageReferral.deleteMany({
          where: { referrerMemberId },
        });
        await prisma.hostedThreadContainer.deleteMany({
          where: { memberId: targetContainerMemberId },
        });
        await prisma.hostedMember.deleteMany({
          where: {
            id: {
              in: [
                referrerMemberId,
                otherBeneficiaryMemberId,
                targetContainerMemberId,
              ],
            },
          },
        });
        await prisma.$disconnect();
      }
    });

    it("rejects one concurrent same-policy arm across reward destinations", async () => {
      const fixtureId = randomUUID();
      const referrerMemberId =
        `member_usage_referral_policy_race_${fixtureId}`;
      const beneficiaryMemberIds = [
        `member_usage_referral_policy_race_a_${fixtureId}`,
        `member_usage_referral_policy_race_b_${fixtureId}`,
      ] as const;
      const firstClient = createPrismaClient({ databaseUrl, poolMax: 1 });
      const secondClient = createPrismaClient({ databaseUrl, poolMax: 1 });
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 24 * 60 * 60_000);

      try {
        await firstClient.hostedMember.createMany({
          data: [
            {
              billingStatus: "active",
              id: referrerMemberId,
            },
            ...beneficiaryMemberIds.map((id) => ({
              billingStatus: "active" as const,
              id,
            })),
          ],
        });

        const results = await Promise.allSettled(
          beneficiaryMemberIds.map((beneficiaryMemberId, index) => {
            const client = index === 0 ? firstClient : secondClient;
            return client.hostedUsageReferral.create({
              data: {
                armedAt: now,
                beneficiaryMemberId,
                expiresAt,
                id: `hur_usage_referral_policy_race_${index}_${fixtureId}`,
                policyCode: "active_group_v1",
                policyVersion: HOSTED_USAGE_REFERRAL_POLICY_VERSION,
                referrerMemberId,
                referrerSubjectKey: "authenticated-member",
                rewardUsdMicros:
                  HOSTED_USAGE_REFERRAL_GROUP_REWARD_USD_MICROS,
                status: "armed",
              },
            });
          }),
        );
        expect(results.filter(({ status }) => status === "fulfilled"))
          .toHaveLength(1);
        const rejected = results.find(({ status }) => status === "rejected");
        expect(rejected).toMatchObject({
          reason: { code: "P2002" },
          status: "rejected",
        });
        await expect(firstClient.hostedUsageReferral.count({
          where: {
            policyCode: "active_group_v1",
            referrerMemberId,
            status: "armed",
          },
        })).resolves.toBe(1);
      } finally {
        await firstClient.hostedUsageReferral.deleteMany({
          where: { referrerMemberId },
        });
        await firstClient.hostedMember.deleteMany({
          where: {
            id: { in: [referrerMemberId, ...beneficiaryMemberIds] },
          },
        });
        await Promise.all([
          firstClient.$disconnect(),
          secondClient.$disconnect(),
        ]);
      }
    });

    it("makes a selected policy set atomic against fresh-group binding", async () => {
      const fixtureId = randomUUID();
      const memberId = `member_usage_referral_arm_bind_${fixtureId}`;
      const targetContainerMemberId =
        `member_usage_referral_arm_bind_target_${fixtureId}`;
      const armClient = createPrismaClient({ databaseUrl, poolMax: 2 });
      const bindClient = createPrismaClient({ databaseUrl, poolMax: 2 });
      const now = new Date();
      const periodStart = new Date(now.getTime() - 24 * 60 * 60_000);
      const periodEnd = new Date(now.getTime() + 31 * 24 * 60 * 60_000);
      const sourceConversation = {
        channel: "linq" as const,
        linqService: "imessage" as const,
        threadId: `hid_${fixtureId.replaceAll("-", "")}`,
        threadIsDirect: true,
      };

      try {
        await armClient.hostedMember.create({
          data: {
            billingRef: {
              create: {
                currentBillingPhase: "paid",
                currentBillingPlanCode: "launch_monthly",
                currentPeriodEnd: periodEnd,
                currentPeriodStart: periodStart,
              },
            },
            billingStatus: "active",
            hostedAiUsagePeriods: {
              create: {
                billingPlanCode: "launch_monthly",
                limitUsdMicros:
                  getHostedAiUsageMonthlyAllowanceUsdMicros("launch_monthly"),
                periodEnd,
                periodStart,
                spentUsdMicros: 0n,
              },
            },
            id: memberId,
          },
        });
        await armClient.hostedMember.create({
          data: {
            billingStatus: "not_started",
            id: targetContainerMemberId,
          },
        });
        await armClient.hostedThreadContainer.create({
          data: {
            memberId: targetContainerMemberId,
            ownerMemberId: memberId,
          },
        });

        const [armResult, bindResult] = await Promise.all([
          handleHostedUsageReferralGroupTool({
            enabled: true,
            memberId,
            prisma: armClient,
            request: {
              action: "arm_usage_referral",
              policyCodes: [
                "new_person_activation_v1",
                "active_group_v1",
              ],
              sourceConversation,
            },
          }),
          bindClient.$transaction((tx) =>
            bindArmedHostedUsageReferralToNewContainerTx({
              enabled: true,
              occurredAt: new Date(now.getTime() + 1_000),
              ownerMemberId: memberId,
              targetChannel: "linq",
              targetContainerMemberId,
              targetLinqService: "imessage",
              tx,
            })
          ),
        ]);
        expect(armResult).toMatchObject({
          action: "arm_usage_referral",
          result: { outcome: "armed", status: "ok" },
        });
        expect([0, 2]).toContain(bindResult.referralIds.length);

        const referrals = await armClient.hostedUsageReferral.findMany({
          orderBy: { policyCode: "asc" },
          select: {
            policyCode: true,
            status: true,
            targetContainerMemberId: true,
          },
          where: { referrerMemberId: memberId },
        });
        expect(referrals).toHaveLength(2);
        expect(new Set(referrals.map(({ status }) => status)).size).toBe(1);
        expect(
          referrals.every(({ status }) =>
            status === "armed" || status === "target_bound"
          ),
        ).toBe(true);
        if (referrals[0]?.status === "target_bound") {
          expect(referrals.every((referral) =>
            referral.targetContainerMemberId === targetContainerMemberId
          )).toBe(true);
        } else {
          expect(referrals.every((referral) =>
            referral.targetContainerMemberId === null
          )).toBe(true);
        }
      } finally {
        await armClient.hostedUsageReferral.deleteMany({
          where: { referrerMemberId: memberId },
        });
        await armClient.hostedThreadContainer.deleteMany({
          where: { memberId: targetContainerMemberId },
        });
        await armClient.hostedMember.deleteMany({
          where: { id: { in: [memberId, targetContainerMemberId] } },
        });
        await Promise.all([
          armClient.$disconnect(),
          bindClient.$disconnect(),
        ]);
      }
    });

    it("completes the direct-personal referral read-arm-read-cancel flow on one PostgreSQL pool connection", async () => {
      const fixtureId = randomUUID();
      const memberId = `member_usage_referral_direct_${fixtureId}`;
      const prisma = createPrismaClient({ databaseUrl, poolMax: 1 });
      const now = new Date();
      const periodStart = new Date(now.getTime() - 24 * 60 * 60_000);
      const periodEnd = new Date(now.getTime() + 31 * 24 * 60 * 60_000);
      const sourceConversation = {
        channel: "linq" as const,
        linqService: "imessage" as const,
        threadId: `hid_${fixtureId.replaceAll("-", "")}`,
        threadIsDirect: true,
      };
      const processWarningSpy = vi.spyOn(process, "emitWarning");
      const consoleWarningSpy = vi.spyOn(console, "warn");

      try {
        await prisma.hostedMember.create({
          data: {
            billingRef: {
              create: {
                currentBillingPhase: "paid",
                currentBillingPlanCode: "launch_monthly",
                currentPeriodEnd: periodEnd,
                currentPeriodStart: periodStart,
              },
            },
            billingStatus: "active",
            hostedAiUsagePeriods: {
              create: {
                billingPlanCode: "launch_monthly",
                limitUsdMicros:
                  getHostedAiUsageMonthlyAllowanceUsdMicros("launch_monthly"),
                periodEnd,
                periodStart,
                spentUsdMicros: 0n,
              },
            },
            id: memberId,
          },
        });

        await expect(handleHostedUsageReferralGroupTool({
          enabled: true,
          memberId,
          prisma,
          request: {
            action: "read_usage_referral",
            sourceConversation,
          },
        })).resolves.toMatchObject({
          result: {
            outcome: "read",
            referral: {
              activeMissions: [],
              availablePolicies: expect.arrayContaining([
                expect.objectContaining({
                  code: "new_person_activation_v1",
                }),
              ]),
            },
            status: "ok",
          },
        });
        await expect(handleHostedUsageReferralGroupTool({
          enabled: true,
          memberId,
          prisma,
          request: {
            action: "arm_usage_referral",
            policyCodes: ["new_person_activation_v1"],
            sourceConversation,
          },
        })).resolves.toMatchObject({
          result: {
            outcome: "armed",
            referral: {
              activeMissions: [{
                destinationKind: "personal",
                policyCode: "new_person_activation_v1",
                state: "armed",
              }],
            },
            status: "ok",
          },
        });
        await expect(handleHostedUsageReferralGroupTool({
          enabled: true,
          memberId,
          prisma,
          request: { action: "read_usage_referral" },
        })).resolves.toMatchObject({
          result: {
            outcome: "read",
            referral: {
              activeMissions: [{
                destinationKind: "personal",
                policyCode: "new_person_activation_v1",
                state: "armed",
              }],
            },
            status: "ok",
          },
        });
        await expect(handleHostedUsageReferralGroupTool({
          enabled: true,
          memberId,
          prisma,
          request: {
            action: "cancel_usage_referral",
            policyCode: "new_person_activation_v1",
          },
        })).resolves.toMatchObject({
          result: {
            outcome: "canceled",
            referral: { activeMissions: [] },
            status: "ok",
          },
        });

        await expect(prisma.hostedUsageReferral.findMany({
          select: {
            beneficiaryMemberId: true,
            referrerMemberId: true,
            sourceConversationJson: true,
            status: true,
            terminalAt: true,
            terminalReason: true,
          },
          where: { beneficiaryMemberId: memberId },
        })).resolves.toEqual([{
          beneficiaryMemberId: memberId,
          referrerMemberId: memberId,
          sourceConversationJson: null,
          status: "canceled",
          terminalAt: expect.any(Date),
          terminalReason: "referrer_canceled",
        }]);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const concurrentQueryWarnings = [
          ...processWarningSpy.mock.calls.map((call) =>
            stringifyWarningValue(call[0])
          ),
          ...consoleWarningSpy.mock.calls.map((call) =>
            call.map(stringifyWarningValue).join(" ")
          ),
        ].filter((message) =>
          message.includes(
            "client.query() when the client is already executing a query",
          )
        );
        const databasePoolPressureWarnings =
          consoleWarningSpy.mock.calls.filter((call) =>
            call[0] === "Hosted web database pool pressure."
          );
        expect(concurrentQueryWarnings).toEqual([]);
        for (const warning of databasePoolPressureWarnings) {
          expect(warning[1]).toEqual(expect.objectContaining({
            waitingRequests: 0,
          }));
        }
      } finally {
        consoleWarningSpy.mockRestore();
        processWarningSpy.mockRestore();
        await prisma.hostedUsageReferral.deleteMany({
          where: { beneficiaryMemberId: memberId },
        });
        await prisma.hostedAiUsagePeriod.deleteMany({ where: { memberId } });
        await prisma.hostedMemberBillingRef.deleteMany({ where: { memberId } });
        await prisma.hostedMember.deleteMany({ where: { id: memberId } });
        await prisma.$disconnect();
      }
    });

    it("completes and celebrates a new-person referral exactly once", async () => {
      const fixtureId = randomUUID();
      const referrerMemberId = `member_usage_referral_new_referrer_${fixtureId}`;
      const sourceContainerMemberId =
        `member_usage_referral_new_source_${fixtureId}`;
      const targetContainerMemberId =
        `member_usage_referral_new_target_${fixtureId}`;
      const introducedMemberId =
        `member_usage_referral_new_introduced_${fixtureId}`;
      const referralId = `hur_usage_referral_new_${fixtureId}`;
      const sourceThreadId = `linq-thread-${fixtureId}`;
      const sourceAccountLookupKey = `linq-account-${fixtureId}`;
      const sourceThreadIdentityLookupKey =
        createHostedExternalThreadIdentityLookupKey({
          channel: "linq",
          threadId: sourceThreadId,
        });
      const sourceThreadLookupKey = createHostedExternalThreadLookupKey({
        accountLookupKey: sourceAccountLookupKey,
        channel: "linq",
        threadId: sourceThreadId,
      });
      if (!sourceThreadIdentityLookupKey || !sourceThreadLookupKey) {
        throw new Error("Expected blinded source-thread lookup keys.");
      }
      const observer = createPrismaClient({ databaseUrl, poolMax: 2 });
      const now = new Date();
      const armedAt = new Date(now.getTime() - 20 * 60_000);
      const targetBoundAt = new Date(now.getTime() - 15 * 60_000);
      const preActivationMessageAt = new Date(now.getTime() - 12 * 60_000);
      const activatedAt = new Date(now.getTime() - 10 * 60_000);
      const qualifiedAt = new Date(now.getTime() - 5 * 60_000);
      const celebrationDedupeKey =
        `assistant.notification.requested:usage-referral-reward:${referralId}`;

      setHostedSecureBoxStringTestCodecForTests({
        decrypt(input) {
          return input.value;
        },
        encrypt(input) {
          return input.value;
        },
      });
      try {
        await observer.hostedMember.createMany({
          data: [
            { billingStatus: "active", id: referrerMemberId },
            {
              assistantModelPreference: "gpt-6.2-sol",
              billingStatus: "active",
              id: sourceContainerMemberId,
            },
            { billingStatus: "not_started", id: targetContainerMemberId },
            { billingStatus: "active", id: introducedMemberId },
          ],
        });
        await observer.hostedThreadContainer.createMany({
          data: [
            {
              memberId: sourceContainerMemberId,
              ownerMemberId: referrerMemberId,
            },
            {
              memberId: targetContainerMemberId,
              ownerMemberId: referrerMemberId,
            },
          ],
        });
        const sourceDeliveryRoute = buildHostedThreadDeliveryRoute({
          accountLookupKey: sourceAccountLookupKey,
          channel: "linq",
          threadId: sourceThreadId,
        });
        await observer.hostedThreadRoute.create({
          data: {
            channel: "linq",
            containerMemberId: sourceContainerMemberId,
            deliveryRouteEncrypted: await sealHostedThreadDeliveryRoute({
              containerMemberId: sourceContainerMemberId,
              prisma: observer,
              route: sourceDeliveryRoute,
            }),
            threadIdentityLookupKey: sourceThreadIdentityLookupKey,
            threadLookupKey: sourceThreadLookupKey,
          },
        });
        await observer.hostedUsageReferral.create({
          data: {
            armedAt,
            beneficiaryMemberId: sourceContainerMemberId,
            expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
            humanMessageCount: 0,
            id: referralId,
            nonReferrerMessageCount: 0,
            policyCode: "new_person_activation_v1",
            policyVersion: HOSTED_USAGE_REFERRAL_POLICY_VERSION,
            referrerMemberId,
            referrerSubjectKey: "authenticated-member",
            rewardUsdMicros:
              HOSTED_USAGE_REFERRAL_PERSON_REWARD_USD_MICROS,
            status: "target_bound",
            targetBoundAt,
            targetContainerMemberId,
          },
        });

        await expect(observer.$transaction((tx) =>
          observeHostedUsageReferralInboundTx({
            containerMemberId: targetContainerMemberId,
            enabled: true,
            eventKey: "introduced-member-before-activation",
            occurredAt: preActivationMessageAt,
            senderMemberId: introducedMemberId,
            senderSubjectKey: "introduced-member",
            tx,
          })
        )).resolves.toEqual({
          isBoundReferralTarget: true,
          qualificationCandidateReferralIds: [],
        });
        await expect(observer.hostedUsageReferral.findUniqueOrThrow({
          select: { introducedMemberId: true, qualifiedAt: true, status: true },
          where: { id: referralId },
        })).resolves.toEqual({
          introducedMemberId: null,
          qualifiedAt: null,
          status: "target_bound",
        });

        await observer.hostedMailboxItem.create({
          data: {
            dedupeKey: `member.activated:${introducedMemberId}`,
            id: `hmi_usage_referral_activation_${fixtureId}`,
            kind: "member.activated",
            lane: "system",
            laneSeq: 1n,
            occurredAt: activatedAt,
            payloadSchema: "murph.hosted-execution.member-activated.v1",
            userId: introducedMemberId,
          },
        });
        await expect(observer.$transaction((tx) =>
          observeHostedUsageReferralInboundTx({
            containerMemberId: targetContainerMemberId,
            enabled: true,
            eventKey: "introduced-member-after-activation",
            occurredAt: qualifiedAt,
            senderMemberId: introducedMemberId,
            senderSubjectKey: "introduced-member",
            tx,
          })
        )).resolves.toEqual({
          isBoundReferralTarget: true,
          qualificationCandidateReferralIds: [referralId],
        });

        const first = await reconcileHostedUsageReferralRewardAfterCommit({
          prisma: observer,
          referralId,
        });
        await expect(reconcileHostedUsageReferralRewardAfterCommit({
          prisma: observer,
          referralId,
        })).resolves.toBeNull();

        expect(first).toMatchObject({
          eventId: celebrationDedupeKey,
          linqChatId: sourceThreadId,
          mailboxItemId: expect.any(String),
          source: "linq",
          userId: sourceContainerMemberId,
          wakeMailboxCheckpoint: {
            lane: "system",
            laneSeq: expect.any(String),
          },
        });
        const mailboxItem = await observer.hostedMailboxItem.findUniqueOrThrow({
          include: { payload: true },
          where: {
            userId_dedupeKey: {
              dedupeKey: celebrationDedupeKey,
              userId: sourceContainerMemberId,
            },
          },
        });
        const persistedPayload = await decodeHostedMailboxStoredPayload({
          dedupeKey: mailboxItem.dedupeKey,
          kind: mailboxItem.kind,
          lane: mailboxItem.lane,
          laneSeq: mailboxItem.laneSeq,
          mailboxItemId: mailboxItem.id,
          occurredAt: mailboxItem.occurredAt.toISOString(),
          payloadCiphertext: mailboxItem.payload?.payloadCiphertext,
          payloadInlineCiphertext: mailboxItem.payloadInlineCiphertext,
          payloadSchema: mailboxItem.payloadSchema,
          prisma: observer,
          userId: sourceContainerMemberId,
        });
        expect(persistedPayload).toMatchObject({
          notification: {
            instructions: expect.stringContaining(
              "about 10 more days of Murph usage for this room",
            ),
          },
        });
        expect(JSON.stringify(persistedPayload)).not.toMatch(
          /about \d+ more messages/iu,
        );
        await expect(Promise.all([
          observer.hostedUsageReferral.findUniqueOrThrow({
            select: {
              celebrationQueuedAt: true,
              rewardedAt: true,
              status: true,
            },
            where: { id: referralId },
          }),
          observer.hostedUsageCreditEntry.count({
            where: { kind: "referral_grant", referralId },
          }),
          observer.hostedUsageCreditGrant.count({
            where: { entry: { referralId } },
          }),
          observer.hostedMailboxItem.findMany({
            select: { dedupeKey: true, kind: true, userId: true },
            where: {
              dedupeKey: celebrationDedupeKey,
              userId: sourceContainerMemberId,
            },
          }),
        ])).resolves.toEqual([
          {
            celebrationQueuedAt: expect.any(Date),
            rewardedAt: expect.any(Date),
            status: "rewarded",
          },
          1,
          1,
          [{
            dedupeKey: celebrationDedupeKey,
            kind: "assistant.notification.requested",
            userId: sourceContainerMemberId,
          }],
        ]);
      } finally {
        setHostedSecureBoxStringTestCodecForTests(null);
        await observer.hostedMailboxPayload.deleteMany({
          where: {
            userId: { in: [sourceContainerMemberId, introducedMemberId] },
          },
        });
        await observer.hostedMailboxItem.deleteMany({
          where: {
            userId: { in: [sourceContainerMemberId, introducedMemberId] },
          },
        });
        await observer.hostedMailboxLaneCounter.deleteMany({
          where: {
            userId: { in: [sourceContainerMemberId, introducedMemberId] },
          },
        });
        await observer.hostedWorkspace.deleteMany({
          where: { userId: sourceContainerMemberId },
        });
        await observer.hostedUsageCreditGrant.deleteMany({
          where: { entry: { referralId } },
        });
        await observer.hostedUsageCreditEntry.deleteMany({
          where: { referralId },
        });
        await observer.hostedUsageReferral.deleteMany({
          where: { id: referralId },
        });
        await observer.hostedThreadRoute.deleteMany({
          where: {
            containerMemberId: {
              in: [sourceContainerMemberId, targetContainerMemberId],
            },
          },
        });
        await observer.hostedThreadContainer.deleteMany({
          where: {
            memberId: {
              in: [sourceContainerMemberId, targetContainerMemberId],
            },
          },
        });
        await observer.hostedMember.deleteMany({
          where: {
            id: {
              in: [
                referrerMemberId,
                sourceContainerMemberId,
                targetContainerMemberId,
                introducedMemberId,
              ],
            },
          },
        });
        await observer.$disconnect();
      }
    });

    it("composes a personal referral celebration from the frozen source exactly once", async () => {
      const fixtureId = randomUUID();
      const memberId = `member_usage_referral_personal_${fixtureId}`;
      const targetContainerMemberId =
        `member_usage_referral_personal_target_${fixtureId}`;
      const referralId = `hur_usage_referral_personal_${fixtureId}`;
      const sourceThreadId = `linq-personal-thread-${fixtureId}`;
      const sourceContactLookupKey = createHostedPhoneLookupKey(
        "+15550100001",
      );
      if (!sourceContactLookupKey) {
        throw new Error("Expected a blinded source contact lookup key.");
      }
      const celebrationDedupeKey =
        `assistant.notification.requested:usage-referral-reward:${referralId}`;
      const observer = createPrismaClient({ databaseUrl, poolMax: 2 });
      const now = new Date();

      setHostedSecureBoxStringTestCodecForTests({
        decrypt(input) {
          return input.value;
        },
        encrypt(input) {
          return input.value;
        },
      });
      try {
        await observer.hostedMember.createMany({
          data: [
            {
              assistantHumor: 8,
              assistantTone: "formal",
              assistantUnhinged: 4,
              billingStatus: "active",
              id: memberId,
            },
            {
              billingStatus: "not_started",
              id: targetContainerMemberId,
            },
          ],
        });
        await observer.hostedMemberIdentity.create({
          data: {
            memberId,
            phoneLookupKey: sourceContactLookupKey,
          },
        });
        await observer.hostedThreadContainer.create({
          data: {
            memberId: targetContainerMemberId,
            ownerMemberId: memberId,
          },
        });
        await observer.$transaction((tx) =>
          upsertHostedMemberHomeLinqBindingTx({
            homeLineAssignedAt: now,
            linqChatId: sourceThreadId,
            memberId,
            participantContact: {
              kind: "phone",
              lookupKey: sourceContactLookupKey,
            },
            prisma: tx,
            recipientPhone: null,
          }), transactionOptions);
        const sourceDestination =
          await resolveHostedAssistantNotificationDestination({
            directChannel: "linq",
            memberId,
            prisma: observer,
          });
        expect(sourceDestination).toMatchObject({
          conversationShape: "direct-member",
          route: {
            channel: "linq",
            delivery: {
              kind: "thread",
              target: sourceThreadId,
            },
            threadIsDirect: true,
          },
        });
        if (
          sourceDestination?.conversationShape !== "direct-member"
          || sourceDestination.route.channel !== "linq"
          || sourceDestination.route.delivery.kind !== "thread"
          || !sourceDestination.route.threadId
        ) {
          throw new Error(
            "Expected the personal member's direct Linq notification route.",
          );
        }
        const sourceThreadLookupKey = sourceDestination.route.threadId;
        await observer.hostedUsageReferral.create({
          data: {
            armedAt: new Date(now.getTime() - 30 * 60_000),
            beneficiaryMemberId: memberId,
            expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
            firstHumanMessageAt: new Date(now.getTime() - 15 * 60_000),
            humanMessageCount: 15,
            id: referralId,
            lastHumanMessageAt: new Date(now.getTime() - 5 * 60_000),
            nonReferrerMessageCount: 8,
            observedEventKeysJson: ["event_1"],
            observedSpeakerKeysJson: ["speaker_1", "speaker_2"],
            policyCode: "active_group_v1",
            policyVersion: HOSTED_USAGE_REFERRAL_POLICY_VERSION,
            qualifiedAt: new Date(now.getTime() - 5 * 60_000),
            referrerMemberId: memberId,
            referrerSubjectKey: "authenticated-member",
            rewardUsdMicros: HOSTED_USAGE_REFERRAL_GROUP_REWARD_USD_MICROS,
            sourceConversationJson: {
              channel: "linq",
              threadId: sourceThreadLookupKey,
              threadIsDirect: true,
            },
            status: "target_bound",
            targetBoundAt: new Date(now.getTime() - 20 * 60_000),
            targetContainerMemberId,
          },
        });

        const first = await reconcileHostedUsageReferralRewardAfterCommit({
          prisma: observer,
          referralId,
        });
        await expect(reconcileHostedUsageReferralRewardAfterCommit({
          prisma: observer,
          referralId,
        })).resolves.toBeNull();
        expect(first).toMatchObject({
          eventId: celebrationDedupeKey,
          linqChatId: sourceThreadId,
          mailboxItemId: expect.any(String),
          source: "linq",
          userId: memberId,
        });

        const mailboxItem = await observer.hostedMailboxItem.findUniqueOrThrow({
          include: { payload: true },
          where: {
            userId_dedupeKey: {
              dedupeKey: celebrationDedupeKey,
              userId: memberId,
            },
          },
        });
        const persistedPayload = await decodeHostedMailboxStoredPayload({
          dedupeKey: mailboxItem.dedupeKey,
          kind: mailboxItem.kind,
          lane: mailboxItem.lane,
          laneSeq: mailboxItem.laneSeq,
          mailboxItemId: mailboxItem.id,
          occurredAt: mailboxItem.occurredAt.toISOString(),
          payloadCiphertext: mailboxItem.payload?.payloadCiphertext,
          payloadInlineCiphertext: mailboxItem.payloadInlineCiphertext,
          payloadSchema: mailboxItem.payloadSchema,
          prisma: observer,
          userId: memberId,
        });
        expect(persistedPayload).toMatchObject({
          eventId: celebrationDedupeKey,
          kind: "assistant.notification.requested",
          notification: {
            deliveryDedupeToken:
              `usage-referral-reward:${referralId}`,
            deliveryDispatchMode: "queue-only",
            instructions: expect.stringContaining(
              "about 14 more days of Murph usage for your Murph",
            ),
            responsePolicy: { kind: "require_send" },
            route: {
              channel: "linq",
              delivery: {
                kind: "explicit",
                target: sourceThreadId,
              },
              threadId: sourceThreadLookupKey,
              threadIsDirect: true,
            },
          },
          userId: memberId,
        });
        expect(persistedPayload).toMatchObject({
          notification: {
            instructions: expect.stringContaining(
              "tone=formal; Humor=8/10; Unhinged=4/10",
            ),
          },
        });
        expect(persistedPayload).toMatchObject({
          notification: {
            instructions: expect.stringContaining(
              "This isolated completion has no transcript or room callback",
            ),
          },
        });
        expect(persistedPayload).toMatchObject({
          notification: {
            externalThreadRouteAuthority: {
              channel: "linq",
              containerMemberId: memberId,
              threadId: sourceThreadId,
            },
          },
        });
        const serializedPayload = JSON.stringify(persistedPayload);
        expect(serializedPayload).not.toContain('"conversationHistory"');
        expect(serializedPayload).not.toContain('"messages"');
        expect(serializedPayload).not.toContain('"referrer"');

        await expect(Promise.all([
          observer.hostedUsageReferral.findUniqueOrThrow({
            select: {
              celebrationQueuedAt: true,
              sourceConversationJson: true,
              status: true,
            },
            where: { id: referralId },
          }),
          observer.hostedUsageCreditEntry.count({
            where: { kind: "referral_grant", referralId },
          }),
          observer.hostedUsageCreditGrant.count({
            where: { entry: { referralId } },
          }),
          observer.hostedMailboxItem.count({
            where: {
              dedupeKey: celebrationDedupeKey,
              userId: memberId,
            },
          }),
        ])).resolves.toEqual([
          {
            celebrationQueuedAt: expect.any(Date),
            sourceConversationJson: null,
            status: "rewarded",
          },
          1,
          1,
          1,
        ]);
      } finally {
        setHostedSecureBoxStringTestCodecForTests(null);
        await observer.hostedMailboxPayload.deleteMany({
          where: { userId: memberId },
        });
        await observer.hostedMailboxItem.deleteMany({
          where: { userId: memberId },
        });
        await observer.hostedMailboxLaneCounter.deleteMany({
          where: { userId: memberId },
        });
        await observer.hostedWorkspace.deleteMany({
          where: { userId: memberId },
        });
        await observer.hostedUsageCreditGrant.deleteMany({
          where: { entry: { referralId } },
        });
        await observer.hostedUsageCreditEntry.deleteMany({
          where: { referralId },
        });
        await observer.hostedUsageReferral.deleteMany({
          where: { id: referralId },
        });
        await observer.hostedThreadContainer.deleteMany({
          where: { memberId: targetContainerMemberId },
        });
        await observer.hostedMemberRouting.deleteMany({
          where: { memberId },
        });
        await observer.hostedMemberIdentity.deleteMany({
          where: { memberId },
        });
        await observer.hostedMember.deleteMany({
          where: { id: { in: [memberId, targetContainerMemberId] } },
        });
        await observer.$disconnect();
      }
    });

    it("serializes different group referrers against one destination cap", async () => {
      const fixtureId = randomUUID();
      const sourceContainerMemberId = `member_usage_referral_source_${fixtureId}`;
      const qualifiedTargetContainerMemberId =
        `member_usage_referral_qualified_target_${fixtureId}`;
      const qualifiedReferralId =
        `hur_usage_referral_filler_0_${fixtureId}`;
      const referrerMemberIds = [
        `member_usage_referral_actor_a_${fixtureId}`,
        `member_usage_referral_actor_b_${fixtureId}`,
      ] as const;
      const fillerMemberIds = Array.from(
        { length: 5 },
        (_, index) => `member_usage_referral_filler_${index}_${fixtureId}`,
      );
      const phoneNumbers = [
        `+1555${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`,
        `+1666${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`,
      ] as const;
      const phoneLookupKeys = phoneNumbers.map((phoneNumber) =>
        createHostedPhoneLookupKey(phoneNumber)
      );
      if (phoneLookupKeys.some((lookupKey) => !lookupKey)) {
        throw new Error("Expected blind phone lookup keys for referral actors.");
      }
      const observer = createPrismaClient({ databaseUrl, poolMax: 5 });
      const firstClient = createPrismaClient({ databaseUrl, poolMax: 5 });
      const secondClient = createPrismaClient({ databaseUrl, poolMax: 5 });
      const now = new Date();
      const sourceConversation = {
        channel: "linq" as const,
        linqService: "imessage" as const,
        threadId: `hid_${fixtureId.replaceAll("-", "")}`,
        threadIsDirect: false,
      };

      try {
        await observer.hostedMember.createMany({
          data: [
            {
              billingStatus: "not_started",
              id: sourceContainerMemberId,
            },
            {
              billingStatus: "not_started",
              id: qualifiedTargetContainerMemberId,
            },
            ...referrerMemberIds.map((id) => ({
              billingStatus: "active" as const,
              id,
            })),
            ...fillerMemberIds.map((id) => ({
              billingStatus: "active" as const,
              id,
            })),
          ],
        });
        await observer.hostedThreadContainer.createMany({
          data: [
            {
              memberId: sourceContainerMemberId,
              ownerMemberId: referrerMemberIds[0],
            },
            {
              memberId: qualifiedTargetContainerMemberId,
              ownerMemberId: fillerMemberIds[0]!,
            },
          ],
        });
        await observer.hostedMemberIdentity.createMany({
          data: referrerMemberIds.map((memberId, index) => ({
            memberId,
            phoneLookupKey: phoneLookupKeys[index]!,
          })),
        });
        await observer.hostedUsageReferral.createMany({
          data: fillerMemberIds.map((referrerMemberId, index) =>
            index === 0
              ? {
                  armedAt: new Date(now.getTime() - 20 * 60_000),
                  beneficiaryMemberId: sourceContainerMemberId,
                  expiresAt: new Date(now.getTime() - 60_000),
                  firstHumanMessageAt:
                    new Date(now.getTime() - 15 * 60_000),
                  humanMessageCount: 15,
                  id: `hur_usage_referral_filler_${index}_${fixtureId}`,
                  lastHumanMessageAt:
                    new Date(now.getTime() - 2 * 60_000),
                  nonReferrerMessageCount: 8,
                  observedSpeakerKeysJson: ["speaker-a", "speaker-b"],
                  policyCode: "active_group_v1" as const,
                  policyVersion: HOSTED_USAGE_REFERRAL_POLICY_VERSION,
                  qualifiedAt: new Date(now.getTime() - 2 * 60_000),
                  referrerMemberId,
                  referrerSubjectKey: `filler-subject-${index}`,
                  rewardUsdMicros:
                    HOSTED_USAGE_REFERRAL_GROUP_REWARD_USD_MICROS,
                  status: "target_bound" as const,
                  targetBoundAt: new Date(now.getTime() - 15 * 60_000),
                  targetContainerMemberId: qualifiedTargetContainerMemberId,
                }
              : {
                  armedAt: new Date(now.getTime() - 60_000 - index),
                  beneficiaryMemberId: sourceContainerMemberId,
                  expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
                  id: `hur_usage_referral_filler_${index}_${fixtureId}`,
                  policyCode: "active_group_v1" as const,
                  policyVersion: HOSTED_USAGE_REFERRAL_POLICY_VERSION,
                  referrerMemberId,
                  referrerSubjectKey: `filler-subject-${index}`,
                  rewardUsdMicros:
                    HOSTED_USAGE_REFERRAL_GROUP_REWARD_USD_MICROS,
                  status: "armed" as const,
                }
          ),
        });

        for (const [index, referrerMemberId] of referrerMemberIds.entries()) {
          const read = await handleHostedUsageReferralGroupTool({
            enabled: true,
            memberId: sourceContainerMemberId,
            prisma: observer,
            request: {
              action: "read_usage_referral",
              linqSenderHandles: [phoneNumbers[index]!],
              sourceConversation,
            },
          });
          expect(read).toMatchObject({
            result: {
              referral: {
                availablePolicies: [{
                  code: "new_person_activation_v1",
                }],
              },
              status: "ok",
            },
          });
          expect(referrerMemberId).toBeTruthy();
        }

        const results = await Promise.all(
          referrerMemberIds.map((_, index) =>
            handleHostedUsageReferralGroupTool({
              enabled: true,
              memberId: sourceContainerMemberId,
              prisma: index === 0 ? firstClient : secondClient,
              request: {
                action: "arm_usage_referral",
                linqSenderHandles: [phoneNumbers[index]!],
                policyCodes: ["new_person_activation_v1"],
                sourceConversation,
              },
            })
          ),
        );

        expect(results.map((result) => result.result.status).sort()).toEqual([
          "ok",
          "unavailable",
        ]);
        expect(await observer.hostedUsageReferral.aggregate({
          where: {
            beneficiaryMemberId: sourceContainerMemberId,
            OR: [
              {
                expiresAt: { gt: now },
                status: { in: ["armed", "target_bound"] },
              },
              {
                qualifiedAt: { not: null },
                status: "target_bound",
              },
            ],
          },
          _sum: { rewardUsdMicros: true },
        })).toEqual({
          _sum: {
            rewardUsdMicros:
              HOSTED_USAGE_REFERRAL_BENEFICIARY_30D_CAP_USD_MICROS
              - 500_000n,
          },
        });
        expect(await observer.hostedUsageReferral.count({
          where: {
            beneficiaryMemberId: sourceContainerMemberId,
            referrerMemberId: { in: [...referrerMemberIds] },
            rewardUsdMicros:
              HOSTED_USAGE_REFERRAL_PERSON_REWARD_USD_MICROS,
            status: "armed",
          },
        })).toBe(1);
        await expect(reconcileHostedUsageReferralRewardAfterCommit({
          prisma: observer,
          referralId: qualifiedReferralId,
        })).rejects.toMatchObject({
          code: "HOSTED_THREAD_NOTIFICATION_ROUTE_REQUIRED",
        });
        await expect(reconcileHostedUsageReferralRewardAfterCommit({
          prisma: observer,
          referralId: qualifiedReferralId,
        })).rejects.toMatchObject({
          code: "HOSTED_THREAD_NOTIFICATION_ROUTE_REQUIRED",
        });
        await expect(Promise.all([
          observer.hostedUsageReferral.findUniqueOrThrow({
            select: { rewardedAt: true, status: true },
            where: { id: qualifiedReferralId },
          }),
          observer.hostedUsageCreditEntry.count({
            where: {
              kind: "referral_grant",
              referralId: qualifiedReferralId,
            },
          }),
        ])).resolves.toEqual([
          {
            rewardedAt: expect.any(Date),
            status: "rewarded",
          },
          1,
        ]);
      } finally {
        await observer.hostedUsageCreditGrant.deleteMany({
          where: { entry: { referralId: qualifiedReferralId } },
        });
        await observer.hostedUsageCreditEntry.deleteMany({
          where: { referralId: qualifiedReferralId },
        });
        await observer.hostedUsageReferral.deleteMany({
          where: { beneficiaryMemberId: sourceContainerMemberId },
        });
        await observer.hostedMemberIdentity.deleteMany({
          where: { memberId: { in: [...referrerMemberIds] } },
        });
        await observer.hostedThreadContainer.deleteMany({
          where: {
            memberId: {
              in: [
                sourceContainerMemberId,
                qualifiedTargetContainerMemberId,
              ],
            },
          },
        });
        await observer.hostedAiUsagePeriod.deleteMany({
          where: { memberId: sourceContainerMemberId },
        });
        await observer.hostedMember.deleteMany({
          where: {
            id: {
              in: [
                sourceContainerMemberId,
                qualifiedTargetContainerMemberId,
                ...referrerMemberIds,
                ...fillerMemberIds,
              ],
            },
          },
        });
        await Promise.all([
          observer.$disconnect(),
          firstClient.$disconnect(),
          secondClient.$disconnect(),
        ]);
      }
    });

    it("detaches a fulfilled sessionless direct purchase under the migrated constraint", async () => {
      const fixture = await createUsageCreditFixture({
        directTerminalCrossOwner: true,
      });
      const detachedAt = new Date("2026-07-16T12:06:00.000Z");

      try {
        await fixture.observer.hostedMember.update({
          data: { suspendedAt: detachedAt },
          where: { id: fixture.payerMemberId },
        });
        await fixture.firstClient.$transaction(async (tx) => {
          await assertHostedUsageCreditPurchasesReadyForAccountDeletionTx({
            memberIds: [fixture.payerMemberId],
            now: detachedAt,
            prisma: tx,
          });
          await tx.hostedMember.delete({
            where: { id: fixture.payerMemberId },
          });
        }, transactionOptions);

        await expect(
          fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
            select: {
              payerMemberId: true,
              reconciliationVersion: true,
              status: true,
              stripeChargeIdEncrypted: true,
              stripeChargeLookupKey: true,
              stripeCheckoutSessionIdEncrypted: true,
              stripeCheckoutSessionLookupKey: true,
              stripeCustomerIdEncrypted: true,
              stripePaymentIntentIdEncrypted: true,
              stripePaymentIntentLookupKey: true,
              stripePriceIdEncrypted: true,
            },
            where: { id: fixture.purchaseId },
          }),
        ).resolves.toEqual({
          payerMemberId: null,
          reconciliationVersion: 1n,
          status: HostedUsageCreditPurchaseStatus.fulfilled,
          stripeChargeIdEncrypted: null,
          stripeChargeLookupKey: expect.any(String),
          stripeCheckoutSessionIdEncrypted: null,
          stripeCheckoutSessionLookupKey: null,
          stripeCustomerIdEncrypted: null,
          stripePaymentIntentIdEncrypted: null,
          stripePaymentIntentLookupKey: expect.any(String),
          stripePriceIdEncrypted: null,
        });
      } finally {
        await cleanupUsageCreditFixture(fixture);
      }
    });

    it("frees a refill failure's slot before payer deletion detaches it under the migrated constraint", async () => {
      const fixtureId = randomUUID();
      const beneficiaryMemberId = `member_refill_failure_beneficiary_${fixtureId}`;
      const payerMemberId = `member_refill_failure_payer_${fixtureId}`;
      const authorizationId = `hgsa_refill_failure_${fixtureId}`;
      const purchaseId = `hucp_refill_failure_${fixtureId}`;
      const periodStartedAt = new Date("2026-08-01T00:00:00.000Z");
      const periodEndsAt = new Date("2026-09-01T00:00:00.000Z");
      const failedAt = new Date("2026-08-10T12:00:00.000Z");
      const deletedAt = new Date(failedAt.getTime() + 1_000);
      const observer = createPrismaClient({ databaseUrl, poolMax: 1 });
      const readReservation = () => observer.$transaction(async (tx) => {
        const lockedBeneficiary = await lockHostedUsageCreditBeneficiaryTx({
          beneficiaryMemberId,
          tx,
        });
        return readHostedUsageCreditGrantCapacityTx({
          expectedPurchaseId: purchaseId,
          lockedBeneficiary,
          tx,
        });
      }, transactionOptions);
      setHostedSecureBoxStringTestCodecForTests({
        decrypt: (input) => input.value,
        encrypt: (input) => input.value,
      });

      try {
        await observer.hostedMember.createMany({
          data: [
            { billingStatus: "active", id: beneficiaryMemberId },
            { billingStatus: "active", id: payerMemberId },
          ],
        });
        await observer.hostedGroupSponsorshipAuthorization.create({
          data: {
            anchorDay: 1,
            anchorEndOfMonth: false,
            beneficiaryMemberId,
            id: authorizationId,
            monthlyCapMinor: 1_000,
            payerMemberId,
            periodEndsAt,
            periodStartedAt,
            recoveryStartedAt: failedAt,
            status: HostedGroupSponsorshipAuthorizationStatus.recovery_required,
          },
        });
        await observer.hostedUsageCreditPurchase.create({
          data: {
            beneficiaryMemberId,
            cashAmountMinor: 500,
            cashCurrency: "usd",
            checkoutCancelUrl: "https://example.test/groups/fund/cancel",
            checkoutExpiresAt: periodEndsAt,
            checkoutRequestPolicyVersion: "hosted-usage-credit-checkout-v4",
            checkoutSuccessUrl: "https://example.test/groups/fund/success",
            clientRequestKey: `refill:${fixtureId}`,
            grantUsdMicros: 5_000_000n,
            groupSponsorshipAuthorizationId: authorizationId,
            groupSponsorshipChargeOrdinal: 1,
            groupSponsorshipPeriodStartedAt: periodStartedAt,
            id: purchaseId,
            lastReconciledAt: failedAt,
            offerCode: "usage_5_usd",
            payerMemberId,
            status: HostedUsageCreditPurchaseStatus.payment_failed,
            stripeCustomerIdEncrypted: `cus_refill_${fixtureId}`,
            stripeCustomerLookupKey: requireHostedUsageCreditLookupKey(
              createHostedStripeCustomerLookupKey(`cus_refill_${fixtureId}`),
              "customer",
            ),
            stripeLiveMode: false,
            stripePriceIdEncrypted: `price_refill_${fixtureId}`,
            stripePriceLookupKey: `price-lookup:${fixtureId}`,
            terminalAt: failedAt,
          },
        });
        await observer.hostedMember.update({
          data: { suspendedAt: failedAt },
          where: { id: payerMemberId },
        });
        await expect(readReservation()).resolves.toMatchObject({
          expectedPurchaseOwnsReservation: true,
        });
        await observer.$transaction(
          (tx) => cancelHostedGroupSponsorshipsForPayerAccountDeletionTx({
            now: deletedAt,
            payerMemberIds: [payerMemberId],
            tx,
          }),
          transactionOptions,
        );
        // A failure that still holds its slot is never detached.
        await expect(observer.$transaction(
          (tx) => assertHostedUsageCreditPurchasesReadyForAccountDeletionTx({
            memberIds: [payerMemberId],
            now: deletedAt,
            prisma: tx,
          }),
          transactionOptions,
        )).rejects.toMatchObject({
          code: "ACCOUNT_DELETION_USAGE_CREDIT_UNRESOLVED",
        });

        // The frozen period end lies weeks beyond Stripe's 24-hour Session
        // lifetime: Stripe rejects the replay and the list proves absence.
        usageCreditFinancialStripeMocks.stripe.checkout.sessions.create
          .mockReset()
          .mockRejectedValueOnce(Object.assign(
            new Error("expires_at must be less than 24 hours from now"),
            {
              rawType: "invalid_request_error",
              statusCode: 400,
              type: "StripeInvalidRequestError",
            },
          ));
        usageCreditFinancialStripeMocks.stripe.checkout.sessions.list
          .mockReset()
          .mockResolvedValueOnce({
            data: [],
            has_more: false,
            object: "list",
            url: "/v1/checkout/sessions",
          });
        await closeHostedUsageCreditPurchasesForAccountDeletion({
          memberIds: [payerMemberId],
          now: deletedAt,
          prisma: observer,
        });
        expect(
          usageCreditFinancialStripeMocks.stripe.checkout.sessions.list,
        ).toHaveBeenCalledWith(expect.objectContaining({
          customer: `cus_refill_${fixtureId}`,
        }));

        await observer.$transaction(async (tx) => {
          await assertHostedUsageCreditPurchasesReadyForAccountDeletionTx({
            memberIds: [payerMemberId],
            now: deletedAt,
            prisma: tx,
          });
          await tx.hostedMember.delete({ where: { id: payerMemberId } });
        }, transactionOptions);

        await expect(observer.hostedUsageCreditPurchase.findUniqueOrThrow({
          select: {
            beneficiaryMemberId: true,
            grantSlotReleasedAt: true,
            payerMemberId: true,
            status: true,
            stripeChargeLookupKey: true,
            stripeCheckoutSessionLookupKey: true,
            stripePaymentIntentLookupKey: true,
          },
          where: { id: purchaseId },
        })).resolves.toEqual({
          beneficiaryMemberId,
          grantSlotReleasedAt: deletedAt,
          payerMemberId: null,
          status: HostedUsageCreditPurchaseStatus.payment_failed,
          stripeChargeLookupKey: null,
          stripeCheckoutSessionLookupKey: null,
          stripePaymentIntentLookupKey: null,
        });
        await expect(readReservation()).resolves.toMatchObject({
          expectedPurchaseOwnsReservation: false,
          state: "available",
        });
      } finally {
        setHostedSecureBoxStringTestCodecForTests(null);
        await observer.hostedUsageCreditPurchase.deleteMany({
          where: { id: purchaseId },
        }).catch(() => undefined);
        await observer.hostedGroupSponsorshipAuthorization.deleteMany({
          where: { id: authorizationId },
        }).catch(() => undefined);
        await observer.hostedMember.deleteMany({
          where: { id: { in: [beneficiaryMemberId, payerMemberId] } },
        }).catch(() => undefined);
        await observer.$disconnect();
      }
    });

    it("frees a delayed Checkout payment's slot when Stripe reports it failed", async () => {
      const fixture = await createUsageCreditFixture({ crossOwner: true });
      const failedAt = new Date("2026-07-16T12:40:00.000Z");
      const sessionId = `cs_async_${randomUUID()}`;
      const paymentIntentId = `pi_async_${randomUUID()}`;
      const customerId = `cus_async_${randomUUID()}`;
      const priceId = `price_async_${randomUUID()}`;
      const successUrl = new URL("https://example.test/settings");
      successUrl.searchParams.set("usageFamily", "return");
      successUrl.searchParams.set("usageMember", fixture.beneficiaryMemberId);
      const readCapacity = () => fixture.observer.$transaction(async (tx) => {
        const lockedBeneficiary = await lockHostedUsageCreditBeneficiaryTx({
          beneficiaryMemberId: fixture.beneficiaryMemberId,
          tx,
        });
        return readHostedUsageCreditGrantCapacityTx({
          expectedPurchaseId: fixture.purchaseId,
          lockedBeneficiary,
          tx,
        });
      }, transactionOptions);
      setHostedSecureBoxStringTestCodecForTests({
        decrypt: (input) => input.value,
        encrypt: (input) => input.value,
      });
      try {
        const purchase = await fixture.observer.hostedUsageCreditPurchase.update({
          data: {
            checkoutSuccessUrl: successUrl.href,
            status: HostedUsageCreditPurchaseStatus.payment_pending,
            stripeCheckoutSessionIdEncrypted: sessionId,
            stripeCheckoutSessionLookupKey:
              createHostedStripeCheckoutSessionLookupKey(sessionId),
            stripeCustomerIdEncrypted: customerId,
            stripeCustomerLookupKey: requireHostedUsageCreditLookupKey(
              createHostedStripeCustomerLookupKey(customerId), "customer",
            ),
            stripePriceIdEncrypted: priceId,
            stripePriceLookupKey: requireHostedUsageCreditLookupKey(
              createHostedStripePriceLookupKey(priceId), "price",
            ),
          },
          where: { id: fixture.purchaseId },
        });
        await seedActivePurchaseGrantFragments({ count: 31, fixture });
        await expect(readCapacity()).resolves.toEqual({
          expectedPurchaseOwnsReservation: true,
          state: "at_capacity",
        });

        const metadata = {
          policyVersion: purchase.checkoutRequestPolicyVersion,
          purchaseId: purchase.id,
          purpose: "hosted_usage_credit",
        };
        const session = defineStripeFixture<Stripe.Checkout.Session>({
          adaptive_pricing: { enabled: false },
          amount_subtotal: 500,
          amount_total: 500,
          cancel_url: purchase.checkoutCancelUrl,
          client_reference_id: purchase.id,
          currency: "usd",
          customer: customerId,
          expires_at: Math.floor(purchase.checkoutExpiresAt.getTime() / 1000),
          id: sessionId,
          livemode: false,
          metadata,
          mode: "payment",
          object: "checkout.session",
          payment_intent: paymentIntentId,
          payment_status: "unpaid",
          status: "complete",
          success_url: purchase.checkoutSuccessUrl,
        });
        usageCreditFinancialStripeMocks.stripe.checkout.sessions.retrieve
          .mockReset()
          .mockResolvedValue(session);
        usageCreditFinancialStripeMocks.stripe.checkout.sessions.listLineItems
          .mockReset()
          .mockResolvedValue({
            data: [{ quantity: 1, price: { id: priceId } }],
            has_more: false,
            object: "list",
            url: "/v1/checkout/sessions/line_items",
          });
        usageCreditFinancialStripeMocks.stripe.paymentIntents.retrieve
          .mockReset()
          .mockResolvedValue(defineStripeFixture<Stripe.PaymentIntent>({
            amount: 500,
            amount_received: 0,
            currency: "usd",
            customer: customerId,
            id: paymentIntentId,
            latest_charge: null,
            livemode: false,
            metadata,
            object: "payment_intent",
            status: "requires_payment_method",
          }));
        const event = defineStripeFixture<Stripe.Event>({
          created: Math.floor(failedAt.getTime() / 1000),
          data: { object: session },
          id: `evt_async_${randomUUID()}`,
          livemode: false,
          object: "event",
          type: "checkout.session.async_payment_failed",
        });

        await expect(reconcileHostedUsageCreditStripeEvent({
          event,
          prisma: fixture.secondClient,
        })).resolves.toMatchObject({ granted: false, handled: true });
        const failed =
          await fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
            select: {
              grantSlotReleasedAt: true,
              reconciliationVersion: true,
              status: true,
              terminalAt: true,
            },
            where: { id: purchase.id },
          });
        expect(failed).toEqual({
          grantSlotReleasedAt: expect.any(Date),
          reconciliationVersion: 1n,
          status: HostedUsageCreditPurchaseStatus.payment_failed,
          terminalAt: failedAt,
        });
        await expect(readCapacity()).resolves.toEqual({
          expectedPurchaseOwnsReservation: false,
          state: "available",
        });

        await reconcileHostedUsageCreditStripeEvent({
          event,
          prisma: fixture.secondClient,
        });
        await expect(
          fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
            select: {
              grantSlotReleasedAt: true,
              reconciliationVersion: true,
              status: true,
              terminalAt: true,
            },
            where: { id: purchase.id },
          }),
        ).resolves.toEqual(failed);
      } finally {
        setHostedSecureBoxStringTestCodecForTests(null);
        await cleanupUsageCreditFixture(fixture);
      }
    });

    it.each(["cancellation", "account deletion"] as const)(
      "serializes full Stripe expiry with Family %s and releases once",
      async (closureKind) => {
        const fixture = await createUsageCreditFixture({ crossOwner: true });
        const closurePrepared = createDeferred();
        const allowClosureProvider = createDeferred();
        const stripeLocked = createDeferred();
        const allowStripe = createDeferred();
        const now = new Date("2026-07-16T12:31:00.000Z");
        const sessionId = `cs_family_${randomUUID()}`;
        const customerId = `cus_family_${randomUUID()}`;
        const priceId = `price_family_${randomUUID()}`;
        const cleanupId = `hbadc_family_${randomUUID()}`;
        const successUrl = new URL("https://example.test/settings");
        successUrl.searchParams.set("usageFamily", "return");
        successUrl.searchParams.set("usageMember", fixture.beneficiaryMemberId);
        let operations: Promise<PromiseSettledResult<unknown>[]> | undefined;
        setHostedSecureBoxStringTestCodecForTests({
          decrypt: (input) => input.value,
          encrypt: (input) => input.value,
        });
        try {
          const purchase = await fixture.observer.hostedUsageCreditPurchase.update({
            data: {
              id: `hucp_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
              checkoutSuccessUrl: successUrl.href,
              status: "checkout_open",
              stripeCheckoutSessionIdEncrypted: sessionId,
              stripeCheckoutSessionLookupKey:
                createHostedStripeCheckoutSessionLookupKey(sessionId),
              stripeCustomerIdEncrypted: customerId,
              stripeCustomerLookupKey: requireHostedUsageCreditLookupKey(
                createHostedStripeCustomerLookupKey(customerId), "customer",
              ),
              stripePriceIdEncrypted: priceId,
              stripePriceLookupKey: requireHostedUsageCreditLookupKey(
                createHostedStripePriceLookupKey(priceId), "price",
              ),
            },
            where: { id: fixture.purchaseId },
          });
          fixture.purchaseId = purchase.id;
          const session = defineStripeFixture<Stripe.Checkout.Session>({
            adaptive_pricing: { enabled: false },
            amount_subtotal: 500,
            amount_total: 500,
            cancel_url: purchase.checkoutCancelUrl,
            client_reference_id: purchase.id,
            currency: "usd",
            customer: customerId,
            expires_at: Math.floor(purchase.checkoutExpiresAt.getTime() / 1000),
            id: sessionId,
            livemode: false,
            metadata: {
              policyVersion: purchase.checkoutRequestPolicyVersion,
              purchaseId: purchase.id,
              purpose: "hosted_usage_credit",
            },
            mode: "payment",
            object: "checkout.session",
            payment_intent: null,
            payment_status: "unpaid",
            status: "expired",
            success_url: purchase.checkoutSuccessUrl,
          });
          usageCreditFinancialStripeMocks.stripe.checkout.sessions.retrieve
            .mockReset()
            .mockResolvedValue(session)
            .mockImplementationOnce(async () => {
              closurePrepared.resolve();
              await allowClosureProvider.promise;
              return session;
            });
          usageCreditFinancialStripeMocks.stripe.checkout.sessions.listLineItems
            .mockResolvedValue({
              data: [{ quantity: 1, price: { id: priceId } }],
              has_more: false,
              object: "list",
              url: "/v1/checkout/sessions/line_items",
            });
          const event = defineStripeFixture<Stripe.Event>({
            created: Math.floor(now.getTime() / 1000),
            data: { object: session },
            id: `evt_family_${randomUUID()}`,
            livemode: false,
            object: "event",
            type: "checkout.session.expired",
          });
          // Pause after the real wrapper's first lock, without substituting any
          // SQL or lock owner. The old wrapper holds the beneficiary here.
          const stripeClient = new Proxy(fixture.secondClient, {
            get(target, property) {
              if (property === "$transaction") {
                return (run: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
                  target.$transaction(async (tx) => {
                    let firstQuery = true;
                    return run(new Proxy(tx, {
                      get(transaction, key) {
                        if (key === "$queryRaw") {
                          return async (...args: Parameters<typeof tx.$queryRaw>) => {
                            const rows = await transaction.$queryRaw(...args);
                            if (firstQuery) {
                              firstQuery = false;
                              stripeLocked.resolve();
                              await allowStripe.promise;
                            }
                            return rows;
                          };
                        }
                        const value = Reflect.get(transaction, key, transaction);
                        return typeof value === "function" ? value.bind(transaction) : value;
                      },
                    }));
                  }, transactionOptions);
              }
              const value = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
          if (closureKind === "account deletion") {
            await fixture.observer.hostedMember.update({
              data: { suspendedAt: now },
              where: { id: fixture.payerMemberId },
            });
          }
          const closurePid = await readBackendPid(fixture.firstClient);
          const closure = closureKind === "account deletion"
            ? closeHostedUsageCreditPurchasesForAccountDeletion({
                memberIds: [fixture.payerMemberId], now, prisma: fixture.firstClient,
              })
            : expireHostedUsageCreditCheckout({
                now, payerMemberId: fixture.payerMemberId,
                prisma: fixture.firstClient, purchaseId: fixture.purchaseId,
              });
          operations = Promise.allSettled([closure]);
          await Promise.race([closurePrepared.promise, closure]);
          const reconciliation = reconcileHostedUsageCreditStripeEvent({
            event, prisma: stripeClient,
          });
          operations = Promise.allSettled([closure, reconciliation]);
          await Promise.race([stripeLocked.promise, reconciliation]);
          allowClosureProvider.resolve();
          await waitForBlockedBackend({ observer: fixture.observer, pid: closurePid });
          allowStripe.resolve();
          const results = await operations;
          expect(results).toEqual([
            expect.objectContaining({ status: "fulfilled" }),
            expect.objectContaining({ status: "fulfilled" }),
          ]);
          const released = await fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
            where: { id: purchase.id },
          });
          expect(released.status).toBe("expired");
          expect(released.grantSlotReleasedAt).toBeInstanceOf(Date);
          expect(released.reconciliationVersion).toBe(1n);
          await reconcileHostedUsageCreditStripeEvent({ event, prisma: fixture.secondClient });
          expect(await fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
            select: { grantSlotReleasedAt: true, reconciliationVersion: true },
            where: { id: purchase.id },
          })).toEqual({ grantSlotReleasedAt: released.grantSlotReleasedAt, reconciliationVersion: 1n });

          if (closureKind === "account deletion") {
            // Exercise the production deletion guard and receipt persistence in
            // the same final commit as member deletion; only KMS output is synthetic.
            await fixture.firstClient.$transaction(async (tx) => {
              await assertHostedUsageCreditPurchasesReadyForAccountDeletionTx({
                memberIds: [fixture.payerMemberId], now, prisma: tx,
              });
              await persistHostedAccountDeletionCleanupTx({
                cleanup: {
                  cloudflareCompletedAt: null, environment: "test", id: cleanupId,
                  kmsKeyName: "projects/test/locations/global/keyRings/test/cryptoKeys/test",
                  nextAttemptAt: now, payloadCiphertext: "synthetic-kms-ciphertext",

                  runtimeLogsCompletedAt: null, runtimeMemberIds: [fixture.payerMemberId],
                  stripeCustomerIds: [customerId], stripeCompletedAt: null,
                  stripeSubscriptionIds: [], temporalCompletedAt: null, temporalNextRuntimeIndex: 0,
                },
                prisma: tx,
              });
              await tx.hostedMember.delete({ where: { id: fixture.payerMemberId } });
            }, transactionOptions);
            expect(await fixture.observer.hostedMember.findUnique({
              where: { id: fixture.payerMemberId },
            })).toBeNull();
            expect(await fixture.observer.hostedAccountDeletionCleanup.findUnique({
              select: { id: true }, where: { id: cleanupId },
            })).toEqual({ id: cleanupId });
            await expect(reconcileHostedUsageCreditStripeEvent({
              event, prisma: fixture.secondClient,
            })).resolves.toMatchObject({ handled: true, granted: false });
          }
        } finally {
          allowClosureProvider.resolve();
          allowStripe.resolve();
          await operations;
          setHostedSecureBoxStringTestCodecForTests(null);
          await fixture.observer.hostedAccountDeletionCleanup.updateMany({
            data: { runtimeLogsCompletedAt: now, temporalCompletedAt: now },
            where: { id: cleanupId },
          });
          await fixture.observer.hostedAccountDeletionCleanup.deleteMany({ where: { id: cleanupId } });
          await cleanupUsageCreditFixture(fixture);
        }
      },
    );

    it("serializes Family reservation release behind owner-first subscription locking", async () => {
      const fixtureId = randomUUID();
      const beneficiaryMemberId = `member_family_credit_beneficiary_${fixtureId}`;
      const ownerMemberId = `member_family_credit_owner_${fixtureId}`;
      const observer = createPrismaClient({ databaseUrl, poolMax: 1 });
      const subscriptionClient = createPrismaClient({ databaseUrl, poolMax: 1 });
      const releaseClient = createPrismaClient({ databaseUrl, poolMax: 1 });
      const ownerLocked = createDeferred();
      const releaseSubscription = createDeferred();
      const reservationReleaseStarted = createDeferred<number>();

      try {
        await observer.hostedMember.createMany({
          data: [
            { billingStatus: "active", id: beneficiaryMemberId },
            { billingStatus: "active", id: ownerMemberId },
          ],
        });

        const subscriptionReconciliation = subscriptionClient.$transaction(
          async (tx) => {
            await tx.$queryRaw`
              SELECT id
              FROM hosted_member
              WHERE id = ${ownerMemberId}
              FOR UPDATE
            `;
            ownerLocked.resolve();
            await releaseSubscription.promise;
            await tx.$queryRaw`
              SELECT id
              FROM hosted_member
              WHERE id = ${beneficiaryMemberId}
              FOR UPDATE
            `;
            return "subscription" as const;
          },
          transactionOptions,
        );
        await ownerLocked.promise;

        const reservationRelease = releaseClient.$transaction(async (tx) => {
          reservationReleaseStarted.resolve(await readBackendPid(tx));
          await lockHostedUsageCreditPurchaseReservationOwnersTx({
            beneficiaryMemberId,
            memberLockOrder: "payer_first",
            payerMemberId: ownerMemberId,
            tx,
          });
          return "release" as const;
        }, transactionOptions);
        await waitForBlockedBackend({
          observer,
          pid: await reservationReleaseStarted.promise,
        });

        releaseSubscription.resolve();
        await expect(Promise.all([
          subscriptionReconciliation,
          reservationRelease,
        ])).resolves.toEqual(["subscription", "release"]);
      } finally {
        releaseSubscription.resolve();
        await observer.hostedMember.deleteMany({
          where: { id: { in: [beneficiaryMemberId, ownerMemberId] } },
        }).catch(() => undefined);
        await Promise.all([
          observer.$disconnect(),
          releaseClient.$disconnect(),
          subscriptionClient.$disconnect(),
        ]);
      }
    });

    it.each(["current", "legacy"] as const)(
      "persists %s sponsorship activation and current refills under the migrated constraint",
      async (policy) => {
        const fixture = await createUsageCreditFixture({ crossOwner: true });
        const now = new Date("2026-07-16T12:01:00.000Z");
        const offer = getHostedUsageCreditOfferDefinition("usage_5_usd");
        const grantUsdMicros = policy === "current" ? offer.grantUsdMicros : 5_000_000n;
        const rollback = new Error("rollback sponsorship grant proof");
        try {
          await expect(fixture.observer.$transaction(async (tx) => {
            await lockHostedUsageCreditBeneficiaryTx({
              beneficiaryMemberId: fixture.beneficiaryMemberId, tx,
            });
            const authorization = await createHostedGroupSponsorshipAuthorizationTx({
              beneficiaryMemberId: fixture.beneficiaryMemberId,
              monthlyCapMinor: 1_000,
              now,
              payerMemberId: fixture.payerMemberId,
              tx,
            });
            const original = await tx.hostedUsageCreditPurchase.delete({
              where: { id: fixture.purchaseId },
            });
            // Insert catalog terms into the real migrated activation shape.
            await tx.hostedUsageCreditPurchase.create({
              data: {
                ...original,
                checkoutCancelUrl: `https://example.test/groups/fund/cancel?usageCheckout=cancel&usagePurchase=${fixture.purchaseId}`,
                checkoutSuccessUrl: `https://example.test/groups/fund/return?usageCheckout=success&usagePurchase=${fixture.purchaseId}`,
                checkoutRequestPolicyVersion: "hosted-usage-credit-checkout-v4",
                cashAmountMinor: offer.cashAmountMinor,
                cashCurrency: offer.cashCurrency,
                grantUsdMicros,
                groupSponsorshipAuthorizationId: authorization.authorizationId,
                groupSponsorshipChargeOrdinal: 0,
                groupSponsorshipPeriodStartedAt: authorization.periodStartedAt,
                offerCode: offer.code,
              },
            });
            const grant = await grantHostedUsageCreditForPurchaseTx({
              paidAt: now, purchaseId: fixture.purchaseId, tx,
            });
            expect(grant).toMatchObject({ balanceUsdMicros: grantUsdMicros, granted: true });
            await expect(activateHostedGroupSponsorshipAuthorizationForPurchaseTx({
              paidAt: now, purchaseId: fixture.purchaseId, tx,
            })).resolves.toBe(true);
            await expect(grantHostedUsageCreditForPurchaseTx({
              paidAt: now, purchaseId: fixture.purchaseId, tx,
            })).resolves.toMatchObject({ balanceUsdMicros: grantUsdMicros, granted: false });

            const admission = {
              beneficiaryMemberId: fixture.beneficiaryMemberId,
              capacityState: "low" as const,
              now, tx,
            };
            const refill = await admitHostedGroupSponsorshipRefillTx(admission);
            expect(refill).not.toBeNull();
            await expect(admitHostedGroupSponsorshipRefillTx(admission)).resolves.toEqual(refill);
            await expect(tx.hostedUsageCreditPurchase.findMany({
              select: { cashAmountMinor: true, grantUsdMicros: true },
              where: {
                groupSponsorshipAuthorizationId: authorization.authorizationId,
                groupSponsorshipChargeOrdinal: 1,
              },
            })).resolves.toEqual([{ cashAmountMinor: 500, grantUsdMicros: 4_000_000n }]);
            throw rollback;
          }, transactionOptions)).rejects.toBe(rollback);
        } finally {
          await cleanupUsageCreditFixture(fixture);
        }
      },
    );

    it.each([
      { grantUsdMicros: 3_000_000n },
      { cashAmountMinor: 400 },
      { cashCurrency: "eur" },
      { offerCode: "usage_10_usd" },
      { groupSponsorshipChargeOrdinal: -1 },
      { groupSponsorshipChargeOrdinal: null },
      { groupSponsorshipPeriodStartedAt: null },
      { groupSponsorshipAuthorizationId: null },
    ])("rejects malformed sponsorship purchase terms: %o", async (invalidTerms) => {
      const fixture = await createUsageCreditFixture({ crossOwner: true });
      const now = new Date("2026-07-16T12:01:00.000Z");
      try {
        await expect(fixture.observer.$transaction(async (tx) => {
          await lockHostedUsageCreditBeneficiaryTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId, tx,
          });
          const authorization = await createHostedGroupSponsorshipAuthorizationTx({
            beneficiaryMemberId: fixture.beneficiaryMemberId,
            monthlyCapMinor: 1_000,
            now,
            payerMemberId: fixture.payerMemberId,
            tx,
          });
          await tx.hostedUsageCreditPurchase.update({
            data: {
              grantUsdMicros: 4_000_000n,
              groupSponsorshipAuthorizationId: authorization.authorizationId,
              groupSponsorshipChargeOrdinal: 0,
              groupSponsorshipPeriodStartedAt: authorization.periodStartedAt,
              ...invalidTerms,
            },
            where: { id: fixture.purchaseId },
          });
        }, transactionOptions)).rejects.toThrow("hosted_usage_credit_purchase_sponsorship_shape_valid");
      } finally {
        await cleanupUsageCreditFixture(fixture);
      }
    });

    it("uses beneficiary-first lock order for refill admission and payment authority", async () => {
      const fixtureId = randomUUID();
      const beneficiaryMemberId = `member_group_sponsorship_beneficiary_${fixtureId}`;
      const payerMemberId = `member_group_sponsorship_payer_${fixtureId}`;
      const authorizationId = `hgsa_group_sponsorship_${fixtureId}`;
      const activationPurchaseId = `hucp_group_activation_${fixtureId}`;
      const refillPurchaseId = `hucp_group_refill_${fixtureId}`;
      const periodStartedAt = new Date("2026-07-30T12:00:00.000Z");
      const periodEndsAt = new Date("2026-08-30T12:00:00.000Z");
      const now = new Date("2026-08-01T12:00:00.000Z");
      const observer = createPrismaClient({ databaseUrl, poolMax: 1 });
      const firstClient = createPrismaClient({ databaseUrl, poolMax: 1 });
      const secondClient = createPrismaClient({ databaseUrl, poolMax: 1 });
      const releaseBeneficiary = createDeferred();
      const beneficiaryLocked = createDeferred<number>();
      const paymentAuthorityStarted = createDeferred<number>();

      try {
        await observer.hostedMember.createMany({
          data: [
            { billingStatus: "active", id: beneficiaryMemberId },
            { billingStatus: "active", id: payerMemberId },
          ],
        });
        await observer.hostedGroupSponsorshipAuthorization.create({
          data: {
            anchorDay: 30,
            anchorEndOfMonth: false,
            beneficiaryMemberId,
            id: authorizationId,
            monthlyCapMinor: 1_000,
            payerMemberId,
            periodEndsAt,
            periodStartedAt,
            status: HostedGroupSponsorshipAuthorizationStatus.active,
          },
        });
        const purchaseBase = {
          beneficiaryMemberId,
          cashAmountMinor: 500,
          cashCurrency: "usd",
          checkoutCancelUrl:
            `https://example.test/groups/fund/cancel?usageCheckout=cancel&usagePurchase=${activationPurchaseId}`,
          checkoutExpiresAt: periodEndsAt,
          checkoutRequestPolicyVersion: "hosted-usage-credit-checkout-v4",
          checkoutSuccessUrl:
            `https://example.test/groups/fund/return?usageCheckout=success&usagePurchase=${activationPurchaseId}`,
          grantUsdMicros: 5_000_000n,
          groupSponsorshipAuthorizationId: authorizationId,
          groupSponsorshipPeriodStartedAt: periodStartedAt,
          offerCode: "usage_5_usd",
          payerMemberId,
          stripeCustomerIdEncrypted: `encrypted-customer:${fixtureId}`,
          stripeCustomerLookupKey: `customer-lookup:${fixtureId}`,
          stripeLiveMode: false,
          stripePriceIdEncrypted: `encrypted-price:${fixtureId}`,
          stripePriceLookupKey: `price-lookup:${fixtureId}`,
        } as const;
        await observer.hostedUsageCreditPurchase.createMany({
          data: [
            {
              ...purchaseBase,
              clientRequestKey: `activation:${fixtureId}`,
              groupSponsorshipChargeOrdinal: 0,
              id: activationPurchaseId,
              lastReconciledAt: periodStartedAt,
              paidAt: periodStartedAt,
              remainingCreditUsdMicros: 5_000_000n,
              status: HostedUsageCreditPurchaseStatus.fulfilled,
              terminalAt: periodStartedAt,
            },
            {
              ...purchaseBase,
              clientRequestKey: `refill:${fixtureId}`,
              groupSponsorshipChargeOrdinal: 1,
              id: refillPurchaseId,
              status: HostedUsageCreditPurchaseStatus.created,
            },
          ],
        });

        const admission = firstClient.$transaction(async (tx) => {
          await tx.$queryRaw`
            SELECT id
            FROM hosted_member
            WHERE id = ${beneficiaryMemberId}
            FOR UPDATE
          `;
          beneficiaryLocked.resolve(await readBackendPid(tx));
          await releaseBeneficiary.promise;
          return admitHostedGroupSponsorshipRefillTx({
            beneficiaryMemberId,
            capacityState: "exhausted",
            now,
            tx,
          });
        }, transactionOptions);
        await beneficiaryLocked.promise;

        const authority = secondClient.$transaction(async (tx) => {
          const pid = await readBackendPid(tx);
          paymentAuthorityStarted.resolve(pid);
          return hasHostedGroupSponsorshipPaymentAuthorityTx({
            authority: {
              authorizationId,
              beneficiaryMemberId,
              chargeOrdinal: 1,
              mode: "automatic",
              periodStartedAt,
            },
            now,
            payerMemberId,
            purchaseId: refillPurchaseId,
            tx,
          });
        }, transactionOptions);
        await waitForBlockedBackend({
          observer,
          pid: await paymentAuthorityStarted.promise,
        });
        releaseBeneficiary.resolve();

        await expect(Promise.all([admission, authority])).resolves.toEqual([
          { authorizationId, purchaseId: refillPurchaseId },
          true,
        ]);
        await expect(observer.hostedUsageCreditPurchase.count({
          where: {
            groupSponsorshipAuthorizationId: authorizationId,
            groupSponsorshipChargeOrdinal: 1,
            groupSponsorshipPeriodStartedAt: periodStartedAt,
          },
        })).resolves.toBe(1);
      } finally {
        releaseBeneficiary.resolve();
        await observer.hostedUsageCreditPurchase.deleteMany({
          where: { groupSponsorshipAuthorizationId: authorizationId },
        }).catch(() => undefined);
        await observer.hostedGroupSponsorshipAuthorization.deleteMany({
          where: { id: authorizationId },
        }).catch(() => undefined);
        await observer.hostedMember.deleteMany({
          where: { id: { in: [beneficiaryMemberId, payerMemberId] } },
        }).catch(() => undefined);
        await Promise.all([
          firstClient.$disconnect(),
          secondClient.$disconnect(),
          observer.$disconnect(),
        ]);
      }
    });

    it("serializes a cap reduction before same-period failed-refill recovery", async () => {
      const fixtureId = randomUUID();
      const beneficiaryMemberId = `member_group_recovery_beneficiary_${fixtureId}`;
      const payerMemberId = `member_group_recovery_payer_${fixtureId}`;
      const authorizationId = `hgsa_group_recovery_${fixtureId}`;
      const activationPurchaseId = `hucp_group_recovery_activation_${fixtureId}`;
      const failedPurchaseId = `hucp_group_recovery_failed_${fixtureId}`;
      const periodStartedAt = new Date("2026-07-30T12:00:00.000Z");
      const periodEndsAt = new Date("2026-08-30T12:00:00.000Z");
      const now = new Date("2026-08-01T12:00:00.000Z");
      const recoveryAt = new Date("2026-08-01T12:30:00.000Z");
      const observer = createPrismaClient({ databaseUrl, poolMax: 1 });
      const firstClient = createPrismaClient({ databaseUrl, poolMax: 1 });
      const secondClient = createPrismaClient({ databaseUrl, poolMax: 1 });
      const capLockAcquired = createDeferred<number>();
      const applyCapReduction = createDeferred();
      const recoveryStarted = createDeferred<number>();

      try {
        await observer.hostedMember.createMany({
          data: [
            { billingStatus: "active", id: beneficiaryMemberId },
            { billingStatus: "active", id: payerMemberId },
          ],
        });
        await observer.hostedGroupSponsorshipAuthorization.create({
          data: {
            anchorDay: 30,
            anchorEndOfMonth: false,
            beneficiaryMemberId,
            id: authorizationId,
            monthlyCapMinor: 1_000,
            payerMemberId,
            periodEndsAt,
            periodStartedAt,
            recoveryStartedAt: now,
            status:
              HostedGroupSponsorshipAuthorizationStatus.recovery_required,
          },
        });
        const purchaseBase = {
          beneficiaryMemberId,
          cashAmountMinor: 500,
          cashCurrency: "usd",
          checkoutCancelUrl:
            `https://example.test/groups/fund/cancel?usageCheckout=cancel&usagePurchase=${activationPurchaseId}`,
          checkoutExpiresAt: periodEndsAt,
          checkoutRequestPolicyVersion: "hosted-usage-credit-checkout-v4",
          checkoutSuccessUrl:
            `https://example.test/groups/fund/return?usageCheckout=success&usagePurchase=${activationPurchaseId}`,
          grantUsdMicros: 5_000_000n,
          groupSponsorshipAuthorizationId: authorizationId,
          groupSponsorshipPeriodStartedAt: periodStartedAt,
          offerCode: "usage_5_usd",
          payerMemberId,
          stripeCustomerIdEncrypted: `encrypted-customer:${fixtureId}`,
          stripeCustomerLookupKey: `customer-lookup:${fixtureId}`,
          stripeLiveMode: false,
          stripePriceIdEncrypted: `encrypted-price:${fixtureId}`,
          stripePriceLookupKey: `price-lookup:${fixtureId}`,
        } as const;
        await observer.hostedUsageCreditPurchase.createMany({
          data: [
            {
              ...purchaseBase,
              clientRequestKey: `activation:${fixtureId}`,
              groupSponsorshipChargeOrdinal: 0,
              id: activationPurchaseId,
              lastReconciledAt: periodStartedAt,
              paidAt: periodStartedAt,
              remainingCreditUsdMicros: 5_000_000n,
              status: HostedUsageCreditPurchaseStatus.fulfilled,
              terminalAt: periodStartedAt,
            },
            {
              ...purchaseBase,
              clientRequestKey: `refill:${fixtureId}`,
              groupSponsorshipChargeOrdinal: 1,
              id: failedPurchaseId,
              lastReconciledAt: now,
              reconciliationVersion: 1n,
              status: HostedUsageCreditPurchaseStatus.payment_failed,
              terminalAt: now,
            },
          ],
        });

        const capReduction = firstClient.$transaction(async (tx) => {
          await tx.$queryRaw`
            SELECT id
            FROM hosted_member
            WHERE id = ${beneficiaryMemberId}
            FOR UPDATE
          `;
          capLockAcquired.resolve(await readBackendPid(tx));
          await applyCapReduction.promise;
          return tx.hostedGroupSponsorshipAuthorization.updateMany({
            data: {
              monthlyCapMinor: 500,
              updatedAt: recoveryAt,
            },
            where: {
              id: authorizationId,
              status:
                HostedGroupSponsorshipAuthorizationStatus.recovery_required,
            },
          });
        }, transactionOptions);
        await capLockAcquired.promise;

        const recovery = secondClient.$transaction(async (tx) => {
          const pid = await readBackendPid(tx);
          recoveryStarted.resolve(pid);
          await tx.$queryRaw`
            SELECT id
            FROM hosted_member
            WHERE id = ${beneficiaryMemberId}
            FOR UPDATE
          `;
          return prepareHostedGroupSponsorshipRecoveryTx({
            authorizationId,
            beneficiaryMemberId,
            capacityState: "low",
            checkoutExpiresAt: new Date("2026-08-01T13:30:00.000Z"),
            now: recoveryAt,
            payerMemberId,
            tx,
          });
        }, transactionOptions);
        await waitForBlockedBackend({
          observer,
          pid: await recoveryStarted.promise,
        });
        applyCapReduction.resolve();

        await expect(Promise.all([capReduction, recovery])).resolves.toEqual([
          { count: 1 },
          { kind: "reactivated" },
        ]);
        await expect(
          observer.hostedGroupSponsorshipAuthorization.findUniqueOrThrow({
            select: {
              monthlyCapMinor: true,
              recoveryStartedAt: true,
              status: true,
            },
            where: { id: authorizationId },
          }),
        ).resolves.toEqual({
          monthlyCapMinor: 500,
          recoveryStartedAt: null,
          status: HostedGroupSponsorshipAuthorizationStatus.active,
        });
        await expect(
          observer.hostedUsageCreditPurchase.findUniqueOrThrow({
            select: {
              reconciliationVersion: true,
              status: true,
            },
            where: { id: failedPurchaseId },
          }),
        ).resolves.toEqual({
          reconciliationVersion: 1n,
          status: HostedUsageCreditPurchaseStatus.payment_failed,
        });
      } finally {
        applyCapReduction.resolve();
        await observer.hostedUsageCreditPurchase.deleteMany({
          where: { groupSponsorshipAuthorizationId: authorizationId },
        }).catch(() => undefined);
        await observer.hostedGroupSponsorshipAuthorization.deleteMany({
          where: { id: authorizationId },
        }).catch(() => undefined);
        await observer.hostedMember.deleteMany({
          where: { id: { in: [beneficiaryMemberId, payerMemberId] } },
        }).catch(() => undefined);
        await Promise.all([
          firstClient.$disconnect(),
          secondClient.$disconnect(),
          observer.$disconnect(),
        ]);
      }
    });

    it.each(["payment_intent", "charge"] as const)(
      "rejects detached direct proof without its %s lookup",
      async (missingLookup) => {
        const fixture = await createUsageCreditFixture({
          directTerminalCrossOwner: true,
        });

        try {
          const detachWithoutProof = missingLookup === "payment_intent"
            ? fixture.observer.$executeRaw`
                UPDATE "hosted_usage_credit_purchase"
                SET
                  "payer_member_id" = NULL,
                  "stripe_price_id_encrypted" = NULL,
                  "stripe_customer_id_encrypted" = NULL,
                  "stripe_checkout_session_id_encrypted" = NULL,
                  "stripe_checkout_url_encrypted" = NULL,
                  "stripe_payment_intent_id_encrypted" = NULL,
                  "stripe_payment_intent_lookup_key" = NULL,
                  "stripe_charge_id_encrypted" = NULL
                WHERE "id" = ${fixture.purchaseId}
              `
            : fixture.observer.$executeRaw`
                UPDATE "hosted_usage_credit_purchase"
                SET
                  "payer_member_id" = NULL,
                  "stripe_price_id_encrypted" = NULL,
                  "stripe_customer_id_encrypted" = NULL,
                  "stripe_checkout_session_id_encrypted" = NULL,
                  "stripe_checkout_url_encrypted" = NULL,
                  "stripe_payment_intent_id_encrypted" = NULL,
                  "stripe_charge_id_encrypted" = NULL,
                  "stripe_charge_lookup_key" = NULL
                WHERE "id" = ${fixture.purchaseId}
              `;

          await expect(detachWithoutProof).rejects.toThrow();
          await expect(
            fixture.observer.hostedUsageCreditPurchase.findUniqueOrThrow({
              select: { payerMemberId: true },
              where: { id: fixture.purchaseId },
            }),
          ).resolves.toEqual({ payerMemberId: fixture.payerMemberId });
        } finally {
          await cleanupUsageCreditFixture(fixture);
        }
      },
    );
  },
);

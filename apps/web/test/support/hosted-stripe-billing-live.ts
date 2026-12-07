import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import Stripe from "stripe";

import {
  buildHostedBillingOfferMetadata,
} from "../../src/lib/hosted-onboarding/billing-offer-metadata";

export const HOSTED_STRIPE_BILLING_RUN_METADATA_KEY =
  "murphHostedLocalRun";
export const HOSTED_STRIPE_BILLING_SCENARIO_METADATA_KEY =
  "murphHostedLocalScenario";

const STRIPE_POLL_INTERVAL_MS = 1_000;
const STRIPE_POLL_TIMEOUT_MS = 120_000;
const STRIPE_FIXTURE_TIMEOUT_MS = 120_000;
const STRIPE_FIXTURE_OUTPUT_LIMIT_BYTES = 8_192;
const CLEANUP_PAGE_LIMIT = 100;
/** The pre-provisioned $5 usage-credit price, found by its stable lookup key. */
export const HOSTED_STRIPE_BILLING_USAGE_CREDIT_5_USD_LOOKUP_KEY =
  "murph_usage_credit_5_usd_v1";
const CHECKOUT_FIXTURE_PATH = fileURLToPath(new URL(
  "../fixtures/stripe/complete-checkout-session.json",
  import.meta.url,
));

export interface HostedStripeBillingCatalog {
  accountId: string;
  portalConfigurationId: string;
  priceIds: {
    edge: string;
    familyEdge: string;
    familyMax: string;
    familyPulse: string;
    pulse: string;
  };
  secretKey: string;
}

export interface HostedStripeBillingSandboxInput
  extends HostedStripeBillingCatalog {
  runId: string;
}

export interface HostedStripeSubscriptionFixture {
  customerId: string;
  paymentMethodId: string;
  subscriptionId: string;
  testClockId: string | null;
}

export interface HostedStripeSubscriptionTruth {
  currentPeriodEnd: Date | null;
  currentPeriodStart: Date | null;
  customerDefaultPaymentMethodPresent: boolean;
  latestInvoiceBillingReason: string | null;
  latestInvoiceId: string | null;
  latestInvoicePaid: boolean;
  latestInvoiceStatus: string | null;
  pendingUpdatePresent: boolean;
  priceIds: readonly string[];
  priceQuantities: readonly { priceId: string; quantity: number }[];
  scheduleId: string | null;
  status: string;
  subscriptionDefaultPaymentMethodPresent: boolean;
  trialEndsAt: Date | null;
  trialStartedAt: Date | null;
}

export interface HostedStripeUsageCreditPaymentTruth {
  paymentIntentId: string;
  status: Stripe.PaymentIntent.Status;
  succeededEvents: readonly { created: number; id: string }[];
}

export interface HostedStripeScheduleTruth {
  currentPriceIds: readonly string[];
  nextPhasePriceIds: readonly string[];
  status: string;
}

export interface HostedStripeCheckoutOwnership {
  accountGroupId?: string;
  memberId?: string;
  scenario: string;
}

export interface HostedStripeCleanupSummary {
  checkoutSessionsExpired: number;
  customersDeleted: number;
  paymentMethodsDetached: number;
  schedulesReleased: number;
  subscriptionsCanceled: number;
  testClocksDeleted: number;
}

interface TrackedStripeResources {
  checkoutSessionIds: Set<string>;
  customerIds: Set<string>;
  scheduleIds: Set<string>;
  subscriptionIds: Set<string>;
  testClockIds: Set<string>;
}

export class HostedStripeBillingSandbox {
  readonly runId: string;
  readonly stripe: Stripe;
  readonly accountId: string;
  readonly portalConfigurationId: string;
  readonly priceIds: HostedStripeBillingCatalog["priceIds"];

  private readonly secretKey: string;
  private usageCreditPriceId: string | null = null;
  private readonly tracked: TrackedStripeResources = {
    checkoutSessionIds: new Set(),
    customerIds: new Set(),
    scheduleIds: new Set(),
    subscriptionIds: new Set(),
    testClockIds: new Set(),
  };

  constructor(input: HostedStripeBillingSandboxInput) {
    this.runId = input.runId;
    this.accountId = input.accountId;
    this.portalConfigurationId = input.portalConfigurationId;
    this.priceIds = { ...input.priceIds };
    this.secretKey = input.secretKey;
    this.stripe = new Stripe(input.secretKey, {
      maxNetworkRetries: 2,
      timeout: 30_000,
    });
  }

  buildHostedLocalEnvironment(): {
    additionalEnv: NodeJS.ProcessEnv;
    webProcessEnvOverrides: NodeJS.ProcessEnv;
  } {
    return {
      additionalEnv: {
        NODE_ENV: process.env.NODE_ENV,
        HOSTED_ONBOARDING_STRIPE_PLAN_CHANGE_PORTAL_CONFIGURATION_ID_LAUNCH_EDGE_MONTHLY:
          this.portalConfigurationId,
        HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_EDGE_MONTHLY:
          this.priceIds.edge,
        HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_FAMILY_EDGE_SEAT_MONTHLY:
          this.priceIds.familyEdge,
        HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_FAMILY_MAX_SEAT_MONTHLY:
          this.priceIds.familyMax,
        HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_FAMILY_SEAT_MONTHLY:
          this.priceIds.familyPulse,
        HOSTED_ONBOARDING_STRIPE_PRICE_ID_LAUNCH_MONTHLY:
          this.priceIds.pulse,
        HOSTED_ONBOARDING_STRIPE_PRICE_ID_USAGE_CREDIT_5_USD:
          this.requireUsageCreditPriceId(),
        MURPH_DEV_SKIP_STRIPE_LISTEN: "0",
        // The live configuration secret is present only in the Vitest process.
        // Blank it before the full-stack harness derives any child environment.
        MURPH_HOSTED_STRIPE_BILLING_SECRET_KEY: "",
        STRIPE_API_KEY: this.secretKey,
        STRIPE_SECRET_KEY: "",
      },
      webProcessEnvOverrides: {
        NODE_ENV: process.env.NODE_ENV,
        STRIPE_SECRET_KEY: this.secretKey,
      },
    };
  }

  async assertCatalogContract(): Promise<void> {
    const account = await this.callStripe("account.retrieve", () =>
      this.stripe.accounts.retrieve(this.accountId)
    );
    if (account.id !== this.accountId) {
      throw new HostedStripeBillingLiveError(
        "Stripe sandbox account does not match the configured account contract.",
      );
    }

    const [pulsePrice, edgePrice] = await Promise.all([
      this.assertRecurringPrice({
        expectedAmount: 800,
        label: "Pulse",
        priceId: this.priceIds.pulse,
      }),
      this.assertRecurringPrice({
        expectedAmount: 2_000,
        label: "Edge",
        priceId: this.priceIds.edge,
      }),
    ]);
    if (coerceStripeId(pulsePrice.product) === coerceStripeId(edgePrice.product)) {
      throw new HostedStripeBillingLiveError(
        "Stripe sandbox Pulse and Edge prices must belong to distinct products.",
      );
    }
    await Promise.all([
      this.assertRecurringPrice({
        expectedAmount: 700,
        label: "Family Pulse seat",
        priceId: this.priceIds.familyPulse,
      }),
      this.assertRecurringPrice({
        expectedAmount: 1_900,
        label: "Family Edge seat",
        priceId: this.priceIds.familyEdge,
      }),
      this.assertRecurringPrice({
        expectedAmount: 4_900,
        label: "Family Max seat",
        priceId: this.priceIds.familyMax,
      }),
    ]);

    this.usageCreditPriceId = await this.resolveUsageCreditPrice();

    const configuration = await this.callStripe(
      "billing_portal.configuration.retrieve",
      () => this.stripe.billingPortal.configurations.retrieve(
        this.portalConfigurationId,
      ),
    );
    const subscriptionUpdate = configuration.features.subscription_update;
    if (
      !configuration.active
      || !configuration.is_default
      || !subscriptionUpdate.enabled
      || subscriptionUpdate.proration_behavior !== "always_invoice"
    ) {
      throw new HostedStripeBillingLiveError(
        "Stripe Portal configuration must be the active default and immediately invoice paid plan updates.",
      );
    }
  }

  async createPaidSubscription(input: {
    memberId: string;
    plan: "edge" | "pulse";
    scenario: string;
    useTestClock?: boolean;
  }): Promise<HostedStripeSubscriptionFixture> {
    const testClock = input.useTestClock
      ? await this.createTestClock(input.scenario)
      : null;
    const customer = await this.createCustomer({
      scenario: input.scenario,
      testClockId: testClock?.id,
    });
    const paymentMethod = await this.callStripe("payment_method.attach", () =>
      this.stripe.paymentMethods.attach("pm_card_visa", {
        customer: customer.id,
      })
    );
    await this.callStripe("customer.update.default_payment_method", () =>
      this.stripe.customers.update(customer.id, {
        invoice_settings: {
          default_payment_method: paymentMethod.id,
        },
      })
    );
    const priceId = input.plan === "edge"
      ? this.priceIds.edge
      : this.priceIds.pulse;
    const subscription = await this.callStripe("subscription.create.paid", () =>
      this.stripe.subscriptions.create({
        customer: customer.id,
        default_payment_method: paymentMethod.id,
        expand: ["customer", "items.data.price", "latest_invoice"],
        items: [{ price: priceId }],
        metadata: this.memberBillingMetadata({
          memberId: input.memberId,
          plan: input.plan,
          scenario: input.scenario,
        }),
        payment_behavior: "error_if_incomplete",
        payment_settings: {
          save_default_payment_method: "on_subscription",
        },
      })
    );
    this.trackSubscription(subscription);
    return {
      customerId: customer.id,
      paymentMethodId: paymentMethod.id,
      subscriptionId: subscription.id,
      testClockId: testClock?.id ?? null,
    };
  }

  /**
   * Stripe's own record of a usage-credit purchase's saved-card payment: the
   * PaymentIntent Murph created for it and every payment_intent.succeeded
   * event Stripe emitted for that intent.
   */
  async readUsageCreditPaymentTruth(input: {
    customerId: string;
    purchaseId: string;
  }): Promise<HostedStripeUsageCreditPaymentTruth | null> {
    const paymentIntents = await this.callStripe("payment_intent.list.usage-credit", () =>
      this.stripe.paymentIntents.list({ customer: input.customerId, limit: 100 })
    );
    const paymentIntent = paymentIntents.data.find((candidate) =>
      candidate.metadata?.purchaseId === input.purchaseId
    );
    if (!paymentIntent) {
      return null;
    }
    const events = await this.callStripe("event.list.usage-credit", () =>
      this.stripe.events.list({
        created: { gte: paymentIntent.created - 60 },
        limit: 100,
        type: "payment_intent.succeeded",
      })
    );
    return {
      paymentIntentId: paymentIntent.id,
      status: paymentIntent.status,
      succeededEvents: events.data
        .filter((event) =>
          (event.data.object as { id?: unknown }).id === paymentIntent.id
        )
        .map((event) => ({ created: event.created, id: event.id })),
    };
  }

  async waitForUsageCreditPaymentTruth(input: {
    customerId: string;
    label: string;
    purchaseId: string;
    ready: (truth: HostedStripeUsageCreditPaymentTruth) => boolean;
  }): Promise<HostedStripeUsageCreditPaymentTruth> {
    const truth = await this.pollStripe({
      label: input.label,
      read: () => this.readUsageCreditPaymentTruth(input),
      ready: (candidate) => candidate !== null && input.ready(candidate),
    });
    if (!truth) {
      throw new HostedStripeBillingLiveError(
        `Stripe usage-credit payment was not found: ${input.label}.`,
      );
    }
    return truth;
  }

  async createTestClock(scenario: string): Promise<Stripe.TestHelpers.TestClock> {
    const clock = await this.callStripe("test_clock.create", () =>
      this.stripe.testHelpers.testClocks.create({
        frozen_time: Math.floor(Date.now() / 1_000),
        name: `murph-${buildHostedStripeRunCorrelationToken(this.runId)}-${scenario}`,
      })
    );
    assertTestClockOwnership(clock, this.runId);
    this.tracked.testClockIds.add(clock.id);
    return clock;
  }

  async advanceTestClock(input: {
    frozenTime: Date;
    testClockId: string;
  }): Promise<Date> {
    const frozenTime = input.frozenTime.getTime() / 1_000;
    if (
      !Number.isSafeInteger(frozenTime)
      || !this.tracked.testClockIds.has(input.testClockId)
    ) {
      throw new HostedStripeBillingLiveError(
        "Stripe clock advancement requires an owned clock and an exact Unix second.",
      );
    }
    const clock = await this.callStripe("test_clock.retrieve.before_advance", () =>
      this.stripe.testHelpers.testClocks.retrieve(input.testClockId)
    );
    assertTestClockOwnership(clock, this.runId);
    if (clock.status !== "ready" || frozenTime <= clock.frozen_time) {
      throw new HostedStripeBillingLiveError(
        "Stripe clock advancement requires a ready clock and a later frozen time.",
      );
    }
    await this.callStripe("test_clock.advance", () =>
      this.stripe.testHelpers.testClocks.advance(clock.id, { frozen_time: frozenTime })
    );
    const advanced = await this.callStripe("test_clock.wait_for_advance", () =>
      waitForOwnedStripeTestClock({
        runId: this.runId,
        stripe: this.stripe,
        testClockId: clock.id,
      })
    );
    if (advanced.frozen_time !== frozenTime) {
      throw new HostedStripeBillingLiveError(
        "Stripe clock completed at an unexpected frozen time.",
      );
    }
    return new Date(advanced.frozen_time * 1_000);
  }

  async adoptCheckoutSession(
    sessionId: string,
    ownership: HostedStripeCheckoutOwnership,
  ): Promise<Stripe.Checkout.Session> {
    const session = await this.callStripe("checkout_session.retrieve", () =>
      this.stripe.checkout.sessions.retrieve(sessionId, {
        expand: ["customer", "subscription"],
      })
    );
    assertCheckoutOwnership(session, ownership);
    this.tracked.checkoutSessionIds.add(session.id);
    await this.callStripe("checkout_session.update.metadata", () =>
      this.stripe.checkout.sessions.update(session.id, {
        metadata: this.metadata(ownership.scenario),
      })
    );

    const customerId = coerceStripeId(session.customer);
    if (customerId) {
      await this.adoptCustomer(customerId, ownership.scenario);
    }
    const subscriptionId = coerceStripeId(session.subscription);
    if (subscriptionId) {
      await this.adoptSubscription(subscriptionId, ownership.scenario);
    }
    return session;
  }

  async waitForCheckoutCompletion(input: {
    ownership: HostedStripeCheckoutOwnership;
    sessionId: string;
  }): Promise<Stripe.Checkout.Session> {
    const completed = await this.pollStripe({
      label: "Checkout Session complete",
      read: () => this.callStripe("checkout_session.retrieve.complete", () =>
        this.stripe.checkout.sessions.retrieve(input.sessionId, {
          expand: ["customer", "subscription"],
        })
      ),
      ready: (session) => session.status === "complete",
    });
    assertCheckoutOwnership(completed, input.ownership);
    await this.adoptCheckoutSession(completed.id, input.ownership);
    return completed;
  }

  async completeCheckoutSessionWithOfficialFixture(input: {
    expectedAmount: number;
    ownership: HostedStripeCheckoutOwnership;
    sessionId: string;
  }): Promise<Stripe.Checkout.Session> {
    if (!Number.isSafeInteger(input.expectedAmount) || input.expectedAmount < 0) {
      throw new HostedStripeBillingLiveError(
        "Stripe Checkout fixture expected amount must be a non-negative integer.",
      );
    }
    const session = await this.adoptCheckoutSession(
      input.sessionId,
      input.ownership,
    );
    if (
      session.livemode
      || session.mode !== "subscription"
      || session.status !== "open"
      || session.amount_total !== input.expectedAmount
    ) {
      throw new HostedStripeBillingLiveError(
        "Official Stripe fixture requires the expected owned open test-mode subscription Checkout Session.",
      );
    }

    await runOfficialStripeCheckoutFixture({
      // Stripe refuses to confirm a Session created with customer_email when
      // the PaymentMethod is billed to a different address.
      email: session.customer_email ?? "hosted-billing-fixture@example.invalid",
      expectedAmount: input.expectedAmount,
      runId: this.runId,
      scenario: input.ownership.scenario,
      secretKey: this.secretKey,
      sessionId: session.id,
      sourceEnv: process.env,
    });
    return this.waitForCheckoutCompletion({
      ownership: input.ownership,
      sessionId: session.id,
    });
  }

  async applyStripePortalPlanChange(input: {
    scenario: string;
    subscriptionId: string;
    targetPlan: "edge" | "pulse";
  }): Promise<Stripe.Subscription> {
    const subscription = await this.callStripe(
      "subscription.retrieve.portal_fixture",
      () => this.stripe.subscriptions.retrieve(input.subscriptionId, {
        expand: ["items.data.price", "latest_invoice"],
      }),
    );
    assertRunOwnership(subscription.metadata, this.runId, "Subscription");
    if (subscription.items.data.length !== 1) {
      throw new HostedStripeBillingLiveError(
        "Stripe Portal plan fixture requires one owned individual Subscription item.",
      );
    }
    const item = subscription.items.data[0];
    if (!item) {
      throw new HostedStripeBillingLiveError(
        "Stripe Portal plan fixture could not resolve the Subscription item.",
      );
    }
    const updated = await this.callStripe("subscription.update.portal_fixture", () =>
      this.stripe.subscriptions.update(subscription.id, {
        expand: ["items.data.price", "latest_invoice", "schedule"],
        items: [{
          id: item.id,
          price: input.targetPlan === "edge"
            ? this.priceIds.edge
            : this.priceIds.pulse,
          quantity: 1,
        }],
        metadata: this.metadata(input.scenario),
        payment_behavior: "error_if_incomplete",
        proration_behavior: "always_invoice",
      })
    );
    this.trackSubscription(updated);
    return updated;
  }

  async readSubscriptionTruth(
    subscriptionId: string,
  ): Promise<HostedStripeSubscriptionTruth> {
    const subscription = await this.callStripe("subscription.retrieve.truth", () =>
      this.stripe.subscriptions.retrieve(subscriptionId, {
        expand: [
          "customer",
          "items.data.price",
          "latest_invoice",
          "latest_invoice.payment_intent",
          "schedule",
        ],
      })
    );
    const invoice = readExpandedInvoice(subscription.latest_invoice);
    const periodEnds = subscription.items.data
      .map((item) => readStripeUnixSecond(item, "current_period_end"))
      .filter((value): value is number => value !== null);
    const periodStarts = subscription.items.data
      .map((item) => readStripeUnixSecond(item, "current_period_start"))
      .filter((value): value is number => value !== null);
    const priceQuantities = subscription.items.data.flatMap((item) => {
      const priceId = coerceStripeId(item.price);
      return priceId
        ? [{ priceId, quantity: item.quantity ?? 1 }]
        : [];
    }).sort((left, right) => left.priceId.localeCompare(right.priceId));
    return {
      currentPeriodEnd: periodEnds.length > 0
        ? new Date(Math.max(...periodEnds) * 1_000)
        : null,
      currentPeriodStart: periodStarts.length > 0
        ? new Date(Math.min(...periodStarts) * 1_000)
        : null,
      customerDefaultPaymentMethodPresent:
        readExpandedCustomerDefaultPaymentMethod(subscription) !== null,
      latestInvoiceBillingReason: invoice?.billing_reason ?? null,
      latestInvoiceId: invoice?.id ?? null,
      latestInvoicePaid: invoice?.status === "paid",
      latestInvoiceStatus: invoice?.status ?? null,
      pendingUpdatePresent: subscription.pending_update !== null,
      priceIds: priceQuantities.map((entry) => entry.priceId),
      priceQuantities,
      scheduleId: coerceStripeId(subscription.schedule),
      status: subscription.status,
      subscriptionDefaultPaymentMethodPresent:
        coerceStripeId(subscription.default_payment_method) !== null
        || coerceStripeId(subscription.default_source) !== null,
      trialEndsAt: typeof subscription.trial_end === "number"
        ? new Date(subscription.trial_end * 1_000)
        : null,
      trialStartedAt: typeof subscription.trial_start === "number"
        ? new Date(subscription.trial_start * 1_000)
        : null,
    };
  }

  async waitForSubscriptionTruth(input: {
    label: string;
    ready: (truth: HostedStripeSubscriptionTruth) => boolean;
    subscriptionId: string;
    timeoutMs?: number;
  }): Promise<HostedStripeSubscriptionTruth> {
    return this.pollStripe({
      label: input.label,
      read: () => this.readSubscriptionTruth(input.subscriptionId),
      ready: input.ready,
      timeoutMs: input.timeoutMs,
    });
  }

  async readScheduleTruth(scheduleId: string): Promise<HostedStripeScheduleTruth> {
    const schedule = await this.callStripe("subscription_schedule.retrieve.truth", () =>
      this.stripe.subscriptionSchedules.retrieve(scheduleId, {
        expand: ["phases.items.price"],
      })
    );
    const phases = schedule.phases ?? [];
    return {
      currentPriceIds: readSchedulePhasePriceIds(phases[0]),
      nextPhasePriceIds: readSchedulePhasePriceIds(phases[1]),
      status: schedule.status,
    };
  }

  async waitForScheduleTruth(input: {
    label: string;
    ready: (truth: HostedStripeScheduleTruth) => boolean;
    scheduleId: string;
    timeoutMs?: number;
  }): Promise<HostedStripeScheduleTruth> {
    return this.pollStripe({
      label: input.label,
      read: () => this.readScheduleTruth(input.scheduleId),
      ready: input.ready,
      timeoutMs: input.timeoutMs,
    });
  }

  async adoptSubscriptionSchedule(
    scheduleId: string,
    scenario: string,
  ): Promise<void> {
    const schedule = await this.callStripe("subscription_schedule.retrieve.adopt", () =>
      this.stripe.subscriptionSchedules.retrieve(scheduleId, {
        expand: ["subscription"],
      })
    );
    const subscriptionId = coerceStripeId(schedule.subscription);
    if (!subscriptionId || !this.tracked.subscriptionIds.has(subscriptionId)) {
      throw new HostedStripeBillingLiveError(
        "Refused to adopt a Stripe Subscription Schedule without an owned Subscription.",
      );
    }
    const subscription = await this.callStripe("subscription.retrieve.schedule_owner", () =>
      this.stripe.subscriptions.retrieve(subscriptionId)
    );
    assertRunOwnership(subscription.metadata, this.runId, "Subscription");
    await this.callStripe("subscription_schedule.update.adopt", () =>
      this.stripe.subscriptionSchedules.update(schedule.id, {
        metadata: this.metadata(scenario),
      })
    );
    this.tracked.scheduleIds.add(schedule.id);
  }

  async cleanup(): Promise<HostedStripeCleanupSummary> {
    return cleanupTrackedStripeResources({
      runId: this.runId,
      stripe: this.stripe,
      tracked: this.tracked,
    });
  }

  private metadata(scenario: string): Stripe.MetadataParam {
    return {
      [HOSTED_STRIPE_BILLING_RUN_METADATA_KEY]: this.runId,
      [HOSTED_STRIPE_BILLING_SCENARIO_METADATA_KEY]: scenario,
    };
  }

  private memberBillingMetadata(input: {
    memberId: string;
    plan: "edge" | "pulse";
    scenario: string;
  }): Stripe.MetadataParam {
    return {
      ...buildHostedBillingOfferMetadata({
        billingPlanCode: input.plan === "edge"
          ? "launch_edge_monthly"
          : "launch_monthly",
        memberId: input.memberId,
      }),
      ...this.metadata(input.scenario),
    };
  }

  private async createCustomer(input: {
    scenario: string;
    testClockId?: string;
  }): Promise<Stripe.Customer> {
    const customer = await this.callStripe("customer.create", () =>
      this.stripe.customers.create({
        metadata: this.metadata(input.scenario),
        ...(input.testClockId ? { test_clock: input.testClockId } : {}),
      })
    );
    this.tracked.customerIds.add(customer.id);
    return customer;
  }

  private async adoptCustomer(customerId: string, scenario: string): Promise<void> {
    const customer = await this.callStripe("customer.retrieve.adopt", () =>
      this.stripe.customers.retrieve(customerId)
    );
    if (customer.deleted) {
      throw new HostedStripeBillingLiveError(
        "Checkout returned a deleted Stripe Customer.",
      );
    }
    await this.callStripe("customer.update.adopt", () =>
      this.stripe.customers.update(customer.id, {
        metadata: this.metadata(scenario),
      })
    );
    this.tracked.customerIds.add(customer.id);
  }

  private async adoptSubscription(
    subscriptionId: string,
    scenario: string,
  ): Promise<void> {
    const subscription = await this.callStripe("subscription.retrieve.adopt", () =>
      this.stripe.subscriptions.retrieve(subscriptionId)
    );
    const updated = await this.callStripe("subscription.update.adopt", () =>
      this.stripe.subscriptions.update(subscription.id, {
        metadata: this.metadata(scenario),
        expand: ["schedule"],
      })
    );
    this.trackSubscription(updated);
  }

  private trackSubscription(subscription: Stripe.Subscription): void {
    this.tracked.subscriptionIds.add(subscription.id);
    const customerId = coerceStripeId(subscription.customer);
    if (customerId) {
      this.tracked.customerIds.add(customerId);
    }
    const scheduleId = coerceStripeId(subscription.schedule);
    if (scheduleId) {
      this.tracked.scheduleIds.add(scheduleId);
    }
  }

  private requireUsageCreditPriceId(): string {
    if (!this.usageCreditPriceId) {
      throw new HostedStripeBillingLiveError(
        "Run assertCatalogContract before building the hosted-local environment.",
      );
    }
    return this.usageCreditPriceId;
  }

  /**
   * The $5 one-time price production sells as a usage-credit refill. CI has
   * no variable for it: the sandbox keeps it under a stable lookup key.
   */
  private async resolveUsageCreditPrice(): Promise<string> {
    const prices = await this.callStripe("price.list.usage-credit", () =>
      this.stripe.prices.list({
        active: true,
        expand: ["data.currency_options"],
        lookup_keys: [HOSTED_STRIPE_BILLING_USAGE_CREDIT_5_USD_LOOKUP_KEY],
      })
    );
    const [price] = prices.data;
    if (
      prices.data.length !== 1
      || !price
      || price.livemode
      || price.type !== "one_time"
      || price.billing_scheme !== "per_unit"
      || price.currency !== "usd"
      || price.unit_amount !== 500
      || price.custom_unit_amount !== null
      || price.transform_quantity !== null
      || Object.keys(price.currency_options ?? {}).some((currency) => currency !== "usd")
    ) {
      throw new HostedStripeBillingLiveError(
        "The $5 usage-credit Stripe price does not match the pre-provisioned one-time USD test contract.",
      );
    }
    return price.id;
  }

  private async assertRecurringPrice(input: {
    expectedAmount: number;
    label: string;
    priceId: string;
  }): Promise<Stripe.Price> {
    const price = await this.callStripe("price.retrieve.preflight", () =>
      this.stripe.prices.retrieve(input.priceId)
    );
    if (
      !price.active
      || price.currency !== "usd"
      || price.livemode
      || price.recurring?.interval !== "month"
      || price.type !== "recurring"
      || price.unit_amount !== input.expectedAmount
    ) {
      throw new HostedStripeBillingLiveError(
        `${input.label} Stripe price does not match the pre-provisioned monthly USD test contract.`,
      );
    }
    return price;
  }

  private async pollStripe<T>(input: {
    label: string;
    read: () => Promise<T>;
    ready: (value: T) => boolean;
    timeoutMs?: number;
  }): Promise<T> {
    const deadline = Date.now() + (input.timeoutMs ?? STRIPE_POLL_TIMEOUT_MS);
    let lastValue = await input.read();
    while (!input.ready(lastValue) && Date.now() < deadline) {
      await delay(STRIPE_POLL_INTERVAL_MS);
      lastValue = await input.read();
    }
    if (!input.ready(lastValue)) {
      throw new HostedStripeBillingLiveError(
        `Timed out waiting for Stripe state: ${input.label}.`,
      );
    }
    return lastValue;
  }

  private async callStripe<T>(
    operation: string,
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof HostedStripeBillingLiveError) {
        throw error;
      }
      throw new HostedStripeBillingLiveError(
        `Stripe operation ${operation} failed (${formatStripeErrorDetails(
          readStripeErrorDetails(error),
        )}).`,
      );
    }
  }
}

export function buildStripeFixtureChildEnvironmentForTest(input: {
  email: string;
  expectedAmount: number;
  runId: string;
  scenario: string;
  secretKey: string;
  sessionId: string;
  sourceEnv: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const inheritedKeys = [
    "HOME",
    "LANG",
    "LC_ALL",
    "PATH",
    "TMPDIR",
  ] as const;
  return {
    ...Object.fromEntries(inheritedKeys.flatMap((key) => {
      const value = input.sourceEnv[key];
      return value === undefined ? [] : [[key, value]];
    })),
    NODE_ENV: input.sourceEnv.NODE_ENV,
    MURPH_HOSTED_STRIPE_FIXTURE_EMAIL: input.email,
    MURPH_HOSTED_STRIPE_FIXTURE_EXPECTED_AMOUNT: String(input.expectedAmount),
    MURPH_HOSTED_STRIPE_FIXTURE_RUN_ID: input.runId,
    MURPH_HOSTED_STRIPE_FIXTURE_SCENARIO: input.scenario,
    MURPH_HOSTED_STRIPE_FIXTURE_SESSION_ID: input.sessionId,
    STRIPE_API_KEY: input.secretKey,
  };
}

async function runOfficialStripeCheckoutFixture(input: {
  email: string;
  expectedAmount: number;
  runId: string;
  scenario: string;
  secretKey: string;
  sessionId: string;
  sourceEnv: NodeJS.ProcessEnv;
}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let child;
    try {
      child = spawn("stripe", ["fixtures", CHECKOUT_FIXTURE_PATH], {
        env: buildStripeFixtureChildEnvironmentForTest(input),
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      reject(new HostedStripeBillingLiveError(
        "Official Stripe Checkout fixture could not start (process=startup_error).",
      ));
      return;
    }
    const readStdout = collectStripeFixtureOutput(child.stdout);
    const readStderr = collectStripeFixtureOutput(child.stderr);
    let timedOut = false;
    const timeout = globalThis.setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, STRIPE_FIXTURE_TIMEOUT_MS);
    child.once("error", () => {
      globalThis.clearTimeout(timeout);
      reject(new HostedStripeBillingLiveError(
        "Official Stripe Checkout fixture could not start (process=startup_error).",
      ));
    });
    child.once("exit", () => {
      globalThis.clearTimeout(timeout);
    });
    child.once("close", (code, signal) => {
      if (!timedOut && signal === null && code === 0) {
        resolve();
        return;
      }
      // CLI 1.45.1 writes progress to stdout and RequestError to stderr.
      // Read them after close; never infer ordering across the two pipes or
      // search the private error body for status/progress lookalikes.
      const stdout = readStdout();
      const stderr = readStderr();
      const lastRun = [...stdout.text.matchAll(
        /^Running fixture for:[^\n]*(?:\n|$)/gmu,
      )].at(-1)?.[0] ?? "";
      const step = stdout.state === "complete"
        ? /^Running fixture for: (payment_page|payment_method|payment_page_confirm)\r?\n$/u
          .exec(lastRun)?.[1] ?? "unknown"
        : "unknown";
      const requestError = /^Request failed, status=([3-5][0-9]{2}), body=/u
        .exec(stderr.text);
      const status = requestError?.[1] ?? "unknown";
      const details = formatStripeFixtureRejection(
        stderr.state === "complete" && requestError
          ? stderr.text.slice(requestError[0].length)
          : null,
      );
      const response = status === "unknown" ? "not_observed" : "http_rejection";
      const processState = signal !== null ? "signal" : code === null ? "unknown" : "exit";
      const exitCode = code !== null && Number.isInteger(code) && code >= 0 && code <= 255
        ? code : "unknown";
      reject(new HostedStripeBillingLiveError(
        `Official Stripe Checkout fixture ${timedOut ? "timed out" : "failed"} `
        + `(step=${step}, response=${response}, http_status=${status}, `
        + `${details}, process=${processState}, exit_code=${exitCode}, `
        + `stdout=${stdout.state}, stderr=${stderr.state}).`,
      ));
    });
  });
}

function formatStripeFixtureRejection(body: string | null): string {
  const unknownDetails = "error_type=unknown, error_code=unknown, error_param=unknown";
  if (body === null) return unknownDetails;
  try {
    const parsed: unknown = JSON.parse(body);
    if (
      !parsed
      || typeof parsed !== "object"
      || Array.isArray(parsed)
      || !("error" in parsed)
    ) {
      return unknownDetails;
    }
    const error = parsed.error;
    if (!error || typeof error !== "object" || Array.isArray(error)) {
      return unknownDetails;
    }
    const type = [
      "api_error", "card_error", "idempotency_error", "invalid_request_error",
    ].find((value) => "type" in error && error.type === value) ?? "unknown";
    // Documented Stripe codes only. The confirm step's payment_method rejection
    // reported none of the original seven, so name the payment-method ones.
    const code = [
      "parameter_missing", "parameter_unknown", "parameter_invalid_integer",
      "resource_missing", "card_declined", "authentication_required",
      "payment_intent_unexpected_state", "parameter_invalid_empty",
      "payment_method_invalid_parameter", "payment_method_unexpected_state",
      "payment_method_unactivated", "payment_method_not_available",
      "payment_intent_incompatible_payment_method",
      "payment_method_billing_details_address_missing",
    ].find((value) => "code" in error && error.code === value) ?? "unknown";
    const param = [
      "expected_amount", "payment_method",
    ].find((value) => "param" in error && error.param === value) ?? "unknown";
    return `error_type=${type}, error_code=${code}, error_param=${param}`;
  } catch {
    // JSON.parse errors can include private response text; discard them.
    return unknownDetails;
  }
}

function collectStripeFixtureOutput(stream: NodeJS.ReadableStream) {
  const bytes = Buffer.alloc(STRIPE_FIXTURE_OUTPUT_LIMIT_BYTES);
  let length = 0;
  let truncated = false;
  stream.on("data", (chunk: Buffer) => {
    // Copy only the prefix; retaining a subarray could retain the whole chunk.
    // Keep draining after the cap so a full pipe cannot block the child.
    const copied = chunk.copy(bytes, length);
    length += copied;
    truncated ||= copied < chunk.length;
  });
  return () => ({
    text: bytes.toString("utf8", 0, length),
    state: truncated ? "truncated" : length === 0 ? "empty"
      : bytes[length - 1] === 10 ? "complete" : "partial",
  });
}

export class HostedStripeBillingLiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostedStripeBillingLiveError";
  }
}

export function sanitizeHostedStripeBillingLiveFailure(
  error: unknown,
  operation: string,
): HostedStripeBillingLiveError {
  if (error instanceof HostedStripeBillingLiveError) {
    return error;
  }
  return new HostedStripeBillingLiveError(
    `Stripe operation ${operation} failed (${formatStripeErrorDetails(
      readStripeErrorDetails(error),
    )}).`,
  );
}

export function buildHostedStripeRunCorrelationToken(runId: string): string {
  return createHash("sha256").update(runId).digest("hex").slice(0, 12);
}

export function metadataCorrelatesHostedStripeRun(
  metadata: Stripe.Metadata | null,
  runId: string,
): boolean {
  if (ownsRun(metadata, runId)) {
    return true;
  }
  const token = buildHostedStripeRunCorrelationToken(runId);
  return Object.values(metadata ?? {}).some(
    (value) => typeof value === "string" && value.includes(token),
  );
}

export async function cleanupHostedStripeBillingRun(input: {
  runId: string;
  secretKey: string;
}): Promise<HostedStripeCleanupSummary> {
  const stripe = new Stripe(input.secretKey, {
    maxNetworkRetries: 2,
    timeout: 30_000,
  });
  const tracked: TrackedStripeResources = {
    checkoutSessionIds: new Set(),
    customerIds: new Set(),
    scheduleIds: new Set(),
    subscriptionIds: new Set(),
    testClockIds: new Set(),
  };
  const recoveryMetadata: Stripe.MetadataParam = {
    [HOSTED_STRIPE_BILLING_RUN_METADATA_KEY]: input.runId,
    [HOSTED_STRIPE_BILLING_SCENARIO_METADATA_KEY]: "bounded-cleanup-recovery",
  };

  const [sessions, subscriptions, customers, schedules, clocks] =
    await Promise.all([
      stripe.checkout.sessions.list({ limit: CLEANUP_PAGE_LIMIT }),
      stripe.subscriptions.list({ limit: CLEANUP_PAGE_LIMIT, status: "all" }),
      stripe.customers.list({ limit: CLEANUP_PAGE_LIMIT }),
      stripe.subscriptionSchedules.list({ limit: CLEANUP_PAGE_LIMIT }),
      stripe.testHelpers.testClocks.list({ limit: CLEANUP_PAGE_LIMIT }),
    ]);

  const adoptCustomer = async (customerId: string): Promise<void> => {
    if (tracked.customerIds.has(customerId)) {
      return;
    }
    const customer = await stripe.customers.retrieve(customerId);
    if (customer.deleted) {
      return;
    }
    await stripe.customers.update(customer.id, { metadata: recoveryMetadata });
    tracked.customerIds.add(customer.id);
  };
  const adoptSubscription = async (subscriptionId: string): Promise<void> => {
    if (tracked.subscriptionIds.has(subscriptionId)) {
      return;
    }
    const subscription = await stripe.subscriptions.retrieve(subscriptionId, {
      expand: ["schedule"],
    });
    const customerId = coerceStripeId(subscription.customer);
    if (customerId) {
      await adoptCustomer(customerId);
    }

    if (ownsRun(subscription.metadata, input.runId)) {
      tracked.subscriptionIds.add(subscription.id);
    } else if (subscription.status !== "canceled") {
      await stripe.subscriptions.update(subscription.id, {
        metadata: recoveryMetadata,
      });
      tracked.subscriptionIds.add(subscription.id);
    }

    const scheduleId = coerceStripeId(subscription.schedule);
    if (scheduleId) {
      const schedule = await stripe.subscriptionSchedules.retrieve(scheduleId);
      if (ownsRun(schedule.metadata, input.runId)) {
        tracked.scheduleIds.add(schedule.id);
      } else if (schedule.status === "active" || schedule.status === "not_started") {
        await stripe.subscriptionSchedules.update(schedule.id, {
          metadata: recoveryMetadata,
        });
        tracked.scheduleIds.add(schedule.id);
      }
    }
  };

  for (const session of sessions.data) {
    if (!metadataCorrelatesHostedStripeRun(session.metadata, input.runId)) {
      continue;
    }
    await stripe.checkout.sessions.update(session.id, {
      metadata: recoveryMetadata,
    });
    tracked.checkoutSessionIds.add(session.id);
    const customerId = coerceStripeId(session.customer);
    if (customerId) {
      await adoptCustomer(customerId);
    }
    const subscriptionId = coerceStripeId(session.subscription);
    if (subscriptionId) {
      await adoptSubscription(subscriptionId);
    }
  }
  for (const subscription of subscriptions.data) {
    if (metadataCorrelatesHostedStripeRun(subscription.metadata, input.runId)) {
      await adoptSubscription(subscription.id);
    }
  }
  for (const customer of customers.data) {
    if (metadataCorrelatesHostedStripeRun(customer.metadata, input.runId)) {
      await adoptCustomer(customer.id);
    }
  }
  for (const schedule of schedules.data) {
    if (!metadataCorrelatesHostedStripeRun(schedule.metadata, input.runId)) {
      continue;
    }
    if (ownsRun(schedule.metadata, input.runId)) {
      tracked.scheduleIds.add(schedule.id);
    } else if (schedule.status === "active" || schedule.status === "not_started") {
      await stripe.subscriptionSchedules.update(schedule.id, {
        metadata: recoveryMetadata,
      });
      tracked.scheduleIds.add(schedule.id);
    }
  }
  const clockNamePrefix = `murph-${buildHostedStripeRunCorrelationToken(input.runId)}-`;
  for (const clock of clocks.data) {
    if (clock.name?.startsWith(clockNamePrefix)) {
      tracked.testClockIds.add(clock.id);
    }
  }

  return cleanupTrackedStripeResources({
    runId: input.runId,
    stripe,
    tracked,
  });
}

async function cleanupTrackedStripeResources(input: {
  runId: string;
  stripe: Stripe;
  tracked: TrackedStripeResources;
}): Promise<HostedStripeCleanupSummary> {
  const summary: HostedStripeCleanupSummary = {
    checkoutSessionsExpired: 0,
    customersDeleted: 0,
    paymentMethodsDetached: 0,
    schedulesReleased: 0,
    subscriptionsCanceled: 0,
    testClocksDeleted: 0,
  };

  // A failed scenario can leave clock-owned subscriptions mid-advancement.
  // Settle that provider operation before canceling or deleting its resources.
  for (const testClockId of input.tracked.testClockIds) {
    await ignoreMissingStripeResource(async () => {
      await waitForOwnedStripeTestClock({
        runId: input.runId,
        stripe: input.stripe,
        testClockId,
      });
    });
  }

  const runPaymentMethods = await input.stripe.paymentMethods.list({
    limit: CLEANUP_PAGE_LIMIT,
    type: "card",
  });
  for (const paymentMethod of runPaymentMethods.data) {
    if (!ownsRun(paymentMethod.metadata, input.runId)) {
      continue;
    }
    assertRunOwnership(paymentMethod.metadata, input.runId, "PaymentMethod");
    if (coerceStripeId(paymentMethod.customer)) {
      await ignoreMissingStripeResource(async () => {
        await input.stripe.paymentMethods.detach(paymentMethod.id);
        summary.paymentMethodsDetached += 1;
      });
    }
  }

  for (const sessionId of input.tracked.checkoutSessionIds) {
    await ignoreMissingStripeResource(async () => {
      const session = await input.stripe.checkout.sessions.retrieve(sessionId);
      assertRunOwnership(session.metadata, input.runId, "Checkout Session");
      if (session.status === "open") {
        await input.stripe.checkout.sessions.expire(session.id);
        summary.checkoutSessionsExpired += 1;
      }
    });
  }

  for (const scheduleId of input.tracked.scheduleIds) {
    await ignoreMissingStripeResource(async () => {
      const schedule = await input.stripe.subscriptionSchedules.retrieve(scheduleId);
      assertRunOwnership(schedule.metadata, input.runId, "Subscription Schedule");
      if (schedule.status === "active" || schedule.status === "not_started") {
        await input.stripe.subscriptionSchedules.release(schedule.id);
        summary.schedulesReleased += 1;
      }
    });
  }

  for (const subscriptionId of input.tracked.subscriptionIds) {
    await ignoreMissingStripeResource(async () => {
      const subscription = await input.stripe.subscriptions.retrieve(subscriptionId);
      assertRunOwnership(subscription.metadata, input.runId, "Subscription");
      if (subscription.status !== "canceled") {
        await input.stripe.subscriptions.cancel(subscription.id);
        summary.subscriptionsCanceled += 1;
      }
    });
  }

  for (const customerId of input.tracked.customerIds) {
    await ignoreMissingStripeResource(async () => {
      const customer = await input.stripe.customers.retrieve(customerId);
      if (customer.deleted) {
        return;
      }
      assertRunOwnership(customer.metadata, input.runId, "Customer");
      await input.stripe.customers.del(customer.id);
      summary.customersDeleted += 1;
    });
  }

  for (const testClockId of input.tracked.testClockIds) {
    await ignoreMissingStripeResource(async () => {
      const clock = await waitForOwnedStripeTestClock({
        runId: input.runId,
        stripe: input.stripe,
        testClockId,
      });
      await input.stripe.testHelpers.testClocks.del(clock.id);
      summary.testClocksDeleted += 1;
    });
  }

  return summary;
}

function assertTestClockOwnership(
  clock: Stripe.TestHelpers.TestClock,
  runId: string,
): void {
  if (
    clock.livemode
    || !clock.name?.startsWith(`murph-${buildHostedStripeRunCorrelationToken(runId)}-`)
  ) {
    throw new HostedStripeBillingLiveError(
      "Refused to mutate a Stripe Test Clock not owned by this test run.",
    );
  }
}

async function waitForOwnedStripeTestClock(input: {
  runId: string;
  stripe: Stripe;
  testClockId: string;
}): Promise<Stripe.TestHelpers.TestClock> {
  const deadline = Date.now() + STRIPE_POLL_TIMEOUT_MS;
  while (true) {
    const clock = await input.stripe.testHelpers.testClocks.retrieve(input.testClockId);
    assertTestClockOwnership(clock, input.runId);
    if (clock.status === "ready") {
      return clock;
    }
    if (clock.status === "internal_failure") {
      throw new HostedStripeBillingLiveError("Stripe Test Clock entered internal_failure.");
    }
    if (Date.now() >= deadline) {
      throw new HostedStripeBillingLiveError("Timed out waiting for Stripe Test Clock readiness.");
    }
    await delay(STRIPE_POLL_INTERVAL_MS);
  }
}

function assertCheckoutOwnership(
  session: Stripe.Checkout.Session,
  ownership: HostedStripeCheckoutOwnership,
): void {
  const memberMatches = ownership.memberId === undefined
    || session.metadata?.memberId === ownership.memberId;
  const groupMatches = ownership.accountGroupId === undefined
    || session.metadata?.accountGroupId === ownership.accountGroupId;
  if (!memberMatches || !groupMatches) {
    throw new HostedStripeBillingLiveError(
      "Stripe Checkout Session metadata does not match the expected Murph owner.",
    );
  }
}

function assertRunOwnership(
  metadata: Stripe.Metadata | null,
  runId: string,
  objectType: string,
): void {
  if (!ownsRun(metadata, runId)) {
    throw new HostedStripeBillingLiveError(
      `Refused to clean up a ${objectType} not owned by this run.`,
    );
  }
}

function ownsRun(metadata: Stripe.Metadata | null, runId: string): boolean {
  return metadata?.[HOSTED_STRIPE_BILLING_RUN_METADATA_KEY] === runId;
}

async function ignoreMissingStripeResource(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    const details = readStripeErrorDetails(error);
    if (details.statusCode === 404 || details.code === "resource_missing") {
      return;
    }
    if (error instanceof HostedStripeBillingLiveError) {
      throw error;
    }
    throw new HostedStripeBillingLiveError(
      `Stripe cleanup failed (${formatStripeErrorDetails(details)}).`,
    );
  }
}

function readExpandedCustomerDefaultPaymentMethod(
  subscription: Stripe.Subscription,
): string | null {
  const customer = subscription.customer;
  if (
    !customer
    || typeof customer !== "object"
    || customer.object !== "customer"
    || customer.deleted
  ) {
    return null;
  }
  return coerceStripeId(customer.invoice_settings.default_payment_method)
    ?? coerceStripeId(customer.default_source);
}

function readExpandedInvoice(
  invoice: Stripe.Subscription["latest_invoice"],
): Stripe.Invoice | null {
  return invoice && typeof invoice === "object" && invoice.object === "invoice"
    ? invoice
    : null;
}

function readSchedulePhasePriceIds(
  phase: Stripe.SubscriptionSchedule["phases"][number] | undefined,
): readonly string[] {
  if (!phase) {
    return [];
  }
  return phase.items
    .map((item) => coerceStripeId(item.price))
    .filter((value): value is string => value !== null)
    .sort();
}

function readStripeUnixSecond(
  value: object,
  field: "current_period_end" | "current_period_start",
): number | null {
  const candidate = Reflect.get(value, field);
  return typeof candidate === "number" && Number.isSafeInteger(candidate)
    ? candidate
    : null;
}

function coerceStripeId(value: unknown): string | null {
  if (typeof value === "string") {
    return value.trim() || null;
  }
  if (
    value
    && typeof value === "object"
    && typeof Reflect.get(value, "id") === "string"
  ) {
    return Reflect.get(value, "id").trim() || null;
  }
  return null;
}

interface StripeErrorDetails {
  code: string | null;
  param: string | null;
  statusCode: number | null;
  type: string | null;
}

function readStripeErrorDetails(error: unknown): StripeErrorDetails {
  if (!error || typeof error !== "object") {
    return { code: null, param: null, statusCode: null, type: null };
  }
  return {
    code: typeof Reflect.get(error, "code") === "string"
      ? Reflect.get(error, "code")
      : null,
    param: typeof Reflect.get(error, "param") === "string"
      ? Reflect.get(error, "param")
      : null,
    statusCode: typeof Reflect.get(error, "statusCode") === "number"
      ? Reflect.get(error, "statusCode")
      : null,
    type: typeof Reflect.get(error, "type") === "string"
      ? Reflect.get(error, "type")
      : null,
  };
}

function formatStripeErrorDetails(details: StripeErrorDetails): string {
  return [
    details.type ? `type=${details.type}` : null,
    details.code ? `code=${details.code}` : null,
    details.param ? `param=${details.param}` : null,
    details.statusCode ? `status=${details.statusCode}` : null,
  ].filter((value): value is string => value !== null).join(", ") || "provider error";
}

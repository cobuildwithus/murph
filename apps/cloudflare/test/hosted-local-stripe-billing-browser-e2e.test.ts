import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  buildHostedGroupUsageFundingLocatorForTest,
  HostedBillingBrowserDriver,
  HostedStripeBillingSandbox,
  issueHostedWebInviteForTest,
  readHostedBillingUsageGateForTest,
  readHostedFamilyProjectionForTest,
  readHostedGroupSponsorshipForTest,
  readHostedStripeEventReceiptsForTest,
  resolveHostedBillingUsageGateForTest,
  seedHostedBillingMemberForTest,
  seedHostedGroupRoomForTest,
  seedHostedLaunchConsentForTest,
  setHostedUsagePeriodSpentForTest,
  waitForHostedBillingProjectionForTest,
  waitForHostedFamilyProjectionForTest,
  waitForHostedGroupSponsorshipForTest,
  type HostedAppSessionForTest,
  type HostedBillingBrowserActor,
  type HostedBillingProjectionForTest,
  type HostedBillingRefSeedForTest,
  type HostedGroupSponsorshipForTest,
  type HostedStripeSubscriptionFixture,
  type HostedStripeSubscriptionTruth,
  type HostedStripeUsageCreditPaymentTruth,
} from "#hosted-web-testing";
import {
  HOSTED_STRIPE_WEBHOOK_EVENT_TYPES,
} from "@murphai/hosted-execution/provider-webhook-events";
import {
  removeHostedStripeBillingLiveEnvironment,
  resolveHostedStripeBillingLiveConfig,
} from "@murphai/hosted-local-harness/stripe-billing-live-config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  startHostedLocalFullStackScenario,
  type HostedLocalFullStackScenario,
} from "./helpers/hosted-local-full-stack-scenario.js";
import {
  startHostedLocalResendStub,
  type HostedLocalResendStub,
} from "./helpers/hosted-local-resend-support.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const liveConfigResolution = resolveHostedStripeBillingLiveConfig(process.env);
const runId = liveConfigResolution.configured
  ? liveConfigResolution.config.runId
  : `billing_${randomUUID().replaceAll("-", "")}`;
const runToken = createHash("sha256").update(runId).digest("hex").slice(0, 12);
const localDatabaseUrl = process.env.DATABASE_URL?.trim() || undefined;
const streamDevLogs = process.env.MURPH_E2E_STREAM_DEV_LOGS === "1";
const workerPersistDirOverride = process.env.MURPH_E2E_CF_PERSIST_DIR?.trim() || null;
const diagnosticsPath = `${repoRoot}/apps/web/playwright-report/hosted-stripe-billing/redacted.json`;
const stripeCronSecret = `hosted-local-stripe-billing-cron-${runToken}`;
/** A $5 usage-credit purchase grants $4 of credit. */
const usageCreditGrantUsdMicros = 4_000_000n;
/** Matches HOSTED_USAGE_CREDIT_STRIPE_WEBHOOK_GRACE_MS in the recovery sweep. */
const missedWebhookGraceMs = 2 * 60_000;
// A large room limit keeps the room "low" (at most 20% left) while credit is
// added: $1 of included usage left plus credit stays under the $10 threshold.
const groupRoomLimitUsdMicros = 50_000_000n;
const groupRoomSpentUsdMicros = 49_000_000n;

let browserDriver: HostedBillingBrowserDriver | null = null;
let resendStub: HostedLocalResendStub | null = null;
let sandbox: HostedStripeBillingSandbox | null = null;
let scenario: HostedLocalFullStackScenario | null = null;
const actors = new Set<HostedBillingBrowserActor>();

describe("hosted-local Stripe billing browser matrix", () => {
  beforeAll(async () => {
    if (!liveConfigResolution.configured) {
      throw new Error(
        "The hosted-local Stripe billing browser matrix requires the dedicated live sandbox contract.",
      );
    }

    sandbox = new HostedStripeBillingSandbox({
      ...liveConfigResolution.config,
      runId,
    });
    removeHostedStripeBillingLiveEnvironment();
    await sandbox.assertCatalogContract();
    const hostedEnvironment = sandbox.buildHostedLocalEnvironment();
    resendStub = await startHostedLocalResendStub();
    scenario = await startHostedLocalFullStackScenario({
      additionalEnv: {
        ...hostedEnvironment.additionalEnv,
        // Starter activation needs a home line in the isolated fixture database.
        HOSTED_ONBOARDING_LINQ_CONVERSATION_PHONE_NUMBERS: "+12025550174",
        // The minute Stripe cron charges group refills and pulls missed events.
        CRON_SECRET: stripeCronSecret,
        // Production mails operators on each payment and each pulled event; a
        // receipt whose payment email cannot send is retried, not completed.
        HOSTED_LINQ_ALERT_EMAIL_FROM: "Murph Alerts <alerts@example.test>",
        HOSTED_LINQ_ALERT_EMAILS: "billing-alerts@example.test",
        MURPH_HOSTED_LOCAL_RESEND_API_BASE_URL: resendStub.baseUrl,
        RESEND_API_KEY: "re_local_billing_matrix",
        MURPH_DEV_SKIP_HEALTH_COMMONS_WATCH: "1",
        MURPH_DEV_TEMPORAL: "disabled",
        MURPH_DEV_WEB_HOST: "localhost",
        MURPH_HOSTED_LOCAL_E2E_STRIPE_LISTENER: "1",
      },
      localDatabaseUrl,
      persistDirOverride: workerPersistDirOverride,
      persistDirPrefix: "murph-hosted-local-stripe-billing-",
      requiredRunnerEnvProfile: "assistant",
      // Each run creates its own empty database, so the schema push needs no
      // force-reset (which Prisma refuses when an agent runs the lane).
      resetLocalDatabase: false,
      scenarioLabel: "Hosted-local Stripe billing browser matrix",
      streamLogs: streamDevLogs,
      webProcessEnvOverrides: hostedEnvironment.webProcessEnvOverrides,
    });
    assertHostedStripeListenerAlive();
    browserDriver = new HostedBillingBrowserDriver({
      diagnosticsPath,
      runId,
      webBaseUrl: requireScenario().harness.webBaseUrl,
    });
    await browserDriver.start({
      headless: process.env.MURPH_E2E_BILLING_HEADLESS !== "0",
    });
  }, 600_000);

  afterAll(async () => {
    const cleanupErrors: unknown[] = [];
    for (const actor of actors) {
      await actor.close().catch((error) => cleanupErrors.push(error));
    }
    actors.clear();
    await browserDriver?.close().catch((error) => cleanupErrors.push(error));
    browserDriver = null;
    await scenario?.stop().catch((error) => cleanupErrors.push(error));
    scenario = null;
    await resendStub?.stop().catch((error) => cleanupErrors.push(error));
    resendStub = null;
    await sandbox?.cleanup().catch((error) => cleanupErrors.push(error));
    sandbox = null;
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, "Hosted Stripe billing cleanup failed.");
    }
  }, 300_000);

  it("activates Starter and begins paid Pulse through Checkout", async () => {
    await proveStarterUsageStartsPaidPulseThroughCheckout();
  }, 300_000);

  it("upgrades paid Pulse to Edge through the Portal boundary", async () => {
    await provePaidPulseUpgradesToEdgeThroughPortal();
  }, 300_000);

  it("schedules Edge to Pulse and applies the paid renewal to usable Pulse access", async () => {
    await proveEdgeSchedulesPulseAtRenewal();
  }, 600_000);

  it("starts Family through Checkout and activates an invited member", async () => {
    const family = await proveIndividualStartsFamilyThroughCheckout();
    await proveFamilyInviteActivation(family);
  }, 450_000);

  it("converts paid individual billing to Family in place", async () => {
    await provePaidIndividualConvertsToFamilyInPlace();
  }, 300_000);

  // Last: the missed-webhook proof freezes the Stripe listener.
  it("charges group refills to the saved card and grants them by push or by the missed-event pull", async () => {
    const room = await proveGroupSponsorshipRefillGrantsThroughSubscribedWebhook();
    await proveMissedRefillWebhookRecoveredByStripeCron(room);
  }, 600_000);
});

async function proveStarterUsageStartsPaidPulseThroughCheckout(): Promise<void> {
  const member = await createMember(
    "starter_to_paid_pulse",
    "not_started",
    "+12025550173",
  );
  const invite = await issueHostedWebInviteForTest({
    environment: requireScenario().runtimeEnv,
    memberId: member.memberId,
  });
  const actor = await createActor(member.session);
  try {
    await requireDriver().activateStarterUsage(actor, invite.inviteCode);
    await requireDriver().assertSettingsAvailableUsage(actor, "Starter AI usage");

    const checkout = await requireDriver().beginDirectPlanCheckout(actor, "Pulse");
    await requireDriver().assertStripeCheckoutReady(actor);
    assertHostedStripeListenerAlive();
    const completed = await requireSandbox().completeCheckoutSessionWithOfficialFixture({
      expectedAmount: 800,
      ownership: {
        memberId: member.memberId,
        scenario: "starter-to-paid-pulse",
      },
      sessionId: checkout.sessionId,
    });
    const subscriptionId = requireStripeObjectId(completed.subscription, "Subscription");
    const stripeTruth = await requireSandbox().waitForSubscriptionTruth({
      label: "Starter member paid Pulse subscription",
      ready: (truth) =>
        truth.status === "active"
        && truth.latestInvoicePaid
        && truth.priceIds.includes(requireSandbox().priceIds.pulse),
      subscriptionId,
    });
    expect(stripeTruth.trialStartedAt).toBeNull();
    expect(stripeTruth.trialEndsAt).toBeNull();

    const projection = await waitForPaidMemberProjection(
      member.memberId,
      "launch_monthly",
    );
    expect(projection.currentCheckoutOffer).toBe("standard");
    expect(projection.currentTrialStartedAt).toBeNull();
    expect(projection.currentTrialEndsAt).toBeNull();
    await requireDriver().assertSettingsPlanState(actor, {
      planName: "Pulse",
      stateLabel: "Current plan",
    });
  } finally {
    await closeActor(actor);
  }
}

async function provePaidPulseUpgradesToEdgeThroughPortal(): Promise<void> {
  const member = await createMember("paid_pulse_to_edge");
  const fixture = await requireSandbox().createPaidSubscription({
    memberId: member.memberId,
    plan: "pulse",
    scenario: "paid-pulse-to-edge",
  });
  await bindDirectFixture(member.memberId, fixture, "paid", "launch_monthly");
  const actor = await createActor(member.session);
  try {
    await requireDriver().openPaidPulseEdgeConfirmation(actor);
    assertHostedStripeListenerAlive();
    await requireSandbox().applyStripePortalPlanChange({
      scenario: "paid-pulse-to-edge",
      subscriptionId: fixture.subscriptionId,
      targetPlan: "edge",
    });
    await waitForPaidEdgeTruthAndProjection(member.memberId, fixture.subscriptionId);
    await requireDriver().assertSettingsPlanState(actor, {
      planName: "Edge",
      stateLabel: "Current plan",
    });
  } finally {
    await closeActor(actor);
  }
}

async function proveEdgeSchedulesPulseAtRenewal(): Promise<void> {
  const member = await createMember("edge_to_pulse_schedule");
  const fixture = await requireSandbox().createPaidSubscription({
    memberId: member.memberId,
    plan: "edge",
    scenario: "edge-to-pulse-schedule",
    useTestClock: true,
  });
  await bindDirectFixture(member.memberId, fixture, "paid", "launch_edge_monthly");
  const actor = await createActor(member.session);
  try {
    assertHostedStripeListenerAlive();
    await requireDriver().schedulePulseAtRenewal(actor);
    const projection = await waitForHostedBillingProjectionForTest({
      environment: requireScenario().runtimeEnv,
      label: "scheduled Edge to Pulse local projection",
      memberId: member.memberId,
      ready: (candidate) =>
        candidate.currentBillingPlanCode === "launch_edge_monthly"
        && candidate.scheduledBillingPlanCode === "launch_monthly"
        && candidate.scheduledBillingEffectiveAt !== null
        && candidate.stripeSubscriptionScheduleId !== null,
    });
    const scheduleId = requireNonEmpty(
      projection.stripeSubscriptionScheduleId,
      "local Subscription Schedule",
    );
    await requireSandbox().adoptSubscriptionSchedule(
      scheduleId,
      "edge-to-pulse-schedule",
    );
    const scheduleTruth = await requireSandbox().waitForScheduleTruth({
      label: "Stripe Edge to Pulse renewal schedule",
      ready: (truth) =>
        truth.status === "active"
        && truth.currentPriceIds.includes(requireSandbox().priceIds.edge)
        && truth.nextPhasePriceIds.includes(requireSandbox().priceIds.pulse),
      scheduleId,
    });
    expect(scheduleTruth.currentPriceIds.includes(requireSandbox().priceIds.edge)).toBe(true);
    const subscriptionTruth = await requireSandbox().readSubscriptionTruth(
      fixture.subscriptionId,
    );
    expect(subscriptionTruth.priceIds.includes(requireSandbox().priceIds.edge)).toBe(true);
    expect(subscriptionTruth.priceIds.includes(requireSandbox().priceIds.pulse)).toBe(false);
    await requireDriver().assertSettingsPlanState(actor, {
      planName: "Edge",
      stateLabel: "Current plan",
    });
    await requireDriver().assertSettingsText(actor, /Pulse starts/iu);
    await requireDriver().assertSettingsText(actor, /Edge stays active until then/iu);
    await provePaidPulseRenewalAfterScheduledDowngrade({
      fixture,
      memberId: member.memberId,
      previousTruth: subscriptionTruth,
    });
  } finally {
    await closeActor(actor);
  }
}

async function provePaidPulseRenewalAfterScheduledDowngrade(input: {
  fixture: HostedStripeSubscriptionFixture;
  memberId: string;
  previousTruth: HostedStripeSubscriptionTruth;
}): Promise<void> {
  const renewalAt = input.previousTruth.currentPeriodEnd;
  if (!renewalAt || !input.previousTruth.latestInvoiceId) {
    throw new Error("Stripe renewal proof requires the paid original invoice and billing period.");
  }
  const testClockId = requireNonEmpty(input.fixture.testClockId, "owned Stripe Test Clock");
  const edgeUsage = await readHostedBillingUsageGateForTest({
    at: new Date(),
    environment: requireScenario().runtimeEnv,
    memberId: input.memberId,
  });
  expect(edgeUsage.allowed).toBe(true);
  expect(edgeUsage.billingPlanCode).toBe("launch_edge_monthly");

  assertHostedStripeListenerAlive();
  await requireSandbox().advanceTestClock({ frozenTime: renewalAt, testClockId });
  // Stripe first creates the renewal invoice in draft, then finalizes and pays
  // it after the documented one-hour collection window on the same test clock.
  const stripeNow = await requireSandbox().advanceTestClock({
    frozenTime: new Date(renewalAt.getTime() + 3_600_000),
    testClockId,
  });
  const renewed = await requireSandbox().waitForSubscriptionTruth({
    label: "new paid Pulse renewal invoice after the scheduled downgrade",
    ready: (truth) =>
      truth.status === "active"
      && truth.latestInvoicePaid
      && truth.latestInvoiceId !== input.previousTruth.latestInvoiceId
      && truth.latestInvoiceBillingReason === "subscription_cycle"
      && truth.currentPeriodStart?.getTime() === renewalAt.getTime()
      && truth.priceIds.includes(requireSandbox().priceIds.pulse)
      && !truth.priceIds.includes(requireSandbox().priceIds.edge),
    subscriptionId: input.fixture.subscriptionId,
  });
  const projection = await waitForHostedBillingProjectionForTest({
    environment: requireScenario().runtimeEnv,
    label: "renewed paid Pulse entitlement with the scheduled switch cleared",
    memberId: input.memberId,
    ready: (candidate) =>
      candidate.billingStatus === "active"
      && candidate.currentBillingPhase === "paid"
      && candidate.currentBillingPlanCode === "launch_monthly"
      && candidate.stripeSubscriptionId === input.fixture.subscriptionId
      && candidate.currentPeriodStart?.getTime() === renewalAt.getTime()
      && candidate.currentPeriodEnd?.getTime() === renewed.currentPeriodEnd?.getTime()
      && candidate.scheduledBillingPlanCode === null
      && candidate.scheduledBillingEffectiveAt === null,
  });
  const pulseUsage = await readHostedBillingUsageGateForTest({
    at: stripeNow,
    environment: requireScenario().runtimeEnv,
    memberId: input.memberId,
  });
  expect(pulseUsage.allowed).toBe(true);
  expect(pulseUsage.allowanceSource).toBe("direct_paid_member_plan");
  expect(pulseUsage.billingPlanCode).toBe("launch_monthly");
  expect(pulseUsage.periodStart).toEqual(projection.currentPeriodStart);
  expect(pulseUsage.periodEnd).toEqual(projection.currentPeriodEnd);
  expect(pulseUsage.limitUsdMicros).toBeGreaterThan(0n);
  expect(pulseUsage.limitUsdMicros).toBeLessThan(edgeUsage.limitUsdMicros);
  expect(pulseUsage.remainingUsdMicros).toBe(pulseUsage.limitUsdMicros);
  expect(pulseUsage.spentUsdMicros).toBe(0n);
  assertHostedStripeListenerAlive();
}

async function proveIndividualStartsFamilyThroughCheckout(): Promise<{
  actor: HostedBillingBrowserActor;
  ownerMemberId: string;
  subscriptionId: string;
}> {
  const owner = await createMember("lapsed_to_family_checkout", "canceled");
  const actor = await createActor(owner.session);
  const checkout = await requireDriver().beginFamilyCheckout(actor);
  const pendingFamily = await waitForHostedFamilyProjectionForTest({
    environment: requireScenario().runtimeEnv,
    label: "Family Checkout owner projection",
    memberId: owner.memberId,
    ready: (projection) => projection.groupId !== null,
  });
  const groupId = requireNonEmpty(pendingFamily.groupId, "Family group");
  await requireDriver().assertStripeCheckoutReady(actor);
  assertHostedStripeListenerAlive();
  const completed = await requireSandbox().completeCheckoutSessionWithOfficialFixture({
    expectedAmount: 1_400,
    ownership: {
      accountGroupId: groupId,
      scenario: "individual-to-family-checkout",
    },
    sessionId: checkout.sessionId,
  });
  const subscriptionId = requireStripeObjectId(completed.subscription, "Subscription");
  const stripeTruth = await requireSandbox().waitForSubscriptionTruth({
    label: "Family Checkout subscription",
    ready: (truth) =>
      truth.status === "active"
      && truth.priceQuantities.some((entry) =>
        entry.priceId === requireSandbox().priceIds.familyPulse
        && entry.quantity === 2
      ),
    subscriptionId,
  });
  expect(stripeTruth.latestInvoicePaid).toBe(true);
  const family = await waitForHostedFamilyProjectionForTest({
    environment: requireScenario().runtimeEnv,
    label: "reconciled Family owner projection",
    memberId: owner.memberId,
    ready: (projection) =>
      projection.billingActive
      && projection.billingStatus === "active"
      && projection.currentBillingPlanCode === "launch_family_monthly"
      && projection.seats?.billed === 2
      && projection.stripeSubscriptionId === subscriptionId,
  });
  expect(family.seats?.billed).toBe(2);
  expect(family.seats?.active).toBe(1);
  await requireDriver().assertSettingsPlanState(actor, {
    planName: "Family",
    stateLabel: "Current plan",
  });
  return { actor, ownerMemberId: owner.memberId, subscriptionId };
}

async function provePaidIndividualConvertsToFamilyInPlace(): Promise<void> {
  const owner = await createMember("paid_individual_to_family");
  const fixture = await requireSandbox().createPaidSubscription({
    memberId: owner.memberId,
    plan: "pulse",
    scenario: "paid-individual-to-family",
  });
  await bindDirectFixture(owner.memberId, fixture, "paid", "launch_monthly");
  const actor = await createActor(owner.session);
  try {
    assertHostedStripeListenerAlive();
    await requireDriver().convertPaidIndividualToFamily(actor);
    const family = await waitForHostedFamilyProjectionForTest({
      environment: requireScenario().runtimeEnv,
      label: "paid individual converted to Family in place",
      memberId: owner.memberId,
      ready: (projection) =>
        projection.billingActive
        && projection.billingStatus === "active"
        && projection.currentBillingPhase === "paid"
        && projection.currentBillingPlanCode === "launch_family_monthly"
        && projection.seats?.billed === 2
        && projection.stripeSubscriptionId === fixture.subscriptionId,
    });
    expect(family.seats?.billed).toBe(2);
    expect(family.seats?.active).toBe(1);

    const stripeTruth = await requireSandbox().waitForSubscriptionTruth({
      label: "in-place paid individual to Family subscription",
      ready: (truth) =>
        truth.status === "active"
        && truth.latestInvoicePaid
        && truth.priceQuantities.some((entry) =>
          entry.priceId === requireSandbox().priceIds.familyPulse
          && entry.quantity === 2
        )
        && !truth.priceIds.includes(requireSandbox().priceIds.pulse),
      subscriptionId: fixture.subscriptionId,
    });
    expect(stripeTruth.scheduleId).toBeNull();
    await requireDriver().assertSettingsPlanState(actor, {
      planName: "Family",
      stateLabel: "Current plan",
    });
  } finally {
    await closeActor(actor);
  }
}

async function proveFamilyInviteActivation(input: {
  actor: HostedBillingBrowserActor;
  ownerMemberId: string;
  subscriptionId: string;
}): Promise<void> {
  try {
    const invite = await requireDriver().createNameOnlyFamilyInvite(input.actor);
    const member = await createMember("family_invitee");
    const memberActor = await createActor(member.session);
    try {
      await requireDriver().acceptFamilyInvite(memberActor, invite.acceptUrl);
      const ownerProjection = await waitForHostedFamilyProjectionForTest({
        environment: requireScenario().runtimeEnv,
        label: "Family owner roster after web invite activation",
        memberId: input.ownerMemberId,
        ready: (projection) =>
          projection.members.length === 2
          && projection.members.some((entry) =>
            entry.memberId === member.memberId
            && entry.status === "active"
            && entry.planCode === "pulse"
          ),
      });
      const memberProjection = await waitForHostedFamilyProjectionForTest({
        environment: requireScenario().runtimeEnv,
        label: "sponsored Family member projection",
        memberId: member.memberId,
        ready: (projection) =>
          projection.billingActive
          && projection.memberRole === "member"
          && projection.memberStatus === "active"
          && projection.memberPlanCode === "pulse"
          && projection.stripeSubscriptionId === input.subscriptionId,
      });
      expect(ownerProjection.ownerMemberId === input.ownerMemberId).toBe(true);
      expect(memberProjection.ownerMemberId === input.ownerMemberId).toBe(true);
      const stripeTruth = await requireSandbox().readSubscriptionTruth(
        input.subscriptionId,
      );
      expect(stripeTruth.priceQuantities.some((entry) =>
        entry.priceId === requireSandbox().priceIds.familyPulse
        && entry.quantity === 2
      )).toBe(true);
      await requireDriver().assertFamilyActivePulseMemberRow(input.actor);
      await requireDriver().assertSettingsPlanState(input.actor, {
        planName: "Family",
        stateLabel: "Current plan",
      });
      await requireDriver().assertSettingsText(
        memberActor,
        /Billing is managed by your Family plan owner/iu,
      );
      await requireDriver().assertSettingsPlanState(memberActor, {
        planName: "Family",
        stateLabel: "Sponsored",
      });
    } finally {
      await closeActor(memberActor);
    }
  } finally {
    await closeActor(input.actor);
  }
}

interface GroupRefillRoom {
  customerId: string;
  roomMemberId: string;
}

/**
 * Dec 6 2026: a group's automatic $5 refill charged the payer's saved card,
 * but production never subscribed to payment_intent.succeeded, so the credit
 * never arrived. The listener here forwards only the code-owned list that
 * production must subscribe to, so a handled type missing from it fails here.
 */
async function proveGroupSponsorshipRefillGrantsThroughSubscribedWebhook(): Promise<GroupRefillRoom> {
  expect(HOSTED_STRIPE_WEBHOOK_EVENT_TYPES).toContain("payment_intent.succeeded");
  const payer = await createMember("group_refill_payer");
  const fixture = await requireSandbox().createPaidSubscription({
    memberId: payer.memberId,
    plan: "pulse",
    scenario: "group-refill",
  });
  await bindDirectFixture(payer.memberId, fixture, "paid", "launch_monthly");
  const roomMemberId = `member_hsb_${runToken}_group_refill_room`;
  await seedHostedGroupRoomForTest({
    environment: requireScenario().runtimeEnv,
    monthlyUsageLimitUsdMicros: groupRoomLimitUsdMicros,
    ownerMemberId: payer.memberId,
    roomMemberId,
  });

  // The payer turns on a monthly sponsorship from the room's funding link.
  // The first $5 is charged off-session to the saved card, not via Checkout.
  assertHostedStripeListenerAlive();
  const locator = await buildHostedGroupUsageFundingLocatorForTest({
    hostedAppSessionHmacKey: requireScenario().harness.hostedAppSessionHmacKey,
    runtimeMemberId: roomMemberId,
  });
  const webBaseUrl = requireScenario().harness.webBaseUrl;
  const activation = await fetch(
    `${webBaseUrl}/api/groups/fund/${encodeURIComponent(locator)}/usage-credit/checkout`,
    {
      body: JSON.stringify({
        clientRequestKey: `group_refill_activation_${runToken}`,
        monthlyCapMinor: 2_000,
        offerCode: "usage_5_usd",
        sponsorshipKind: "monthly",
      }),
      headers: {
        "content-type": "application/json",
        cookie: `${payer.session.cookieName}=${payer.session.cookieValue}`,
        origin: webBaseUrl,
      },
      method: "POST",
    },
  );
  const activationBody = await activation.json() as { purchaseId?: unknown; url?: unknown };
  expect(activation.status).toBe(200);
  expect(activationBody.url).toBeUndefined();
  const activated = await waitForHostedGroupSponsorshipForTest({
    environment: requireScenario().runtimeEnv,
    label: "monthly sponsorship activated by its first saved-card payment",
    ready: (sponsorship) =>
      sponsorship.authorizationStatus === "active"
      && purchaseByOrdinal(sponsorship, 0)?.status === "fulfilled",
    roomMemberId,
  });
  expect(purchaseByOrdinal(activated, 0)?.id).toBe(activationBody.purchaseId);
  expect(activated.usageCreditBalanceUsdMicros).toBe(usageCreditGrantUsdMicros);

  // The room runs low: the mutating gate admits the next $5 refill.
  const firstGate = await resolveHostedBillingUsageGateForTest({
    environment: requireScenario().runtimeEnv,
    memberId: roomMemberId,
  });
  expect(firstGate.allowanceSource).toBe("thread_container");
  expect(firstGate.limitUsdMicros).toBe(groupRoomLimitUsdMicros);
  await setHostedUsagePeriodSpentForTest({
    environment: requireScenario().runtimeEnv,
    memberId: roomMemberId,
    periodStart: firstGate.periodStart,
    spentUsdMicros: groupRoomSpentUsdMicros,
  });
  const lowGate = await resolveHostedBillingUsageGateForTest({
    environment: requireScenario().runtimeEnv,
    memberId: roomMemberId,
  });
  expect(lowGate.allowed).toBe(true);
  const admitted = await readHostedGroupSponsorshipForTest({
    environment: requireScenario().runtimeEnv,
    roomMemberId,
  });
  const refill = purchaseByOrdinal(admitted, 1);
  expect(refill?.status).toBe("created");
  const refillId = requireNonEmpty(refill?.id ?? null, "admitted group refill");

  // The minute cron charges it; only Stripe's pushed event may grant it.
  const charged = await requestStripeCron();
  expect(charged.groupSponsorshipRefills).toMatchObject({ dispatched: 1 });
  const payment = await requireSandbox().waitForUsageCreditPaymentTruth({
    customerId: fixture.customerId,
    label: "group refill saved-card payment succeeded",
    purchaseId: refillId,
    ready: (truth) => truth.status === "succeeded" && truth.succeededEvents.length === 1,
  });
  const granted = await waitForHostedGroupSponsorshipForTest({
    environment: requireScenario().runtimeEnv,
    label: "group refill granted from the pushed payment_intent.succeeded",
    ready: (sponsorship) => purchaseByOrdinal(sponsorship, 1)?.status === "fulfilled",
    roomMemberId,
    // Well inside the recovery grace: only the push can satisfy this.
    timeoutMs: missedWebhookGraceMs - 30_000,
  });
  expect(granted.usageCreditBalanceUsdMicros)
    .toBe(activated.usageCreditBalanceUsdMicros + usageCreditGrantUsdMicros);
  expect(granted.authorizationStatus).toBe("active");
  const [receipt] = await expectOneSettledReceipt(payment);
  expect(receipt.receivedAt.getTime() - receipt.stripeCreatedAt.getTime())
    .toBeLessThan(missedWebhookGraceMs);
  await expectOperatorEmailsForEvent(receipt.eventId, [/^Murph payment received/u]);

  const gateAfter = await readHostedBillingUsageGateForTest({
    at: new Date(),
    environment: requireScenario().runtimeEnv,
    memberId: roomMemberId,
  });
  expect(gateAfter.allowed).toBe(true);
  expect(gateAfter.remainingUsdMicros)
    .toBe(groupRoomLimitUsdMicros - groupRoomSpentUsdMicros + granted.usageCreditBalanceUsdMicros);
  assertHostedStripeListenerAlive();
  return { customerId: fixture.customerId, roomMemberId };
}

/**
 * The same refill with Stripe's push withheld, as on Dec 6. The purchase sits
 * payment_pending until the minute cron, past the grace, pulls Stripe's real
 * payment_intent.succeeded into the receipt the webhook would have written.
 */
async function proveMissedRefillWebhookRecoveredByStripeCron(room: GroupRefillRoom): Promise<void> {
  const before = await readHostedGroupSponsorshipForTest({
    environment: requireScenario().runtimeEnv,
    roomMemberId: room.roomMemberId,
  });
  const resumeStripeListener = requireScenario().harness.pauseStripeListenerForTest();
  try {
    await resolveHostedBillingUsageGateForTest({
      environment: requireScenario().runtimeEnv,
      memberId: room.roomMemberId,
    });
    const admitted = await readHostedGroupSponsorshipForTest({
      environment: requireScenario().runtimeEnv,
      roomMemberId: room.roomMemberId,
    });
    const refillId = requireNonEmpty(
      purchaseByOrdinal(admitted, 2)?.status === "created"
        ? purchaseByOrdinal(admitted, 2)?.id ?? null
        : null,
      "second admitted group refill",
    );

    const charged = await requestStripeCron();
    expect(charged.groupSponsorshipRefills).toMatchObject({ dispatched: 1 });
    expect(charged.usageCreditEventRecovery).toEqual({ checked: expect.any(Number), recoveredEventIds: [] });
    const payment = await requireSandbox().waitForUsageCreditPaymentTruth({
      customerId: room.customerId,
      label: "withheld group refill saved-card payment succeeded",
      purchaseId: refillId,
      ready: (truth) => truth.status === "succeeded" && truth.succeededEvents.length === 1,
    });
    const eventId = requireNonEmpty(payment.succeededEvents[0]?.id ?? null, "succeeded event");
    const eventCreatedAtMs = (payment.succeededEvents[0]?.created ?? 0) * 1_000;

    // The incident state: charged at Stripe, nothing granted, no receipt.
    const stranded = await readHostedGroupSponsorshipForTest({
      environment: requireScenario().runtimeEnv,
      roomMemberId: room.roomMemberId,
    });
    expect(purchaseByOrdinal(stranded, 2)?.status).toBe("payment_pending");
    expect(stranded.usageCreditBalanceUsdMicros).toBe(before.usageCreditBalanceUsdMicros);
    expect(await readHostedStripeEventReceiptsForTest({
      environment: requireScenario().runtimeEnv,
      eventIds: [eventId],
    })).toEqual([]);

    // Before the grace the cron leaves Stripe's push its chance.
    const early = await requestStripeCron();
    expect(early.usageCreditEventRecovery).toMatchObject({ recoveredEventIds: [] });

    const graceEndsAt = Math.max(
      eventCreatedAtMs,
      (purchaseByOrdinal(stranded, 2)?.createdAt.getTime() ?? 0),
    ) + missedWebhookGraceMs + 5_000;
    await delay(Math.max(0, graceEndsAt - Date.now()));
    const recovered = await requestStripeCron();
    expect(recovered.usageCreditEventRecovery).toMatchObject({ recoveredEventIds: [eventId] });

    const granted = await waitForHostedGroupSponsorshipForTest({
      environment: requireScenario().runtimeEnv,
      label: "withheld group refill granted from the pulled event",
      ready: (sponsorship) => purchaseByOrdinal(sponsorship, 2)?.status === "fulfilled",
      roomMemberId: room.roomMemberId,
    });
    expect(granted.usageCreditBalanceUsdMicros)
      .toBe(before.usageCreditBalanceUsdMicros + usageCreditGrantUsdMicros);
    expect(granted.authorizationStatus).toBe("active");
    const [receipt] = await expectOneSettledReceipt(payment);
    expect(receipt.receivedAt.getTime() - receipt.stripeCreatedAt.getTime())
      .toBeGreaterThanOrEqual(missedWebhookGraceMs);
    await expectOperatorEmailsForEvent(eventId, [
      /^Murph Stripe webhook missed — payment_intent\.succeeded$/u,
      /^Murph payment received/u,
    ]);

    // A later cron finds nothing left to pull.
    const settled = await requestStripeCron();
    expect(settled.usageCreditEventRecovery).toMatchObject({ recoveredEventIds: [] });
  } finally {
    resumeStripeListener();
  }
}

/**
 * One receipt per Stripe event, settled. After the grant, production wakes
 * the room's runtime through Temporal, which this lane runs disabled, so the
 * receipt may stay retryable on that wake alone; any other error fails here.
 */
async function expectOneSettledReceipt(
  payment: HostedStripeUsageCreditPaymentTruth,
): Promise<Awaited<ReturnType<typeof readHostedStripeEventReceiptsForTest>>> {
  const receipts = await waitForValue({
    label: "settled payment_intent.succeeded receipt",
    read: () => readHostedStripeEventReceiptsForTest({
      environment: requireScenario().runtimeEnv,
      eventIds: payment.succeededEvents.map((event) => event.id),
    }),
    ready: (rows) => rows.length === 1
      && (rows[0]?.status === "completed" || rows[0]?.status === "failed"),
  });
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toMatchObject({ type: "payment_intent.succeeded" });
  if (receipts[0]?.status !== "completed") {
    expect(receipts[0]).toMatchObject({
      lastErrorCode: "HOSTED_STRIPE_RUNTIME_RECHECK_PENDING",
      status: "failed",
    });
  }
  return receipts;
}

/** Each expected operator email about this Stripe event was sent exactly once. */
async function expectOperatorEmailsForEvent(
  eventId: string,
  expectedSubjects: readonly RegExp[],
): Promise<void> {
  const readSubjects = async () => (resendStub?.acceptedRequests ?? [])
    .map((request) => JSON.parse(request.body) as { subject: string; text: string })
    .filter((email) => email.text.includes(`Stripe event id: ${eventId}`))
    .map((email) => email.subject);
  const subjects = await waitForValue({
    label: `operator emails for ${eventId}`,
    read: readSubjects,
    ready: (value) => expectedSubjects.every((pattern) =>
      value.some((subject) => pattern.test(subject))
    ),
  });
  for (const pattern of expectedSubjects) {
    expect(subjects.filter((subject) => pattern.test(subject)), String(pattern))
      .toHaveLength(1);
  }
}

async function requestStripeCron(): Promise<{
  groupSponsorshipRefills: unknown;
  usageCreditEventRecovery: unknown;
}> {
  const response = await fetch(
    `${requireScenario().harness.webBaseUrl}/api/internal/hosted-onboarding/stripe/cron`,
    { headers: { authorization: `Bearer ${stripeCronSecret}` } },
  );
  const body = await response.json() as {
    groupSponsorshipRefills: unknown;
    usageCreditEventRecovery: unknown;
  };
  expect(response.status).toBe(200);
  return body;
}

function purchaseByOrdinal(
  sponsorship: HostedGroupSponsorshipForTest,
  chargeOrdinal: number,
): HostedGroupSponsorshipForTest["purchases"][number] | undefined {
  return sponsorship.purchases.find((purchase) => purchase.chargeOrdinal === chargeOrdinal);
}

async function waitForValue<T>(input: {
  label: string;
  read: () => Promise<T>;
  ready: (value: T) => boolean;
  timeoutMs?: number;
}): Promise<T> {
  const deadline = Date.now() + (input.timeoutMs ?? 60_000);
  let value = await input.read();
  while (!input.ready(value) && Date.now() < deadline) {
    await delay(500);
    value = await input.read();
  }
  if (!input.ready(value)) {
    throw new Error(`Timed out waiting for ${input.label}; last read: ${JSON.stringify(value)}.`);
  }
  return value;
}

async function createMember(
  label: string,
  billingStatus: "canceled" | "not_started" = "not_started",
  verifiedPhoneNumber?: string,
): Promise<{
  memberId: string;
  session: HostedAppSessionForTest;
}> {
  const memberId = `member_hsb_${runToken}_${label}`;

  const verifiedEmail = `${label}.${runToken}@example.invalid`;
  await seedHostedBillingMemberForTest({
    billingStatus,
    environment: requireScenario().runtimeEnv,
    memberId,
    previouslyActivated: billingStatus === "canceled",

    verifiedEmail,
    verifiedPhoneNumber,
  });
  await seedHostedLaunchConsentForTest({
    environment: requireScenario().runtimeEnv,
    memberId,
  });
  const session = await requireScenario().issueHostedAppSession({
    memberId,

  });
  return { memberId, session };
}

async function bindDirectFixture(
  memberId: string,
  fixture: HostedStripeSubscriptionFixture,
  phase: "paid",
  planCode: "launch_edge_monthly" | "launch_monthly",
  billingStatus: "active" | "paused" = "active",
): Promise<void> {
  const truth = await requireSandbox().readSubscriptionTruth(fixture.subscriptionId);
  await seedHostedBillingMemberForTest({
    billingRef: buildBillingRefSeed({
      fixture,
      phase,
      planCode,
      truth,
    }),
    billingStatus,
    environment: requireScenario().runtimeEnv,
    memberId,
    previouslyActivated: true,
  });
}

function buildBillingRefSeed(input: {
  fixture: HostedStripeSubscriptionFixture;
  phase: "paid";
  planCode: "launch_edge_monthly" | "launch_monthly";
  truth: HostedStripeSubscriptionTruth;
}): HostedBillingRefSeedForTest {
  return {
    currentBillingPhase: input.phase,
    currentBillingPlanCode: input.planCode,
    currentCheckoutOffer: "standard" as const,
    currentPeriodEnd: input.truth.currentPeriodEnd,
    currentPeriodStart: input.truth.currentPeriodStart,
    currentTrialEndsAt: input.truth.trialEndsAt,
    currentTrialStartedAt: input.truth.trialStartedAt,
    pulseTrialRedeemedAt: null,
    stripeCustomerId: input.fixture.customerId,
    stripeSubscriptionId: input.fixture.subscriptionId,
  };
}

async function waitForPaidMemberProjection(
  memberId: string,
  planCode: "launch_edge_monthly" | "launch_monthly",
): Promise<HostedBillingProjectionForTest> {
  return waitForHostedBillingProjectionForTest({
    environment: requireScenario().runtimeEnv,
    label: `paid ${planCode} local projection`,
    memberId,
    ready: (projection) =>
      projection.billingStatus === "active"
      && projection.currentBillingPhase === "paid"
      && projection.currentBillingPlanCode === planCode,
  });
}

async function waitForPaidEdgeTruthAndProjection(
  memberId: string,
  subscriptionId: string,
): Promise<void> {
  await requireSandbox().waitForSubscriptionTruth({
    label: "Stripe Edge subscription after Portal confirmation",
    ready: (truth) =>
      truth.status === "active"
      && truth.latestInvoicePaid
      && truth.priceIds.includes(requireSandbox().priceIds.edge)
      && !truth.priceIds.includes(requireSandbox().priceIds.pulse),
    subscriptionId,
  });
  await waitForPaidMemberProjection(memberId, "launch_edge_monthly");
}

async function createActor(
  session: HostedAppSessionForTest,
): Promise<HostedBillingBrowserActor> {
  const actor = await requireDriver().createActor(session);
  actors.add(actor);
  return actor;
}

async function closeActor(actor: HostedBillingBrowserActor): Promise<void> {
  if (!actors.delete(actor)) {
    return;
  }
  await actor.close();
}

function assertHostedStripeListenerAlive(): void {
  requireScenario().harness.assertStripeListenerAlive();
}

function requireStripeObjectId(value: unknown, label: string): string {
  if (typeof value === "string" && value.trim()) {
    return value;
  }
  if (value && typeof value === "object") {
    const id = Reflect.get(value, "id");
    if (typeof id === "string" && id.trim()) {
      return id;
    }
  }
  throw new Error(`Stripe Checkout did not return a ${label}.`);
}

function requireNonEmpty(value: string | null, label: string): string {
  if (!value?.trim()) {
    throw new Error(`${label} was not available.`);
  }
  return value;
}

function requireDriver(): HostedBillingBrowserDriver {
  if (!browserDriver) {
    throw new Error("Hosted billing browser driver is unavailable.");
  }
  return browserDriver;
}

function requireSandbox(): HostedStripeBillingSandbox {
  if (!sandbox) {
    throw new Error("Hosted Stripe billing sandbox is unavailable.");
  }
  return sandbox;
}

function requireScenario(): HostedLocalFullStackScenario {
  if (!scenario) {
    throw new Error("Hosted-local billing scenario is unavailable.");
  }
  return scenario;
}

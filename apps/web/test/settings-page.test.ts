import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { HostedBillingStatus } from "@prisma/client";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const MAX_PORTAL_CONFIGURATION_ENV =
  "HOSTED_ONBOARDING_STRIPE_PLAN_CHANGE_PORTAL_CONFIGURATION_ID_LAUNCH_MAX_MONTHLY";
const originalMaxPortalConfiguration =
  process.env[MAX_PORTAL_CONFIGURATION_ENV];

const VOICE_TEST_MESSAGE =
  "just picked a new voice for you! send me a voice memo so I can hear it";

const mocks = vi.hoisted(() => ({
  countHostedFamilySponsoredMembers: vi.fn(),
  readHostedMemberAccountHint: vi.fn(),
  getHostedAccountDeletionPageSession: vi.fn(),
  getHostedPageAuthSnapshot: vi.fn(),

  isHostedBillingPlanSelectionAvailable: vi.fn(),
  getPrisma: vi.fn(),
  CustomizeMurphSettings: vi.fn((props: {
    assistant?: unknown;
    murphPhoneNumber?: string | null;
    openVoiceLink?: boolean;
    voiceTestContactOption?: unknown;
  }) =>
    React.createElement(
      "div",
      null,
      `Customize murph settings ${String(props.murphPhoneNumber ?? "")}`,
    )),
  HostedLoginMethodSettings: vi.fn((props: {
    account: unknown;
    murphPhoneNumber?: string | null;
    openEmailLink?: boolean;
  }) =>
    React.createElement(
      "div",
      null,
      `Hosted account settings ${String(props.murphPhoneNumber ?? "")}`,
    )),
  resolveMurphContactOptions: vi.fn((_input?: {
    contactChannels?: {
      email?: boolean;
      telegram?: boolean;
      text?: boolean;
    } | null;
  }): { href: string; kind: string; label: string }[] => [{
    href: "sms:+15550100001",
    kind: "text",
    label: "Messages",
  }]),
  HostedAiUsageActivity: vi.fn(() =>
    React.createElement("div", null, "Hosted AI usage activity")
  ),
  HostedAssistantModelSettings: vi.fn((props: {
    canUpgradeToEdge: boolean;
    configurationAvailable: boolean;
    initialDormantSolPreference: boolean;
    initialModel: string;
    solAvailable: boolean;
  }) =>
    React.createElement(
      "div",
      null,
      `Hosted assistant model ${props.initialModel} ${String(props.solAvailable)}`,
    )),
  HostedBillingSettings: vi.fn((props: {
    authenticated: boolean;
    canStartFamily?: boolean;
    canSwitchToGroup?: boolean;
    canUpgradeToPulse?: boolean;
    canUpgradeToEdge?: boolean;
    currentBillingPhase?: unknown;
    currentBillingPlanCode?: unknown;
    familyBillingOwner?: boolean;
    familyDraftRecovery?:
      | {
          checkoutAttemptId: string | null;
          groupId: string;
          state: "abandonable" | "checkout_starting";
        }
      | { state: "not_abandonable" | "recovery_required" }
      | null;
    familyInviteReturnPath?: string | null;
    familyRecurringUpgradeAvailable?: boolean;
    familyState?: "none" | "owner" | "sponsored";
    groupPaymentMethodSaved?: boolean;
    payerMemberId?: string | null;
    planChangePending?: boolean;
    showGroupPlan?: boolean;
    usageActivityDetail?: React.ReactNode;
    usageRecoveryInitialOpen?: boolean;
    usageStatus?: unknown;
    usageTopUpActivePurchase?: unknown;
    usageTopUpCheckoutUrl?: string;
    usageTopUpInitialOpen?: boolean;
    usageTopUpOffers?: readonly unknown[];
    usageTopUpPurchaseReturn?: unknown;
    usageTopUpScope?: "family" | "personal";
    usageTopUpTargetLabel?: string;
  }) =>
    React.createElement(
      "div",
      null,
      `Hosted billing settings ${String(props.authenticated)} ${String(props.canUpgradeToEdge ?? false)} ${String(props.currentBillingPlanCode ?? "")}`,
      props.usageActivityDetail,
    )),
  HostedDataPrivacySettings: vi.fn((props: {
    authenticated: boolean;
    authorizationEnabled?: boolean;
  }) =>
    React.createElement("div", null, `Hosted data privacy settings ${String(props.authenticated)}`)),
  HostedHealthDataConsentSettings: vi.fn((props: {
    authenticated: boolean;
    initialStatus: unknown;
  }) =>
    React.createElement("div", null, `Hosted health data consent ${String(props.authenticated)}`)),
  HostedFamilySettings: vi.fn((props: {
    usageRecoveryAvailable?: boolean;
    usageRecoveryInitialOpen?: boolean;
  }) => React.createElement(
    "div",
    null,
    `Hosted family settings ${String(props.usageRecoveryInitialOpen ?? false)}`,
  )),
  HostedPasskeySettings: vi.fn((props: {
    authenticated: boolean;
    secureApprovalStatus: { status: string };
  }) =>
    React.createElement(
      "div",
      null,
      `Hosted passkey settings ${String(props.authenticated)} ${props.secureApprovalStatus.status}`,
    )),

  routerRefresh: vi.fn(),
  readHostedFamilyAccessForMember: vi.fn(),
  readHostedFamilyDraftRecoveryStateForOwner: vi.fn(),
  readHostedFamilyOwnerSnapshotForMember: vi.fn(),
  prisma: {
    $transaction: vi.fn(),
    hostedCodexAuthConnection: {
      findUnique: vi.fn(async () => null),
    },
    hostedGroupMember: {
      findFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
    },
  },
  readHostedAccountSettingsPageSnapshot: vi.fn(),
  readHostedConsentStatus: vi.fn(),
  readHostedActiveUsageCreditPurchaseForPayer: vi.fn(),
  readHostedAiUsageActivity: vi.fn(),
  readHostedPersonalAiUsageStatus: vi.fn(),
  readHostedConfiguredUsageCreditOfferCodes: vi.fn(),
  readHostedPersonalUsageCreditOfferCodes: vi.fn(),
  readHostedUsageCreditPurchaseTargetForPayer: vi.fn(),
  readHostedSecureApprovalStatus: vi.fn(),
  readApprovalPasskeyState: vi.fn(),

}));

vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/sensitive-actions/passkey-store", () => ({ readApprovalPasskeyState: mocks.readApprovalPasskeyState }));

const redirectMock = vi.hoisted(() => vi.fn((path: string) => {
  throw new Error(`NEXT_REDIRECT:${path}`);
}));

vi.mock("next/navigation", () => ({
  redirect: redirectMock,
  useRouter: () => ({
    refresh: mocks.routerRefresh,
  }),
}));

vi.mock("@/src/lib/hosted-onboarding/app-session", () => ({
  getHostedAccountDeletionPageSession: mocks.getHostedAccountDeletionPageSession,
}));

vi.mock("@/src/lib/hosted-onboarding/page-auth", () => ({
  getHostedPageAuthSnapshot: mocks.getHostedPageAuthSnapshot,
  getHostedDashboardPageAuthSnapshot: () => { throw new Error("Settings must not require paid dashboard access"); },
}));

vi.mock("@/src/lib/prisma", () => ({
  getPrisma: mocks.getPrisma,
}));

vi.mock("@/src/lib/hosted-onboarding/hosted-member-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/src/lib/hosted-onboarding/hosted-member-store")>(),
  readHostedMemberAccountHint: mocks.readHostedMemberAccountHint,
}));

vi.mock("@/src/lib/hosted-execution/usage-activity", () => ({
  readHostedAiUsageActivity: mocks.readHostedAiUsageActivity,
}));

vi.mock("@/src/lib/hosted-execution/usage-status", () => ({
  readHostedPersonalAiUsageStatus: mocks.readHostedPersonalAiUsageStatus,
}));

vi.mock("@/src/lib/hosted-onboarding/usage-credit-purchase-service", () => ({
  readHostedActiveUsageCreditPurchaseForPayer:
    mocks.readHostedActiveUsageCreditPurchaseForPayer,
  readHostedUsageCreditPurchaseTargetForPayer:
    mocks.readHostedUsageCreditPurchaseTargetForPayer,
}));

vi.mock("@/src/lib/hosted-onboarding/account-settings-snapshot", () => ({
  readHostedAccountSettingsPageSnapshot:
    mocks.readHostedAccountSettingsPageSnapshot,

}));

vi.mock("@/src/lib/legal/consent", async () => {
  const actual = await vi.importActual<typeof import("@/src/lib/legal/consent")>(
    "@/src/lib/legal/consent",
  );
  return {
    ...actual,
    readHostedConsentStatus: mocks.readHostedConsentStatus,
  };
});


vi.mock("@/src/lib/hosted-onboarding/runtime", () => ({
  isHostedBillingPlanSelectionAvailable:
    mocks.isHostedBillingPlanSelectionAvailable,
}));

vi.mock("@/src/lib/hosted-onboarding/personal-usage-credit-eligibility", () => ({
  readHostedConfiguredUsageCreditOfferCodes:
    mocks.readHostedConfiguredUsageCreditOfferCodes,
  readHostedPersonalUsageCreditOfferCodes:
    mocks.readHostedPersonalUsageCreditOfferCodes,
}));

vi.mock("@/src/components/hosted-onboarding/phone-country-code-provider", () => ({
  PhoneCountryCodeProvider(input: { children: React.ReactNode }) {
    return React.createElement(
      "div",
      {
        "data-phone-country-code": "CA",
      },
      input.children,
    );
  },
}));


vi.mock("@/src/components/settings/hosted-ai-usage-activity", () => ({
  HostedAiUsageActivity: mocks.HostedAiUsageActivity,
}));

vi.mock("@/src/components/settings/hosted-billing-settings", () => ({
  HostedBillingSettings: mocks.HostedBillingSettings,
}));

vi.mock("@/src/components/settings/hosted-login-method-settings", () => ({
  HostedLoginMethodSettings: mocks.HostedLoginMethodSettings,
}));

vi.mock("@/src/components/settings/customize-murph-settings", () => ({
  CustomizeMurphSettings: mocks.CustomizeMurphSettings,
}));

vi.mock("@/src/lib/murph-contact-routing", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/src/lib/murph-contact-routing")>(),
  resolveMurphContactOptions: mocks.resolveMurphContactOptions,
}));

vi.mock("@/src/components/settings/hosted-assistant-model-settings", () => ({
  HostedAssistantModelSettings: mocks.HostedAssistantModelSettings,
}));

vi.mock("@/src/components/settings/hosted-data-privacy-settings", () => ({
  HostedDataPrivacySettings: mocks.HostedDataPrivacySettings,
}));

vi.mock("@/src/components/settings/hosted-health-data-consent-settings", () => ({
  HostedHealthDataConsentSettings: mocks.HostedHealthDataConsentSettings,
}));

vi.mock("@/src/components/settings/hosted-family-settings", () => ({
  HostedFamilySettings: mocks.HostedFamilySettings,
}));

vi.mock("@/src/components/settings/hosted-passkey-settings", () => ({
  HostedPasskeySettings: mocks.HostedPasskeySettings,
}));

vi.mock("@/src/lib/hosted-onboarding/family-plan", () => ({
  countHostedFamilySponsoredMembers: mocks.countHostedFamilySponsoredMembers,
  isHostedFamilyBillingPortalManageable: (billingStatus: string) =>
    ["active", "incomplete", "past_due", "paused", "unpaid"].includes(
      billingStatus,
    ),
  readHostedFamilyAccessForMember: mocks.readHostedFamilyAccessForMember,
  readHostedFamilyDraftRecoveryStateForOwner:
    mocks.readHostedFamilyDraftRecoveryStateForOwner,
  readHostedFamilyOwnerSnapshotForMember: mocks.readHostedFamilyOwnerSnapshotForMember,
}));

vi.mock("@/src/lib/sensitive-actions/secure-approval-status", () => ({
  readHostedSecureApprovalStatus: mocks.readHostedSecureApprovalStatus,
}));

const EMPTY_ACCOUNT_SETTINGS = {
  email: {
    address: null,
    verifiedAt: null,
  },
  phone: {
    number: null,
    verifiedAt: null,
  },
  referralIdentityKey: "member_123",
  telegram: {
    telegramUserId: null,
  },
};

function mockSettingsPageSnapshot(input: {
  account?: unknown;
  billingRef?: unknown;
  routing?: unknown;
} = {}): void {
  mocks.readHostedAccountSettingsPageSnapshot.mockResolvedValue({
    account: input.account ?? EMPTY_ACCOUNT_SETTINGS,
    billingRef: input.billingRef ?? null,
    routing: input.routing ?? null,
  });
}

const GRANTED_HEALTH_DATA_CONSENT_STATUS = {
  documents: [],
  generatedAt: "2026-07-30T12:00:00.000Z",
  launchGranted: true,
  launchScopes: [],
  ok: true,
  schema: "murph.hosted-consent-status.v1",
  scopes: [{
    grant: {
      scope: "launch.health-data",
      status: "granted",
    },
    scope: "launch.health-data",
  }],
};

afterEach(() => {
  if (originalMaxPortalConfiguration === undefined) {
    delete process.env[MAX_PORTAL_CONFIGURATION_ENV];
  } else {
    process.env[MAX_PORTAL_CONFIGURATION_ENV] = originalMaxPortalConfiguration;
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env[MAX_PORTAL_CONFIGURATION_ENV];
  mocks.isHostedBillingPlanSelectionAvailable.mockResolvedValue(true);
  mockSettingsPageSnapshot();
  mocks.readHostedFamilyAccessForMember.mockResolvedValue(null);
  mocks.readHostedMemberAccountHint.mockResolvedValue(null);
  mocks.countHostedFamilySponsoredMembers.mockResolvedValue(0);
  mocks.readHostedFamilyDraftRecoveryStateForOwner.mockResolvedValue(null);
  mocks.readHostedFamilyOwnerSnapshotForMember.mockResolvedValue(null);
  mocks.readHostedConsentStatus.mockResolvedValue(
    GRANTED_HEALTH_DATA_CONSENT_STATUS,
  );
  mocks.readHostedActiveUsageCreditPurchaseForPayer.mockResolvedValue(null);
  mocks.readHostedConfiguredUsageCreditOfferCodes.mockReturnValue([
    "usage_5_usd",
    "usage_10_usd",
    "usage_25_usd",
  ]);
  mocks.readHostedPersonalUsageCreditOfferCodes.mockResolvedValue([]);
  mocks.readHostedAiUsageActivity.mockResolvedValue({
    credits: [],
    missions: [],
    missionsEnabled: false,
    referralIdentityKey: "member_123",
  });
  mocks.readHostedUsageCreditPurchaseTargetForPayer.mockResolvedValue({
    beneficiaryMemberId: "member_123",
    kind: "personal",
  });
  mocks.readHostedPersonalAiUsageStatus.mockResolvedValue({
    generatedAt: "2026-07-10T12:00:00.000Z",
    reason: "hosted_access_inactive",
    recommendedAction: null,
    status: "unavailable",
  });
  mocks.readHostedSecureApprovalStatus.mockResolvedValue({ status: "unavailable" });
  mocks.prisma.hostedGroupMember.findFirst.mockResolvedValue(null);
});

test("SettingsPage metadata uses the shared preview image", async () => {
  const { metadata } = await import("../app/(dashboard)/settings/page");

  assert.equal(metadata.title, "Settings — Murph");
  assert.equal(metadata.description, "Manage your Murph account settings.");
  assert.deepEqual(metadata.openGraph?.images, [
    {
      alt: "Health is hard. Don’t do it alone.",
      height: 630,
      type: "image/png",
      url: "/opengraph-image",
      width: 1200,
    },
  ]);
  assert.deepEqual(metadata.twitter?.images, [
    {
      alt: "Health is hard. Don’t do it alone.",
      height: 630,
      type: "image/png",
      url: "/opengraph-image",
      width: 1200,
    },
  ]);
});

test("SettingsPage suppresses plan actions while a completed update awaits webhook projection", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    session: {

    },
  });
  mockSettingsPageSnapshot({
    billingRef: {
      currentBillingPhase: "paid",
      currentBillingPlanCode: "launch_monthly",
      currentCheckoutOffer: "standard",
      memberId: "member_123",
      stripeCustomerId: "cus_123",
      stripeSubscriptionId: "sub_123",
    },
  });

  const { default: SettingsPage } = await import(
    "../app/(dashboard)/settings/page"
  );
  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({
      planUpdate: "launch_edge_monthly",
    }),
  }));

  assert.match(markup, /Activating Edge/);
  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      canUpgradeToEdge: true,
      currentBillingPlanCode: "launch_monthly",
      planChangePending: true,
    }),
    undefined,
  );
  expect(mocks.HostedAssistantModelSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      canUpgradeToEdge: false,
    }),
    undefined,
  );
});

test("SettingsPage completes a return only from an active paid exact projection", async () => {
  process.env[MAX_PORTAL_CONFIGURATION_ENV] = "bpc_max_test";
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: HostedBillingStatus.active,
      id: "member_123",
      suspendedAt: null,
    },
    session: { },
  });
  mockSettingsPageSnapshot({
    billingRef: {
      currentBillingPhase: "paid",
      currentBillingPlanCode: "launch_edge_monthly",
      currentCheckoutOffer: "standard",
      memberId: "member_123",
      stripeCustomerId: "cus_123",
      stripeSubscriptionId: "sub_123",
    },
  });

  const { default: SettingsPage } = await import(
    "../app/(dashboard)/settings/page"
  );
  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ planUpdate: "launch_edge_monthly" }),
  }));

  assert.match(markup, /Edge is active/);
  assert.doesNotMatch(markup, /Activating Edge/);
  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({ planChangePending: false }),
    undefined,
  );
  expect(mocks.readHostedPersonalAiUsageStatus).toHaveBeenCalledWith({
    memberId: "member_123",
    prisma: mocks.prisma,
    publicBaseUrl: null,
  });
});

test("SettingsPage keeps an inactive same-plan return in recoverable pending state", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: HostedBillingStatus.past_due,
      id: "member_123",
      suspendedAt: null,
    },
    session: { },
  });
  mockSettingsPageSnapshot({
    billingRef: {
      currentBillingPhase: "paid",
      currentBillingPlanCode: "launch_edge_monthly",
      currentCheckoutOffer: "standard",
      memberId: "member_123",
      stripeCustomerId: "cus_123",
      stripeSubscriptionId: "sub_123",
    },
  });

  const { default: SettingsPage } = await import(
    "../app/(dashboard)/settings/page"
  );
  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ planUpdate: "launch_edge_monthly" }),
  }));

  assert.match(markup, /Activating Edge/);
  assert.doesNotMatch(markup, /Edge is active/);
  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({ planChangePending: true }),
    undefined,
  );
});

test("SettingsPage suppresses a personal plan return for a sponsored member", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: HostedBillingStatus.active,
      id: "member_123",
      suspendedAt: null,
    },
    session: { },
  });
  mocks.readHostedFamilyAccessForMember.mockResolvedValue({ groupId: "family_123" });
  mockSettingsPageSnapshot({
    billingRef: {
      currentBillingPhase: "paid",
      currentBillingPlanCode: "launch_edge_monthly",
      currentCheckoutOffer: "standard",
      memberId: "member_123",
      stripeCustomerId: "cus_personal",
      stripeSubscriptionId: "sub_personal",
    },
  });

  const { default: SettingsPage } = await import(
    "../app/(dashboard)/settings/page"
  );
  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ planUpdate: "launch_edge_monthly" }),
  }));

  assert.doesNotMatch(markup, /Activating Edge|Edge is active/);
  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      familyState: "sponsored",
      planChangePending: false,
    }),
    undefined,
  );
});

test("a suspended owner can reopen deletion without enabling export", async () => {
  const { hostedOnboardingError } = await import("@/src/lib/hosted-onboarding/errors");
  mocks.getHostedPageAuthSnapshot.mockRejectedValueOnce(hostedOnboardingError({
    code: "HOSTED_MEMBER_SUSPENDED", httpStatus: 403, message: "Suspended.",
  }));
  mocks.getHostedAccountDeletionPageSession.mockResolvedValueOnce({ member: { id: "member_123", suspendedAt: new Date() } });
  mocks.readHostedMemberAccountHint.mockResolvedValueOnce("*** 0731");
  const { default: Page } = await import("../app/settings/data-privacy/page");
  renderToStaticMarkup(await Page());
  expect(mocks.getHostedAccountDeletionPageSession).toHaveBeenCalledOnce();
  expect(mocks.HostedDataPrivacySettings).toHaveBeenCalledWith({
    accountHint: "*** 0731", authenticated: true, authorizationEnabled: false, familyCovered: 0,
  }, undefined);
});

test("data privacy passes the signed-in account to the deletion controls", async () => {
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: { billingStatus: "active", id: "member_123", suspendedAt: null },
    session: {},
  });
  mocks.readHostedMemberAccountHint.mockResolvedValueOnce("*** 0731");
  mocks.countHostedFamilySponsoredMembers.mockResolvedValueOnce(2);
  const { default: Page } = await import("../app/settings/data-privacy/page");
  renderToStaticMarkup(await Page());
  expect(mocks.readHostedMemberAccountHint).toHaveBeenCalledWith(expect.objectContaining({ memberId: "member_123" }));
  expect(mocks.countHostedFamilySponsoredMembers).toHaveBeenCalledWith(
    expect.objectContaining({ ownerMemberId: "member_123" }),
  );
  expect(mocks.HostedDataPrivacySettings).toHaveBeenCalledWith({
    accountHint: "*** 0731", authenticated: true, authorizationEnabled: true, familyCovered: 2,
  }, undefined);
});

test.each(["active", "checkout"])(
  "SettingsDataPrivacyPage exposes the existing deletion owner for a %s member",
  async (stage) => {


    try {
      mocks.getHostedPageAuthSnapshot.mockResolvedValue({
        authenticated: true,
        authenticatedMember: {
          billingStatus: stage === "active" ? "active" : "not_started",
          id: "member_123",
          suspendedAt: null,
        },
        session: {

        },
      });

      const { default: SettingsDataPrivacyPage } =
        await import("../app/settings/data-privacy/page");

      const markup = renderToStaticMarkup(await SettingsDataPrivacyPage());

      assert.match(markup, /Data &amp; privacy/);
      assert.match(markup, /Hosted data privacy settings true/);
      assert.match(markup, /without an active subscription or health-data consent/);
      expect(mocks.readHostedConsentStatus).not.toHaveBeenCalled();
      expect(mocks.readHostedAccountSettingsPageSnapshot).not.toHaveBeenCalled();
      expect(mocks.HostedDataPrivacySettings).toHaveBeenCalledWith({
        accountHint: null,
        authenticated: true,
        authorizationEnabled: true,
        familyCovered: 0,
      }, undefined);
    } finally {

    }
  },
);

test("SettingsDataPrivacyPage opens the auth-required data privacy handoff for signed-out users", async () => {
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: false,
    authenticatedMember: null,
    session: null,
  });

  const { default: SettingsDataPrivacyPage } =
    await import("../app/settings/data-privacy/page");

  const markup = renderToStaticMarkup(await SettingsDataPrivacyPage());

  // Google Play links here: the steps, what is deleted and retention must stay.
  assert.match(markup, /Delete your Murph account/);
  assert.match(markup, /Choose Delete account and confirm\./);
  assert.match(markup, /What’s deleted/);
  assert.match(markup, /can’t be recalled/);
  assert.match(markup, /Health data, memories and chats: within 30 days, backups within 90/);
  assert.match(markup, /Account, device sync and messaging records: within 90 days/);
  assert.match(markup, /Support records up to 3 years/);
  assert.match(markup, /mailto:legal@justco\.build/);
  assert.match(markup, /href="\/legal\/privacy"/);
  // The sign-in action comes before the supporting details.
  assert.ok(markup.indexOf(">Log in<") < markup.indexOf("What’s deleted"));
});

test.each(["legacy", "passkey", "outage"])("Data privacy preserves deletion without an eager factor read (%s)", async (state) => {

  try {
    mocks.getHostedPageAuthSnapshot.mockResolvedValue({ authenticated: true, session: { member: { id: "synthetic-member" }, } });
    if (state === "outage") mocks.readApprovalPasskeyState.mockRejectedValueOnce(new Error("storage unavailable"));
    else mocks.readApprovalPasskeyState.mockResolvedValueOnce({ credentials: state === "passkey" ? [{ id: "synthetic" }] : [] });
    const { default: Page } = await import("../app/settings/data-privacy/page");
    expect(renderToStaticMarkup(await Page())).toContain("Hosted data privacy settings true");

    expect(mocks.readHostedSecureApprovalStatus).not.toHaveBeenCalled();
  } finally {

  }
});

test("SettingsPage offers sign-in without reading member settings", async () => {
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: false,
    authenticatedMember: null,
    session: null,
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  const markup = renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));
  expect(markup).toContain("Continue to Settings");
  expect(markup).toContain("health data consent");
  expect(markup).toContain("Send verification code");
  expect(redirectMock).not.toHaveBeenCalled();

  expect(mocks.getPrisma).not.toHaveBeenCalled();
  expect(mocks.readHostedAccountSettingsPageSnapshot).not.toHaveBeenCalled();
  expect(mocks.readHostedFamilyAccessForMember).not.toHaveBeenCalled();
  expect(mocks.readHostedFamilyOwnerSnapshotForMember).not.toHaveBeenCalled();
  expect(mocks.readHostedActiveUsageCreditPurchaseForPayer).not.toHaveBeenCalled();
  expect(mocks.readHostedAiUsageActivity).not.toHaveBeenCalled();
  expect(mocks.readHostedPersonalAiUsageStatus).not.toHaveBeenCalled();
  expect(mocks.readHostedPersonalUsageCreditOfferCodes).not.toHaveBeenCalled();
  expect(mocks.readHostedSecureApprovalStatus).not.toHaveBeenCalled();

});


test("SettingsPage keeps the signed-out usage recovery handoff in Settings", async () => {
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: false,
    authenticatedMember: null,
    session: null,
  });

  const { default: SettingsPage } = await import(
    "../app/(dashboard)/settings/page"
  );
  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ usageRecovery: "true" }),
  }));

  assert.match(markup, /Continue in Settings/);
  assert.match(markup, /Sign in to review the recovery options available for your account\./);
  expect(redirectMock).not.toHaveBeenCalled();
  expect(mocks.getPrisma).not.toHaveBeenCalled();
  expect(mocks.readHostedAccountSettingsPageSnapshot).not.toHaveBeenCalled();
});

test("SettingsPage keeps the exact signed-out Family recovery handoff in Settings", async () => {
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: false,
    authenticatedMember: null,
    session: null,
  });

  const { default: SettingsPage } = await import(
    "../app/(dashboard)/settings/page"
  );
  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ familyRecovery: "true" }),
  }));

  assert.match(markup, /Continue to Family Settings/);
  assert.match(markup, /Sign in to continue to Family Settings\./);
  expect(redirectMock).not.toHaveBeenCalled();
  expect(mocks.getPrisma).not.toHaveBeenCalled();
});

test("SettingsPage keeps the reason for an add usage link when signed out", async () => {
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: false,
    authenticatedMember: null,
    session: null,
  });

  const { default: SettingsPage } = await import(
    "../app/(dashboard)/settings/page"
  );
  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ addUsage: "true" }),
  }));

  assert.match(markup, /Sign in to add usage\./);
  // Nothing is verified yet, so the page must not name an amount or a payment.
  assert.doesNotMatch(markup, /\$\d/);
  expect(redirectMock).not.toHaveBeenCalled();
  expect(mocks.getPrisma).not.toHaveBeenCalled();
  expect(mocks.readHostedAccountSettingsPageSnapshot).not.toHaveBeenCalled();
});

test("SettingsPage rejects an augmented signed-out Family recovery handoff", async () => {
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: false,
    authenticatedMember: null,
    session: null,
  });

  const { default: SettingsPage } = await import(
    "../app/(dashboard)/settings/page"
  );
  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({
      familyRecovery: "true",
      usageRecovery: "true",
    }),
  }));
  expect(markup).toContain("Continue to Settings");
  expect(markup).not.toContain("One more step");
  expect(redirectMock).not.toHaveBeenCalled();
  expect(mocks.getPrisma).not.toHaveBeenCalled();
});

test("SettingsPage keeps a signed-out Core payment return recoverable", async () => {
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: false,
    authenticatedMember: null,
    session: null,
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({
      startGroup: "payment_method_saved",
    }),
  }));

  assert.match(markup, /One more step/);
  assert.doesNotMatch(markup, /Payment method saved/);
  assert.doesNotMatch(markup, /Core has not started/);
  expect(mocks.getPrisma).not.toHaveBeenCalled();
});

test("SettingsPage keeps an exact signed-out Family invite return recoverable", async () => {
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: false,
    authenticatedMember: null,
    session: null,
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({
      familyInviteReturn: "/family/accept/current_username_invite",
    }),
  }));

  assert.match(markup, /One more step/);
  assert.match(markup, /Sign in to verify and finish your billing update\./);
  expect(mocks.getPrisma).not.toHaveBeenCalled();
  expect(mocks.readHostedAccountSettingsPageSnapshot).not.toHaveBeenCalled();
  expect(mocks.readHostedFamilyOwnerSnapshotForMember).not.toHaveBeenCalled();
});

test.each([
  ["external", "https://example.test/family/accept/invite_123"],
  ["malformed", "/family/accept/invite 123"],
  ["repeated", ["/family/accept/invite_123", "/family/accept/invite_456"]],
])("SettingsPage rejects a signed-out %s Family invite return", async (_label, familyInviteReturn) => {
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: false,
    authenticatedMember: null,
    session: null,
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ familyInviteReturn }),
  }));
  expect(markup).toContain("Continue to Settings");
  expect(markup).not.toContain("One more step");
  expect(redirectMock).not.toHaveBeenCalled();
  expect(mocks.getPrisma).not.toHaveBeenCalled();
});

test("SettingsPage keeps a signed-out usage-credit return recoverable", async () => {
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: false,
    authenticatedMember: null,
    session: null,
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({
      usageCheckout: "success",
      usagePurchase: "hucp_abcdefghijklmnop",
    }),
  }));

  assert.match(markup, /One more step/);
  assert.match(markup, /Sign in to verify and finish your billing update\./);
  expect(mocks.getPrisma).not.toHaveBeenCalled();
});

test.each([
  "launch_edge_monthly",
  "launch_monthly",
  "canceled",
])("SettingsPage keeps a signed-out plan-change return recoverable: %s", async (planUpdate) => {
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: false,
    authenticatedMember: null,
    session: null,
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");
  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ planUpdate }),
  }));

  assert.match(markup, /One more step/);
  assert.match(markup, /Sign in to verify and finish your billing update\./);
  assert.doesNotMatch(markup, /Activating|is active|still syncing/);
  expect(mocks.getPrisma).not.toHaveBeenCalled();
  expect(mocks.readHostedAccountSettingsPageSnapshot).not.toHaveBeenCalled();
});

test.each([
  ["unsupported", "launch_group_monthly"],
  ["malformed", "edge"],
  ["repeated", ["launch_edge_monthly", "canceled"]],
])("SettingsPage rejects a signed-out %s plan-change return", async (_label, planUpdate) => {
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: false,
    authenticatedMember: null,
    session: null,
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ planUpdate }),
  }));
  expect(markup).toContain("Continue to Settings");
  expect(markup).not.toContain("One more step");
  expect(redirectMock).not.toHaveBeenCalled();
  expect(mocks.getPrisma).not.toHaveBeenCalled();
});

test("SettingsPage strips an authenticated plan-change cancellation return", async () => {
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: HostedBillingStatus.active,
      id: "member_123",
      suspendedAt: null,
    },
    session: {  sessionId: "hws_session_123" },
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  await expect(SettingsPage({
    searchParams: Promise.resolve({ planUpdate: "canceled" }),
  })).rejects.toThrow("NEXT_REDIRECT:/settings#subscription");
  expect(mocks.getPrisma).not.toHaveBeenCalled();
});


test("SettingsPage reads the app session and persisted account settings into the settings tree", async () => {


  mocks.readHostedPersonalUsageCreditOfferCodes.mockResolvedValue([
    "usage_5_usd",
    "usage_10_usd",
    "usage_25_usd",
  ]);
  mocks.prisma.hostedGroupMember.findFirst.mockResolvedValue({
    id: "group_member_123",
  });
  mocks.isHostedBillingPlanSelectionAvailable.mockResolvedValue(false);
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [
      {
        address: "verified@example.com",
        latest_verified_at: 1741194420,
        type: "email",
      },
    ],
    session: {

    },
  });
  const accountSnapshot = {
    assistant: {
      configurationAvailable: true,
      dormantSolPreference: false,
      model: "gpt-6.2-sol",
      solAvailable: true,
    },
    email: {
      address: "verified@example.com",
      verifiedAt: "2025-03-27T08:30:00.000Z",
    },
    phone: {
      number: "+15550100002",
      verifiedAt: "2025-03-27T08:00:00.000Z",
    },
    referralIdentityKey: "member_123",
    telegram: {
      telegramUserId: "456",
    },
  };
  mockSettingsPageSnapshot({
    account: accountSnapshot,
    billingRef: {
      currentBillingPhase: "paid",
      currentBillingPlanCode: "launch_monthly",
      currentCheckoutOffer: "standard",
      memberId: "member_123",
      stripeCustomerId: "cus_123",
      stripeSubscriptionId: "sub_123",
    },
    routing: {
      linqChatId: null,
      linqRecipientPhone: "+15550100001",
      memberId: "member_123",
      pendingLinqChatId: null,
      pendingLinqRecipientPhone: null,
      telegramThreadId: null,
      telegramUserId: null,
      telegramUserLookupKey: null,
    },
  });
  mocks.readHostedSecureApprovalStatus.mockResolvedValue({ status: "configured" });
  const usageStatus = {
    accessKind: "paid",
    forecast: null,
    generatedAt: "2026-07-10T12:00:00.000Z",
    periodEnd: "2026-08-01T00:00:00.000Z",
    periodKind: "monthly",
    periodStart: "2026-07-01T00:00:00.000Z",
    planCode: "launch_monthly",
    planName: "Pulse",
    recommendedAction: null,
    remainingPercent: 68,
    status: "active",
    usedPercent: 32,
  } as const;
  mocks.readHostedPersonalAiUsageStatus.mockResolvedValue(usageStatus);
  const usageActivity = {
    credits: [
      {
        addedLabel: "$10.00",
        dateLabel: "Jul 24, 2026",
        id: "credit_1",
        sourceLabel: "Purchased by you",
      },
    ],
    missions: [
      {
        destinationLabel: "the group",
        id: "mission_1",
        requirementsLabel: "Start a fresh group and get people talking.",
        rewardLabel: "About 14 more days of Murph usage",
        selectedLabel: "Jul 27, 2026",
        status: "in_progress",
        statusLabel: "In progress",
        timingLabel: "Ends Aug 3, 2026",
        title: "Start a group conversation",
      },
    ],
    missionsEnabled: true,
    referralIdentityKey: "member_123",
  } as const;
  mocks.readHostedAiUsageActivity.mockResolvedValue(usageActivity);

  try {
    const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

    const markup = renderToStaticMarkup(await SettingsPage({
      searchParams: Promise.resolve({
        addEmail: "true",
        addUsage: "true",
        usageCheckout: "success",
        usagePurchase: "hucp_abcdefghijklmnop",
        voice: "true",
      }),
    }));

    assert.match(markup, /Hosted billing settings/);
    assert.match(markup, /Hosted AI usage activity/);
    assert.match(markup, /Hosted assistant model gpt-6\.2-sol true/);
    assert.match(markup, /Hosted account settings \+15550100001/);
    assert.match(markup, /Manage wearables/);
    assert.match(markup, /href="\/connect"/);
    assert.match(markup, /Hosted passkey settings true configured/);
    assert.match(markup, /Hosted data privacy settings/);
    assert.match(markup, /<h1[^>]*>Your account<\/h1>/);
    assert.match(markup, /Plan, AI usage, model, connected accounts, and data privacy\./);
    assert.match(markup, /id="subscription"/);
    assert.match(markup, /id="ai-usage"/);
    assert.match(markup, /<h2[^>]*>AI usage<\/h2>/);
    assert.ok(markup.indexOf("Hosted billing settings") < markup.indexOf("id=\"ai-usage\""));
    assert.ok(markup.indexOf("id=\"ai-usage\"") < markup.indexOf("Hosted assistant model"));
    assert.doesNotMatch(markup, /ChatGPT/);
    assert.doesNotMatch(markup, /Data sources/);
    for (const removedCopy of [
      ["vault", "sync"].join(" "),
      ["Sync", "local", "vault"].join(" "),
      ["Local", "to-hosted import"].join("-"),
    ]) {
      assert.equal(markup.includes(removedCopy), false);
    }
    expect(mocks.getHostedPageAuthSnapshot).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.hostedCodexAuthConnection.findUnique).not.toHaveBeenCalled();
    expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(expect.objectContaining({
      authenticated: true,
      canStartFamily: true,
      canUpgradeToEdge: true,
      currentBillingPhase: "paid",
      currentBillingPlanCode: "launch_monthly",
      payerMemberId: "member_123",
      showGroupPlan: false,
      usageStatus,
      usageTopUpActivePurchase: null,
      usageTopUpInitialOpen: true,
      usageTopUpOffers: [
        {
          amountLabel: "$5",
          offerCode: "usage_5_usd",
        },
        {
          amountLabel: "$10",
          offerCode: "usage_10_usd",
        },
        {
          amountLabel: "$25",
          offerCode: "usage_25_usd",
        },
      ],
      usageTopUpPurchaseReturn: {
        kind: "success",
        purchaseId: "hucp_abcdefghijklmnop",
      },
    }), undefined);
    expect(mocks.HostedAssistantModelSettings).toHaveBeenCalledWith({
      canUpgradeToEdge: true,
      configurationAvailable: true,
      expectedCurrentPlanCode: "launch_monthly",
      initialDormantSolPreference: false,
      initialModel: "gpt-6.2-sol",
      solAvailable: true,
    }, undefined);
    expect(mocks.readHostedAccountSettingsPageSnapshot).toHaveBeenCalledWith({
      memberId: "member_123",
      prisma: mocks.prisma,
    });
    expect(mocks.readHostedConsentStatus).toHaveBeenCalledWith({
      memberId: "member_123",
      prisma: mocks.prisma,
    });
    expect(mocks.prisma.$transaction).not.toHaveBeenCalled();
    expect(mocks.readHostedPersonalAiUsageStatus).toHaveBeenCalledWith({
      memberId: "member_123",
      prisma: mocks.prisma,
      publicBaseUrl: null,
    });
    expect(mocks.isHostedBillingPlanSelectionAvailable).toHaveBeenCalledTimes(1);
    expect(mocks.isHostedBillingPlanSelectionAvailable).toHaveBeenCalledWith({
      billingPlanCode: "launch_group_monthly",
    });
    expect(mocks.readHostedAiUsageActivity).toHaveBeenCalledWith({
      memberId: "member_123",
      prisma: mocks.prisma,
    });
    expect(mocks.readHostedPersonalUsageCreditOfferCodes).toHaveBeenCalledWith({
      memberId: "member_123",
      prisma: mocks.prisma,
    });
    expect(mocks.readHostedActiveUsageCreditPurchaseForPayer).toHaveBeenCalledWith({
      serverApprovedPayableTargets: [{
        beneficiaryMemberId: "member_123",
        kind: "personal",
      }],
      payerMemberId: "member_123",
      prisma: mocks.prisma,
    });
    expect(mocks.readHostedSecureApprovalStatus).toHaveBeenCalledWith({
      memberId: "member_123",
      prisma: mocks.prisma,

    });


    expect(mocks.HostedLoginMethodSettings).toHaveBeenCalledWith(expect.objectContaining({
      account: accountSnapshot,
      murphPhoneNumber: "+15550100001",
      openEmailLink: true,
    }), undefined);
    expect(mocks.CustomizeMurphSettings).toHaveBeenCalledWith(expect.objectContaining({
      murphPhoneNumber: "+15550100001",
      openVoiceLink: true,
      voiceTestContactOption: {
        href: `sms:+15550100001?body=${encodeURIComponent(VOICE_TEST_MESSAGE)}`,
        kind: "text",
        label: "Messages",
      },
    }), undefined);
    expect(mocks.resolveMurphContactOptions).toHaveBeenCalledTimes(1);
    expect(mocks.resolveMurphContactOptions).toHaveBeenCalledWith({
      contactChannels: {
        email: false,
        telegram: true,
        text: true,
      },
      murphEmailAddress: null,
      murphPhoneNumber: "+15550100001",
      preferredKind: "text",
      userEmailAddress: "verified@example.com",
    });
    expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(expect.objectContaining({
      usageAddedContactOption: {
        href: "sms:+15550100001",
        kind: "text",
        label: "Messages",
      },
    }), undefined);
    expect(mocks.HostedAiUsageActivity).toHaveBeenCalledWith({
      activity: usageActivity,
      missionContactOption: {
        href: "sms:+15550100001?body=Hey%20Murph%2C%20what%20referral%20options%20can%20I%20choose%20from%3F",
        kind: "text",
        label: "Messages",
      },
    }, undefined);
    expect(mocks.HostedBillingSettings.mock.calls.at(-1)?.[0]).not.toHaveProperty(
      "usageTopUpContactOptions",
    );
    expect(mocks.HostedPasskeySettings).toHaveBeenCalledWith(expect.objectContaining({
      authenticated: true,
      secureApprovalStatus: { status: "configured" },
    }), undefined);

    expect(mocks.HostedDataPrivacySettings).toHaveBeenCalledWith(expect.objectContaining({
      authenticated: true,
    }), undefined);
    expect(mocks.HostedHealthDataConsentSettings).toHaveBeenCalledWith({
      authenticated: true,
      initialStatus: GRANTED_HEALTH_DATA_CONSENT_STATUS,
    }, undefined);

    mocks.HostedDataPrivacySettings.mockClear();
    mocks.HostedHealthDataConsentSettings.mockClear();
    mocks.readHostedConsentStatus.mockRejectedValueOnce(new Error("consent read unavailable"));
    renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));

    expect(mocks.HostedHealthDataConsentSettings).toHaveBeenCalledWith({
      authenticated: true,
      initialStatus: null,
    }, undefined);
    expect(mocks.HostedDataPrivacySettings).toHaveBeenCalledWith({
      authenticated: true,
      authorizationEnabled: true,
    }, undefined);


    mocks.HostedDataPrivacySettings.mockClear();
    renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));

    expect(mocks.HostedDataPrivacySettings).toHaveBeenCalledWith({
      authenticated: true,
      authorizationEnabled: true,
    }, undefined);
  } finally {

  }
});

test("SettingsPage rejects repeated or malformed usage top-up query state", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({
      addUsage: ["true", "true"],
      usageCheckout: "success",
      usagePurchase: "hucp_not-valid",
    }),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageTopUpInitialOpen: false,
      usageTopUpPurchaseReturn: null,
    }),
    undefined,
  );
});

test("SettingsPage keeps an exact purchase return ahead of generic usage recovery", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: { },
  });
  mocks.readHostedPersonalAiUsageStatus.mockResolvedValue({
    accessKind: "paid",
    forecast: null,
    generatedAt: "2026-08-18T12:00:00.000Z",
    periodEnd: "2026-09-01T00:00:00.000Z",
    periodKind: "monthly",
    periodStart: "2026-08-01T00:00:00.000Z",
    planCode: "launch_monthly",
    planName: "Pulse",
    recommendedAction: null,
    remainingPercent: 0,
    status: "exhausted",
    usedPercent: 100,
  });
  mocks.readHostedUsageCreditPurchaseTargetForPayer.mockResolvedValue({
    beneficiaryMemberId: "member_123",
    kind: "personal",
  });

  const { default: SettingsPage } = await import(
    "../app/(dashboard)/settings/page"
  );
  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({
      usageCheckout: "success",
      usagePurchase: "hucp_abcdefghijklmnop",
    }),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageRecoveryInitialOpen: false,
      usageTopUpInitialOpen: false,
      usageTopUpPurchaseReturn: {
        kind: "success",
        purchaseId: "hucp_abcdefghijklmnop",
      },
    }),
    undefined,
  );
});

test("SettingsPage resolves an eligible Family owner recovery from authenticated state", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: { },
  });
  mocks.readHostedFamilyOwnerSnapshotForMember.mockResolvedValue({
    billingActive: true,
    billingStatus: "active",
    displayName: null,
    groupId: "hbag_abcdefghijklmnop",
    invites: [],
    members: [{
      isOwner: true,
      joinedAt: new Date("2026-07-01T12:00:00.000Z"),
      label: null,
      memberId: "member_123",
      pendingPlanCode: null,
      planCode: "pulse",
      role: "owner",
      status: "active",
    }],
    ownerMemberId: "member_123",
    plans: {},
    seats: {},
    suspendedAt: null,
  });
  const exhaustedUsageStatus = {
    accessKind: "family_sponsored",
    forecast: null,
    generatedAt: "2026-08-18T12:00:00.000Z",
    periodEnd: "2026-09-01T00:00:00.000Z",
    periodKind: "monthly",
    periodStart: "2026-08-01T00:00:00.000Z",
    planCode: "launch_monthly",
    planName: "Family",
    recommendedAction: null,
    remainingPercent: 0,
    status: "exhausted",
    usedPercent: 100,
  } as const;
  mocks.readHostedPersonalAiUsageStatus.mockResolvedValue(exhaustedUsageStatus);

  const { default: SettingsPage } = await import(
    "../app/(dashboard)/settings/page"
  );
  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ usageRecovery: "true" }),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      familyRecurringUpgradeAvailable: true,
      familyState: "owner",
      usageRecoveryInitialOpen: true,
      usageStatus: exhaustedUsageStatus,
    }),
    undefined,
  );
  expect(mocks.HostedFamilySettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageRecoveryAvailable: true,
      usageRecoveryInitialOpen: true,
    }),
    undefined,
  );

  vi.clearAllMocks();
  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({}),
  }));

  const ordinaryExhaustedFamilyProps =
    mocks.HostedFamilySettings.mock.calls.at(-1)?.[0];
  expect(ordinaryExhaustedFamilyProps).toEqual(
    expect.objectContaining({ usageRecoveryAvailable: true }),
  );
  expect(ordinaryExhaustedFamilyProps).not.toHaveProperty(
    "usageRecoveryInitialOpen",
  );

  vi.clearAllMocks();
  mocks.readHostedPersonalAiUsageStatus.mockResolvedValue({
    ...exhaustedUsageStatus,
    remainingPercent: 64,
    status: "active",
    usedPercent: 36,
  });
  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ usageRecovery: "true" }),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      familyState: "owner",
      usageRecoveryInitialOpen: false,
    }),
    undefined,
  );
  expect(
    mocks.HostedFamilySettings.mock.calls.at(-1)?.[0],
  ).toEqual(expect.objectContaining({ usageRecoveryAvailable: false }));
  expect(
    mocks.HostedFamilySettings.mock.calls.at(-1)?.[0],
  ).not.toHaveProperty("usageRecoveryInitialOpen");

  vi.clearAllMocks();
  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ familyRecovery: "true" }),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      familyState: "owner",
      usageRecoveryInitialOpen: false,
    }),
    undefined,
  );
  const familySettingsProps = mocks.HostedFamilySettings.mock.calls.at(-1)?.[0];
  expect(familySettingsProps).toEqual(
    expect.objectContaining({ usageRecoveryAvailable: false }),
  );
  expect(familySettingsProps).not.toHaveProperty("usageRecoveryInitialOpen");
});

test("SettingsPage surfaces and opens the authenticated active Family owner's own usage picker", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });
  const ownerMember = {
    isOwner: true,
    joinedAt: new Date("2026-07-01T12:00:00.000Z"),
    label: "Account owner",
    memberId: "member_123",
    pendingPlanCode: null,
    planCode: "launch_monthly",
    role: "owner",
    status: "active",
  };
  mocks.readHostedFamilyOwnerSnapshotForMember.mockResolvedValue({
    billingActive: true,
    billingStatus: "active",
    displayName: null,
    groupId: "hbag_abcdefghijklmnop",
    invites: [],
    members: [ownerMember],
    ownerMemberId: "member_123",
    plans: {},
    seats: {},
    suspendedAt: null,
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");
  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({}),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageTopUpInitialOpen: false,
      usageTopUpOffers: expect.arrayContaining([
        expect.objectContaining({ amountLabel: "$5" }),
      ]),
      usageTopUpScope: "family",
      usageTopUpTargetLabel: "you",
    }),
    undefined,
  );

  mocks.HostedBillingSettings.mockClear();
  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ addUsage: "family" }),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageTopUpActivePurchase: null,
      usageTopUpCheckoutUrl:
        "/api/settings/billing/family/members/member_123/usage-credit/checkout",
      usageTopUpInitialOpen: true,
      usageTopUpOffers: [
        {
          amountLabel: "$5",
          offerCode: "usage_5_usd",
        },
        {
          amountLabel: "$10",
          offerCode: "usage_10_usd",
        },
        {
          amountLabel: "$25",
          offerCode: "usage_25_usd",
        },
      ],
      usageTopUpPurchaseReturn: null,
      usageTopUpScope: "family",
      usageTopUpTargetLabel: "you",
    }),
    undefined,
  );

  mocks.HostedBillingSettings.mockClear();
  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ addUsage: "true" }),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageTopUpCheckoutUrl:
        "/api/settings/billing/family/members/member_123/usage-credit/checkout",
      usageTopUpInitialOpen: true,
      usageTopUpScope: "family",
      usageTopUpTargetLabel: "you",
    }),
    undefined,
  );
});

test.each([
  {
    beneficiaryMemberId: "member_123",
    checkoutKind: "success",
    label: "successful owner-seat return",
    ownerSurfaceOwnsReturn: true,
  },
  {
    beneficiaryMemberId: "member_123",
    checkoutKind: "cancel",
    label: "canceled owner-seat return",
    ownerSurfaceOwnsReturn: true,
  },
  {
    beneficiaryMemberId: "member_family",
    checkoutKind: "success",
    label: "successful active-member return",
    ownerSurfaceOwnsReturn: false,
  },
  {
    beneficiaryMemberId: "member_family",
    checkoutKind: "cancel",
    label: "canceled active-member return",
    ownerSurfaceOwnsReturn: false,
  },
  {
    beneficiaryMemberId: "member_former",
    checkoutKind: "success",
    label: "successful former-member return",
    ownerSurfaceOwnsReturn: false,
  },
  {
    beneficiaryMemberId: "member_former",
    checkoutKind: "cancel",
    label: "canceled former-member return",
    ownerSurfaceOwnsReturn: false,
  },
] as const)(
  "SettingsPage gives one exact Family surface the $label",
  async ({
    beneficiaryMemberId,
    checkoutKind,
    ownerSurfaceOwnsReturn,
  }) => {
    mocks.getPrisma.mockReturnValue(mocks.prisma);

    mocks.getHostedPageAuthSnapshot.mockResolvedValue({
      authenticated: true,
      authenticatedMember: {
        billingStatus: "active",
        id: "member_123",
        suspendedAt: null,
      },
      linkedAccounts: [],
      session: {

      },
    });
    const familyOwner = {
      billingActive: true,
      billingStatus: "active",
      displayName: null,
      groupId: "hbag_abcdefghijklmnop",
      invites: [],
      members: [
        {
          isOwner: true,
          label: null,
          memberId: "member_123",
          status: "active",
        },
        {
          isOwner: false,
          label: "Alex",
          memberId: "member_family",
          status: "active",
        },
      ],
      ownerMemberId: "member_123",
      plans: {},
      seats: {},
      suspendedAt: null,
    };
    mocks.readHostedFamilyOwnerSnapshotForMember.mockResolvedValue(familyOwner);
    mocks.readHostedActiveUsageCreditPurchaseForPayer.mockResolvedValue(null);
    mocks.readHostedUsageCreditPurchaseTargetForPayer.mockResolvedValue({
      beneficiaryMemberId,
      familyGroupId: familyOwner.groupId,
      kind: "family",
    });

    const { default: SettingsPage } = await import(
      "../app/(dashboard)/settings/page"
    );
    renderToStaticMarkup(await SettingsPage({
      searchParams: Promise.resolve({
        usageCheckout: checkoutKind,
        usageFamily: familyOwner.groupId,
        usageMember: beneficiaryMemberId,
        usagePurchase: "hucp_abcdefghijklmnop",
      }),
    }));
    const expectedReturn = {
      kind: checkoutKind,
      purchaseId: "hucp_abcdefghijklmnop",
    };

    expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        usageTopUpPurchaseReturn: ownerSurfaceOwnsReturn
          ? expectedReturn
          : null,
        usageTopUpScope: "family",
        usageTopUpTargetLabel: "you",
      }),
      undefined,
    );
    expect(mocks.HostedFamilySettings).toHaveBeenCalledWith(
      expect.objectContaining({
        usageTopUpPurchaseReturn: ownerSurfaceOwnsReturn
          ? null
          : expectedReturn,
        usageTopUpReturnMemberId: ownerSurfaceOwnsReturn
          ? null
          : beneficiaryMemberId,
      }),
      undefined,
    );
  },
);

test("SettingsPage keeps a delayed owner return separate from a newer member purchase", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });
  const familyOwner = {
    billingActive: true,
    billingStatus: "active",
    displayName: null,
    groupId: "hbag_abcdefghijklmnop",
    invites: [],
    members: [
      {
        isOwner: true,
        label: null,
        memberId: "member_123",
        status: "active",
      },
      {
        isOwner: false,
        label: "Family member",
        memberId: "member_family",
        status: "active",
      },
    ],
    ownerMemberId: "member_123",
    plans: {},
    seats: {},
    suspendedAt: null,
  };
  mocks.readHostedFamilyOwnerSnapshotForMember.mockResolvedValue(familyOwner);
  const newerMemberPurchase = {
    offerCode: "usage_10_usd",
    purchaseId: "hucp_memberactive0000",
    retryAllowed: true,
    status: "checkout_open",
    target: {
      beneficiaryMemberId: "member_family",
      familyGroupId: familyOwner.groupId,
      kind: "family",
    },
    url: "https://checkout.stripe.test/newer-member",
  } as const;
  mocks.readHostedActiveUsageCreditPurchaseForPayer.mockResolvedValue(
    newerMemberPurchase,
  );
  mocks.readHostedUsageCreditPurchaseTargetForPayer.mockResolvedValue({
    beneficiaryMemberId: "member_123",
    familyGroupId: familyOwner.groupId,
    kind: "family",
  });

  const { default: SettingsPage } = await import(
    "../app/(dashboard)/settings/page"
  );
  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({
      usageCheckout: "success",
      usageFamily: familyOwner.groupId,
      usageMember: "member_123",
      usagePurchase: "hucp_ownerreturn00000",
    }),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageTopUpActivePurchase: null,
      usageTopUpPurchaseReturn: {
        kind: "success",
        purchaseId: "hucp_ownerreturn00000",
      },
      usageTopUpScope: "family",
      usageTopUpTargetLabel: "you",
    }),
    undefined,
  );
  expect(mocks.HostedFamilySettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageTopUpActiveMemberId: "member_family",
      usageTopUpActivePurchase: newerMemberPurchase,
      usageTopUpPurchaseReturn: null,
      usageTopUpReturnMemberId: null,
    }),
    undefined,
  );
});

test.each(["success", "cancel"] as const)(
  "SettingsPage preserves an exact personal $1 return after the payer becomes a Family owner",
  async (checkoutKind) => {
    mocks.getPrisma.mockReturnValue(mocks.prisma);

    mocks.getHostedPageAuthSnapshot.mockResolvedValue({
      authenticated: true,
      authenticatedMember: {
        billingStatus: "active",
        id: "member_123",
        suspendedAt: null,
      },
      linkedAccounts: [],
      session: {

      },
    });
    mocks.readHostedFamilyOwnerSnapshotForMember.mockResolvedValue({
      billingActive: true,
      billingStatus: "active",
      displayName: null,
      groupId: "hbag_abcdefghijklmnop",
      invites: [],
      members: [
        {
          isOwner: true,
          label: "Account owner",
          memberId: "member_123",
          status: "active",
        },
      ],
      ownerMemberId: "member_123",
      plans: {},
      seats: {},
      suspendedAt: null,
    });
    mocks.readHostedUsageCreditPurchaseTargetForPayer.mockResolvedValue({
      beneficiaryMemberId: "member_123",
      kind: "personal",
    });
    const activePurchase = {
      offerCode: "usage_5_usd",
      purchaseId: "hucp_abcdefghijklmnop",
      retryAllowed: true,
      status: "checkout_open",
      target: {
        beneficiaryMemberId: "member_123",
        kind: "personal",
      },
      url: "https://checkout.stripe.test/session",
    } as const;
    mocks.readHostedActiveUsageCreditPurchaseForPayer.mockResolvedValue(
      activePurchase,
    );

    const { default: SettingsPage } = await import(
      "../app/(dashboard)/settings/page"
    );
    renderToStaticMarkup(await SettingsPage({
      searchParams: Promise.resolve({
        usageCheckout: checkoutKind,
        usagePurchase: "hucp_abcdefghijklmnop",
      }),
    }));

    expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        usageTopUpActivePurchase: null,
        usageTopUpCheckoutUrl: undefined,
        usageTopUpPurchaseReturn: {
          kind: checkoutKind,
          purchaseId: "hucp_abcdefghijklmnop",
        },
        usageTopUpScope: "personal",
        usageTopUpTargetLabel: undefined,
      }),
      undefined,
    );
    expect(mocks.HostedFamilySettings).toHaveBeenCalledWith(
      expect.objectContaining({
        usageTopUpPurchaseReturn: null,
        usageTopUpReturnMemberId: null,
      }),
      undefined,
    );
  },
);

test.each([
  {
    addUsage: ["family", "family"],
    label: "repeated selector",
    member: {
      isOwner: true,
      memberId: "member_123",
      status: "active",
    },
  },
  {
    addUsage: "family",
    label: "non-owner row",
    member: {
      isOwner: false,
      memberId: "member_123",
      status: "active",
    },
  },
  {
    addUsage: "family",
    label: "inactive owner row",
    member: {
      isOwner: true,
      memberId: "member_123",
      status: "inactive",
    },
  },
])("SettingsPage ignores a $label for the Family owner picker", async ({
  addUsage,
  member,
}) => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });
  mocks.readHostedFamilyOwnerSnapshotForMember.mockResolvedValue({
    billingActive: true,
    billingStatus: "active",
    displayName: null,
    groupId: "hbag_abcdefghijklmnop",
    invites: [],
    members: [member],
    ownerMemberId: "member_123",
    plans: {},
    seats: {},
    suspendedAt: null,
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");
  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ addUsage }),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({ usageTopUpInitialOpen: false }),
    undefined,
  );
});

test("SettingsPage keeps a frozen active purchase visible when current offers are unavailable", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "past_due",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });
  mocks.readHostedPersonalUsageCreditOfferCodes.mockResolvedValue([]);
  const activePurchase = {
    offerCode: "usage_10_usd",
    purchaseId: "hucp_abcdefghijklmnop",
    retryAllowed: false,
    status: "checkout_open",
    target: {
      beneficiaryMemberId: "member_123",
      kind: "personal",
    },
    url: "https://checkout.stripe.test/session",
  } as const;
  mocks.readHostedActiveUsageCreditPurchaseForPayer.mockResolvedValue(
    activePurchase,
  );

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");
  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({}),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageTopUpActivePurchase: activePurchase,
      usageTopUpOffers: [],
    }),
    undefined,
  );
});

test("SettingsPage keeps a frozen personal purchase recoverable after Family activation", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });
  mocks.readHostedFamilyOwnerSnapshotForMember.mockResolvedValue({
    billingActive: true,
    billingStatus: "active",
    displayName: null,
    groupId: "hbag_abcdefghijklmnop",
    invites: [],
    members: [
      {
        isOwner: true,
        label: null,
        memberId: "member_123",
        status: "active",
      },
    ],
    ownerMemberId: "member_123",
    plans: {},
    seats: {},
    suspendedAt: null,
  });
  const activePurchase = {
    offerCode: "usage_10_usd",
    purchaseId: "hucp_abcdefghijklmnop",
    retryAllowed: true,
    status: "checkout_open",
    target: {
      beneficiaryMemberId: "member_123",
      kind: "personal",
    },
    url: "https://checkout.stripe.test/session",
  } as const;
  mocks.readHostedActiveUsageCreditPurchaseForPayer.mockResolvedValue(
    activePurchase,
  );

  const { default: SettingsPage } = await import(
    "../app/(dashboard)/settings/page"
  );
  renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageTopUpActivePurchase: activePurchase,
      usageTopUpCheckoutUrl: undefined,
      usageTopUpOffers: [],
      usageTopUpPurchaseReturn: null,
      usageTopUpScope: "personal",
      usageTopUpTargetLabel: undefined,
    }),
    undefined,
  );
});

test("SettingsPage opens a sponsored member's frozen purchase before usage recovery", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });
  mocks.readHostedFamilyAccessForMember.mockResolvedValue({
    groupId: "hbag_abcdefghijklmnop",
  });
  mocks.readHostedPersonalAiUsageStatus.mockResolvedValue({
    accessKind: "family_sponsored",
    forecast: null,
    generatedAt: "2026-08-18T12:00:00.000Z",
    periodEnd: "2026-09-01T00:00:00.000Z",
    periodKind: "monthly",
    periodStart: "2026-08-01T00:00:00.000Z",
    planCode: "launch_monthly",
    planName: "Family",
    recommendedAction: null,
    remainingPercent: 0,
    status: "exhausted",
    usedPercent: 100,
  });
  const activePurchase = {
    cancelAllowed: true,
    offerCode: "usage_10_usd",
    purchaseId: "hucp_abcdefghijklmnop",
    retryAllowed: true,
    status: "checkout_open",
    target: {
      beneficiaryMemberId: "member_123",
      kind: "personal",
    },
    url: "https://checkout.stripe.test/session",
  } as const;
  mocks.readHostedActiveUsageCreditPurchaseForPayer.mockResolvedValue(
    activePurchase,
  );

  const { default: SettingsPage } = await import(
    "../app/(dashboard)/settings/page"
  );
  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({ usageRecovery: "true" }),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      familyState: "sponsored",
      usageRecoveryInitialOpen: false,
      usageTopUpActivePurchase: activePurchase,
      usageTopUpInitialOpen: true,
      usageTopUpPurchaseReturn: null,
    }),
    undefined,
  );
});

test.each([
  {
    label: "hosted-group",
    target: {
      beneficiaryMemberId: "member_group",
      groupJoinCode: "group_join_code_1234",
      kind: "group" as const,
    },
  },
  {
    label: "another Family group",
    target: {
      beneficiaryMemberId: "member_family",
      familyGroupId: "hbag_otherfamilygroup",
      kind: "family" as const,
    },
  },
])("SettingsPage keeps a $label purchase available for status and cancellation", async ({ target }) => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    session: {

    },
  });
  const familyOwner = {
    billingActive: true,
    billingStatus: "active",
    displayName: null,
    groupId: "hbag_currentfamilygrp",
    invites: [],
    members: [{ label: null, memberId: "member_123" }],
    ownerMemberId: "member_123",
    plans: {},
    seats: {},
    suspendedAt: null,
  };
  mocks.readHostedFamilyOwnerSnapshotForMember.mockResolvedValue(familyOwner);
  const activePurchase = {
    offerCode: "usage_10_usd",
    purchaseId: "hucp_abcdefghijklmnop",
    retryAllowed: false,
    status: "checkout_open",
    target,
    url: "https://checkout.stripe.test/session",
  } as const;
  mocks.readHostedActiveUsageCreditPurchaseForPayer.mockResolvedValue(
    activePurchase,
  );

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");
  renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageTopUpActivePurchase: {
        ...activePurchase,
        retryAllowed: false,
        targetConflict: true,
        url: undefined,
      },
      usageTopUpOffers: [],
    }),
    undefined,
  );
  expect(mocks.HostedFamilySettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageTopUpActiveMemberId: null,
      usageTopUpActivePurchase: null,
      usageTopUpOffers: [],
    }),
    undefined,
  );
});

test("SettingsPage keeps a former Family purchase status-only despite duplicate roster labels", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    session: {

    },
  });
  const familyOwner = {
    billingActive: true,
    billingStatus: "active",
    displayName: null,
    groupId: "hbag_abcdefghijklmnop",
    invites: [],
    members: [
      {
        isOwner: true,
        label: null,
        memberId: "member_123",
        status: "active",
      },
      {
        isOwner: false,
        label: "Alex",
        memberId: "member_current_a",
        status: "active",
      },
      {
        isOwner: false,
        label: "Alex",
        memberId: "member_current_b",
        status: "active",
      },
    ],
    ownerMemberId: "member_123",
    plans: {},
    seats: {},
    suspendedAt: null,
  };
  mocks.readHostedFamilyOwnerSnapshotForMember.mockResolvedValue(familyOwner);
  const activePurchase = {
    offerCode: "usage_25_usd",
    purchaseId: "hucp_abcdefghijklmnop",
    retryAllowed: false,
    status: "checkout_open",
    target: {
      beneficiaryMemberId: "member_family",
      familyGroupId: "hbag_abcdefghijklmnop",
      kind: "family",
    },
  } as const;
  mocks.readHostedActiveUsageCreditPurchaseForPayer.mockResolvedValue(activePurchase);
  mocks.readHostedUsageCreditPurchaseTargetForPayer.mockResolvedValue(
    activePurchase.target,
  );

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");
  const markup = renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({
      usageCheckout: "success",
      usageFamily: "hbag_abcdefghijklmnop",
      usageMember: "member_family",
      usagePurchase: "hucp_abcdefghijklmnop",
    }),
  }));
  assert.match(markup, /id="family"/);

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageTopUpActivePurchase: expect.objectContaining({
        purchaseId: "hucp_abcdefghijklmnop",
        retryAllowed: false,
        targetConflict: true,
      }),
      usageTopUpOffers: [],
      usageTopUpPurchaseReturn: null,
    }),
    undefined,
  );
  expect(mocks.HostedFamilySettings).toHaveBeenCalledWith({
    ownerSnapshot: familyOwner,
    payerMemberId: "member_123",
    usageRecoveryAvailable: false,
    usageTopUpActiveMemberId: "member_family",
    usageTopUpActivePurchase: activePurchase,
    usageTopUpOffers: [],
    usageTopUpPurchaseReturn: {
      kind: "success",
      purchaseId: "hucp_abcdefghijklmnop",
    },
    usageTopUpReturnMemberId: "member_family",
  }, undefined);
  expect(mocks.readHostedUsageCreditPurchaseTargetForPayer).toHaveBeenCalledWith({
    payerMemberId: "member_123",
    prisma: mocks.prisma,
    purchaseId: "hucp_abcdefghijklmnop",
  });
  expect(mocks.readHostedActiveUsageCreditPurchaseForPayer).toHaveBeenCalledWith({
    serverApprovedPayableTargets: [
      {
        beneficiaryMemberId: "member_123",
        kind: "personal",
      },
      {
        beneficiaryMemberId: "member_123",
        familyGroupId: "hbag_abcdefghijklmnop",
        kind: "family",
      },
      {
        beneficiaryMemberId: "member_current_a",
        familyGroupId: "hbag_abcdefghijklmnop",
        kind: "family",
      },
      {
        beneficiaryMemberId: "member_current_b",
        familyGroupId: "hbag_abcdefghijklmnop",
        kind: "family",
      },
    ],
    payerMemberId: "member_123",
    prisma: mocks.prisma,
  });
  expect(mocks.readHostedConfiguredUsageCreditOfferCodes).not.toHaveBeenCalled();
});

test.each([
  {
    billingStatus: HostedBillingStatus.canceled,
    label: "canceled",
    suspendedAt: null,
  },
  {
    billingStatus: HostedBillingStatus.paused,
    label: "paused",
    suspendedAt: null,
  },
  {
    billingStatus: HostedBillingStatus.unpaid,
    label: "unpaid",
    suspendedAt: null,
  },
  {
    billingStatus: HostedBillingStatus.past_due,
    label: "inactive",
    suspendedAt: null,
  },
  {
    billingStatus: HostedBillingStatus.active,
    label: "suspended",
    suspendedAt: new Date("2026-07-10T12:00:00.000Z"),
  },
])("SettingsPage preserves billing recovery but hides Edge upgrades for a $label paid Pulse member", async ({
  billingStatus,
  suspendedAt,
}) => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus,
      id: "member_123",
      suspendedAt,
    },
    linkedAccounts: [],
    session: {

    },
  });
  mockSettingsPageSnapshot({
    billingRef: {
      currentBillingPhase: "paid",
      currentBillingPlanCode: "launch_monthly",
      currentCheckoutOffer: "standard",
      memberId: "member_123",
      stripeCustomerId: "cus_123",
      stripeSubscriptionId: "sub_123",
      ...(billingStatus === HostedBillingStatus.canceled ? {
        scheduledBillingPlanCode: "launch_group_monthly",
        scheduledBillingEffectiveAt: new Date("2026-08-01T00:00:00.000Z"),
      } : {}),
    },
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({
      usageCheckout: "cancel",
      usagePurchase: "hucp_abcdefghijklmnop",
    }),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      canManageBilling: suspendedAt === null,
      scheduledBillingPlanCode: null,
      scheduledBillingEffectiveAt: null,
      canStartDirectPlan: billingStatus === HostedBillingStatus.canceled && suspendedAt === null,
      canUpgradeToEdge: false,
      usageTopUpOffers: [],
      usageTopUpPurchaseReturn: {
        kind: "cancel",
        purchaseId: "hucp_abcdefghijklmnop",
      },
    }),
    undefined,
  );
  expect(mocks.HostedAssistantModelSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      canUpgradeToEdge: false,
      configurationAvailable: false,
      initialDormantSolPreference: false,
    }),
    undefined,
  );
});

test("SettingsPage passes a pending Murph text line to account settings", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });
  const accountSnapshot = {
    email: {
      address: null,
      verifiedAt: null,
    },
    phone: {
      number: "+15550100002",
      verifiedAt: "2025-03-27T08:00:00.000Z",
    },
    referralIdentityKey: "member_123",
    telegram: {
      telegramUserId: null,
    },
  };
  mockSettingsPageSnapshot({
    account: accountSnapshot,
    routing: {
      linqChatId: null,
      linqRecipientPhone: null,
      memberId: "member_123",
      pendingLinqChatId: null,
      pendingLinqRecipientPhone: "+15550100003",
      telegramThreadId: null,
      telegramUserId: null,
      telegramUserLookupKey: null,
    },
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  const markup = renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));

  assert.match(markup, /Hosted account settings \+15550100003/);
  expect(mocks.HostedLoginMethodSettings).toHaveBeenCalledWith(expect.objectContaining({
    account: accountSnapshot,
    murphPhoneNumber: "+15550100003",
  }), undefined);
});

const TEXT_ROUTE = { href: "sms:+15550100001", kind: "text", label: "Messages" };
const TELEGRAM_ROUTE = { href: "https://t.me/murph_test_bot", kind: "telegram", label: "Telegram" };
const EMAIL_ROUTE = { href: "mailto:mail@mail.withmurph.ai", kind: "email", label: "Email" };

test.each([
  { messages: true, missions: true, name: "text", route: TEXT_ROUTE },
  { messages: true, missions: true, name: "Telegram", route: TELEGRAM_ROUTE },
  { messages: false, missions: true, name: "email only", route: EMAIL_ROUTE },
  { messages: false, missions: true, name: "no route", route: null },
  { messages: true, missions: false, name: "missions off", route: TEXT_ROUTE },
])("SettingsPage gives each surface the right link with $name", async ({
  messages,
  missions,
  route,
}) => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: { billingStatus: "active", id: "member_123", suspendedAt: null },
    linkedAccounts: [],
    session: {},
  });
  mockSettingsPageSnapshot({
    account: {
      email: { address: "member@example.com", verifiedAt: "2025-03-27T08:30:00.000Z" },
      phone: { number: null, verifiedAt: null },
      referralIdentityKey: "member_123",
      telegram: { telegramUserId: null },
    },
  });
  mocks.readHostedAiUsageActivity.mockResolvedValue({
    credits: [],
    missions: [],
    missionsEnabled: missions,
    referralIdentityKey: "member_123",
  });
  mocks.resolveMurphContactOptions.mockReturnValue(route ? [route] : []);

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));

  // The purchase handoff takes the plain route, with no message in it.
  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({ usageAddedContactOption: route }),
    undefined,
  );
  const voiceOption = (
    mocks.CustomizeMurphSettings.mock.calls.at(-1)?.[0] as {
      voiceTestContactOption?: { href: string } | null;
    }
  ).voiceTestContactOption;
  if (messages) {
    expect(decodeURIComponent(voiceOption?.href ?? "")).toContain(VOICE_TEST_MESSAGE);
  } else {
    expect(voiceOption).toBeNull();
  }
  if (messages && missions) {
    expect(mocks.HostedAiUsageActivity).toHaveBeenCalled();
  } else {
    expect(mocks.HostedAiUsageActivity).not.toHaveBeenCalled();
  }
});

test("SettingsPage omits an empty email-only invitation but preserves activity history", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });
  mockSettingsPageSnapshot({
    account: {
      email: {
        address: "member@example.com",
        verifiedAt: "2025-03-27T08:30:00.000Z",
      },
      phone: {
        number: null,
        verifiedAt: null,
      },
      referralIdentityKey: "member_123",
      telegram: {
        telegramUserId: null,
      },
    },
  });
  mocks.readHostedAiUsageActivity.mockResolvedValue({
    credits: [],
    missions: [],
    missionsEnabled: true,
    referralIdentityKey: "member_123",
  });
  mocks.resolveMurphContactOptions.mockImplementation((input) =>
    input?.contactChannels?.email === true
      ? [{
          href: "mailto:mail@mail.withmurph.ai?body=test",
          kind: "email",
          label: "Email",
        }]
      : []
  );

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));

  expect(mocks.CustomizeMurphSettings).toHaveBeenCalledWith(expect.objectContaining({
    voiceTestContactOption: null,
  }), undefined);
  expect(mocks.HostedAiUsageActivity).not.toHaveBeenCalled();
  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageActivityDetail: null,
    }),
    undefined,
  );
  expect(mocks.resolveMurphContactOptions).toHaveBeenLastCalledWith(
    expect.objectContaining({
      contactChannels: {
        email: false,
        telegram: false,
        text: false,
      },
    }),
  );

  mocks.HostedAiUsageActivity.mockClear();
  mocks.readHostedAiUsageActivity.mockResolvedValue({
    credits: [{
      addedLabel: "$5.00",
      dateLabel: "Jul 29, 2026",
      id: "credit_email_history",
      sourceLabel: "Added for you",
    }],
    missions: [],
    missionsEnabled: true,
    referralIdentityKey: "member_123",
  });
  renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));
  expect(mocks.HostedAiUsageActivity).toHaveBeenCalledWith(
    expect.objectContaining({
      activity: expect.objectContaining({
        credits: [expect.objectContaining({ id: "credit_email_history" })],
      }),
      missionContactOption: null,
    }),
    undefined,
  );

  mocks.HostedAiUsageActivity.mockClear();
  mocks.readHostedAiUsageActivity.mockResolvedValue({
    credits: [],
    missions: [{
      destinationLabel: "your Murph",
      id: "mission_email_history",
      requirementsLabel: "Complete the selected mission.",
      rewardLabel: "About 10 more days of Murph usage",
      selectedLabel: "Jul 20, 2026",
      status: "completed",
      statusLabel: "Completed",
      timingLabel: "Earned Jul 27, 2026",
      title: "Completed mission",
    }],
    missionsEnabled: true,
    referralIdentityKey: "member_123",
  });
  renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));
  expect(mocks.HostedAiUsageActivity).toHaveBeenCalledWith(
    expect.objectContaining({
      activity: expect.objectContaining({
        missions: [expect.objectContaining({ id: "mission_email_history" })],
      }),
      missionContactOption: null,
    }),
    undefined,
  );
});


test("SettingsPage preserves the Group payment-method receipt and fresh start action", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.prisma.hostedGroupMember.findFirst.mockResolvedValue({ id: "membership_123" });
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "paused",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });
  mockSettingsPageSnapshot({
    billingRef: {
      currentBillingPhase: null,
      currentBillingPlanCode: "launch_monthly",
      currentCheckoutOffer: "standard",
      memberId: "member_123",
      stripeCustomerId: "cus_123",
      stripeSubscriptionId: "sub_123",
    },
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({
      startGroup: "payment_method_saved",
    }),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(expect.objectContaining({
    groupPaymentMethodSaved: true,
    showGroupPlan: true,
  }), undefined);
});

test("SettingsPage does not mark an unpaid family owner group as the current plan", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });
  mocks.readHostedFamilyOwnerSnapshotForMember.mockResolvedValue({
    billingActive: false,
    billingStatus: "not_started",
    displayName: null,
    groupId: "group_123",
    invites: [],
    members: [
      {
        isOwner: true,
        joinedAt: new Date("2026-06-24T12:00:00.000Z"),
        label: null,
        memberId: "member_123",
        role: "owner",
        status: "active",
      },
    ],
    ownerMemberId: "member_123",
    seats: {
      active: 1,
      billed: 2,
      invited: 0,
      max: 6,
      min: 2,
      remaining: 1,
      used: 1,
    },
    suspendedAt: null,
  });
  mocks.readHostedFamilyDraftRecoveryStateForOwner.mockResolvedValue(
    {
      checkoutAttemptId: null,
      groupId: "hbag_rendered_draft",
      state: "abandonable",
    },
  );

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  renderToStaticMarkup(await SettingsPage({
    searchParams: Promise.resolve({
      familyInviteReturn: "/family/accept/invite_return_target",
    }),
  }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(expect.objectContaining({
    canStartFamily: true,
    familyBillingOwner: false,
    familyDraftRecovery: {
      checkoutAttemptId: null,
      groupId: "hbag_rendered_draft",
      state: "abandonable",
    },
    familyInviteReturnPath: "/family/accept/invite_return_target",
    familyState: "none",
  }), undefined);
  expect(mocks.HostedFamilySettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageTopUpOffers: [],
    }),
    undefined,
  );
});

test.each([
  HostedBillingStatus.incomplete,
  HostedBillingStatus.past_due,
  HostedBillingStatus.paused,
  HostedBillingStatus.unpaid,
])("SettingsPage keeps %s Family billing recoverable from Subscription", async (billingStatus) => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });
  mocks.readHostedFamilyOwnerSnapshotForMember.mockResolvedValue({
    billingActive: false,
    billingStatus,
    displayName: null,
    groupId: "group_123",
    invites: [],
    members: [],
    ownerMemberId: "member_123",
    plans: {
      edge: { active: 0, billed: 0, invited: 0, remaining: 0, used: 0 },
      pulse: { active: 1, billed: 2, invited: 0, remaining: 1, used: 1 },
    },
    seats: {
      active: 1,
      billed: 2,
      invited: 0,
      max: 6,
      min: 2,
      remaining: 1,
      used: 1,
    },
    suspendedAt: null,
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      canStartFamily: false,
      familyBillingOwner: true,
      familyState: "none",
    }),
    undefined,
  );
});

test("SettingsPage keeps Family settings available when the top-up catalog is unavailable", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    session: { },
  });
  mocks.readHostedFamilyOwnerSnapshotForMember.mockResolvedValue({
    billingActive: true,
    billingStatus: "active",
    displayName: null,
    groupId: "hbag_abcdefghijklmnop",
    invites: [],
    members: [{ isOwner: true, label: null, memberId: "member_123" }],
    ownerMemberId: "member_123",
    plans: {},
    seats: {},
    suspendedAt: null,
  });
  mocks.readHostedConfiguredUsageCreditOfferCodes.mockImplementation(() => {
    throw new Error("catalog unavailable");
  });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));
  expect(mocks.HostedFamilySettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageTopUpOffers: [],
    }),
    undefined,
  );
});

test("SettingsPage awaits database-backed settings reads one at a time", async () => {


  mocks.getPrisma.mockReturnValue(mocks.prisma);
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });

  let databaseReadsInFlight = 0;
  let maxDatabaseReadsInFlight = 0;
  const databaseReadOrder: string[] = [];

  function trackDatabaseRead<T>(name: string, value: T): () => Promise<T> {
    return async () => {
      databaseReadOrder.push(name);
      databaseReadsInFlight += 1;
      maxDatabaseReadsInFlight = Math.max(
        maxDatabaseReadsInFlight,
        databaseReadsInFlight,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      databaseReadsInFlight -= 1;
      return value;
    };
  }

  mocks.readHostedAccountSettingsPageSnapshot.mockImplementation(
    trackDatabaseRead("settingsSnapshot", {
      account: EMPTY_ACCOUNT_SETTINGS,
      billingRef: null,
      routing: null,
    }),
  );
  mocks.readHostedFamilyOwnerSnapshotForMember.mockImplementation(
    trackDatabaseRead("familyOwner", null),
  );
  mocks.readHostedFamilyAccessForMember.mockImplementation(
    trackDatabaseRead("familyAccess", null),
  );
  mocks.readHostedPersonalAiUsageStatus.mockImplementation(
    trackDatabaseRead("usageStatus", {
      generatedAt: "2026-07-10T12:00:00.000Z",
      reason: "hosted_access_inactive",
      recommendedAction: null,
      status: "unavailable",
    }),
  );
  mocks.readHostedAiUsageActivity.mockImplementation(
    trackDatabaseRead("usageActivity", {
      credits: [],
      missions: [],
      missionsEnabled: false,
      referralIdentityKey: "member_123",
    }),
  );
  mocks.readHostedPersonalUsageCreditOfferCodes.mockImplementation(
    trackDatabaseRead("usageTopUpOfferCodes", []),
  );
  mocks.readHostedActiveUsageCreditPurchaseForPayer.mockImplementation(
    trackDatabaseRead("usageTopUpActivePurchase", null),
  );
  mocks.readHostedSecureApprovalStatus.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { status: "configured" };
  });

  try {
    const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

    renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));

    expect(maxDatabaseReadsInFlight).toBe(1);
    expect(databaseReadOrder).toEqual([
      "settingsSnapshot",
      "familyOwner",
      "familyAccess",
      "usageStatus",
      "usageActivity",
      "usageTopUpOfferCodes",
      "usageTopUpActivePurchase",
    ]);
    expect(mocks.readHostedFamilyOwnerSnapshotForMember).toHaveBeenCalledWith({
      memberId: "member_123",
      prisma: mocks.prisma,
    });
    expect(mocks.readHostedFamilyAccessForMember).toHaveBeenCalledWith({
      memberId: "member_123",
      prisma: mocks.prisma,
    });
    expect(mocks.HostedPasskeySettings).toHaveBeenCalledWith(
      expect.objectContaining({
        secureApprovalStatus: { status: "configured" },
      }),
      undefined,
    );
  } finally {

  }
});

test("SettingsPage preserves billing when optional usage fails without provider identity reads", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });

  mocks.readHostedPersonalUsageCreditOfferCodes.mockRejectedValue(
    new Error("offer codes unavailable"),
  );
  mocks.readHostedActiveUsageCreditPurchaseForPayer.mockRejectedValue(
    new Error("purchase lookup failed"),
  );
  mocks.readHostedAiUsageActivity.mockRejectedValue(
    new Error("usage activity unavailable"),
  );

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));

  expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      usageTopUpActivePurchase: null,
      usageTopUpOffers: [],
    }),
    undefined,
  );


  expect(mocks.HostedLoginMethodSettings).toHaveBeenCalledWith(
    expect.objectContaining({ account: EMPTY_ACCOUNT_SETTINGS }), undefined,
  );
  expect(mocks.HostedAiUsageActivity).not.toHaveBeenCalled();
});

test("SettingsPage renders fallback values without reading settings data when the session has no member", async () => {


  mocks.getPrisma.mockReturnValue(mocks.prisma);
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: null,
    session: {

    },
  });

  try {
    const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

    renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));

    expect(mocks.readHostedAccountSettingsPageSnapshot).not.toHaveBeenCalled();
    expect(mocks.readHostedFamilyOwnerSnapshotForMember).not.toHaveBeenCalled();
    expect(mocks.readHostedFamilyAccessForMember).not.toHaveBeenCalled();
    expect(mocks.readHostedPersonalAiUsageStatus).not.toHaveBeenCalled();
    expect(mocks.readHostedPersonalUsageCreditOfferCodes).not.toHaveBeenCalled();
    expect(mocks.readHostedActiveUsageCreditPurchaseForPayer).not.toHaveBeenCalled();
    expect(mocks.readHostedSecureApprovalStatus).not.toHaveBeenCalled();

    expect(mocks.HostedBillingSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        authenticated: true,
        usageStatus: null,
        usageTopUpActivePurchase: null,
        usageTopUpOffers: [],
      }),
      undefined,
    );
    expect(mocks.HostedPasskeySettings).toHaveBeenCalledWith(
      expect.objectContaining({
        secureApprovalStatus: { status: "unavailable" },
      }),
      undefined,
    );
    expect(mocks.HostedLoginMethodSettings).not.toHaveBeenCalled();
    expect(mocks.HostedFamilySettings).not.toHaveBeenCalled();
  } finally {

  }
});

test("SettingsPage renders canonical Telegram ownership without reading provider display hints", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);

  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: {
      billingStatus: "active",
      id: "member_123",
      suspendedAt: null,
    },
    linkedAccounts: [],
    session: {

    },
  });
  const accountSnapshot = {
    email: {
      address: null,
      verifiedAt: null,
    },
    phone: {
      number: null,
      verifiedAt: null,
    },
    referralIdentityKey: "member_123",
    telegram: {
      telegramUserId: "456",
    },
  };
  mockSettingsPageSnapshot({ account: accountSnapshot });

  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");

  renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));


  expect(mocks.HostedLoginMethodSettings).toHaveBeenCalledWith(
    expect.objectContaining({ account: accountSnapshot }), undefined,
  );
});

describe("settings subscription composition", () => {
  const settingsPage = new URL(
    "../app/(dashboard)/settings/page.tsx",
    import.meta.url,
  );

  test("keeps acquisition separate from existing-billing recovery", async () => {
    const source = await readFile(settingsPage, "utf8");

    assert.match(source, /hasHostedMemberOwnPaidBilling/);
    assert.match(source, /hasHostedRecoverableBilling/);
    assert.match(source, /const hasRecoverableBilling/);
    assert.match(source, /const canStartDirectPlan/);
    assert.match(source, /!hasRecoverableBilling/);
    assert.match(source, /ownPaidBillingActive \|\| hasRecoverableBilling/);
    assert.match(source, /canStartDirectPlan=\{canStartDirectPlan\}/);
  });

  test("contains no timed-trial continuation surface", async () => {
    const source = await readFile(settingsPage, "utf8");

    assert.doesNotMatch(source, /PulseTrialBillingContinuation/);
    assert.doesNotMatch(source, /readHostedPulseTrialContinuationCookie/);
    assert.doesNotMatch(source, /StartPaidPulseButton/);
    assert.doesNotMatch(source, /trial end|days left|expires/i);
  });
});

test("SettingsPage reaches health-data consent after a free member signs in", async () => {
  mocks.getPrisma.mockReturnValue(mocks.prisma);
  mocks.getHostedPageAuthSnapshot.mockResolvedValue({
    authenticated: true,
    authenticatedMember: { id: "synthetic-member", billingStatus: "not_started", suspendedAt: null },
    session: {},
  });
  const { default: SettingsPage } = await import("../app/(dashboard)/settings/page");
  const markup = renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));
  expect(markup).toContain('id="data-privacy"');
  expect(markup).toContain("Hosted health data consent true");
  expect(mocks.HostedHealthDataConsentSettings).toHaveBeenCalledWith(expect.objectContaining({
    authenticated: true, initialStatus: GRANTED_HEALTH_DATA_CONSENT_STATUS,
  }), undefined);
  expect(redirectMock).not.toHaveBeenCalled();
});

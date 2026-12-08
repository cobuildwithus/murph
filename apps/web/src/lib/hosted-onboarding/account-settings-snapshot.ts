import "server-only";

import {
  assistantWebPersonalitySettingIds,
  type AssistantPersonaId,
  type AssistantTonePreference,
  type AssistantVoiceOptionId,
  type AssistantWebPersonalitySettingId,
} from "@murphai/contracts";
import type {
  HostedAssistantProductModel,
} from "@murphai/hosted-execution/assistant-model";
import { Prisma, type HostedMemberEmailAuthorization, type PrismaClient } from "@prisma/client";

import { runWithHostedDomainRootUnwrapCache } from "../hosted-crypto/domain-root-unwrap-cache";
import { getPrisma } from "../prisma";
import {
  HOSTED_MEMBER_ASSISTANT_MODEL_SELECT,
  resolveHostedMemberAssistantModel,
} from "./assistant-model-preference";
import { createHostedMemberReplyAliasRouteFromLookupKey } from "./hosted-email-reply-alias";
import { projectHostedMemberEmailAuthorizationState } from "./hosted-member-store";
import type { HostedMemberStripeBillingRefSnapshot } from "./hosted-member-billing-store";
import {
  readHostedMemberBillingPrivateState,
  readHostedMemberIdentityPhoneNumber,
  readHostedMemberRoutingPrivateState,
} from "./member-private-codecs";
import { projectHostedMemberAssistantPreferences } from "./member-preferences";

export interface HostedAccountSettingsSnapshot {
  assistant?: {
    availableModels?: readonly HostedAssistantProductModel[];
    configurationAvailable: boolean;
    dormantSolPreference: boolean;
    model: HostedAssistantProductModel;
    persona: AssistantPersonaId | null;
    personality: Record<AssistantWebPersonalitySettingId, number | null>;
    solAvailable: boolean;
    tone: AssistantTonePreference | null;
    voice: AssistantVoiceOptionId | null;
  };
  email: {
    address: string | null;
    murphEmailAddress?: string | null;
    verifiedAt: string | null;
  };
  phone: {
    number: string | null;
    verifiedAt: string | null;
  };
  /** Member key for browser-local referral link invalidation. */
  referralIdentityKey: string;
  telegram: {
    telegramUserId: string | null;
    username?: string | null;
  };
}

export interface HostedAccountSettingsPageSnapshot {
  account: HostedAccountSettingsSnapshot;
  billingRef: HostedAccountSettingsBillingRef | null;
  routing: HostedAccountSettingsRouting | null;
}

export type HostedAccountSettingsBillingRef = Pick<
  HostedMemberStripeBillingRefSnapshot,
  | "currentBillingPhase"
  | "currentBillingPlanCode"
  | "currentCheckoutOffer"
  | "currentPeriodEnd"
  | "scheduledBillingEffectiveAt"
  | "scheduledBillingPlanCode"
  | "stripeCustomerId"
  | "stripeSubscriptionId"
>;

export interface HostedAccountSettingsRouting {
  linqRecipientPhone: string | null;
  pendingLinqRecipientPhone: string | null;
}

const contactSelect = Prisma.validator<Prisma.HostedMemberSelect>()({
  emailAuthorization: {
    select: {
      memberId: true,
      verifiedEmailAddressEncrypted: true,
      verifiedEmailLookupKey: true,
      verifiedEmailVerifiedAt: true,
    },
  },
  identity: {
    select: {
      memberId: true,
      phoneNumberEncrypted: true,
      phoneNumberVerifiedAt: true,
    },
  },
  routing: {
    select: {
      linqRecipientPhoneEncrypted: true,
      memberId: true,
      pendingLinqRecipientPhoneEncrypted: true,
      replyAliasLookupKey: true,
      telegramUserIdEncrypted: true,
    },
  },
});

type VerifiedContactRow = Prisma.HostedMemberGetPayload<{ select: typeof contactSelect }>;
type CheckoutEmail = Pick<HostedMemberEmailAuthorization,
  "stripeCheckoutEmailAddressEncrypted" | "stripeCheckoutEmailCollectedAt">;
type ContactRow = Omit<VerifiedContactRow, "emailAuthorization"> & {
  emailAuthorization: (NonNullable<VerifiedContactRow["emailAuthorization"]> & Partial<CheckoutEmail>) | null;
};
export type HostedContactSnapshot = {
  account: Pick<HostedAccountSettingsSnapshot, "email" | "phone" | "telegram">;
  routing: HostedAccountSettingsRouting | null;
};

export async function readHostedVerifiedContactSnapshot(input: {
  memberId: string;
  prisma: PrismaClient;
}): Promise<HostedContactSnapshot> {
  const member = await input.prisma.hostedMember.findUnique({ select: contactSelect, where: { id: input.memberId } });
  return runWithHostedDomainRootUnwrapCache(() => projectContactSnapshot(member, input.prisma, true));
}

const hostedAccountSettingsMemberSelect =
  Prisma.validator<Prisma.HostedMemberSelect>()({
    ...HOSTED_MEMBER_ASSISTANT_MODEL_SELECT,
    assistantDetail: true,
    assistantHumor: true,
    assistantPersona: true,
    assistantPush: true,
    assistantUnhinged: true,
    assistantTone: true,
    assistantVoice: true,
    billingRef: {
      select: {
        ...HOSTED_MEMBER_ASSISTANT_MODEL_SELECT.billingRef.select,
        currentCheckoutOffer: true,
        currentPeriodEnd: true,
        memberId: true,
        scheduledBillingEffectiveAt: true,
        scheduledBillingPlanCode: true,
        stripeCustomerIdEncrypted: true,
        stripeSubscriptionIdEncrypted: true,
      },
    },
    ...contactSelect,
    emailAuthorization: { select: {
      ...contactSelect.emailAuthorization.select,
      stripeCheckoutEmailAddressEncrypted: true,
      stripeCheckoutEmailCollectedAt: true,
    } },
  });

export async function readHostedAccountSettingsSnapshot(input: {
  memberId: string;
}): Promise<HostedAccountSettingsSnapshot> {
  return (await readHostedAccountSettingsPageSnapshot(input)).account;
}

export async function readHostedAccountSettingsPageSnapshot(input: {
  memberId: string;
  prisma?: PrismaClient;
}): Promise<HostedAccountSettingsPageSnapshot> {
  const prisma = input.prisma ?? getPrisma();
  const member = await prisma.hostedMember.findUnique({
    select: hostedAccountSettingsMemberSelect,
    where: {
      id: input.memberId,
    },
  });
  const projectedAssistantPreferences = projectHostedMemberAssistantPreferences(member);
  // Only the web-visible dials reach the browser Settings payload. `unhinged`
  // is conversational-only and must never be projected into client state.
  const webPersonality = {} as Record<AssistantWebPersonalitySettingId, number | null>;
  for (const id of assistantWebPersonalitySettingIds) {
    webPersonality[id] = projectedAssistantPreferences.personality[id];
  }
  const assistantPreferences = {
    persona: projectedAssistantPreferences.persona,
    personality: webPersonality,
    tone: projectedAssistantPreferences.tone,
    voice: projectedAssistantPreferences.voice,
  };
  const assistantModel = resolveHostedMemberAssistantModel(member);
  const [contacts, billingPrivate] = await runWithHostedDomainRootUnwrapCache(() => Promise.all([
    projectContactSnapshot(member, prisma, false),
    member?.billingRef ? readHostedMemberBillingPrivateState(member.billingRef, prisma) : null,
  ]));

  return {
    account: {
      assistant: {
        availableModels: assistantModel.availableModels,
        configurationAvailable: assistantModel.configurationAvailable,
        dormantSolPreference: assistantModel.dormantSolPreference,
        model: assistantModel.model,
        solAvailable: assistantModel.solAvailable,
        ...assistantPreferences,
      },
      ...contacts.account,
      referralIdentityKey: input.memberId,
    },
    billingRef: member?.billingRef
      ? {
          currentBillingPhase: member.billingRef.currentBillingPhase,
          currentBillingPlanCode: member.billingRef.currentBillingPlanCode,
          currentCheckoutOffer: member.billingRef.currentCheckoutOffer,
          currentPeriodEnd: member.billingRef.currentPeriodEnd,
          scheduledBillingEffectiveAt: member.billingRef.scheduledBillingEffectiveAt,
          scheduledBillingPlanCode: member.billingRef.scheduledBillingPlanCode,
          stripeCustomerId: billingPrivate?.stripeCustomerId ?? null,
          stripeSubscriptionId:
            billingPrivate?.stripeSubscriptionId ?? null,
        }
      : null,
    routing: contacts.routing,
  };
}

async function projectContactSnapshot(member: ContactRow | null, prisma: PrismaClient, verifiedOnly: boolean): Promise<HostedContactSnapshot> {
  const [emailAuthorization, phoneNumber, routingPrivate] = await Promise.all([
    member?.emailAuthorization ? projectHostedMemberEmailAuthorizationState({
      ...member.emailAuthorization,
      stripeCheckoutEmailAddressEncrypted: member.emailAuthorization.stripeCheckoutEmailAddressEncrypted ?? null,
      stripeCheckoutEmailCollectedAt: member.emailAuthorization.stripeCheckoutEmailCollectedAt ?? null,
      directPublicSenderAddressEncrypted: null,
      directPublicSenderAuthorizedAt: null,
      directPublicSenderLookupKey: null,
    }, prisma) : null,
    member?.identity && (!verifiedOnly || member.identity.phoneNumberVerifiedAt)
      ? readHostedMemberIdentityPhoneNumber(member.identity, prisma) : null,
    member?.routing ? readHostedMemberRoutingPrivateState({
      ...member.routing,
      linqChatIdEncrypted: null,
      pendingLinqChatIdEncrypted: null,
      pendingLinqParticipantContactEncrypted: null,
    }, prisma) : null,
  ]);
  const verifiedEmail = emailAuthorization?.verifiedEmail;
  const murphEmailRoute = verifiedEmail ? await createHostedMemberReplyAliasRouteFromLookupKey({
    replyAliasLookupKey: member?.routing?.replyAliasLookupKey,
  }) : null;
  return {
    account: {
      email: {
        address: verifiedEmail?.address
          ?? emailAuthorization?.stripeCheckoutEmail?.address
          ?? null,
        murphEmailAddress: murphEmailRoute?.address ?? null,
        verifiedAt: verifiedEmail?.verifiedAt.toISOString() ?? null,
      },
      phone: {
        number: phoneNumber ?? null,
        verifiedAt: member?.identity?.phoneNumberVerifiedAt?.toISOString() ?? null,
      },
      telegram: { telegramUserId: routingPrivate?.telegramUserId ?? null },
    },
    routing: member?.routing
      ? {
          linqRecipientPhone:
            routingPrivate?.linqRecipientPhone ?? null,
          pendingLinqRecipientPhone:
            routingPrivate?.pendingLinqRecipientPhone ?? null,
        }
      : null,
  };
}

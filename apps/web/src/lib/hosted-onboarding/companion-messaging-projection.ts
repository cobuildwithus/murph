import {
  readHostedMurphContactContextForMember,
} from "@/src/lib/hosted-onboarding/hosted-contact-context";
import { isHostedAuthReviewMember } from "@/src/lib/better-auth/review-account";
import {
  readHostedMemberMessagingSetupState,
} from "@/src/lib/hosted-onboarding/hosted-member-store";
import {
  isHostedMemberMessagingSetupRequired,
  resolveHostedMemberMessagingState,
} from "@/src/lib/hosted-onboarding/messaging-state";
import {
  resolveMurphContactOptions,
  type MurphContactOption,
} from "@/src/lib/murph-contact-routing";

const INITIAL_MESSAGE = {
  body: "Hey Murph, do your thing",
  subject: "Hey Murph, do your thing",
};

export type CompanionContactAction = Pick<MurphContactOption, "href" | "kind" | "label">;

export async function readCompanionMessagingProjection(input: Parameters<typeof readCompanionContactAction>[0]) {
  const [messaging, action] = await Promise.all([readCompanionMessagingSetup(input), readCompanionContactAction(input)]);
  const contactAction: CompanionContactAction | null = action && { href: action.href, kind: action.kind, label: action.label };
  return { ...messaging, contactAction };
}

async function readCompanionContactAction(input: {
  memberId: string;
  prisma: Parameters<typeof readHostedMurphContactContextForMember>[0]["prisma"];
}): Promise<MurphContactOption | null> {
  try {
    const contactContext = await readHostedMurphContactContextForMember({
      memberId: input.memberId,
      prisma: input.prisma,
    });
    return resolveMurphContactOptions({
      contactChannels: contactContext.initialContactChannels,
      message: INITIAL_MESSAGE,
      murphEmailAddress: contactContext.murphEmailAddress,
      murphPhoneNumber: contactContext.murphPhoneNumber,
    })[0] ?? null;
  } catch {
    // Contact-card setup is optional. Never let unavailable encrypted contact
    // context block the canonical onboarding choices or Health continuation.
    console.warn("Companion initial onboarding contact projection unavailable.");
    return null;
  }
}

export type CompanionMessagingSetup = { messagingSetupRequired: boolean; telegramAwaitingInbound: boolean };

async function readCompanionMessagingSetup(input: {
  memberId: string;
  prisma: Parameters<typeof readHostedMemberMessagingSetupState>[0]["prisma"];
}): Promise<CompanionMessagingSetup> {
  const state = await readHostedMemberMessagingSetupState(input);
  const messaging = { identity: state?.identity ?? null, routing: state?.routing ?? null };
  const resolved = resolveHostedMemberMessagingState(messaging);
  return {
    messagingSetupRequired: isHostedMemberMessagingSetupRequired(messaging)
      && !(await isHostedAuthReviewMember(input)),
    // The native say-hi step must not block an already usable phone/direct route.
    telegramAwaitingInbound: !resolved.hasDirectMessagingChannel && resolved.telegramAwaitingInbound,
  };
}

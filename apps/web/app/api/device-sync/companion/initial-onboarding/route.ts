import { readCompanionMessagingProjection, type CompanionMessagingSetup, type CompanionContactAction } from "@/src/lib/hosted-onboarding/companion-messaging-projection";
import {
  assistantBasePersonaOptions,
  assistantVoiceOptions,
  MURPH_PRODUCT_ORIGIN,
} from "@murphai/contracts";

import {
  COMPANION_INITIAL_ONBOARDING_SCHEMA,
  parseHostedInitialOnboardingCompletionRequest,
  readHostedInitialOnboardingState,
  type HostedInitialOnboardingCompletionResult,
  type HostedInitialOnboardingState,
} from "@/src/lib/hosted-onboarding/initial-onboarding";
import {
  requireActiveHostedMemberAuthFromBearerToken,
} from "@/src/lib/hosted-onboarding/request-auth";
import { completeHostedInitialOnboarding } from "@/src/lib/hosted-onboarding/initial-onboarding-completion";
import {
  jsonOk,
  withJsonError,
} from "@/src/lib/device-sync/settings-http";
import { readJsonObject } from "@/src/lib/http";
import { resolveHostedPublicBaseUrl } from "@/src/lib/hosted-web/public-url";
import {
  DEFAULT_MURPH_CONTACT_AVATAR_ID,
  MURPH_CONTACT_AVATAR_OPTIONS,
} from "@/src/lib/murph-contact-avatars";
import { getPrisma } from "@/src/lib/prisma";

const INITIAL_ONBOARDING_BODY_LIMIT_BYTES = 1_024;
export const GET = withJsonError(async (request: Request) => {
  const prisma = getPrisma();
  const auth = await requireActiveHostedMemberAuthFromBearerToken(request, prisma);
  const [state, { contactAction, ...messaging }] = await Promise.all([
    readHostedInitialOnboardingState({
      memberId: auth.member.id,
      prisma,
    }),
    readCompanionMessagingProjection({
      memberId: auth.member.id,
      prisma,
    }),
  ]);
  if (state.status === "completed") {
    return jsonOk(projectCompletedState(state, messaging, contactAction));
  }

  return jsonOk(projectPendingState({
    contactAction,
    messaging,
    origin: resolveHostedPublicBaseUrl() ?? new URL(request.url).origin,
    state,
  }));
});

export const POST = withJsonError(async (request: Request) => {
  const prisma = getPrisma();
  const auth = await requireActiveHostedMemberAuthFromBearerToken(request, prisma);
  const completion = parseHostedInitialOnboardingCompletionRequest(
    await readJsonObject(request, {
      limitBytes: INITIAL_ONBOARDING_BODY_LIMIT_BYTES,
    }),
  );
  const result = await completeHostedInitialOnboarding(prisma, auth.member.id, completion);

  const { contactAction, ...messaging } = await readCompanionMessagingProjection({ memberId: auth.member.id, prisma });
  return jsonOk(projectCompletedState(result, messaging, contactAction));
});

function projectCompletedState(
  state: HostedInitialOnboardingState | HostedInitialOnboardingCompletionResult,
  messaging: CompanionMessagingSetup,
  contactAction: CompanionContactAction | null,
) {
  return {
    schema: COMPANION_INITIAL_ONBOARDING_SCHEMA,
    status: "completed" as const,
    ...messaging,
    ...(state.status === "completed" && "completedNow" in state
      ? { completedNow: state.completedNow }
      : {}),
    preferences: state.preferences,
    catalog: null,
    contactCard: null,
    contactAction,
  };
}

function projectPendingState(input: {
  contactAction: CompanionContactAction | null;
  messaging: CompanionMessagingSetup;
  origin: string;
  state: HostedInitialOnboardingState;
}) {
  const supportsContactCard = input.contactAction?.kind === "text";
  return {
    schema: COMPANION_INITIAL_ONBOARDING_SCHEMA,
    status: "pending" as const,
    ...input.messaging,
    preferences: input.state.preferences,
    catalog: {
      personas: assistantBasePersonaOptions.map((option) => ({
        defaultTone: option.defaultTone,
        defaultVoiceId: option.defaultVoiceId,
        description: option.description,
        id: option.id,
        label: option.label,
        recommendedVoiceIds: option.recommendedVoiceIds,
        supportDescription: option.supportDescription,
      })),
      tones: [
        {
          id: "formal",
          label: "Formal",
          sample: "Your sleep is down this week. Want to work on sleep first?",
        },
        {
          id: "casual",
          label: "Casual",
          sample: "sleep is way down this week. wanna fix sleep first?",
        },
      ],
      voices: assistantVoiceOptions.map((option) => ({
        description: option.description,
        id: option.id,
        label: option.label,
        previewURL: new URL(option.previewPath, MURPH_PRODUCT_ORIGIN).toString(),
      })),
    },
    contactCard: supportsContactCard
      ? {
          avatars: MURPH_CONTACT_AVATAR_OPTIONS.map((option) => ({
            id: option.id,
            kind: option.kind,
            label: option.label,
            imageURL: option.src
              ? new URL(option.src, input.origin).toString()
              : null,
          })),
          defaultAvatarId: DEFAULT_MURPH_CONTACT_AVATAR_ID,
        }
      : null,
    contactAction: input.contactAction,
  };
}

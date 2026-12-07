import { HomeOnboardingStepsStudy } from "./home-onboarding-steps-study";
import { HomeLoadStateStudy } from "./home-load-state-study";
import { WinLinkView } from "@/app/wins/[ref]/win-link-view";
import { LinkPageSurface } from "@/src/components/link-page/link-page-shell";

import { ModelSettingsHoverPreview } from "./model-settings-hover-preview";

import { AsksGridSection } from "@/src/components/homepage/asks-section";
import { FaqSection } from "@/src/components/homepage/faq-section";
import { HeroClocksIn } from "@/src/components/homepage/hero-clocks-in";
import { HowItWorksSection } from "@/src/components/homepage/how-it-works-section";
import { IntegrationsSection } from "@/src/components/homepage/integrations-section";
import { DEFAULT_MURPH_HEADSHOT } from "@/src/components/homepage/murph-headshot-avatar";
import { NutritionSection } from "@/src/components/homepage/nutrition-section";
import { PersonasSection } from "@/src/components/homepage/personas-section";
import { ReferralSection } from "@/src/components/homepage/referral-section";
import { SecurityTeaserSection } from "@/src/components/homepage/security-teaser-section";
import { SiteFooter } from "@/src/components/homepage/site-footer";
import { TechnicalCapabilitiesSection } from "@/src/components/homepage/technical-capabilities-section";
import { TogetherSection } from "@/src/components/homepage/together-section";
import {
  ReferralPageContent,
  ReferralRewardCards,
  ReferralRewardReceiptPreview,
} from "@/src/components/referrals/referral-page-content";
import { HostedAssistantModelSettings } from "@/src/components/settings/hosted-assistant-model-settings";
import { Separator } from "@/src/components/ui/separator";
import { isMurphAndroidAppEnabled } from "@murphai/hosted-execution/env";
import { HOSTED_PUBLIC_REFERRAL_REWARDS } from "@/src/lib/hosted-growth/referral-program";
import {
  projectHostedVaultShareProjectionDisplays,
  resolveHostedGroupAccessOfferProjectionScopes,
} from "@/src/lib/hosted-groups/join-policy";
import { AccountDeletionRecoveryStudy } from "./account-deletion-recovery-study";
import { AccountExitReasonStudy } from "./account-exit-reason-study";
import { ActionApprovalLifecycleStudy } from "./action-approval-lifecycle-study";
import { ShareLinkPreviewsStudy } from "./share-link-previews-study";
import { ChangelogArchiveStudy } from "./changelog-archive-study";
import { CalendarLinkStudy } from "./calendar-link-study";
import { ClinicalRecordsConnectLauncherStudy } from "./clinical-records-connect-launcher-study";
import { ClubsPageStudy } from "./clubs-page-study";
import { WearableConnectLinkStudy } from "./wearable-connect-link-study";
import { ComputerHandoffStudy } from "./computer-handoff-study";
import { ConnectedAppAuthorizationStudy } from "./connected-app-authorization-study";
import { CustomConnectionConfirmStudy, CustomConnectionsStudy } from "./custom-connections-study";
import {
  AppleHealthRelaySetupStudy,
  ConnectSourceCardStudy,
  ZeppAppleHealthSetupStudy,
} from "./connect-source-card-study";
import { DataExportFlowStudy } from "./data-export-study";
import { FamilyInviteJoinStudy } from "./family-invite-join-study";
import { ConnectLinkStudy } from "./connect-link-study";
import { MedicalRecordsLinkStudy } from "./medical-records-link-study";
import { GameInviteStudy } from "./game-invite-study";
import { GroupJoinStudy } from "./group-join-study";
import { GroupStartStudy } from "./group-start-study";
import { GroupMemberPlanStudy } from "./group-member-plan-study";
import { GrowthScorecardStudy } from "./growth-scorecard-study";
import { HealthDataConsentWithdrawalFlowStudy } from "./health-data-consent-study";
import { JoinInviteStudy } from "./join-invite-study";
import { OpsBlockedNumbersStudy } from "./ops-blocked-numbers-study";
import { OpsUsageStudy } from "./ops-usage-study";
import { OpsGameReportsStudy } from "./ops-game-reports-study";
import { OpsOperatorTaskStudy } from "./ops-operator-task-study";
import { JunctionRecoveryStudy, RuntimeMaintenanceStudy } from "./runtime-maintenance-study";
import { SettingsAuthRequiredStudy } from "./settings-auth-required-study";
import { NotFoundContent } from "@/src/components/public/not-found-content";
import { SignupReferralFlowStudy } from "./signup-referral-study";
import {
  GroupUsageFundingStudy,
  PersonalUsageCreditOwnerStudy,
} from "./group-usage-funding-study";
import {
  SCREENSHOT_CATEGORIES,
  type ScreenshotCategory,
} from "../screenshots/categories";

function StudySection({
  children,
  id,
  title,
}: {
  children: React.ReactNode;
  id?: string;
  title: string;
}) {
  return (
    <section className="flex flex-col gap-6" id={id}>
      <h2 className="font-mono text-xs uppercase tracking-[0.12em] text-muted-foreground">
        {title}
      </h2>
      {children}
    </section>
  );
}

export function SectionsContent({
  category,
}: {
  category: ScreenshotCategory;
}) {
  const categoryLabel = SCREENSHOT_CATEGORIES.find(
    (candidate) => candidate.id === category,
  )?.label;

  return (
    <div
      className="mx-auto flex max-w-7xl flex-col gap-16 px-5 py-12 sm:px-8 lg:px-12"
      data-screenshot-category={category}
      inert
    >
      <h1 className="font-serif text-4xl font-semibold tracking-tight text-foreground">
        {categoryLabel}
      </h1>

      <Separator />

      {category === "home" ? (
        <>
          <StudySection title="Home onboarding and completed setup">
            <HomeOnboardingStepsStudy />
          </StudySection>
          <StudySection title="Home unavailable details and retry">
            <HomeLoadStateStudy />
          </StudySection>
          <StudySection id="page-not-found" title="Page not found: signed out, then signed in">
            <div className="flex flex-col gap-6" inert>
              <div className="flex justify-center rounded-2xl border px-6 py-16">
                <NotFoundContent authenticated={false} />
              </div>
              <div className="flex justify-center rounded-2xl border px-6 py-16">
                <NotFoundContent authenticated />
              </div>
            </div>
          </StudySection>
        </>
      ) : null}

      {category === "home" ? (
        <>
          <StudySection title="Homepage solo-first hero">
            <div
              id="homepage-solo-first-hero"
              data-design-section="homepage-solo-first-hero"
              data-design-state="light-topic-labels-mobile-narrow-phone"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <HeroClocksIn
                authenticated={false}
                contactInfo={{
                  phone: "+15555550100",
                  phoneConfigured: false,
                  telegram: "murph_test_bot",
                }}
                messengerChannel="imessage"
                murphHeadshotSrc={DEFAULT_MURPH_HEADSHOT}
              />
            </div>
          </StudySection>

          <Separator />


          <Separator />

          <StudySection title="Homepage technical runtime">
            <div
              id="homepage-technical-runtime"
              data-design-section="homepage-technical-runtime"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <TechnicalCapabilitiesSection />
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Homepage security and privacy">
            <SecurityTeaserSection />
          </StudySection>

          <Separator />

          <StudySection title="Homepage FAQ">
            <div
              data-design-section="homepage-faq"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <FaqSection />
            </div>
          </StudySection>
        </>
      ) : null}

      {category === "settings" ? (
        <>
          <Separator />

          <StudySection title="Settings model choice for Edge and Max">
            <div
              id="settings-model-save-controls"
              data-design-section="settings-model-control"
              className="max-w-5xl"
            >
              <ModelSettingsHoverPreview>
                <HostedAssistantModelSettings
                  availableModels={["gpt-6.1-terra", "gpt-6.2-sol", "gpt-6-luna", "gpt-6.2-astra"]}
                  canUpgradeToEdge={false}
                  configurationAvailable
                  initialDormantSolPreference={false}
                  initialModel="gpt-6.1-terra"
                  solAvailable
                />
              </ModelSettingsHoverPreview>
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Settings model choice without a paid subscription">
            <div data-design-variant="pulse-models-locked" className="max-w-5xl">
              <ModelSettingsHoverPreview>
                <HostedAssistantModelSettings
                  canUpgradeToEdge
                  configurationAvailable
                  initialDormantSolPreference={false}
                  initialModel="gpt-6.1-terra"
                  solAvailable={false}
                />
              </ModelSettingsHoverPreview>
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Settings health data consent withdrawal and return">
            <HealthDataConsentWithdrawalFlowStudy />
          </StudySection>
        </>
      ) : null}

      {category === "messages" ? (
        <>
          <Separator />

          <StudySection title="Calendar invite link: a page off the calendar, and a broken link">
            <CalendarLinkStudy />
          </StudySection>

          <Separator />

          <StudySection title="File approval link: signed out, pending, and decided">
            <div id="action-approval-lifecycle">
              <ActionApprovalLifecycleStudy />
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Static share link previews">
            <ShareLinkPreviewsStudy />
          </StudySection>
        </>
      ) : null}

      {category === "settings" ? (
        <>
          <Separator />

          <StudySection title="MCP servers Murph can use: add, sign in, choose, manage">
            <CustomConnectionsStudy />
          </StudySection>

          <Separator />

          <StudySection title="Murph asks first: confirm a change in an MCP server">
            <CustomConnectionConfirmStudy />
          </StudySection>

          <Separator />

          <StudySection title="Settings retained export while newer data is processing">
            <DataExportFlowStudy />
          </StudySection>
        </>
      ) : null}


      {category === "home" ? (
        <>
          <Separator />

          <StudySection title="Homepage experiment flow">
            <div
              id="homepage-experiment-flow"
              data-design-section="homepage-experiment-flow"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <HowItWorksSection />
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Homepage personas">
            <div
              id="homepage-personas"
              data-design-section="homepage-personas"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <PersonasSection murphHeadshotSrc={DEFAULT_MURPH_HEADSHOT} />
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Homepage feature cards">
            <div
              id="homepage-feature-cards"
              data-design-section="homepage-feature-cards"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <TogetherSection />
              <AsksGridSection />
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Homepage nutrition research">
            <div
              id="homepage-nutrition-research"
              data-design-section="homepage-nutrition-research"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <NutritionSection />
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Homepage integrations">
            <div
              id="homepage-integrations"
              data-design-section="homepage-integrations"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <IntegrationsSection authenticated={false} />
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Homepage referral program · days-only rewards">
            <div
              id="referral-program"
              data-design-section="homepage-referral-program"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <ReferralSection rewards={HOSTED_PUBLIC_REFERRAL_REWARDS} />
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Homepage referral program · group rewards">
            <div
              data-design-section="homepage-referral-program-group-only"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <ReferralSection
                rewards={HOSTED_PUBLIC_REFERRAL_REWARDS.filter(
                  ({ id }) => id !== "signup-link",
                )}
              />
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Homepage referral program · signup reward">
            <div
              data-design-section="homepage-referral-program-signup-only"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <ReferralSection
                rewards={HOSTED_PUBLIC_REFERRAL_REWARDS.filter(
                  ({ id }) => id === "signup-link",
                )}
              />
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Referral page · reward presentation states">
            <div
              id="referral-page-reward-states"
              data-design-section="referral-page-reward-states"
              className="-mx-5 space-y-10 bg-[#ede5d8] p-5 sm:-mx-8 sm:p-8 lg:-mx-12 lg:p-12"
              inert
            >
              <div
                className="space-y-5"
                data-referral-reward-state="signup-only"
              >
                <h3 className="font-mono text-xs uppercase tracking-[0.12em] text-[#736a58]">
                  Signup link only
                </h3>
                <div className="grid gap-6 xl:grid-cols-2">
                  <div className="rounded-[2rem] bg-[#1d271b] p-8 sm:p-12">
                    <ReferralRewardReceiptPreview
                      reward={
                        HOSTED_PUBLIC_REFERRAL_REWARDS.find(
                          ({ id }) => id === "signup-link",
                        )!
                      }
                    />
                  </div>
                  <ReferralRewardCards
                    rewards={HOSTED_PUBLIC_REFERRAL_REWARDS.filter(
                      ({ id }) => id === "signup-link",
                    )}
                  />
                </div>
              </div>

              <div
                className="space-y-5"
                data-referral-reward-state="group-only"
              >
                <h3 className="font-mono text-xs uppercase tracking-[0.12em] text-[#736a58]">
                  Group referral options only
                </h3>
                <div className="rounded-[2rem] bg-[#1d271b] p-8 sm:p-12">
                  <ReferralRewardReceiptPreview
                    reward={
                      HOSTED_PUBLIC_REFERRAL_REWARDS.find(
                        ({ id }) => id === "new-person-group",
                      )!
                    }
                  />
                </div>
                <ReferralRewardCards
                  includeShareLink
                  rewards={HOSTED_PUBLIC_REFERRAL_REWARDS.filter(
                    ({ id }) => id !== "signup-link",
                  )}
                />
              </div>

              <div
                className="space-y-5"
                data-referral-reward-state="all-rewards"
              >
                <h3 className="font-mono text-xs uppercase tracking-[0.12em] text-[#736a58]">
                  Signup link and group referral options
                </h3>
                <ReferralRewardCards rewards={HOSTED_PUBLIC_REFERRAL_REWARDS} />
              </div>
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Referral rewards page · group referrals and share link">
            <div
              id="referral-rewards-page"
              data-design-section="referral-rewards-page"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <ReferralPageContent
                authenticated={false}
                identityKey={null}
                rewards={HOSTED_PUBLIC_REFERRAL_REWARDS.filter(
                  ({ id }) => id !== "signup-link",
                )}
              />
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Referral rewards page · member share action">
            <div
              id="referral-rewards-page-member"
              data-design-section="referral-rewards-page-member"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <ReferralPageContent
                authenticated
                identityKey="referral-design-member"
                referralSignupUrl="https://example.com/r/referral-design-member"
                rewards={HOSTED_PUBLIC_REFERRAL_REWARDS.filter(
                  ({ id }) => id !== "signup-link",
                )}
              />
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Referral rewards unavailable">
            <div
              data-design-section="referral-rewards-unavailable"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <ReferralPageContent
                authenticated={false}
                identityKey={null}
                rewards={[]}
              />
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Homepage footer with vitals, iOS app, and split link columns">
            <div
              data-design-section="homepage-footer"
              className="-mx-5 sm:-mx-8 lg:-mx-12"
              inert
            >
              <SiteFooter
                id="design-site-footer-preview"
                referralsAvailable
                vitalsMode="synthetic"
              />
            </div>
          </StudySection>
        </>
      ) : null}

      {category === "messages" ? (
        <>
          <Separator />

          <StudySection title="Clubs profiles, iMessage, and wearables">
            <ClubsPageStudy />
          </StudySection>
        </>
      ) : null}

      {category === "ops" ? (
        <>
          <Separator />

          <StudySection title="Changelog archive with explanatory visuals">
            <div data-design-section="changelog-archive">
              <ChangelogArchiveStudy />
            </div>
          </StudySection>
        </>
      ) : null}

      {category === "account" ? (
        <>
          <Separator />

          <StudySection title="Family invite link: the ticket, three promises, and every way to accept">
            <FamilyInviteJoinStudy />
          </StudySection>

          <Separator />

          <StudySection title="Sign up on Join: every stage, Family billing recovery, and the checkout return">
            <JoinInviteStudy />
          </StudySection>
        </>
      ) : null}

      {category === "health" ? (
        <>
          <Separator />

          <StudySection title="Health win link">
            <div className="flex min-h-[42rem] max-w-[26rem] flex-col overflow-hidden rounded-3xl" id="win-link" inert>
              <LinkPageSurface>
                <WinLinkView appUrl={`ai.withmurph.app://wins/${"w".repeat(43)}`} />
              </LinkPageSurface>
            </div>
          </StudySection>

          <Separator />

          <StudySection title="Connect source availability, actions, and disconnect lifecycle">
            <ConnectSourceCardStudy
              androidAppAvailable={isMurphAndroidAppEnabled(process.env)}
            />
          </StudySection>

          <Separator />

          <StudySection title="Connect in the app link: an iPhone, a computer, and the link preview">
            <ConnectLinkStudy />
          </StudySection>

          <Separator />

          <StudySection title="Connect a wearable link">
            <WearableConnectLinkStudy />
          </StudySection>

          <Separator />

          <StudySection title="Medical records link: a place, no place, and the link previews">
            <MedicalRecordsLinkStudy />
          </StudySection>

          <Separator />

          <StudySection title="Connect an app link">
            <ConnectedAppAuthorizationStudy />
          </StudySection>

          <Separator />

          <StudySection title="Take over a browser link">
            <ComputerHandoffStudy />
          </StudySection>

          <Separator />

          <StudySection title="Medical records import and recovery">
            <ClinicalRecordsConnectLauncherStudy />
          </StudySection>

          <Separator />

          <StudySection title="Zepp/Amazfit Apple Health setup">
            <ZeppAppleHealthSetupStudy />
          </StudySection>

          <Separator />

          <StudySection title="Apple Health relay wearable sources">
            <AppleHealthRelaySetupStudy />
          </StudySection>
        </>
      ) : null}

      {category === "account" ? (
        <>
          <Separator />

          <StudySection title="Account deletion exit reason">
            <AccountExitReasonStudy />
          </StudySection>

          <Separator />

          <StudySection title="Settings billing return, Portal failure, and Family sign-in handoffs">
            <SettingsAuthRequiredStudy />
          </StudySection>

          <Separator />

          <StudySection title="Subscription recovery, Family billing confirmation, Max plan comparison, sponsored billing, and exact usage status, plus Family draft recovery">
            <GroupMemberPlanStudy />
          </StudySection>

          <Separator />

          <StudySection title="Account deletion recovery">
            <AccountDeletionRecoveryStudy />
          </StudySection>
        </>
      ) : null}


      {category === "groups" ? (
        <>
          <Separator />

          <StudySection title="Group join link: names first, exact wording in Details, Leave group drawer">
            <GroupJoinStudy
              comprehensivePermissions={projectHostedVaultShareProjectionDisplays(
                resolveHostedGroupAccessOfferProjectionScopes(undefined),
              )}
            />
          </StudySection>

          <Separator />

          <StudySection title="Group start link: setup, recovery, and back to the group">
            <GroupStartStudy />
          </StudySection>

          <Separator />

          <StudySection title="Group sponsorship purchase, sponsor page, signed-out management, cancellation, and completion">
            <GroupUsageFundingStudy />
          </StudySection>

          <Separator />

          <StudySection title="Weekly game challenge invite link">
            {/* Prize, dare, variable-duration, free daily artifact, legacy and on-a-computer invite states. */}
            <GameInviteStudy />
          </StudySection>
        </>
      ) : null}

      {category === "account" ? (
        <>
          <Separator />

          <StudySection
            id="friend-invite-link"
            title="Friend’s invite link: the ticket, shared authentication, recipient claim, and signed-in recovery states"
          >
            <SignupReferralFlowStudy />
          </StudySection>

          <Separator />

          <StudySection title="Connect source signed-out actions, capabilities, availability, and disconnect lifecycle">
            <ConnectSourceCardStudy
              androidAppAvailable={isMurphAndroidAppEnabled(process.env)}
            />
          </StudySection>

          <Separator />

          <StudySection title="Overall AI usage, referral-link sharing, purchase reset, Family owner action, credits, and referrals">
            <PersonalUsageCreditOwnerStudy />
          </StudySection>
        </>
      ) : null}

      {category === "ops" ? (
        <>
          <Separator />

          <StudySection id="junction-recovery" title="Junction source recovery">
            <JunctionRecoveryStudy />
          </StudySection>

          <StudySection
            id="stalled-runtime-rechecks"
            title="Runtime rechecks and legacy-stall discovery"
          >
            <RuntimeMaintenanceStudy />
          </StudySection>

          <Separator />

          <StudySection title="Ops usage, free idle members, and recovery">
            <OpsUsageStudy />
          </StudySection>

          <Separator />

          <StudySection id="ops-blocked-numbers" title="Blocked numbers">
            <OpsBlockedNumbersStudy />
          </StudySection>

          <Separator />

          <StudySection
            id="operator-tasks"
            title="Private Murph diagnostic and direct member message"
          >
            <OpsOperatorTaskStudy />
          </StudySection>

          <Separator />

          <StudySection id="game-reports" title="Weekly game reports to review within 24 hours">
            <OpsGameReportsStudy />
          </StudySection>
        </>
      ) : null}

      {category === "ops" ? (
        <>
          <Separator />

          <StudySection title="Ops weekly growth compass with referral-link usage, sponsorship accounting, messaging activity, message volume, and monthly revenue history">
            <div inert>
              <GrowthScorecardStudy />
            </div>
          </StudySection>
        </>
      ) : null}


    </div>
  );
}

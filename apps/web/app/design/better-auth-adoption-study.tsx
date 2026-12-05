"use client";

import { Phone } from "lucide-react";
import { EmailIcon } from "@/src/components/homepage/email-icon";
import { TelegramIcon } from "@/src/components/homepage/telegram-icon";
import { HostedAuthEntryLayout } from "@/src/components/hosted-onboarding/hosted-auth-entry-layout";
import { HostedContactChannelChoice } from "@/src/components/hosted-onboarding/hosted-contact-channel-choice";
import { LinkPageScreen, LinkPageSurface } from "@/src/components/link-page/link-page-shell";
import { HostedContactCodeForm } from "@/src/components/hosted-onboarding/hosted-contact-code-form";
import { HostedInlineAuthButton } from "@/src/components/hosted-onboarding/hosted-inline-auth-button";
import { HostedAuthCompletionStatus } from "@/src/components/hosted-onboarding/hosted-first-party-auth-panel";
import { HostedLoginMethodSettingsView } from "@/src/components/settings/hosted-login-method-settings";
import { HostedSignupReferralLinkButtonView } from "@/src/components/settings/hosted-signup-referral-link-button";
import { ApprovalPasskeyStatus } from "@/src/components/settings/approval-passkey-status";
import { Button } from "@/src/components/ui/button";
import { InitialPasskeySetupView } from "@/src/components/settings/hosted-passkey-settings";
import { HostedVerificationCodeStep } from "@/src/components/hosted-onboarding/hosted-verification-code-step";

import { hostedAuthCodeEmail } from "@/src/lib/better-auth/code-email";

const exampleEmail = hostedAuthCodeEmail("012345");
const emailPreview = exampleEmail.attachments.reduce((html, attachment) => html.replace(`cid:${attachment.contentId}\"`, `data:${attachment.contentType};base64,${attachment.content}\"`), exampleEmail.html);

const verifiedAt = "2026-09-09T12:00:00Z";

const ignoreAction = () => undefined;
const ignoreProof = async () => undefined;

function AuthEntryPreview({ method }: { method: "phone" | "email" }) {
  return <div className="flex flex-col gap-4">
    <HostedAuthEntryLayout showPassiveLegalNotice alternatives={<>
      <HostedInlineAuthButton onClick={ignoreAction} icon={<TelegramIcon className="h-5 w-5" />}>Telegram</HostedInlineAuthButton>
      <HostedInlineAuthButton onClick={ignoreAction} icon={method === "phone" ? <EmailIcon className="h-5 w-5" /> : <Phone aria-hidden="true" className="h-5 w-5" />}>
        {method === "phone" ? "Email" : "Phone"}
      </HostedInlineAuthButton>
    </>}>
      <HostedContactCodeForm method={method} onSend={ignoreProof} onVerify={ignoreProof} />
    </HostedAuthEntryLayout>
  </div>;
}

export function BetterAuthAdoptionStudy() {
  return <div id="better-auth-adoption" data-design-component="better-auth-adoption" className="grid items-start gap-6 lg:grid-cols-2" inert>
    <div className="rounded-2xl border border-border bg-background p-5" data-auth-study="phone">
      <h3 className="mb-4 font-serif text-xl">Log in or sign up</h3>
      <AuthEntryPreview method="phone" />
    </div>
    <div className="rounded-2xl border border-border bg-background p-5" data-auth-study="email">
      <h3 className="mb-4 font-serif text-xl">Log in or sign up</h3>
      <AuthEntryPreview method="email" />
    </div>
    <div className="rounded-2xl border border-border bg-background p-5" data-auth-study="connections">
      <h3 className="mb-4 font-serif text-xl">Connected accounts</h3>
      <HostedLoginMethodSettingsView onSelect={ignoreAction}
        referralAction={<HostedSignupReferralLinkButtonView status="ready" onAction={() => undefined} />}
        account={{
        email: { address: "member@example.test", verifiedAt },
        phone: { number: "+12025550152", verifiedAt },
        telegram: { telegramUserId: "735001", username: "synthetic_member" }, referralIdentityKey: "synthetic-design-referral",
      }} />
    </div>
    <div className="rounded-2xl border border-border bg-background p-5" data-auth-study="unconnected">
      <h3 className="mb-4 font-serif text-xl">Connected accounts</h3>
      <HostedLoginMethodSettingsView onSelect={ignoreAction}
        referralAction={<HostedSignupReferralLinkButtonView status="ready" onAction={() => undefined} />}
        account={{ email: { address: null, verifiedAt: null }, phone: { number: null, verifiedAt: null }, telegram: { telegramUserId: null }, referralIdentityKey: "synthetic-unconnected-member" }} />
    </div>
    <div className="rounded-2xl border border-border bg-background p-5" data-auth-study="compact-code">
      <h3 className="mb-4 font-serif text-xl">Verify your phone</h3>
      <div className="space-y-3"><HostedVerificationCodeStep size="compact" autoFocus={false} code="" description="We texted the latest code to •••• 0152."
        disabled={false} pendingAction={null} primaryActionLabel="Verify phone" primaryActionPendingLabel="Finishing..."
        onCodeChange={() => undefined} onResendCode={() => undefined} onSubmit={() => undefined} /></div>
    </div>
    <div className="rounded-2xl border border-border bg-background p-5" data-auth-study="signing-in">
      <h3 className="mb-4 font-serif text-xl">Log in or sign up</h3>
      <HostedAuthCompletionStatus />
    </div>
    <div className="rounded-2xl border border-border bg-background p-5" data-auth-study="initial-passkey">
      <h3 className="mb-4 font-serif text-xl">Security</h3>
      <InitialPasskeySetupView enrollmentEnabled pending={false} registered={false} error={null} onEnroll={() => undefined} />
    </div>
    <div className="flex min-h-[46rem] flex-col overflow-hidden rounded-[2rem] bg-[#1C1915]" data-auth-study="messaging">
      <LinkPageSurface>
        <LinkPageScreen
          actions={<HostedContactChannelChoice
            phone={<HostedContactCodeForm method="phone" onSend={ignoreProof} onVerify={ignoreProof} />}
            telegram={<HostedInlineAuthButton onClick={ignoreAction} icon={<TelegramIcon className="h-5 w-5" />}>Connect Telegram</HostedInlineAuthButton>}
          />}
          announceDetail={false}
          detail="Add your phone or Telegram so Murph can message you."
          title="How should Murph reach you?"
        />
      </LinkPageSurface>
    </div>
    <div className="overflow-hidden rounded-2xl border border-border" data-auth-study="code-email">
      <iframe title="Sign-in code email" srcDoc={emailPreview} sandbox="" className="h-[650px] w-full border-0" />
    </div>
    <div className="rounded-2xl border border-border bg-background p-5" data-auth-study="recovery">
      <h3 className="mb-4 font-serif text-xl">Security</h3>
      <ApprovalPasskeyStatus action={<Button type="button" size="sm" variant="ghost" onClick={ignoreAction}>Recovery key</Button>} />
    </div>
  </div>;
}

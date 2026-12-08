import "server-only";
import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { hostedAuthTransactionAdapter } from "../better-auth/adapter";
import { prepareHostedBoundLogin } from "../better-auth/bound-reauthentication";
import { readHostedPrimaryAuthenticationFactor, type HostedPrimaryAuthenticationFactor } from "../better-auth/primary-factor";
import { assertHostedBetterAuthIssuanceEnabled } from "../better-auth/config";
import { credentialRecordOptions } from "../better-auth/credential-change";
import { prepareHostedAuthSessionSet } from "../better-auth/session-limit";
import { runWithFreshHostedDomainRootUnwrapCache, runWithHostedDomainRootProviderCallsDisabled } from "../hosted-crypto/domain-root-unwrap-cache";
import { assertHostedAppSessionCurrentTx, type HostedAppSession } from "../hosted-onboarding/app-session";
import { hostedOnboardingError } from "../hosted-onboarding/errors";
import { lockHostedMemberRow, HOSTED_ONBOARDING_TRANSACTION_OPTIONS } from "../hosted-onboarding/shared";
import { prepareApprovalPasskeyWrite, readApprovalPasskeyState } from "./passkey-store";
import { approvalPasskeyStatus, readHostedSecureApprovalStatus } from "./secure-approval-status";
import { requireApprovalPasskeyEnrollmentEnabled } from "./passkey-rollout";
import { isSensitiveActionToken, type HostedSecureApprovalStatus } from "./shared";
import { buildSensitiveActionMessage, consumeSensitiveActionChallengeTx, createSensitiveActionChallengeMaterial, requireSensitiveActionOrigin } from "./server";
import { approvalPasskeyRegistrationOptions, verifyApprovalPasskeyRegistration } from "./webauthn";

export const INITIAL_APPROVAL_ENROLLMENT_KIND = "approval.passkey.initial-enrollment";
type Input = { prisma: PrismaClient; request: Request; session: HostedAppSession };

export async function isInitialApprovalEnrollmentEligible(prisma: PrismaClient, session: HostedAppSession, status?: HostedSecureApprovalStatus): Promise<boolean> {
  const memberId = session.member.id;
  const approval = status ?? await readHostedSecureApprovalStatus({ memberId, prisma });
  return approval.method === "initial" && hasEnrollmentUser(prisma, memberId);
}

async function hasEnrollmentUser(prisma: Prisma.TransactionClient, memberId: string): Promise<boolean> {
  const user = await prisma.hostedAuthRecord.findUnique({
    where: { model_id: { model: "user", id: memberId } }, select: { memberId: true },
  });
  return user?.memberId === memberId;
}

function requireFreshPrimary(session: HostedAppSession, credentialsChangedAt?: unknown) {
  assertHostedBetterAuthIssuanceEnabled();
  requireApprovalPasskeyEnrollmentEnabled();
  const age = Date.now() - (session.primaryAuthenticatedAt?.getTime() ?? Number.NaN);
  if (!session.authProof || !Number.isFinite(age) || age < 0 || age > 5 * 60_000
    || (credentialsChangedAt instanceof Date && credentialsChangedAt > session.primaryAuthenticatedAt!)) {
    throw freshPhoneOrTelegramRequired();
  }
}

// The assistant can read a connected inbox, so an email code alone never
// establishes the first passkey: the fresh sign-in must be by phone or Telegram.
// Missing or unrecognized factor evidence (older sessions) is ineligible.
function requirePhoneOrTelegram(factor: HostedPrimaryAuthenticationFactor | null) {
  if (factor !== "phone" && factor !== "telegram") throw freshPhoneOrTelegramRequired();
}

async function prepareRepair(input: Input) {
  // Check the non-replaceable boundary before asking for a different factor.
  const state = await readApprovalPasskeyState({ memberId: input.session.member.id, prisma: input.prisma })
    .catch(() => { throw changed(); });
  if (!await isInitialApprovalEnrollmentEligible(input.prisma, input.session, approvalPasskeyStatus(state))) throw changed();
  requireFreshPrimary(input.session);
  const bound = await prepareHostedBoundLogin(input.prisma, input.session.member.id);
  const factor = await readHostedPrimaryAuthenticationFactor(input.prisma, input.session.sessionId);
  requirePhoneOrTelegram(factor);
  requireFreshPrimary(input.session, bound.current.user.credentialsChangedAt);
  const origin = requireSensitiveActionOrigin();
  const bindingHash = digest(JSON.stringify([
    "murph-initial-approval-enrollment-v2", input.session.member.id, input.session.sessionId,
    input.session.primaryAuthenticatedAt!.toISOString(), factor, bound.fingerprint,
    ...(state.encrypted === null ? [] : [state.encrypted]),
  ]));
  const sessions = await prepareHostedAuthSessionSet(input.prisma, input.session.member.id);
  return { bound, origin, bindingHash, factor, sessions, state };
}

async function assertRepairCurrentTx(input: Input, prepared: Awaited<ReturnType<typeof prepareRepair>>, tx: Prisma.TransactionClient) {
  await lockHostedMemberRow(tx, input.session.member.id);
  await assertHostedAppSessionCurrentTx({ memberId: input.session.member.id, prisma: tx,
    request: input.request, sessionId: input.session.sessionId, authProof: input.session.authProof });
  requireFreshPrimary(input.session);
  requirePhoneOrTelegram(prepared.factor);
  await prepared.bound.assertCurrentTx(tx);
  await prepared.sessions.assertCurrentTx(tx);
  if (!await hasEnrollmentUser(tx, input.session.member.id)) throw changed();
  const current = await tx.hostedMemberApprovalCredentials.findUnique({
    where: { memberId: prepared.state.memberId }, select: { credentialsEncrypted: true, recoveryHashEncrypted: true },
  });
  if ((current?.credentialsEncrypted ?? null) !== prepared.state.encrypted
    || (current && current.recoveryHashEncrypted !== null)) throw changed();
}

export async function createInitialApprovalEnrollmentOptions(input: Input) {
  return runWithFreshHostedDomainRootUnwrapCache(async () => {
    const prepared = await prepareRepair(input);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 5 * 60_000);
    const material = createSensitiveActionChallengeMaterial({
      bindingHash: prepared.bindingHash, expiresAt, kind: INITIAL_APPROVAL_ENROLLMENT_KIND, origin: prepared.origin,
    });
    const options = await approvalPasskeyRegistrationOptions({ credentials: [], memberId: input.session.member.id,
      message: material.response.message, origin: prepared.origin });
    await input.prisma.$transaction((tx) => runWithHostedDomainRootProviderCallsDisabled(async () => {
      await assertRepairCurrentTx(input, prepared, tx);
      // One pending repair per member; a new attempt supersedes abandoned setup.
      await tx.hostedSensitiveActionChallenge.deleteMany({ where: { memberId: input.session.member.id, kind: INITIAL_APPROVAL_ENROLLMENT_KIND } });
      await tx.hostedSensitiveActionChallenge.create({ data: {
        bindingHash: prepared.bindingHash, createdAt: now, expiresAt, kind: INITIAL_APPROVAL_ENROLLMENT_KIND,
        memberId: input.session.member.id, tokenHash: material.tokenHash,
      } });
    }), HOSTED_ONBOARDING_TRANSACTION_OPTIONS);
    return { options, token: material.response.token };
  });
}

export async function registerInitialApprovalEnrollment(input: Input & { token: unknown; response: RegistrationResponseJSON }): Promise<void> {
  return runWithFreshHostedDomainRootUnwrapCache(async () => {
    const prepared = await prepareRepair(input);
    if (!isSensitiveActionToken(input.token)) throw changed();
    const tokenHash = digest(input.token);
    const challenge = await input.prisma.hostedSensitiveActionChallenge.findUnique({ where: { tokenHash } });
    if (!challenge || challenge.memberId !== input.session.member.id || challenge.kind !== INITIAL_APPROVAL_ENROLLMENT_KIND
      || challenge.bindingHash !== prepared.bindingHash || challenge.expiresAt <= new Date()) throw changed();
    const message = buildSensitiveActionMessage({ bindingHash: prepared.bindingHash, kind: INITIAL_APPROVAL_ENROLLMENT_KIND,
      expiresAt: challenge.expiresAt, origin: prepared.origin, token: input.token });
    const credential = await verifyApprovalPasskeyRegistration({ message, origin: prepared.origin, response: input.response })
      .catch(() => { throw hostedOnboardingError({ code: "SENSITIVE_ACTION_REGISTRATION_INVALID", httpStatus: 403,
        message: "Your passkey could not be verified. Please try again." }); });
    const memberId = input.session.member.id;
    if (prepared.state.credentials.some(({ id }) => id === credential.id)) throw changed();
    const credentialWrite = await prepareApprovalPasskeyWrite({ credentials: [credential], prisma: input.prisma,
      state: prepared.state });
    const options = credentialRecordOptions(input.prisma);
    await input.prisma.$transaction((tx) => runWithHostedDomainRootProviderCallsDisabled(async () => {
      await assertRepairCurrentTx(input, prepared, tx);
      await consumeSensitiveActionChallengeTx({ prisma: tx, challenge: {
        ...challenge, kind: INITIAL_APPROVAL_ENROLLMENT_KIND, credentialWrite, passkeys: [credential],
      } });
      // Keep this freshly proved session and revoke all other first-party
      // sessions using the same owners as saved-key recovery.
      const now = new Date();
      const adapter = hostedAuthTransactionAdapter(input.prisma, tx, options);
      const updated = await adapter.update({ model: "user", where: [{ field: "id", value: memberId }],
        update: { credentialsChangedAt: now, updatedAt: now } });
      if (!updated) throw changed();
      await adapter.deleteMany({ model: "session", where: [
        { field: "userId", value: memberId }, { field: "id", operator: "ne", value: input.session.sessionId },
      ] });
    }), HOSTED_ONBOARDING_TRANSACTION_OPTIONS);
  });
}

function digest(value: string) { return createHash("sha256").update(value).digest("hex"); }
function freshPhoneOrTelegramRequired() { return hostedOnboardingError({ code: "SENSITIVE_ACTION_FRESH_LOGIN_REQUIRED", httpStatus: 403,
  message: "Sign in with your phone or Telegram, then add your Murph passkey." }); }
function changed() { return hostedOnboardingError({ code: "SENSITIVE_ACTION_CREDENTIALS_CHANGED", httpStatus: 409,
  message: "Passkey setup changed or expired. Check your passkey in Settings and try again." }); }

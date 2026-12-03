import { athenaNonce, verifyAthenaIdToken } from "./athena-oidc";
import { clinicalGrantProfileSchema, isAthenaProfile, isOracleProfile, type ClinicalGrantProfile } from "./grant-profile";
import { ATHENA_INTEGRATION, ATHENA_ENDPOINT_TRUST, athenaPatientMatchesPractice, isAthenaBase, resolveAthenaStart, resolveAthenaAuth } from "./athena-integration";
import { buildAthenaRetrievalPlan } from "./athena-policy";
import { namedAthenaPractice } from "./athena-directory";
import { classifyClinicalRun, closeClinicalRunTx, lifecycleRunSelect } from "./run-lifecycle";
import { ContractValidationError } from "@murphai/contracts/validation-error";
import "server-only";
import { assertClinicalProcessorAdmission } from "./processor-registry";

import { isDeviceSyncAppConnectReturn, type DeviceSyncAppConnectReturn } from "@murphai/device-syncd/types";
import { assertHostedNativeMemberAuthCurrentTx, type HostedNativeMemberAuth } from "../better-auth/native-auth";
import { assertActiveHostedMemberAccessAllowed } from "../hosted-onboarding/member-access";
import { buildHostedDeviceSyncAppCompletionProof, readHostedDeviceSyncAppCompletionProofError } from "../device-sync/browser-callback-proof";
import { clinicalOAuthErrorName, isClinicalRecordsControlPlaneError } from "./errors";
import { CLINICAL_CODE_LIMIT } from "./return-query";
import { hasImportCapacity, countedSourceFilter } from "./source-state";
import { prepareClinicalPersistentAccess } from "./persistent-access";

import * as z from "@murphai/contracts/zod-runtime";
import { resolveSavedEpicAuth, resolveEpicClient } from "./epic-import-config";
import {
  isOracleFhirBaseUrl,
  requireOracleSmartEndpoint,
  resolveOracleClientAuth,
  resolveOracleStart,
} from "./oracle-integration";
import { buildOracleRetrievalPlan } from "./oracle-policy";

import { lockHostedMemberRow, readHostedMemberSuspensionAfterLockTx } from "../hosted-onboarding/shared";

import { createHash, randomBytes } from "node:crypto";

import { hashClinicalFhirPatientId } from "@murphai/clinical-records";
import { CLINICAL_RECORD_MAX_SOURCES } from "./client-contracts";
import { getHostedCryptoDomainForLane } from "@murphai/runtime-state";
import type { Prisma } from "@prisma/client";

import { runWithHostedDomainRootUnwrapCache } from "../hosted-crypto/domain-root-unwrap-cache";
import { unwrapHostedDomainRootForWeb } from "../hosted-crypto/domain-root-store";
import { assertHostedOnboardingMutationOrigin } from "../hosted-onboarding/csrf";
import {
  requireActiveHostedAppSessionFromRequest,
  type HostedAppSession,
} from "../hosted-onboarding/app-session";
import { resolveHostedPublicBaseUrl } from "../hosted-web/public-url";
import { assertHostedLaunchRequiredConsentGranted } from "../legal/consent";
import { getPrisma } from "../prisma";
import {
  claimClinicalRecordConnectIntentForStart,
  completeClinicalRecordConnectIntent,
  releaseClinicalRecordConnectIntentStart,
} from "./connect-intents";
import { clinicalRecordsError } from "./errors";
import {
  type ClinicalProviderDirectoryEntry,
} from "./provider-directory";
import { isCanonicalPublicHttpsUrl } from "./provider-directory-artifact";
import { resolveClinicalProviderDirectoryEntry } from "./provider-directory-store";
import {
  openClinicalConnectionFhirBaseUrl,
  openClinicalConnectionSecret,
  openClinicalOauthVerifier,
  sealClinicalConnectionFhirBaseUrl,
  sealClinicalConnectionSecret,
  sealClinicalOauthVerifier,
  toClinicalJsonArray,
} from "./secrets";
import {
  buildSmartAuthorizationUrl,
  createSmartPkce,
  createSmartState,
  discoverSmartConfiguration,
  exchangeSmartAuthorizationCode,
  normalizeSmartStateHash,
  requirePinnedEndpoint,
  readGrantedSmartResourceTypes,
} from "./smart";
import {
  appendClinicalRetrievalWakeTx,
  signalClinicalRetrievalWake,
} from "./retrieval";
import {
  buildEpicBetaRetrievalPlan,
  EPIC_BETA_FHIR_PAGE_COUNT,
} from "./epic-policy";

const OAUTH_SESSION_TTL_MS = 10 * 60 * 1_000;
const CLINICAL_CONNECTION_ID_PREFIX = "crc_";
const CLINICAL_RETRIEVAL_RUN_ID_PREFIX = "crr_";
const PINNED_ENDPOINT_SELECT = { id: true, fhirBaseHash: true, fhirBaseUrlEncrypted: true } as const;

const authorizationBinding = z.object({
  version: z.literal(1), verifier: z.string().min(1).max(128), profile: clinicalGrantProfileSchema,
  brandName: z.string().min(1).max(160), fhirBaseUrl: z.string().url().max(2048),
  resourceTypes: z.array(z.string().min(1).max(80)).min(1).max(100),
}).strict();

export async function startClinicalRecordConnection(input: {
  claim: string;
  fetchImpl?: typeof fetch;
  providerDirectoryEntryId: string;
  request: Request;
}): Promise<{ authorizationUrl: string; expiresAt: string }> {
  assertHostedOnboardingMutationOrigin(input.request);
  const auth = await requireActiveHostedAppSessionFromRequest(input.request);
  const { authorizationUrl, expiresAt } = await startAuthorization({
    auth, claim: input.claim, fetchImpl: input.fetchImpl,
    providerDirectoryEntryId: input.providerDirectoryEntryId, appReturn: null, origin: new URL(input.request.url).origin,
  });
  return { authorizationUrl, expiresAt };
}

export async function startNativeAuthorization(input: {
  auth: HostedNativeMemberAuth; appReturn: DeviceSyncAppConnectReturn; providerDirectoryEntryId: string; origin: string;
  practiceName?: string | null;
}) {
  const { authorizationUrl, state, createdAt } = await startAuthorization({ ...input, claim: null });
  return { authorizationUrl, completionProof: buildHostedDeviceSyncAppCompletionProof({
    memberId: input.auth.member.id, sessionId: input.auth.sessionId, provider: "clinical-records", state, now: createdAt,
  }) };
}

type AuthorizationStart = {
  auth: HostedAppSession | HostedNativeMemberAuth; origin: string; appReturn: DeviceSyncAppConnectReturn | null;
  claim: string | null; providerDirectoryEntryId: string; fetchImpl?: typeof fetch;
  /** The practice the member picked, as search titled it. */
  practiceName?: string | null;
};

/** A source's pinned-base open and the verifier seal share one domain-root unwrap. */
function startAuthorization(input: AuthorizationStart) {
  return runWithHostedDomainRootUnwrapCache(() => startAuthorizationInScope(input));
}

async function startAuthorizationInScope(input: AuthorizationStart) {
  const { auth } = input;
  const prisma = getPrisma();
  await assertHostedLaunchRequiredConsentGranted({ memberId: auth.member.id, prisma });
  const found = requireProviderEntry(input.providerDirectoryEntryId, auth.member.id);
  const existing = await assertClinicalRecordConnectionAvailable({
    memberId: auth.member.id,
    providerDirectoryEntryId: found.id,
  });
  const entry = namedSourceEntry(found, input.practiceName, existing);
  const provider = await withPinnedEndpoint(entry, auth.member.id, existing);
  const publicBaseUrl = resolveHostedPublicBaseUrl() ?? input.origin;
  // The public sandbox registration predates the hosted callback path.
  const callbackPath = provider.id === "epic-sandbox" && publicBaseUrl === "https://127.0.0.1:8443"
    ? "/callback" : "/api/clinical-records/oauth/callback";
  const redirectUri = new URL(callbackPath, `${publicBaseUrl}/`).toString();
  const configuration = provider.sourceSystem === "cerner-fhir"
    ? resolveOracleStart(provider, auth.member.id, redirectUri)
    : provider.sourceSystem === "athena-fhir"
      ? resolveAthenaStart(provider, auth.member.id, redirectUri, input.appReturn !== null)
      : resolveEpicClient(provider, input.appReturn === null ? "browser-start" : "native-start");
  const { clientId } = configuration.auth;
  if (configuration.auth.method === "private_key_jwt") await assertClinicalProcessorAdmission(auth.member.id, prisma);
  const intent = input.claim === null ? null : await claimClinicalRecordConnectIntentForStart({
    claim: input.claim,
    memberId: auth.member.id,
    providerDirectoryEntryId: provider.id,
  });

  try {
    const smart = await discoverSmartConfiguration({
      ...("endpointTrust" in configuration && { endpointTrust: configuration.endpointTrust, permissionVersion: configuration.permissionVersion }),
      requestOfflineAccess: configuration.auth.method !== "public",
      fetchImpl: input.fetchImpl,
      fhirBaseUrl: provider.fhirBaseUrl,
      requestedBaseScopes: provider.requestedBaseScopes,
      resourceTypes: configuration.resourceTypes,
    });
    const pkce = createSmartPkce();
    const state = createSmartState(input.appReturn);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + OAUTH_SESSION_TTL_MS);
    const codeVerifierEncrypted = await sealClinicalOauthVerifier({
      memberId: auth.member.id,
      stateHash: state.stateHash,
      // Vendor profiles bind the exact environment and registration through callback and refresh.
      value: "integration" in configuration.profile || process.env.CLINICAL_RECORDS_WRITE_GRANT_PROFILES === "1"
        ? JSON.stringify({ version: 1, verifier: pkce.verifier, profile: configuration.profile,
          brandName: provider.brandName, fhirBaseUrl: provider.fhirBaseUrl, resourceTypes: configuration.resourceTypes })
        : pkce.verifier,
    });

    const data = {
      clientId: "integration" in configuration.profile ? configuration.profile.integration : clientId,
      codeVerifierEncrypted,
      appReturn: input.appReturn,
      connectIntentClaimHash: intent?.claimHash ?? null,
      createdAt: now,
      expiresAt,
      fhirBaseHash: createHash("sha256").update(provider.fhirBaseUrl).digest("hex"),
      memberId: auth.member.id,
      providerDirectoryEntryId: provider.id,
      redirectUri,
      requestedScopesJson: toClinicalJsonArray(smart.requestedScopes),
      stateHash: state.stateHash,
      tokenEndpoint: smart.tokenEndpoint,
      webSessionId: auth.sessionId,
    };
    if ("credential" in auth) {
      await prisma.$transaction(async tx => {
        await lockHostedMemberRow(tx, auth.member.id);
        await assertNativeClinicalAdmission(auth, tx);
        await tx.clinicalRecordOauthSession.create({ data });
      });
    } else {
      await prisma.clinicalRecordOauthSession.create({ data });
    }

    return {
      authorizationUrl: provider.sourceSystem === "athena-fhir"
        ? new URL(`/api/clinical-records/athena/login?state=${encodeURIComponent(state.state)}`, redirectUri).href
        : buildSmartAuthorizationUrl({
        authorizationEndpoint: smart.authorizationEndpoint,
        audience: provider.fhirBaseUrl,
        challenge: pkce.challenge,
        clientId,
        redirectUri,
        requestedScopes: smart.requestedScopes,
        state: state.state,
      }),
      expiresAt: expiresAt.toISOString(),
      state: state.state,
      createdAt: now,
    };
  } catch (error) {
    if (intent) await releaseClinicalRecordConnectIntentStart({
      claimHash: intent.claimHash,
      memberId: auth.member.id,
    });
    throw error;
  }
}

/** Opens the login button only for an active, native athenahealth authorization. */
export async function readAthenaLoginDestination(state: string): Promise<string | null> {
  const stateHash = normalizeSmartStateHash(state);
  if (!stateHash) return null;
  const session = await getPrisma().clinicalRecordOauthSession.findUnique({
    where: { stateHash },
    select: { appReturn: true, clientId: true, codeVerifierEncrypted: true, consumedAt: true, expiresAt: true,
      fhirBaseHash: true, memberId: true, providerDirectoryEntryId: true, redirectUri: true, requestedScopesJson: true },
  });
  if (!session?.appReturn || session.clientId !== ATHENA_INTEGRATION || session.consumedAt || session.expiresAt <= new Date()) return null;
  const opened = await openClinicalOauthVerifier({ encrypted: session.codeVerifierEncrypted, memberId: session.memberId, stateHash });
  const saved = authorizationBinding.parse(JSON.parse(opened));
  if (!isAthenaProfile(saved.profile) || hashClinicalFhirBaseUrl(saved.fhirBaseUrl) !== session.fhirBaseHash) return null;
  const provider = { id: session.providerDirectoryEntryId, fhirBaseUrl: saved.fhirBaseUrl };
  const auth = resolveAthenaAuth(saved.profile, provider, session);
  return buildSmartAuthorizationUrl({
    authorizationEndpoint: new URL("/oauth2/v1/authorize", saved.fhirBaseUrl).href,
    audience: saved.fhirBaseUrl, clientId: auth.clientId, redirectUri: session.redirectUri, state,
    challenge: createHash("sha256").update(saved.verifier).digest("base64url"), nonce: athenaNonce(saved.verifier),
    requestedScopes: parseStoredStringArray(session.requestedScopesJson, "requested SMART scopes"),
  });
}

export async function finishClinicalRecordAuthorization(input: {
  code: string | null;
  fetchImpl?: typeof fetch;
  providerDenied: boolean;
  providerError: boolean;
  request: Request;
  state: string;
}): Promise<{ connectionId: string; retrievalRunId: string }> {
  const auth = await requireActiveHostedAppSessionFromRequest(input.request);
  return finishAuthorization({ auth, code: input.code, state: input.state, providerDenied: input.providerDenied,
    providerError: input.providerError, fetchImpl: input.fetchImpl });
}

export async function readClinicalCallbackAppReturn(state: string) {
  const stateHash = normalizeSmartStateHash(state);
  if (!stateHash) return null;
  const session = await getPrisma().clinicalRecordOauthSession.findUnique({ where: { stateHash }, select: { appReturn: true } });
  if (session?.appReturn == null) return null;
  if (!isDeviceSyncAppConnectReturn(session.appReturn)) throw invalidOauthStateError();
  return session.appReturn;
}

export async function completeNativeAuthorization(auth: HostedNativeMemberAuth, query: URLSearchParams, completionProof: string) {
  const state = query.get("state") ?? "";
  const proofError = readHostedDeviceSyncAppCompletionProofError({
    memberId: auth.member.id, sessionId: auth.sessionId, provider: "clinical-records", state, completionProof,
  });
  if (proofError === "CALLBACK_PROOF_EXPIRED") return "expired" as const;
  if (proofError) throw clinicalRecordsError({ code: "CALLBACK_PROOF_INVALID", httpStatus: 400, message: "Invalid completion proof." });
  try {
    await finishAuthorization({ auth, state, code: query.get("code"),
      providerDenied: query.get("error") === "access_denied", providerError: query.has("error") });
    return "connected" as const;
  } catch (error) {
    if (!isClinicalRecordsControlPlaneError(error)) throw error;
    if (error.code !== "CLINICAL_RECORD_AUTHORIZATION_DECLINED" && error.code !== "CLINICAL_RECORD_OAUTH_STATE_REPLAYED") {
      console.warn("Native clinical authorization did not complete.", {
        eventCode: "clinical_native_completion_failed", errorCode: error.code,
        ...(query.has("error") && { oauthError: clinicalOAuthErrorName(query.get("error")) }),
      });
    }
    switch (error.code) {
      case "CLINICAL_RECORD_OAUTH_STATE_REPLAYED": return null;
      case "CLINICAL_RECORD_AUTHORIZATION_FAILED": return query.get("error") === "login_required" ? "sign_in_required" as const : "failed" as const;
      case "CLINICAL_RECORD_AUTHORIZATION_DECLINED": return "canceled" as const;
      case "CLINICAL_RECORD_OAUTH_STATE_MISSING": return "expired" as const;
      case "CLINICAL_RECORD_OAUTH_STATE_EXPIRED": return "expired" as const;
      case "CLINICAL_RECORD_CONNECTION_ALREADY_EXISTS": return "already_connected" as const;
      case "CLINICAL_RECORD_PATIENT_BINDING_CHANGED": return "different_person" as const;
      case "CLINICAL_RECORD_SMART_SCOPES_INSUFFICIENT": return "not_enough_access" as const;
      case "CLINICAL_RECORD_SMART_REAUTH_REQUIRED": return "sign_in_required" as const;
      case "CLINICAL_RECORD_SOURCE_LIMIT_REACHED": return "too_many_sources" as const;
      default: return "failed" as const;
    }
  }
}

async function finishAuthorization(input: {
  auth: HostedAppSession | HostedNativeMemberAuth; code: string | null; state: string;
  providerDenied: boolean; providerError: boolean; fetchImpl?: typeof fetch;
}) {
  const { auth } = input;
  const session = await consumeClinicalOauthSession({ auth, state: input.state });
  await assertHostedLaunchRequiredConsentGranted({ memberId: auth.member.id, prisma: getPrisma() });

  if (input.providerDenied || input.providerError || !input.code) {
    if (session.connectIntentClaimHash) await completeClinicalRecordConnectIntent({
      claimHash: session.connectIntentClaimHash,
      memberId: auth.member.id,
      now: new Date(),
    });
    throw clinicalRecordsError({
      code: input.providerDenied
        ? "CLINICAL_RECORD_AUTHORIZATION_DECLINED"
        : "CLINICAL_RECORD_AUTHORIZATION_FAILED",
      httpStatus: input.providerDenied ? 400 : 502,
      message: input.providerDenied
        ? "The provider did not authorize Clinical Records access."
        : "The provider could not complete Clinical Records authorization.",
    });
  }

  // The verifier and a source's pinned base open under one domain-root unwrap.
  const { saved, verifier, configuration } = await runWithHostedDomainRootUnwrapCache(async () => {
    const opened = await openClinicalOauthVerifier({
      encrypted: session.codeVerifierEncrypted, memberId: auth.member.id, stateHash: session.stateHash,
    });
    const saved = opened.startsWith("{") ? authorizationBinding.parse(JSON.parse(opened)) : null;
    const stored = { clientId: session.clientId, grant: "callback" as const };
    const configuration = await (async () => {
      if (!saved) {
        const entry = requireProviderEntry(session.providerDirectoryEntryId);
        if (entry.sourceSystem !== "epic-fhir") throw providerConfigurationChangedError();
        // An unbound session started at the source's pinned base whenever the source already existed.
        const provider = await withPinnedEndpoint(entry, auth.member.id, await getPrisma().clinicalRecordConnection.findUnique({
          where: { memberId_providerDirectoryEntryId: { memberId: auth.member.id, providerDirectoryEntryId: entry.id } },
          select: PINNED_ENDPOINT_SELECT,
        }));
        return { ...resolveEpicClient(provider, stored), provider };
      }
      const provider = { id: session.providerDirectoryEntryId, brandName: saved.brandName, fhirBaseUrl: saved.fhirBaseUrl };
      // The saved profile, not the current directory, selects the integration.
      if (isAthenaProfile(saved.profile)) {
        return { auth: resolveAthenaAuth(saved.profile, provider, { ...stored, redirectUri: session.redirectUri }), resourceTypes: saved.resourceTypes,
          hospitalApprovedImports: false, provider: { ...provider, sourceSystem: "athena-fhir" as const } };
      }
      if (isOracleProfile(saved.profile)) {
        return { auth: resolveOracleClientAuth(saved.profile, provider, { ...stored, redirectUri: session.redirectUri }), resourceTypes: saved.resourceTypes,
          hospitalApprovedImports: false, provider: { ...provider, sourceSystem: "cerner-fhir" as const } };
      }
      if (provider.id.startsWith("oracle-") || provider.id.startsWith("athena-")) throw providerConfigurationChangedError();
      return { auth: resolveSavedEpicAuth(session.providerDirectoryEntryId, stored, saved.profile),
        resourceTypes: saved.resourceTypes, hospitalApprovedImports: saved.profile.hospitalApproved,
        provider: { ...provider, sourceSystem: "epic-fhir" as const } };
    })();
    return { saved, verifier: saved?.verifier ?? opened, configuration };
  });
  const { provider } = configuration;
  if (hashClinicalFhirBaseUrl(provider.fhirBaseUrl) !== session.fhirBaseHash) throw providerConfigurationChangedError();
  const fhirBase = new URL(provider.fhirBaseUrl);
  if (provider.sourceSystem === "cerner-fhir") requireOracleSmartEndpoint("token", session.tokenEndpoint, fhirBase);
  else if (provider.sourceSystem === "athena-fhir") ATHENA_ENDPOINT_TRUST.token(session.tokenEndpoint, fhirBase);
  else requirePinnedEndpoint(session.tokenEndpoint, fhirBase, "token endpoint");
  if (configuration.auth.method === "private_key_jwt") await assertClinicalProcessorAdmission(auth.member.id, getPrisma());
  const requestedScopes = parseStoredStringArray(session.requestedScopesJson, "requested SMART scopes");
  const token = await exchangeSmartAuthorizationCode({
    ...(provider.sourceSystem === "athena-fhir" && { validateIdToken: (value: unknown) =>
      verifyAthenaIdToken({ value, base: provider.fhirBaseUrl, nonce: athenaNonce(verifier),
        clientId: configuration.auth.clientId, fetchImpl: input.fetchImpl }) }),
    auth: configuration.auth,
    code: normalizeAuthorizationCode(input.code),
    fetchImpl: input.fetchImpl,
    redirectUri: session.redirectUri,
    requestedScopes,
    tokenEndpoint: session.tokenEndpoint,
    verifier,
  });
  if (provider.sourceSystem === "athena-fhir" && !athenaPatientMatchesPractice(provider.fhirBaseUrl, token.patientId)) {
    throw clinicalRecordsError({ code: "CLINICAL_RECORD_SMART_TOKEN_INVALID", httpStatus: 502,
      message: "The provider returned a patient from a different practice." });
  }
  const resourceTypes = readGrantedSmartResourceTypes(token.grantedScopes, configuration.resourceTypes);
  if (!resourceTypes.includes("Patient") || resourceTypes.length < 2) {
    throw clinicalRecordsError({
      code: "CLINICAL_RECORD_SMART_SCOPES_INSUFFICIENT",
      httpStatus: 502,
      message: "The provider did not grant enough Clinical Records permissions.",
    });
  }
  const persisted = await runWithHostedDomainRootUnwrapCache(() => persistClinicalConnection({
    nativeAuth: "credential" in auth ? auth : null,
    stateHash: session.stateHash,
    connectIntentClaimHash: session.connectIntentClaimHash,
    fhirBaseHash: session.fhirBaseHash,
    memberId: auth.member.id,
    now: new Date(),
    provider,
    requestedScopes,
    resourceTypes,
    hospitalApprovedImports: configuration.hospitalApprovedImports,
    requiresProcessorApprovals: configuration.auth.method === "private_key_jwt",
    clientId: session.clientId,
    tokenEndpoint: session.tokenEndpoint,
    profile: saved?.profile,
    authorizationStartedAt: session.createdAt,
    token,
  }));
  await signalClinicalRetrievalWake(persisted.wake);
  return {
    connectionId: persisted.connectionId,
    retrievalRunId: persisted.retrievalRunId,
  };
}

async function consumeClinicalOauthSession(input: {
  auth: HostedAppSession | HostedNativeMemberAuth;
  now?: Date;
  state: string;
}) {
  const now = input.now ?? new Date();
  const stateHash = normalizeSmartStateHash(input.state);
  if (!stateHash) throw invalidOauthStateError();

  return getPrisma().$transaction(async (tx) => {
    // Retention uses SKIP LOCKED. Acquire the exact callback owner before the
    // replay decision so cleanup either wins first and leaves this missing, or
    // skips a live consumer until its consume mark commits.
    await tx.$queryRaw<Array<{ stateHash: string }>>`
      SELECT oauth_session."state_hash" AS "stateHash"
      FROM "clinical_record_oauth_session" AS oauth_session
      WHERE oauth_session."state_hash" = ${stateHash}
      FOR UPDATE OF oauth_session
    `;
    const session = await tx.clinicalRecordOauthSession.findUnique({ where: { stateHash } });
    if (!session) {
      if ("credential" in input.auth) throw clinicalRecordsError({
        code: "CLINICAL_RECORD_OAUTH_STATE_MISSING", httpStatus: 410, message: "The authorization session is no longer available.",
      });
      throw invalidOauthStateError();
    }
    if (
      (session.appReturn != null) !== ("credential" in input.auth)
      || session.memberId !== input.auth.member.id
      || session.webSessionId !== input.auth.sessionId
    ) throw invalidOauthStateError();
    if (session.consumedAt && (session.appReturn != null || session.expiresAt > now)) {
      throw clinicalRecordsError({
        code: "CLINICAL_RECORD_OAUTH_STATE_REPLAYED",
        httpStatus: 409,
        message: "The provider authorization callback was already handled.",
      });
    }
    if (session.expiresAt.getTime() <= now.getTime()) {
      throw clinicalRecordsError({
        code: "CLINICAL_RECORD_OAUTH_STATE_EXPIRED",
        httpStatus: 410,
        message: "The provider authorization session expired.",
      });
    }
    const consumed = await tx.clinicalRecordOauthSession.updateMany({
      data: { consumedAt: now },
      where: { consumedAt: null, stateHash },
    });
    if (consumed.count !== 1) {
      throw clinicalRecordsError({
        code: "CLINICAL_RECORD_OAUTH_STATE_REPLAYED",
        httpStatus: 409,
        message: "The provider authorization callback was already handled.",
      });
    }
    return session;
  });
}

async function persistClinicalConnection(input: {
  profile?: ClinicalGrantProfile;
  clientId: string;
  tokenEndpoint: string;
  hospitalApprovedImports: boolean;
  requiresProcessorApprovals: boolean;
  authorizationStartedAt: Date;
  nativeAuth: HostedNativeMemberAuth | null;
  stateHash: string;
  connectIntentClaimHash: string | null;
  fhirBaseHash: string;
  memberId: string;
  now: Date;
  provider: Pick<ClinicalProviderDirectoryEntry, "id" | "brandName" | "fhirBaseUrl" | "sourceSystem">;
  requestedScopes: readonly string[];
  resourceTypes: readonly string[];
  token: Awaited<ReturnType<typeof exchangeSmartAuthorizationCode>>;
}): Promise<{
  connectionId: string;
  retrievalRunId: string;
  wake: Awaited<ReturnType<typeof appendClinicalRetrievalWakeTx>>;
}> {
  const prisma = getPrisma();
  const existing = await assertClinicalRecordConnectionAvailable({
    memberId: input.memberId,
    providerDirectoryEntryId: input.provider.id,
  });

  const connectionId = existing?.id ?? generateOpaqueId(CLINICAL_CONNECTION_ID_PREFIX);
  const retrievalRunId = generateOpaqueId(CLINICAL_RETRIEVAL_RUN_ID_PREFIX);
  const tokenVersion = (existing?.tokenVersion ?? 0) + 1;
  const patientIdHash = hashClinicalFhirPatientId(input.token.patientId);
  const priorPatientBinding = existing
    ? await openClinicalConnectionSecret({
        connectionId: existing.id,
        encrypted: existing.patientBindingEncrypted,
        field: "patientBinding",
        memberId: input.memberId,
        tokenVersion: existing.tokenVersion,
      })
    : null;
  if (
    existing &&
    (priorPatientBinding !== patientIdHash || existing.fhirBaseHash !== input.fhirBaseHash)
  ) {
    throw clinicalRecordsError({
      code: "CLINICAL_RECORD_PATIENT_BINDING_CHANGED",
      httpStatus: 409,
      message: "Sign in to the same patient record used for this source.",
    });
  }
  const fhirBaseUrlEncrypted = await sealClinicalConnectionFhirBaseUrl({
    connectionId,
    memberId: input.memberId,
    value: input.provider.fhirBaseUrl,
  });
  const patientIdEncrypted = await sealClinicalConnectionSecret({
    connectionId,
    field: "patientId",
    memberId: input.memberId,
    tokenVersion,
    value: input.token.patientId,
  });
  const patientBindingEncrypted = await sealClinicalConnectionSecret({
    connectionId,
    field: "patientBinding",
    memberId: input.memberId,
    tokenVersion,
    value: patientIdHash,
  });
  const accessTokenEncrypted = await sealClinicalConnectionSecret({
    connectionId,
    field: "accessToken",
    memberId: input.memberId,
    tokenVersion,
    value: input.token.accessToken,
  });
  if (!patientIdEncrypted || !patientBindingEncrypted || !accessTokenEncrypted) {
    throw new TypeError("Clinical Records connection encryption returned an empty required value.");
  }
  const persistentAccess = await prepareClinicalPersistentAccess({ ...input, connectionId, tokenVersion });
  const connectionData = {
    ...persistentAccess,
    accessTokenEncrypted,
    accessTokenExpiresAt: input.token.expiresInSeconds
      ? new Date(input.now.getTime() + input.token.expiresInSeconds * 1_000)
      : null,
    requiresProcessorApprovals: input.requiresProcessorApprovals,
    connectedAt: input.now,
    disconnectedAt: null,
    displayName: input.provider.brandName,
    fhirBaseHash: input.fhirBaseHash,
    fhirBaseUrlEncrypted,
    id: connectionId,
    lastErrorCode: null,
    memberId: input.memberId,
    patientIdEncrypted,
    patientBindingEncrypted,
    providerDirectoryEntryId: input.provider.id,
    requestedScopesJson: toClinicalJsonArray(input.requestedScopes),
    sourceSystem: input.provider.sourceSystem,
    status: "active",
    tokenVersion,
  } satisfies Prisma.ClinicalRecordConnectionUncheckedCreateInput;
  const retrievalRunData = {
    connectionId,
    createdAt: input.now,
    id: retrievalRunId,
    memberId: input.memberId,
    grantedScopesJson: toClinicalJsonArray(input.token.grantedScopes),
    retrievalPlanJson: { evidenceRepresentation: "original-json-v1", ...(input.provider.sourceSystem === "cerner-fhir"
      ? buildOracleRetrievalPlan({ resourceTypes: input.resourceTypes })
      : input.provider.sourceSystem === "athena-fhir" ? buildAthenaRetrievalPlan(input.resourceTypes) : buildEpicBetaRetrievalPlan({
          hospitalApprovedImports: input.hospitalApprovedImports,
          frozenAt: input.now,
          pageCount: EPIC_BETA_FHIR_PAGE_COUNT,
          resourceTypes: input.resourceTypes,
        })) },
    retrievalProtocol: "query-slices-v2",
    status: "queued",
  } satisfies Omit<Prisma.ClinicalRecordRetrievalRunUncheckedCreateInput, "generation">;

  // The wake payload is sealed with commit-time laneSeq AAD, so it must stay
  // inside the transaction. Warm the exact mailbox-payload root beforehand;
  // the scoped cache makes the later seal local work while locks are held.
  const mailboxRoot = await unwrapHostedDomainRootForWeb({
    domain: getHostedCryptoDomainForLane("mailbox-payload"),
    prisma,
    retainFailureInScopedCache: true,
    userId: input.memberId,
  });
  mailboxRoot.rootKey.fill(0);

  let persisted: {
    connectionId: string;
    retrievalRunId: string;
    wake: Awaited<ReturnType<typeof appendClinicalRetrievalWakeTx>>;
  };
  try {
    persisted = await prisma.$transaction(async (tx) => {
      await assertClinicalPersistenceAuthority(tx, input);
      const current = await assertClinicalRecordConnectionAvailable(
        { memberId: input.memberId, providerDirectoryEntryId: input.provider.id },
        tx,
      );
      if (
        current?.id !== existing?.id ||
        current?.tokenVersion !== existing?.tokenVersion ||
        (current?.disconnectedAt && current.disconnectedAt >= input.authorizationStartedAt)
      )
        throw connectionAlreadyExistsError();
      if (!current || current.status === "disconnected") {
        const sources = await tx.clinicalRecordConnection.findMany({
          where: countedSourceFilter(input.memberId),
          select: { id: true },
          take: CLINICAL_RECORD_MAX_SOURCES,
        });
        if (!hasImportCapacity(sources.length))
          throw clinicalRecordsError({
            code: "CLINICAL_RECORD_SOURCE_LIMIT_REACHED",
            httpStatus: 409,
            message: "The medical record source limit has been reached.",
          });
      }
      const retrievalGeneration = (current?.retrievalGeneration ?? 0) + 1;
      const data = { ...connectionData, retrievalGeneration };
      if (current) {
        const previous = current.retrievalRuns[0];
        if (previous && !previous.completedAt && !await closeClinicalRunTx(tx, {
          memberId: input.memberId, runId: previous.id, generation: previous.generation,
        }, "canceled", "superseded", input.now)) throw connectionAlreadyExistsError();
        await tx.clinicalRecordConnection.update({
          where: { id: current.id },
          data,
        });
      } else {
        await tx.clinicalRecordConnection.create({ data });
      }
      await tx.clinicalRecordRetrievalRun.create({
        data: { ...retrievalRunData, generation: retrievalGeneration },
      });
      if (input.connectIntentClaimHash) await completeClinicalRecordConnectIntent(
        {
          claimHash: input.connectIntentClaimHash,
          memberId: input.memberId,
          now: input.now,
        },
        tx,
      );
      const wake = await appendClinicalRetrievalWakeTx({
        generation: retrievalGeneration,
        memberId: input.memberId,
        occurredAt: input.now,
        runId: retrievalRunId,
        tx,
      });
      return { connectionId, retrievalRunId, wake };
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) throw connectionAlreadyExistsError();
    throw error;
  }
  return persisted;
}

async function assertClinicalPersistenceAuthority(
  tx: Prisma.TransactionClient,
  input: { memberId: string; nativeAuth: HostedNativeMemberAuth | null; stateHash: string; requiresProcessorApprovals: boolean },
) {
  await lockHostedMemberRow(tx, input.memberId);
  if ((await readHostedMemberSuspensionAfterLockTx(tx, input.memberId)) !== "active") {
    throw clinicalRecordsError({
      code: "CLINICAL_RECORD_MEMBER_UNAVAILABLE",
      httpStatus: 409,
      message: "This account cannot receive medical records.",
    });
  }
  if (input.requiresProcessorApprovals) await assertClinicalProcessorAdmission(input.memberId, tx);
  if (input.nativeAuth) {
    await assertNativeClinicalAdmission(input.nativeAuth, tx);
    const authorization = await tx.clinicalRecordOauthSession.findUnique({
      where: { stateHash: input.stateHash }, select: { consumedAt: true },
    });
    if (!authorization?.consumedAt) throw invalidOauthStateError();
  } else {
    await assertHostedLaunchRequiredConsentGranted({ memberId: input.memberId, prisma: tx });
  }
}

async function assertNativeClinicalAdmission(auth: HostedNativeMemberAuth, tx: Prisma.TransactionClient) {
  await assertHostedNativeMemberAuthCurrentTx(auth, tx);
  await assertActiveHostedMemberAccessAllowed({ memberId: auth.member.id, prisma: tx });
  await assertHostedLaunchRequiredConsentGranted({ memberId: auth.member.id, prisma: tx });
}

function isUniqueConstraintError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

async function assertClinicalRecordConnectionAvailable(
  input: {
    memberId: string;
    providerDirectoryEntryId: string;
  },
  prisma: Pick<Prisma.TransactionClient, "clinicalRecordConnection"> = getPrisma(),
) {
  const existing = await prisma.clinicalRecordConnection.findUnique({
    select: {
      ...PINNED_ENDPOINT_SELECT,
      displayName: true,
      tokenVersion: true,
      retrievalGeneration: true,
      patientBindingEncrypted: true,
      status: true,
      disconnectedAt: true,
      retrievalRuns: {
        orderBy: { generation: "desc" },
        take: 1,
        select: lifecycleRunSelect,
      },
    },
    where: { memberId_providerDirectoryEntryId: input },
  });
  if (existing) {
    const run = existing.retrievalRuns[0];
    const lifecycle = classifyClinicalRun(run, new Date());
    if (lifecycle === "unknown" || lifecycle === "awaiting_counts")
      throw connectionAlreadyExistsError();

  }
  return existing;
}

/**
 * A source stays on the FHIR base its patient binding was made at, so reconnecting and re-adding it
 * use that pinned base, while a first connection uses the directory's. The client, policy and
 * integration still come from the entry, and the pinned base must still pass the integration's
 * endpoint rules before any request reaches it.
 */
async function withPinnedEndpoint<Entry extends ClinicalProviderDirectoryEntry>(
  entry: Entry, memberId: string,
  source: { id: string; fhirBaseHash: string; fhirBaseUrlEncrypted: string } | null,
): Promise<Entry> {
  if (!source) return entry;
  const fhirBaseUrl = await openClinicalConnectionFhirBaseUrl({
    connectionId: source.id, encrypted: source.fhirBaseUrlEncrypted, memberId,
  });
  const trusted = entry.sourceSystem === "cerner-fhir" ? isOracleFhirBaseUrl(fhirBaseUrl)
    : entry.sourceSystem === "athena-fhir" ? isAthenaBase(fhirBaseUrl) : isCanonicalPublicHttpsUrl(fhirBaseUrl);
  if (!trusted || hashClinicalFhirBaseUrl(fhirBaseUrl) !== source.fhirBaseHash) {
    throw clinicalRecordsError({
      code: "CLINICAL_RECORD_PINNED_ENDPOINT_UNTRUSTED",
      httpStatus: 409,
      message: "This source's saved provider endpoint no longer passes Murph's endpoint checks, so it cannot reconnect.",
    });
  }
  return { ...entry, fhirBaseUrl };
}

/** An athenahealth source is named for the practice picked; a reconnect without one keeps the name it has. */
function namedSourceEntry(
  entry: ClinicalProviderDirectoryEntry, picked: string | null | undefined, existing: { displayName: string } | null,
): ClinicalProviderDirectoryEntry {
  return entry.sourceSystem === "athena-fhir" ? namedAthenaPractice(entry, picked, existing?.displayName) : entry;
}

function requireProviderEntry(entryId: string, memberId?: string) {
  const entry = resolveClinicalProviderDirectoryEntry(entryId, memberId);
  if (!entry) {
    throw clinicalRecordsError({
      code: "CLINICAL_RECORD_PROVIDER_NOT_FOUND",
      httpStatus: 404,
      message: "The selected Clinical Records provider is unavailable.",
    });
  }
  return entry;
}

function normalizeAuthorizationCode(value: string): string {
  const code = value.trim();
  if (!code || code.length > CLINICAL_CODE_LIMIT) {
    throw clinicalRecordsError({
      code: "CLINICAL_RECORD_AUTHORIZATION_CODE_INVALID",
      httpStatus: 400,
      message: "The provider authorization code was invalid.",
    });
  }
  return code;
}

function parseStoredStringArray(value: Prisma.JsonValue, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
    throw new ContractValidationError(`Stored Clinical Records ${label} are invalid.`);
  }
  const strings = value.filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= 120);
  if (strings.length !== value.length) throw new ContractValidationError(`Stored Clinical Records ${label} are invalid.`);
  return strings;
}

function invalidOauthStateError() {
  return clinicalRecordsError({
    code: "CLINICAL_RECORD_OAUTH_STATE_INVALID",
    httpStatus: 400,
    message: "The provider authorization state was invalid.",
  });
}

function connectionAlreadyExistsError() {
  return clinicalRecordsError({
    code: "CLINICAL_RECORD_CONNECTION_ALREADY_EXISTS",
    httpStatus: 409,
    message: "This source is still finishing an import. Check its status before trying again.",
  });
}

function providerConfigurationChangedError() {
  return clinicalRecordsError({
    code: "CLINICAL_RECORD_PROVIDER_CONFIGURATION_CHANGED",
    httpStatus: 409,
    message: "The provider configuration changed. Start the connection again.",
  });
}

function hashClinicalFhirBaseUrl(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function generateOpaqueId(prefix: string): string {
  return `${prefix}${randomBytes(16).toString("base64url")}`;
}

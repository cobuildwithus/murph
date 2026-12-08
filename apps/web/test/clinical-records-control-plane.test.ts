import { clinicalProcessors, clinicalProcessorScope } from "@/src/lib/clinical-records/processor-registry";
import { signerPem } from "./clinical-records-synthetic-signer";
import legacyAppBases from "@/src/lib/clinical-records/epic-legacy-app-bases.v1.json";

vi.mock("../public/.well-known/athena/preview.jwks.json", async () => ({
  default: { keys: [(await import("./clinical-records-synthetic-signer")).sandboxPublicKey] },
}));
vi.mock("../public/.well-known/epic/sandbox.jwks.json", async () => ({
  default: { keys: [(await import("./clinical-records-synthetic-signer")).sandboxPublicKey] },
}));
vi.mock("../public/.well-known/epic/production.jwks.json", async () => ({
  default: { keys: [(await import("./clinical-records-synthetic-signer")).sandboxPublicKey] },
}));
vi.mock("../public/.well-known/oracle/sandbox.jwks.json", async () => ({
  default: { keys: [(await import("./clinical-records-synthetic-signer")).sandboxPublicKey] },
}));
vi.mock("../public/.well-known/oracle/production.jwks.json", async () => ({
  default: { keys: [(await import("./clinical-records-synthetic-signer")).sandboxPublicKey] },
}));
import { clinicalFhirRetrievalPlanSchema } from "@murphai/clinical-records";
import { createHash, generateKeyPairSync } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  namedAthenaPractice: vi.fn(),
  verifyNative: vi.fn(),
  bearer: vi.fn(),
  appendClinicalRetrievalWakeTx: vi.fn(),
  assertHostedLaunchRequiredConsentGranted: vi.fn(),
  assertHostedOnboardingMutationOrigin: vi.fn(),
  buildSmartAuthorizationUrl: vi.fn(),
  createSmartPkce: vi.fn(),
  createSmartState: vi.fn(),
  discoverSmartConfiguration: vi.fn(),
  exchangeSmartAuthorizationCode: vi.fn(),
  getPrisma: vi.fn(),
  openClinicalOauthVerifier: vi.fn(),
  openClinicalConnectionFhirBaseUrl: vi.fn(),
  openClinicalConnectionSecret: vi.fn(),
  readGrantedSmartResourceTypes: vi.fn(),
  resolveClinicalProviderDirectoryEntry: vi.fn(),
  requireActiveHostedAppSessionFromRequest: vi.fn(),
  sealClinicalConnectionFhirBaseUrl: vi.fn(),
  sealClinicalConnectionSecret: vi.fn(),
  sealClinicalOauthVerifier: vi.fn(),
  signalClinicalRetrievalWake: vi.fn(),
  unwrapHostedDomainRootForWeb: vi.fn(),
}));

vi.mock("@/src/lib/hosted-onboarding/request-auth", () => ({ requireActiveHostedMemberAuthFromBearerToken: mocks.bearer }));
vi.mock("@/src/lib/better-auth/native-auth", () => ({ assertHostedNativeMemberAuthCurrentTx: mocks.verifyNative }));
vi.mock("@/src/lib/hosted-onboarding/member-access", () => ({ assertActiveHostedMemberAccessAllowed: vi.fn() }));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: mocks.getPrisma }));
vi.mock("@/src/lib/hosted-onboarding/app-session", () => ({
  requireActiveHostedAppSessionFromRequest: mocks.requireActiveHostedAppSessionFromRequest,
}));
vi.mock("@/src/lib/hosted-onboarding/csrf", () => ({
  assertHostedOnboardingMutationOrigin: mocks.assertHostedOnboardingMutationOrigin,
}));
vi.mock("@/src/lib/legal/consent", () => ({
  assertHostedLaunchRequiredConsentGranted: mocks.assertHostedLaunchRequiredConsentGranted,
}));
vi.mock("@/src/lib/hosted-crypto/domain-root-store", () => ({
  unwrapHostedDomainRootForWeb: mocks.unwrapHostedDomainRootForWeb,
}));
vi.mock("@/src/lib/clinical-records/provider-directory-store", () => ({
  resolveClinicalProviderDirectoryEntry: mocks.resolveClinicalProviderDirectoryEntry,
}));
// Which names a portal publishes is the directory's to test. Here the control plane passes the picked and saved names
// along, and saves the name the directory answers with.
vi.mock("@/src/lib/clinical-records/athena-directory", () => ({ namedAthenaPractice: mocks.namedAthenaPractice }));
vi.mock("@/src/lib/clinical-records/secrets", () => ({
  openClinicalOauthVerifier: mocks.openClinicalOauthVerifier,
  openClinicalConnectionFhirBaseUrl: mocks.openClinicalConnectionFhirBaseUrl,
  openClinicalConnectionSecret: mocks.openClinicalConnectionSecret,
  sealClinicalConnectionFhirBaseUrl: mocks.sealClinicalConnectionFhirBaseUrl,
  sealClinicalConnectionSecret: mocks.sealClinicalConnectionSecret,
  sealClinicalOauthVerifier: mocks.sealClinicalOauthVerifier,
  toClinicalJsonArray: (values: readonly string[]) => [...values],
}));
vi.mock("@/src/lib/clinical-records/smart", async importOriginal => ({
  ...await importOriginal<typeof import("@/src/lib/clinical-records/smart")>(),
  buildSmartAuthorizationUrl: mocks.buildSmartAuthorizationUrl,
  createSmartPkce: mocks.createSmartPkce,
  createSmartState: mocks.createSmartState,
  discoverSmartConfiguration: mocks.discoverSmartConfiguration,
  exchangeSmartAuthorizationCode: mocks.exchangeSmartAuthorizationCode,
  normalizeSmartStateHash: () => "state-hash",
  readGrantedSmartResourceTypes: mocks.readGrantedSmartResourceTypes,
}));
vi.mock("@/src/lib/clinical-records/retrieval", () => ({
  appendClinicalRetrievalWakeTx: mocks.appendClinicalRetrievalWakeTx,
  signalClinicalRetrievalWake: mocks.signalClinicalRetrievalWake,
}));

import { ATHENA_PREVIEW_ENTRY, ATHENA_ENDPOINT_TRUST } from "@/src/lib/clinical-records/athena-integration";
import { GET as athenaLogin } from "../app/api/clinical-records/athena/login/route";
import { POST as nativeComplete } from "../app/api/clinical-records/companion/complete/route";
import { POST as nativeStart } from "../app/api/clinical-records/companion/start/route";
import { buildHostedDeviceSyncAppCompletionProof } from "@/src/lib/device-sync/browser-callback-proof";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { EPIC_BETA_RESOURCE_TYPES } from "@/src/lib/clinical-records/epic-policy";
import { buildOracleRetrievalPlan } from "@/src/lib/clinical-records/oracle-policy";
import { ORACLE_SANDBOX_ENTRY, ORACLE_SANDBOX_CALLBACK, ORACLE_SMART_ENDPOINT_TRUST, ORACLE_STORED_CLIENT_REFERENCE } from "@/src/lib/clinical-records/oracle-integration";
import { getHostedDomainRootUnwrapCache } from "@/src/lib/hosted-crypto/domain-root-unwrap-cache";
import {
  finishClinicalRecordAuthorization,
  startClinicalRecordConnection,
} from "@/src/lib/clinical-records/control-plane";

const MEMBER_ID = "member_clinical_1";
const PROVIDER_ID = "epic-example";
const CONNECT_CLAIM = `cr_${"a".repeat(32)}`;
const productionProvider = {
  aliases: [],
  brandName: "Example Health",
  clientIdEnvironmentKey: "EPIC_SMART_CLIENT_ID" as
    | "EPIC_SMART_CLIENT_ID"
    | "EPIC_SMART_NON_PRODUCTION_CLIENT_ID",
  fhirBaseUrl: "https://fhir.example.test/FHIR/R4",
  id: PROVIDER_ID,
  locations: [],
  requestedBaseScopes: ["openid", "fhirUser", "launch/patient"],
  resourceTypes: ["Patient", "Observation", "DiagnosticReport"],
  sourceSystem: "epic-fhir" as const,
};
let provider = productionProvider;

describe("Clinical Records authorization persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    provider = productionProvider;
    mocks.requireActiveHostedAppSessionFromRequest.mockResolvedValue({
      member: { id: MEMBER_ID },
      sessionId: "hws_clinical_1",
    });
    mocks.assertHostedLaunchRequiredConsentGranted.mockResolvedValue(undefined);
    mocks.buildSmartAuthorizationUrl.mockReturnValue(
      "https://fhir.example.test/oauth2/authorize",
    );
    mocks.createSmartPkce.mockReturnValue({
      challenge: "pkce-challenge",
      verifier: "pkce-verifier",
    });
    mocks.createSmartState.mockReturnValue({ state: "opaque-state", stateHash: "state-hash" });
    mocks.discoverSmartConfiguration.mockResolvedValue({
      authorizationEndpoint: "https://fhir.example.test/oauth2/authorize",
      requestedScopes: [
        "openid",
        "fhirUser",
        "launch/patient",
        "patient/Patient.r",
        "patient/Observation.s",
        "patient/DiagnosticReport.s",
      ],
      tokenEndpoint: "https://fhir.example.test/oauth2/token",
    });
    mocks.openClinicalOauthVerifier.mockResolvedValue("pkce-verifier");
    mocks.openClinicalConnectionSecret.mockResolvedValue(createHash("sha256").update("patient-low-entropy").digest("hex"));
    mocks.openClinicalConnectionFhirBaseUrl.mockImplementation(async () => productionProvider.fhirBaseUrl);
    mocks.exchangeSmartAuthorizationCode.mockResolvedValue({
      accessToken: "access-token",
      expiresInSeconds: 3_600,
      grantedScopes: ["patient/Patient.rs", "patient/Observation.rs"],
      patientId: "patient-low-entropy",
      refreshToken: "unexpected-refresh-token",
    });
    mocks.readGrantedSmartResourceTypes.mockReturnValue(["Patient", "Observation"]);
    mocks.resolveClinicalProviderDirectoryEntry.mockImplementation(() => provider);
    mocks.sealClinicalConnectionFhirBaseUrl.mockResolvedValue("sealed-fhir-base-url");
    mocks.sealClinicalOauthVerifier.mockResolvedValue("sealed-verifier");
    mocks.sealClinicalConnectionSecret.mockImplementation(async (input: { field: string }) =>
      `sealed-${input.field}`
    );
    mocks.appendClinicalRetrievalWakeTx.mockResolvedValue({
      id: "mailbox_1",
      lane: "system",
      laneSeq: "1",
      userId: MEMBER_ID,
    });
    mocks.signalClinicalRetrievalWake.mockResolvedValue(undefined);
    mocks.unwrapHostedDomainRootForWeb.mockImplementation(async () => ({
      envelope: { rootKeyId: "rk_ingress_1" },
      rootKey: new Uint8Array([1, 2, 3, 4]),
    }));
    vi.stubEnv("EPIC_SMART_CLIENT_ID", "epic-client-id");
    vi.stubEnv("EPIC_SMART_PUBLIC_CLIENT_ID", "");
    vi.stubEnv("EPIC_SMART_ASYMMETRIC_CLIENT_ID", "");
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([false, true])("selects scoped OAuth families and freezes the matching query subset (approved=%s)", async (approved) => {
    provider = { ...productionProvider, resourceTypes: [...EPIC_BETA_RESOURCE_TYPES] };
    const smart = await vi.importActual<typeof import("@/src/lib/clinical-records/smart")>("@/src/lib/clinical-records/smart");
    mocks.discoverSmartConfiguration.mockImplementation(async (input) => ({
      authorizationEndpoint: "https://fhir.example.test/oauth2/authorize",
      tokenEndpoint: "https://fhir.example.test/oauth2/token",
      requestedScopes: smart.selectSmartRequestedScopes({ ...input,
        capabilities: ["permission-v2", "context-standalone-patient"],
      }).scopes,
    }));

    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS", approved ? PROVIDER_ID : "epic-other");
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_CLIENT_ID", "hospital-client-id");
    const harness = createHarness(null, { clientId: approved ? "hospital-client-id" : "epic-client-id" });
    mocks.getPrisma.mockReturnValue(harness.prisma);
    await startClinicalRecordConnection({ claim: CONNECT_CLAIM, providerDirectoryEntryId: PROVIDER_ID,
      request: new Request("https://app.example.test/api/clinical-records/connect-intents/start", { method: "POST" }) });
    const discoveryTypes = mocks.discoverSmartConfiguration.mock.calls[0]?.[0].resourceTypes;
    const oauthScopes = mocks.buildSmartAuthorizationUrl.mock.calls[0]?.[0].requestedScopes;
    expect(oauthScopes.includes("patient/FamilyMemberHistory.s")).toBe(approved);
    expect(oauthScopes).toContain("patient/Observation.s");

    expect(discoveryTypes.includes("FamilyMemberHistory")).toBe(approved);
    expect(discoveryTypes).toContain("Observation");
    expect(mocks.buildSmartAuthorizationUrl).toHaveBeenCalledWith(expect.objectContaining({
      clientId: approved ? "hospital-client-id" : "epic-client-id",
    }));
    mocks.readGrantedSmartResourceTypes.mockReturnValue(discoveryTypes);
    await finishAuthorization();
    const plan = clinicalFhirRetrievalPlanSchema.parse(harness.retrievalRunCreate.mock.calls[0]?.[0].data.retrievalPlanJson);
    const ids = plan.slices.map((slice: { queryScopeId: string }) => slice.queryScopeId);
    expect(ids.includes("family-member-history")).toBe(approved);
    expect(ids.includes("procedure-surgical-history")).toBe(approved);
    expect(ids.includes("document-references-imaging")).toBe(approved);
    expect(ids).toContain("laboratory-observations");
    expect(ids).toContain("procedure-surgeries");
  });

  it.each(["", "epic-client-id"])("rejects missing or reused hospital client configuration (%s)", async (clientId) => {
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS", PROVIDER_ID);
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_CLIENT_ID", clientId);
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    await expect(startClinicalRecordConnection({ claim: CONNECT_CLAIM, providerDirectoryEntryId: PROVIDER_ID,
      request: new Request("https://app.example.test/api/clinical-records/connect-intents/start", { method: "POST" }) }))
      .rejects.toMatchObject({ code: "CLINICAL_RECORD_PROVIDER_NOT_CONFIGURED" });
    expect(mocks.discoverSmartConfiguration).not.toHaveBeenCalled();
    expect(harness.oauthSessionCreate).not.toHaveBeenCalled();
  });

  it("requires the separate sandbox approved client without falling back to either production client", async () => {
    provider = { ...productionProvider, clientIdEnvironmentKey: "EPIC_SMART_NON_PRODUCTION_CLIENT_ID" };
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS", ` epic-other, ${PROVIDER_ID} `);
    vi.stubEnv("EPIC_SMART_NON_PRODUCTION_CLIENT_ID", "automatic-sandbox");
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_CLIENT_ID", "approved-production");
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_NON_PRODUCTION_CLIENT_ID", "");
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    const start = () => startClinicalRecordConnection({ claim: CONNECT_CLAIM, providerDirectoryEntryId: PROVIDER_ID,
      request: new Request("https://app.example.test/api/clinical-records/connect-intents/start", { method: "POST" }) });
    await expect(start()).rejects.toMatchObject({ code: "CLINICAL_RECORD_PROVIDER_NOT_CONFIGURED" });
    expect(mocks.discoverSmartConfiguration).not.toHaveBeenCalled();
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_NON_PRODUCTION_CLIENT_ID", "approved-sandbox");
    await start();
    expect(mocks.buildSmartAuthorizationUrl).toHaveBeenCalledWith(expect.objectContaining({ clientId: "approved-sandbox" }));
  });

  it.each([true, false])("rejects a changed feature flag during OAuth before token exchange (now approved=%s)", async (approved) => {
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS", approved ? PROVIDER_ID : "");
    vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_CLIENT_ID", "hospital-client-id");
    const harness = createHarness(null, { clientId: approved ? "epic-client-id" : "hospital-client-id" });
    mocks.getPrisma.mockReturnValue(harness.prisma);
    await expect(finishAuthorization()).rejects.toMatchObject({ code: "CLINICAL_RECORD_PROVIDER_CONFIGURATION_CHANGED" });
    expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
    expect(harness.retrievalRunCreate).not.toHaveBeenCalled();
  });

  it.each(["active", "disconnected", "needs_reauth"] as const)(
    "reuses a finalized %s source with a fresh credential epoch and run",
    async (status) => {
      const existing = existingConnection(status);
      existing.retrievalRuns[0] = { ...existing.retrievalRuns[0]!,
        completedAt: new Date("2026-07-09T12:00:00Z"),
        status: status === "needs_reauth" ? "needs_reauth" : "complete",
        outcomeCountsJson: {},
      };
      const harness = createHarness(existing);
      mocks.getPrisma.mockReturnValue(harness.prisma);
      await finishAuthorization();
      expect(harness.connectionCreate).not.toHaveBeenCalled();
      expect(harness.tx.clinicalRecordConnection.update).toHaveBeenCalledWith({
        where: { id: existing.id },
        data: expect.objectContaining({
          id: existing.id,
          retrievalGeneration: 2,
          tokenVersion: 2,
          status: "active",
          disconnectedAt: null,
          patientBindingEncrypted: "sealed-patientBinding",
        }),
      });
      expect(harness.retrievalRunCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ connectionId: existing.id, generation: 2 }),
      });
      expect(mocks.sealClinicalConnectionSecret).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: existing.id,
          tokenVersion: 2,
          field: "accessToken",
        }),
      );
    },
  );

  it.each([false, true])("bounds new and reactivated sources under the member lock (reactivating=%s)", async reactivating => {
    const existing = existingConnection("disconnected");
    existing.retrievalRuns[0]!.completedAt = new Date();
    const harness = createHarness(reactivating ? existing : null);
    const sources = Array.from({ length: 20 }, (_, i) => ({
      id: `source_${i}`, memberId: MEMBER_ID, status: i === 0 ? "needs_reauth" : "active",
    }));
    sources.push({ id: existing.id, memberId: MEMBER_ID, status: "disconnected" },
      { id: "other-source", memberId: "other-member", status: "active" });
    harness.tx.clinicalRecordConnection.findMany.mockImplementation(({ where, take }) => {
      expect(harness.transactionDepth).toBe(1);
      return sources.filter(row => row.memberId === where.memberId && row.status !== where.status.not).slice(0, take);
    });
    mocks.getPrisma.mockReturnValue(harness.prisma);
    await expect(finishAuthorization()).rejects.toMatchObject({
      code: "CLINICAL_RECORD_SOURCE_LIMIT_REACHED",
    });
    const countQuery = harness.tx.clinicalRecordConnection.findMany;
    expect(countQuery).toHaveBeenCalledExactlyOnceWith({
      where: { memberId: MEMBER_ID, status: { not: "disconnected" } },
      select: { id: true }, take: 20,
    });
    const lockIndex = harness.oauthSessionLock.mock.calls.findIndex(([sql, memberId]) =>
      sql.join("?").includes('from "hosted_member" where "id" = ? for update') && memberId === MEMBER_ID);
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(harness.oauthSessionLock.mock.invocationCallOrder[lockIndex]).toBeLessThan(countQuery.mock.invocationCallOrder[0]!);
    expect(harness.tx.clinicalRecordConnection.update).not.toHaveBeenCalled();
    expect(harness.connectionCreate).not.toHaveBeenCalled();
    expect(harness.retrievalRunCreate).not.toHaveBeenCalled();
  });

  it("rejects a changed patient before replacing a source", async () => {
    const existing = existingConnection();
    existing.retrievalRuns[0]!.completedAt = new Date("2026-07-09T12:00:00Z");
    const harness = createHarness(existing);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    mocks.openClinicalConnectionSecret.mockResolvedValue("different-patient-binding");
    await expect(finishAuthorization()).rejects.toMatchObject({
      code: "CLINICAL_RECORD_PATIENT_BINDING_CHANGED",
    });
    expect(harness.tx.clinicalRecordConnection.update).not.toHaveBeenCalled();
    expect(harness.retrievalRunCreate).not.toHaveBeenCalled();
  });

  it("rejects callbacks that predate disconnect even after consent is renewed", async () => {
    const existing = existingConnection("disconnected");
    existing.retrievalRuns[0]!.completedAt = new Date("2026-07-09T12:00:00Z");
    existing.disconnectedAt = new Date("2026-07-11T12:00:00Z");
    const harness = createHarness(existing);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    await expect(finishAuthorization()).rejects.toMatchObject({
      code: "CLINICAL_RECORD_CONNECTION_ALREADY_EXISTS",
    });
    expect(harness.tx.clinicalRecordConnection.update).not.toHaveBeenCalled();
    expect(harness.retrievalRunCreate).not.toHaveBeenCalled();
  });

  it("allows reconnecting after more than eight completed imports", async () => {
    const existing = existingConnection();
    existing.retrievalGeneration = 8;
    existing.retrievalRuns[0]!.completedAt = new Date("2026-07-09T12:00:00Z");
    const harness = createHarness(existing);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    await expect(startClinicalRecordConnection({ claim: CONNECT_CLAIM, providerDirectoryEntryId: PROVIDER_ID,
      request: new Request("https://join.example.test/api/clinical-records/connect-intents/start", { headers: { origin: "https://join.example.test" }, method: "POST" }),
    })).resolves.toHaveProperty("authorizationUrl");
    expect(mocks.discoverSmartConfiguration).toHaveBeenCalledTimes(1);
    expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
  });

  it("persists only the provider base hash in the OAuth session", async () => {
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);

    await startClinicalRecordConnection({
      claim: CONNECT_CLAIM,
      providerDirectoryEntryId: PROVIDER_ID,
      request: new Request(
        "https://join.example.test/api/clinical-records/connect-intents/start",
        { headers: { origin: "https://join.example.test" }, method: "POST" },
      ),
    });

    const created = harness.oauthSessionCreate.mock.calls[0]?.[0]?.data as Record<string, unknown>;
    expect(created.fhirBaseHash).toBe(
      createHash("sha256").update(provider.fhirBaseUrl).digest("hex"),
    );
    expect(created).not.toHaveProperty("fhirBaseUrl");
    expect(harness.transactionCalls).toBe(1);
    expect(harness.oauthSessionDeleteMany).not.toHaveBeenCalled();
  });

  it("uses only the non-production client id for the curated Epic sandbox", async () => {
    provider = {
      ...productionProvider,
      brandName: "Epic Sandbox (test data only)",
      clientIdEnvironmentKey: "EPIC_SMART_NON_PRODUCTION_CLIENT_ID",
      fhirBaseUrl: "https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4",
      id: "epic-sandbox",
    };
    vi.stubEnv("EPIC_SMART_CLIENT_ID", "production-client-id");
    vi.stubEnv("EPIC_SMART_NON_PRODUCTION_CLIENT_ID", "sandbox-client-id");
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);

    await startClinicalRecordConnection({
      claim: CONNECT_CLAIM,
      providerDirectoryEntryId: "epic-sandbox",
      request: new Request(
        "https://join.example.test/api/clinical-records/connect-intents/start",
        { headers: { origin: "https://join.example.test" }, method: "POST" },
      ),
    });

    expect(harness.oauthSessionCreate.mock.calls[0]?.[0]?.data).toMatchObject({
      clientId: "sandbox-client-id",
    });
    expect(mocks.discoverSmartConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      fhirBaseUrl: "https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4",
    }));
  });

  it("does not fall back to the production client id for the Epic sandbox", async () => {
    provider = {
      ...productionProvider,
      brandName: "Epic Sandbox (test data only)",
      clientIdEnvironmentKey: "EPIC_SMART_NON_PRODUCTION_CLIENT_ID",
      fhirBaseUrl: "https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4",
      id: "epic-sandbox",
    };
    vi.stubEnv("EPIC_SMART_CLIENT_ID", "production-client-id");
    vi.stubEnv("EPIC_SMART_NON_PRODUCTION_CLIENT_ID", "");
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);

    await expect(startClinicalRecordConnection({
      claim: CONNECT_CLAIM,
      providerDirectoryEntryId: "epic-sandbox",
      request: new Request(
        "https://join.example.test/api/clinical-records/connect-intents/start",
        { headers: { origin: "https://join.example.test" }, method: "POST" },
      ),
    })).rejects.toMatchObject({ code: "CLINICAL_RECORD_PROVIDER_NOT_CONFIGURED" });
    expect(mocks.discoverSmartConfiguration).not.toHaveBeenCalled();
  });

  it.each([
    ["native", "signed"],
    ["legacy-app", "epic-client-id"],
    ["unsigned", "epic-client-id"],
    ["browser", "epic-client-id"],
    ["basic", "brand-basic"],
    ["hospital-approved", "approved-client"],
    ["sandbox", "sandbox-public"],
  ])("selects the production registration for a %s start", async (kind, expected) => {
    if (kind === "legacy-app") provider = { ...provider, fhirBaseUrl: legacyAppBases.bases[0]! };
    vi.stubEnv("EPIC_SMART_ASYMMETRIC_CLIENT_ID", kind === "unsigned" ? "" : "signed");
    vi.stubEnv("EPIC_SMART_PRIVATE_KEY_PEM", signerPem);
    if (kind === "basic") vi.stubEnv("EPIC_SMART_PERSISTENT_CREDENTIALS", JSON.stringify({
      [PROVIDER_ID]: { clientId: "brand-basic", clientSecret: "fixture" },
    }));
    if (kind === "hospital-approved") {
      vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_PROVIDER_IDS", PROVIDER_ID);
      vi.stubEnv("EPIC_SMART_HOSPITAL_APPROVED_CLIENT_ID", "approved-client");
    }
    if (kind === "sandbox") {
      provider = { ...productionProvider, clientIdEnvironmentKey: "EPIC_SMART_NON_PRODUCTION_CLIENT_ID" };
      vi.stubEnv("EPIC_SMART_NON_PRODUCTION_CLIENT_ID", "sandbox-public");
      vi.stubEnv("EPIC_SMART_NON_PRODUCTION_ASYMMETRIC_CLIENT_ID", "sandbox-signed");
      vi.stubEnv("EPIC_SMART_NON_PRODUCTION_PRIVATE_KEY_PEM", signerPem);
    }
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    if (kind === "browser") {
      harness.prisma.hostedConsentGrant.findMany.mockResolvedValue([]);
      await startClinicalRecordConnection({ claim: CONNECT_CLAIM, providerDirectoryEntryId: PROVIDER_ID,
        request: new Request("https://app.example.test/start", { method: "POST" }) });
    } else {
      mocks.bearer.mockResolvedValue(nativeAuth);
      mocks.createSmartState.mockReturnValue({ state: nativeState, stateHash: "state-hash" });
      const start = () => nativeStart(post({ providerId: PROVIDER_ID, appReturn: "ios-dev" }));
      if (kind === "native") {
        harness.prisma.hostedConsentGrant.findMany.mockResolvedValueOnce([]);
        expect((await (await start()).json()).error.code).toBe("CLINICAL_RECORD_PROCESSOR_APPROVAL_REQUIRED");
        expect(mocks.discoverSmartConfiguration).not.toHaveBeenCalled();
      }
      expect((await start()).status).toBe(200);
    }
    expect(harness.oauthSessionCreate.mock.calls[0]?.[0]?.data.clientId).toBe(expected);
  });

  function selectSignedClient() {
    provider = { ...productionProvider, clientIdEnvironmentKey: "EPIC_SMART_NON_PRODUCTION_CLIENT_ID" };
    vi.stubEnv("EPIC_SMART_NON_PRODUCTION_CLIENT_ID", "signed");
    vi.stubEnv("EPIC_SMART_NON_PRODUCTION_PUBLIC_CLIENT_ID", "legacy");
    vi.stubEnv("EPIC_SMART_NON_PRODUCTION_ASYMMETRIC_CLIENT_ID", "signed");
    vi.stubEnv("EPIC_SMART_NON_PRODUCTION_PRIVATE_KEY_PEM", signerPem);
  }

  it("requires only current OpenAI approval for a native replacement start", async () => {
    selectSignedClient();
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    mocks.bearer.mockResolvedValue(nativeAuth);
    mocks.createSmartState.mockReturnValue({ state: nativeState, stateHash: "state-hash" });
    const start = () => nativeStart(post({ providerId: PROVIDER_ID, appReturn: "ios-dev" }));
    harness.prisma.hostedConsentGrant.findMany.mockResolvedValueOnce([]);
    expect((await (await start()).json()).error.code).toBe("CLINICAL_RECORD_PROCESSOR_APPROVAL_REQUIRED");
    expect(mocks.discoverSmartConfiguration).not.toHaveBeenCalled();
    expect((await start()).status).toBe(200);
  });

  it.each(["current", "before exchange", "before persistence"])("checks signed callbacks across selector rollback (%s)", async decision => {
    selectSignedClient();
    const harness = createHarness(null, { clientId: "signed" });
    mocks.getPrisma.mockReturnValue(harness.prisma);
    const grants = await harness.prisma.hostedConsentGrant.findMany();
    expect(grants.map(grant => grant.scope)).toEqual(["clinical.processor.openai"]);
    harness.prisma.hostedConsentGrant.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { scope: grants[0]!.scope, documentVersionsJson: { openai: "stale" } },
    ]);
    for (const reason of ["missing", "stale"]) {
      await expect(startClinicalRecordConnection({ claim: CONNECT_CLAIM, providerDirectoryEntryId: PROVIDER_ID,
        request: new Request("https://app.example.test/start", { method: "POST" }) }), reason)
        .rejects.toMatchObject({ code: "CLINICAL_RECORD_PROCESSOR_APPROVAL_REQUIRED" });
      expect(mocks.discoverSmartConfiguration).not.toHaveBeenCalled();
    }
    await startClinicalRecordConnection({ claim: CONNECT_CLAIM, providerDirectoryEntryId: PROVIDER_ID,
      request: new Request("https://app.example.test/start", { method: "POST" }) });
    expect(harness.oauthSessionCreate.mock.calls[0]?.[0]?.data.clientId).toBe("signed");
    vi.stubEnv("EPIC_SMART_NON_PRODUCTION_CLIENT_ID", "legacy");
    if (decision === "current") {
      await finishAuthorization();
      expect(harness.durableConnections).toMatchObject([{ requiresProcessorApprovals: true }]);
    } else {
      if (decision === "before persistence") harness.prisma.hostedConsentGrant.findMany.mockResolvedValueOnce(grants);
      harness.prisma.hostedConsentGrant.findMany.mockResolvedValueOnce([]);
      await expect(finishAuthorization()).rejects.toMatchObject({ code: "CLINICAL_RECORD_PROCESSOR_APPROVAL_REQUIRED" });
      expect(harness.durableConnections).toHaveLength(0);
      if (decision === "before exchange") {
        expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
        return;
      }
    }
    expect(mocks.exchangeSmartAuthorizationCode).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ method: "private_key_jwt", clientId: "signed", kid: "fixture-key" }),
    }));
  });

  it.each([
    "pkce-verifier",
    '{"version":1,"verifier":"pkce-verifier","profile":{"environment":"production","method":"public","hospitalApproved":false},"brandName":"Example Health","fhirBaseUrl":"https://fhir.example.test/FHIR/R4","resourceTypes":["Patient","Observation"]}',
  ])("exchanges a historical Epic verifier serialization", async serialized => {
    mocks.getPrisma.mockReturnValue(createHarness(null).prisma);
    mocks.openClinicalOauthVerifier.mockResolvedValue(serialized);
    await finishAuthorization();
    expect(mocks.exchangeSmartAuthorizationCode).toHaveBeenCalledWith(expect.objectContaining({
      verifier: "pkce-verifier", auth: { method: "public", clientId: "epic-client-id" },
    }));
  });

  it.each(["moved", "foreign-token", "retired"])("uses the original bound profile when the directory or registration is %s", async change => {
    vi.stubEnv("CLINICAL_RECORDS_WRITE_GRANT_PROFILES", "1");
    vi.stubEnv("EPIC_SMART_PUBLIC_CLIENT_ID", "epic-client-id");
    const harness = createHarness(null, change === "foreign-token" ? { tokenEndpoint: "https://elsewhere.example.test/token" } : {});
    mocks.getPrisma.mockReturnValue(harness.prisma);
    await startClinicalRecordConnection({ claim: CONNECT_CLAIM, providerDirectoryEntryId: PROVIDER_ID,
      request: new Request("https://app.example.test/start", { method: "POST" }) });
    mocks.openClinicalOauthVerifier.mockResolvedValue(mocks.sealClinicalOauthVerifier.mock.lastCall![0].value);
    mocks.resolveClinicalProviderDirectoryEntry.mockReturnValue({ ...provider, fhirBaseUrl: "https://moved.example.test/fhir" });
    if (change === "retired") vi.stubEnv("EPIC_SMART_PUBLIC_CLIENT_ID", "replacement");
    if (change !== "moved") {
      await expect(finishAuthorization()).rejects.toThrow();
      expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
      return;
    }
    vi.stubEnv("EPIC_SMART_PERSISTENT_CREDENTIALS", JSON.stringify({
      [PROVIDER_ID]: { clientId: "epic-client-id", clientSecret: "synthetic-only" },
    }));
    await finishAuthorization();
    expect(mocks.exchangeSmartAuthorizationCode).toHaveBeenCalledWith(expect.objectContaining({
      auth: { method: "public", clientId: "epic-client-id" }, tokenEndpoint: "https://fhir.example.test/oauth2/token",
    }));
    expect(mocks.sealClinicalConnectionFhirBaseUrl).toHaveBeenCalledWith(expect.objectContaining({ value: provider.fhirBaseUrl }));
  });

  it("rejects a replacement Basic credential before exchanging a bound callback", async () => {
    vi.stubEnv("CLINICAL_RECORDS_WRITE_GRANT_PROFILES", "1");
    const setSecret = (clientSecret: string) => vi.stubEnv("EPIC_SMART_PERSISTENT_CREDENTIALS",
      JSON.stringify({ [PROVIDER_ID]: { clientId: "epic-client-id", clientSecret } }));
    setSecret("synthetic-original");
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    await startClinicalRecordConnection({ claim: CONNECT_CLAIM, providerDirectoryEntryId: PROVIDER_ID,
      request: new Request("https://app.example.test/start", { method: "POST" }) });
    const verifier = mocks.sealClinicalOauthVerifier.mock.lastCall![0].value;
    expect(verifier).not.toContain("synthetic-original");
    mocks.openClinicalOauthVerifier.mockResolvedValue(verifier);
    mocks.resolveClinicalProviderDirectoryEntry.mockReturnValue({ ...provider, fhirBaseUrl: "https://moved.example.test/fhir" });
    setSecret("synthetic-replacement");
    await expect(finishAuthorization()).rejects.toMatchObject({ code: "CLINICAL_RECORD_PROVIDER_CONFIGURATION_CHANGED" });
    expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
  });

  it("services the stored public session after switching the active client", async () => {
    vi.stubEnv("EPIC_SMART_PUBLIC_CLIENT_ID", "old-public");
    vi.stubEnv("EPIC_SMART_ASYMMETRIC_CLIENT_ID", "new-signed");
    vi.stubEnv("EPIC_SMART_CLIENT_ID", "new-signed");
    const harness = createHarness(null, { clientId: "old-public" });
    mocks.getPrisma.mockReturnValue(harness.prisma);
    await finishAuthorization();
    expect(mocks.exchangeSmartAuthorizationCode).toHaveBeenCalledWith(expect.objectContaining({
      auth: { method: "public", clientId: "old-public" },
    }));
  });

  it.each(["distinct-basic", "new-signed"])("refuses an unprovisioned production signer or colliding Basic ID", async basicId => {
    vi.stubEnv("EPIC_SMART_PUBLIC_CLIENT_ID", "old-public");
    vi.stubEnv("EPIC_SMART_ASYMMETRIC_CLIENT_ID", "new-signed");
    vi.stubEnv("EPIC_SMART_CLIENT_ID", "new-signed");
    vi.stubEnv("EPIC_SMART_PERSISTENT_CREDENTIALS", JSON.stringify({ [PROVIDER_ID]: { clientId: basicId, clientSecret: "secret" } }));
    const harness = createHarness(null, { clientId: "new-signed" });
    mocks.getPrisma.mockReturnValue(harness.prisma);
    await expect(startClinicalRecordConnection({ claim: CONNECT_CLAIM, providerDirectoryEntryId: PROVIDER_ID,
      request: new Request("https://app.example.test/start", { method: "POST" }) })).rejects.toThrow();
    await expect(finishAuthorization()).rejects.toThrow();
    expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
    expect(mocks.discoverSmartConfiguration).not.toHaveBeenCalled();
  });

  it("asks for ongoing access whenever the provider has a confidential client, with no member option", async () => {
    vi.stubEnv("EPIC_SMART_PERSISTENT_CREDENTIALS", JSON.stringify({ [PROVIDER_ID]: { clientId: "persistent-client", clientSecret: "synthetic-secret" } }));
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);

    await startClinicalRecordConnection({
      claim: CONNECT_CLAIM,
      providerDirectoryEntryId: PROVIDER_ID,
      request: new Request(
        "https://join.example.test/api/clinical-records/connect-intents/start",
        { headers: { origin: "https://join.example.test" }, method: "POST" },
      ),
    });

    expect(mocks.discoverSmartConfiguration).toHaveBeenCalledWith(expect.objectContaining({ requestOfflineAccess: true }));
    expect(harness.oauthSessionCreate.mock.calls[0]?.[0]?.data).toMatchObject({ clientId: "persistent-client" });
  });

  it("keeps a one-time import where the provider has no confidential client", async () => {
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);

    await startClinicalRecordConnection({
      claim: CONNECT_CLAIM,
      providerDirectoryEntryId: PROVIDER_ID,
      request: new Request(
        "https://join.example.test/api/clinical-records/connect-intents/start",
        { headers: { origin: "https://join.example.test" }, method: "POST" },
      ),
    });

    expect(mocks.discoverSmartConfiguration).toHaveBeenCalledWith(expect.objectContaining({ requestOfflineAccess: false }));
  });

  it("seals an offline grant with its confidential client binding", async () => {
    vi.stubEnv("EPIC_SMART_PERSISTENT_CREDENTIALS", JSON.stringify({ [PROVIDER_ID]: { clientId: "persistent-client", clientSecret: "synthetic-secret" } }));
    const scopes = ["patient/Patient.rs", "patient/Observation.rs", "offline_access"];
    const harness = createHarness(null, { clientId: "persistent-client", requestedScopesJson: scopes });
    mocks.getPrisma.mockReturnValue(harness.prisma);
    mocks.exchangeSmartAuthorizationCode.mockResolvedValue({ accessToken: "access", refreshToken: "refresh", expiresInSeconds: 300,
      grantedScopes: scopes, patientId: "patient-low-entropy" });
    await finishAuthorization();
    expect(mocks.exchangeSmartAuthorizationCode).toHaveBeenCalledWith(expect.objectContaining({ auth: { method: "basic", clientId: "persistent-client", clientSecret: "synthetic-secret" } }));
    expect(harness.connectionCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ refreshTokenEncrypted: "sealed-refreshToken", nextSyncAt: expect.any(Date) }) });
    const sealed = mocks.sealClinicalConnectionSecret.mock.calls.find(([input]) => input.field === "refreshToken")![0];
    expect(JSON.parse(sealed.value)).toMatchObject({ clientId: "persistent-client", refreshToken: "refresh", tokenEndpoint: "https://fhir.example.test/oauth2/token" });
  });

  it("persists only encrypted patient context, not a patient-id derivative", async () => {
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);

    await finishAuthorization();

    const created = harness.connectionCreate.mock.calls[0]?.[0]?.data as Record<string, unknown>;
    expect(created.patientIdEncrypted).toBe("sealed-patientId");
    expect(created.fhirBaseUrlEncrypted).toBe("sealed-fhir-base-url");
    expect(created.refreshTokenEncrypted).toBeNull();
    expect(created.retrievalGeneration).toBe(1);
    expect(created).not.toHaveProperty("fhirBaseUrl");
    expect(created).not.toHaveProperty("patientIdHash");
    expect(mocks.sealClinicalConnectionSecret.mock.calls.map(([input]) => input.field)).toEqual([
      "patientId",
      "patientBinding",
      "accessToken",
    ]);
    expect(harness.retrievalRunCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        generation: 1,
        grantedScopesJson: ["patient/Patient.rs", "patient/Observation.rs"],
        retrievalPlanJson: {
          evidenceRepresentation: "original-json-v1",
          schemaVersion: "murph.clinical-retrieval-plan.v1",
          slices: [
            expect.objectContaining({
              queryScopeId: "patient-demographics",
              resourceType: "Patient",
              sliceId: "whole",
            }),
            expect.objectContaining({
              queryScopeId: "laboratory-observations",
              resourceType: "Observation",
              sliceId: "whole",
            }),
            expect.objectContaining({
              coverage: "whole-family",
              queryScopeId: "observation-assessments",
              resourceType: "Observation",
            }),
            expect.objectContaining({
              coverage: "whole-family",
              queryScopeId: "observation-sdoh-assessments",
              resourceType: "Observation",
            }),
            expect.objectContaining({
              coverage: "whole-family",
              queryScopeId: "observation-social-history",
              resourceType: "Observation",
            }),
            expect.objectContaining({
              coverage: "whole-family",
              queryScopeId: "vital-sign-observations",
              resourceType: "Observation",
            }),
            expect.objectContaining({
              coverage: "whole-family",
              queryScopeId: "outside-vital-sign-observations",
              resourceType: "Observation",
            }),
          ],
        },
        retrievalProtocol: "query-slices-v2",
        status: "queued",
      }),
    });
    const retrievalRun = harness.retrievalRunCreate.mock.calls[0]?.[0]?.data as {
      createdAt: Date;
      retrievalPlanJson: { slices: Array<{ coverage: string; to?: string }> };
    };
    expect(retrievalRun.retrievalPlanJson.slices
      .every((slice) => slice.coverage === "whole-family" && slice.to === undefined)).toBe(true);
    expect(harness.connectionCreate).toHaveBeenCalledTimes(1);
    expect(harness.retrievalRunCreate).toHaveBeenCalledTimes(1);
    expect(harness.connectIntentUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.appendClinicalRetrievalWakeTx).toHaveBeenCalledTimes(1);
    expect(mocks.signalClinicalRetrievalWake).toHaveBeenCalledTimes(1);
  });

  it("creates the connection and retrieval run before completing the intent and appending the wake", async () => {
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    mocks.appendClinicalRetrievalWakeTx.mockImplementationOnce(async () => {
      harness.callOrder.push("wake:append");
      return {
        id: "mailbox_1",
        lane: "system",
        laneSeq: "1",
        userId: MEMBER_ID,
      };
    });

    await finishAuthorization();

    expect(harness.callOrder.filter((entry) => [
      "connection:create",
      "retrieval-run:create",
      "intent:complete",
      "wake:append",
    ].includes(entry))).toEqual([
      "connection:create",
      "retrieval-run:create",
      "intent:complete",
      "wake:append",
    ]);
    expect(harness.connectionFindUnique).toHaveBeenCalledTimes(3);
    expect(harness.durableConnections).toHaveLength(1);
    expect(harness.durableRetrievalRuns).toHaveLength(1);
  });

  it("prepares every connection ciphertext before opening the persistence transaction", async () => {
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    const sealStarted = createDeferred();
    const releaseSeal = createDeferred();
    mocks.sealClinicalConnectionFhirBaseUrl.mockImplementation(async (input) => {
      harness.callOrder.push("seal:fhirBaseUrl:start");
      expect(harness.transactionDepth).toBe(0);
      expect(input).not.toHaveProperty("prisma");
      sealStarted.resolve();
      await releaseSeal.promise;
      harness.callOrder.push("seal:fhirBaseUrl:end");
      return "sealed-fhir-base-url";
    });
    mocks.sealClinicalConnectionSecret.mockImplementation(async (input: {
      connectionId: string;
      field: string;
      tokenVersion: number;
    }) => {
      harness.callOrder.push(`seal:${input.field}`);
      expect(harness.transactionDepth).toBe(0);
      expect(input).not.toHaveProperty("prisma");
      return `sealed-${input.field}`;
    });
    mocks.signalClinicalRetrievalWake.mockImplementation(async () => {
      expect(harness.transactionDepth).toBe(0);
      expect(getHostedDomainRootUnwrapCache()).toBe(undefined);
      harness.callOrder.push("signal:wake");
    });

    const authorization = finishAuthorization();
    await sealStarted.promise;

    expect(harness.transactionDepth).toBe(0);
    expect(harness.transactionCalls).toBe(1);
    expect(harness.callOrder).toEqual([
      "transaction:1:start",
      "transaction:1:end",
      "seal:fhirBaseUrl:start",
    ]);

    releaseSeal.resolve();
    await authorization;

    expect(harness.callOrder).toEqual([
      "transaction:1:start",
      "transaction:1:end",
      "seal:fhirBaseUrl:start",
      "seal:fhirBaseUrl:end",
      "seal:patientId",
      "seal:patientBinding",
      "seal:accessToken",
      "transaction:2:start",
      "connection:create",
      "retrieval-run:create",
      "intent:complete",
      "transaction:2:end",
      "signal:wake",
    ]);
    const fhirSealInput = mocks.sealClinicalConnectionFhirBaseUrl.mock.calls[0]?.[0];
    const secretSealInputs = mocks.sealClinicalConnectionSecret.mock.calls.map(([input]) => input);
    expect(secretSealInputs).toEqual([
      expect.objectContaining({
        connectionId: fhirSealInput?.connectionId,
        field: "patientId",
        tokenVersion: 1,
      }),
      expect.objectContaining({ connectionId: fhirSealInput?.connectionId, field: "patientBinding", tokenVersion: 1 }),
      expect.objectContaining({
        connectionId: fhirSealInput?.connectionId,
        field: "accessToken",
        tokenVersion: 1,
      }),
    ]);
    expect(harness.connectionCreate.mock.calls[0]?.[0]?.data.id).toBe(
      fhirSealInput?.connectionId,
    );
  });

  it("prewarms the ingress root before persistence and reuses the scoped root inside the transaction", async () => {
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    const prewarmStarted = createDeferred();
    const releasePrewarm = createDeferred();
    const issuedRootKeys: Uint8Array[] = [];
    const sealScopes: object[] = [];
    const cachedRoots = new WeakMap<
      object,
      Promise<{ envelope: { rootKeyId: string }; rootKey: Uint8Array }>
    >();
    let prewarmScope: object | undefined;
    let rootKeyAtPersistenceTransactionOpen: number[] | null = null;
    const requireCacheScope = () => {
      const scope = getHostedDomainRootUnwrapCache();
      if (!scope) throw new Error("Clinical Records persistence ran outside the unwrap cache");
      return scope;
    };
    const rootLookup = vi.fn(async (input: { prisma?: unknown }) => {
      if (harness.transactionDepth > 0) {
        throw new Error("Ingress root lookup ran inside the persistence transaction");
      }
      expect(input.prisma).toBe(harness.prisma);
      harness.callOrder.push("root:lookup");
      return { rootKeyId: "rk_ingress_1" };
    });
    const kmsProviderUnwrap = vi.fn(async () => {
      if (harness.transactionDepth > 0) {
        throw new Error("Ingress KMS unwrap ran inside the persistence transaction");
      }
      harness.callOrder.push("kms:unwrap:start");
      prewarmStarted.resolve();
      await releasePrewarm.promise;
      if (harness.transactionDepth > 0) {
        throw new Error("Persistence transaction opened before ingress KMS unwrap completed");
      }
      harness.callOrder.push("kms:unwrap:end");
      return new Uint8Array([1, 2, 3, 4]);
    });
    mocks.sealClinicalConnectionFhirBaseUrl.mockImplementation(async () => {
      sealScopes.push(requireCacheScope());
      return "sealed-fhir-base-url";
    });
    mocks.sealClinicalConnectionSecret.mockImplementation(async (input: { field: string }) => {
      sealScopes.push(requireCacheScope());
      return `sealed-${input.field}`;
    });
    mocks.unwrapHostedDomainRootForWeb.mockImplementation(async (input: {
      domain: string;
      prisma?: unknown;
      retainFailureInScopedCache?: boolean;
      userId: string;
    }) => {
      const scope = requireCacheScope();
      let pending = cachedRoots.get(scope);
      if (!pending) {
        prewarmScope = scope;
        pending = (async () => ({
          envelope: await rootLookup(input),
          rootKey: await kmsProviderUnwrap(),
        }))();
        cachedRoots.set(scope, pending);
      }
      const cached = await pending;
      const rootKey = Uint8Array.from(cached.rootKey);
      issuedRootKeys.push(rootKey);
      return { envelope: cached.envelope, rootKey };
    });
    mocks.appendClinicalRetrievalWakeTx.mockImplementationOnce(async ({ tx }) => {
      expect(harness.transactionDepth).toBe(1);
      expect(requireCacheScope()).toBe(prewarmScope);
      const mailboxRoot = await mocks.unwrapHostedDomainRootForWeb({
        domain: "ingress",
        prisma: tx,
        userId: MEMBER_ID,
      });
      mailboxRoot.rootKey.fill(0);
      harness.callOrder.push("wake:append");
      return {
        id: "mailbox_1",
        lane: "system",
        laneSeq: "1",
        userId: MEMBER_ID,
      };
    });
    harness.transactionStart.mockImplementation((call: number) => {
      if (call === 2) {
        rootKeyAtPersistenceTransactionOpen = issuedRootKeys[0]
          ? [...issuedRootKeys[0]]
          : null;
      }
    });

    const authorization = finishAuthorization();
    await Promise.race([
      prewarmStarted.promise,
      authorization.then(() => {
        throw new Error("Clinical Records persistence completed without awaiting ingress prewarm");
      }),
    ]);

    expect(harness.transactionDepth).toBe(0);
    expect(harness.transactionCalls).toBe(1);
    expect(harness.callOrder).not.toContain("transaction:2:start");

    releasePrewarm.resolve();
    await authorization;

    expect(rootLookup).toHaveBeenCalledTimes(1);
    expect(kmsProviderUnwrap).toHaveBeenCalledTimes(1);
    expect(mocks.unwrapHostedDomainRootForWeb).toHaveBeenNthCalledWith(1, {
      domain: "ingress",
      prisma: harness.prisma,
      retainFailureInScopedCache: true,
      userId: MEMBER_ID,
    });
    expect(mocks.unwrapHostedDomainRootForWeb).toHaveBeenNthCalledWith(2, {
      domain: "ingress",
      prisma: harness.tx,
      userId: MEMBER_ID,
    });
    expect(sealScopes).toHaveLength(4);
    expect(sealScopes.every((scope) => scope === prewarmScope)).toBe(true);
    expect(rootKeyAtPersistenceTransactionOpen).toEqual([0, 0, 0, 0]);
    expect(issuedRootKeys.map((rootKey) => [...rootKey])).toEqual([
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ]);
    expect(harness.callOrder.indexOf("kms:unwrap:end")).toBeLessThan(
      harness.callOrder.indexOf("transaction:2:start"),
    );
  });

  it("rechecks launch consent inside the persistence transaction after ciphertext preparation", async () => {
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    const sealStarted = createDeferred();
    const releaseSeal = createDeferred();
    let launchConsentGranted = true;
    mocks.sealClinicalConnectionFhirBaseUrl.mockImplementation(async () => {
      sealStarted.resolve();
      await releaseSeal.promise;
      return "sealed-fhir-base-url";
    });
    mocks.assertHostedLaunchRequiredConsentGranted.mockImplementation(async ({ prisma }) => {
      if (prisma === harness.tx && !launchConsentGranted) {
        throw Object.assign(new Error("launch consent withdrawn"), {
          code: "HOSTED_CONSENT_REQUIRED",
        });
      }
    });

    const authorization = finishAuthorization();
    await sealStarted.promise;
    launchConsentGranted = false;
    releaseSeal.resolve();

    await expect(authorization).rejects.toMatchObject({ code: "HOSTED_CONSENT_REQUIRED" });
    expect(mocks.assertHostedLaunchRequiredConsentGranted).toHaveBeenLastCalledWith({
      memberId: MEMBER_ID,
      prisma: harness.tx,
    });
    expect(harness.connectionCreate).not.toHaveBeenCalled();
    expect(harness.retrievalRunCreate).not.toHaveBeenCalled();
    expect(mocks.appendClinicalRetrievalWakeTx).not.toHaveBeenCalled();
    expect(mocks.signalClinicalRetrievalWake).not.toHaveBeenCalled();
  });

  it.each(["busy", "quiet", "settling", "grace-elapsed"] as const)(
    "applies start and callback eligibility for a %s prior run", async kind => {
      const existing = existingConnection();
      const previous = existing.retrievalRuns[0]!;
      if (kind === "busy") previous.createdAt = new Date();
      if (kind === "settling" || kind === "grace-elapsed") {
        existing.status = "needs_reauth";
        previous.status = "needs_reauth";
        previous.completedAt = kind === "settling" ? new Date() : new Date(0);
      }
      const h = createHarness(existing);
      mocks.getPrisma.mockReturnValue(h.prisma);
      const start = () => startClinicalRecordConnection({ claim: CONNECT_CLAIM, providerDirectoryEntryId: PROVIDER_ID,
        request: new Request("https://join.example.test/api/clinical-records/connect-intents/start", { method: "POST" }) });
      if (kind === "settling") {
        await expect(start()).rejects.toMatchObject({ code: "CLINICAL_RECORD_CONNECTION_ALREADY_EXISTS" });
        await expect(finishAuthorization()).rejects.toMatchObject({ code: "CLINICAL_RECORD_CONNECTION_ALREADY_EXISTS" });
        expect(mocks.discoverSmartConfiguration).not.toHaveBeenCalled();
        expect(mocks.sealClinicalConnectionSecret).not.toHaveBeenCalled();
        expect(h.retrievalRunCreate).not.toHaveBeenCalled();
        return;
      }
      await start();
      expect(h.tx.clinicalRecordRetrievalRun.updateMany).not.toHaveBeenCalled();
      expect(h.retrievalRunCreate).not.toHaveBeenCalled();
      h.tx.clinicalRecordRetrievalRun.updateMany.mockResolvedValue({ count: 1 });
      await finishAuthorization();
      if (!previous.completedAt) expect(h.tx.clinicalRecordRetrievalRun.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: previous.id, completedAt: null, generation: 1 }),
        data: { status: "canceled", completedAt: expect.any(Date), lastErrorCode: "superseded" },
      });
      expect(h.retrievalRunCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ generation: 2, connectionId: existing.id }) });
      expect(h.retrievalRunCreate).not.toHaveBeenCalledWith({ data: expect.objectContaining({ notificationTokenVersion: expect.any(Number) }) });
    });

  it("refuses replacement when the open run starts settling between callback preflight and persistence", async () => {
    const open = existingConnection();
    const settling = existingConnection("needs_reauth");
    Object.assign(settling.retrievalRuns[0]!, { status: "needs_reauth", completedAt: new Date() });
    const h = createHarness(open);
    mocks.getPrisma.mockReturnValue(h.prisma);
    h.connectionFindUnique.mockResolvedValueOnce(open).mockResolvedValueOnce(open).mockResolvedValueOnce(settling);
    await expect(finishAuthorization()).rejects.toMatchObject({ code: "CLINICAL_RECORD_CONNECTION_ALREADY_EXISTS" });
    expect(mocks.sealClinicalConnectionSecret).toHaveBeenCalled();
    expect(h.tx.clinicalRecordRetrievalRun.updateMany).not.toHaveBeenCalled();
    expect(h.tx.clinicalRecordConnection.update).not.toHaveBeenCalled();
    expect(h.retrievalRunCreate).not.toHaveBeenCalled();
    expect(mocks.appendClinicalRetrievalWakeTx).not.toHaveBeenCalled();
  });

  it("maps the member-provider uniqueness race to the same bounded conflict", async () => {
    const harness = createHarness(null);
    harness.connectionCreate.mockRejectedValueOnce({ code: "P2002" });
    mocks.getPrisma.mockReturnValue(harness.prisma);

    await expect(finishAuthorization()).rejects.toMatchObject({
      code: "CLINICAL_RECORD_CONNECTION_ALREADY_EXISTS",
    });
    expect(harness.retrievalRunCreate).not.toHaveBeenCalled();
    expect(mocks.appendClinicalRetrievalWakeTx).not.toHaveBeenCalled();
    expect(mocks.signalClinicalRetrievalWake).not.toHaveBeenCalled();
  });

  it("does not persist or signal when the connect intent is superseded during preparation", async () => {
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    const sealStarted = createDeferred();
    const releaseSeal = createDeferred();
    mocks.sealClinicalConnectionFhirBaseUrl.mockImplementation(async () => {
      sealStarted.resolve();
      await releaseSeal.promise;
      return "sealed-fhir-base-url";
    });

    const authorization = finishAuthorization();
    await sealStarted.promise;
    harness.connectIntentUpdateMany.mockImplementationOnce(async () => {
      harness.callOrder.push("intent:complete");
      return { count: 0 };
    });
    releaseSeal.resolve();

    await expect(authorization).rejects.toMatchObject({
      code: "CLINICAL_RECORD_CONNECT_INTENT_SUPERSEDED",
    });
    expect(harness.callOrder.filter((entry) => [
      "connection:create",
      "retrieval-run:create",
      "intent:complete",
    ].includes(entry))).toEqual([
      "connection:create",
      "retrieval-run:create",
      "intent:complete",
    ]);
    expect(harness.connectionCreate).toHaveBeenCalledTimes(1);
    expect(harness.retrievalRunCreate).toHaveBeenCalledTimes(1);
    expect(harness.durableConnections).toEqual([]);
    expect(harness.durableRetrievalRuns).toEqual([]);
    expect(harness.callOrder).toContain("transaction:2:rollback");
    expect(mocks.appendClinicalRetrievalWakeTx).not.toHaveBeenCalled();
    expect(mocks.signalClinicalRetrievalWake).not.toHaveBeenCalled();
  });

  it("locks the exact OAuth session before replay classification and consume", async () => {
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);

    await finishAuthorization();

    expect(harness.oauthSessionLock).toHaveBeenCalledTimes(3);
    expect(String(harness.oauthSessionLock.mock.calls[1]?.[0].join("?"))).toContain("hosted_member");
    expect(harness.oauthSessionLock.mock.invocationCallOrder[1]).toBeLessThan(
      mocks.assertHostedLaunchRequiredConsentGranted.mock.invocationCallOrder.at(-1)!,
    );
    const lockSql = String(
      harness.oauthSessionLock.mock.calls[0]?.[0].join("?"),
    );
    expect(lockSql).toContain(
      'FROM "clinical_record_oauth_session" AS oauth_session',
    );
    expect(lockSql).toContain('WHERE oauth_session."state_hash" = ?');
    expect(lockSql).toContain("FOR UPDATE OF oauth_session");
    expect(harness.oauthSessionLock.mock.calls[0]?.slice(1)).toEqual([
      "state-hash",
    ]);
    expect(
      harness.oauthSessionLock.mock.invocationCallOrder[0]
        ?? Number.POSITIVE_INFINITY,
    ).toBeLessThan(
      harness.oauthSessionFindUnique.mock.invocationCallOrder[0]
        ?? Number.POSITIVE_INFINITY,
    );
    expect(
      harness.oauthSessionFindUnique.mock.invocationCallOrder[0]
        ?? Number.POSITIVE_INFINITY,
    ).toBeLessThan(
      harness.oauthSessionUpdateMany.mock.invocationCallOrder[0]
        ?? Number.POSITIVE_INFINITY,
    );
  });

  it("rejects a superseded OAuth session before exchanging its provider code", async () => {
    const harness = createHarness(null, {
      consumedAt: new Date("2026-07-10T12:02:00.000Z"),
    });
    mocks.getPrisma.mockReturnValue(harness.prisma);

    await expect(finishAuthorization()).rejects.toMatchObject({
      code: "CLINICAL_RECORD_OAUTH_STATE_REPLAYED",
    });
    expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
    expect(harness.connectionCreate).not.toHaveBeenCalled();
  });

  it("rejects an expired OAuth callback without mutating or deleting its owner", async () => {
    const harness = createHarness(null, {
      expiresAt: new Date("2000-07-10T12:02:00.000Z"),
    });
    mocks.getPrisma.mockReturnValue(harness.prisma);

    await expect(finishAuthorization()).rejects.toMatchObject({
      code: "CLINICAL_RECORD_OAUTH_STATE_EXPIRED",
    });

    expect(harness.oauthSessionUpdateMany).not.toHaveBeenCalled();
    expect(harness.oauthSessionDeleteMany).not.toHaveBeenCalled();
    expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
    expect(harness.connectionCreate).not.toHaveBeenCalled();
  });

  it("rejects OAuth state bound to another member or browser session before token exchange", async () => {
    for (const oauthOverrides of [
      { memberId: "member_clinical_other" },
      { webSessionId: "hws_clinical_other" },
    ]) {
      const harness = createHarness(null, oauthOverrides);
      mocks.getPrisma.mockReturnValue(harness.prisma);

      await expect(finishAuthorization()).rejects.toMatchObject({
        code: "CLINICAL_RECORD_OAUTH_STATE_INVALID",
      });
      expect(harness.connectionCreate).not.toHaveBeenCalled();
    }

    expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
    expect(mocks.openClinicalOauthVerifier).not.toHaveBeenCalled();
  });

  it("classifies a provider callback error without a code as a connection failure", async () => {
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);

    await expect(finishClinicalRecordAuthorization({
      code: null,
      providerDenied: false,
      providerError: true,
      request: new Request(
        "https://join.example.test/api/clinical-records/oauth/callback",
      ),
      state: "opaque-state",
    })).rejects.toMatchObject({
      code: "CLINICAL_RECORD_AUTHORIZATION_FAILED",
    });
    expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
    expect(harness.connectionCreate).not.toHaveBeenCalled();
  });
  it.each(["code=code", "error=access_denied"])("rejects wrong proof before any state access for %s", async query => {
    const h = createHarness(null, nativeRow);
    mocks.getPrisma.mockReturnValue(h.prisma);
    mocks.bearer.mockResolvedValue(nativeAuth);
    const response = await nativeComplete(nativeReturn(query, "different-session"));
    expect((await response.json()).error.code).toBe("CALLBACK_PROOF_INVALID");
    expect(h.transactionCalls).toBe(0);
    expect(h.oauthSessionFindUnique).not.toHaveBeenCalled();
    expect(h.oauthSessionUpdateMany).not.toHaveBeenCalled();
  });

  it("returns expired for an authenticated old proof before accessing the OAuth row", async () => {
    const h = createHarness(null, nativeRow);
    mocks.getPrisma.mockReturnValue(h.prisma);
    mocks.bearer.mockResolvedValue(nativeAuth);
    const now = new Date(Date.now() - 16 * 60_000);
    const expired = await nativeComplete(nativeReturn("code=code", nativeAuth.sessionId, now));
    expect(expired.status).toBe(200);
    expect(await expired.json()).toEqual({ outcome: "expired", sources: [], canAdd: true });
    const mismatch = await nativeComplete(nativeReturn("code=code", "other-session", now));
    expect(mismatch.status).toBe(400);
    expect((await mismatch.json()).error.code).toBe("CALLBACK_PROOF_INVALID");
    expect(h.transactionCalls).toBe(0);
    expect(h.oauthSessionFindUnique).not.toHaveBeenCalled();
    expect(h.oauthSessionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
  });

  it("expires a native session after ten minutes while the proof is still valid", async () => {
    const h = createHarness(null, { ...nativeRow, expiresAt: new Date(Date.now() - 1) });
    mocks.getPrisma.mockReturnValue(h.prisma);
    mocks.bearer.mockResolvedValue(nativeAuth);
    expect((await (await nativeComplete(nativeReturn("code=code"))).json()).outcome).toBe("expired");
    expect(h.oauthSessionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
  });

  it("keeps app and browser return authority separate even with identical member and session ids", async () => {
    const h = createHarness(null, nativeRow);
    mocks.getPrisma.mockReturnValue(h.prisma);
    await expect(finishAuthorization()).rejects.toMatchObject({ code: "CLINICAL_RECORD_OAUTH_STATE_INVALID" });
    expect(h.oauthSessionUpdateMany).not.toHaveBeenCalled();
    const browser = createHarness(null);
    mocks.getPrisma.mockReturnValue(browser.prisma);
    mocks.bearer.mockResolvedValue(nativeAuth);
    expect((await (await nativeComplete(nativeReturn("code=code"))).json()).outcome).toBe("failed");
    expect(browser.oauthSessionUpdateMany).not.toHaveBeenCalled();
  });

  it.each([{ memberId: "other-member" }, { webSessionId: "other-session" }])(
    "checks the native row owner independently of a valid proof", async mismatch => {
      const h = createHarness(null, { ...nativeRow, ...mismatch });
      mocks.getPrisma.mockReturnValue(h.prisma);
      mocks.bearer.mockResolvedValue(nativeAuth);
      expect((await (await nativeComplete(nativeReturn("error=access_denied"))).json()).outcome).toBe("failed");
      expect(h.oauthSessionUpdateMany).not.toHaveBeenCalled();
      expect(h.oauthSessionDeleteMany).not.toHaveBeenCalled();
    });

  it("rejects a consumed grant removed by consent withdrawal during exchange", async () => {
    const h = createHarness(null, nativeRow);
    const exchange = mocks.exchangeSmartAuthorizationCode.getMockImplementation()!;
    mocks.exchangeSmartAuthorizationCode.mockImplementationOnce(async (...args) => {
      h.oauthSessionFindUnique.mockResolvedValue(null);
      return exchange(...args);
    });
    mocks.getPrisma.mockReturnValue(h.prisma);
    mocks.bearer.mockResolvedValue(nativeAuth);
    expect((await (await nativeComplete(nativeReturn("code=code"))).json()).outcome).toBe("failed");
    expect(h.connectionCreate).not.toHaveBeenCalled();
    expect(h.retrievalRunCreate).not.toHaveBeenCalled();
    expect(mocks.appendClinicalRetrievalWakeTx).not.toHaveBeenCalled();
    expect(mocks.signalClinicalRetrievalWake).not.toHaveBeenCalled();
  });

  it("returns a fresh source listing on a valid-proof replay", async () => {
    const h = createHarness(null, nativeRow);
    mocks.getPrisma.mockReturnValue(h.prisma);
    mocks.bearer.mockResolvedValue(nativeAuth);
    const first = nativeReturn("code=code");
    const replay = first.clone();
    expect((await (await nativeComplete(first)).json()).outcome).toBe("connected");

    const row = { ...existingConnection(), displayName: "Sample source", providerDirectoryEntryId: PROVIDER_ID,
      connectedAt: new Date(), lastCheckedAt: null, lastErrorCode: null, retrievalRuns: [] };
    h.tx.clinicalRecordConnection.findMany.mockResolvedValueOnce([row]);
    const listing = await (await nativeComplete(replay)).json();
    expect(listing).toMatchObject({ outcome: null, canAdd: true, sources: [{ id: row.id }] });
    expect(h.tx.clinicalRecordConnection.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { memberId: MEMBER_ID } }));
    expect(h.oauthSessionUpdateMany).toHaveBeenCalledOnce();
    expect(mocks.exchangeSmartAuthorizationCode).toHaveBeenCalledOnce();
    expect(h.connectionCreate).toHaveBeenCalledOnce();
    expect(h.tx.clinicalRecordConnection.update).not.toHaveBeenCalled();
    expect(h.retrievalRunCreate).toHaveBeenCalledOnce();
    expect(mocks.appendClinicalRetrievalWakeTx).toHaveBeenCalledOnce();
    expect(mocks.signalClinicalRetrievalWake).toHaveBeenCalledOnce();
  });

  it("logs a classified native callback failure without echoing the return query", async () => {
    const h = createHarness(null, nativeRow);
    mocks.getPrisma.mockReturnValue(h.prisma);
    mocks.bearer.mockResolvedValue(nativeAuth);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await (await nativeComplete(nativeReturn("error=private-fixture"))).json()).outcome).toBe("failed");
      expect(warn.mock.calls).toEqual([["Native clinical authorization did not complete.", {
        eventCode: "clinical_native_completion_failed", errorCode: "CLINICAL_RECORD_AUTHORIZATION_FAILED", oauthError: "other",
      }]]);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([["access_denied", "canceled"], ["login_required", "sign_in_required"], ["server_error", "failed"]])(
    "consumes a proven native denial %s without exchange or browser intent", async (error, outcome) => {
      const h = createHarness(null, nativeRow);
      mocks.getPrisma.mockReturnValue(h.prisma);
      mocks.bearer.mockResolvedValue(nativeAuth);
      expect(await (await nativeComplete(nativeReturn(`error=${error}`))).json()).toEqual({ outcome, sources: [], canAdd: true });
      expect(h.oauthSessionUpdateMany).toHaveBeenCalledOnce();
      expect(h.connectIntentUpdateMany).not.toHaveBeenCalled();
      expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
    });

  it("uses the branded Preview login, binds the grant and queues patient-scoped retrieval from the phone", async () => {
    const h = createHarness(null, nativeRow);
    mocks.getPrisma.mockReturnValue(h.prisma);
    mocks.bearer.mockResolvedValue(nativeAuth);
    mocks.createSmartState.mockReturnValue({ state: nativeState, stateHash: "state-hash" });
    mocks.resolveClinicalProviderDirectoryEntry.mockReturnValue(ATHENA_PREVIEW_ENTRY);
    const scopes = ["openid", "launch/patient", "offline_access", "patient/Patient.read", "patient/Observation.read"];
    const origin = new URL(ATHENA_PREVIEW_ENTRY.fhirBaseUrl).origin;
    const tokenEndpoint = origin + "/oauth2/v1/token";
    mocks.discoverSmartConfiguration.mockResolvedValue({ authorizationEndpoint: origin + "/oauth2/v1/authorize", tokenEndpoint, requestedScopes: scopes });
    const callbackOrigin = "https://127.0.0.1:8443";
    vi.stubEnv("HOSTED_ONBOARDING_PUBLIC_BASE_URL", callbackOrigin);
    vi.stubEnv("CLINICAL_RECORDS_WRITE_GRANT_PROFILES", "1");
    vi.stubEnv("ATHENA_PREVIEW_SMART_CLIENT_ID", "preview-registered-fixture");
    vi.stubEnv("ATHENA_PREVIEW_SMART_PRIVATE_KEY_PEM", signerPem);
    mocks.namedAthenaPractice.mockReturnValue({ ...ATHENA_PREVIEW_ENTRY, brandName: "Frost Lantern Clinic" });
    expect((await (await nativeStart(post({ providerId: ATHENA_PREVIEW_ENTRY.id, appReturn: "ios-dev", practiceName: 7 }))).json())
      .error.code).toBe("INVALID_REQUEST");
    const start = () => nativeStart(post({ providerId: ATHENA_PREVIEW_ENTRY.id, appReturn: "ios-dev", practiceName: "Frost Lantern Clinic" }));
    expect((await (await start()).json()).error.code).toBe("CLINICAL_RECORD_PROVIDER_NOT_CONFIGURED");
    vi.stubEnv("CLINICAL_RECORDS_ATHENA_MEMBER_IDS", MEMBER_ID);
    h.prisma.hostedConsentGrant.findMany.mockResolvedValueOnce([]);
    expect((await (await start()).json()).error.code).toBe("CLINICAL_RECORD_PROCESSOR_APPROVAL_REQUIRED");
    expect(mocks.discoverSmartConfiguration).not.toHaveBeenCalled();
    const started = await (await start()).json();
    expect(started.authorizationUrl).toBe(callbackOrigin + "/api/clinical-records/athena/login?state=" + nativeState);
    expect(mocks.namedAthenaPractice).toHaveBeenLastCalledWith(ATHENA_PREVIEW_ENTRY, "Frost Lantern Clinic", undefined);
    expect(mocks.discoverSmartConfiguration).toHaveBeenCalledWith(expect.objectContaining({ endpointTrust: ATHENA_ENDPOINT_TRUST, permissionVersion: "v1" }));
    const stored = h.oauthSessionCreate.mock.lastCall![0].data;
    const binding = mocks.sealClinicalOauthVerifier.mock.lastCall![0].value;
    expect(JSON.parse(binding)).toMatchObject({ brandName: "Frost Lantern Clinic",
      profile: { integration: "athena-phr-r4", environment: "preview", method: "private_key_jwt" } });
    expect(stored).toMatchObject({ clientId: "athena-phr-r4", tokenEndpoint, requestedScopesJson: scopes });
    const session = { ...oauthSession(), ...stored, consumedAt: null };
    h.oauthSessionFindUnique.mockResolvedValueOnce(session);
    mocks.openClinicalOauthVerifier.mockResolvedValue(binding);
    mocks.buildSmartAuthorizationUrl.mockReturnValueOnce(origin + "/oauth2/v1/authorize?state=a&aud=b");
    const page = await athenaLogin(new Request(started.authorizationUrl));
    expect(await page.text()).toContain(origin + "/oauth2/v1/authorize?state=a&amp;aud=b");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(mocks.buildSmartAuthorizationUrl).toHaveBeenCalledWith(expect.objectContaining({
      authorizationEndpoint: origin + "/oauth2/v1/authorize", audience: ATHENA_PREVIEW_ENTRY.fhirBaseUrl,
      clientId: "preview-registered-fixture", state: nativeState, requestedScopes: scopes, nonce: expect.stringMatching(/^[a-zA-Z0-9_-]{43}$/u),
      challenge: createHash("sha256").update("pkce-verifier").digest("base64url"),
    }));
    h.oauthSessionFindUnique.mockResolvedValueOnce({ ...session, consumedAt: new Date() });
    expect((await athenaLogin(new Request(started.authorizationUrl))).status).toBe(400);
    vi.stubEnv("CLINICAL_RECORDS_ATHENA_MEMBER_IDS", "");
    h.oauthSessionFindUnique.mockResolvedValueOnce(session);
    mocks.exchangeSmartAuthorizationCode.mockResolvedValueOnce({ accessToken: "fixture-access", refreshToken: "fixture-refresh",
      expiresInSeconds: 900, grantedScopes: scopes, patientId: "a-80000.E-731" });
    const result = await nativeComplete(post({ query: `state=${nativeState}&code=synthetic`, completionProof: started.completionProof }));
    expect(await result.json()).toMatchObject({ outcome: "connected" });
    expect(h.durableConnections).toMatchObject([{ sourceSystem: "athena-fhir", requiresProcessorApprovals: true, displayName: "Frost Lantern Clinic" }]);
    const refresh = mocks.sealClinicalConnectionSecret.mock.calls.find(([item]) => item.field === "refreshToken")![0];
    expect(JSON.parse(refresh.value)).toMatchObject({ clientId: "athena-phr-r4", tokenEndpoint, profile: JSON.parse(binding).profile });
    expect(h.retrievalRunCreate).toHaveBeenCalledOnce();
  });

  it("starts without an intent and completes with the pinned redirect and current native authority", async () => {
    const h = createHarness(null, nativeRow);
    mocks.getPrisma.mockReturnValue(h.prisma);
    mocks.bearer.mockResolvedValue(nativeAuth);
    mocks.createSmartState.mockReturnValue({ state: nativeState, stateHash: "state-hash" });
    const started = await (await nativeStart(post({ providerId: PROVIDER_ID, appReturn: "ios-dev" }))).json();
    expect(started).toEqual({ authorizationUrl: expect.any(String), completionProof: expect.any(String) });
    expect(mocks.createSmartState).toHaveBeenCalledWith("ios-dev");
    const stored = h.oauthSessionCreate.mock.calls[0]?.[0].data;
    expect(stored).toMatchObject({ ...nativeRow, webSessionId: nativeAuth.sessionId });
    expect(stored.expiresAt.getTime() - stored.createdAt.getTime()).toBe(10 * 60_000);
    expect(mocks.buildSmartAuthorizationUrl).toHaveBeenCalledWith(expect.objectContaining({ redirectUri: stored.redirectUri }));
    h.oauthSessionFindUnique.mockResolvedValueOnce({ ...oauthSession(), ...nativeRow, redirectUri: stored.redirectUri });
    const result = await nativeComplete(post({ query: `state=${nativeState}&code=code`, completionProof: started.completionProof }));
    expect(await result.json()).toEqual({ outcome: "connected", sources: [], canAdd: true });
    expect(mocks.exchangeSmartAuthorizationCode).toHaveBeenCalledWith(expect.objectContaining({ redirectUri: stored.redirectUri }));
    expect(mocks.verifyNative).toHaveBeenCalledWith(nativeAuth, h.tx);
    expect(mocks.verifyNative).toHaveBeenCalledTimes(2);
    expect(h.connectIntentUpdateMany).not.toHaveBeenCalled();
  });

  it("preserves consent errors and prevents a revoked session from persisting a grant", async () => {
    const h = createHarness(null, nativeRow);
    mocks.getPrisma.mockReturnValue(h.prisma);
    mocks.bearer.mockResolvedValue(nativeAuth);
    mocks.assertHostedLaunchRequiredConsentGranted.mockRejectedValueOnce(hostedOnboardingError({
      code: "HOSTED_CONSENT_REQUIRED", httpStatus: 403, message: "Consent required.",
    }));
    expect((await (await nativeStart(post({ providerId: PROVIDER_ID, appReturn: "ios" }))).json()).error.code)
      .toBe("HOSTED_CONSENT_REQUIRED");
    expect(h.oauthSessionCreate).not.toHaveBeenCalled();
    mocks.verifyNative.mockRejectedValueOnce(hostedOnboardingError({ code: "AUTH_REQUIRED", httpStatus: 401, message: "Sign in." }));
    expect((await (await nativeComplete(nativeReturn("code=code"))).json()).error.code).toBe("AUTH_REQUIRED");
    expect(mocks.exchangeSmartAuthorizationCode).toHaveBeenCalledOnce();
    expect(h.connectionCreate).not.toHaveBeenCalled();
    expect(h.retrievalRunCreate).not.toHaveBeenCalled();
    expect(mocks.appendClinicalRetrievalWakeTx).not.toHaveBeenCalled();
    expect(mocks.signalClinicalRetrievalWake).not.toHaveBeenCalled();
  });

  describe("after the directory moves an entry's FHIR base", () => {
    const PINNED = productionProvider.fhirBaseUrl;
    const MOVED = "https://moved.example.test/FHIR/R4";
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");

    function finalizedSource(status: "active" | "disconnected", fhirBaseUrl = PINNED) {
      const existing = { ...existingConnection(status), fhirBaseHash: digest(fhirBaseUrl) };
      existing.retrievalRuns[0] = { ...existing.retrievalRuns[0]!, completedAt: new Date("2026-07-09T12:00:00Z"), status: "complete", outcomeCountsJson: {} };
      if (status === "disconnected") existing.disconnectedAt = new Date("2026-07-10T12:00:00Z");
      return existing;
    }

    /** Starts through one public path with the directory moved, then feeds that saved session to its callback. */
    async function startAfterMove(path: "browser" | "native", existing: ReturnType<typeof existingConnection> | null) {
      const h = createHarness(existing, path === "native" ? nativeRow : {});
      mocks.getPrisma.mockReturnValue(h.prisma);
      mocks.bearer.mockResolvedValue(nativeAuth);
      provider = { ...productionProvider, fhirBaseUrl: MOVED };
      if (path === "native") mocks.createSmartState.mockReturnValue({ state: nativeState, stateHash: "state-hash" });
      const started = path === "native"
        ? await (await nativeStart(post({ providerId: PROVIDER_ID, appReturn: "ios-dev" }))).json()
        : await startClinicalRecordConnection({ claim: CONNECT_CLAIM, providerDirectoryEntryId: PROVIDER_ID,
          request: new Request("https://app.example.test/start", { method: "POST" }) }).catch((error: { code: string }) => ({ error }));
      const verifierOpenScopes: unknown[] = [];
      const finish = async () => {
        h.oauthSessionFindUnique.mockResolvedValueOnce({ ...oauthSession(), ...h.oauthSessionCreate.mock.lastCall![0].data });
        const sealedVerifier = mocks.sealClinicalOauthVerifier.mock.lastCall![0].value;
        mocks.openClinicalOauthVerifier.mockImplementation(async () => {
          verifierOpenScopes.push(getHostedDomainRootUnwrapCache());
          return sealedVerifier;
        });
        if (path === "browser") return finishAuthorization().then(() => "connected");
        return (await (await nativeComplete(post({ query: `state=${nativeState}&code=code`, completionProof: started.completionProof }))).json()).outcome;
      };
      return { h, started, finish, verifierOpenScopes };
    }

    it.each([
      ["browser", false, "active"], ["browser", true, "active"], ["native", false, "active"], ["native", true, "active"],
      ["browser", false, "disconnected"], ["browser", true, "disconnected"], ["native", false, "disconnected"], ["native", true, "disconnected"],
    ] as const)("reauthorizes the same source at its pinned base (%s, bound=%s, %s)", async (path, bound, status) => {
      vi.stubEnv("CLINICAL_RECORDS_WRITE_GRANT_PROFILES", bound ? "1" : "");
      const existing = finalizedSource(status);
      // Each crypto step records the domain-root unwrap scope it ran in.
      const scopes: Record<string, unknown[]> = { pinnedOpen: [], verifierSeal: [], verifierOpen: [] };
      const record = (step: string) => scopes[step]!.push(getHostedDomainRootUnwrapCache());
      mocks.openClinicalConnectionFhirBaseUrl.mockImplementation(async () => { record("pinnedOpen"); return PINNED; });
      mocks.sealClinicalOauthVerifier.mockImplementation(async () => { record("verifierSeal"); return "sealed-verifier"; });
      const { h, finish, verifierOpenScopes } = await startAfterMove(path, existing);
      const [startScope] = scopes.pinnedOpen;
      expect(startScope).toBeDefined();
      expect(scopes.verifierSeal).toEqual([startScope]);
      expect(mocks.openClinicalConnectionFhirBaseUrl).toHaveBeenCalledWith({
        connectionId: existing.id, encrypted: existing.fhirBaseUrlEncrypted, memberId: MEMBER_ID,
      });
      expect(mocks.discoverSmartConfiguration).toHaveBeenCalledWith(expect.objectContaining({ fhirBaseUrl: PINNED }));
      expect(mocks.buildSmartAuthorizationUrl).toHaveBeenCalledWith(expect.objectContaining({ audience: PINNED }));
      expect(h.oauthSessionCreate.mock.lastCall![0].data).toMatchObject({ fhirBaseHash: digest(PINNED), clientId: "epic-client-id" });
      expect(await finish()).toBe("connected");
      // An unbound callback reopens the pinned base in the same unwrap scope as its verifier; a bound one uses its saved base.
      const [callbackScope] = verifierOpenScopes;
      expect(callbackScope).toBeDefined();
      expect(callbackScope).not.toBe(startScope);
      expect(scopes.pinnedOpen).toEqual(bound ? [startScope] : [startScope, callbackScope]);
      expect(mocks.exchangeSmartAuthorizationCode).toHaveBeenCalledWith(expect.objectContaining({
        tokenEndpoint: "https://fhir.example.test/oauth2/token", auth: { method: "public", clientId: "epic-client-id" },
      }));
      expect(h.tx.clinicalRecordConnection.update).toHaveBeenCalledWith({ where: { id: existing.id },
        data: expect.objectContaining({ fhirBaseHash: digest(PINNED), status: "active", tokenVersion: 2 }) });
      expect(mocks.sealClinicalConnectionFhirBaseUrl).toHaveBeenCalledWith(expect.objectContaining({ connectionId: existing.id, value: PINNED }));
      expect(h.connectionCreate).not.toHaveBeenCalled();
    });

    it.each(["browser", "native"] as const)("starts a first connection at the directory's current base (%s)", async path => {
      const { h } = await startAfterMove(path, null);
      expect(mocks.openClinicalConnectionFhirBaseUrl).not.toHaveBeenCalled();
      expect(mocks.discoverSmartConfiguration).toHaveBeenCalledWith(expect.objectContaining({ fhirBaseUrl: MOVED }));
      expect(h.oauthSessionCreate.mock.lastCall![0].data).toMatchObject({ fhirBaseHash: digest(MOVED) });
    });

    const untrusted = [
      ["a private address", "https://10.0.0.8/FHIR/R4", undefined],
      ["a trailing slash", `${PINNED}/`, undefined],
      ["plain HTTP", PINNED.replace("https:", "http:"), undefined],
      ["a stored hash for another base", PINNED, MOVED],
    ] as const;
    it.each(["browser", "native"].flatMap(path => untrusted.map(row => [path, ...row] as const)))(
      "(%s) refuses a pinned base with %s before discovery", async (path, _label, pinned, hashedAs) => {
        mocks.openClinicalConnectionFhirBaseUrl.mockResolvedValue(pinned);
        const { h, started } = await startAfterMove(path as "browser" | "native", finalizedSource("active", hashedAs ?? pinned));
        expect(started.error.code).toBe("CLINICAL_RECORD_PINNED_ENDPOINT_UNTRUSTED");
        expect(mocks.discoverSmartConfiguration).not.toHaveBeenCalled();
        expect(h.oauthSessionCreate).not.toHaveBeenCalled();
        expect(h.connectIntentUpdateMany).not.toHaveBeenCalled();
      });

    it("refuses an unbound callback whose source's pinned base fails the rules before token exchange", async () => {
      const pinned = "https://10.0.0.8/FHIR/R4";
      mocks.openClinicalConnectionFhirBaseUrl.mockResolvedValue(pinned);
      const harness = createHarness(finalizedSource("active", pinned), { fhirBaseHash: digest(pinned) });
      mocks.getPrisma.mockReturnValue(harness.prisma);
      await expect(finishAuthorization()).rejects.toMatchObject({ code: "CLINICAL_RECORD_PINNED_ENDPOINT_UNTRUSTED" });
      expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
      expect(harness.tx.clinicalRecordConnection.update).not.toHaveBeenCalled();
    });
  });
});

const nativeState = `crs_${"b".repeat(43)}`;
const nativeRow = { appReturn: "ios-dev", connectIntentClaimHash: null };
const nativeAuth = { credential: "synthetic-credential", proof: {}, member: { id: MEMBER_ID }, sessionId: "hws_clinical_1" };
const post = (body: unknown) => new Request("https://join.example.test/api/clinical-records/companion", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
function nativeReturn(query: string, sessionId = nativeAuth.sessionId, now?: Date) {
  const completionProof = buildHostedDeviceSyncAppCompletionProof({ memberId: MEMBER_ID, sessionId, now, state: nativeState, provider: "clinical-records" });
  return post({ query: `state=${nativeState}&${query}`, completionProof });
}

describe("Oracle-bound callbacks", () => {
  const ORACLE_ID = "oracle-0123456789abcdef0123";
  const BASE = "https://fhir-myrecord.cerner.com/r4/0aB1cD2e-synthetic";
  const TOKEN = "https://authorization.cerner.com/tenants/0aB1cD2e-synthetic/hosts/fhir-myrecord.cerner.com/protocols/oauth2/profiles/smart-v1/token";
  const PROFILE = { integration: "oracle-millennium-r4", environment: "production", method: "private_key_jwt" };
  const SCOPES = ["openid", "fhirUser", "launch/patient", "offline_access", "patient/Patient.read", "patient/Observation.read"];
  const binding = (overrides: Record<string, unknown> = {}) => JSON.stringify({ version: 1, verifier: "pkce-verifier", profile: PROFILE,
    brandName: "Synthetic Valley Hospital", fhirBaseUrl: BASE, resourceTypes: ["Patient", "Observation"], ...overrides });
  function oracleCallback(sessionOverrides: Partial<ReturnType<typeof oauthSession>> = {}) {
    vi.stubEnv("ORACLE_SMART_CLIENT_ID", "synthetic-oracle-client");
    vi.stubEnv("ORACLE_SMART_PRIVATE_KEY_PEM", signerPem);
    const harness = createHarness(null, { clientId: ORACLE_STORED_CLIENT_REFERENCE, providerDirectoryEntryId: ORACLE_ID, tokenEndpoint: TOKEN,
      redirectUri: "https://www.withmurph.ai/api/clinical-records/oauth/callback",
      fhirBaseHash: createHash("sha256").update(BASE).digest("hex"), requestedScopesJson: SCOPES, ...sessionOverrides });
    mocks.getPrisma.mockReturnValue(harness.prisma);
    mocks.openClinicalOauthVerifier.mockResolvedValue(binding());
    // No Oracle directory entry exists yet: the saved binding alone must carry the grant.
    mocks.resolveClinicalProviderDirectoryEntry.mockReturnValue(null);
    mocks.exchangeSmartAuthorizationCode.mockResolvedValue({ accessToken: "synthetic-access", refreshToken: "synthetic-refresh",
      expiresInSeconds: 570, grantedScopes: SCOPES, patientId: "12724066" });
    return harness;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireActiveHostedAppSessionFromRequest.mockResolvedValue({ member: { id: MEMBER_ID }, sessionId: "hws_clinical_1" });
    mocks.assertHostedLaunchRequiredConsentGranted.mockResolvedValue(undefined);
    mocks.signalClinicalRetrievalWake.mockResolvedValue(undefined);
    mocks.readGrantedSmartResourceTypes.mockReturnValue(["Patient", "Observation"]);
    mocks.sealClinicalConnectionFhirBaseUrl.mockResolvedValue("sealed-fhir-base-url");
    mocks.sealClinicalConnectionSecret.mockImplementation(async (input: { field: string }) => `sealed-${input.field}`);
    mocks.appendClinicalRetrievalWakeTx.mockResolvedValue({ id: "mailbox_1", lane: "system", laneSeq: "1", userId: MEMBER_ID });
    mocks.unwrapHostedDomainRootForWeb.mockImplementation(async () => ({ envelope: { rootKeyId: "rk_ingress_1" }, rootKey: new Uint8Array([1]) }));
  });
  afterEach(() => vi.unstubAllEnvs());

  it("exchanges with the Oracle signer at the trusted token URL and persists a cerner-fhir grant", async () => {
    const harness = oracleCallback();
    await finishAuthorization();
    expect(mocks.exchangeSmartAuthorizationCode).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ method: "private_key_jwt", clientId: "synthetic-oracle-client", kid: "fixture-key" }),
      tokenEndpoint: TOKEN, verifier: "pkce-verifier",
    }));
    expect(harness.durableConnections).toMatchObject([{ sourceSystem: "cerner-fhir", providerDirectoryEntryId: ORACLE_ID,
      displayName: "Synthetic Valley Hospital", requiresProcessorApprovals: true, refreshTokenEncrypted: "sealed-refreshToken" }]);
    expect(harness.durableRetrievalRuns).toMatchObject([{ retrievalPlanJson: buildOracleRetrievalPlan({ resourceTypes: ["Patient", "Observation"] }) }]);
    expect(mocks.sealClinicalConnectionFhirBaseUrl).toHaveBeenCalledWith(expect.objectContaining({ value: BASE }));
    const sealed = mocks.sealClinicalConnectionSecret.mock.calls.find(([input]) => input.field === "refreshToken")![0];
    expect(JSON.parse(sealed.value)).toMatchObject({ profile: PROFILE, clientId: ORACLE_STORED_CLIENT_REFERENCE, tokenEndpoint: TOKEN });
    // The credential-grade client ID reaches only the signed assertion, never a stored value.
    expect(JSON.stringify([harness.durableConnections, harness.durableRetrievalRuns, mocks.sealClinicalConnectionSecret.mock.calls]))
      .not.toContain("synthetic-oracle-client");
  });

  it.each([
    ["an untrusted token URL", () => oracleCallback({ tokenEndpoint: `${BASE}/token` }), "CLINICAL_RECORD_SMART_ENDPOINT_MISMATCH"],
    ["another tenant's token URL", () => oracleCallback({ tokenEndpoint: TOKEN.replace("0aB1cD2e-synthetic", "another-tenant") }),
      "CLINICAL_RECORD_SMART_ENDPOINT_MISMATCH"],
    ["a raw client ID saved in the session", () => oracleCallback({ clientId: "synthetic-oracle-client" }),
      "CLINICAL_RECORD_PROVIDER_CONFIGURATION_CHANGED"],
    ["a moved base", () => { oracleCallback(); mocks.openClinicalOauthVerifier.mockResolvedValue(binding({ fhirBaseUrl: `${BASE}x` })); },
      "CLINICAL_RECORD_PROVIDER_CONFIGURATION_CHANGED"],
    ["the kill switch", () => { oracleCallback(); vi.stubEnv("CLINICAL_RECORDS_ORACLE_DISABLED", "1"); }, "CLINICAL_RECORD_PROVIDER_NOT_CONFIGURED"],
    ["no signer", () => { oracleCallback(); vi.stubEnv("ORACLE_SMART_PRIVATE_KEY_PEM", ""); }, "CLINICAL_RECORD_PROVIDER_NOT_CONFIGURED"],
    ["missing processor approval", () => { oracleCallback().prisma.hostedConsentGrant.findMany.mockResolvedValueOnce([]); },
      "CLINICAL_RECORD_PROCESSOR_APPROVAL_REQUIRED"],
  ])("fails before token exchange with %s", async (_label, arrange, code) => {
    arrange();
    await expect(finishAuthorization()).rejects.toMatchObject({ code });
    expect(mocks.exchangeSmartAuthorizationCode).not.toHaveBeenCalled();
  });

  function sandboxStart() {
    const harness = createHarness(null);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    mocks.resolveClinicalProviderDirectoryEntry.mockReturnValue(ORACLE_SANDBOX_ENTRY);
    vi.stubEnv("CLINICAL_RECORDS_ORACLE_STARTS", "1");
    vi.stubEnv("CLINICAL_RECORDS_ORACLE_MEMBER_IDS", MEMBER_ID);
    vi.stubEnv("CLINICAL_RECORDS_WRITE_GRANT_PROFILES", "1");
    vi.stubEnv("ORACLE_SANDBOX_SMART_CLIENT_ID", "synthetic-sandbox");
    vi.stubEnv("ORACLE_SANDBOX_SMART_PRIVATE_KEY_PEM", signerPem);
    vi.stubEnv("HOSTED_ONBOARDING_PUBLIC_BASE_URL", new URL(ORACLE_SANDBOX_CALLBACK).origin);
    const start = () => startClinicalRecordConnection({ claim: CONNECT_CLAIM, providerDirectoryEntryId: ORACLE_SANDBOX_ENTRY.id,
      request: new Request(ORACLE_SANDBOX_CALLBACK, { method: "POST" }) });
    return { start, harness };
  }

  it("writes a sandbox binding and completes the saved session after starts and profile writes stop", async () => {
    const { start, harness } = sandboxStart();
    const tenant = ORACLE_SANDBOX_ENTRY.fhirBaseUrl.split("/").pop()!;
    const tokenEndpoint = TOKEN.replace("0aB1cD2e-synthetic", tenant);
    mocks.discoverSmartConfiguration.mockResolvedValue({ tokenEndpoint, requestedScopes: SCOPES });
    await start();
    expect(mocks.discoverSmartConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      endpointTrust: ORACLE_SMART_ENDPOINT_TRUST, permissionVersion: "v1", fhirBaseUrl: ORACLE_SANDBOX_ENTRY.fhirBaseUrl,
    }));
    expect(mocks.buildSmartAuthorizationUrl).toHaveBeenCalledWith(expect.objectContaining({ clientId: "synthetic-sandbox" }));
    const stored = harness.oauthSessionCreate.mock.lastCall![0].data;
    expect(stored).toMatchObject({ clientId: ORACLE_STORED_CLIENT_REFERENCE, redirectUri: ORACLE_SANDBOX_CALLBACK });
    const binding = mocks.sealClinicalOauthVerifier.mock.lastCall![0].value;
    expect(JSON.parse(binding).profile).toEqual({ ...PROFILE, environment: "sandbox" });
    vi.stubEnv("CLINICAL_RECORDS_ORACLE_STARTS", "0");
    vi.stubEnv("CLINICAL_RECORDS_WRITE_GRANT_PROFILES", "0");
    harness.oauthSessionFindUnique.mockResolvedValueOnce({ ...oauthSession(), ...stored });
    mocks.openClinicalOauthVerifier.mockResolvedValue(binding);
    mocks.exchangeSmartAuthorizationCode.mockResolvedValue({ accessToken: "synthetic-access", refreshToken: "synthetic-refresh",
      expiresInSeconds: 570, grantedScopes: SCOPES, patientId: "76543" });
    await finishAuthorization();
    expect(harness.durableConnections).toMatchObject([{ sourceSystem: "cerner-fhir", requiresProcessorApprovals: true }]);
    const sealed = mocks.sealClinicalConnectionSecret.mock.calls.find(([input]) => input.field === "refreshToken")![0];
    expect(JSON.parse(sealed.value)).toMatchObject({ profile: { ...PROFILE, environment: "sandbox" }, clientId: ORACLE_STORED_CLIENT_REFERENCE });
  });

  it.each([
    ["starts off", () => vi.stubEnv("CLINICAL_RECORDS_ORACLE_STARTS", "")],
    ["member outside allowlist", () => vi.stubEnv("CLINICAL_RECORDS_ORACLE_MEMBER_IDS", "other")],
    ["profile writer off", () => vi.stubEnv("CLINICAL_RECORDS_WRITE_GRANT_PROFILES", "")],
    ["kill switch", () => vi.stubEnv("CLINICAL_RECORDS_ORACLE_DISABLED", "1")],
    ["wrong callback", () => vi.stubEnv("HOSTED_ONBOARDING_PUBLIC_BASE_URL", "https://127.0.0.1:8444")],
    ["missing sandbox key", () => vi.stubEnv("ORACLE_SANDBOX_SMART_PRIVATE_KEY_PEM", "")],
    ["unpublished sandbox key", () => vi.stubEnv("ORACLE_SANDBOX_SMART_PRIVATE_KEY_PEM", generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ format: "pem", type: "pkcs8" }).toString())],
    ["wrong tenant on the same host", () => mocks.resolveClinicalProviderDirectoryEntry.mockReturnValue({ ...ORACLE_SANDBOX_ENTRY, fhirBaseUrl: BASE })],
    ["unknown integration", () => mocks.resolveClinicalProviderDirectoryEntry.mockReturnValue({ ...ORACLE_SANDBOX_ENTRY, integration: "unregistered" })],
    ["production entry with sandbox credentials", () => {
      vi.stubEnv("HOSTED_ONBOARDING_PUBLIC_BASE_URL", "https://www.withmurph.ai");
      vi.stubEnv("ORACLE_SMART_CLIENT_ID", "");
      mocks.resolveClinicalProviderDirectoryEntry.mockReturnValue({ ...ORACLE_SANDBOX_ENTRY, id: ORACLE_ID, fhirBaseUrl: BASE });
    }],
  ])("refuses %s before discovery", async (_label, change) => {
    const { start, harness } = sandboxStart();
    change();
    await expect(start()).rejects.toMatchObject({ code: "CLINICAL_RECORD_PROVIDER_NOT_CONFIGURED" });
    expect(mocks.discoverSmartConfiguration).not.toHaveBeenCalled();
    expect(harness.oauthSessionCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["its own tenant base", BASE, null],
    ["another host", "https://fhir-myrecord.cerner.example.test/r4/0aB1cD2e-synthetic", "CLINICAL_RECORD_PINNED_ENDPOINT_UNTRUSTED"],
    ["an extra path segment", `${BASE}/extra`, "CLINICAL_RECORD_PINNED_ENDPOINT_UNTRUSTED"],
    ["an upper-case host", BASE.replace("fhir-myrecord", "FHIR-MYRECORD"), "CLINICAL_RECORD_PINNED_ENDPOINT_UNTRUSTED"],
  ])("reconnects an existing Oracle source only at a pinned base on the tenant template (%s)", async (_label, pinned, refusal) => {
    const existing = { ...existingConnection(), fhirBaseHash: createHash("sha256").update(pinned).digest("hex") };
    existing.retrievalRuns[0] = { ...existing.retrievalRuns[0]!, completedAt: new Date("2026-07-09T12:00:00Z"), status: "complete", outcomeCountsJson: {} };
    const harness = createHarness(existing);
    mocks.getPrisma.mockReturnValue(harness.prisma);
    mocks.resolveClinicalProviderDirectoryEntry.mockReturnValue({ ...ORACLE_SANDBOX_ENTRY, id: ORACLE_ID,
      fhirBaseUrl: "https://fhir-myrecord.cerner.com/r4/moved-tenant-synthetic" });
    mocks.openClinicalConnectionFhirBaseUrl.mockResolvedValue(pinned);
    mocks.discoverSmartConfiguration.mockResolvedValue({ authorizationEndpoint: TOKEN.replace("/token", "/authorize"), tokenEndpoint: TOKEN, requestedScopes: SCOPES });
    for (const [key, value] of Object.entries({ CLINICAL_RECORDS_ORACLE_STARTS: "1", CLINICAL_RECORDS_ORACLE_MEMBER_IDS: MEMBER_ID,
      CLINICAL_RECORDS_WRITE_GRANT_PROFILES: "1", ORACLE_SMART_CLIENT_ID: "synthetic-oracle-client", ORACLE_SMART_PRIVATE_KEY_PEM: signerPem,
      HOSTED_ONBOARDING_PUBLIC_BASE_URL: "https://www.withmurph.ai" })) vi.stubEnv(key, value);
    const start = startClinicalRecordConnection({ claim: CONNECT_CLAIM, providerDirectoryEntryId: ORACLE_ID,
      request: new Request("https://www.withmurph.ai/start", { method: "POST" }) });
    if (refusal) {
      await expect(start).rejects.toMatchObject({ code: refusal });
      expect(mocks.discoverSmartConfiguration).not.toHaveBeenCalled();
      expect(harness.oauthSessionCreate).not.toHaveBeenCalled();
      return;
    }
    await start;
    expect(mocks.discoverSmartConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      fhirBaseUrl: BASE, endpointTrust: ORACLE_SMART_ENDPOINT_TRUST, permissionVersion: "v1",
    }));
    expect(JSON.parse(mocks.sealClinicalOauthVerifier.mock.lastCall![0].value)).toMatchObject({ fhirBaseUrl: BASE, profile: PROFILE });
    expect(harness.oauthSessionCreate.mock.lastCall![0].data).toMatchObject({
      clientId: ORACLE_STORED_CLIENT_REFERENCE, fhirBaseHash: existing.fhirBaseHash,
    });
  });
});

function createHarness(
  existing: ReturnType<typeof existingConnection> | null,
  oauthOverrides: Partial<ReturnType<typeof oauthSession>> = {},
) {
  const callOrder: string[] = [];
  const transactionState = { calls: 0, depth: 0 };
  const durableConnections: unknown[] = [];
  const durableRetrievalRuns: unknown[] = [];
  let activeTransactionState: {
    connections: unknown[];
    retrievalRuns: unknown[];
  } | null = null;
  const connectionCreate = vi.fn(async (input: { data: Record<string, unknown> }) => {
    callOrder.push("connection:create");
    if (!activeTransactionState) {
      throw new Error("Clinical Records connection create ran outside a transaction");
    }
    activeTransactionState.connections.push(input.data);
    return input.data;
  });
  const connectionFindUnique = vi.fn(async () => existing ? { ...existing } : null);
  const connectIntentUpdateMany = vi.fn(async () => {
    callOrder.push("intent:complete");
    return { count: 1 };
  });
  const oauthSessionCreate = vi.fn();
  const oauthSessionDeleteMany = vi.fn().mockResolvedValue({ count: 0 });
  const session = { ...oauthSession(), ...oauthOverrides };
  const oauthSessionFindUnique = vi.fn(async (): Promise<ReturnType<typeof oauthSession> | null> => ({ ...session }));
  const oauthSessionLock = vi.fn(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      void strings;
      void values;
      return [{ stateHash: "state-hash" }];
    },
  );
  const oauthSessionUpdateMany = vi.fn(async ({ data }: { data: { consumedAt: Date } }) => {
    if (session.consumedAt) return { count: 0 };
    session.consumedAt = data.consumedAt;
    return { count: 1 };
  });
  const retrievalRunCreate = vi.fn(async (input: { data: Record<string, unknown> }) => {
    callOrder.push("retrieval-run:create");
    if (!activeTransactionState) {
      throw new Error("Clinical Records retrieval run create ran outside a transaction");
    }
    activeTransactionState.retrievalRuns.push(input.data);
    return input.data;
  });
  const transactionStart = vi.fn<(call: number) => void>();
  const grants = vi.fn(async (): Promise<{ scope: string; documentVersionsJson: Record<string, string> }[]> => clinicalProcessors.map(processor => ({
    scope: clinicalProcessorScope(processor), documentVersionsJson: { [processor.id]: processor.version },
  })));
  const tx = {
    hostedConsentGrant: { findMany: grants },
    $queryRaw: oauthSessionLock,
    clinicalRecordConnectIntent: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      findUnique: vi.fn().mockResolvedValue({
        claimHash: createHash("sha256").update(CONNECT_CLAIM).digest("hex"),
        completedAt: null,
        createdAt: new Date("2026-07-10T12:00:00.000Z"),
        expiresAt: new Date("2099-07-10T12:10:00.000Z"),
        memberId: MEMBER_ID,
        providerDirectoryEntryId: null,
        startedAt: null,
      }),
      updateMany: connectIntentUpdateMany,
    },
    clinicalRecordConnection: {
      create: connectionCreate,
      findUnique: connectionFindUnique,
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn(async (input: { data: Record<string, unknown> }) => input.data),
    },
    clinicalRecordOauthSession: {
      create: oauthSessionCreate,
      deleteMany: oauthSessionDeleteMany,
      findUnique: oauthSessionFindUnique,
      updateMany: oauthSessionUpdateMany,
    },
    clinicalRecordRetrievalRun: {
      create: retrievalRunCreate,
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
  const prisma = {
    $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => {
      transactionState.calls += 1;
      const call = transactionState.calls;
      callOrder.push(`transaction:${call}:start`);
      transactionStart(call);
      transactionState.depth += 1;
      const previousTransactionState = activeTransactionState;
      const staged: {
        connections: unknown[];
        retrievalRuns: unknown[];
      } = { connections: [], retrievalRuns: [] };
      activeTransactionState = staged;
      try {
        const result = await callback(tx);
        durableConnections.push(...staged.connections);
        durableRetrievalRuns.push(...staged.retrievalRuns);
        return result;
      } catch (error) {
        callOrder.push(`transaction:${call}:rollback`);
        throw error;
      } finally {
        activeTransactionState = previousTransactionState;
        transactionState.depth -= 1;
        callOrder.push(`transaction:${call}:end`);
      }
    }),
    appleClinicalEnrollment: { findUnique: vi.fn().mockResolvedValue(null) },
    hostedConsentGrant: tx.hostedConsentGrant,
    clinicalRecordConnectIntent: tx.clinicalRecordConnectIntent,
    clinicalRecordConnection: tx.clinicalRecordConnection,
    clinicalRecordOauthSession: tx.clinicalRecordOauthSession,
  };
  return {
    callOrder,
    connectionCreate,
    connectionFindUnique,
    connectIntentUpdateMany,
    durableConnections,
    durableRetrievalRuns,
    get transactionCalls() {
      return transactionState.calls;
    },
    get transactionDepth() {
      return transactionState.depth;
    },
    oauthSessionCreate,
    oauthSessionDeleteMany,
    oauthSessionFindUnique,
    oauthSessionLock,
    oauthSessionUpdateMany,
    prisma,
    retrievalRunCreate,
    transactionStart,
    tx,
  };
}

function oauthSession() {
  return {
    clientId: "epic-client-id",
    codeVerifierEncrypted: "sealed-verifier",
    appReturn: null as string | null,
    connectIntentClaimHash: "claim-hash" as string | null,
    consumedAt: null as Date | null,
    createdAt: new Date("2026-07-10T12:00:00.000Z"),
    expiresAt: new Date("2099-07-10T12:10:00.000Z"),
    fhirBaseHash: createHash("sha256").update(provider.fhirBaseUrl).digest("hex"),
    memberId: MEMBER_ID,
    providerDirectoryEntryId: PROVIDER_ID,
    redirectUri: "https://join.example.test/api/clinical-records/oauth/callback",
    requestedScopesJson: ["patient/Patient.rs", "patient/Observation.rs"],
    stateHash: "state-hash",
    tokenEndpoint: "https://fhir.example.test/oauth2/token",
    webSessionId: "hws_clinical_1",
  };
}

function existingConnection(status: "active" | "disconnected" | "needs_reauth" = "active") {
  return {
    id: "crc_existing",
    status,
    tokenVersion: 1,
    retrievalGeneration: 1,
    patientBindingEncrypted: "sealed-patientBinding",
    fhirBaseHash: createHash("sha256").update(provider.fhirBaseUrl).digest("hex"),
    fhirBaseUrlEncrypted: "sealed-fhir-base-url",
    disconnectedAt: null as Date | null,
    retrievalRuns: [{ id: "prior-run", generation: 1, createdAt: new Date(0), requests: [], completedAt: null as Date | null, status: "retrieving", outcomeCountsJson: null as Record<string, unknown> | null }],
  };
}

function finishAuthorization() {
  return finishClinicalRecordAuthorization({
    code: "authorization-code",
    providerDenied: false,
    providerError: false,
    request: new Request(
      "https://join.example.test/api/clinical-records/oauth/callback",
    ),
    state: "opaque-state",
  });
}

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

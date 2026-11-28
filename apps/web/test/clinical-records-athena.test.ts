import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { createLocalJWKSet, jwtVerify, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sandboxPublicKey, signerPem } from "./clinical-records-synthetic-signer";
import { ATHENA_PREVIEW_ENTRY, ATHENA_ENDPOINT_TRUST, athenaPatientMatchesPractice, athenaStartsEnabled, resolveAthenaAuth, resolveAthenaStart } from "@/src/lib/clinical-records/athena-integration";
import { isAthenaProductionBase, buildAthenaProviderEntry, buildAthenaDailyRetrievalPlan, buildAthenaPageUrl, buildAthenaRetrievalPlan } from "@/src/lib/clinical-records/athena-policy";
import { athenaNonce, verifyAthenaIdToken } from "@/src/lib/clinical-records/athena-oidc";
import { epicTokenRequest } from "@/src/lib/clinical-records/epic-client-auth";

vi.mock("../public/.well-known/athena/preview.jwks.json", async () => ({
  default: { keys: [(await import("./clinical-records-synthetic-signer")).sandboxPublicKey] },
}));

const callback = "https://127.0.0.1:8443/api/clinical-records/oauth/callback";
afterEach(() => vi.unstubAllEnvs());
function enablePreview() {
  vi.stubEnv("CLINICAL_RECORDS_WRITE_GRANT_PROFILES", "1");
  vi.stubEnv("CLINICAL_RECORDS_ATHENA_MEMBER_IDS", "example-member");
  vi.stubEnv("ATHENA_PREVIEW_SMART_CLIENT_ID", "preview-fixture");
  vi.stubEnv("ATHENA_PREVIEW_SMART_PRIVATE_KEY_PEM", signerPem);
}
describe("athenaOne grants", () => {
  it("identifies published site endpoints independently of practice names and refuses global or foreign endpoints", () => {
    const base = "https://api.platform.athenahealth.com/12/brand/34/csg/56/fhir/r4";
    const practice = { fhirBaseUrl: base, facilities: [], aliases: [], brandName: "Synthetic Practice" };
    const entry = buildAthenaProviderEntry(practice);
    expect(athenaPatientMatchesPractice(base, "a-12.E-77")).toBe(true);
    expect(athenaPatientMatchesPractice(base, "a-13.E-77")).toBe(false);
    expect(entry.id).toMatch(/^athena-[0-9a-f]{20}$/u);
    expect(buildAthenaProviderEntry({ ...practice, brandName: "Renamed Practice" }).id).toBe(entry.id);
    expect(buildAthenaProviderEntry({ ...practice, fhirBaseUrl: base.replace("/34/", "/35/") }).id).not.toBe(entry.id);
    for (const invalid of [base + "?scope=patient", base + "/", base.replace("/12/", "/../"),
      base.replace("api.platform", "unregistered"), base.replace("/12/brand/34/csg/56", "")]) {
      expect(isAthenaProductionBase(invalid)).toBe(false);
      expect(() => buildAthenaProviderEntry({ ...practice, fhirBaseUrl: invalid })).toThrow();
    }
  });

  it("isolates the registered environment, app, endpoints, processor flow and callback", async () => {
    enablePreview();
    const { profile, auth } = resolveAthenaStart(ATHENA_PREVIEW_ENTRY, "example-member", callback, true);
    const base = new URL(ATHENA_PREVIEW_ENTRY.fhirBaseUrl);
    const token = base.origin + "/oauth2/v1/token";
    expect(ATHENA_ENDPOINT_TRUST.token(token, base)).toBe(token);
    for (const endpoint of [token + "?extra", token.replace("preview.", ""), token.replace("token", "authorize")]) {
      expect(() => ATHENA_ENDPOINT_TRUST.token(endpoint, base)).toThrow();
    }
    expect(() => resolveAthenaStart(ATHENA_PREVIEW_ENTRY, "example-member", callback, false)).toThrow();
    expect(() => resolveAthenaAuth(profile, buildAthenaProviderEntry({ ...ATHENA_PREVIEW_ENTRY, fhirBaseUrl: "https://api.platform.athenahealth.com/12/brand/34/csg/56/fhir/r4" }), {})).toThrow();
    expect(() => resolveAthenaAuth(profile, ATHENA_PREVIEW_ENTRY, { redirectUri: "https://example.test/callback" })).toThrow();
    expect(() => resolveAthenaAuth(profile, ATHENA_PREVIEW_ENTRY, { clientId: "other-registration" })).toThrow();
    const body = (await epicTokenRequest(auth, token, { grant_type: "refresh_token" })).body as URLSearchParams;
    const { payload } = await jwtVerify(body.get("client_assertion")!, createLocalJWKSet({ keys: [sandboxPublicKey] }), {
      algorithms: ["RS384"], issuer: "preview-fixture", audience: token, subject: "preview-fixture",
    });
    expect(payload.jti).toBeTruthy();
    vi.stubEnv("ATHENA_PREVIEW_SMART_CLIENT_ID", "rotated-fixture");
    expect(() => resolveAthenaAuth(profile, ATHENA_PREVIEW_ENTRY, {})).toThrow();
  });

  it("verifies the signed ID token's issuer, audience, nonce and signing key from the Preview key endpoint", async () => {
    const issuer = "https://athena.okta.com/oauth2/aus2hfei6ookPyyCA297";
    const nonce = athenaNonce("unique-synthetic-verifier");
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const publicJwk = publicKey.export({ format: "jwk" });
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://api.preview.platform.athenahealth.com/oauth2/v1/keys");
      expect(init?.redirect).toBe("error");
      return Response.json({ keys: [{ ...publicJwk, kid: "fixture-id", alg: "RS256", use: "sig" }] });
    });
    const token = (props: { issuer?: string; nonce?: string; clientId?: string; wrongKey?: boolean } = {}) =>
      new SignJWT({ nonce: props.nonce ?? nonce }).setProtectedHeader({ alg: "RS256", kid: "fixture-id" })
        .setIssuer(props.issuer ?? issuer).setSubject("synthetic-user").setIssuedAt().setExpirationTime("2m")
        .setAudience(props.clientId ?? "preview-fixture").sign(props.wrongKey ? createPrivateKey(signerPem) : privateKey);
    const verify = (value: string) => verifyAthenaIdToken({ base: ATHENA_PREVIEW_ENTRY.fhirBaseUrl, clientId: "preview-fixture", nonce, value, fetchImpl });
    await expect(verify(await token())).resolves.toBeUndefined();
    for (const mismatch of [{ issuer: "https://foreign.example.test" }, { nonce: "substituted" }, { clientId: "other-fixture" }, { wrongKey: true }]) {
      await expect(verify(await token(mismatch))).rejects.toMatchObject({ code: "CLINICAL_RECORD_SMART_TOKEN_INVALID" });
    }
  });

  it("restricts wildcard access to production and pauses stored grants", () => {
    enablePreview();
    const { profile } = resolveAthenaStart(ATHENA_PREVIEW_ENTRY, "example-member", callback, true);
    vi.stubEnv("CLINICAL_RECORDS_ATHENA_MEMBER_IDS", "*");
    expect(athenaStartsEnabled("example-member")).toBe(false);
    vi.stubEnv("CLINICAL_RECORDS_ATHENA_STARTS", "1");
    expect(athenaStartsEnabled("example-member")).toBe(true);
    expect(athenaStartsEnabled("example-member", true)).toBe(false);
    vi.stubEnv("CLINICAL_RECORDS_ATHENA_DISABLED", "1");
    expect(athenaStartsEnabled("example-member")).toBe(false);
    expect(() => resolveAthenaAuth(profile, ATHENA_PREVIEW_ENTRY, {})).toThrow();
  });

  it("freezes filtered, patient-bound queries and rechecks only those previously granted", () => {
    const plan = buildAthenaRetrievalPlan(["Patient", "Observation", "MedicationRequest", "Encounter"]);
    const destinations = plan.slices.map(retrievalSlice => buildAthenaPageUrl({
      retrievalSlice, fhirBaseUrl: ATHENA_PREVIEW_ENTRY.fhirBaseUrl, patientId: "synthetic-patient",
    }));
    expect(destinations[0]!.pathname).toBe(new URL(ATHENA_PREVIEW_ENTRY.fhirBaseUrl).pathname + "/Patient/synthetic-patient");
    expect(destinations.slice(1).every(url => url.searchParams.get("patient") === "Patient/synthetic-patient")).toBe(true);
    expect(destinations.slice(1).every(url => url.searchParams.get("_count") === "100")).toBe(true);
    expect(destinations.map(url => url.searchParams.get("category")).filter(Boolean)).toEqual(["laboratory", "vital-signs"]);
    expect(destinations.find(url => url.pathname.endsWith("/MedicationRequest"))?.searchParams.get("intent")).toBe("order");
    const prior = { ...plan, slices: plan.slices.filter(slice => slice.queryScopeId === "labs") };
    expect(buildAthenaDailyRetrievalPlan(prior)).toEqual(prior);
    const replaced = { ...prior.slices[0]!, queryFingerprint: "0".repeat(64) };
    expect(buildAthenaDailyRetrievalPlan({ ...plan, slices: [replaced] })).toBeNull();
    expect(() => buildAthenaPageUrl({ retrievalSlice: replaced, fhirBaseUrl: ATHENA_PREVIEW_ENTRY.fhirBaseUrl, patientId: "patient" })).toThrow();
    expect(() => buildAthenaRetrievalPlan(["Appointment"])).toThrow();
  });
});

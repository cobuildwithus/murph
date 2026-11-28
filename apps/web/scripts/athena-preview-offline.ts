import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ATHENA_PREVIEW_ENTRY, resolveAthenaStart } from "../src/lib/clinical-records/athena-integration";
import { verifyAthenaIdToken, athenaNonce } from "../src/lib/clinical-records/athena-oidc";
import { renderAthenaLoginPage } from "../src/lib/clinical-records/athena-login-page";
import { buildAthenaPageUrl, buildAthenaRetrievalPlan } from "../src/lib/clinical-records/athena-policy";
import {
  buildSmartAuthorizationUrl, createSmartPkce, createSmartState, discoverSmartConfiguration,
  exchangeSmartAuthorizationCode, readGrantedSmartResourceTypes, refreshSmartAccessToken,
} from "../src/lib/clinical-records/smart";
import { readJson, receiveCode, step } from "./clinical-sandbox-consent";

async function main() {
  const [memberId, certPath, tlsKeyPath] = process.argv.slice(2);
  const redirect = new URL("https://127.0.0.1:8443/api/clinical-records/oauth/callback");
  const { fhirBaseUrl, requestedBaseScopes } = ATHENA_PREVIEW_ENTRY;
  const { auth, endpointTrust, permissionVersion, resourceTypes, tls } = await step("Configuration", async () => {
    assert(memberId && certPath && tlsKeyPath && !process.env.ATHENA_SMART_PRIVATE_KEY_PEM);
    return { ...resolveAthenaStart(ATHENA_PREVIEW_ENTRY, memberId, redirect.href, true),
      tls: { cert: await readFile(certPath), key: await readFile(tlsKeyPath) } };
  });
  const smart = await step("Discovery", async () => {
    const result = await discoverSmartConfiguration({ fhirBaseUrl, requestedBaseScopes, resourceTypes,
      requestOfflineAccess: true, endpointTrust, permissionVersion });
    assert(result.requestedScopes.includes("offline_access"));
    return result;
  });
  const pkce = createSmartPkce();
  const { state } = createSmartState();
  const code = await step("Patient consent", () => receiveCode(redirect, tls, buildSmartAuthorizationUrl({
    ...smart, nonce: athenaNonce(pkce.verifier), audience: fhirBaseUrl, clientId: auth.clientId, redirectUri: redirect.href, state, challenge: pkce.challenge,
  }), state, renderAthenaLoginPage));
  const grant = await step("Offline code exchange", async () => {
    const token = await exchangeSmartAuthorizationCode({ ...smart, auth, code,
      validateIdToken: value => verifyAthenaIdToken({ value, base: fhirBaseUrl, clientId: auth.clientId, nonce: athenaNonce(pkce.verifier) }), redirectUri: redirect.href, verifier: pkce.verifier });
    assert(token.refreshToken && token.grantedScopes.includes("offline_access"));
    // This is the vendor's published Preview PHR test chart, the only one this proof may read.
    assert.equal(token.patientId, "a-80000.E-14545");
    return { ...token, refreshToken: token.refreshToken };
  });
  const renewed = await step("Refresh", async () => {
    const token = await refreshSmartAccessToken({ ...grant, auth, sendGrantedScopes: true, tokenEndpoint: smart.tokenEndpoint });
    assert(!token.patientId || token.patientId === grant.patientId);
    return token;
  });
  const headers = { Accept: "application/fhir+json", Authorization: `Bearer ${renewed.accessToken}` };
  const plan = buildAthenaRetrievalPlan(readGrantedSmartResourceTypes(renewed.grantedScopes, resourceTypes));
  for (const retrievalSlice of plan.slices) {
    await step(retrievalSlice.queryScopeId, async () => {
      const url = buildAthenaPageUrl({ fhirBaseUrl, patientId: grant.patientId, retrievalSlice });
      const data = await readJson(url.href, headers);
      if (retrievalSlice.resourceType === "Patient") assert(data.resourceType === "Patient" && data.id === grant.patientId);
      else assert(data.resourceType === "Bundle" && data.type === "searchset");
    });
  }
}

void main().catch(() => { process.exitCode = 1; });

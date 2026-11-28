import "server-only";
import { createHash } from "node:crypto";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { ATHENA_PREVIEW_ENTRY, isAthenaBase } from "./athena-integration";
import { clinicalRecordsError } from "./errors";
import { readClinicalResponseBytes } from "./response-bytes";

export function athenaNonce(verifier: string): string {
  return createHash("sha256").update("athena-oidc-nonce-v1\0").update(verifier).digest("base64url");
}

// The two issuers and signing-key endpoints come from their public SMART metadata.
export async function verifyAthenaIdToken(input: {
  base: string; clientId: string; nonce: string; value: unknown; fetchImpl?: typeof fetch;
}): Promise<void> {
  try {
    if (!isAthenaBase(input.base) || typeof input.value !== "string" || input.value.length > 32_768) throw new Error();
    const keyUrl = new URL("/oauth2/v1/keys", input.base);
    const response = await (input.fetchImpl ?? fetch)(keyUrl, { redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error();
    const bytes = await readClinicalResponseBytes(response, 65_536);
    const keys: JSONWebKeySet = JSON.parse(new TextDecoder().decode(bytes));
    const server = input.base === ATHENA_PREVIEW_ENTRY.fhirBaseUrl ? "aus2hfei6ookPyyCA297" : "aus2hff5eqFb7Wqfh297";
    const { payload } = await jwtVerify(input.value, createLocalJWKSet(keys), {
      algorithms: ["RS256"], issuer: "https://athena.okta.com/oauth2/" + server, audience: input.clientId,
      requiredClaims: ["exp", "iat", "sub", "nonce"],
    });
    if (payload.nonce !== input.nonce || (payload.azp !== undefined && payload.azp !== input.clientId)
      || (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== input.clientId)) throw new Error();
  } catch {
    throw clinicalRecordsError({ code: "CLINICAL_RECORD_SMART_TOKEN_INVALID", httpStatus: 502,
      message: "The provider returned an invalid identity token." });
  }
}

import "server-only";

import { createHash } from "node:crypto";
import * as z from "@murphai/contracts/zod-runtime";
import previewKeys from "../../../public/.well-known/athena/preview.jwks.json";
import productionKeys from "../../../public/.well-known/athena/production.jwks.json";
import { ATHENA_INTEGRATION, ATHENA_RESOURCE_TYPES, ATHENA_ENTRY_DEFAULTS, athenaPracticeId, isAthenaProductionBase } from "./athena-policy";
export { ATHENA_INTEGRATION } from "./athena-policy";
import { epicAssertionSigner } from "./epic-client-auth";
import { clinicalRecordsError } from "./errors";
import type { AthenaProviderDirectoryEntry } from "./provider-directory-artifact";
import type { SmartEndpointTrust } from "./smart";


export const athenaProfileSchema = z.object({
  integration: z.literal(ATHENA_INTEGRATION),
  environment: z.enum(["production", "preview"]),
  method: z.literal("private_key_jwt"),
  registrationHash: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();
export type AthenaProfile = z.infer<typeof athenaProfileSchema>;

const previewBase = "https://api.preview.platform.athenahealth.com/80000/brand/0/csg/1/fhir/r4";
export const ATHENA_PREVIEW_ENTRY: AthenaProviderDirectoryEntry = { ...ATHENA_ENTRY_DEFAULTS, id: "athena-preview",
  brandName: "athenahealth Preview", aliases: [], facilities: [], fhirBaseUrl: previewBase };
const liveCallback = "https://www.withmurph.ai/api/clinical-records/oauth/callback";
const previewCallback = "https://127.0.0.1:8443/api/clinical-records/oauth/callback";

export function athenaTrafficPaused(): boolean {
  const value = process.env.CLINICAL_RECORDS_ATHENA_DISABLED?.trim().toLowerCase();
  return !!value && value !== "0" && value !== "false";
}

export function athenaStartsEnabled(memberId: string, preview = false): boolean {
  if (athenaTrafficPaused() || process.env.CLINICAL_RECORDS_WRITE_GRANT_PROFILES !== "1") return false;
  if (!preview && process.env.CLINICAL_RECORDS_ATHENA_STARTS !== "1") return false;
  const ids = (process.env.CLINICAL_RECORDS_ATHENA_MEMBER_IDS ?? "").split(",").map(id => id.trim()).filter(Boolean);
  return ids.includes(memberId) || (!preview && ids.length === 1 && ids[0] === "*");
}

export function isAthenaBase(base: string): boolean {
  return isAthenaProductionBase(base) || base === previewBase;
}

export function isAthenaProviderBinding(provider: { id: string; fhirBaseUrl: string }): boolean {
  return provider.id === ATHENA_PREVIEW_ENTRY.id ? provider.fhirBaseUrl === previewBase
    : isAthenaProductionBase(provider.fhirBaseUrl) && provider.id === athenaPracticeId(provider.fhirBaseUrl);
}

export function athenaPatientMatchesPractice(base: string, patient: string): boolean {
  return isAthenaBase(base) && /^a-([0-9]+)\.E-[0-9]+$/u.exec(patient)?.[1] === new URL(base).pathname.split("/")[1];
}

function requireEndpoint(role: "authorize" | "token", value: unknown, base: URL): string {
  if (!isAthenaBase(base.href) || value !== `${base.origin}/oauth2/v1/${role}`) throw clinicalRecordsError({
    code: "CLINICAL_RECORD_SMART_ENDPOINT_MISMATCH", httpStatus: 502, message: "The provider returned an untrusted SMART endpoint.",
  });
  return value;
}
export const ATHENA_ENDPOINT_TRUST: SmartEndpointTrust = {
  authorization: (value, base) => requireEndpoint("authorize", value, base),
  token: (value, base) => requireEndpoint("token", value, base),
};

function registrationId(environment: AthenaProfile["environment"]): string {
  const live = process.env.ATHENA_SMART_CLIENT_ID?.trim();
  const preview = process.env.ATHENA_PREVIEW_SMART_CLIENT_ID?.trim();
  const selected = environment === "production" ? live : preview;
  if (!selected || selected.length > 512 || live === preview) throw unavailable();
  return selected;
}
function hashRegistration(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}

export function resolveAthenaAuth(profile: AthenaProfile, provider: { id: string; fhirBaseUrl: string }, stored: {
  clientId?: string; redirectUri?: string;
}) {
  const preview = profile.environment === "preview";
  const id = registrationId(profile.environment);
  if (athenaTrafficPaused() || !isAthenaProviderBinding(provider) || preview !== (provider.id === ATHENA_PREVIEW_ENTRY.id)
    || (stored.redirectUri !== undefined && stored.redirectUri !== (preview ? previewCallback : liveCallback))
    || (stored.clientId !== undefined && stored.clientId !== ATHENA_INTEGRATION)
    || profile.registrationHash !== hashRegistration(id)) throw unavailable();
  try {
    if (!preview) return epicAssertionSigner(id, process.env.ATHENA_SMART_PRIVATE_KEY_PEM ?? "", productionKeys.keys);
    if (previewKeys.keys.some(key => productionKeys.keys.some(production => production.n === key.n))) throw unavailable();
    return epicAssertionSigner(id, process.env.ATHENA_PREVIEW_SMART_PRIVATE_KEY_PEM ?? "", previewKeys.keys);
  } catch {
    throw unavailable();
  }
}

export function resolveAthenaStart(provider: AthenaProviderDirectoryEntry, memberId: string, redirectUri: string, native: boolean) {
  const preview = provider.id === ATHENA_PREVIEW_ENTRY.id;
  if (!native || !athenaStartsEnabled(memberId, preview)) throw unavailable();
  const environment = preview ? "preview" : "production";
  const profile: AthenaProfile = { integration: ATHENA_INTEGRATION, environment, method: "private_key_jwt",
    registrationHash: hashRegistration(registrationId(environment)) };
  return { profile, auth: resolveAthenaAuth(profile, provider, { redirectUri }),
    resourceTypes: ATHENA_RESOURCE_TYPES, endpointTrust: ATHENA_ENDPOINT_TRUST, permissionVersion: "v1" as const };
}

function unavailable() {
  return clinicalRecordsError({ code: "CLINICAL_RECORD_PROVIDER_NOT_CONFIGURED", httpStatus: 503, retryable: true,
    message: "The selected Clinical Records provider is not configured yet." });
}

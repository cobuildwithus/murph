import "server-only";

import { ZodError } from "@murphai/contracts/zod-runtime";
import { ContractValidationError } from "@murphai/contracts/validation-error";

import {
  normalizeIanaTimeZone,
  parseCompanionHrvRmssdObservation,
  type CompanionHrvRmssdObservation,
} from "@murphai/contracts";
import { deviceSyncError } from "@murphai/device-syncd/errors";
import { normalizeJunctionProviderSlug } from "@murphai/device-syncd/connect-config";
import { HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_CONNECTION_SOURCE_LIMIT } from "@murphai/device-syncd/hosted-runtime";
import { isEstablishedDeviceSyncConnection } from "@murphai/device-syncd/public-account";
import type { PublicDeviceSyncAccount } from "@murphai/device-syncd/types";
import {
  JUNCTION_COMPANION_HEALTH_METADATA_EVENT_TYPE,
  JUNCTION_COMPANION_HEALTH_METADATA_MAX_BATCH_BYTES,
  JUNCTION_COMPANION_HEALTH_METADATA_RESOURCE,
  JUNCTION_COMPANION_HEALTH_METADATA_SOURCE_PROVIDER,
  JUNCTION_COMPANION_HRV_SOURCE_PROVIDER,
  JunctionCompanionHealthMetadataParseError,
  normalizeJunctionResourceName,
  parseJunctionCompanionHealthMetadataBatch,
  readJunctionWebhookResourceName,
  type JunctionCompanionHealthMetadataBatch,
  type JunctionCompanionHealthMetadataKind,
  type JunctionCompanionHealthMetadataRecord,
} from "@murphai/device-syncd/junction-resources";

import type {
  HostedDeviceSyncDirtyResource,
  PrismaDeviceSyncControlPlaneStore,
} from "./prisma-store";
import { isAvailableConnectionSourceResource } from "./browser-connection-source";
import {
  isHostedConnectionSourceAdmitted,
  isHostedSourceDisconnectFenced,
} from "./connection-source-lifecycle";

/** The companion app's only device-sync provider. */
export const COMPANION_DEVICE_SYNC_PROVIDER = "junction";
/** Maximum member-owned connections one companion status read may inspect. */
export const COMPANION_DEVICE_SYNC_STATUS_CONNECTION_LIMIT = 32;
/** Canonical connection-source slug for the companion's Apple Health SDK lane. */
export const COMPANION_APPLE_HEALTH_SOURCE_PROVIDER = "apple_health_kit";
/** Canonical connection-source slug for the Android companion's Health Connect SDK lane. */
export const COMPANION_HEALTH_CONNECT_SOURCE_PROVIDER = "health_connect";
export const COMPANION_HRV_SOURCE_PROVIDER = JUNCTION_COMPANION_HRV_SOURCE_PROVIDER;

const COMPANION_METADATA_STRING_MAX_LENGTH = 200;
const COMPANION_SDK_VERSION_MAX_ENTRIES = 10;
export type CompanionPlatform = "ios" | "android";

export const COMPANION_HEALTH_METADATA_RESOURCE = JUNCTION_COMPANION_HEALTH_METADATA_RESOURCE;
export const COMPANION_HEALTH_METADATA_BODY_LIMIT_BYTES =
  JUNCTION_COMPANION_HEALTH_METADATA_MAX_BATCH_BYTES;

export type CompanionHealthMetadataKind = JunctionCompanionHealthMetadataKind;
export type CompanionHealthMetadataRecord = JunctionCompanionHealthMetadataRecord;
export type CompanionHealthMetadataBatch = JunctionCompanionHealthMetadataBatch;
const UTC_DAY_MS = 24 * 60 * 60 * 1_000;
const COMPANION_HRV_EARLIEST_NIGHT_DAY_OFFSET = -3;
const COMPANION_HRV_LATEST_NIGHT_DAY_OFFSET = 1;
const COMPANION_AUTH_DIAGNOSTIC_VERSION_PATTERN = /^[0-9]{1,3}(?:\.[0-9]{1,3}){1,3}$/u;
const COMPANION_AUTH_DIAGNOSTIC_PROVIDER_CODES = new Set([
  "authentication_failure",
  "bad_email",
  "bad_request",
  "custom_auth_provider_returned_no_token",
  "email_not_found",
  "embedded_wallet_failure",
  "expired_code",
  "failure_during_authentication",
  "forbidden",
  "incorrect_credentials_custom_access_token",
  "incorrect_credentials_email",
  "incorrect_credentials_oauth",
  "incorrect_credentials_passkey",
  "incorrect_credentials_phone",
  "incorrect_credentials_siwe",
  "incorrect_credentials_siws",
  "incorrect_credentials_unknown",
  "initialization_failed",
  "invalid_code",
  "invalid_email",
  "invalid_jwt",
  "invalid_native_app_id",
  "invalid_native_app_identifier",
  "invalid_native_client",
  "invalid_phone",
  "invalid_request",
  "no_custom_auth_provider_configured",
  "not_found",
  "not_logged_in",
  "passkey_authentication_failed",
  "passkey_creation_failed",
  "passkey_no_credentials",
  "passkey_user_cancelled",
  "phone_not_found",
  "rate_limit_exceeded",
  "rate_limited",
  "service_unavailable",
  "timeout",
  "too_many_requests",
  "unauthorized",
  "unavailable",
]);
const COMPANION_AUTH_DIAGNOSTIC_ALLOWED_KEYS = new Set([
  "appVersion",
  "appBuild",
  "osVersion",
  "diagnosticSessionId",
  "diagnosticCode",
  "errorKind",
  "httpStatus",
  "method",
  "platform",
  "providerErrorCode",
  "retryable",
  "stage",
]);

const COMPANION_AUTH_DIAGNOSTIC_STAGES = new Set([
  "confirm_code",
  "send_code",
  "session_restore",
  "session_refresh",
  "backend_request",
  "sign_out",
]);
const COMPANION_AUTH_DIAGNOSTIC_METHODS = new Set(["email", "sms", "session"]);
const COMPANION_AUTH_DIAGNOSTIC_ERROR_KINDS = new Set([
  "configuration",
  "network",
  "provider",
  "rate_limited",
  "unavailable",
  "unknown",
]);
const COMPANION_AUTH_DIAGNOSTIC_CODE_DESCRIPTIONS = {
  session_unverified: "Saved session could not yet be verified.",
  session_signed_out: "No verified session was available.",
  session_restored: "Saved session verified successfully.",
  explicit_sign_out: "The member explicitly signed out.",
  identity_token_missing: "Session refresh produced no identity token.",
  backend_auth_rejected: "The backend rejected an authenticated request.",
  network_lost: "Network connection was lost.",
  network_offline: "Network appears offline.",
  network_timeout: "Network request timed out.",
  network_unknown: "Network request failed.",
  hosted_response_rejected: "Hosted authentication rejected the request.",
  hosted_credentials_unavailable: "Secure session storage is unavailable.",
  hosted_invalid_response: "Hosted authentication returned an invalid response.",
} as const;
type CompanionAuthDiagnosticCode = keyof typeof COMPANION_AUTH_DIAGNOSTIC_CODE_DESCRIPTIONS;

interface CompanionAuthDiagnosticLog {
  diagnosticCode: string;
  diagnosticDescription: string;
  errorKind: string;
  httpStatus: number | null;
  method: string;
  platform: CompanionPlatform;
  provider: "better_auth";
  providerErrorCode: string | null;
  retryable: boolean;
  stage: string;
  appVersion: string | null;
  appBuild: string | null;
  osVersion: string | null;
  diagnosticSessionId: string | null;
}

export type CompanionConnectionIntent = "connect" | "resume";

export interface CompanionSignInRequest {
  connectionIntent: CompanionConnectionIntent | null;
  /** The phone health source this platform's SDK signs in. */
  sourceProviderSlug: string;
}

/** Maximum body size for the admission-only companion contract. */
export const COMPANION_ADMISSION_BODY_LIMIT_BYTES = 256;

const COMPANION_ADMISSION_ALLOWED_KEYS = new Set(["timeZone"]);

export interface CompanionAdmissionV1Request {
  timeZone: string | null;
}

export interface CompanionAdmissionV2Response {
  ok: true;
  messagingSetupRequired: boolean;
  contactAction: import("../hosted-onboarding/companion-messaging-projection").CompanionContactAction | null;
}

export function companionAdmissionVersion(headers: Headers): 1 | 2 {
  const version = headers.get("X-Murph-Companion-Admission-Version");
  if (version === null || version === "1") return 1;
  if (version === "2") return 2;
  throw companionRequestInvalid("Unsupported companion admission version.");
}

export interface CompanionAdmissionV1Response {
  ok: true;
}

/**
 * Parses the closed v1 admission-only request.
 *
 * The route deliberately accepts no platform, installation, SDK, or
 * connection-lifecycle metadata because canonical member admission grants no
 * device authority. The contract version is code-owned: changing this exact
 * request or response shape requires a new version rather than an additive
 * catch-all reader.
 */
export function parseCompanionAdmissionV1RequestBody(
  body: Record<string, unknown>,
): CompanionAdmissionV1Request {
  if (Object.keys(body).some((key) => !COMPANION_ADMISSION_ALLOWED_KEYS.has(key))) {
    throw companionRequestInvalid("Companion admission contains unsupported fields.");
  }

  const rawTimeZone = body.timeZone;
  if (rawTimeZone === undefined || rawTimeZone === null) {
    return { timeZone: null };
  }

  const timeZone = typeof rawTimeZone === "string"
    ? normalizeIanaTimeZone(rawTimeZone)
    : null;
  if (!timeZone) {
    throw companionRequestInvalid("timeZone must be a valid IANA time zone when provided.");
  }

  return { timeZone };
}

/**
 * Validates the companion sign-in request and returns its lifecycle intent
 * with the phone health source the calling platform owns. An explicit connect
 * may reopen only that source: an Android sign-in never touches Apple Health.
 * Clients that send no platform are older iOS builds.
 *
 * A `companion_installations` record was considered in the MVP spec and is
 * deliberately deferred until operationally needed: installation metadata
 * carries no load-bearing behavior today, so it is persisted and logged
 * nowhere. A missing intent is retained only for legacy-client inference.
 */
export function validateCompanionSignInRequestBody(
  body: Record<string, unknown>,
): CompanionSignInRequest {
  const connectionIntent = body.connectionIntent;
  if (
    connectionIntent !== undefined
    && connectionIntent !== "connect"
    && connectionIntent !== "resume"
  ) {
    throw companionRequestInvalid("connectionIntent must be connect or resume when provided.");
  }

  const platform = readOptionalCompanionPlatform(body);
  if (platform === "android" && connectionIntent === undefined) {
    throw companionRequestInvalid(
      "Android companion requests must provide connectionIntent.",
    );
  }
  readOptionalBoundedString(body, "appInstallationId");
  readOptionalBoundedString(body, "appVersion");
  const request: CompanionSignInRequest = {
    connectionIntent: connectionIntent ?? null,
    sourceProviderSlug: platform === "android"
      ? COMPANION_HEALTH_CONNECT_SOURCE_PROVIDER
      : COMPANION_APPLE_HEALTH_SOURCE_PROVIDER,
  };

  const sdkVersions = body.sdkVersions;
  if (sdkVersions === undefined || sdkVersions === null) {
    return request;
  }

  if (typeof sdkVersions !== "object" || Array.isArray(sdkVersions)) {
    throw companionRequestInvalid("sdkVersions must be an object of string values.");
  }

  const entries = Object.entries(sdkVersions as Record<string, unknown>);
  if (entries.length > COMPANION_SDK_VERSION_MAX_ENTRIES) {
    throw companionRequestInvalid("sdkVersions has too many entries.");
  }

  for (const [, value] of entries) {
    if (typeof value !== "string" || value.length > COMPANION_METADATA_STRING_MAX_LENGTH) {
      throw companionRequestInvalid("sdkVersions must be an object of string values.");
    }
  }

  return request;
}

export function readCompanionStatusSourceProviderSlug(requestUrl: string): string | null {
  const value = new URL(requestUrl).searchParams.get("sourceProviderSlug");
  if (value === null) {
    return null;
  }
  if (value.length > COMPANION_METADATA_STRING_MAX_LENGTH) {
    throw companionRequestInvalid("sourceProviderSlug must be a short provider slug.");
  }

  const normalized = normalizeJunctionProviderSlug(value);
  if (!normalized) {
    throw companionRequestInvalid("sourceProviderSlug must be a valid provider slug.");
  }

  return normalized;
}

export function parseCompanionHrvRmssdObservationRequestBody(
  body: Record<string, unknown>,
): CompanionHrvRmssdObservation {
  try {
    return parseCompanionHrvRmssdObservation(body);
  } catch (error) {
    if (!(error instanceof ContractValidationError) && !(error instanceof ZodError)) throw error;
    throw companionRequestInvalid("HRV observation payload is invalid.");
  }
}

/**
 * Applies the first-admission night-date gate after durable replay identity has
 * been checked. Exact retained retries must remain idempotent even when the
 * original observation later becomes stale.
 */
export function assertCompanionHrvRmssdObservationFresh(
  observation: CompanionHrvRmssdObservation,
  options: { now?: Date } = {},
): void {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const currentUtcDateMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const nightDateMs = Date.parse(observation.nightDate);

  if (
    !Number.isFinite(nowMs)
    || !Number.isFinite(nightDateMs)
    || nightDateMs
      < currentUtcDateMs + COMPANION_HRV_EARLIEST_NIGHT_DAY_OFFSET * UTC_DAY_MS
    || nightDateMs
      > currentUtcDateMs + COMPANION_HRV_LATEST_NIGHT_DAY_OFFSET * UTC_DAY_MS
  ) {
    throw companionRequestInvalid("HRV observation payload is invalid.");
  }
}

function groupConnectionSources<T extends { connectionId: string }>(projectedSources: T[]) {
  const sourcesByConnectionId = new Map<string, typeof projectedSources>();
  for (const source of projectedSources) {
    const sources = sourcesByConnectionId.get(source.connectionId) ?? [];
    sources.push(source);
    sourcesByConnectionId.set(source.connectionId, sources);
  }
  return sourcesByConnectionId;
}

export async function resolveCompanionHrvRmssdConnection(input: {
  connections?: readonly Pick<PublicDeviceSyncAccount, "id" | "provider" | "setupPhase" | "status">[];
  memberId: string;
  store: PrismaDeviceSyncControlPlaneStore;
}): Promise<{ id: string; provider: string }> {
  const connections = input.connections
    ? input.connections.filter(connection => connection.provider === COMPANION_DEVICE_SYNC_PROVIDER)
    : await input.store.listMemberConnectionStatuses({
        userId: input.memberId, provider: COMPANION_DEVICE_SYNC_PROVIDER, status: "active",
      });
  const candidates = connections.filter(isEstablishedDeviceSyncConnection);
  const sources = await input.store.listBoundedConnectionSourcesForConnections({
    connectionIds: candidates.map(connection => connection.id),
    sourceProviderSlugs: [COMPANION_HRV_SOURCE_PROVIDER],
    excludeDisconnected: false,
  });
  const groups = groupConnectionSources(sources);
  const activeConnections = candidates.filter(connection =>
    isHostedConnectionSourceAdmitted(groups.get(connection.id) ?? [], COMPANION_HRV_SOURCE_PROVIDER));

  if (activeConnections.length === 0) {
    throw deviceSyncError({
      code: "COMPANION_HRV_CONNECTION_REQUIRED",
      message: "Finish companion setup before uploading an overnight HRV reading.",
      retryable: false,
      httpStatus: 409,
    });
  }
  if (activeConnections.length > 1) {
    throw deviceSyncError({
      code: "COMPANION_HRV_CONNECTION_AMBIGUOUS",
      message: "The companion could not identify one active device-sync connection. Sign in again and retry.",
      retryable: false,
      httpStatus: 409,
    });
  }

  return { id: activeConnections[0]!.id, provider: COMPANION_DEVICE_SYNC_PROVIDER };
}

/**
 * Parse the companion's deliberately closed HealthKit metadata envelope.
 *
 * Only privacy-safe record hashes and the two WHOOP-keyed scalar values
 * cross this boundary. Arbitrary HealthKit metadata, provider identifiers,
 * metric names, and canonical event fields are not accepted.
 */
export function parseCompanionHealthMetadataBatch(
  body: Record<string, unknown>,
  receivedAt: string,
): CompanionHealthMetadataBatch {
  const receivedAtMs = Date.parse(receivedAt);
  if (!Number.isFinite(receivedAtMs)) {
    throw companionRequestInvalid("receivedAt must be a valid timestamp.");
  }

  try {
    return parseJunctionCompanionHealthMetadataBatch(body, receivedAtMs);
  } catch (error) {
    if (error instanceof JunctionCompanionHealthMetadataParseError) {
      throw companionRequestInvalid(`${error.message}.`);
    }
    throw error;
  }
}

export function buildCompanionHealthMetadataDirtyResource(input: {
  batch: CompanionHealthMetadataBatch;
  occurredAt: string;
}): HostedDeviceSyncDirtyResource {
  return {
    count: input.batch.records.length,
    jobKind: "resource",
    payload: {
      eventType: JUNCTION_COMPANION_HEALTH_METADATA_EVENT_TYPE,
      occurredAt: input.occurredAt,
      resource: COMPANION_HEALTH_METADATA_RESOURCE,
      resourceCategory: "summary",
      sourceProviderSlug: JUNCTION_COMPANION_HEALTH_METADATA_SOURCE_PROVIDER,
      webhookDataJson: JSON.stringify(input.batch),
    },
    resource: COMPANION_HEALTH_METADATA_RESOURCE,
    resourceCategory: "summary",
    sourceProviderSlug: JUNCTION_COMPANION_HEALTH_METADATA_SOURCE_PROVIDER,
    windowEnd: null,
    windowStart: null,
  };
}

export async function resolveCompanionHealthMetadataConnection(input: {
  memberId: string;
  store: PrismaDeviceSyncControlPlaneStore;
}): Promise<{ id: string; provider: string }> {
  const activeConnections = await input.store.listMemberConnectionStatuses({
    userId: input.memberId, provider: COMPANION_DEVICE_SYNC_PROVIDER, status: "active",
  });
  const sources = await input.store.listBoundedConnectionSourcesForConnections({
    connectionIds: activeConnections.map(connection => connection.id),
    sourceProviderSlugs: [COMPANION_APPLE_HEALTH_SOURCE_PROVIDER],
    excludeDisconnected: false,
  });
  const groups = groupConnectionSources(sources);
  const appleHealthConnections = activeConnections.filter(connection => {
    const rows = groups.get(connection.id) ?? [];
    if (activeConnections.length === 1) return isHostedConnectionSourceAdmitted(rows, COMPANION_APPLE_HEALTH_SOURCE_PROVIDER);
    return rows.some(source => source.sourceProviderSlug === COMPANION_APPLE_HEALTH_SOURCE_PROVIDER
      && source.status === "connected" && !isHostedSourceDisconnectFenced(source));
  });
  if (!appleHealthConnections.length && activeConnections.length <= 1) {
    throw deviceSyncError({
      code: "COMPANION_HEALTH_CONNECTION_REQUIRED",
      message: "Connect Apple Health in the companion before syncing supplemental metadata.",
      retryable: false,
      httpStatus: 409,
    });
  }
  if (appleHealthConnections.length === 1) {
    return { id: appleHealthConnections[0]!.id, provider: COMPANION_DEVICE_SYNC_PROVIDER };
  }

  throw deviceSyncError({
    code: "COMPANION_HEALTH_CONNECTION_AMBIGUOUS",
    message: "The companion could not identify one active Apple Health connection. Reconnect Apple Health and retry.",
    retryable: false,
    httpStatus: 409,
  });
}

/**
 * Validates pre-login companion auth diagnostics. The allowlisted envelope uses
 * app-owned diagnostic codes and strict provider machine identifiers only: raw
 * provider prose, contacts, credentials, and health fields never cross the
 * server boundary.
 */
export function validateCompanionAuthDiagnosticRequestBody(
  body: Record<string, unknown>,
): CompanionAuthDiagnosticLog {
  rejectUnknownAuthDiagnosticKeys(body);
  const stage = readRequiredEnum(body, "stage", COMPANION_AUTH_DIAGNOSTIC_STAGES);
  const method = readRequiredEnum(body, "method", COMPANION_AUTH_DIAGNOSTIC_METHODS);
  const errorKind = readRequiredEnum(
    body,
    "errorKind",
    COMPANION_AUTH_DIAGNOSTIC_ERROR_KINDS,
  );
  const httpStatus = readOptionalHttpStatus(body, "httpStatus");
  const diagnosticCode = readRequiredAuthDiagnosticCode(body, "diagnosticCode");

  return {
    diagnosticCode,
    diagnosticDescription: COMPANION_AUTH_DIAGNOSTIC_CODE_DESCRIPTIONS[diagnosticCode],
    errorKind,
    httpStatus,
    method,
    platform: readOptionalCompanionPlatform(body) ?? "ios",
    provider: "better_auth",
    providerErrorCode: readOptionalProviderErrorCode(body),
    retryable: readRequiredBoolean(body, "retryable"),
    stage,
    appVersion: readOptionalAuthDiagnosticAppVersion(body),
    appBuild: readOptionalDiagnosticPattern(body.appBuild, /^[0-9]{1,9}$/u),
    osVersion: readOptionalDiagnosticPattern(body.osVersion, COMPANION_AUTH_DIAGNOSTIC_VERSION_PATTERN),
    diagnosticSessionId: readOptionalDiagnosticPattern(
      body.diagnosticSessionId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    ),
  };
}

function readOptionalDiagnosticPattern(value: unknown, pattern: RegExp): string | null {
  return typeof value === "string" && pattern.test(value) ? value : null;
}

function readOptionalProviderErrorCode(body: Record<string, unknown>): string | null {
  const value = body.providerErrorCode;
  return typeof value === "string" && COMPANION_AUTH_DIAGNOSTIC_PROVIDER_CODES.has(value)
    ? value
    : null;
}

function rejectUnknownAuthDiagnosticKeys(body: Record<string, unknown>): void {
  if (Object.keys(body).some((key) => !COMPANION_AUTH_DIAGNOSTIC_ALLOWED_KEYS.has(key))) {
    throw companionRequestInvalid("auth diagnostic contains unsupported fields.");
  }
}

function readOptionalAuthDiagnosticAppVersion(body: Record<string, unknown>): string | null {
  const value = body.appVersion;

  return typeof value === "string" && COMPANION_AUTH_DIAGNOSTIC_VERSION_PATTERN.test(value)
    ? value
    : null;
}

export interface CompanionDeviceSyncResourceStatus {
  lastReceivedAt: string | null;
}

export interface CompanionDeviceSyncStatusResponse {
  lastDataReceivedAt: string | null;
  observedAt: string;
  resources: Record<string, CompanionDeviceSyncResourceStatus>;
}

/**
 * Backend-confirmed sync evidence for the member's Junction connection,
 * sourced from existing read models only (no new persisted state):
 *
 * - Per-resource `lastReceivedAt` comes from durable webhook receipts and
 *   canonical import receipts in `device_sync_signal`. A webhook receipt is
 *   written once per durably accepted data webhook. An import receipt is
 *   written only when an exact dirty payload reaches canonical success and is
 *   acknowledged after checkpoint. The Junction resource name is parsed from
 *   the event type; lifecycle events carry no resource and are excluded.
 * - `lastDataReceivedAt` is the max of those per-resource receipt times, so it
 *   reflects data arrival or stronger canonical import evidence, never mere
 *   connection lifecycle or data-less historical completion events.
 * - `observedAt` is the server time for this status snapshot. Native clients
 *   use it for setup age and receipt freshness so device clock changes cannot
 *   create or suppress a synced state.
 * - Resource keys additionally include resources Junction reports available
 *   for connected sources (`device_connection_source.resourceAvailabilitySummary`,
 *   projected by the reconcile floor), with `lastReceivedAt: null` until the
 *   first receipt, so the app can render honest "waiting for first data"
 *   states per resource.
 *
 * Scoped to one source, receipt evidence is each event type's latest signal,
 * so a quiet kind keeps its time beside busy ones; unscoped, it is bounded to
 * the most recent status signals. No health values are ever included -
 * timestamps and resource names only.
 */
export async function readCompanionDeviceSyncStatus(input: {
  memberId: string;
  now?: () => Date;
  sourceProviderSlug?: string | null;
  store: PrismaDeviceSyncControlPlaneStore;
}): Promise<CompanionDeviceSyncStatusResponse> {
  const sourceProviderSlug = input.sourceProviderSlug
    ? normalizeJunctionProviderSlug(input.sourceProviderSlug)
    : null;
  const connections = await input.store.listMemberConnectionStatuses({
    limit: COMPANION_DEVICE_SYNC_STATUS_CONNECTION_LIMIT,
    provider: COMPANION_DEVICE_SYNC_PROVIDER,
    status: sourceProviderSlug === null ? "not_disconnected" : "active",
    userId: input.memberId,
  });
  const connectionIds = connections.map(connection => connection.id);
  const [projectedSources, signals] = await Promise.all([
    input.store.listBoundedConnectionSourcesForConnections({
      connectionIds,
      excludeDisconnected: false,
      limitPerConnection: sourceProviderSlug === null
        ? HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_CONNECTION_SOURCE_LIMIT
        : COMPANION_DEVICE_SYNC_STATUS_CONNECTION_LIMIT,
      sourceProviderSlugs: sourceProviderSlug === null ? null : [sourceProviderSlug],
    }),
    connectionIds.length ? input.store.listRecentConnectionStatusSignals({
      userId: input.memberId,
      connectionIds,
      ...(sourceProviderSlug ? { sourceProviderSlug } : {}),
    }) : [],
  ]);
  const sourcesByConnectionId = groupConnectionSources(projectedSources);

  const resources: Record<string, CompanionDeviceSyncResourceStatus> = {};
  const sourceReceiptCutoffs = new Map<string, string | null>();

  for (const connection of connections) {
    const sources = sourcesByConnectionId.get(connection.id) ?? [];

    if (sourceProviderSlug !== null) {
      const matchingSources = sources.filter(
        (source) =>
          normalizeJunctionProviderSlug(source.sourceProviderSlug) === sourceProviderSlug,
      );
      const hasConnectedSource = matchingSources.some(
        (source) => source.status === "connected",
      );
      const negativeStateCutoff = hasConnectedSource
        ? null
        : matchingSources.reduce<string | null>(
            (latest, source) => maxIsoTimestamp(latest, source.lastSeenAt),
            null,
          );

      // lastSeenAt belongs to source projection/lifecycle observation, unlike
      // generic updatedAt, which receipt bookkeeping also advances. A negative
      // projection therefore invalidates older receipts without letting a
      // newly accepted webhook invalidate itself while projection lags. No
      // matching row is valid during the first-webhook path.
      sourceReceiptCutoffs.set(connection.id, negativeStateCutoff);
    }

    for (const source of sources) {
      // Only currently connected sources contribute "waiting for first data"
      // resource keys; stale availability on disconnected/errored sources
      // would otherwise advertise resources that cannot arrive.
      if (source.status !== "connected") {
        continue;
      }
      if (
        sourceProviderSlug !== null
        && normalizeJunctionProviderSlug(source.sourceProviderSlug) !== sourceProviderSlug
      ) {
        continue;
      }

      for (const [resource, availability] of Object.entries(source.resourceAvailabilitySummary ?? {})) {
        if (!isAvailableConnectionSourceResource(resource, availability)) {
          continue;
        }

        // Availability summaries carry Junction's raw resource keys (for
        // example `heart_rate`); normalize them with the same alias mapping
        // webhook receipts use so one resource never splits into two entries.
        const resourceName = normalizeJunctionResourceName(resource);
        if (!resourceName) {
          continue;
        }

        resources[resourceName] ??= { lastReceivedAt: null };
      }
    }
  }

  let lastDataReceivedAt: string | null = null;

  for (const signal of signals) {
    const receivedAt = signal.kind === "canonical_import"
      ? signal.occurredAt ?? signal.createdAt
      : signal.createdAt;
    if (sourceProviderSlug !== null) {
      const connectionId = signal.connectionId;
      if (!connectionId || !sourceReceiptCutoffs.has(connectionId)) {
        continue;
      }
      const cutoff = sourceReceiptCutoffs.get(connectionId) ?? null;
      if (
        cutoff
        && Date.parse(receivedAt) <= Date.parse(cutoff)
      ) {
        continue;
      }
    }
    const resource = readCompanionReceiptResource(signal);
    if (!resource) {
      continue;
    }
    const entry = (resources[resource] ??= { lastReceivedAt: null });
    entry.lastReceivedAt = maxIsoTimestamp(entry.lastReceivedAt, receivedAt);
    lastDataReceivedAt = maxIsoTimestamp(lastDataReceivedAt, receivedAt);
  }

  return {
    lastDataReceivedAt,
    observedAt: (input.now?.() ?? new Date()).toISOString(),
    resources,
  };
}

/**
 * The resource one status signal is a data receipt for, if any. Lifecycle
 * events carry no resource. A historical completion says a pull finished, not
 * that data arrived, so it names no data source and is not a receipt; the
 * scoped read never matches such a row.
 */
function readCompanionReceiptResource(signal: {
  eventType: string | null;
  sourceProviderSlug: string | null;
}): string | null {
  if (
    !signal.eventType
    || (signal.eventType.startsWith("historical.data.") && !signal.sourceProviderSlug)
  ) {
    return null;
  }
  return readJunctionWebhookResourceName(signal.eventType);
}

function maxIsoTimestamp(current: string | null, candidate: string | null): string | null {
  if (!candidate) {
    return current;
  }

  if (!current) {
    return candidate;
  }

  return Date.parse(candidate) > Date.parse(current) ? candidate : current;
}

function readOptionalBoundedString(
  body: Record<string, unknown>,
  key: string,
  maxLength = COMPANION_METADATA_STRING_MAX_LENGTH,
): string | null {
  const value = body[key];

  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string" || value.length > maxLength) {
    throw companionRequestInvalid(`${key} must be a short string when provided.`);
  }

  return value;
}

function readOptionalCompanionPlatform(
  body: Record<string, unknown>,
): CompanionPlatform | null {
  const platform = readOptionalBoundedString(body, "platform");
  if (platform === null) {
    return null;
  }
  if (!isCompanionPlatform(platform)) {
    throw companionRequestInvalid("platform must be ios or android when provided.");
  }
  return platform;
}

function isCompanionPlatform(value: string): value is CompanionPlatform {
  return value === "ios" || value === "android";
}

function readRequiredEnum(
  body: Record<string, unknown>,
  key: string,
  allowed: ReadonlySet<string>,
): string {
  const value = body[key];

  if (typeof value !== "string" || !allowed.has(value)) {
    throw companionRequestInvalid(`${key} is invalid.`);
  }

  return value;
}

function readRequiredAuthDiagnosticCode(
  body: Record<string, unknown>,
  key: string,
): CompanionAuthDiagnosticCode {
  const value = body[key];

  if (typeof value !== "string" || !isCompanionAuthDiagnosticCode(value)) {
    throw companionRequestInvalid(`${key} is invalid.`);
  }

  return value;
}

function isCompanionAuthDiagnosticCode(value: string): value is CompanionAuthDiagnosticCode {
  return Object.prototype.hasOwnProperty.call(
    COMPANION_AUTH_DIAGNOSTIC_CODE_DESCRIPTIONS,
    value,
  );
}

function readRequiredBoolean(body: Record<string, unknown>, key: string): boolean {
  const value = body[key];

  if (typeof value !== "boolean") {
    throw companionRequestInvalid(`${key} must be a boolean.`);
  }

  return value;
}

function readOptionalHttpStatus(body: Record<string, unknown>, key: string): number | null {
  const value = body[key];

  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "number" || !Number.isInteger(value) || value < 100 || value > 599) {
    throw companionRequestInvalid(`${key} must be a valid HTTP status.`);
  }

  return value;
}

function companionRequestInvalid(message: string) {
  return deviceSyncError({
    code: "COMPANION_REQUEST_INVALID",
    message,
    retryable: false,
    httpStatus: 400,
  });
}

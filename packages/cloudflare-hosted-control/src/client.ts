import {
  parseRuntimeRootRewrapResponse, RUNTIME_ROOT_REWRAP_PATH, type RuntimeRootRewrapRequest,
} from "./runtime-root-rewrap.ts";
import { ContractValidationError } from "@murphai/contracts/validation-error";
import { parseHostedRuntimeResourcePurge, parseHostedRuntimeResourcePurgeResponse, type HostedRuntimeResourcePurge } from "@murphai/hosted-execution/runtime-resource-purge";
import {
  HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA,
  HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA_V2,
  parseHostedCipherEnvelope,
  parseHostedSecureBoxEnvelope,
  parseHostedBrowserSessionPublicKeyJwk,
  parseHostedBrowserSessionKeyEnvelope,
  type HostedBrowserSessionKeyEnvelope,
  type HostedCipherEnvelope,
  type HostedBrowserSessionPublicKeyJwk,
} from "@murphai/runtime-state";
import {
  assertHostedRuntimeProcessingTimeoutMs,
  HOSTED_EXECUTION_MEAL_PHOTO_MAX_BYTES,
  HOSTED_EXECUTION_USER_ID_HEADER,
  HOSTED_RUNTIME_ENSURE_PROCESSING_AUTH_DURATION_MS_HEADER,
  HOSTED_RUNTIME_ENSURE_PROCESSING_DIRECT_REQUEST_STARTED_AT_MS_HEADER,
  HOSTED_RUNTIME_ENSURE_PROCESSING_HANDLER_DURATION_MS_HEADER,
  HOSTED_RUNTIME_ENSURE_PROCESSING_TIMEOUT_MS_HEADER,
  HOSTED_RUNTIME_ENSURE_PROCESSING_TOKEN_ACQUIRED_AT_MS_HEADER,
  HOSTED_RUNTIME_ENSURE_PROCESSING_TOKEN_ACQUIRE_STARTED_AT_MS_HEADER,
  HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_COUNT,
  HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_IDS,
  HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_SET_REF_SCHEMA,
  HOSTED_BROWSER_VAULT_REPLICA_SHARD_KINDS,
  HOSTED_BROWSER_VAULT_REPLICA_SHARD_SET_REF_SCHEMA,
  type HostedBrowserVaultReplicaContentEncoding,
  type HostedBrowserVaultReplicaMetricBucketId,
  type HostedBrowserVaultReplicaMetricBucketRef,
  type HostedBrowserVaultReplicaRef,
  type HostedBrowserVaultReplicaShardKind,
  type HostedBrowserVaultReplicaShardRef,
} from "@murphai/hosted-execution/contracts";
import {
  parseHostedRuntimeEnsureProcessingResponse,
  parseHostedRunnerStatusResponse,
  parseHostedBrowserVaultReplicaRef,
} from "@murphai/hosted-execution/parsers";
import type {
  HostedRuntimeEnsureProcessingResponse,
  HostedRuntimeProcessingAcceptedAction,
} from "@murphai/hosted-execution/orchestration-control";
import {
  HOSTED_RUNTIME_ORCHESTRATION_LATENCY_DIAGNOSTICS_HEADER,
  sanitizeHostedRuntimeOrchestrationLatencyDiagnostics,
  type HostedHealthDataConsentState,
  type HostedRunnerStatusResponse,
  type HostedRuntimeOrchestrationLatencyDiagnostics,
} from "@murphai/hosted-execution/runtime-control";
import { normalizeHostedExecutionBaseUrl } from "@murphai/hosted-execution/env";

import {
  CLOUDFLARE_HOSTED_CONTROL_BROWSER_VAULT_REPLICA_NOT_FOUND_CODE,
  CLOUDFLARE_HOSTED_CONTROL_GAME_MEDIA_ID_HEADER,
  CLOUDFLARE_HOSTED_CONTROL_IMAGE_SHA256_HEADER,
  isExclusiveImageId,
  CLOUDFLARE_HOSTED_CONTROL_MEAL_PHOTO_CAPTURE_ID_HEADER,
  CLOUDFLARE_HOSTED_CONTROL_MEAL_PHOTO_KEY_HEADER,
  CLOUDFLARE_HOSTED_CONTROL_MEAL_PHOTO_SHA256_HEADER,
  buildCloudflareHostedControlBrowserVaultSessionPath,
  buildCloudflareHostedControlGameMediaPath,
  buildCloudflareClinicalBatchPath,
  buildCloudflareHostedControlMealPhotoDeletePath,
  buildCloudflareHostedControlMealPhotoStagePath,
  buildCloudflareHostedControlMealThumbnailDeliveryPath,
  buildCloudflareHostedControlRuntimeEnsureProcessingPath,
  buildCloudflareHostedControlRuntimeHealthDataConsentPath,
  buildCloudflareHostedControlTelegramUsageLimitNoticePath,
  buildCloudflareHostedControlUserDataDeletionPath,
  buildCloudflareHostedControlUserStatusPath,
  buildCloudflareHostedControlRuntimeResourcePurgePath,
} from "./routes.ts";
import { requireCloudflareHostedControlUserId } from "./user-id.ts";
import {
  CLOUDFLARE_HOSTED_CONTROL_DEVICE_WEBHOOK_ENQUEUE_PATH,
  parseDeviceWebhookQueueEnvelope,
  type DeviceWebhookQueueEnvelopeV1,
} from "./device-webhook-queue.ts";

export type CloudflareHostedControlBrowserVaultShardKind =
  HostedBrowserVaultReplicaShardKind;

export type CloudflareHostedControlBrowserVaultMetricBucketId =
  HostedBrowserVaultReplicaMetricBucketId;

export type CloudflareHostedControlBrowserVaultShardSchema =
  | "murph.browser-vault-replica.core.v1"
  | "murph.browser-vault-replica.metrics-index.v1"
  | "murph.browser-vault-replica.labs.v1";

export interface CloudflareHostedControlBrowserVaultLegacySession {
  encryptedReplica: HostedCipherEnvelope;
  replicaAad: CloudflareHostedControlBrowserVaultReplicaAad;
  replicaKeyEnvelope: HostedBrowserSessionKeyEnvelope;
  replicaRef: HostedBrowserVaultReplicaRef;
  state: "ready";
}

export interface CloudflareHostedControlBrowserVaultShardAad
  extends CloudflareHostedControlBrowserVaultReplicaAad {
  byteLength: number;
  contentEncoding: HostedBrowserVaultReplicaContentEncoding;
  encodedByteLength: number;
  generatedAt: string;
  generation?: number;
  shard: CloudflareHostedControlBrowserVaultShardKind;
  shardSchema: CloudflareHostedControlBrowserVaultShardSchema;
  shardSetRefSchema: typeof HOSTED_BROWSER_VAULT_REPLICA_SHARD_SET_REF_SCHEMA;
}

export interface CloudflareHostedControlBrowserVaultEncryptedShard {
  encryptedShard: HostedCipherEnvelope;
  shardAad: CloudflareHostedControlBrowserVaultShardAad;
}

export interface CloudflareHostedControlBrowserVaultMetricBucketAad
  extends CloudflareHostedControlBrowserVaultReplicaAad {
  byteLength: number;
  contentEncoding: HostedBrowserVaultReplicaContentEncoding;
  encodedByteLength: number;
  generatedAt: string;
  generation?: number;
  metricBucketCount: typeof HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_COUNT;
  metricBucketId: CloudflareHostedControlBrowserVaultMetricBucketId;
  metricBucketSchema: "murph.browser-vault-replica.metric-bucket.v1";
  metricBucketSetRefSchema:
    typeof HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_SET_REF_SCHEMA;
}

export interface CloudflareHostedControlBrowserVaultEncryptedMetricBucket {
  encryptedMetricBucket: HostedCipherEnvelope;
  metricBucketAad: CloudflareHostedControlBrowserVaultMetricBucketAad;
}

export interface CloudflareHostedControlBrowserVaultShardedSession {
  metricBuckets?: Partial<Record<
    CloudflareHostedControlBrowserVaultMetricBucketId,
    CloudflareHostedControlBrowserVaultEncryptedMetricBucket
  >>;
  replicaKeyEnvelope: HostedBrowserSessionKeyEnvelope;
  replicaRef: HostedBrowserVaultReplicaRef;
  shards?: Partial<Record<
    CloudflareHostedControlBrowserVaultShardKind,
    CloudflareHostedControlBrowserVaultEncryptedShard
  >>;
  state: "ready";
}

export type CloudflareHostedControlBrowserVaultSession =
  | CloudflareHostedControlBrowserVaultLegacySession
  | CloudflareHostedControlBrowserVaultShardedSession;

export interface CloudflareHostedControlBrowserVaultExportShardedSession
  extends CloudflareHostedControlBrowserVaultShardedSession {
  metricBuckets: Record<
    CloudflareHostedControlBrowserVaultMetricBucketId,
    CloudflareHostedControlBrowserVaultEncryptedMetricBucket
  >;
  shards: Record<
    CloudflareHostedControlBrowserVaultShardKind,
    CloudflareHostedControlBrowserVaultEncryptedShard
  >;
}

export type CloudflareHostedControlBrowserVaultExportSession =
  | CloudflareHostedControlBrowserVaultLegacySession
  | CloudflareHostedControlBrowserVaultExportShardedSession;

export interface CloudflareHostedControlBrowserVaultReplicaAad {
  dataKeyId?: string;
  dataKeyRootKeyId?: string;
  dataVersion: string;
  objectKey: string;
  purpose: "browser-vault-replica";
  runtimeRootKeyId: string;
  schema: "murph.browser-vault-replica";
  sourceBundleHash: string;
  userId: string;
}

export interface CloudflareHostedControlUserDataDeletionResult {
  stateOwner?: "postgres";
  runtimeStateCleared?: boolean;
  durableObject: {
    alarmCleared: boolean;
    deleteAllCompleted: boolean;
    stateDeleted: boolean;
  };
  deletedAt: string;
  ok: true;
  r2: {
    deletedObjectCount: number;
    skippedUserScopedPrefixes: boolean;
    supported: boolean;
    userScopedSkipReason: string | null;
  };
  userId: string;
}

export interface CloudflareHostedControlRuntimeHealthDataConsentResult {
  activeInvocationPreempted: boolean;
  consentState: HostedHealthDataConsentState;
  processingAllowed: boolean;
  runnerContainerDestroyAttempted: boolean;
  runnerContainerDestroyOk: boolean;
  userId: string;
}

export interface CloudflareHostedControlTelegramUsageLimitNoticeRequest {
  message: string;
  replyToMessageId: string;
  target: string;
}

export interface CloudflareHostedControlMealPhotoStageResult {
  byteLength: number;
  mealPhotoKey: string;
  sha256: string;
}

export type CloudflareHostedControlTelegramUsageLimitNoticeResponse =
  | {
    status: "sent";
  }
  | {
    failureCode: string;
    retryAfterSeconds?: number;
    retryable: boolean;
    status: "failed";
  };

type ImageKey = { mediaId: string; userId: string };
type ImageDeliveryInput = ImageKey & { variant: "face" | "thumb" | "avatar" | "photo" };
type ImageDelivery = { url: string; expiresAt: string } | null;
type ImageStat = { byteLength: number } | null;

export interface CloudflareHostedControlClient {
  readClinicalNoticeReaders(): Promise<{ runner: number; cloudflarePort: number }>;
  enqueueDeviceWebhook(
    envelope: DeviceWebhookQueueEnvelopeV1,
  ): Promise<{ accepted: true; transportId: string }>;
  createBrowserVaultSession(input: {
    browserPublicKeyJwk: HostedBrowserSessionPublicKeyJwk;
    replicaRef: HostedBrowserVaultReplicaRef;
    requestedMetricBuckets?: readonly CloudflareHostedControlBrowserVaultMetricBucketId[];
    requestedShards?: readonly CloudflareHostedControlBrowserVaultShardKind[];
    signal?: AbortSignal;
    userId: string;
  }): Promise<CloudflareHostedControlBrowserVaultSession>;
  rewrapDecryptOnlyRuntimeRoot(input: RuntimeRootRewrapRequest): Promise<ReturnType<typeof parseRuntimeRootRewrapResponse>>;
  createBrowserVaultExportSession(input: {
    acceptsBucketedReplica?: boolean;
    settingsExportP256Fallback?: true;
    browserPublicKeyJwk: HostedBrowserSessionPublicKeyJwk;
    replicaRef: HostedBrowserVaultReplicaRef;
    userId: string;
  }): Promise<CloudflareHostedControlBrowserVaultExportSession>;
  purgeRuntimeResource(input: { userId: string; resource: HostedRuntimeResourcePurge }): Promise<{ deleted: true }>;
  deleteUserData(
    userId: string,
    options?: { signal?: AbortSignal },
  ): Promise<CloudflareHostedControlUserDataDeletionResult>;
  beginClinicalBatch(userId: string, stageId: string): Promise<string>;
  stageClinicalBatch(userId: string, stageId: string, uploadId: string, bytes: Uint8Array): Promise<void>;
  readClinicalBatch(userId: string, stageId: string): Promise<string | null>;
  deleteClinicalBatch(userId: string, stageId: string): Promise<void>;
  deleteMealPhoto(input: {
    mealPhotoKey: string;
    userId: string;
  }): Promise<void>;
  putGameImage(input: { bytes: Uint8Array; contentType: "image/jpeg" | "image/heic"; mediaId: string; userId: string }): Promise<void>;
  mealThumbnailDeliveries(input: { userId: string; photos: Array<{ mediaId: string; sha256: string; byteSize: number }> }): Promise<Array<{ mediaId: string; url: string }> | null>;
  gameImageDelivery(input: ImageDeliveryInput): Promise<ImageDelivery>;
  statGameImage(input: ImageKey): Promise<ImageStat>;
  putPrivateImage(input: ImageKey & { bytes: Uint8Array; sha256: string }): Promise<void>;
  statPrivateImage(input: ImageKey): Promise<ImageStat>;
  privateImageDelivery(input: ImageDeliveryInput): Promise<ImageDelivery>;
  purgePrivateImage(input: ImageKey): Promise<void>;
  /** Legacy weekly game photos: Web seals them; the Worker stores the sealed envelope. */
  putRecapMedia(input: { envelope: string; hash: string; mediaId: string; userId: string }): Promise<void>;
  readRecapMedia(input: { mediaId: string; userId: string }): Promise<{ envelope: string; hash: string } | null>;
  putProgressPic(input: { envelope: string; hash: string; mediaId: string; userId: string }): Promise<void>;
  readProgressPic(input: { mediaId: string; userId: string }): Promise<{ envelope: string; hash: string } | null>;
  deleteGameMedia(input: { mediaId: string; userId: string }): Promise<void>;
  putGameMedia(input: { envelope: string; mediaId: string; userId: string }): Promise<void>;
  /** The sealed envelope, or null when there's none under that name. */
  readGameMedia(input: { mediaId: string; userId: string }): Promise<string | null>;
  statGameMedia(input: { mediaId: string; userId: string }): Promise<{ byteLength: number } | null>;
  ensureRuntimeProcessing(input: {
    voiceCallId?: string;
    admission?: import("@murphai/hosted-execution/runtime-owner").HostedRuntimeOwnerResponse;
    commandTimeoutMs?: number;
    onTiming?: (timing: CloudflareHostedControlRuntimeEnsureProcessingTiming) => void;
    orchestrationAttemptId: string;
    signal?: AbortSignal;
    userId: string;
  }): Promise<CloudflareHostedControlRuntimeEnsureProcessingResponse>;
  reconcileRuntimeHealthDataConsent(
    userId: string,
  ): Promise<CloudflareHostedControlRuntimeHealthDataConsentResult>;
  getRunnerStatus(userId: string): Promise<HostedRunnerStatusResponse>;
  sendTelegramUsageLimitNotice(input: {
    onRequestAttempted?: () => Promise<void> | void;
    request: CloudflareHostedControlTelegramUsageLimitNoticeRequest;
    userId: string;
  }): Promise<CloudflareHostedControlTelegramUsageLimitNoticeResponse>;
  stageMealPhoto(input: {
    bytes: Uint8Array;
    captureId: string;
    sha256: string;
    userId: string;
  }): Promise<CloudflareHostedControlMealPhotoStageResult>;
}

export interface CloudflareHostedControlRuntimeEnsureProcessingAcceptedAck {
  accepted: true;
}

export type CloudflareHostedControlRuntimeEnsureProcessingResponse =
  | HostedRuntimeEnsureProcessingResponse
  | CloudflareHostedControlRuntimeEnsureProcessingAcceptedAck;

interface CloudflareHostedControlRuntimeEnsureProcessingTimingBase {
  directEnsureAuthDurationMs?: number;
  directEnsureHandlerDurationMs?: number;
  directEnsureRequestStartedAtEpochMs: number;
  directEnsureResponseReceivedAtEpochMs: number;
  orchestrationAttemptId: string;
  /** The Worker's step timings and target path, already sanitized. */
  stepLatency?: HostedRuntimeOrchestrationLatencyDiagnostics;
  tokenAcquiredAtEpochMs: number;
  tokenAcquireStartedAtEpochMs: number;
}

type CloudflareHostedControlRuntimeEnsureProcessingTimingResult =
    | {
        directEnsureResultKind: "legacy_accepted";
      }
    | {
        directEnsureAction: HostedRuntimeProcessingAcceptedAction;
        directEnsureResultKind: "runtime_processing_accepted";
        directEnsureRuntimeAttemptId: string;
      }
    | {
        directEnsureResultKind: "retry_later";
      };

export type CloudflareHostedControlRuntimeEnsureProcessingTiming =
  CloudflareHostedControlRuntimeEnsureProcessingTimingBase
  & CloudflareHostedControlRuntimeEnsureProcessingTimingResult;

export interface CloudflareHostedControlClientOptions {
  allowHttpHosts?: readonly string[];
  allowHttpLocalhost?: boolean;
  baseUrl: string;
  fetchImpl?: typeof fetch;
  getBearerToken: () => Promise<string>;
  timeoutMs?: number;
}

const BROWSER_VAULT_REPLICA_NOT_FOUND_ERROR_MESSAGE = "Hosted execution browser vault replica was not found.";
const HOSTED_MEAL_PHOTO_CAPTURE_ID_PATTERN = /^[a-f0-9]{64}$/u;
const HOSTED_MEAL_PHOTO_KEY_PATTERN = /^[a-f0-9]{40}$/u;
const HOSTED_SHA256_PATTERN = /^[a-f0-9]{64}$/u;

export class CloudflareHostedControlBrowserVaultReplicaNotFoundError extends Error {
  constructor() {
    super(BROWSER_VAULT_REPLICA_NOT_FOUND_ERROR_MESSAGE);
    this.name = "CloudflareHostedControlBrowserVaultReplicaNotFoundError";
  }
}

export class CloudflareHostedControlMalformedResponseError extends Error {
  constructor(cause: unknown) {
    super("Hosted execution control plane returned a malformed response.", { cause });
    this.name = "CloudflareHostedControlMalformedResponseError";
  }
}

export function isCloudflareHostedControlBrowserVaultReplicaNotFoundError(
  error: unknown,
): error is CloudflareHostedControlBrowserVaultReplicaNotFoundError {
  return error instanceof CloudflareHostedControlBrowserVaultReplicaNotFoundError;
}

export function parseCloudflareHostedControlTelegramUsageLimitNoticeRequest(
  value: unknown,
): CloudflareHostedControlTelegramUsageLimitNoticeRequest {
  const record = requireRecord(value, "Telegram usage-limit notice request");
  return {
    message: requireString(record.message, "Telegram usage-limit notice request message"),
    replyToMessageId: requireString(
      record.replyToMessageId,
      "Telegram usage-limit notice request replyToMessageId",
    ),
    target: requireString(record.target, "Telegram usage-limit notice request target"),
  };
}

export function createCloudflareHostedControlClient(
  options: CloudflareHostedControlClientOptions,
): CloudflareHostedControlClient {
  const baseUrl = requireHostedExecutionBaseUrl(options.baseUrl, options);
  const fetchImpl = options.fetchImpl ?? fetch;
  const getAuthorizationHeader = createHostedExecutionBearerAuthorizationHeaderProvider(
    options.getBearerToken,
  );

  const requestBrowserVaultSession = (input: {
    browserPublicKeyJwk: HostedBrowserSessionPublicKeyJwk;
    replicaRef: HostedBrowserVaultReplicaRef;
    requestedMetricBuckets?: readonly CloudflareHostedControlBrowserVaultMetricBucketId[];
    requestedShards?: readonly CloudflareHostedControlBrowserVaultShardKind[];
    sessionPurpose?: "export";
    signal?: AbortSignal;
    userId: string;
  }, settingsExportP256Fallback = false): Promise<CloudflareHostedControlBrowserVaultSession> => {
    const userId = requireCloudflareHostedControlUserId(input.userId);
    const browserPublicKeyJwk = parseHostedBrowserSessionPublicKeyJwk(input.browserPublicKeyJwk);
    if (browserPublicKeyJwk.kty === "EC" && !settingsExportP256Fallback) {
      throw new ContractValidationError("Browser vault sessions require ML-KEM-768.");
    }
    const replicaRef = parseHostedBrowserVaultReplicaRef(
      input.replicaRef,
      "Cloudflare browser vault session request replicaRef",
    );
    if (!replicaRef) {
      throw new ContractValidationError("Cloudflare browser vault session request replicaRef must not be null.");
    }

    const requestedMetricBuckets = input.requestedMetricBuckets === undefined
      ? undefined
      : parseCloudflareHostedControlBrowserVaultRequestedMetricBuckets(
          input.requestedMetricBuckets,
          "Cloudflare browser vault session request requestedMetricBuckets",
        );
    const requestedShards = input.requestedShards === undefined
      ? undefined
      : parseCloudflareHostedControlBrowserVaultRequestedShards(
          input.requestedShards,
          "Cloudflare browser vault session request requestedShards",
        );
    const expectedRequestedMetricBuckets = input.sessionPurpose === "export"
      ? HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_IDS
      : requestedMetricBuckets;
    const expectedRequestedShards = input.sessionPurpose === "export"
      ? HOSTED_BROWSER_VAULT_REPLICA_SHARD_KINDS
      : requestedShards;

    const body = JSON.stringify({
      browserPublicKeyJwk,
      ...(settingsExportP256Fallback ? { settingsExportP256Fallback: true } : {}),
      replicaRef,
      ...(settingsExportP256Fallback && browserPublicKeyJwk.kty === "EC" && { settingsExportP256Fallback: true }),
      ...(requestedMetricBuckets === undefined ? {} : { requestedMetricBuckets }),
      ...(requestedShards === undefined ? {} : { requestedShards }),
      ...(input.sessionPurpose === undefined
        ? {}
        : { sessionPurpose: input.sessionPurpose }),
    });

    return requestHostedExecutionAuthorizedJson({
      baseUrl,
      boundUserId: userId,
      fetchImpl,
      getAuthorizationHeader,
      label: "browser vault session",
      parse: (value) => {
        const session = parseCloudflareHostedControlBrowserVaultSession(value, {
          replicaRef,
          requestedMetricBuckets: expectedRequestedMetricBuckets,
          requestedShards: expectedRequestedShards,
          userId,
        });
        const expectedSchema = browserPublicKeyJwk.kty === "AKP"
          ? HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA_V2
          : HOSTED_BROWSER_SESSION_KEY_ENVELOPE_SCHEMA;
        if (session.replicaKeyEnvelope.schema !== expectedSchema) {
          throw new ContractValidationError("Browser vault session envelope does not match the requested recipient algorithm.");
        }
        return session;
      },
      path: buildCloudflareHostedControlBrowserVaultSessionPath(userId),
      signal: input.signal,
      request: {
        body,
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      },
      timeoutMs: options.timeoutMs,
    }).catch((error) => {
      if (
        isHostedExecutionHttpError(
          error,
          404,
          CLOUDFLARE_HOSTED_CONTROL_BROWSER_VAULT_REPLICA_NOT_FOUND_CODE,
        )
      ) {
        throw new CloudflareHostedControlBrowserVaultReplicaNotFoundError();
      }

      throw error;
    });
  };

  const requestBrowserVaultExportSession = async (input: {
    acceptsBucketedReplica?: boolean;
    settingsExportP256Fallback?: true;
    browserPublicKeyJwk: HostedBrowserSessionPublicKeyJwk;
    replicaRef: HostedBrowserVaultReplicaRef;
    userId: string;
  }): Promise<CloudflareHostedControlBrowserVaultExportSession> => {
    const session = await requestBrowserVaultSession({
      ...input,
      ...(input.acceptsBucketedReplica === false ? {} : { sessionPurpose: "export" }),
    }, input.settingsExportP256Fallback === true);
    if ("encryptedReplica" in session) {
      return session;
    }
    if (!isCloudflareHostedControlCompleteBrowserVaultExportSession(session)) {
      throw new CloudflareHostedControlMalformedResponseError(
        new ContractValidationError("Cloudflare browser vault export session must include every fixed child."),
      );
    }
    return session;
  };

  async function stageImage(input: ImageKey & { bytes: Uint8Array }, headers: Record<string, string>) {
    const userId = requireCloudflareHostedControlUserId(input.userId);
    await requestHostedExecutionAuthorizedJson({
      baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader,
      label: "game image staging",
      parse: (value) => {
        if (requireRecord(value, "Game image stage").stored !== true) throw new ContractValidationError("Game image storage was not confirmed.");
      },
      path: buildCloudflareHostedControlGameMediaPath("gameImageStage", userId),
      request: { body: new Uint8Array(input.bytes), method: "POST", headers },
      timeoutMs: options.timeoutMs,
    });
  }

  function deliverImage(input: ImageDeliveryInput, headers: Record<string, string>) {
    const userId = requireCloudflareHostedControlUserId(input.userId);
    return nullWhenNotFound(requestHostedExecutionAuthorizedJson({
      baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader,
      label: "game image delivery",
      parse: (value) => {
        const record = requireRecord(value, "Game image delivery");
        if (typeof record.url !== "string" || typeof record.expiresAt !== "string") throw new ContractValidationError("Game image delivery is invalid.");
        return { url: record.url, expiresAt: record.expiresAt };
      },
      path: buildCloudflareHostedControlGameMediaPath("gameImageDelivery", userId),
      request: { method: "GET", headers: { ...headers, "x-murph-image-variant": input.variant } },
      timeoutMs: options.timeoutMs,
    }));
  }

  function statImage(input: ImageKey, headers: Record<string, string>) {
    const userId = requireCloudflareHostedControlUserId(input.userId);
    return nullWhenNotFound(requestHostedExecutionAuthorizedJson({
      baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader,
      label: "game image stat",
      parse: (value) => ({ byteLength: requireNumber(requireRecord(value, "Game image stat").byteLength, "Game image byteLength") }),
      path: buildCloudflareHostedControlGameMediaPath("gameImageStat", userId),
      request: { method: "GET", headers }, timeoutMs: options.timeoutMs,
    }));
  }

  return {
    rewrapDecryptOnlyRuntimeRoot(input) {
      return requestHostedExecutionAuthorizedJson({
        baseUrl, fetchImpl, getAuthorizationHeader, timeoutMs: options.timeoutMs,
        label: "runtime root rewrap", path: RUNTIME_ROOT_REWRAP_PATH, parse: parseRuntimeRootRewrapResponse,
        request: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) },
      });
    },
    readClinicalNoticeReaders() {
      const nonce = crypto.randomUUID();
      return requestHostedExecutionAuthorizedJson({
        baseUrl, fetchImpl, getAuthorizationHeader, timeoutMs: options.timeoutMs,
        label: "clinical notice serving revisions", path: "/internal/clinical-notice-readers",
        request: { method: "GET", search: `nonce=${nonce}`, headers: { "cache-control": "no-store" } },
        parse(value) {
          const row = requireRecord(value, "Clinical notice serving revisions");
          if (row.nonce !== nonce || typeof row.version !== "string" || !row.version
            || typeof row.runner !== "number" || !Number.isSafeInteger(row.runner)
            || typeof row.cloudflarePort !== "number" || !Number.isSafeInteger(row.cloudflarePort)) {
            throw new ContractValidationError("Invalid serving revision evidence.");
          }
          return { runner: row.runner, cloudflarePort: row.cloudflarePort };
        },
      });
    },
    enqueueDeviceWebhook(envelope) {
      const request = parseDeviceWebhookQueueEnvelope(envelope);
      return requestHostedExecutionAuthorizedJson({
        baseUrl,
        fetchImpl,
        getAuthorizationHeader,
        label: "device webhook enqueue",
        parse: parseDeviceWebhookEnqueueResponse,
        path: CLOUDFLARE_HOSTED_CONTROL_DEVICE_WEBHOOK_ENQUEUE_PATH,
        request: {
          body: JSON.stringify(request),
          headers: {
            "content-type": "application/json; charset=utf-8",
          },
          method: "POST",
        },
        timeoutMs: options.timeoutMs,
      });
    },

    createBrowserVaultSession(input) {
      return requestBrowserVaultSession(input);
    },

    createBrowserVaultExportSession(input) {
      return requestBrowserVaultExportSession(input);
    },

    purgeRuntimeResource(input) {
      const userId = requireCloudflareHostedControlUserId(input.userId);
      return requestHostedExecutionAuthorizedJson({
        baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader,
        label: "runtime resource purge", parse: parseHostedRuntimeResourcePurgeResponse,
        path: buildCloudflareHostedControlRuntimeResourcePurgePath(userId),
        request: { body: JSON.stringify(parseHostedRuntimeResourcePurge(input.resource)), headers: { "content-type": "application/json; charset=utf-8" }, method: "POST" },
        timeoutMs: options.timeoutMs,
      });
    },

    deleteUserData(userId, requestOptions) {
      const expectedUserId = requireCloudflareHostedControlUserId(userId);

      return requestHostedExecutionAuthorizedJson({
        baseUrl,
        boundUserId: expectedUserId,
        fetchImpl,
        getAuthorizationHeader,
        label: "user data deletion",
        parse: (value) => parseCloudflareHostedControlUserDataDeletionResult(value, expectedUserId),
        path: buildCloudflareHostedControlUserDataDeletionPath(expectedUserId),
        request: {
          body: "{}",
          headers: {
            "content-type": "application/json; charset=utf-8",
          },
          method: "POST",
        },
        signal: requestOptions?.signal,
        timeoutMs: options.timeoutMs,
      });
    },
    async beginClinicalBatch(userId, stageId) {
      return requestHostedExecutionAuthorizedJson({
        baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader, timeoutMs: options.timeoutMs,
        label: "clinical batch preparation", path: buildCloudflareClinicalBatchPath("clinicalBatchBegin", userId),
        request: { method: "POST", headers: { "x-murph-clinical-stage": stageId } },
        parse: value => requireString(requireRecord(value, "Clinical stage").uploadId, "Clinical upload"),
      });
    },
    async stageClinicalBatch(userId, stageId, uploadId, bytes) {
      await requestHostedExecutionAuthorizedJson({
        baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader, timeoutMs: options.timeoutMs,
        label: "clinical batch staging", path: buildCloudflareClinicalBatchPath("clinicalBatchStage", userId),
        request: { method: "POST", body: copyBytesToArrayBuffer(bytes), headers: { "content-type": "application/octet-stream",
          "x-murph-clinical-stage": stageId, "x-murph-clinical-upload": uploadId } },
        parse(value) {
          const { stageId: storedId } = requireRecord(value, "Clinical batch stage");
          if (storedId !== stageId) throw new ContractValidationError("Invalid clinical stage.");
          return stageId;
        },
      });
    },
    async readClinicalBatch(userId, stageId) {
      return nullWhenNotFound(requestHostedExecutionAuthorizedJson({
        baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader, timeoutMs: options.timeoutMs,
        label: "clinical batch read", path: buildCloudflareClinicalBatchPath("clinicalBatchRead", userId),
        request: { method: "GET", headers: { "x-murph-clinical-stage": stageId } },
        parse(value) {
          const body = requireRecord(value, "Clinical batch read").body;
          if (typeof body !== "string" || body.length > 1_398_104) throw new ContractValidationError("Invalid clinical stage.");
          return body;
        },
      }));
    },
    async deleteClinicalBatch(userId, stageId) {
      await requestHostedExecutionAuthorizedJson({
        baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader, timeoutMs: options.timeoutMs,
        label: "clinical batch deletion", path: buildCloudflareClinicalBatchPath("clinicalBatchDelete", userId),
        request: { method: "DELETE", headers: { "x-murph-clinical-stage": stageId } },
        parse(value) {
          if (requireRecord(value, "Clinical batch deletion").deleted !== true) throw new ContractValidationError("Clinical stage deletion failed.");
        },
      });
    },
    async deleteMealPhoto(input) {
      const userId = requireCloudflareHostedControlUserId(input.userId);
      const mealPhotoKey = requireMealPhotoKey(input.mealPhotoKey);

      await requestHostedExecutionAuthorizedJson({
        baseUrl,
        boundUserId: userId,
        fetchImpl,
        getAuthorizationHeader,
        label: "meal-photo deletion",
        parse: parseCloudflareHostedControlMealPhotoDeleteResult,
        path: buildCloudflareHostedControlMealPhotoDeletePath(userId),
        request: {
          headers: {
            [CLOUDFLARE_HOSTED_CONTROL_MEAL_PHOTO_KEY_HEADER]: mealPhotoKey,
          },
          method: "DELETE",
        },
        timeoutMs: options.timeoutMs,
      });
    },
    async putGameImage(input) {
      await stageImage(input, { ...gameMediaHeaders(input.mediaId), "content-type": input.contentType });
    },
    async mealThumbnailDeliveries(input) {
      const userId = requireCloudflareHostedControlUserId(input.userId);
      return await nullWhenNotFound(requestHostedExecutionAuthorizedJson({
        baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader,
        label: "meal thumbnail delivery",
        path: buildCloudflareHostedControlMealThumbnailDeliveryPath(userId),
        request: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ photos: input.photos }) },
        parse: (value) => {
          if (!Array.isArray(value) || value.length !== input.photos.length) throw new ContractValidationError("Meal thumbnail delivery is invalid.");
          return value.map(item => {
            const row = requireRecord(item, "Meal thumbnail delivery");
            return { mediaId: requireString(row.mediaId, "Meal thumbnail id"), url: requireString(row.url, "Meal thumbnail URL") };
          });
        }, timeoutMs: options.timeoutMs,
      }));
    },
    async gameImageDelivery(input) {
      return deliverImage(input, gameMediaHeaders(input.mediaId));
    },
    async statGameImage(input) {
      return statImage(input, gameMediaHeaders(input.mediaId));
    },
    async putPrivateImage(input) {
      await stageImage(input, {
        ...privateImageHeaders(input.mediaId),
        "content-type": "image/jpeg",
        [CLOUDFLARE_HOSTED_CONTROL_IMAGE_SHA256_HEADER]: requireSha256(input.sha256.toLowerCase(), "Private image digest"),
      });
    },
    async privateImageDelivery(input) {
      return deliverImage(input, privateImageHeaders(input.mediaId));
    },
    async statPrivateImage(input) {
      return statImage(input, privateImageHeaders(input.mediaId));
    },
    async purgePrivateImage(input) {
      const userId = requireCloudflareHostedControlUserId(input.userId);
      await requestHostedExecutionAuthorizedJson({
        baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader,
        label: "private image purge",
        parse: value => requireDeleted(value, "Private image purge"),
        path: buildCloudflareHostedControlGameMediaPath("gameImagePurge", userId),
        request: { method: "DELETE", headers: privateImageHeaders(input.mediaId) },
        timeoutMs: options.timeoutMs,
      });
    },
    async putRecapMedia(input) {
      const userId = requireCloudflareHostedControlUserId(input.userId);
      await requestHostedExecutionAuthorizedJson({ baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader,
        label: "recap media staging", path: buildCloudflareHostedControlGameMediaPath("recapMediaStage", userId),
        parse: value => { if (requireRecord(value, "Recap storage").stored !== true) throw new ContractValidationError("Recap storage was not confirmed."); },
        request: { method: "POST", headers: { "content-type": "application/json", "x-murph-recap-media-id": input.mediaId, "x-murph-recap-hash": input.hash }, body: input.envelope }, timeoutMs: options.timeoutMs });
    },
    async readRecapMedia(input) {
      const userId = requireCloudflareHostedControlUserId(input.userId);
      return nullWhenNotFound(requestHostedExecutionAuthorizedJson({ baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader,
        label: "recap media read", path: buildCloudflareHostedControlGameMediaPath("recapMediaRead", userId),
        parse: parseSealedGameMedia, request: { method: "GET", headers: { "x-murph-recap-media-id": input.mediaId } }, timeoutMs: options.timeoutMs }));
    },
    async putProgressPic(input) {
      const userId = requireCloudflareHostedControlUserId(input.userId);
      await requestHostedExecutionAuthorizedJson({ baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader,
        label: "progress picture staging", path: buildCloudflareHostedControlGameMediaPath("progressPicStage", userId),
        parse: value => { if (requireRecord(value, "Recap storage").stored !== true) throw new ContractValidationError("Recap storage was not confirmed."); },
        request: { method: "POST", headers: { "content-type": "application/json", "x-murph-recap-media-id": input.mediaId, "x-murph-recap-hash": input.hash }, body: input.envelope }, timeoutMs: options.timeoutMs });
    },
    async readProgressPic(input) {
      const userId = requireCloudflareHostedControlUserId(input.userId);
      return nullWhenNotFound(requestHostedExecutionAuthorizedJson({ baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader,
        label: "progress picture read", path: buildCloudflareHostedControlGameMediaPath("progressPicRead", userId),
        parse: parseSealedGameMedia, request: { method: "GET", headers: { "x-murph-recap-media-id": input.mediaId } }, timeoutMs: options.timeoutMs }));
    },
    async deleteGameMedia(input) {
      const userId = requireCloudflareHostedControlUserId(input.userId);
      await requestHostedExecutionAuthorizedJson({
        baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader,
        label: "game media deletion",
        parse: (value) => requireDeleted(value, "Cloudflare game media delete result"),
        path: buildCloudflareHostedControlGameMediaPath("gameMediaDelete", userId),
        request: { headers: gameMediaHeaders(input.mediaId), method: "DELETE" },
        timeoutMs: options.timeoutMs,
      });
    },
    async putGameMedia(input) {
      const userId = requireCloudflareHostedControlUserId(input.userId);
      const envelope = JSON.stringify(parseHostedSecureBoxEnvelope(JSON.parse(input.envelope), "Cloudflare game media envelope"));
      await requestHostedExecutionAuthorizedJson({
        baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader,
        label: "game media staging",
        parse: (value) => requireBoolean(requireRecord(value, "Cloudflare game media stage result").stored, "Cloudflare game media stage result stored"),
        path: buildCloudflareHostedControlGameMediaPath("gameMediaStage", userId),
        request: {
          body: envelope,
          headers: { ...gameMediaHeaders(input.mediaId), "content-type": "application/json; charset=utf-8" },
          method: "POST",
        },
        timeoutMs: options.timeoutMs,
      });
    },
    async readGameMedia(input) {
      const userId = requireCloudflareHostedControlUserId(input.userId);
      return await nullWhenNotFound(requestHostedExecutionAuthorizedJson({
        baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader,
        label: "game media read",
        parse: (value) => JSON.stringify(parseHostedSecureBoxEnvelope(value, "Cloudflare game media envelope")),
        path: buildCloudflareHostedControlGameMediaPath("gameMediaRead", userId),
        request: { headers: gameMediaHeaders(input.mediaId), method: "GET" },
        timeoutMs: options.timeoutMs,
      }));
    },
    async statGameMedia(input) {
      const userId = requireCloudflareHostedControlUserId(input.userId);
      return await nullWhenNotFound(requestHostedExecutionAuthorizedJson({
        baseUrl, boundUserId: userId, fetchImpl, getAuthorizationHeader,
        label: "game media stat",
        parse: (value) => ({
          byteLength: requireNumber(requireRecord(value, "Cloudflare game media stat").byteLength, "Cloudflare game media stat byteLength"),
        }),
        path: buildCloudflareHostedControlGameMediaPath("gameMediaStat", userId),
        request: { headers: gameMediaHeaders(input.mediaId), method: "GET" },
        timeoutMs: options.timeoutMs,
      }));
    },
    ensureRuntimeProcessing(input) {
      const userId = requireCloudflareHostedControlUserId(input.userId);
      if (input.commandTimeoutMs !== undefined) {
        assertHostedRuntimeProcessingTimeoutMs(
          input.commandTimeoutMs,
          "Cloudflare runtime ensure-processing commandTimeoutMs",
        );
      }

      return requestHostedExecutionAuthorizedJson({
        baseUrl,
        boundUserId: userId,
        fetchImpl,
        getAuthorizationHeader,
        label: "runtime ensure-processing",
        onRuntimeEnsureProcessingTiming: input.onTiming,
        parse: parseCloudflareHostedControlRuntimeEnsureProcessingResponse,
        readRuntimeEnsureProcessingTimingResult:
          readCloudflareHostedControlRuntimeEnsureProcessingTimingResult,
        path: buildCloudflareHostedControlRuntimeEnsureProcessingPath(userId),
        request: {
          body: JSON.stringify({
            orchestrationAttemptId: input.orchestrationAttemptId,
            voiceCallId: input.voiceCallId,
            ...(input.admission === undefined ? {} : { admission: input.admission }),
          }),
          headers: {
            "content-type": "application/json; charset=utf-8",
            ...(input.commandTimeoutMs === undefined ? {} : {
              [HOSTED_RUNTIME_ENSURE_PROCESSING_TIMEOUT_MS_HEADER]:
                String(input.commandTimeoutMs),
            }),
          },
          method: "POST",
        },
        runtimeEnsureProcessingOrchestrationAttemptId:
          input.orchestrationAttemptId,
        signal: input.signal,
        timeoutMs: options.timeoutMs,
      });
    },
    reconcileRuntimeHealthDataConsent(userId) {
      const expectedUserId = requireCloudflareHostedControlUserId(userId);

      return requestHostedExecutionAuthorizedJson({
        baseUrl,
        boundUserId: expectedUserId,
        fetchImpl,
        getAuthorizationHeader,
        label: "runtime health-data consent reconciliation",
        parse: (value) =>
          parseCloudflareHostedControlRuntimeHealthDataConsentResult(
            value,
            expectedUserId,
          ),
        path: buildCloudflareHostedControlRuntimeHealthDataConsentPath(
          expectedUserId,
        ),
        request: {
          body: "{}",
          headers: {
            "content-type": "application/json; charset=utf-8",
          },
          method: "POST",
        },
        timeoutMs: options.timeoutMs,
      });
    },
    getRunnerStatus(userId) {
      const expectedUserId = requireCloudflareHostedControlUserId(userId);

      return requestHostedExecutionAuthorizedJson({
        baseUrl,
        boundUserId: expectedUserId,
        fetchImpl,
        getAuthorizationHeader,
        label: "runner status",
        parse: (value) => parseHostedRunnerStatusForExpectedUser(value, expectedUserId),
        path: buildCloudflareHostedControlUserStatusPath(expectedUserId),
        request: { method: "GET" },
        timeoutMs: options.timeoutMs,
      });
    },
    sendTelegramUsageLimitNotice(input) {
      const request = parseCloudflareHostedControlTelegramUsageLimitNoticeRequest(
        input.request,
      );
      const userId = requireCloudflareHostedControlUserId(input.userId);

      return requestHostedExecutionAuthorizedJson({
        baseUrl,
        boundUserId: userId,
        fetchImpl,
        getAuthorizationHeader,
        label: "Telegram usage-limit notice",
        onRequestAttempted: input.onRequestAttempted,
        parse: parseCloudflareHostedControlTelegramUsageLimitNoticeResponse,
        path: buildCloudflareHostedControlTelegramUsageLimitNoticePath(userId),
        request: {
          body: JSON.stringify(request),
          headers: {
            "content-type": "application/json; charset=utf-8",
          },
          method: "POST",
        },
        timeoutMs: options.timeoutMs,
      });
    },
    async stageMealPhoto(input) {
      const userId = requireCloudflareHostedControlUserId(input.userId);
      const captureId = requireMealPhotoCaptureId(input.captureId);
      const bytes = copyUint8Array(input.bytes, "Cloudflare meal-photo bytes");
      if (
        bytes.byteLength === 0
        || bytes.byteLength > HOSTED_EXECUTION_MEAL_PHOTO_MAX_BYTES
      ) {
        throw new RangeError(
          `Cloudflare meal-photo bytes must contain between 1 and ${HOSTED_EXECUTION_MEAL_PHOTO_MAX_BYTES} bytes.`,
        );
      }
      const sha256 = requireSha256(input.sha256, "Cloudflare meal-photo sha256");
      const actualSha256 = await sha256Hex(bytes);
      if (actualSha256 !== sha256) {
        throw new ContractValidationError("Cloudflare meal-photo sha256 must match bytes.");
      }

      return await requestHostedExecutionAuthorizedJson({
        baseUrl,
        boundUserId: userId,
        fetchImpl,
        getAuthorizationHeader,
        label: "meal-photo staging",
        parse: (value) => parseCloudflareHostedControlMealPhotoStageResult(value, {
          byteLength: bytes.byteLength,
          sha256,
        }),
        path: buildCloudflareHostedControlMealPhotoStagePath(userId),
        request: {
          body: copyBytesToArrayBuffer(bytes),
          headers: {
            [CLOUDFLARE_HOSTED_CONTROL_MEAL_PHOTO_CAPTURE_ID_HEADER]: captureId,
            [CLOUDFLARE_HOSTED_CONTROL_MEAL_PHOTO_SHA256_HEADER]: sha256,
            "content-type": "image/jpeg",
          },
          method: "POST",
        },
        timeoutMs: options.timeoutMs,
      });
    },
  };
}

function parseDeviceWebhookEnqueueResponse(
  value: unknown,
): { accepted: true; transportId: string } {
  const record = requireRecord(value, "Device webhook enqueue response");
  if (record.accepted !== true) {
    throw new ContractValidationError("Device webhook enqueue response accepted must be true.");
  }
  const transportId = requireString(
    record.transportId,
    "Device webhook enqueue response transportId",
  );
  return { accepted: true, transportId };
}

function parseCloudflareHostedControlMealPhotoStageResult(
  value: unknown,
  expected: { byteLength: number; sha256: string },
): CloudflareHostedControlMealPhotoStageResult {
  const record = requireRecord(value, "Cloudflare meal-photo stage result");
  const byteLength = requireNonNegativeInteger(
    record.byteLength,
    "Cloudflare meal-photo stage result byteLength",
  );
  const mealPhotoKey = requireString(
    record.mealPhotoKey,
    "Cloudflare meal-photo stage result mealPhotoKey",
  );
  const sha256 = requireSha256(
    record.sha256,
    "Cloudflare meal-photo stage result sha256",
  );

  assertMatchingNumber(
    byteLength,
    expected.byteLength,
    "Cloudflare meal-photo stage result byteLength",
    "the uploaded byte length",
  );
  assertMatchingString(
    sha256,
    expected.sha256,
    "Cloudflare meal-photo stage result sha256",
    "the uploaded sha256",
  );
  if (!HOSTED_MEAL_PHOTO_KEY_PATTERN.test(mealPhotoKey)) {
    throw new ContractValidationError(
      "Cloudflare meal-photo stage result mealPhotoKey must be a 40-character lowercase hexadecimal string.",
    );
  }

  return { byteLength, mealPhotoKey, sha256 };
}

function parseCloudflareHostedControlMealPhotoDeleteResult(value: unknown): void {
  const record = requireRecord(value, "Cloudflare meal-photo delete result");
  if (record.deleted !== true) {
    throw new ContractValidationError("Cloudflare meal-photo delete result deleted must be true.");
  }
}

const GAME_MEDIA_ID_PATTERN = /^[a-f0-9]{64}\.(?:heic|jpg)$/u;

function gameMediaHeaders(mediaId: string): Record<string, string> {
  if (typeof mediaId !== "string" || !GAME_MEDIA_ID_PATTERN.test(mediaId)) {
    throw new ContractValidationError("Cloudflare game media id must be <sha256>.<jpg|heic>.");
  }
  return { [CLOUDFLARE_HOSTED_CONTROL_GAME_MEDIA_ID_HEADER]: mediaId };
}

function privateImageHeaders(mediaId: string): Record<string, string> {
  if (!isExclusiveImageId(mediaId)) throw new ContractValidationError("Private image id must be x/<uuid v4>.");
  return { [CLOUDFLARE_HOSTED_CONTROL_GAME_MEDIA_ID_HEADER]: mediaId };
}

function requireDeleted(value: unknown, label: string): void {
  if (requireRecord(value, label).deleted !== true) {
    throw new ContractValidationError(`${label} deleted must be true.`);
  }
}

async function nullWhenNotFound<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof HostedExecutionHttpResponseError && error.status === 404) return null;
    throw error;
  }
}

class HostedExecutionHttpResponseError extends Error {
  readonly code: string | undefined;
  readonly status: number;

  constructor(input: {
    code: string | undefined;
    label: string;
    status: number;
  }) {
    super(`Hosted execution ${input.label} failed with HTTP ${input.status}.`);
    this.name = "HostedExecutionHttpResponseError";
    this.code = input.code;
    this.status = input.status;
  }
}

export function readCloudflareHostedControlHttpError(
  error: unknown,
): Readonly<{ code: string | undefined; status: number }> | null {
  return error instanceof HostedExecutionHttpResponseError
    ? { code: error.code, status: error.status }
    : null;
}

function isHostedExecutionHttpError(
  error: unknown,
  status: number,
  code?: string,
): error is HostedExecutionHttpResponseError {
  return error instanceof HostedExecutionHttpResponseError &&
    error.status === status &&
    (code === undefined || error.code === code);
}

function parseCloudflareHostedControlBrowserVaultSession(
  value: unknown,
  expected: {
    replicaRef: HostedBrowserVaultReplicaRef;
    requestedMetricBuckets?: readonly CloudflareHostedControlBrowserVaultMetricBucketId[];
    requestedShards?: readonly CloudflareHostedControlBrowserVaultShardKind[];
    userId: string;
  },
): CloudflareHostedControlBrowserVaultSession {
  const record = requireRecord(value, "Cloudflare browser vault session");
  const state = requireString(record.state, "Cloudflare browser vault session state");

  if (state !== "ready") {
    throw new ContractValidationError("Cloudflare browser vault session state must be ready.");
  }

  const replicaRef = parseHostedBrowserVaultReplicaRef(
    record.replicaRef,
    "Cloudflare browser vault session replicaRef",
  );

  if (!replicaRef) {
    throw new ContractValidationError("Cloudflare browser vault session replicaRef must not be null.");
  }

  const hasMetricBuckets = record.metricBuckets !== undefined;
  const hasShards = record.shards !== undefined;
  if (hasMetricBuckets || hasShards) {
    if (record.encryptedReplica !== undefined || record.replicaAad !== undefined) {
      throw new ContractValidationError(
        "Cloudflare browser vault selected session must not include the legacy replica payload.",
      );
    }
    assertHostedBrowserVaultReplicaRefMatches(
      replicaRef,
      expected.replicaRef,
      "Cloudflare browser vault session replicaRef",
    );
    if (!expected.requestedMetricBuckets && !expected.requestedShards) {
      throw new ContractValidationError(
        "Cloudflare browser vault selected session requires an explicit selection.",
      );
    }
    const replicaKeyEnvelope = parseCloudflareHostedControlBrowserVaultReplicaKeyEnvelope(
      record.replicaKeyEnvelope,
      expected,
    );
    const metricBuckets = expected.requestedMetricBuckets === undefined
      ? undefined
      : parseCloudflareHostedControlBrowserVaultMetricBuckets(
          record.metricBuckets,
          { ...expected, requestedMetricBuckets: expected.requestedMetricBuckets },
        );
    if (expected.requestedMetricBuckets === undefined && hasMetricBuckets) {
      throw new ContractValidationError(
        "Cloudflare browser vault session metricBuckets require requestedMetricBuckets.",
      );
    }
    const shards = expected.requestedShards === undefined
      ? undefined
      : parseCloudflareHostedControlBrowserVaultShards(
          record.shards,
          { ...expected, requestedShards: expected.requestedShards },
        );
    if (expected.requestedShards === undefined && hasShards) {
      throw new ContractValidationError(
        "Cloudflare browser vault session shards require requestedShards.",
      );
    }
    return {
      ...(metricBuckets === undefined ? {} : { metricBuckets }),
      replicaKeyEnvelope,
      replicaRef,
      ...(shards === undefined ? {} : { shards }),
      state,
    };
  }

  const encryptedReplica = parseHostedCipherEnvelope(
    record.encryptedReplica,
    "Cloudflare browser vault session encryptedReplica",
  );
  const replicaAad = parseCloudflareHostedControlBrowserVaultReplicaAad(
    record.replicaAad,
    "Cloudflare browser vault session replicaAad",
  );
  const replicaKeyEnvelope = parseHostedBrowserSessionKeyEnvelope(
    record.replicaKeyEnvelope,
    "Cloudflare browser vault session replicaKeyEnvelope",
  );

  assertHostedBrowserVaultReplicaRefMatches(
    replicaRef,
    expected.replicaRef,
    "Cloudflare browser vault session replicaRef",
    { allowMissingReplicaParts: true },
  );

  assertMatchingString(
    encryptedReplica.keyId,
    getHostedBrowserVaultReplicaStorageKeyId(expected.replicaRef),
    "Cloudflare browser vault session encryptedReplica.keyId",
    "the requested replica storage key id",
  );
  assertMatchingString(
    encryptedReplica.scope,
    "browser-vault-replica",
    "Cloudflare browser vault session encryptedReplica.scope",
    "the browser-vault-replica storage scope",
  );
  assertMatchingString(
    replicaAad.userId,
    expected.userId,
    "Cloudflare browser vault session replicaAad.userId",
    "the requested userId",
  );
  assertMatchingString(
    replicaAad.objectKey,
    expected.replicaRef.objectKey,
    "Cloudflare browser vault session replicaAad.objectKey",
    "the requested replicaRef.objectKey",
  );
  assertMatchingString(
    replicaAad.dataVersion,
    expected.replicaRef.dataVersion,
    "Cloudflare browser vault session replicaAad.dataVersion",
    "the requested replicaRef.dataVersion",
  );
  assertMatchingString(
    replicaAad.sourceBundleHash,
    expected.replicaRef.sourceBundleHash,
    "Cloudflare browser vault session replicaAad.sourceBundleHash",
    "the requested replicaRef.sourceBundleHash",
  );
  assertMatchingString(
    replicaAad.runtimeRootKeyId,
    requireHostedBrowserVaultReplicaRuntimeRootKeyId(expected.replicaRef),
    "Cloudflare browser vault session replicaAad.runtimeRootKeyId",
    "the requested replicaRef.runtimeRootKeyId",
  );
  if (expected.replicaRef.dataKeyEnvelope) {
    assertMatchingString(
      replicaAad.dataKeyId ?? "",
      expected.replicaRef.dataKeyEnvelope.dataKeyId,
      "Cloudflare browser vault session replicaAad.dataKeyId",
      "the requested replicaRef.dataKeyEnvelope.dataKeyId",
    );
    assertMatchingString(
      replicaAad.dataKeyRootKeyId ?? "",
      expected.replicaRef.dataKeyEnvelope.rootKeyId,
      "Cloudflare browser vault session replicaAad.dataKeyRootKeyId",
      "the requested replicaRef.dataKeyEnvelope.rootKeyId",
    );
  }
  assertMatchingString(
    replicaKeyEnvelope.userId,
    expected.userId,
    "Cloudflare browser vault session replicaKeyEnvelope.userId",
    "the requested userId",
  );
  assertMatchingString(
    replicaKeyEnvelope.keyId,
    getHostedBrowserVaultReplicaStorageKeyId(expected.replicaRef),
    "Cloudflare browser vault session replicaKeyEnvelope.keyId",
    "the requested replica storage key id",
  );

  if (replicaKeyEnvelope.recipients.length === 0) {
    throw new ContractValidationError("Cloudflare browser vault session replicaKeyEnvelope.recipients must not be empty.");
  }

  for (const [index, recipient] of replicaKeyEnvelope.recipients.entries()) {
    assertMatchingString(
      recipient.keyId,
      getHostedBrowserVaultReplicaStorageKeyId(expected.replicaRef),
      `Cloudflare browser vault session replicaKeyEnvelope.recipients[${index}].keyId`,
      "the requested replica storage key id",
    );
  }

  return {
    encryptedReplica,
    replicaAad,
    replicaKeyEnvelope,
    // An older Worker parser legitimately omits additive shard metadata from
    // its legacy fallback response. The authenticated request ref remains the
    // canonical logical identity after every legacy field is matched above.
    replicaRef: expected.replicaRef,
    state,
  };
}

function isCloudflareHostedControlCompleteBrowserVaultExportSession(
  session: CloudflareHostedControlBrowserVaultShardedSession,
): session is CloudflareHostedControlBrowserVaultExportShardedSession {
  return session.metricBuckets !== undefined
    && session.shards !== undefined
    && HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_IDS.every(
      (bucketId) => session.metricBuckets?.[bucketId] !== undefined,
    )
    && HOSTED_BROWSER_VAULT_REPLICA_SHARD_KINDS.every(
      (shard) => session.shards?.[shard] !== undefined,
    );
}

function parseCloudflareHostedControlBrowserVaultShards(
  value: unknown,
  expected: {
    replicaRef: HostedBrowserVaultReplicaRef;
    requestedShards: readonly CloudflareHostedControlBrowserVaultShardKind[];
    userId: string;
  },
): CloudflareHostedControlBrowserVaultShardedSession["shards"] {
  const record = requireRecord(value, "Cloudflare browser vault session shards");
  const requested = new Set(expected.requestedShards);
  const returnedKinds = Object.keys(record);
  if (
    returnedKinds.length !== requested.size
    || returnedKinds.some((kind) => !requested.has(
      requireCloudflareHostedControlBrowserVaultShardKind(
        kind,
        "Cloudflare browser vault session shard kind",
      ),
    ))
  ) {
    throw new ContractValidationError(
      "Cloudflare browser vault session shards must match requestedShards exactly.",
    );
  }

  const shards: CloudflareHostedControlBrowserVaultShardedSession["shards"] = {};
  for (const shard of expected.requestedShards) {
    const label = `Cloudflare browser vault session shards.${shard}`;
    const entry = requireRecord(record[shard], label);
    const encryptedShard = parseHostedCipherEnvelope(
      entry.encryptedShard,
      `${label}.encryptedShard`,
    );
    const shardAad = parseCloudflareHostedControlBrowserVaultShardAad(
      entry.shardAad,
      `${label}.shardAad`,
      shard,
    );
    const expectedShardRef = readHostedBrowserVaultShardRef(
      expected.replicaRef,
      shard,
    );
    const expectedShardSet = expected.replicaRef.shards;
    if (!expectedShardRef || !expectedShardSet) {
      throw new TypeError(
        `Cloudflare browser vault session requested replicaRef is missing shards.${shard}.`,
      );
    }

    assertMatchingString(
      encryptedShard.keyId,
      getHostedBrowserVaultReplicaStorageKeyId(expected.replicaRef),
      `${label}.encryptedShard.keyId`,
      "the requested replica storage key id",
    );
    assertMatchingString(
      encryptedShard.scope,
      "browser-vault-replica",
      `${label}.encryptedShard.scope`,
      "the browser-vault-replica storage scope",
    );
    assertMatchingString(
      shardAad.userId,
      expected.userId,
      `${label}.shardAad.userId`,
      "the requested userId",
    );
    assertMatchingString(
      shardAad.dataVersion,
      expected.replicaRef.dataVersion,
      `${label}.shardAad.dataVersion`,
      "the requested replicaRef.dataVersion",
    );
    assertMatchingString(
      shardAad.sourceBundleHash,
      expected.replicaRef.sourceBundleHash,
      `${label}.shardAad.sourceBundleHash`,
      "the requested replicaRef.sourceBundleHash",
    );
    assertMatchingString(
      shardAad.runtimeRootKeyId,
      requireHostedBrowserVaultReplicaRuntimeRootKeyId(expected.replicaRef),
      `${label}.shardAad.runtimeRootKeyId`,
      "the requested replicaRef.runtimeRootKeyId",
    );
    assertMatchingString(
      shardAad.generatedAt,
      expected.replicaRef.generatedAt,
      `${label}.shardAad.generatedAt`,
      "the requested replicaRef.generatedAt",
    );
    assertMatchingOptionalNumber(
      shardAad.generation,
      expected.replicaRef.generation,
      `${label}.shardAad.generation`,
      "the requested replicaRef.generation",
    );
    assertMatchingString(
      shardAad.objectKey,
      expectedShardRef.objectKey,
      `${label}.shardAad.objectKey`,
      `the requested replicaRef.shards.${shard}.objectKey`,
    );
    assertMatchingNumber(
      shardAad.byteLength,
      expectedShardRef.byteLength,
      `${label}.shardAad.byteLength`,
      `the requested replicaRef.shards.${shard}.byteLength`,
    );
    assertMatchingNumber(
      shardAad.encodedByteLength,
      expectedShardRef.encodedByteLength,
      `${label}.shardAad.encodedByteLength`,
      `the requested replicaRef.shards.${shard}.encodedByteLength`,
    );
    assertMatchingString(
      shardAad.contentEncoding,
      expectedShardRef.contentEncoding,
      `${label}.shardAad.contentEncoding`,
      `the requested replicaRef.shards.${shard}.contentEncoding`,
    );
    assertMatchingString(
      shardAad.shardSetRefSchema,
      expectedShardSet.schema,
      `${label}.shardAad.shardSetRefSchema`,
      "the requested replicaRef.shards.schema",
    );
    if (expected.replicaRef.dataKeyEnvelope) {
      assertMatchingString(
        shardAad.dataKeyId ?? "",
        expected.replicaRef.dataKeyEnvelope.dataKeyId,
        `${label}.shardAad.dataKeyId`,
        "the requested replicaRef.dataKeyEnvelope.dataKeyId",
      );
      assertMatchingString(
        shardAad.dataKeyRootKeyId ?? "",
        expected.replicaRef.dataKeyEnvelope.rootKeyId,
        `${label}.shardAad.dataKeyRootKeyId`,
        "the requested replicaRef.dataKeyEnvelope.rootKeyId",
      );
    }
    shards[shard] = { encryptedShard, shardAad };
  }
  return shards;
}

function parseCloudflareHostedControlBrowserVaultShardAad(
  value: unknown,
  label: string,
  expectedShard: CloudflareHostedControlBrowserVaultShardKind,
): CloudflareHostedControlBrowserVaultShardAad {
  const record = requireRecord(value, label);
  const base = parseCloudflareHostedControlBrowserVaultReplicaAad(record, label);
  const shard = requireCloudflareHostedControlBrowserVaultShardKind(
    record.shard,
    `${label}.shard`,
  );
  if (shard !== expectedShard) {
    throw new ContractValidationError(`${label}.shard must match its response key.`);
  }
  const shardSchema = requireCloudflareHostedControlBrowserVaultShardSchema(
    record.shardSchema,
    `${label}.shardSchema`,
    shard,
  );
  const encoded = parseCloudflareHostedControlBrowserVaultEncodedAadFields(
    record,
    label,
  );
  const generatedAt = requireString(record.generatedAt, `${label}.generatedAt`);
  const generation = record.generation === undefined
    ? undefined
    : requirePositiveSafeInteger(record.generation, `${label}.generation`);
  const shardSetRefSchema = requireString(
    record.shardSetRefSchema,
    `${label}.shardSetRefSchema`,
  );
  if (shardSetRefSchema !== HOSTED_BROWSER_VAULT_REPLICA_SHARD_SET_REF_SCHEMA) {
    throw new ContractValidationError(
      `${label}.shardSetRefSchema must be ${HOSTED_BROWSER_VAULT_REPLICA_SHARD_SET_REF_SCHEMA}.`,
    );
  }
  return {
    ...base,
    ...encoded,
    generatedAt,
    ...(generation === undefined ? {} : { generation }),
    shard,
    shardSchema,
    shardSetRefSchema,
  };
}

function parseCloudflareHostedControlBrowserVaultMetricBuckets(
  value: unknown,
  expected: {
    replicaRef: HostedBrowserVaultReplicaRef;
    requestedMetricBuckets: readonly CloudflareHostedControlBrowserVaultMetricBucketId[];
    userId: string;
  },
): NonNullable<CloudflareHostedControlBrowserVaultShardedSession["metricBuckets"]> {
  const record = requireRecord(value, "Cloudflare browser vault session metricBuckets");
  const requested = new Set(expected.requestedMetricBuckets);
  const returnedIds = Object.keys(record);
  if (
    returnedIds.length !== requested.size
    || returnedIds.some((bucketId) => !requested.has(
      requireCloudflareHostedControlBrowserVaultMetricBucketId(
        bucketId,
        "Cloudflare browser vault session metric bucket id",
      ),
    ))
  ) {
    throw new ContractValidationError(
      "Cloudflare browser vault session metricBuckets must match requestedMetricBuckets exactly.",
    );
  }

  const metricBuckets: NonNullable<
    CloudflareHostedControlBrowserVaultShardedSession["metricBuckets"]
  > = {};
  for (const bucketId of expected.requestedMetricBuckets) {
    const label = `Cloudflare browser vault session metricBuckets.${bucketId}`;
    const entry = requireRecord(record[bucketId], label);
    const encryptedMetricBucket = parseHostedCipherEnvelope(
      entry.encryptedMetricBucket,
      `${label}.encryptedMetricBucket`,
    );
    const metricBucketAad = parseCloudflareHostedControlBrowserVaultMetricBucketAad(
      entry.metricBucketAad,
      `${label}.metricBucketAad`,
      bucketId,
    );
    const expectedBucketRef = readHostedBrowserVaultMetricBucketRef(
      expected.replicaRef,
      bucketId,
    );
    if (!expectedBucketRef || !expected.replicaRef.metricBuckets) {
      throw new TypeError(
        `Cloudflare browser vault session requested replicaRef is missing metricBuckets.buckets.${bucketId}.`,
      );
    }

    assertMatchingString(
      encryptedMetricBucket.keyId,
      getHostedBrowserVaultReplicaStorageKeyId(expected.replicaRef),
      `${label}.encryptedMetricBucket.keyId`,
      "the requested replica storage key id",
    );
    assertMatchingString(
      encryptedMetricBucket.scope,
      "browser-vault-replica",
      `${label}.encryptedMetricBucket.scope`,
      "the browser-vault-replica storage scope",
    );
    assertCloudflareHostedControlBrowserVaultChildAadMatches(metricBucketAad, {
      childLabel: `the requested replicaRef.metricBuckets.buckets.${bucketId}`,
      childRef: expectedBucketRef,
      label: `${label}.metricBucketAad`,
      replicaRef: expected.replicaRef,
      userId: expected.userId,
    });
    assertMatchingString(
      metricBucketAad.metricBucketSetRefSchema,
      expected.replicaRef.metricBuckets.schema,
      `${label}.metricBucketAad.metricBucketSetRefSchema`,
      "the requested replicaRef.metricBuckets.schema",
    );
    assertMatchingNumber(
      metricBucketAad.metricBucketCount,
      expected.replicaRef.metricBuckets.bucketCount,
      `${label}.metricBucketAad.metricBucketCount`,
      "the requested replicaRef.metricBuckets.bucketCount",
    );
    metricBuckets[bucketId] = { encryptedMetricBucket, metricBucketAad };
  }
  return metricBuckets;
}

function parseCloudflareHostedControlBrowserVaultMetricBucketAad(
  value: unknown,
  label: string,
  expectedBucketId: CloudflareHostedControlBrowserVaultMetricBucketId,
): CloudflareHostedControlBrowserVaultMetricBucketAad {
  const record = requireRecord(value, label);
  const base = parseCloudflareHostedControlBrowserVaultReplicaAad(record, label);
  const encoded = parseCloudflareHostedControlBrowserVaultEncodedAadFields(
    record,
    label,
  );
  const generatedAt = requireString(record.generatedAt, `${label}.generatedAt`);
  const generation = record.generation === undefined
    ? undefined
    : requirePositiveSafeInteger(record.generation, `${label}.generation`);
  const metricBucketId = requireCloudflareHostedControlBrowserVaultMetricBucketId(
    record.metricBucketId,
    `${label}.metricBucketId`,
  );
  if (metricBucketId !== expectedBucketId) {
    throw new ContractValidationError(`${label}.metricBucketId must match its response key.`);
  }
  const metricBucketCount = requirePositiveSafeInteger(
    record.metricBucketCount,
    `${label}.metricBucketCount`,
  );
  if (metricBucketCount !== HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_COUNT) {
    throw new ContractValidationError(
      `${label}.metricBucketCount must be ${HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_COUNT}.`,
    );
  }
  const metricBucketSchema = requireString(
    record.metricBucketSchema,
    `${label}.metricBucketSchema`,
  );
  if (metricBucketSchema !== "murph.browser-vault-replica.metric-bucket.v1") {
    throw new ContractValidationError(
      `${label}.metricBucketSchema must be murph.browser-vault-replica.metric-bucket.v1.`,
    );
  }
  const metricBucketSetRefSchema = requireString(
    record.metricBucketSetRefSchema,
    `${label}.metricBucketSetRefSchema`,
  );
  if (
    metricBucketSetRefSchema
    !== HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_SET_REF_SCHEMA
  ) {
    throw new ContractValidationError(
      `${label}.metricBucketSetRefSchema must be ${HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_SET_REF_SCHEMA}.`,
    );
  }
  return {
    ...base,
    ...encoded,
    generatedAt,
    ...(generation === undefined ? {} : { generation }),
    metricBucketCount,
    metricBucketId,
    metricBucketSchema,
    metricBucketSetRefSchema,
  };
}

function parseCloudflareHostedControlBrowserVaultEncodedAadFields(
  record: Record<string, unknown>,
  label: string,
): Pick<
  CloudflareHostedControlBrowserVaultShardAad,
  "byteLength" | "contentEncoding" | "encodedByteLength"
> {
  const byteLength = requirePositiveSafeInteger(record.byteLength, `${label}.byteLength`);
  const encodedByteLength = requirePositiveSafeInteger(
    record.encodedByteLength,
    `${label}.encodedByteLength`,
  );
  const contentEncoding = requireString(record.contentEncoding, `${label}.contentEncoding`);
  if (contentEncoding !== "gzip" && contentEncoding !== "identity") {
    throw new ContractValidationError(`${label}.contentEncoding must be gzip or identity.`);
  }
  if (
    (contentEncoding === "identity" && encodedByteLength !== byteLength)
    || (contentEncoding === "gzip" && encodedByteLength >= byteLength)
  ) {
    throw new ContractValidationError(`${label} encoding lengths are invalid.`);
  }
  return { byteLength, contentEncoding, encodedByteLength };
}

function assertCloudflareHostedControlBrowserVaultChildAadMatches(
  aad: CloudflareHostedControlBrowserVaultMetricBucketAad,
  expected: {
    childLabel: string;
    childRef: HostedBrowserVaultReplicaMetricBucketRef;
    label: string;
    replicaRef: HostedBrowserVaultReplicaRef;
    userId: string;
  },
): void {
  assertMatchingString(
    aad.userId,
    expected.userId,
    `${expected.label}.userId`,
    "the requested userId",
  );
  assertMatchingString(
    aad.dataVersion,
    expected.replicaRef.dataVersion,
    `${expected.label}.dataVersion`,
    "the requested replicaRef.dataVersion",
  );
  assertMatchingString(
    aad.sourceBundleHash,
    expected.replicaRef.sourceBundleHash,
    `${expected.label}.sourceBundleHash`,
    "the requested replicaRef.sourceBundleHash",
  );
  assertMatchingString(
    aad.runtimeRootKeyId,
    requireHostedBrowserVaultReplicaRuntimeRootKeyId(expected.replicaRef),
    `${expected.label}.runtimeRootKeyId`,
    "the requested replicaRef.runtimeRootKeyId",
  );
  assertMatchingString(
    aad.generatedAt,
    expected.replicaRef.generatedAt,
    `${expected.label}.generatedAt`,
    "the requested replicaRef.generatedAt",
  );
  assertMatchingOptionalNumber(
    aad.generation,
    expected.replicaRef.generation,
    `${expected.label}.generation`,
    "the requested replicaRef.generation",
  );
  assertMatchingString(
    aad.objectKey,
    expected.childRef.objectKey,
    `${expected.label}.objectKey`,
    `${expected.childLabel}.objectKey`,
  );
  assertMatchingNumber(
    aad.byteLength,
    expected.childRef.byteLength,
    `${expected.label}.byteLength`,
    `${expected.childLabel}.byteLength`,
  );
  assertMatchingNumber(
    aad.encodedByteLength,
    expected.childRef.encodedByteLength,
    `${expected.label}.encodedByteLength`,
    `${expected.childLabel}.encodedByteLength`,
  );
  assertMatchingString(
    aad.contentEncoding,
    expected.childRef.contentEncoding,
    `${expected.label}.contentEncoding`,
    `${expected.childLabel}.contentEncoding`,
  );
  if (expected.replicaRef.dataKeyEnvelope) {
    assertMatchingString(
      aad.dataKeyId ?? "",
      expected.replicaRef.dataKeyEnvelope.dataKeyId,
      `${expected.label}.dataKeyId`,
      "the requested replicaRef.dataKeyEnvelope.dataKeyId",
    );
    assertMatchingString(
      aad.dataKeyRootKeyId ?? "",
      expected.replicaRef.dataKeyEnvelope.rootKeyId,
      `${expected.label}.dataKeyRootKeyId`,
      "the requested replicaRef.dataKeyEnvelope.rootKeyId",
    );
  }
}

function parseCloudflareHostedControlBrowserVaultReplicaKeyEnvelope(
  value: unknown,
  expected: { replicaRef: HostedBrowserVaultReplicaRef; userId: string },
): HostedBrowserSessionKeyEnvelope {
  const envelope = parseHostedBrowserSessionKeyEnvelope(
    value,
    "Cloudflare browser vault session replicaKeyEnvelope",
  );
  assertMatchingString(
    envelope.userId,
    expected.userId,
    "Cloudflare browser vault session replicaKeyEnvelope.userId",
    "the requested userId",
  );
  assertMatchingString(
    envelope.keyId,
    getHostedBrowserVaultReplicaStorageKeyId(expected.replicaRef),
    "Cloudflare browser vault session replicaKeyEnvelope.keyId",
    "the requested replica storage key id",
  );
  if (envelope.recipients.length === 0) {
    throw new ContractValidationError(
      "Cloudflare browser vault session replicaKeyEnvelope.recipients must not be empty.",
    );
  }
  for (const [index, recipient] of envelope.recipients.entries()) {
    assertMatchingString(
      recipient.keyId,
      getHostedBrowserVaultReplicaStorageKeyId(expected.replicaRef),
      `Cloudflare browser vault session replicaKeyEnvelope.recipients[${index}].keyId`,
      "the requested replica storage key id",
    );
  }
  return envelope;
}

function parseCloudflareHostedControlBrowserVaultReplicaAad(
  value: unknown,
  label: string,
): CloudflareHostedControlBrowserVaultReplicaAad {
  const record = requireRecord(value, label);
  const purpose = requireString(record.purpose, `${label}.purpose`);
  const schema = requireString(record.schema, `${label}.schema`);

  if (purpose !== "browser-vault-replica") {
    throw new ContractValidationError(`${label}.purpose must be browser-vault-replica.`);
  }
  if (schema !== "murph.browser-vault-replica") {
    throw new ContractValidationError(`${label}.schema must be murph.browser-vault-replica.`);
  }

  return {
    ...(record.dataKeyId === undefined
      ? {}
      : { dataKeyId: requireString(record.dataKeyId, `${label}.dataKeyId`) }),
    ...(record.dataKeyRootKeyId === undefined
      ? {}
      : {
          dataKeyRootKeyId: requireString(
            record.dataKeyRootKeyId,
            `${label}.dataKeyRootKeyId`,
          ),
        }),
    dataVersion: requireString(record.dataVersion, `${label}.dataVersion`),
    objectKey: requireString(record.objectKey, `${label}.objectKey`),
    purpose,
    runtimeRootKeyId: requireString(record.runtimeRootKeyId, `${label}.runtimeRootKeyId`),
    schema,
    sourceBundleHash: requireString(record.sourceBundleHash, `${label}.sourceBundleHash`),
    userId: requireString(record.userId, `${label}.userId`),
  };
}

function parseCloudflareHostedControlUserDataDeletionResult(
  value: unknown,
  expectedUserId: string,
): CloudflareHostedControlUserDataDeletionResult {
  const record = requireRecord(value, "Cloudflare user-data deletion result");

  if (record.ok !== true) {
    throw new ContractValidationError("Cloudflare user-data deletion result ok must be true.");
  }

  const userId = requireString(record.userId, "Cloudflare user-data deletion result userId");
  assertMatchingString(
    userId,
    expectedUserId,
    "Cloudflare user-data deletion result userId",
    "the requested userId",
  );

  const durableObject = requireRecord(
    record.durableObject,
    "Cloudflare user-data deletion result durableObject",
  );
  const r2 = requireRecord(record.r2, "Cloudflare user-data deletion result r2");
  const userScopedSkipReason = r2.userScopedSkipReason;

  return {
    ...(record.stateOwner === "postgres" ? { stateOwner: "postgres" as const,
      runtimeStateCleared: requireBoolean(record.runtimeStateCleared, "Runtime state cleared") } : {}),
    deletedAt: requireString(record.deletedAt, "Cloudflare user-data deletion result deletedAt"),
    durableObject: {
      alarmCleared: requireBoolean(
        durableObject.alarmCleared,
        "Cloudflare user-data deletion result durableObject.alarmCleared",
      ),
      deleteAllCompleted: requireBoolean(
        durableObject.deleteAllCompleted,
        "Cloudflare user-data deletion result durableObject.deleteAllCompleted",
      ),
      stateDeleted: requireBoolean(
        durableObject.stateDeleted,
        "Cloudflare user-data deletion result durableObject.stateDeleted",
      ),
    },
    ok: true,
    r2: {
      deletedObjectCount: requireNonNegativeInteger(
        r2.deletedObjectCount,
        "Cloudflare user-data deletion result r2.deletedObjectCount",
      ),
      skippedUserScopedPrefixes: requireBoolean(
        r2.skippedUserScopedPrefixes,
        "Cloudflare user-data deletion result r2.skippedUserScopedPrefixes",
      ),
      supported: requireBoolean(r2.supported, "Cloudflare user-data deletion result r2.supported"),
      userScopedSkipReason: typeof userScopedSkipReason === "string" && userScopedSkipReason.length > 0
        ? userScopedSkipReason
        : null,
    },
    userId,
  };
}

function parseCloudflareHostedControlRuntimeHealthDataConsentResult(
  value: unknown,
  expectedUserId: string,
): CloudflareHostedControlRuntimeHealthDataConsentResult {
  const record = requireRecord(
    value,
    "Cloudflare runtime health-data consent result",
  );
  const userId = requireString(
    record.userId,
    "Cloudflare runtime health-data consent result userId",
  );
  assertMatchingString(
    userId,
    expectedUserId,
    "Cloudflare runtime health-data consent result userId",
    "the requested userId",
  );
  const rawConsentState = requireString(
    record.consentState,
    "Cloudflare runtime health-data consent result consentState",
  );
  if (
    rawConsentState !== "granted"
    && rawConsentState !== "revoked"
    && rawConsentState !== "missing"
  ) {
    throw new ContractValidationError(
      "Cloudflare runtime health-data consent result consentState is invalid.",
    );
  }
  const processingAllowed = requireBoolean(
    record.processingAllowed,
    "Cloudflare runtime health-data consent result processingAllowed",
  );
  if (processingAllowed !== (rawConsentState !== "revoked")) {
    throw new ContractValidationError(
      "Cloudflare runtime health-data consent result processingAllowed did not match consentState.",
    );
  }

  return {
    activeInvocationPreempted: requireBoolean(
      record.activeInvocationPreempted,
      "Cloudflare runtime health-data consent result activeInvocationPreempted",
    ),
    consentState: rawConsentState,
    processingAllowed,
    runnerContainerDestroyAttempted: requireBoolean(
      record.runnerContainerDestroyAttempted,
      "Cloudflare runtime health-data consent result runnerContainerDestroyAttempted",
    ),
    runnerContainerDestroyOk: requireBoolean(
      record.runnerContainerDestroyOk,
      "Cloudflare runtime health-data consent result runnerContainerDestroyOk",
    ),
    userId,
  };
}

function parseHostedRunnerStatusForExpectedUser(
  value: unknown,
  expectedUserId: string,
): HostedRunnerStatusResponse {
  const status = parseHostedRunnerStatusResponse(value);

  assertMatchingString(
    status.userId,
    expectedUserId,
    "Hosted runner status userId",
    "the requested userId",
  );

  if (status.workspace) {
    assertMatchingString(
      status.workspace.userId,
      expectedUserId,
      "Hosted runner status workspace.userId",
      "the requested userId",
    );
  }

  return status;
}

function parseCloudflareHostedControlRuntimeEnsureProcessingResponse(
  value: unknown,
): CloudflareHostedControlRuntimeEnsureProcessingResponse {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record.accepted === true) {
      return { accepted: true };
    }
  }

  return parseHostedRuntimeEnsureProcessingResponse(value);
}

function readCloudflareHostedControlRuntimeEnsureProcessingTimingResult(
  response: CloudflareHostedControlRuntimeEnsureProcessingResponse,
): CloudflareHostedControlRuntimeEnsureProcessingTimingResult {
  if (!("kind" in response)) {
    return { directEnsureResultKind: "legacy_accepted" };
  }
  if (response.kind === "retry_later") {
    return { directEnsureResultKind: response.kind };
  }
  return {
    directEnsureAction: response.action,
    directEnsureResultKind: response.kind,
    directEnsureRuntimeAttemptId: response.runtimeAttemptId,
  };
}

function parseCloudflareHostedControlTelegramUsageLimitNoticeResponse(
  value: unknown,
): CloudflareHostedControlTelegramUsageLimitNoticeResponse {
  const record = requireRecord(value, "Cloudflare Telegram usage-limit notice response");
  const status = requireString(
    record.status,
    "Cloudflare Telegram usage-limit notice response status",
  );

  if (status === "failed") {
    return {
      failureCode: requireString(
        record.failureCode,
        "Cloudflare Telegram usage-limit notice response failureCode",
      ),
      ...readOptionalPositiveIntegerField(
        record.retryAfterSeconds,
        "retryAfterSeconds",
      ),
      retryable: requireBoolean(
        record.retryable,
        "Cloudflare Telegram usage-limit notice response retryable",
      ),
      status,
    };
  }

  if (status !== "sent") {
    throw new ContractValidationError(
      "Cloudflare Telegram usage-limit notice response status must be sent or failed.",
    );
  }

  return { status };
}

function readOptionalPositiveIntegerField<Key extends string>(
  value: unknown,
  key: Key,
): { [K in Key]?: number } {
  if (value === undefined || value === null) {
    return {};
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ContractValidationError(
      `Cloudflare Telegram usage-limit notice response ${key} must be a positive integer.`,
    );
  }
  return { [key]: value } as { [K in Key]?: number };
}

function assertHostedBrowserVaultReplicaRefMatches(
  actual: HostedBrowserVaultReplicaRef,
  expected: HostedBrowserVaultReplicaRef,
  label: string,
  options: { allowMissingReplicaParts?: boolean } = {},
): void {
  assertMatchingNumber(
    actual.byteLength,
    expected.byteLength,
    `${label}.byteLength`,
    "the requested replicaRef.byteLength",
  );
  assertMatchingString(
    actual.dataVersion,
    expected.dataVersion,
    `${label}.dataVersion`,
    "the requested replicaRef.dataVersion",
  );
  assertMatchingString(
    actual.generatedAt,
    expected.generatedAt,
    `${label}.generatedAt`,
    "the requested replicaRef.generatedAt",
  );
  assertMatchingOptionalNumber(
    actual.generation,
    expected.generation,
    `${label}.generation`,
    "the requested replicaRef.generation",
  );
  assertMatchingString(
    actual.keyId,
    expected.keyId,
    `${label}.keyId`,
    "the requested replicaRef.keyId",
  );
  assertMatchingString(
    actual.objectKey,
    expected.objectKey,
    `${label}.objectKey`,
    "the requested replicaRef.objectKey",
  );
  assertMatchingString(
    actual.sourceBundleHash,
    expected.sourceBundleHash,
    `${label}.sourceBundleHash`,
    "the requested replicaRef.sourceBundleHash",
  );
  assertMatchingOptionalString(
    actual.runtimeRootKeyId,
    expected.runtimeRootKeyId,
    `${label}.runtimeRootKeyId`,
    "the requested replicaRef.runtimeRootKeyId",
  );
  assertMatchingOptionalJson(
    actual.dataKeyEnvelope,
    expected.dataKeyEnvelope,
    `${label}.dataKeyEnvelope`,
    "the requested replicaRef.dataKeyEnvelope",
  );
  if (!(options.allowMissingReplicaParts && actual.shards === undefined)) {
    assertMatchingOptionalJson(
      actual.shards,
      expected.shards,
      `${label}.shards`,
      "the requested replicaRef.shards",
    );
  }
  if (!(options.allowMissingReplicaParts && actual.metricBuckets === undefined)) {
    assertMatchingOptionalJson(
      actual.metricBuckets,
      expected.metricBuckets,
      `${label}.metricBuckets`,
      "the requested replicaRef.metricBuckets",
    );
  }
}

function parseCloudflareHostedControlBrowserVaultRequestedMetricBuckets(
  value: unknown,
  label: string,
): CloudflareHostedControlBrowserVaultMetricBucketId[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ContractValidationError(`${label} must be a non-empty array.`);
  }
  const bucketIds = value.map((entry, index) =>
    requireCloudflareHostedControlBrowserVaultMetricBucketId(
      entry,
      `${label}[${index}]`,
    ));
  if (new Set(bucketIds).size !== bucketIds.length) {
    throw new ContractValidationError(`${label} must not contain duplicates.`);
  }
  if (bucketIds.length === HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_COUNT) {
    throw new ContractValidationError(
      `${label} must not request all ${HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_COUNT} buckets from the interactive session route.`,
    );
  }
  return bucketIds;
}

function requireCloudflareHostedControlBrowserVaultMetricBucketId(
  value: unknown,
  label: string,
): CloudflareHostedControlBrowserVaultMetricBucketId {
  const bucketId = requireString(value, label);
  if (!(HOSTED_BROWSER_VAULT_REPLICA_METRIC_BUCKET_IDS as readonly string[]).includes(bucketId)) {
    throw new ContractValidationError(`${label} must be a browser vault metric bucket id from 00 through 1f.`);
  }
  return bucketId as CloudflareHostedControlBrowserVaultMetricBucketId;
}

function parseCloudflareHostedControlBrowserVaultRequestedShards(
  value: unknown,
  label: string,
): CloudflareHostedControlBrowserVaultShardKind[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ContractValidationError(`${label} must be a non-empty array.`);
  }
  const shards = value.map((entry, index) =>
    requireCloudflareHostedControlBrowserVaultShardKind(
      entry,
      `${label}[${index}]`,
    ));
  if (new Set(shards).size !== shards.length) {
    throw new ContractValidationError(`${label} must not contain duplicates.`);
  }
  return shards;
}

function requireCloudflareHostedControlBrowserVaultShardKind(
  value: unknown,
  label: string,
): CloudflareHostedControlBrowserVaultShardKind {
  const shard = requireString(value, label);
  if (!(HOSTED_BROWSER_VAULT_REPLICA_SHARD_KINDS as readonly string[]).includes(shard)) {
    throw new ContractValidationError(`${label} must be core, labs, or metricsIndex.`);
  }
  return shard as CloudflareHostedControlBrowserVaultShardKind;
}

function requireCloudflareHostedControlBrowserVaultShardSchema(
  value: unknown,
  label: string,
  shard: CloudflareHostedControlBrowserVaultShardKind,
): CloudflareHostedControlBrowserVaultShardSchema {
  const schema = requireString(value, label);
  const expected: CloudflareHostedControlBrowserVaultShardSchema = shard === "metricsIndex"
    ? "murph.browser-vault-replica.metrics-index.v1"
    : `murph.browser-vault-replica.${shard}.v1`;
  if (schema !== expected) {
    throw new ContractValidationError(`${label} must be ${expected}.`);
  }
  return schema as CloudflareHostedControlBrowserVaultShardSchema;
}

function readHostedBrowserVaultShardRef(
  replicaRef: HostedBrowserVaultReplicaRef,
  shard: CloudflareHostedControlBrowserVaultShardKind,
): HostedBrowserVaultReplicaShardRef | null {
  return replicaRef.shards?.[shard] ?? null;
}

function readHostedBrowserVaultMetricBucketRef(
  replicaRef: HostedBrowserVaultReplicaRef,
  bucketId: CloudflareHostedControlBrowserVaultMetricBucketId,
): HostedBrowserVaultReplicaMetricBucketRef | null {
  return replicaRef.metricBuckets?.buckets[bucketId] ?? null;
}

function assertMatchingNumber(
  actual: number,
  expected: number,
  label: string,
  expectedLabel: string,
): void {
  if (actual !== expected) {
    throw new ContractValidationError(`${label} must match ${expectedLabel}.`);
  }
}

function assertMatchingString(
  actual: string,
  expected: string,
  label: string,
  expectedLabel: string,
): void {
  if (actual !== expected) {
    throw new ContractValidationError(`${label} must match ${expectedLabel}.`);
  }
}

function assertMatchingOptionalNumber(
  actual: number | null | undefined,
  expected: number | null | undefined,
  label: string,
  expectedLabel: string,
): void {
  if ((actual ?? null) !== (expected ?? null)) {
    throw new ContractValidationError(`${label} must match ${expectedLabel}.`);
  }
}

function assertMatchingOptionalString(
  actual: string | null | undefined,
  expected: string | null | undefined,
  label: string,
  expectedLabel: string,
): void {
  if ((actual ?? null) !== (expected ?? null)) {
    throw new ContractValidationError(`${label} must match ${expectedLabel}.`);
  }
}

function assertMatchingOptionalJson(
  actual: unknown,
  expected: unknown,
  label: string,
  expectedLabel: string,
): void {
  if (canonicalJson(actual ?? null) !== canonicalJson(expected ?? null)) {
    throw new ContractValidationError(`${label} must match ${expectedLabel}.`);
  }
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJson);
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, sortJson(entry)]),
    );
  }

  return value;
}

function getHostedBrowserVaultReplicaStorageKeyId(
  replicaRef: HostedBrowserVaultReplicaRef,
): string {
  return replicaRef.dataKeyEnvelope?.dataKeyId ?? replicaRef.keyId;
}

function requireHostedBrowserVaultReplicaRuntimeRootKeyId(
  replicaRef: HostedBrowserVaultReplicaRef,
): string {
  if (!replicaRef.runtimeRootKeyId) {
    throw new ContractValidationError("Cloudflare browser vault session requested replicaRef.runtimeRootKeyId is required.");
  }
  return replicaRef.runtimeRootKeyId;
}

function requireHostedExecutionBaseUrl(
  value: string,
  options: Pick<CloudflareHostedControlClientOptions, "allowHttpHosts" | "allowHttpLocalhost">,
): string {
  const normalized = normalizeHostedExecutionBaseUrl(value, options);

  if (!normalized) {
    throw new TypeError("Hosted execution baseUrl must be configured.");
  }

  return normalized;
}

function createHostedExecutionBearerAuthorizationHeaderProvider(
  getBearerToken: (() => Promise<string>) | undefined,
): () => Promise<string> {
  if (!getBearerToken) {
    throw new TypeError("Hosted execution getBearerToken must be configured.");
  }

  return async () => {
    const rawToken = (await getBearerToken()).trim();
    const token = rawToken.startsWith("Bearer ")
      ? rawToken.slice("Bearer ".length).trim()
      : rawToken;

    if (!token) {
      throw new TypeError("Hosted execution bearer token must be configured.");
    }

    return `Bearer ${token}`;
  };
}

async function requestHostedExecutionAuthorizedJson<TResponse>(input: {
  baseUrl: string;
  boundUserId?: string;
  fetchImpl: typeof fetch;
  getAuthorizationHeader: () => Promise<string>;
  label: string;
  onRuntimeEnsureProcessingTiming?: (
    timing: CloudflareHostedControlRuntimeEnsureProcessingTiming,
  ) => void;
  onRequestAttempted?: () => Promise<void> | void;
  runtimeEnsureProcessingOrchestrationAttemptId?: string;
  parse: (value: unknown) => TResponse;
  readRuntimeEnsureProcessingTimingResult?: (
    response: TResponse,
  ) => CloudflareHostedControlRuntimeEnsureProcessingTimingResult;
  path: string;
  request: {
    body?: BodyInit;
    headers?: HeadersInit;
    method: "DELETE" | "GET" | "POST";
    search?: string | null;
  };
  signal?: AbortSignal;
  timeoutMs: number | undefined;
}): Promise<TResponse> {
  const url = new URL(input.path.replace(/^\/+/, ""), `${input.baseUrl}/`);

  if (input.request.search) {
    url.search = input.request.search;
  }

  const headers = new Headers(input.request.headers);
  const tokenAcquireStartedAtEpochMs = input.onRuntimeEnsureProcessingTiming
    ? Date.now()
    : null;
  headers.set(
    "authorization",
    await waitForHostedExecutionRequest(
      input.getAuthorizationHeader(),
      input.signal,
    ),
  );
  const tokenAcquiredAtEpochMs = tokenAcquireStartedAtEpochMs === null
    ? null
    : Date.now();

  if (input.boundUserId !== undefined) {
    headers.set(
      HOSTED_EXECUTION_USER_ID_HEADER,
      requireCloudflareHostedControlUserId(input.boundUserId),
    );
  }

  const directEnsureRequestStartedAtEpochMs = tokenAcquireStartedAtEpochMs === null
    ? null
    : Date.now();
  if (
    tokenAcquireStartedAtEpochMs !== null
    && tokenAcquiredAtEpochMs !== null
    && directEnsureRequestStartedAtEpochMs !== null
  ) {
    headers.set(
      HOSTED_RUNTIME_ENSURE_PROCESSING_TOKEN_ACQUIRE_STARTED_AT_MS_HEADER,
      String(tokenAcquireStartedAtEpochMs),
    );
    headers.set(
      HOSTED_RUNTIME_ENSURE_PROCESSING_TOKEN_ACQUIRED_AT_MS_HEADER,
      String(tokenAcquiredAtEpochMs),
    );
    headers.set(
      HOSTED_RUNTIME_ENSURE_PROCESSING_DIRECT_REQUEST_STARTED_AT_MS_HEADER,
      String(directEnsureRequestStartedAtEpochMs),
    );
  }

  await input.onRequestAttempted?.();

  const requestSignal = createHostedExecutionRequestSignal({
    signal: input.signal,
    timeoutMs: input.timeoutMs,
  });
  const response = await input.fetchImpl(url.toString(), {
    ...(input.request.body === undefined ? {} : { body: input.request.body }),
    headers,
    method: input.request.method,
    redirect: "error",
    signal: requestSignal,
  });
  const directEnsureResponseReceivedAtEpochMs = directEnsureRequestStartedAtEpochMs === null
    ? null
    : Date.now();
  if (!response.ok) {
    throw new HostedExecutionHttpResponseError({
      code: await readHostedExecutionStructuredErrorCode(response),
      label: input.label,
      status: response.status,
    });
  }

  const parsed = await readHostedExecutionJsonResponse(response, input.parse);
  if (
    tokenAcquireStartedAtEpochMs !== null
    && tokenAcquiredAtEpochMs !== null
    && directEnsureRequestStartedAtEpochMs !== null
    && directEnsureResponseReceivedAtEpochMs !== null
    && input.runtimeEnsureProcessingOrchestrationAttemptId !== undefined
    && input.readRuntimeEnsureProcessingTimingResult !== undefined
  ) {
    const directEnsureAuthDurationMs = readRuntimeEnsureProcessingDurationHeader(
      response.headers,
      HOSTED_RUNTIME_ENSURE_PROCESSING_AUTH_DURATION_MS_HEADER,
    );
    const directEnsureHandlerDurationMs = readRuntimeEnsureProcessingDurationHeader(
      response.headers,
      HOSTED_RUNTIME_ENSURE_PROCESSING_HANDLER_DURATION_MS_HEADER,
    );
    try {
      input.onRuntimeEnsureProcessingTiming?.({
        directEnsureAuthDurationMs,
        directEnsureHandlerDurationMs,
        directEnsureRequestStartedAtEpochMs,
        directEnsureResponseReceivedAtEpochMs,
        orchestrationAttemptId:
          input.runtimeEnsureProcessingOrchestrationAttemptId,
        ...readRuntimeEnsureProcessingStepLatencyHeader(response.headers),
        tokenAcquiredAtEpochMs,
        tokenAcquireStartedAtEpochMs,
        ...input.readRuntimeEnsureProcessingTimingResult(parsed),
      } as CloudflareHostedControlRuntimeEnsureProcessingTiming);
    } catch {
      // Timing callbacks are diagnostics-only and must not affect control requests.
    }
  }

  return parsed;
}

async function readHostedExecutionJsonResponse<TResponse>(
  response: Response,
  parse: (value: unknown) => TResponse,
): Promise<TResponse> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new CloudflareHostedControlMalformedResponseError(error);
    }
    throw error;
  }

  try {
    return parse(body);
  } catch (error) {
    if (error instanceof ContractValidationError) {
      throw new CloudflareHostedControlMalformedResponseError(error);
    }
    throw error;
  }
}

function readRuntimeEnsureProcessingStepLatencyHeader(
  headers: Headers,
): { stepLatency?: HostedRuntimeOrchestrationLatencyDiagnostics } {
  const value = headers.get(HOSTED_RUNTIME_ORCHESTRATION_LATENCY_DIAGNOSTICS_HEADER);
  try {
    const stepLatency = value === null ? null : sanitizeHostedRuntimeOrchestrationLatencyDiagnostics(JSON.parse(value));
    return stepLatency ? { stepLatency } : {};
  } catch {
    return {};
  }
}

function readRuntimeEnsureProcessingDurationHeader(
  headers: Headers,
  name: string,
): number | undefined {
  const value = headers.get(name);
  if (value === null || !/^\d{1,16}$/u.test(value)) {
    return undefined;
  }
  const durationMs = Number(value);
  return Number.isSafeInteger(durationMs) ? durationMs : undefined;
}

function createHostedExecutionRequestSignal(input: {
  signal?: AbortSignal;
  timeoutMs?: number;
}): AbortSignal | undefined {
  const signals = [
    input.signal,
    typeof input.timeoutMs === "number"
      ? AbortSignal.timeout(input.timeoutMs)
      : undefined,
  ].filter((signal): signal is AbortSignal => signal !== undefined);

  if (signals.length === 0) {
    return undefined;
  }
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

async function waitForHostedExecutionRequest<T>(
  operation: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) {
    return operation;
  }
  if (signal.aborted) {
    throw signal.reason;
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function readHostedExecutionStructuredErrorCode(response: Response): Promise<string | undefined> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";

  if (!contentType.includes("application/json")) {
    return undefined;
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return undefined;
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return undefined;
  }

  const code = (body as Record<string, unknown>).code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ContractValidationError(`${label} must be an object.`);
  }

  return value as Record<string, unknown>;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ContractValidationError(`${label} must be a non-empty string.`);
  }

  return value;
}

function requirePositiveSafeInteger(value: unknown, label: string): number {
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value <= 0
  ) {
    throw new ContractValidationError(`${label} must be a positive safe integer.`);
  }
  return value;
}

function requireMealPhotoCaptureId(value: unknown): string {
  const captureId = requireString(value, "Cloudflare meal-photo captureId").trim();
  if (!HOSTED_MEAL_PHOTO_CAPTURE_ID_PATTERN.test(captureId)) {
    throw new ContractValidationError(
      "Cloudflare meal-photo captureId must be a 64-character lowercase hexadecimal string.",
    );
  }
  return captureId;
}

function requireMealPhotoKey(value: unknown): string {
  const mealPhotoKey = requireString(value, "Cloudflare meal-photo key");
  if (!HOSTED_MEAL_PHOTO_KEY_PATTERN.test(mealPhotoKey)) {
    throw new ContractValidationError(
      "Cloudflare meal-photo key must be a 40-character lowercase hexadecimal string.",
    );
  }
  return mealPhotoKey;
}

function requireSha256(value: unknown, label: string): string {
  const sha256 = requireString(value, label);
  if (!HOSTED_SHA256_PATTERN.test(sha256)) {
    throw new ContractValidationError(`${label} must be a 64-character lowercase hexadecimal string.`);
  }
  return sha256;
}

function copyUint8Array(value: unknown, label: string): Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new ContractValidationError(`${label} must be a Uint8Array.`);
  }
  return Uint8Array.from(value);
}

function copyBytesToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = Uint8Array.from(bytes);
  return copy.buffer;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", copyBytesToArrayBuffer(bytes)),
  );
  return [...digest]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw new ContractValidationError(`${label} must be a boolean.`);
  }

  return value;
}

function requireNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ContractValidationError(`${label} must be a finite number.`);
  }

  return value;
}

function requireNonNegativeInteger(value: unknown, label: string): number {
  const numberValue = requireNumber(value, label);
  if (!Number.isInteger(numberValue) || numberValue < 0) {
    throw new ContractValidationError(`${label} must be a non-negative integer.`);
  }

  return numberValue;
}

function parseSealedGameMedia(value: unknown): { envelope: string; hash: string } {
          const record = requireRecord(value, "Sealed game media");
          const envelope = requireString(record.envelope, "Sealed media envelope");
          let parsedEnvelope: unknown;
          try {
            parsedEnvelope = JSON.parse(envelope);
          } catch (error) {
            if (error instanceof SyntaxError) {
              throw new ContractValidationError("Sealed media envelope must be valid JSON.", { cause: error });
            }
            throw error;
          }
          parseHostedSecureBoxEnvelope(parsedEnvelope);
          return { envelope, hash: requireString(record.hash, "Sealed media hash") };
        }

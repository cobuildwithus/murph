import { ContractValidationError } from "@murphai/contracts/validation-error";
import { AsyncLocalStorage } from "node:async_hooks";
import { createPrivateKey } from "node:crypto";
import { Buffer } from "node:buffer";

import type {
  IdentityPoolClient,
  OAuth2Client,
  IdentityPoolClientOptions,
} from "google-auth-library";

const GCP_CLOUD_KMS_SCOPE = "https://www.googleapis.com/auth/cloudkms";
const GCP_EXTERNAL_ACCOUNT_TYPE = "external_account";
const GCP_SUBJECT_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:jwt";
const DEFAULT_KMS_API_ENDPOINT = "cloudkms.googleapis.com";
const DEFAULT_KMS_API_PORT = 443;
const DEFAULT_STS_TOKEN_URI = "https://sts.googleapis.com/v1/token";
const DEFAULT_IAM_CREDENTIALS_API_ROOT = "https://iamcredentials.googleapis.com/v1";
const LOCAL_KMS_API_ROOT = "local://murph-hosted-kms";
const LOCAL_KMS_CIPHERTEXT_PREFIX = "local-kms-v1:";
const LOCAL_KMS_IV_BYTES = 12;
const LOCAL_KMS_KEY_BYTES = 32;
const GCP_KMS_MAX_PLAINTEXT_AND_AAD_BYTES = 64 * 1024;
const GCP_KMS_MAX_CIPHERTEXT_BYTES = 66 * 1024;
const GCP_KMS_MAX_MESSAGE_BYTES = 64 * 1024;
const GCP_KMS_MAX_SIGNATURE_BYTES = 16 * 1024;
const GCP_KMS_MAC_BYTES = 32;
const GCP_TOKEN_MAX_BYTES = 16 * 1024;
const GCP_PROJECT_NUMBER_PATTERN = /^[1-9][0-9]{5,29}$/u;
const GCP_WORKLOAD_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{2,30}[a-z0-9])$/u;
const GCP_RESERVED_WORKLOAD_ID_PREFIX = "gcp-";
const GCP_SERVICE_ACCOUNT_EMAIL_PATTERN =
  /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/u;
const GCP_KMS_CRYPTO_KEY_NAME_PATTERN =
  /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9]|[1-9][0-9]{5,29})\/locations\/[a-z][a-z0-9-]{0,62}\/keyRings\/[A-Za-z0-9_-]{1,63}\/cryptoKeys\/[A-Za-z0-9_-]{1,63}$/u;
const GCP_KMS_CRYPTO_KEY_VERSION_NAME_PATTERN =
  /^(projects\/(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[1-9][0-9]{5,29})\/locations\/[a-z][a-z0-9-]{0,62}\/keyRings\/[A-Za-z0-9_-]{1,63}\/cryptoKeys\/[A-Za-z0-9_-]{1,63})\/cryptoKeyVersions\/([1-9][0-9]*)$/u;
const COMPACT_JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const GOOGLE_RPC_STATUS_REASONS = new Set([
  "ABORTED",
  "ALREADY_EXISTS",
  "CANCELLED",
  "DATA_LOSS",
  "DEADLINE_EXCEEDED",
  "FAILED_PRECONDITION",
  "INTERNAL",
  "INVALID_ARGUMENT",
  "NOT_FOUND",
  "OUT_OF_RANGE",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "UNAUTHENTICATED",
  "UNAVAILABLE",
  "UNIMPLEMENTED",
  "UNKNOWN",
]);
const KMS_REST_TRANSIENT_HTTP_REASONS = new Map([
  [503, "UNAVAILABLE"],
  [504, "DEADLINE_EXCEEDED"],
]);
const KMS_REST_CONNECTION_ERROR_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "EPIPE", "EAI_AGAIN", "ENETUNREACH",
  "EHOSTUNREACH", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET",
]);
const GRPC_STATUS_REASONS = new Map<number, string>([
  [1, "CANCELLED"],
  [2, "UNKNOWN"],
  [3, "INVALID_ARGUMENT"],
  [4, "DEADLINE_EXCEEDED"],
  [5, "NOT_FOUND"],
  [6, "ALREADY_EXISTS"],
  [7, "PERMISSION_DENIED"],
  [8, "RESOURCE_EXHAUSTED"],
  [9, "FAILED_PRECONDITION"],
  [10, "ABORTED"],
  [11, "OUT_OF_RANGE"],
  [12, "UNIMPLEMENTED"],
  [13, "INTERNAL"],
  [14, "UNAVAILABLE"],
  [15, "DATA_LOSS"],
  [16, "UNAUTHENTICATED"],
]);

// One attempt deadline owns subject-token acquisition, Google authentication,
// and the KMS RPC. Decrypt alone may make one idempotent transient retry under
// the separate aggregate deadline below; every other operation remains
// single-attempt and fail-closed.
export const HOSTED_GCP_KMS_OPERATION_TIMEOUT_MS = 10_000;
export const HOSTED_GCP_KMS_DECRYPT_TIMEOUT_MS = 25_000;
const HOSTED_GCP_KMS_SLOW_RESPONSE_MS = 250;
const HOSTED_GCP_KMS_DECRYPT_MAX_ATTEMPTS = 2;
const HOSTED_GCP_KMS_DECRYPT_RETRY_MIN_DELAY_MS = 100;
const HOSTED_GCP_KMS_DECRYPT_RETRY_JITTER_MS = 200;

type OwnedBytes = Uint8Array<ArrayBuffer>;
type HostedGcpKmsOperation = "asymmetricSign" | "decrypt" | "encrypt" | "macSign";
type HostedGcpKmsFailureStage =
  | "auth_refresh_wait"
  | "kms_rpc"
  | "retry_backoff"
  | "sdk_initialize"
  | "service_account_impersonation"
  | "sts_exchange"
  | "subject_token";
type HostedGcpKmsInnerAuthFailureStage = Extract<
  HostedGcpKmsFailureStage,
  "service_account_impersonation" | "sts_exchange" | "subject_token"
>;
type HostedGcpKmsAttemptFailureStage = Exclude<
  HostedGcpKmsFailureStage,
  HostedGcpKmsInnerAuthFailureStage
>;
const HOSTED_GCP_KMS_INNER_AUTH_FAILURE_STAGES:
  readonly HostedGcpKmsInnerAuthFailureStage[] = [
  "subject_token",
  "sts_exchange",
  "service_account_impersonation",
];

export interface HostedGcpKmsClient {
  asymmetricSign(input: GcpKmsAsymmetricSignInput): Promise<{
    keyVersionName: string;
    signature: string;
  }>;
  decrypt(input: GcpKmsDecryptInput): Promise<{ plaintext: Uint8Array }>;
  encrypt(input: GcpKmsEncryptInput): Promise<{ ciphertext: string; keyName: string }>;
  macSign(input: GcpKmsMacSignInput): Promise<{
    keyVersionName: string;
    mac: Uint8Array;
  }>;
}

export interface GcpKmsEncryptInput {
  additionalAuthenticatedData: string;
  keyName: string;
  plaintext: Uint8Array;
  signal?: AbortSignal;
}

export interface GcpKmsDecryptInput {
  additionalAuthenticatedData: string;
  ciphertext: string;
  keyName: string;
  signal?: AbortSignal;
}

export interface GcpKmsAsymmetricSignInput {
  keyVersionName: string;
  message: Uint8Array;
  mode?: "digest-sha256" | "raw-data";
  signal?: AbortSignal;
}

export interface GcpKmsMacSignInput {
  data: Uint8Array;
  keyVersionName: string;
  signal?: AbortSignal;
}

export interface HostedGcpKmsCallOptions {
  retry: false;
  signal: AbortSignal;
  timeoutMs: number;
}

export interface HostedGcpKmsEncryptRequest {
  additionalAuthenticatedData: Uint8Array;
  additionalAuthenticatedDataCrc32c: number;
  name: string;
  plaintext: Uint8Array;
  plaintextCrc32c: number;
}

export interface HostedGcpKmsEncryptResponse {
  ciphertext: Uint8Array | null;
  ciphertextCrc32c: number | null;
  name: string | null;
  verifiedAdditionalAuthenticatedDataCrc32c: boolean | null;
  verifiedPlaintextCrc32c: boolean | null;
}

export interface HostedGcpKmsDecryptRequest {
  additionalAuthenticatedData: Uint8Array;
  additionalAuthenticatedDataCrc32c: number;
  ciphertext: Uint8Array;
  ciphertextCrc32c: number;
  name: string;
}

export interface HostedGcpKmsDecryptResponse {
  plaintext: Uint8Array | null;
  plaintextCrc32c: number | null;
  usedPrimary: boolean | null;
}

export type HostedGcpKmsAsymmetricSignRequest = { name: string } & (
  | { digest: Uint8Array; digestCrc32c: number }
  | { data: Uint8Array; dataCrc32c: number }
);

export type HostedGcpKmsAsymmetricSignResponse = {
  name: string | null;
  signature: Uint8Array | null;
  signatureCrc32c: number | null;
} & (
  | { verifiedDigestCrc32c: boolean | null; verifiedDataCrc32c?: never }
  | { verifiedDataCrc32c: boolean | null; verifiedDigestCrc32c?: never }
);

export interface HostedGcpKmsMacSignRequest {
  data: Uint8Array;
  dataCrc32c: number;
  name: string;
}

export interface HostedGcpKmsMacSignResponse {
  mac: Uint8Array | null;
  macCrc32c: number | null;
  name: string | null;
  verifiedDataCrc32c: boolean | null;
}

export interface HostedGcpKmsTransport {
  asymmetricSign(
    request: HostedGcpKmsAsymmetricSignRequest,
    options: HostedGcpKmsCallOptions,
  ): Promise<HostedGcpKmsAsymmetricSignResponse>;
  decrypt(
    request: HostedGcpKmsDecryptRequest,
    options: HostedGcpKmsCallOptions,
  ): Promise<HostedGcpKmsDecryptResponse>;
  encrypt(
    request: HostedGcpKmsEncryptRequest,
    options: HostedGcpKmsCallOptions,
  ): Promise<HostedGcpKmsEncryptResponse>;
  macSign(
    request: HostedGcpKmsMacSignRequest,
    options: HostedGcpKmsCallOptions,
  ): Promise<HostedGcpKmsMacSignResponse>;
}

export interface HostedGcpKmsStaticCredentialConfiguration {
  accessToken: string;
  kind: "static-access-token";
}

export interface HostedGcpKmsWorkloadIdentityCredentialConfiguration {
  audience: string;
  getSubjectToken(signal?: AbortSignal): Promise<string>;
  kind: "workload-identity";
  scopes: readonly string[];
  serviceAccountImpersonationUrl: string;
  subjectTokenType: string;
  tokenUrl: string;
}

export type HostedGcpKmsCredentialConfiguration =
  | HostedGcpKmsStaticCredentialConfiguration
  | HostedGcpKmsWorkloadIdentityCredentialConfiguration;

export interface HostedGcpKmsTransportConfiguration {
  apiEndpoint: string;
  credentials: HostedGcpKmsCredentialConfiguration;
  port: number;
}

export interface HostedGcpKmsClientDependencies {
  createTransport(config: HostedGcpKmsTransportConfiguration): HostedGcpKmsTransport;
}

export class HostedGcpKmsProviderError extends Error {
  readonly code = "HOSTED_GCP_KMS_PROVIDER_ERROR";
  readonly operation: HostedGcpKmsOperation;
  readonly providerReason: string;
  readonly retryable = false;
  readonly status: number | null;

  constructor(input: {
    operation: HostedGcpKmsOperation;
    providerReason: string;
    status: number | null;
  }) {
    super(`Google Cloud KMS ${input.operation} failed (${input.providerReason}).`);
    this.name = "HostedGcpKmsProviderError";
    this.operation = input.operation;
    this.providerReason = input.providerReason;
    this.status = input.status;
  }

  toJSON(): Record<string, boolean | number | string | null> {
    return {
      code: this.code,
      name: this.name,
      operation: this.operation,
      providerReason: this.providerReason,
      retryable: this.retryable,
      status: this.status,
    };
  }
}

export class HostedGcpKmsIntegrityError extends Error {
  readonly check: string;
  readonly code = "HOSTED_GCP_KMS_INTEGRITY_ERROR";
  readonly operation: HostedGcpKmsOperation;

  constructor(input: { check: string; operation: HostedGcpKmsOperation }) {
    super(`Google Cloud KMS ${input.operation} integrity verification failed (${input.check}).`);
    this.name = "HostedGcpKmsIntegrityError";
    this.check = input.check;
    this.operation = input.operation;
  }

  toJSON(): Record<string, string> {
    return {
      check: this.check,
      code: this.code,
      name: this.name,
      operation: this.operation,
    };
  }
}

interface HostedGcpKmsOperationContext {
  callerSignal: AbortSignal | undefined;
  deadlineAtMs: number;
  deadlineSignal: AbortSignal;
  signal: AbortSignal;
  startedAtMs: number;
  timeoutMs: number;
}

interface HostedGcpKmsAttemptContext {
  deadlineSignal: AbortSignal;
  diagnostics: HostedGcpKmsAttemptDiagnostics;
  signal: AbortSignal;
  timeoutMs: number;
}

interface HostedGcpKmsAttemptDiagnostics {
  lastFailureStage: HostedGcpKmsAttemptFailureStage | null;
  sharedAuthRefreshContext: HostedGcpAuthRefreshContext | null;
  stageDurationsMs: Record<HostedGcpKmsAttemptFailureStage, number>;
  stageStartedAtMs: Record<HostedGcpKmsAttemptFailureStage, number[]>;
  startedAtMs: number;
}

interface HostedGcpKmsRequestMetrics {
  additionalAuthenticatedDataBytes?: number;
  providerPayloadBytes: number;
}

interface HostedGcpAuthStageTiming {
  completedAtMs: number | null;
  generation: number;
  startedAtMs: number;
}

interface HostedGcpAuthRefreshContext {
  activeInnerStage: HostedGcpKmsInnerAuthFailureStage | null;
  activeInnerStageGeneration: number;
  activeInnerStageStartedAtMs: number | null;
  deadlineAtMs: number;
  innerStageTimings: Record<
    HostedGcpKmsInnerAuthFailureStage,
    HostedGcpAuthStageTiming | null
  >;
  owner: object;
  signal: AbortSignal;
  terminalInnerStage: HostedGcpKmsInnerAuthFailureStage | null;
}

interface HostedGcpAuthStageToken {
  context: HostedGcpAuthRefreshContext;
  generation: number;
  stage: HostedGcpKmsInnerAuthFailureStage;
}



interface HostedGcpKmsEndpointConfiguration {
  apiEndpoint: string;
  port: number;
}

const hostedGcpAuthRefreshContext = new AsyncLocalStorage<HostedGcpAuthRefreshContext>();
const hostedGcpKmsAttemptDiagnosticsContext =
  new AsyncLocalStorage<HostedGcpKmsAttemptDiagnostics>();
const hostedGcpAuthRequestStageTokens = new WeakMap<object, HostedGcpAuthStageToken>();
const defaultHostedGcpKmsDependencies: HostedGcpKmsClientDependencies = {
  createTransport: createGcpKmsRestTransport,
};

export function createHostedGcpKmsClientFromEnv(
  source: NodeJS.ProcessEnv = process.env,
  dependencies: HostedGcpKmsClientDependencies = defaultHostedGcpKmsDependencies,
): HostedGcpKmsClient {
  const apiRoot = readOptionalExactEnv(source, "HOSTED_CRYPTO_GCP_KMS_API_ROOT");
  const localKmsEnabled =
    apiRoot === LOCAL_KMS_API_ROOT
    || readOptionalEnv(source, "HOSTED_CRYPTO_LOCAL_KMS") === "1";

  if (localKmsEnabled) {
    if (isHostedCryptoProductionEnvironment(source)) {
      throw new TypeError("Hosted local KMS is not allowed in production.");
    }

    return new HostedLocalGcpKmsClient({
      authorityKeyVersionName: readOptionalExactEnv(source, "HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION"),
      authoritySignKey: importLocalAuthoritySigningKey(source),
      wrapKey: decodeFixedBase64Key(
        readRequiredExactEnv(source, "HOSTED_CRYPTO_LOCAL_KMS_WRAP_KEY"),
        "HOSTED_CRYPTO_LOCAL_KMS_WRAP_KEY",
      ),
    });
  }

  assertHostedGcpEndpointOverridesAllowed(source);
  assertGoogleSdkLoggingDisabled(source);

  const endpoint = readHostedGcpKmsEndpointConfiguration(apiRoot);
  const config: HostedGcpKmsTransportConfiguration = {
    apiEndpoint: endpoint.apiEndpoint,
    credentials: readHostedGcpKmsCredentialConfiguration(source),
    port: endpoint.port,
  };
  return new ManagedHostedGcpKmsClient(dependencies.createTransport(config));
}

class ManagedHostedGcpKmsClient implements HostedGcpKmsClient {
  constructor(private readonly transport: HostedGcpKmsTransport) {}

  async encrypt(input: GcpKmsEncryptInput): Promise<{ ciphertext: string; keyName: string }> {
    throwIfCallerAborted(input.signal);
    const keyName = requireKmsCryptoKeyName(input.keyName, "GCP KMS Encrypt keyName");
    const plaintext = copyBoundedBytes(
      input.plaintext,
      GCP_KMS_MAX_PLAINTEXT_AND_AAD_BYTES,
      "GCP KMS Encrypt plaintext",
    );
    let additionalAuthenticatedData: OwnedBytes | null = null;
    let responseCiphertext: OwnedBytes | null = null;

    try {
      additionalAuthenticatedData = encodeBoundedUtf8(
        input.additionalAuthenticatedData,
        GCP_KMS_MAX_PLAINTEXT_AND_AAD_BYTES,
        "GCP KMS Encrypt additionalAuthenticatedData",
      );
      if (
        plaintext.byteLength + additionalAuthenticatedData.byteLength
        > GCP_KMS_MAX_PLAINTEXT_AND_AAD_BYTES
      ) {
        throw new ContractValidationError(
          "GCP KMS Encrypt plaintext and additionalAuthenticatedData exceed 65536 bytes.",
        );
      }

      const request: HostedGcpKmsEncryptRequest = {
        additionalAuthenticatedData,
        additionalAuthenticatedDataCrc32c: crc32c(additionalAuthenticatedData),
        name: keyName,
        plaintext,
        plaintextCrc32c: crc32c(plaintext),
      };
      const response = await this.callProvider(
        "encrypt",
        input.signal,
        (options) => this.transport.encrypt(request, options),
        {
          additionalAuthenticatedDataBytes: additionalAuthenticatedData.byteLength,
          providerPayloadBytes: plaintext.byteLength,
        },
      );
      responseCiphertext = claimResponseBytes(
        response.ciphertext,
        GCP_KMS_MAX_CIPHERTEXT_BYTES,
        false,
        "GCP KMS Encrypt ciphertext",
        "encrypt",
      );

      requireVerifiedFlag(
        response.verifiedPlaintextCrc32c,
        "encrypt",
        "verified_plaintext_crc32c",
      );
      requireVerifiedFlag(
        response.verifiedAdditionalAuthenticatedDataCrc32c,
        "encrypt",
        "verified_additional_authenticated_data_crc32c",
      );
      const responseKeyVersionName = requireResponseKmsCryptoKeyVersionName(
        response.name,
        "encrypt",
      );
      if (cryptoKeyParentName(responseKeyVersionName) !== keyName) {
        throw new HostedGcpKmsIntegrityError({
          check: "response_key_version_binding",
          operation: "encrypt",
        });
      }
      requireMatchingCrc32c(
        responseCiphertext,
        response.ciphertextCrc32c,
        "encrypt",
        "ciphertext_crc32c",
      );

      return {
        ciphertext: encodeBase64(responseCiphertext),
        keyName,
      };
    } finally {
      plaintext.fill(0);
      additionalAuthenticatedData?.fill(0);
      responseCiphertext?.fill(0);
    }
  }

  async decrypt(input: GcpKmsDecryptInput): Promise<{ plaintext: Uint8Array }> {
    throwIfCallerAborted(input.signal);
    const keyName = normalizeKmsCryptoKeyName(input.keyName, "GCP KMS Decrypt keyName");
    const ciphertext = decodeBoundedBase64(
      input.ciphertext,
      GCP_KMS_MAX_CIPHERTEXT_BYTES,
      "GCP KMS Decrypt ciphertext",
    );
    let additionalAuthenticatedData: OwnedBytes | null = null;
    let responsePlaintext: OwnedBytes | null = null;

    try {
      additionalAuthenticatedData = encodeBoundedUtf8(
        input.additionalAuthenticatedData,
        GCP_KMS_MAX_PLAINTEXT_AND_AAD_BYTES,
        "GCP KMS Decrypt additionalAuthenticatedData",
      );
      const request: HostedGcpKmsDecryptRequest = {
        additionalAuthenticatedData,
        additionalAuthenticatedDataCrc32c: crc32c(additionalAuthenticatedData),
        ciphertext,
        ciphertextCrc32c: crc32c(ciphertext),
        name: keyName,
      };
      const response = await this.callProvider(
        "decrypt",
        input.signal,
        (options) => this.transport.decrypt(request, options),
        {
          additionalAuthenticatedDataBytes: additionalAuthenticatedData.byteLength,
          providerPayloadBytes: ciphertext.byteLength,
        },
      );
      responsePlaintext = claimResponseBytes(
        response.plaintext,
        GCP_KMS_MAX_PLAINTEXT_AND_AAD_BYTES,
        true,
        "GCP KMS Decrypt plaintext",
        "decrypt",
      );
      requireMatchingCrc32c(
        responsePlaintext,
        response.plaintextCrc32c,
        "decrypt",
        "plaintext_crc32c",
      );
      return { plaintext: new Uint8Array(responsePlaintext) };
    } finally {
      ciphertext.fill(0);
      additionalAuthenticatedData?.fill(0);
      responsePlaintext?.fill(0);
    }
  }

  async asymmetricSign(
    input: GcpKmsAsymmetricSignInput,
  ): Promise<{ keyVersionName: string; signature: string }> {
    throwIfCallerAborted(input.signal);
    const keyVersionName = requireKmsCryptoKeyVersionName(
      input.keyVersionName,
      "GCP KMS Sign keyVersionName",
    );
    const message = copyBoundedBytes(
      input.message,
      GCP_KMS_MAX_MESSAGE_BYTES,
      "GCP KMS Sign message",
    );
    let digest: OwnedBytes | null = null;
    let responseSignature: OwnedBytes | null = null;

    try {
      const raw = input.mode === "raw-data";
      digest = raw ? null : new Uint8Array(await crypto.subtle.digest("SHA-256", message));
      const request: HostedGcpKmsAsymmetricSignRequest = digest
        ? { digest, digestCrc32c: crc32c(digest), name: keyVersionName }
        : { data: message, dataCrc32c: crc32c(message), name: keyVersionName };
      const response = await this.callProvider(
        "asymmetricSign",
        input.signal,
        (options) => this.transport.asymmetricSign(request, options),
        { providerPayloadBytes: (digest ?? message).byteLength },
      );
      responseSignature = claimResponseBytes(
        response.signature,
        GCP_KMS_MAX_SIGNATURE_BYTES,
        false,
        "GCP KMS Sign signature",
        "asymmetricSign",
      );

      requireVerifiedFlag(
        (raw ? response.verifiedDataCrc32c : response.verifiedDigestCrc32c) ?? null,
        "asymmetricSign",
        raw ? "verified_data_crc32c" : "verified_digest_crc32c",
      );
      const responseKeyVersionName = requireResponseKmsCryptoKeyVersionName(
        response.name,
        "asymmetricSign",
      );
      if (responseKeyVersionName !== keyVersionName) {
        throw new HostedGcpKmsIntegrityError({
          check: "response_key_version_binding",
          operation: "asymmetricSign",
        });
      }
      requireMatchingCrc32c(
        responseSignature,
        response.signatureCrc32c,
        "asymmetricSign",
        "signature_crc32c",
      );
      return {
        keyVersionName,
        signature: encodeBase64(responseSignature),
      };
    } finally {
      message.fill(0);
      digest?.fill(0);
      responseSignature?.fill(0);
    }
  }

  async macSign(
    input: GcpKmsMacSignInput,
  ): Promise<{ keyVersionName: string; mac: Uint8Array }> {
    throwIfCallerAborted(input.signal);
    const keyVersionName = requireKmsCryptoKeyVersionName(
      input.keyVersionName,
      "GCP KMS MAC keyVersionName",
    );
    const data = copyBoundedBytes(
      input.data,
      GCP_KMS_MAX_PLAINTEXT_AND_AAD_BYTES,
      "GCP KMS MAC data",
    );
    let responseMac: OwnedBytes | null = null;

    try {
      const request: HostedGcpKmsMacSignRequest = {
        data,
        dataCrc32c: crc32c(data),
        name: keyVersionName,
      };
      const response = await this.callProvider(
        "macSign",
        input.signal,
        (options) => this.transport.macSign(request, options),
        { providerPayloadBytes: data.byteLength },
      );
      responseMac = claimResponseBytes(
        response.mac,
        GCP_KMS_MAC_BYTES,
        false,
        "GCP KMS MAC value",
        "macSign",
      );
      if (responseMac.byteLength !== GCP_KMS_MAC_BYTES) {
        throw new HostedGcpKmsIntegrityError({
          check: "mac_length",
          operation: "macSign",
        });
      }
      requireVerifiedFlag(
        response.verifiedDataCrc32c,
        "macSign",
        "verified_data_crc32c",
      );
      const responseKeyVersionName = requireResponseKmsCryptoKeyVersionName(
        response.name,
        "macSign",
      );
      if (responseKeyVersionName !== keyVersionName) {
        throw new HostedGcpKmsIntegrityError({
          check: "response_key_version_binding",
          operation: "macSign",
        });
      }
      requireMatchingCrc32c(
        responseMac,
        response.macCrc32c,
        "macSign",
        "mac_crc32c",
      );
      return {
        keyVersionName,
        mac: new Uint8Array(responseMac),
      };
    } finally {
      data.fill(0);
      responseMac?.fill(0);
    }
  }

  private async callProvider<TResponse>(
    operation: HostedGcpKmsOperation,
    callerSignal: AbortSignal | undefined,
    invoke: (options: HostedGcpKmsCallOptions) => Promise<TResponse>,
    requestMetrics: HostedGcpKmsRequestMetrics,
  ): Promise<TResponse> {
    const retryTransientDecrypt = operation === "decrypt";
    const maxAttempts = retryTransientDecrypt
      ? HOSTED_GCP_KMS_DECRYPT_MAX_ATTEMPTS
      : 1;
    const context = createOperationContext(
      callerSignal,
      retryTransientDecrypt
        ? HOSTED_GCP_KMS_DECRYPT_TIMEOUT_MS
        : HOSTED_GCP_KMS_OPERATION_TIMEOUT_MS,
    );

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      throwIfOperationAborted(context);
      const attemptContext = createProviderAttemptContext(context);
      const options: HostedGcpKmsCallOptions = {
        retry: false,
        signal: attemptContext.signal,
        timeoutMs: attemptContext.timeoutMs,
      };
      try {
        const response = await hostedGcpKmsAttemptDiagnosticsContext.run(
          attemptContext.diagnostics,
          async () => await invoke(options),
        );
        throwIfProviderAttemptAborted(context, attemptContext);
        logHostedGcpKmsProviderResponse({
          attempt,
          attemptContext,
          context,
          maxAttempts,
          operation,
          requestMetrics,
        });
        return response;
      } catch (error) {
        if (context.callerSignal?.aborted) {
          throw createCallerAbortError();
        }
        const aggregateTimedOut = context.deadlineSignal.aborted;
        const attemptDeadlineTimedOut = attemptContext.deadlineSignal.aborted;
        const attemptTimedOut = attemptDeadlineTimedOut
          || isTimeoutError(error);
        const failureStage = readHostedGcpKmsFailureStage({
          attemptContext,
          preferActiveAuthStage: aggregateTimedOut || attemptDeadlineTimedOut,
        });
        if (context.deadlineSignal.aborted) {
          console.error("Hosted Google Cloud KMS operation failed.", {
            ...buildHostedGcpKmsAttemptLogDetails({
              attempt,
              attemptContext,
              context,
              failureStage,
              maxAttempts,
              operation,
              providerReason: "DEADLINE_EXCEEDED",
              requestMetrics,
            }),
            outcome: "failed",
          });
          throw createOperationTimeoutError();
        }
        const unavailable = isUnavailableError(error);
        const normalizedProviderReason = readProviderReason(
          error,
          readProviderHttpStatus(error),
        );
        const sharedAuthRefreshTimedOut = normalizedProviderReason === "UNKNOWN"
          && isHostedGcpKmsInnerAuthFailureStage(failureStage)
          && attemptContext.diagnostics.sharedAuthRefreshContext?.signal.aborted === true;
        const providerReason = attemptTimedOut || sharedAuthRefreshTimedOut
          ? "DEADLINE_EXCEEDED"
          : normalizedProviderReason;
        if (
          retryTransientDecrypt
          && attempt < maxAttempts
          && (attemptTimedOut || unavailable)
        ) {
          const delayMs = createDecryptRetryDelayMs();
          console.warn("Hosted Google Cloud KMS decrypt retrying after a transient failure.", {
            ...buildHostedGcpKmsAttemptLogDetails({
              attempt,
              attemptContext,
              context,
              failureStage,
              maxAttempts,
              operation,
              providerReason,
              requestMetrics,
            }),
            delayMs,
            outcome: "retrying",
          });
          try {
            await hostedGcpKmsAttemptDiagnosticsContext.run(
              attemptContext.diagnostics,
              async () => await runHostedGcpKmsFailureStage(
                "retry_backoff",
                async () => await waitForOperationRetryDelay({ context, delayMs }),
              ),
            );
          } catch (delayError) {
            if (context.callerSignal?.aborted) {
              throw createCallerAbortError();
            }
            console.error("Hosted Google Cloud KMS operation failed.", {
              ...buildHostedGcpKmsAttemptLogDetails({
                attempt,
                attemptContext,
                context,
                failureStage: "retry_backoff",
                maxAttempts,
                operation,
                providerReason: isTimeoutError(delayError)
                  ? "DEADLINE_EXCEEDED"
                  : readProviderReason(delayError, readProviderHttpStatus(delayError)),
                requestMetrics,
              }),
              outcome: "failed",
            });
            throw delayError;
          }
          continue;
        }
        console.error("Hosted Google Cloud KMS operation failed.", {
          ...buildHostedGcpKmsAttemptLogDetails({
            attempt,
            attemptContext,
            context,
            failureStage,
            maxAttempts,
            operation,
            providerReason,
            requestMetrics,
          }),
          outcome: "failed",
        });
        if (attemptTimedOut) {
          throw createOperationTimeoutError();
        }
        throw createProviderError(operation, error);
      }
    }

    throw new TypeError("Google Cloud KMS retry loop exhausted without a result.");
  }
}

function importLocalAuthoritySigningKey(source: NodeJS.ProcessEnv): Promise<CryptoKey> {
  const pem = readOptionalEnv(source, "HOSTED_CRYPTO_LOCAL_AUTHORITY_SIGN_PRIVATE_KEY_PEM");
  const ec = { name: "ECDSA", namedCurve: "P-256" };
  if (pem) {
    if (source.HOSTED_CRYPTO_LOCAL_AUTHORITY_SIGN_PRIVATE_JWK) {
      throw new TypeError("Configure exactly one local authority signing key.");
    }
    const privateKey = createPrivateKey(pem.replaceAll("\\n", "\n"));
    if (privateKey.asymmetricKeyType !== "ml-dsa-65" && privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
      throw new TypeError("Local authority signing key must be ML-DSA-65 or EC P-256.");
    }
    const der = privateKey.export({ format: "der", type: "pkcs8" });
    const algorithm = privateKey.asymmetricKeyType === "ml-dsa-65" ? "ML-DSA-65" : ec;
    return crypto.subtle.importKey("pkcs8", der, algorithm, false, ["sign"]).finally(() => der.fill(0));
  }
  const name = "HOSTED_CRYPTO_LOCAL_AUTHORITY_SIGN_PRIVATE_JWK";
  const jwk = parseLocalP256PrivateJwk(readRequiredExactEnv(source, name), name);
  return crypto.subtle.importKey("jwk", jwk, ec, false, ["sign"]).finally(() => {
    delete jwk.d;
    delete jwk.x;
    delete jwk.y;
  });
}

class HostedLocalGcpKmsClient implements HostedGcpKmsClient {
  private readonly authorityKeyVersionName: string | null;
  private readonly authoritySignKey: Promise<CryptoKey>;
  private readonly localKeys: Promise<{ mac: CryptoKey; wrap: CryptoKey }>;

  constructor(config: { authorityKeyVersionName: string | null; authoritySignKey: Promise<CryptoKey>; wrapKey: OwnedBytes }) {
    this.authorityKeyVersionName = config.authorityKeyVersionName;
    this.authoritySignKey = config.authoritySignKey;

    const wrapMaterial = new Uint8Array(config.wrapKey);
    const macMaterial = new Uint8Array(config.wrapKey);
    config.wrapKey.fill(0);
    const wrapKey = crypto.subtle.importKey(
      "raw",
      wrapMaterial,
      "AES-GCM",
      false,
      ["decrypt", "encrypt"],
    ).finally(() => wrapMaterial.fill(0));
    const macKey = crypto.subtle.importKey(
      "raw",
      macMaterial,
      { hash: "SHA-256", name: "HMAC" },
      false,
      ["sign"],
    ).finally(() => macMaterial.fill(0));
    this.localKeys = Promise.all([wrapKey, macKey]).then(([wrap, mac]) => ({ mac, wrap }));
  }

  async encrypt(input: GcpKmsEncryptInput): Promise<{ ciphertext: string; keyName: string }> {
    throwIfCallerAborted(input.signal);
    const keyName = requireKmsCryptoKeyName(input.keyName, "Local KMS Encrypt keyName");
    const plaintext = copyBoundedBytes(
      input.plaintext,
      GCP_KMS_MAX_PLAINTEXT_AND_AAD_BYTES,
      "Local KMS Encrypt plaintext",
    );
    let aad: OwnedBytes | null = null;
    let ciphertext: OwnedBytes | null = null;
    let iv: OwnedBytes | null = null;
    let packed: OwnedBytes | null = null;

    try {
      aad = localKmsAad({
        additionalAuthenticatedData: input.additionalAuthenticatedData,
        keyName,
      });
      if (plaintext.byteLength + aad.byteLength > GCP_KMS_MAX_PLAINTEXT_AND_AAD_BYTES) {
        throw new ContractValidationError(
          "Local KMS Encrypt plaintext and additionalAuthenticatedData exceed 65536 bytes.",
        );
      }
      const { wrap } = await this.localKeys;
      throwIfCallerAborted(input.signal);
      iv = crypto.getRandomValues(new Uint8Array(LOCAL_KMS_IV_BYTES));
      ciphertext = new Uint8Array(await crypto.subtle.encrypt(
        {
          additionalData: aad,
          iv,
          name: "AES-GCM",
        },
        wrap,
        plaintext,
      ));
      throwIfCallerAborted(input.signal);
      packed = concatBytes(iv, ciphertext);
      return {
        ciphertext: `${LOCAL_KMS_CIPHERTEXT_PREFIX}${encodeBase64(packed)}`,
        keyName,
      };
    } finally {
      plaintext.fill(0);
      aad?.fill(0);
      ciphertext?.fill(0);
      iv?.fill(0);
      packed?.fill(0);
    }
  }

  async decrypt(input: GcpKmsDecryptInput): Promise<{ plaintext: Uint8Array }> {
    throwIfCallerAborted(input.signal);
    const keyName = normalizeKmsCryptoKeyName(input.keyName, "Local KMS Decrypt keyName");
    if (!input.ciphertext.startsWith(LOCAL_KMS_CIPHERTEXT_PREFIX)) {
      throw new Error(
        "Local KMS ciphertext must use the local-kms-v1 envelope.",
      );
    }

    const packed = decodeBoundedBase64(
      input.ciphertext.slice(LOCAL_KMS_CIPHERTEXT_PREFIX.length),
      GCP_KMS_MAX_CIPHERTEXT_BYTES,
      "Local KMS ciphertext",
    );
    let aad: OwnedBytes | null = null;
    let ciphertext: OwnedBytes | null = null;
    let iv: OwnedBytes | null = null;
    let plaintext: OwnedBytes | null = null;

    try {
      if (packed.byteLength <= LOCAL_KMS_IV_BYTES) {
        throw new ContractValidationError("Local KMS ciphertext is malformed.");
      }
      iv = packed.slice(0, LOCAL_KMS_IV_BYTES);
      ciphertext = packed.slice(LOCAL_KMS_IV_BYTES);
      aad = localKmsAad({
        additionalAuthenticatedData: input.additionalAuthenticatedData,
        keyName,
      });
      const { wrap } = await this.localKeys;
      throwIfCallerAborted(input.signal);
      plaintext = new Uint8Array(await crypto.subtle.decrypt(
        {
          additionalData: aad,
          iv,
          name: "AES-GCM",
        },
        wrap,
        ciphertext,
      ));
      throwIfCallerAborted(input.signal);
      return { plaintext: new Uint8Array(plaintext) };
    } finally {
      packed.fill(0);
      aad?.fill(0);
      ciphertext?.fill(0);
      iv?.fill(0);
      plaintext?.fill(0);
    }
  }

  async asymmetricSign(
    input: GcpKmsAsymmetricSignInput,
  ): Promise<{ keyVersionName: string; signature: string }> {
    throwIfCallerAborted(input.signal);
    const keyVersionName = requireKmsCryptoKeyVersionName(
      input.keyVersionName,
      "Local KMS Sign keyVersionName",
    );
    if (this.authorityKeyVersionName !== null && keyVersionName !== this.authorityKeyVersionName) {
      throw new TypeError("Local KMS signing key version does not match the configured authority.");
    }
    const message = copyBoundedBytes(
      input.message,
      GCP_KMS_MAX_MESSAGE_BYTES,
      "Local KMS Sign message",
    );
    let signature: OwnedBytes | null = null;

    try {
      const key = await this.authoritySignKey;
      throwIfCallerAborted(input.signal);
      const raw = input.mode === "raw-data";
      if (key.algorithm.name !== (raw ? "ML-DSA-65" : "ECDSA")) {
        throw new TypeError("Local KMS signing mode does not match the authority key.");
      }
      signature = new Uint8Array(await crypto.subtle.sign(
        raw ? "ML-DSA-65" : { hash: "SHA-256", name: "ECDSA" },
        key,
        message,
      ));
      throwIfCallerAborted(input.signal);
      return {
        keyVersionName,
        signature: encodeBase64(signature),
      };
    } finally {
      message.fill(0);
      signature?.fill(0);
    }
  }

  async macSign(
    input: GcpKmsMacSignInput,
  ): Promise<{ keyVersionName: string; mac: Uint8Array }> {
    throwIfCallerAborted(input.signal);
    const keyVersionName = requireKmsCryptoKeyVersionName(
      input.keyVersionName,
      "Local KMS MAC keyVersionName",
    );
    const data = copyBoundedBytes(
      input.data,
      GCP_KMS_MAX_PLAINTEXT_AND_AAD_BYTES,
      "Local KMS MAC data",
    );
    let macInput: OwnedBytes | null = null;
    let mac: OwnedBytes | null = null;

    try {
      const keys = await this.localKeys;
      throwIfCallerAborted(input.signal);
      macInput = localKmsMacInput({ data, keyVersionName });
      mac = new Uint8Array(await crypto.subtle.sign("HMAC", keys.mac, macInput));
      throwIfCallerAborted(input.signal);
      return {
        keyVersionName,
        mac: new Uint8Array(mac),
      };
    } finally {
      data.fill(0);
      macInput?.fill(0);
      mac?.fill(0);
    }
  }
}

class HostedGcpKmsRestTransport implements HostedGcpKmsTransport {
  private client: Promise<IdentityPoolClient | OAuth2Client> | null = null;

  constructor(private readonly config: HostedGcpKmsTransportConfiguration) {}

  private getClient(): Promise<IdentityPoolClient | OAuth2Client> {
    // Envelope verification does not need Google auth or KMS. Load the SDKs
    // only for a real operation, sharing initialization across concurrent calls.
    this.client ??= createOfficialGoogleAuthClient(this.config.credentials).catch((error: unknown) => {
      this.client = null;
      throw error;
    });
    return this.client;
  }

  async encrypt(
    request: HostedGcpKmsEncryptRequest,
    options: HostedGcpKmsCallOptions,
  ): Promise<HostedGcpKmsEncryptResponse> {
    const restRequest = {
      additionalAuthenticatedData: encodeBase64(request.additionalAuthenticatedData),
      additionalAuthenticatedDataCrc32c: String(request.additionalAuthenticatedDataCrc32c),
      name: request.name,
      plaintext: encodeBase64(request.plaintext),
      plaintextCrc32c: String(request.plaintextCrc32c),
    };
    const response = await this.callUnary(
      "encrypt",
      restRequest,
      options,
    );
    return {
      ciphertext: normalizeRestBytes(response.ciphertext),
      ciphertextCrc32c: normalizeRestCrc32c(response.ciphertextCrc32c),
      name: normalizeRestString(response.name),
      verifiedAdditionalAuthenticatedDataCrc32c:
        normalizeRestBoolean(response.verifiedAdditionalAuthenticatedDataCrc32c),
      verifiedPlaintextCrc32c: normalizeRestBoolean(response.verifiedPlaintextCrc32c),
    };
  }

  async decrypt(
    request: HostedGcpKmsDecryptRequest,
    options: HostedGcpKmsCallOptions,
  ): Promise<HostedGcpKmsDecryptResponse> {
    const restRequest = {
      additionalAuthenticatedData: encodeBase64(request.additionalAuthenticatedData),
      additionalAuthenticatedDataCrc32c: String(request.additionalAuthenticatedDataCrc32c),
      ciphertext: encodeBase64(request.ciphertext),
      ciphertextCrc32c: String(request.ciphertextCrc32c),
      name: request.name,
    };
    const response = await this.callUnary(
      "decrypt",
      restRequest,
      options,
    );
    return {
      plaintext: normalizeRestBytes(response.plaintext),
      plaintextCrc32c: normalizeRestCrc32c(response.plaintextCrc32c),
      usedPrimary: normalizeRestBoolean(response.usedPrimary),
    };
  }

  async asymmetricSign(
    request: HostedGcpKmsAsymmetricSignRequest,
    options: HostedGcpKmsCallOptions,
  ): Promise<HostedGcpKmsAsymmetricSignResponse> {
    const restRequest = "data" in request ? {
      data: encodeBase64(request.data),
      dataCrc32c: String(request.dataCrc32c),
      name: request.name,
    } : {
      digest: { sha256: encodeBase64(request.digest) },
      digestCrc32c: String(request.digestCrc32c),
      name: request.name,
    };
    const response = await this.callUnary(
      "asymmetricSign",
      restRequest,
      options,
    );
    return {
      name: normalizeRestString(response.name),
      signature: normalizeRestBytes(response.signature),
      signatureCrc32c: normalizeRestCrc32c(response.signatureCrc32c),
      ...("data" in request
        ? { verifiedDataCrc32c: normalizeRestBoolean(response.verifiedDataCrc32c) }
        : { verifiedDigestCrc32c: normalizeRestBoolean(response.verifiedDigestCrc32c) }),
    };
  }

  async macSign(
    request: HostedGcpKmsMacSignRequest,
    options: HostedGcpKmsCallOptions,
  ): Promise<HostedGcpKmsMacSignResponse> {
    const restRequest = {
      data: encodeBase64(request.data),
      dataCrc32c: String(request.dataCrc32c),
      name: request.name,
    };
    const response = await this.callUnary(
      "macSign",
      restRequest,
      options,
    );
    return {
      mac: normalizeRestBytes(response.mac),
      macCrc32c: normalizeRestCrc32c(response.macCrc32c),
      name: normalizeRestString(response.name),
      verifiedDataCrc32c: normalizeRestBoolean(response.verifiedDataCrc32c),
    };
  }

  private async callUnary(
    method: HostedGcpKmsOperation,
    request: { name: string },
    options: HostedGcpKmsCallOptions,
  ): Promise<Record<string, unknown>> {
    const client = await runHostedGcpKmsFailureStage(
      "sdk_initialize",
      () => waitForAbortablePromise(this.getClient(), options.signal),
    );
    return runHostedGcpKmsFailureStage("kms_rpc", async () => {
      // Authentication refresh is shared by the Google client. Cancelling one
      // operation stops its wait, not another operation's credential refresh.
      const headers = new Headers(await waitForAbortablePromise(
        client.getRequestHeaders(), options.signal,
      ));
      options.signal.throwIfAborted();
      headers.set("content-type", "application/json");
      headers.set("x-goog-request-params", `name=${encodeURIComponent(request.name)}`);
      const { name, ...body } = request;
      const url = new URL(`https://${this.config.apiEndpoint}:${this.config.port}/v1/${name}:${method}`);
      const response = await fetch(url, {
        method: "POST", headers, body: JSON.stringify(body),
        redirect: "error", signal: options.signal,
      }).catch((error: unknown) => { throw normalizeKmsRestTransportError(error); });
      const payload: Record<string, unknown> = await readKmsRestResponse(response, options.signal).catch((error: unknown) => {
        if (response.ok || options.signal.aborted) throw normalizeKmsRestTransportError(error);
        return {};
      });
      if (!response.ok) {
        // Keep only the finite provider status. Error messages and payloads
        // may contain private request details and never cross this boundary.
        const status = isRecord(payload.error) ? payload.error.status : undefined;
        throw Object.assign(new Error("Google Cloud KMS request failed."), {
          status: typeof status === "string" && GOOGLE_RPC_STATUS_REASONS.has(status)
            ? status : KMS_REST_TRANSIENT_HTTP_REASONS.get(response.status),
          response: { status: response.status },
        });
      }
      return payload;
    });
  }
}

function normalizeKmsRestTransportError(error: unknown): unknown {
  // Native fetch reports socket failures in cause.code. Match only known
  // connection failures; TLS, redirect, input and integrity errors stay terminal.
  if (isRecord(error) && isRecord(error.cause)
    && typeof error.cause.code === "string"
    && KMS_REST_CONNECTION_ERROR_CODES.has(error.cause.code)) {
    return Object.assign(new Error("Google Cloud KMS connection failed."), {
      status: "UNAVAILABLE",
    });
  }
  return error;
}

async function readKmsRestResponse(
  response: Response,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new TypeError("Google Cloud KMS response body is missing.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await waitForAbortablePromise(reader.read(), signal);
      if (chunk.done) break;
      size += chunk.value.byteLength;
      chunks.push(chunk.value);
      if (size > 128 * 1024) throw new ContractValidationError("Google Cloud KMS response is too large.");
    }
    const bytes = Buffer.concat(chunks);
    let payload: unknown;
    try {
      payload = JSON.parse(bytes.toString("utf8"));
    } finally {
      bytes.fill(0);
    }
    if (!isRecord(payload)) throw new ContractValidationError("Google Cloud KMS response is invalid.");
    return payload;
  } finally {
    void reader.cancel().catch(() => undefined);
    for (const chunk of chunks) chunk.fill(0);
  }
}

function createGcpKmsRestTransport(
  config: HostedGcpKmsTransportConfiguration,
): HostedGcpKmsTransport {
  return new HostedGcpKmsRestTransport(config);
}

async function createOfficialGoogleAuthClient(
  credentials: HostedGcpKmsCredentialConfiguration,
): Promise<IdentityPoolClient | OAuth2Client> {
  const { IdentityPoolClient, OAuth2Client } = await import("google-auth-library");
  class HostedGcpIdentityPoolClient extends IdentityPoolClient {
    private activeRefreshContext: HostedGcpAuthRefreshContext | null = null;
    private readonly refreshContextOwner = {};

    override getAccessToken(): ReturnType<IdentityPoolClient["getAccessToken"]> {
      const inheritedContext = hostedGcpAuthRefreshContext.getStore()?.owner
        === this.refreshContextOwner
        ? hostedGcpAuthRefreshContext.getStore()
        : undefined;
      const ownsContext = !inheritedContext && !this.activeRefreshContext;
      const context = inheritedContext
        ?? this.activeRefreshContext
        ?? createAuthRefreshContext(this.refreshContextOwner);
      if (ownsContext) {
        this.activeRefreshContext = context;
      }
      associateHostedGcpKmsAttemptWithAuthRefresh(context);
      const operation = hostedGcpAuthRefreshContext.run(
        context,
        () => runHostedGcpKmsFailureStage(
          "auth_refresh_wait",
          async () => await super.getAccessToken(),
        ),
      );
      if (!ownsContext) {
        return operation;
      }
      return operation.finally(() => {
        if (this.activeRefreshContext === context) {
          this.activeRefreshContext = null;
        }
        finishHostedGcpKmsAuthRefreshContext(context);
      });
    }
  }
  if (credentials.kind === "static-access-token") {
    const client = new OAuth2Client({
      forceRefreshOnFailure: false,
      transporterOptions: {
        retry: false,
        timeout: HOSTED_GCP_KMS_OPERATION_TIMEOUT_MS,
      },
    });
    client.setCredentials({
      access_token: credentials.accessToken,
      expiry_date: Number.MAX_SAFE_INTEGER,
      token_type: "Bearer",
    });
    addBoundedGoogleAuthTransportInterceptor(client.transporter, "auth_refresh_wait");
    return client;
  }

  const options: IdentityPoolClientOptions = {
    audience: credentials.audience,
    forceRefreshOnFailure: false,
    scopes: Array.from(credentials.scopes),
    service_account_impersonation: { token_lifetime_seconds: 3600 },
    service_account_impersonation_url: credentials.serviceAccountImpersonationUrl,
    subject_token_supplier: {
      getSubjectToken: async (context) => {
        if (
          context.audience !== credentials.audience
          || context.subjectTokenType !== credentials.subjectTokenType
        ) {
          throw new TypeError("GCP Workload Identity subject-token binding is invalid.");
        }
        return runHostedGcpKmsFailureStage(
          "subject_token",
          async () => await credentials.getSubjectToken(
            hostedGcpAuthRefreshContext.getStore()?.signal,
          ),
        );
      },
    },
    subject_token_type: credentials.subjectTokenType,
    token_url: credentials.tokenUrl,
    transporterOptions: {
      retry: false,
      timeout: HOSTED_GCP_KMS_OPERATION_TIMEOUT_MS,
    },
    type: GCP_EXTERNAL_ACCOUNT_TYPE,
  };
  const client = new HostedGcpIdentityPoolClient(options);
  configureOfficialGoogleAuthTransport(client);
  return client;
}

function configureOfficialGoogleAuthTransport(
  authClient: IdentityPoolClient,
): void {
  addBoundedGoogleAuthTransportInterceptor(
    authClient.transporter,
    "service_account_impersonation",
  );
  const stsCredential = Reflect.get(authClient, "stsCredential");
  if (!isRecord(stsCredential)) {
    throw new TypeError("Google Workload Identity STS transport is unavailable.");
  }
  const stsTransport = Reflect.get(stsCredential, "transporter");
  if (!isGoogleAuthTransport(stsTransport)) {
    throw new TypeError("Google Workload Identity STS transport is unavailable.");
  }
  addBoundedGoogleAuthTransportInterceptor(stsTransport, "sts_exchange");
}

function addBoundedGoogleAuthTransportInterceptor(
  transport: OAuth2Client["transporter"],
  failureStage: Extract<
    HostedGcpKmsFailureStage,
    "auth_refresh_wait" | "service_account_impersonation" | "sts_exchange"
  >,
): void {
  transport.interceptors.request.add({
    resolved: async (request) => {
      request.retry = false;
      request.retryConfig = { retry: 0 };
      const context = hostedGcpAuthRefreshContext.getStore();
      if (!context) {
        throw new TypeError("Google authentication request started outside its bounded lifecycle.");
      }
      request.signal = context.signal;
      request.timeout = remainingAuthRefreshTimeoutMs(context);
      const sharedStageToken = startHostedGcpKmsSharedAuthStage(failureStage);
      if (sharedStageToken) {
        hostedGcpAuthRequestStageTokens.set(request, sharedStageToken);
      } else if (isHostedGcpKmsAttemptFailureStage(failureStage)) {
        startHostedGcpKmsStage(failureStage);
      }
      return request;
    },
  });
  transport.interceptors.response.add({
    rejected: (error) => {
      if (isHostedGcpKmsAttemptFailureStage(failureStage)) {
        finishHostedGcpKmsStage(failureStage);
        markHostedGcpKmsAttemptFailureStage(failureStage);
      }
      finishHostedGcpKmsTransportSharedAuthStage(error, failureStage, true);
      throw error;
    },
    resolved: async (response) => {
      if (isHostedGcpKmsAttemptFailureStage(failureStage)) {
        finishHostedGcpKmsStage(failureStage);
      }
      finishHostedGcpKmsTransportSharedAuthStage(response, failureStage, false);
      return response;
    },
  });
}

function readHostedGcpKmsCredentialConfiguration(
  source: NodeJS.ProcessEnv,
): HostedGcpKmsCredentialConfiguration {
  const staticAccessToken = readOptionalExactEnv(source, "HOSTED_CRYPTO_GCP_ACCESS_TOKEN");
  if (staticAccessToken) {
    if (isHostedCryptoProductionEnvironment(source)) {
      throw new TypeError(
        "HOSTED_CRYPTO_GCP_ACCESS_TOKEN is not allowed in production; use Vercel OIDC / GCP Workload Identity Federation.",
      );
    }
    if (readOptionalEnv(source, "HOSTED_CRYPTO_ALLOW_STATIC_GCP_ACCESS_TOKEN_FOR_DEV") !== "1") {
      throw new TypeError(
        "HOSTED_CRYPTO_GCP_ACCESS_TOKEN requires HOSTED_CRYPTO_ALLOW_STATIC_GCP_ACCESS_TOKEN_FOR_DEV=1.",
      );
    }
    return {
      accessToken: requireOpaqueCredential(staticAccessToken, "HOSTED_CRYPTO_GCP_ACCESS_TOKEN"),
      kind: "static-access-token",
    };
  }

  const projectNumber = requirePattern(
    readRequiredExactEnv(source, "HOSTED_CRYPTO_GCP_PROJECT_NUMBER"),
    GCP_PROJECT_NUMBER_PATTERN,
    "HOSTED_CRYPTO_GCP_PROJECT_NUMBER",
  );
  const workloadIdentityPoolId = requireWorkloadIdentityId(
    readRequiredExactEnv(source, "HOSTED_CRYPTO_GCP_WORKLOAD_IDENTITY_POOL_ID"),
    "HOSTED_CRYPTO_GCP_WORKLOAD_IDENTITY_POOL_ID",
  );
  const workloadIdentityProviderId = requireWorkloadIdentityId(
    readRequiredExactEnv(source, "HOSTED_CRYPTO_GCP_WORKLOAD_IDENTITY_PROVIDER_ID"),
    "HOSTED_CRYPTO_GCP_WORKLOAD_IDENTITY_PROVIDER_ID",
  );
  const serviceAccountEmail = requirePattern(
    readRequiredExactEnv(source, "HOSTED_CRYPTO_GCP_SERVICE_ACCOUNT_EMAIL"),
    GCP_SERVICE_ACCOUNT_EMAIL_PATTERN,
    "HOSTED_CRYPTO_GCP_SERVICE_ACCOUNT_EMAIL",
  );
  const tokenUrl = readExactHttpsUrl(
    readOptionalExactEnv(source, "HOSTED_CRYPTO_GCP_STS_TOKEN_URI") ?? DEFAULT_STS_TOKEN_URI,
    "/v1/token",
    "HOSTED_CRYPTO_GCP_STS_TOKEN_URI",
  ).toString();
  const iamCredentialsApiRoot = readExactHttpsUrl(
    readOptionalExactEnv(source, "HOSTED_CRYPTO_GCP_IAM_CREDENTIALS_API_ROOT")
      ?? DEFAULT_IAM_CREDENTIALS_API_ROOT,
    "/v1",
    "HOSTED_CRYPTO_GCP_IAM_CREDENTIALS_API_ROOT",
  ).toString().replace(/\/$/u, "");
  const audience =
    `//iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/`
    + `${workloadIdentityPoolId}/providers/${workloadIdentityProviderId}`;

  return {
    audience,
    getSubjectToken: async (signal?: AbortSignal) => {
      const timeoutSignal = AbortSignal.timeout(HOSTED_GCP_KMS_OPERATION_TIMEOUT_MS);
      const combinedSignal = signal
        ? AbortSignal.any([signal, timeoutSignal])
        : timeoutSignal;
      try {
        const { getVercelOidcToken } = await waitForAbortablePromise(import("@vercel/oidc"), combinedSignal);
        const token = await waitForAbortablePromise(getVercelOidcToken(), combinedSignal);
        if (signal?.aborted) {
          throw createCallerAbortError();
        }
        if (timeoutSignal.aborted) {
          throw createOperationTimeoutError();
        }
        return requireCompactJwt(token, "Vercel OIDC subject token");
      } catch (error) {
        if (signal?.aborted) {
          throw createCallerAbortError();
        }
        if (timeoutSignal.aborted) {
          throw createOperationTimeoutError();
        }
        throw error;
      }
    },
    kind: "workload-identity",
    scopes: [GCP_CLOUD_KMS_SCOPE],
    serviceAccountImpersonationUrl:
      `${iamCredentialsApiRoot}/projects/-/serviceAccounts/`
      + `${encodeURIComponent(serviceAccountEmail)}:generateAccessToken`,
    subjectTokenType: GCP_SUBJECT_TOKEN_TYPE,
    tokenUrl,
  };
}

function readHostedGcpKmsEndpointConfiguration(
  configuredApiRoot: string | null,
): HostedGcpKmsEndpointConfiguration {
  if (!configuredApiRoot) {
    return {
      apiEndpoint: DEFAULT_KMS_API_ENDPOINT,
      port: DEFAULT_KMS_API_PORT,
    };
  }
  const url = readExactHttpsUrl(
    configuredApiRoot,
    "/v1",
    "HOSTED_CRYPTO_GCP_KMS_API_ROOT",
  );
  return {
    apiEndpoint: url.hostname,
    port: url.port ? requirePort(url.port, "HOSTED_CRYPTO_GCP_KMS_API_ROOT") : 443,
  };
}

function isHostedCryptoProductionEnvironment(source: NodeJS.ProcessEnv): boolean {
  const hostedCryptoEnv = readOptionalEnv(source, "HOSTED_CRYPTO_ENV")?.toLowerCase();
  return source.NODE_ENV === "production"
    || source.VERCEL_ENV === "production"
    || hostedCryptoEnv === "prod"
    || hostedCryptoEnv === "production";
}

function assertHostedGcpEndpointOverridesAllowed(source: NodeJS.ProcessEnv): void {
  if (!isHostedCryptoProductionEnvironment(source)) {
    return;
  }
  const overrideKeys = [
    "HOSTED_CRYPTO_GCP_IAM_CREDENTIALS_API_ROOT",
    "HOSTED_CRYPTO_GCP_KMS_API_ROOT",
    "HOSTED_CRYPTO_GCP_STS_TOKEN_URI",
  ] as const;
  const configured = overrideKeys.find((key) => readOptionalExactEnv(source, key) !== null);
  if (configured) {
    throw new TypeError(`${configured} is not allowed in production.`);
  }
}

function assertGoogleSdkLoggingDisabled(source: NodeJS.ProcessEnv): void {
  if (
    hasConfiguredEnvValue(source, "GOOGLE_SDK_NODE_LOGGING")
    || hasConfiguredEnvValue(process.env, "GOOGLE_SDK_NODE_LOGGING")
  ) {
    throw new TypeError(
      "GOOGLE_SDK_NODE_LOGGING must be unset for hosted crypto Google clients.",
    );
  }
}

function createOperationContext(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): HostedGcpKmsOperationContext {
  const startedAtMs = Date.now();
  const deadlineSignal = AbortSignal.timeout(timeoutMs);
  return {
    callerSignal,
    deadlineAtMs: startedAtMs + timeoutMs,
    deadlineSignal,
    signal: callerSignal
      ? AbortSignal.any([callerSignal, deadlineSignal])
      : deadlineSignal,
    startedAtMs,
    timeoutMs,
  };
}

function createProviderAttemptContext(
  context: HostedGcpKmsOperationContext,
): HostedGcpKmsAttemptContext {
  const timeoutMs = Math.min(
    HOSTED_GCP_KMS_OPERATION_TIMEOUT_MS,
    remainingOperationTimeoutMs(context),
  );
  const deadlineSignal = AbortSignal.timeout(timeoutMs);
  return {
    deadlineSignal,
    diagnostics: createHostedGcpKmsAttemptDiagnostics(),
    signal: AbortSignal.any([context.signal, deadlineSignal]),
    timeoutMs,
  };
}

function createHostedGcpKmsAttemptDiagnostics(): HostedGcpKmsAttemptDiagnostics {
  const startedAtMs = Date.now();
  return {
    lastFailureStage: null,
    sharedAuthRefreshContext: null,
    stageDurationsMs: {
      auth_refresh_wait: 0,
      kms_rpc: 0,
      retry_backoff: 0,
      sdk_initialize: 0,
    },
    stageStartedAtMs: {
      auth_refresh_wait: [],
      kms_rpc: [],
      retry_backoff: [],
      sdk_initialize: [],
    },
    startedAtMs,
  };
}

async function runHostedGcpKmsFailureStage<T>(
  stage: HostedGcpKmsFailureStage,
  operation: () => Promise<T>,
): Promise<T> {
  const diagnostics = hostedGcpKmsAttemptDiagnosticsContext.getStore();
  if (!diagnostics) {
    return operation();
  }
  const sharedAuthStageToken = startHostedGcpKmsSharedAuthStage(stage);
  const attemptStage = isHostedGcpKmsAttemptFailureStage(stage)
    ? stage
    : null;
  if (attemptStage) {
    startHostedGcpKmsStage(attemptStage);
  }
  let sharedAuthStageFailed = false;
  try {
    return await operation();
  } catch (error) {
    sharedAuthStageFailed = sharedAuthStageToken !== null;
    if (attemptStage) {
      diagnostics.lastFailureStage ??= attemptStage;
    }
    throw error;
  } finally {
    if (attemptStage) {
      finishHostedGcpKmsStage(attemptStage);
    }
    finishHostedGcpKmsSharedAuthStage(
      sharedAuthStageToken,
      sharedAuthStageFailed,
    );
  }
}

function associateHostedGcpKmsAttemptWithAuthRefresh(
  context: HostedGcpAuthRefreshContext,
): void {
  const diagnostics = hostedGcpKmsAttemptDiagnosticsContext.getStore();
  if (diagnostics) {
    diagnostics.sharedAuthRefreshContext = context;
  }
}

function isHostedGcpKmsInnerAuthFailureStage(
  stage: HostedGcpKmsFailureStage,
): stage is HostedGcpKmsInnerAuthFailureStage {
  return HOSTED_GCP_KMS_INNER_AUTH_FAILURE_STAGES.includes(
    stage as HostedGcpKmsInnerAuthFailureStage,
  );
}

function isHostedGcpKmsAttemptFailureStage(
  stage: HostedGcpKmsFailureStage,
): stage is HostedGcpKmsAttemptFailureStage {
  return !isHostedGcpKmsInnerAuthFailureStage(stage);
}

function startHostedGcpKmsSharedAuthStage(
  stage: HostedGcpKmsFailureStage,
): HostedGcpAuthStageToken | null {
  if (!isHostedGcpKmsInnerAuthFailureStage(stage)) {
    return null;
  }
  const context = hostedGcpAuthRefreshContext.getStore();
  if (!context) {
    return null;
  }
  const generation = context.activeInnerStageGeneration + 1;
  const startedAtMs = Date.now();
  context.activeInnerStage = stage;
  context.activeInnerStageGeneration = generation;
  context.activeInnerStageStartedAtMs = startedAtMs;
  context.innerStageTimings[stage] = {
    completedAtMs: null,
    generation,
    startedAtMs,
  };
  return { context, generation, stage };
}

function finishHostedGcpKmsSharedAuthStage(
  token: HostedGcpAuthStageToken | null,
  failed: boolean,
): void {
  if (!token) {
    return;
  }
  const timing = token.context.innerStageTimings[token.stage];
  if (timing?.generation === token.generation) {
    timing.completedAtMs ??= Date.now();
  }
  if (
    token.context.activeInnerStage !== token.stage
    || token.context.activeInnerStageGeneration !== token.generation
  ) {
    return;
  }
  if (failed) {
    token.context.terminalInnerStage = token.stage;
  }
  token.context.activeInnerStage = null;
  token.context.activeInnerStageStartedAtMs = null;
}

function finishHostedGcpKmsAuthRefreshContext(
  context: HostedGcpAuthRefreshContext,
): void {
  const activeStage = context.activeInnerStage;
  if (activeStage) {
    const timing = context.innerStageTimings[activeStage];
    if (timing?.generation === context.activeInnerStageGeneration) {
      timing.completedAtMs ??= Date.now();
    }
  }
  context.activeInnerStage = null;
  context.activeInnerStageStartedAtMs = null;
}

function finishHostedGcpKmsTransportSharedAuthStage(
  value: unknown,
  stage: HostedGcpKmsFailureStage,
  failed: boolean,
): void {
  const config = isRecord(value) ? Reflect.get(value, "config") : null;
  const pairedToken = isRecord(config)
    ? hostedGcpAuthRequestStageTokens.get(config)
    : undefined;
  const context = hostedGcpAuthRefreshContext.getStore();
  const activeToken = isHostedGcpKmsInnerAuthFailureStage(stage)
    && context?.activeInnerStage === stage
    ? {
        context,
        generation: context.activeInnerStageGeneration,
        stage,
      }
    : null;
  const token = pairedToken ?? activeToken;
  if (!token) {
    return;
  }
  if (isRecord(config)) {
    hostedGcpAuthRequestStageTokens.delete(config);
  }
  finishHostedGcpKmsSharedAuthStage(token, failed);
}

function markHostedGcpKmsAttemptFailureStage(
  stage: HostedGcpKmsAttemptFailureStage,
): void {
  const diagnostics = hostedGcpKmsAttemptDiagnosticsContext.getStore();
  if (diagnostics) {
    diagnostics.lastFailureStage = stage;
  }
}

function readHostedGcpKmsFailureStage(input: {
  attemptContext: HostedGcpKmsAttemptContext;
  preferActiveAuthStage: boolean;
}): HostedGcpKmsFailureStage {
  if (input.preferActiveAuthStage) {
    const activeAuthStage = readHostedGcpKmsActiveAuthFailureStage(
      input.attemptContext.diagnostics,
    );
    if (activeAuthStage) {
      return activeAuthStage;
    }
  }
  return input.attemptContext.diagnostics.sharedAuthRefreshContext
    ?.terminalInnerStage
    ?? input.attemptContext.diagnostics.lastFailureStage
    ?? "kms_rpc";
}

function readHostedGcpKmsActiveAuthFailureStage(
  diagnostics: HostedGcpKmsAttemptDiagnostics,
): HostedGcpKmsFailureStage | null {
  const now = Date.now();
  const sharedContext = diagnostics.sharedAuthRefreshContext;
  const sharedStageAgeMs = sharedContext?.activeInnerStageStartedAtMs === null
      || sharedContext?.activeInnerStageStartedAtMs === undefined
    ? null
    : now - sharedContext.activeInnerStageStartedAtMs;
  if (
    sharedContext
    && sharedContext.activeInnerStage
    && sharedContext.activeInnerStageStartedAtMs !== null
    && sharedStageAgeMs !== null
    && sharedStageAgeMs >= 0
    && sharedStageAgeMs <= HOSTED_GCP_KMS_DECRYPT_TIMEOUT_MS
    && now <= sharedContext.deadlineAtMs + HOSTED_GCP_KMS_OPERATION_TIMEOUT_MS
  ) {
    return sharedContext.activeInnerStage;
  }
  if (diagnostics.stageStartedAtMs.auth_refresh_wait.length > 0) {
    return "auth_refresh_wait";
  }
  return null;
}

function startHostedGcpKmsStage(stage: HostedGcpKmsAttemptFailureStage): void {
  const diagnostics = hostedGcpKmsAttemptDiagnosticsContext.getStore();
  if (!diagnostics) {
    return;
  }
  diagnostics.stageStartedAtMs[stage].push(Date.now());
}

function finishHostedGcpKmsStage(stage: HostedGcpKmsAttemptFailureStage): void {
  const diagnostics = hostedGcpKmsAttemptDiagnosticsContext.getStore();
  if (!diagnostics) {
    return;
  }
  const startedAtMs = diagnostics.stageStartedAtMs[stage].pop();
  if (startedAtMs === undefined) {
    return;
  }
  diagnostics.stageDurationsMs[stage] +=
    readHostedGcpKmsBoundedElapsedMs(startedAtMs, Date.now());
}

function logHostedGcpKmsProviderResponse(input: {
  attempt: number;
  attemptContext: HostedGcpKmsAttemptContext;
  context: HostedGcpKmsOperationContext;
  maxAttempts: number;
  operation: HostedGcpKmsOperation;
  requestMetrics: HostedGcpKmsRequestMetrics;
}): void {
  if (input.attempt === 1 && readHostedGcpKmsBoundedElapsedMs(
    input.attemptContext.diagnostics.startedAtMs,
    Date.now(),
  ) < HOSTED_GCP_KMS_SLOW_RESPONSE_MS) {
    return;
  }
  const description = input.attempt > 1
    ? "Hosted Google Cloud KMS decrypt provider response received after retry."
    : "Hosted Google Cloud KMS slow provider response received.";
  const diagnosticDetails = buildHostedGcpKmsAttemptLogDetails({
    ...input,
    providerReason: "RESPONSE_RECEIVED",
  });
  console.info(
    description,
    {
      ...diagnosticDetails,
      completionStage: "kms_rpc",
      outcome: "provider_response_received",
    },
  );
}

function buildHostedGcpKmsAttemptLogDetails(input: {
  attempt: number;
  attemptContext: HostedGcpKmsAttemptContext;
  context: HostedGcpKmsOperationContext;
  failureStage?: HostedGcpKmsFailureStage;
  maxAttempts: number;
  operation: HostedGcpKmsOperation;
  providerReason: string;
  requestMetrics: HostedGcpKmsRequestMetrics;
}): Record<string, boolean | number | string> {
  const now = Date.now();
  const stageDurationsMs = {
    ...input.attemptContext.diagnostics.stageDurationsMs,
  };
  for (
    const stage of Object.keys(stageDurationsMs) as HostedGcpKmsAttemptFailureStage[]
  ) {
    for (const startedAtMs of input.attemptContext.diagnostics.stageStartedAtMs[stage]) {
      stageDurationsMs[stage] += readHostedGcpKmsBoundedElapsedMs(startedAtMs, now);
    }
  }
  const sharedAuthRefreshContext =
    input.attemptContext.diagnostics.sharedAuthRefreshContext;
  return {
    additionalAuthenticatedDataBytes:
      input.requestMetrics.additionalAuthenticatedDataBytes ?? 0,
    aggregateRemainingMs: Math.max(0, input.context.deadlineAtMs - now),
    aggregateTimeoutMs: input.context.timeoutMs,
    attempt: input.attempt,
    attemptElapsedMs: readHostedGcpKmsBoundedElapsedMs(
      input.attemptContext.diagnostics.startedAtMs,
      now,
    ),
    attemptTimeoutMs: input.attemptContext.timeoutMs,
    authRefreshWaitElapsedMs: stageDurationsMs.auth_refresh_wait,
    ...(input.failureStage ? { failureStage: input.failureStage } : {}),
    kmsRpcElapsedMs: stageDurationsMs.kms_rpc,
    maxAttempts: input.maxAttempts,
    operation: input.operation,
    operationElapsedMs: readHostedGcpKmsBoundedElapsedMs(input.context.startedAtMs, now),
    providerReason: input.providerReason,
    providerPayloadBytes: input.requestMetrics.providerPayloadBytes,
    retryBackoffElapsedMs: stageDurationsMs.retry_backoff,
    sdkInitializeElapsedMs: stageDurationsMs.sdk_initialize,
    serviceAccountImpersonationElapsedMs:
      readHostedGcpKmsSharedAuthStageElapsedMs({
        attemptStartedAtMs: input.attemptContext.diagnostics.startedAtMs,
        context: sharedAuthRefreshContext,
        now,
        stage: "service_account_impersonation",
      }),
    stsExchangeElapsedMs: readHostedGcpKmsSharedAuthStageElapsedMs({
      attemptStartedAtMs: input.attemptContext.diagnostics.startedAtMs,
      context: sharedAuthRefreshContext,
      now,
      stage: "sts_exchange",
    }),
    subjectTokenElapsedMs: readHostedGcpKmsSharedAuthStageElapsedMs({
      attemptStartedAtMs: input.attemptContext.diagnostics.startedAtMs,
      context: sharedAuthRefreshContext,
      now,
      stage: "subject_token",
    }),
    workloadIdentityRefreshObserved:
      (sharedAuthRefreshContext?.activeInnerStageGeneration ?? 0) > 0,
  };
}

function readHostedGcpKmsSharedAuthStageElapsedMs(input: {
  attemptStartedAtMs: number;
  context: HostedGcpAuthRefreshContext | null;
  now: number;
  stage: HostedGcpKmsInnerAuthFailureStage;
}): number {
  const timing = input.context?.innerStageTimings[input.stage];
  if (!timing) {
    return 0;
  }
  const startedAtMs = Math.max(timing.startedAtMs, input.attemptStartedAtMs);
  const completedAtMs = Math.min(timing.completedAtMs ?? input.now, input.now);
  return completedAtMs > startedAtMs
    ? readHostedGcpKmsBoundedElapsedMs(startedAtMs, completedAtMs)
    : 0;
}

function readHostedGcpKmsBoundedElapsedMs(startedAtMs: number, now: number): number {
  const elapsedMs = now - startedAtMs;
  return Number.isSafeInteger(elapsedMs) && elapsedMs > 0
    ? Math.min(elapsedMs, HOSTED_GCP_KMS_DECRYPT_TIMEOUT_MS)
    : 0;
}

function createAuthRefreshContext(owner: object): HostedGcpAuthRefreshContext {
  const signal = AbortSignal.timeout(HOSTED_GCP_KMS_OPERATION_TIMEOUT_MS);
  return {
    activeInnerStage: null,
    activeInnerStageGeneration: 0,
    activeInnerStageStartedAtMs: null,
    deadlineAtMs: Date.now() + HOSTED_GCP_KMS_OPERATION_TIMEOUT_MS,
    innerStageTimings: {
      service_account_impersonation: null,
      sts_exchange: null,
      subject_token: null,
    },
    owner,
    signal,
    terminalInnerStage: null,
  };
}

function remainingAuthRefreshTimeoutMs(context: HostedGcpAuthRefreshContext): number {
  const remaining = context.deadlineAtMs - Date.now();
  if (remaining <= 0 || context.signal.aborted) {
    throw createOperationTimeoutError();
  }
  return Math.max(1, remaining);
}

function remainingOperationTimeoutMs(context: HostedGcpKmsOperationContext): number {
  const remaining = context.deadlineAtMs - Date.now();
  if (remaining <= 0 || context.deadlineSignal.aborted) {
    throw createOperationTimeoutError();
  }
  return Math.max(1, remaining);
}

function throwIfOperationAborted(context: HostedGcpKmsOperationContext): void {
  if (context.callerSignal?.aborted) {
    throw createCallerAbortError();
  }
  if (context.deadlineSignal.aborted) {
    throw createOperationTimeoutError();
  }
}

function throwIfProviderAttemptAborted(
  context: HostedGcpKmsOperationContext,
  attempt: HostedGcpKmsAttemptContext,
): void {
  throwIfOperationAborted(context);
  if (attempt.deadlineSignal.aborted) {
    throw createOperationTimeoutError();
  }
}

function throwIfCallerAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw createCallerAbortError();
  }
}

function createCallerAbortError(): DOMException {
  return new DOMException("Google Cloud KMS operation was aborted by the caller.", "AbortError");
}

function createOperationTimeoutError(): DOMException {
  return new DOMException("Google Cloud KMS operation exceeded its deadline.", "TimeoutError");
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return true;
  }
  if (!isRecord(error)) {
    return false;
  }
  return error.code === 4
    || error.code === "DEADLINE_EXCEEDED"
    || error.status === "DEADLINE_EXCEEDED";
}

function isUnavailableError(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }
  return error.code === 14
    || error.code === "UNAVAILABLE"
    || error.status === "UNAVAILABLE";
}

function createDecryptRetryDelayMs(): number {
  return HOSTED_GCP_KMS_DECRYPT_RETRY_MIN_DELAY_MS
    + Math.floor(Math.random() * (HOSTED_GCP_KMS_DECRYPT_RETRY_JITTER_MS + 1));
}

async function waitForOperationRetryDelay(input: {
  context: HostedGcpKmsOperationContext;
  delayMs: number;
}): Promise<void> {
  throwIfOperationAborted(input.context);
  if (remainingOperationTimeoutMs(input.context) <= input.delayMs) {
    throw createOperationTimeoutError();
  }

  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      input.context.signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      try {
        throwIfOperationAborted(input.context);
        reject(createOperationTimeoutError());
      } catch (error) {
        reject(error);
      }
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, input.delayMs);
    input.context.signal.addEventListener("abort", onAbort, { once: true });
  });
  throwIfOperationAborted(input.context);
}

function createProviderError(
  operation: HostedGcpKmsOperation,
  error: unknown,
): HostedGcpKmsProviderError {
  const status = readProviderHttpStatus(error);
  return new HostedGcpKmsProviderError({
    operation,
    providerReason: readProviderReason(error, status),
    status,
  });
}

function readProviderReason(error: unknown, status: number | null): string {
  if (!isRecord(error)) {
    return status === null ? "UNKNOWN" : `http_${status}`;
  }
  if (typeof error.code === "number") {
    const reason = GRPC_STATUS_REASONS.get(error.code);
    if (reason) {
      return reason;
    }
  }
  for (const candidate of [error.code, error.status]) {
    if (typeof candidate === "string") {
      const normalized = candidate.trim().toUpperCase();
      if (GOOGLE_RPC_STATUS_REASONS.has(normalized)) {
        return normalized;
      }
    }
  }
  return status === null ? "UNKNOWN" : `http_${status}`;
}

function readProviderHttpStatus(error: unknown): number | null {
  if (!isRecord(error)) {
    return null;
  }
  const directStatus = normalizeHttpStatus(error.status);
  if (directStatus !== null) {
    return directStatus;
  }
  if (isRecord(error.response)) {
    return normalizeHttpStatus(error.response.status);
  }
  return null;
}

function normalizeHttpStatus(value: unknown): number | null {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= 100
    && value <= 599
    ? value
    : null;
}

async function waitForAbortablePromise<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    cancelPromise(promise);
    throw new DOMException("Google operation was aborted.", "AbortError");
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      cancelPromise(promise);
      reject(new DOMException("Google operation was aborted.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

function cancelPromise<T>(promise: Promise<T>): void {
  if ("cancel" in promise && typeof promise.cancel === "function") {
    promise.cancel();
  }
}

function requireVerifiedFlag(
  value: boolean | null,
  operation: HostedGcpKmsOperation,
  check: string,
): void {
  if (value !== true) {
    throw new HostedGcpKmsIntegrityError({ check, operation });
  }
}

function requireMatchingCrc32c(
  value: Uint8Array,
  reportedCrc32c: number | null,
  operation: HostedGcpKmsOperation,
  check: string,
): void {
  if (reportedCrc32c === null || reportedCrc32c !== crc32c(value)) {
    throw new HostedGcpKmsIntegrityError({ check, operation });
  }
}

function crc32c(value: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of value) {
    crc = CRC32C_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const CRC32C_TABLE = createCrc32cTable();

function createCrc32cTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1
        ? 0x82f63b78 ^ (value >>> 1)
        : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
}

function normalizeRestBytes(value: unknown): Uint8Array | null {
  if (
    typeof value !== "string"
    || value.length > Math.ceil(GCP_KMS_MAX_CIPHERTEXT_BYTES / 3) * 4
    || !BASE64_PATTERN.test(value)
  ) {
    return null;
  }
  const decoded = new Uint8Array(Buffer.from(value, "base64"));
  if (encodeBase64(decoded) !== value) {
    decoded.fill(0);
    return null;
  }
  return decoded;
}

function normalizeRestCrc32c(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 && value <= 0xffffffff ? value : null;
  }
  if (typeof value === "string" && /^[0-9]{1,10}$/u.test(value)) {
    const parsed = Number(value);
    return parsed <= 0xffffffff ? parsed : null;
  }
  return null;
}

function normalizeRestString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function normalizeRestBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function claimResponseBytes(
  value: Uint8Array | null,
  maxBytes: number,
  allowEmpty: boolean,
  label: string,
  operation: HostedGcpKmsOperation,
): OwnedBytes {
  if (!(value instanceof Uint8Array)) {
    throw new HostedGcpKmsIntegrityError({
      check: `${label.replaceAll(" ", "_").toLowerCase()}_missing`,
      operation,
    });
  }
  try {
    if ((!allowEmpty && value.byteLength === 0) || value.byteLength > maxBytes) {
      throw new HostedGcpKmsIntegrityError({
        check: `${label.replaceAll(" ", "_").toLowerCase()}_size`,
        operation,
      });
    }
    return new Uint8Array(value);
  } finally {
    value.fill(0);
  }
}

export function normalizeGcpKmsCryptoKeyName(value: string): string {
  return normalizeKmsCryptoKeyName(value, "GCP KMS keyName");
}

function normalizeKmsCryptoKeyName(value: string, label: string): string {
  const trimmed = requireExactString(value, label);
  if (GCP_KMS_CRYPTO_KEY_NAME_PATTERN.test(trimmed)) {
    return trimmed;
  }
  const versionMatch = GCP_KMS_CRYPTO_KEY_VERSION_NAME_PATTERN.exec(trimmed);
  if (versionMatch?.[1]) {
    return versionMatch[1];
  }
  throw new ContractValidationError(`${label} must be an exact CryptoKey or CryptoKeyVersion resource name.`);
}

function requireKmsCryptoKeyName(value: unknown, label: string): string {
  const exact = requireExactString(value, label);
  if (!GCP_KMS_CRYPTO_KEY_NAME_PATTERN.test(exact)) {
    throw new TypeError(`${label} must be an exact CryptoKey resource name.`);
  }
  return exact;
}

function requireKmsCryptoKeyVersionName(value: unknown, label: string): string {
  const exact = requireExactString(value, label);
  if (!GCP_KMS_CRYPTO_KEY_VERSION_NAME_PATTERN.test(exact)) {
    throw new TypeError(`${label} must be an exact CryptoKeyVersion resource name.`);
  }
  return exact;
}

function requireResponseKmsCryptoKeyVersionName(
  value: unknown,
  operation: HostedGcpKmsOperation,
): string {
  try {
    return requireKmsCryptoKeyVersionName(value, "GCP KMS response name");
  } catch {
    throw new HostedGcpKmsIntegrityError({
      check: "response_key_version_name",
      operation,
    });
  }
}

function cryptoKeyParentName(versionName: string): string {
  const match = GCP_KMS_CRYPTO_KEY_VERSION_NAME_PATTERN.exec(versionName);
  if (!match?.[1]) {
    throw new ContractValidationError("GCP KMS CryptoKeyVersion resource name is invalid.");
  }
  return match[1];
}

function readRequiredExactEnv(source: NodeJS.ProcessEnv, key: string): string {
  const value = readOptionalExactEnv(source, key);
  if (!value) {
    throw new TypeError(`${key} must be configured for hosted crypto GCP KMS.`);
  }
  return value;
}

function readOptionalExactEnv(source: NodeJS.ProcessEnv, key: string): string | null {
  const value = source[key];
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  return requireExactString(value, key);
}

function hasConfiguredEnvValue(source: NodeJS.ProcessEnv, key: string): boolean {
  const value = source[key];
  return typeof value === "string" && value.length > 0;
}

function readOptionalEnv(source: NodeJS.ProcessEnv, key: string): string | null {
  const value = source[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function requireExactString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
    throw new TypeError(`${label} must be a non-empty exact string without surrounding whitespace.`);
  }
  return value;
}

function requirePattern(value: string, pattern: RegExp, label: string): string {
  const exact = requireExactString(value, label);
  if (!pattern.test(exact)) {
    throw new TypeError(`${label} is invalid.`);
  }
  return exact;
}

function requireWorkloadIdentityId(value: string, label: string): string {
  const id = requirePattern(value, GCP_WORKLOAD_ID_PATTERN, label);
  if (id.startsWith(GCP_RESERVED_WORKLOAD_ID_PREFIX)) {
    throw new TypeError(`${label} uses a reserved Google prefix.`);
  }
  return id;
}

function requireOpaqueCredential(value: string, label: string): string {
  const exact = requireExactString(value, label);
  if (Buffer.byteLength(exact, "utf8") > GCP_TOKEN_MAX_BYTES || /[\u0000-\u0020\u007f]/u.test(exact)) {
    throw new TypeError(`${label} is invalid.`);
  }
  return exact;
}

function requireCompactJwt(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new ContractValidationError(`${label} is invalid.`);
  }
  const exact = requireOpaqueCredential(value, label);
  if (!COMPACT_JWT_PATTERN.test(exact)) {
    throw new ContractValidationError(`${label} must be a compact JWT.`);
  }
  return exact;
}

function readExactHttpsUrl(value: string, pathname: string, label: string): URL {
  const exact = requireExactString(value, label);
  let url: URL;
  try {
    url = new URL(exact);
  } catch {
    throw new TypeError(`${label} must be an exact HTTPS URL.`);
  }
  if (
    url.protocol !== "https:"
    || url.username.length > 0
    || url.password.length > 0
    || url.hostname.length === 0
    || url.pathname !== pathname
    || url.search.length > 0
    || url.hash.length > 0
  ) {
    throw new TypeError(`${label} must be an exact HTTPS URL with path ${pathname}.`);
  }
  return url;
}

function requirePort(value: string, label: string): number {
  if (!/^[0-9]{1,5}$/u.test(value)) {
    throw new TypeError(`${label} port is invalid.`);
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new TypeError(`${label} port is invalid.`);
  }
  return port;
}

function encodeBoundedUtf8(value: unknown, maxBytes: number, label: string): OwnedBytes {
  if (typeof value !== "string") {
    throw new ContractValidationError(`${label} must be a string.`);
  }
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new ContractValidationError(`${label} exceeds ${maxBytes} bytes.`);
  }
  return new TextEncoder().encode(value);
}

function copyBoundedBytes(value: unknown, maxBytes: number, label: string): OwnedBytes {
  if (!(value instanceof Uint8Array)) {
    throw new ContractValidationError(`${label} must be bytes.`);
  }
  if (value.byteLength > maxBytes) {
    throw new ContractValidationError(`${label} exceeds ${maxBytes} bytes.`);
  }
  return new Uint8Array(value);
}

function encodeBase64(value: Uint8Array): string {
  return Buffer.from(value).toString("base64");
}

function decodeBoundedBase64(value: unknown, maxBytes: number, label: string): OwnedBytes {
  if (typeof value !== "string" || value.length === 0) {
    throw new ContractValidationError(`${label} must be canonical base64.`);
  }
  if (value.length > Math.ceil(maxBytes / 3) * 4) {
    throw new ContractValidationError(`${label} exceeds ${maxBytes} bytes.`);
  }
  if (!BASE64_PATTERN.test(value)) {
    throw new ContractValidationError(`${label} must be canonical base64.`);
  }
  const decoded = new Uint8Array(Buffer.from(value, "base64"));
  if (decoded.byteLength === 0 || decoded.byteLength > maxBytes) {
    decoded.fill(0);
    throw new ContractValidationError(`${label} exceeds ${maxBytes} bytes.`);
  }
  if (encodeBase64(decoded) !== value) {
    decoded.fill(0);
    throw new ContractValidationError(`${label} must be canonical base64.`);
  }
  return decoded;
}

function parseLocalP256PrivateJwk(value: string, label: string): JsonWebKey {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new TypeError(`${label} must be valid P-256 EC private JWK JSON.`);
  }
  if (!isRecord(parsed)) {
    throw new TypeError(`${label} must be a P-256 EC private JWK.`);
  }
  if (
    parsed.kty !== "EC"
    || parsed.crv !== "P-256"
    || typeof parsed.x !== "string"
    || typeof parsed.y !== "string"
    || typeof parsed.d !== "string"
    || parsed.x.length === 0
    || parsed.y.length === 0
    || parsed.d.length === 0
  ) {
    throw new TypeError(`${label} must be a P-256 EC private JWK.`);
  }
  return {
    crv: "P-256",
    d: parsed.d,
    kty: "EC",
    x: parsed.x,
    y: parsed.y,
  };
}

function decodeFixedBase64Key(value: string, label: string): OwnedBytes {
  const decoded = decodeBoundedBase64(value, LOCAL_KMS_KEY_BYTES, label);
  if (decoded.byteLength !== LOCAL_KMS_KEY_BYTES) {
    decoded.fill(0);
    throw new TypeError(`${label} must decode to exactly ${LOCAL_KMS_KEY_BYTES} bytes.`);
  }
  return decoded;
}

function localKmsAad(input: {
  additionalAuthenticatedData: string;
  keyName: string;
}): OwnedBytes {
  return encodeBoundedUtf8(
    JSON.stringify({
      additionalAuthenticatedData: input.additionalAuthenticatedData,
      keyName: input.keyName,
      schema: "murph.hosted-local-kms.v1",
    }),
    GCP_KMS_MAX_PLAINTEXT_AND_AAD_BYTES,
    "Local KMS additionalAuthenticatedData",
  );
}

function localKmsMacInput(input: {
  data: Uint8Array;
  keyVersionName: string;
}): OwnedBytes {
  const domain = new TextEncoder().encode(
    `${input.keyVersionName}\u0000murph.hosted-local-kms.mac.v1\u0000`,
  );
  try {
    return concatBytes(domain, input.data);
  } finally {
    domain.fill(0);
  }
}

function concatBytes(left: Uint8Array, right: Uint8Array): OwnedBytes {
  const out = new Uint8Array(left.byteLength + right.byteLength);
  out.set(left, 0);
  out.set(right, left.byteLength);
  return out;
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGoogleAuthTransport(value: unknown): value is OAuth2Client["transporter"] {
  if (!isRecord(value)) {
    return false;
  }
  const interceptors = Reflect.get(value, "interceptors");
  if (!isRecord(interceptors)) {
    return false;
  }
  const request = Reflect.get(interceptors, "request");
  return isRecord(request) && typeof Reflect.get(request, "add") === "function";
}

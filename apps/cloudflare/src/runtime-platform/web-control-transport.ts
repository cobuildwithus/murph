import { HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_SNAPSHOT_BYTES_HEADER } from "@murphai/device-syncd/hosted-runtime";
import { emitHostedExecutionStructuredLog, type HostedExecutionStructuredLogDetails } from "@murphai/hosted-execution";

import { CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS } from "../internal-hosts.ts";
import {
  assertAllowedHostedRunnerWebControlRoute,
  HostedWebControlRouteNotAllowlistedError,
  readHostedRunnerWebControlRoute,
  type HostedRunnerWebControlOperation,
  type HostedRunnerWebControlRoute,
} from "../runner-outbound/shared-web-control-policy.ts";
export {
  bindHostedRunnerWebControlRoutePath,
  createHostedRunnerDeviceSyncConnectLinkRoute,
  HOSTED_RUNNER_WEB_CONTROL_ROUTES,
} from "../runner-outbound/shared-web-control-policy.ts";
import {
  HOSTED_RUNTIME_ATTEMPT_ID_HEADER,
  HOSTED_RUNTIME_LEASE_GENERATION_HEADER,
  HOSTED_RUNTIME_WORKSPACE_VERSION_HEADER,
  HOSTED_WEB_CONTROL_FORWARDED_RESPONSE_HEADER,
} from "../runner-outbound/headers.ts";
import {
  fetchHostedExecutionWebControlPlaneResponse,
  readHostedSnapshotResponseHeaderMetadata,
} from "../web-control-plane.ts";
import type { HostedWebCallbackSigningEnvironment } from "../web-callback-auth.ts";
import {
  HOSTED_RUNTIME_ASSISTANT_ASK_DIAGNOSTIC_CODE_HEADER,
  HOSTED_RUNTIME_ASSISTANT_ASK_REQUEST_ID_HEADER,
  isHostedRuntimeAssistantAskDiagnosticCode,
  isHostedRuntimeAssistantAskRequestId,
} from "@murphai/hosted-execution/runtime-control";
import {
  HostedRuntimeControlPlaneFetchError,
  HOSTED_REPLAY_SAFE_READ_RETRY_ATTEMPTS,
  combineAbortSignalsWithCleanup,
  isRetryableHostedRuntimeReplaySafeReadTransportError,
  isRetryableHostedWebControlReadError,
  shouldPreserveHostedRuntimeFetchError,
  sleepHostedReplaySafeReadRetryDelay,
} from "./control-plane-fetch.ts";
import { buildHostedRuntimeSafeErrorMetadata } from "./diagnostics.ts";
import { fetchHostedResponse } from "./hosted-http.ts";
import { readHostedRuntimeResponseBodyChunks } from "./hosted-response-body.ts";
import {
  isHostedRuntimeInternalAuthorityRejectedError,
  requireHostedRuntimeWriteFenceHeaders,
  type HostedWorkspaceCheckpointBridgeAuthority,
} from "./authority-headers.ts";

type HostedWebControlTransportConfig =
  | {
    callbackSigning: HostedWebCallbackSigningEnvironment;
    mode: "direct";
    webControlBaseUrl: string;
    workspaceCheckpointBridge: HostedWorkspaceCheckpointBridgeAuthority | null;
  }
  | {
    mode: "proxy";
  };

export interface HostedWebControlPreflightRejection {
  method: "GET" | "POST";
  operation: HostedRunnerWebControlOperation;
  transport: HostedWebControlTransportConfig["mode"];
}

export type HostedWebControlTransport = HostedWebControlTransportConfig & {
  reportPreflightRejection?: (
    rejection: HostedWebControlPreflightRejection,
  ) => Promise<void>;
};

export interface HostedThreadRouteAuthorityResponseMetadata {
  responseBodyBytes: number;
  responseBodyShape: "empty" | "null" | "array" | "scalar" | "object";
  responseMimeCategory: ReturnType<typeof readHostedWebControlResponseMimeCategory>;
  responseStatus: number;
}

interface HostedWebControlPlaneJsonRequest {
  acceptedStatuses?: readonly number[];
  body?: unknown;
  boundUserId: string;
  description: string;
  fetchImpl: typeof fetch;
  headers?: Headers;
  preserveInitialFailureOnReplayFailure?: boolean;
  replayOnceOnRetryableFailure?: boolean;
  replayOnceOnTruncatedJson?: boolean;
  route: HostedRunnerWebControlRoute;
  routeAuthorityResponseMetadata?: Partial<HostedThreadRouteAuthorityResponseMetadata>;
  sensitiveResponseBody?: {
    maxBytes: number;
  };
  signal?: AbortSignal | null;
  timeoutMs: number;
  transport: HostedWebControlTransport;
}

export class HostedWebControlPlaneResponseError extends Error {
  readonly code: string | undefined;
  readonly context: {
    requestId?: string;
    retryable?: boolean;
    status: number;
    statusCode: number;
  };
  // The control plane's own message, kept apart from the formatted `message` so
  // a caller can quote it without the transport's description and status prefix.
  readonly detail: string | undefined;
  readonly requestId: string | undefined;
  readonly retryable: boolean | undefined;
  readonly status: number;
  readonly statusCode: number;
  readonly forwardedFromWeb: boolean;

  constructor(input: {
    code?: string | undefined;
    description: string;
    message?: string | undefined;
    requestId?: string | undefined;
    retryable?: boolean | undefined;
    status: number;
    forwardedFromWeb: boolean;
  }) {
    super(formatHostedWebControlPlaneResponseErrorMessage(input));
    this.name = "HostedWebControlPlaneResponseError";
    this.code = input.code;
    this.detail = input.message?.trim() || undefined;
    this.requestId = input.requestId;
    this.retryable = input.retryable;
    this.status = input.status;
    this.statusCode = input.status;
    this.forwardedFromWeb = input.forwardedFromWeb;
    this.context = {
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(typeof input.retryable === "boolean" ? { retryable: input.retryable } : {}),
      status: input.status,
      statusCode: input.status,
    };
  }
}

class HostedWebControlPlaneIncompleteSnapshotResponseError extends Error {
  readonly code = "HOSTED_WEB_CONTROL_INCOMPLETE_SNAPSHOT_RESPONSE" as const;

  constructor(description: string) {
    super(`${description} returned an incomplete snapshot response.`);
    this.name = "HostedWebControlPlaneIncompleteSnapshotResponseError";
  }
}

class HostedWebControlPlaneTruncatedJsonResponseError extends Error {
  readonly code = "HOSTED_WEB_CONTROL_TRUNCATED_JSON_RESPONSE" as const;
  readonly finalError: Error;

  constructor(description: string, finalError: Error) {
    super(`${description} returned truncated JSON.`);
    this.name = "HostedWebControlPlaneTruncatedJsonResponseError";
    this.finalError = finalError;
  }
}

class HostedWebControlPlaneSensitiveResponseInvalidJsonError extends Error {
  readonly code = "HOSTED_WEB_CONTROL_SENSITIVE_RESPONSE_INVALID_JSON" as const;

  constructor(description: string) {
    super(`${description} returned invalid JSON.`);
    this.name = "HostedWebControlPlaneSensitiveResponseInvalidJsonError";
  }
}

async function assertAllowedHostedWebControlPreflight(input: {
  route: HostedRunnerWebControlRoute;
  transport: HostedWebControlTransport;
}): Promise<void> {
  try {
    assertAllowedHostedRunnerWebControlRoute(input.route);
    return;
  } catch (error) {
    if (!(error instanceof HostedWebControlRouteNotAllowlistedError)) {
      throw error;
    }
    try {
      await input.transport.reportPreflightRejection?.({
        method: input.route.method,
        operation: error.operation,
        transport: input.transport.mode,
      });
    } catch {
      // Best-effort telemetry must never replace the fail-closed policy error.
    }
    throw error;
  }
}

export function resolveHostedWebControlTransport(input: {
  webCallbackSigning: HostedWebCallbackSigningEnvironment | null;
  webControlBaseUrl: string | null;
  workspaceCheckpointBridge: HostedWorkspaceCheckpointBridgeAuthority | null;
}): HostedWebControlTransport | null {
  if (input.webControlBaseUrl && input.webCallbackSigning) {
    return {
      callbackSigning: input.webCallbackSigning,
      mode: "direct",
      webControlBaseUrl: input.webControlBaseUrl,
      workspaceCheckpointBridge: input.workspaceCheckpointBridge,
    };
  }

  if (input.workspaceCheckpointBridge) {
    return {
      mode: "proxy",
    };
  }

  return null;
}
export async function fetchReplaySafeHostedWebControlPlaneJson(input: {
  body?: unknown;
  boundUserId: string;
  description: string;
  fetchImpl: typeof fetch;
  headers?: Headers;
  route: HostedRunnerWebControlRoute;
  signal?: AbortSignal | null;
  timeoutMs: number;
  transport: HostedWebControlTransport;
}): Promise<unknown> {
  assertReplaySafeHostedWebControlRetryRoute(input.route);

  let attempt = 0;
  let lastError: unknown;

  while (attempt < HOSTED_REPLAY_SAFE_READ_RETRY_ATTEMPTS) {
    try {
      return await fetchHostedWebControlPlaneJson(input);
    } catch (error) {
      attempt += 1;
      lastError = error;
      if (
        input.signal?.aborted
        || attempt >= HOSTED_REPLAY_SAFE_READ_RETRY_ATTEMPTS
        || !isRetryableHostedWebControlReadError(error)
      ) {
        throw error;
      }

      await sleepHostedReplaySafeReadRetryDelay();
      if (input.signal?.aborted) {
        throw input.signal.reason;
      }
    }
  }

  throw lastError;
}

function assertReplaySafeHostedWebControlRetryRoute(
  route: HostedRunnerWebControlRoute,
): void {
  if (
    route.operation !== "mailbox_fetch"
    && route.operation !== "mailbox_payload_fetch"
  ) {
    throw new TypeError("Hosted web-control retry is only allowed for hosted mailbox reads.");
  }
}

export async function fetchHostedWebControlPlaneJson(
  input: HostedWebControlPlaneJsonRequest,
): Promise<unknown> {
  if (input.replayOnceOnRetryableFailure !== true) {
    return await fetchHostedWebControlPlaneJsonAttempt(input);
  }

  const deadlineMs = Date.now() + input.timeoutMs;
  let initialFailure: unknown;
  try {
    return await fetchHostedWebControlPlaneJsonAttempt({
      ...input,
      timeoutMs: Math.max(0, deadlineMs - Date.now()),
    });
  } catch (error) {
    if (
      input.signal?.aborted
      || !isRetryableHostedWebControlExactReplayError(error)
      || Date.now() >= deadlineMs
    ) {
      throw unwrapHostedWebControlReplayError(error);
    }
    initialFailure = error;
  }

  try {
    return await fetchHostedWebControlPlaneJsonAttempt({
      ...input,
      timeoutMs: Math.max(0, deadlineMs - Date.now()),
    });
  } catch (error) {
    if (input.signal?.aborted) {
      throw input.signal.reason ?? error;
    }
    if (input.preserveInitialFailureOnReplayFailure === true) {
      throw unwrapHostedWebControlReplayError(initialFailure);
    }
    throw unwrapHostedWebControlReplayError(error);
  }
}

async function fetchHostedWebControlPlaneJsonAttempt(
  input: HostedWebControlPlaneJsonRequest,
): Promise<unknown> {
  if (
    input.sensitiveResponseBody
    && (
      !Number.isSafeInteger(input.sensitiveResponseBody.maxBytes)
      || input.sensitiveResponseBody.maxBytes < 0
    )
  ) {
    throw new TypeError("Sensitive web-control response maxBytes must be a non-negative integer.");
  }

  await assertAllowedHostedWebControlPreflight({
    route: input.route,
    transport: input.transport,
  });
  const method = input.route.method;
  const route = readHostedRunnerWebControlRoute(input.route.path);
  const body = input.body === undefined ? undefined : JSON.stringify(input.body);
  const requestStartedAt = Date.now();
  const requestDeadlineMs = requestStartedAt + input.timeoutMs;
  const requestLogDetails = buildHostedWebControlRequestLogDetails({
    body,
    description: input.description,
    method,
    path: route.pathname,
    timeoutMs: input.timeoutMs,
    transport: input.transport,
  });

  emitHostedExecutionStructuredLog({
    component: "hosted.runtime.control-plane",
    details: requestLogDetails,
    message: "Hosted runtime control-plane request started.",
    phase: "runtime.starting",
    userId: input.boundUserId,
  });

  let response: Response;
  const directTimeoutSignal = input.transport.mode === "direct"
    ? AbortSignal.timeout(input.timeoutMs)
    : null;
  const directRequestSignal = directTimeoutSignal
    ? combineAbortSignalsWithCleanup(input.signal ?? null, directTimeoutSignal)
    : null;
  try {
    const directHeaders = input.transport.mode === "direct"
      ? await createHostedWebControlDirectHeaders({
        description: input.description,
        headers: input.headers,
        transport: input.transport,
      })
      : undefined;
    response = input.transport.mode === "direct"
      ? await fetchHostedExecutionWebControlPlaneResponse({
        baseUrl: input.transport.webControlBaseUrl,
        body,
        boundUserId: input.boundUserId,
        callbackSigning: input.transport.callbackSigning,
        fetchImpl: input.fetchImpl,
        headers: directHeaders,
        method,
        path: route.pathAndSearch,
        signal: directRequestSignal?.signal ?? null,
        timeoutMs: input.timeoutMs,
      })
      : await fetchHostedResponse({
        description: input.description,
        fetchImpl: input.fetchImpl,
        init: {
          ...(body === undefined ? {} : { body }),
          headers: createHostedWebControlProxyHeaders({
            headers: input.headers,
            hasJsonBody: body !== undefined,
          }),
          method,
        },
        redactedLogPath: createHostedWebControlLogPath(route.pathname),
        signal: input.signal ?? null,
        timeoutMs: input.timeoutMs,
        url: createHostedWebControlProxyUrl(route.pathAndSearch),
      });
  } catch (error) {
    const shouldPreserveError =
      shouldPreserveHostedRuntimeFetchError(error)
      || (
        error instanceof Error
        && error.message.startsWith(`${input.description} request failed`)
      );
    const loggedError = shouldPreserveError
      ? error
      : new HostedRuntimeControlPlaneFetchError({
        cause: error,
        description: input.description,
        signalState: {
          callerSignalAborted: input.signal?.aborted ?? false,
          requestSignalAborted: directRequestSignal?.signal.aborted ?? false,
          timeoutMs: input.timeoutMs,
          timeoutSignalAborted: directTimeoutSignal?.aborted ?? false,
        },
      });
    emitHostedExecutionStructuredLog({
      component: "hosted.runtime.control-plane",
      details: {
        ...requestLogDetails,
        durationMs: Date.now() - requestStartedAt,
        ...buildHostedRuntimeSafeErrorMetadata(loggedError),
      },
      level: "warn",
      message: "Hosted runtime control-plane request failed before response.",
      phase: "runtime.starting",
      userId: input.boundUserId,
    });

    if (isHostedRuntimeInternalAuthorityRejectedError(error)) {
      throw error;
    }

    if (shouldPreserveError) {
      throw error;
    }

    throw loggedError;
  } finally {
    directRequestSignal?.dispose();
  }

  emitHostedExecutionStructuredLog({
    component: "hosted.runtime.control-plane",
    details: {
      ...requestLogDetails,
      acceptedStatus: input.acceptedStatuses?.includes(response.status) ?? false,
      contentLengthPresent: response.headers.has("content-length"),
      contentTypePresent: response.headers.has("content-type"),
      durationMs: Date.now() - requestStartedAt,
      responseOk: response.ok,
      responseStatus: response.status,
    },
    message: "Hosted runtime control-plane response received.",
    phase: "runtime.starting",
    userId: input.boundUserId,
  });

  const snapshotBodyMetrics = input.route.operation === "device_sync_runtime_snapshot"
    ? { bytesRead: 0 }
    : undefined;
  const responseBodyMetrics = selectHostedWebControlResponseBodyMetrics(
    snapshotBodyMetrics,
    input,
  );
  const readResponseText = () => readHostedWebControlPlaneResponseText({
    bodyMetrics: responseBodyMetrics,
    description: input.description,
    maxBytes: input.sensitiveResponseBody?.maxBytes,
    response,
    signal: input.signal ?? null,
    timeoutMs: Math.max(0, requestDeadlineMs - Date.now()),
  });
  const acceptedStatus = input.acceptedStatuses?.includes(response.status) ?? false;
  if (!response.ok && !acceptedStatus) {
    let text = "";
    try {
      text = await readResponseText();
    } catch (error) {
      if (input.signal?.aborted) {
        throw input.signal.reason ?? error;
      }
      // The received status is authoritative even when its optional diagnostic
      // body is lost at transport.
    }
    const error = createHostedWebControlPlaneResponseError({
      description: input.description,
      detail: input.sensitiveResponseBody ? "" : text.trim(),
      diagnosticCode: readHostedAssistantAskDiagnosticCode(response.headers),
      forwardedFromWeb:
        response.headers.get(HOSTED_WEB_CONTROL_FORWARDED_RESPONSE_HEADER) === "1",
      requestId: readHostedAssistantAskRequestId(response.headers),
      status: response.status,
    });
    emitHostedExecutionStructuredLog({
      component: "assistant-delivery",
      details: {
        description: input.description,
        method,
        path: createHostedWebControlLogPath(route.pathname),
        responseOrigin: input.transport.mode === "direct"
          ? new URL(input.transport.webControlBaseUrl).origin
          : CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.webControlPlane,
        responseStatus: response.status,
        transport: input.transport.mode,
        userId: input.boundUserId,
      },
      error,
      level: "warn",
      message: "Hosted runtime control-plane response returned non-OK.",
      phase: "outbox",
      userId: input.boundUserId,
    });
    throw error;
  }

  const text = await readResponseText();
  return decodeHostedWebControlPlaneResponseJson({
    input,
    requestLogDetails,
    requestStartedAt,
    response,
    responseBodyMetrics,
    snapshotBodyMetrics,
    text,
  });
}

function decodeHostedWebControlPlaneResponseJson({
  input,
  requestLogDetails,
  requestStartedAt,
  response,
  responseBodyMetrics,
  snapshotBodyMetrics,
  text,
}: {
  input: HostedWebControlPlaneJsonRequest;
  requestLogDetails: HostedExecutionStructuredLogDetails;
  requestStartedAt: number;
  response: Response;
  responseBodyMetrics: { bytesRead: number } | undefined;
  snapshotBodyMetrics: { bytesRead: number } | undefined;
  text: string;
}): unknown {
  const empty = !text.trim();
  let payload: unknown = null;
  if (!empty) {
    try {
      payload = JSON.parse(text);
    } catch (error) {
      const responseMimeCategory = readHostedWebControlResponseMimeCategory(response.headers);
      const snapshotDetails = snapshotBodyMetrics
        ? describeHostedSnapshotResponseBody(response, snapshotBodyMetrics.bytesRead, "invalid_json")
        : undefined;
      emitHostedExecutionStructuredLog({
        component: "hosted.runtime.control-plane",
        details: {
          ...requestLogDetails,
          durationMs: Date.now() - requestStartedAt,
          ...buildHostedRuntimeSafeErrorMetadata(error, {
            includeSafeErrorText: false,
          }),
          responseStatus: response.status,
          ...(snapshotDetails ?? {
            responseBodyBytes: new TextEncoder().encode(text).byteLength,
            responseMimeCategory,
          }),
        },
        level: "warn",
        message: "Hosted runtime control-plane response returned invalid JSON.",
        phase: "runtime.starting",
        userId: input.boundUserId,
      });
      if (
        response.ok
        && snapshotDetails
        && (snapshotDetails.responseExpectedBodyBytes ?? 0) > snapshotDetails.responseBodyBytes
      ) {
        throw new HostedWebControlPlaneIncompleteSnapshotResponseError(input.description);
      }
      throw buildHostedWebControlInvalidJsonError({
        error,
        input,
        response,
        responseMimeCategory,
      });
    }
  }

  populateHostedThreadRouteAuthorityResponseMetadata({
    empty,
    payload,
    response,
    responseBodyMetrics,
    responseMetadata: input.routeAuthorityResponseMetadata,
  });

  if (snapshotBodyMetrics && !readHostedWebControlPlaneRecord(payload)) {
    const snapshotDetails = describeHostedSnapshotResponseBody(
      response,
      snapshotBodyMetrics.bytesRead,
      empty ? "empty" : payload === null ? "null" : Array.isArray(payload) ? "array" : "scalar",
    );
    emitHostedExecutionStructuredLog({
      component: "hosted.runtime.control-plane",
      details: {
        ...requestLogDetails,
        durationMs: Date.now() - requestStartedAt,
        responseStatus: response.status,
        ...snapshotDetails,
      },
      level: "warn",
      message: "Hosted runtime device-sync snapshot response returned invalid top-level shape.",
      phase: "runtime.starting",
      userId: input.boundUserId,
    });
    // Reclassify only an already-rejected empty body. Valid JSON, including
    // nonobjects and schema failures, stays with the existing snapshot parser.
    if (
      response.ok
      && empty
      && (snapshotDetails.responseExpectedBodyBytes ?? 0) > snapshotDetails.responseBodyBytes
    ) {
      throw new HostedWebControlPlaneIncompleteSnapshotResponseError(input.description);
    }
  }
  return payload;
}

function selectHostedWebControlResponseBodyMetrics(
  snapshotBodyMetrics: { bytesRead: number } | undefined,
  input: HostedWebControlPlaneJsonRequest,
): { bytesRead: number } | undefined {
  return snapshotBodyMetrics ?? (input.routeAuthorityResponseMetadata ? { bytesRead: 0 } : undefined);
}

function populateHostedThreadRouteAuthorityResponseMetadata({
  empty,
  payload,
  response,
  responseBodyMetrics,
  responseMetadata,
}: {
  empty: boolean;
  payload: unknown;
  response: Response;
  responseBodyMetrics: { bytesRead: number } | undefined;
  responseMetadata: Partial<HostedThreadRouteAuthorityResponseMetadata> | undefined;
}): void {
  if (responseMetadata && responseBodyMetrics) {
    // Only the external-route effect opts in; its existing parser-failure warning owns emission.
    responseMetadata.responseBodyBytes = responseBodyMetrics.bytesRead;
    responseMetadata.responseBodyShape = empty ? "empty"
      : payload === null ? "null"
      : Array.isArray(payload) ? "array"
      : typeof payload === "object" ? "object" : "scalar";
    responseMetadata.responseMimeCategory = readHostedWebControlResponseMimeCategory(response.headers);
    responseMetadata.responseStatus = response.status;
  }
}

function readHostedWebControlResponseMimeCategory(
  headers: Headers,
): "missing" | "json" | "html" | "text" | "other" {
  const mime = headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return mime === undefined ? "missing"
    : mime === "application/json" || (mime.startsWith("application/") && mime.endsWith("+json")) ? "json"
    : mime === "text/html" ? "html"
    : mime === "text/plain" ? "text"
    : "other";
}

// Never return raw header values, body text, or parser messages from this boundary.
function describeHostedSnapshotResponseBody(
  response: Response,
  responseBodyBytes: number,
  responseBodyShape: "empty" | "invalid_json" | "null" | "array" | "scalar",
): HostedExecutionStructuredLogDetails & {
  responseBodyBytes: number;
  responseExpectedBodyBytes?: number;
} {
  const { headers } = response;
  const marker = headers.get(HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_SNAPSHOT_BYTES_HEADER);
  const expectedBytes = marker !== null && /^(?:0|[1-9]\d{0,15})$/u.test(marker)
    && Number.isSafeInteger(Number(marker))
    ? Number(marker)
    : null;
  const responseMimeCategory = readHostedWebControlResponseMimeCategory(headers);
  return {
    responseBodyBytes,
    responseBodyShape,
    ...readHostedSnapshotResponseHeaderMetadata(response, true),
    responseMimeCategory,
    responseByteCountComparison: marker === null ? "missing"
      : expectedBytes === null ? "invalid"
      : expectedBytes === responseBodyBytes ? "match" : "mismatch",
    ...(expectedBytes === null ? {} : { responseExpectedBodyBytes: expectedBytes }),
  };
}

export async function readHostedWebControlPlaneResponseText(input: {
  bodyMetrics?: { bytesRead: number };
  description: string;
  maxBytes: number | undefined;
  response: Response;
  signal: AbortSignal | null;
  timeoutMs: number;
}): Promise<string> {
  const maxBytes = input.maxBytes;
  if (input.bodyMetrics) {
    input.bodyMetrics.bytesRead = 0;
  }
  if (maxBytes !== undefined) {
    const contentLengthText =
      input.response.headers.get("content-length")?.trim() ?? "";
    const contentLength = /^\d+$/u.test(contentLengthText)
      ? Number(contentLengthText)
      : null;
    if (
      contentLength !== null
      && Number.isSafeInteger(contentLength)
      && contentLength > maxBytes
    ) {
      try {
        await input.response.body?.cancel();
      } catch {
        // The fixed-size rejection below is the authoritative failure.
      }
      throw createHostedWebControlPlaneResponseTooLargeError({
        description: input.description,
        maxBytes,
      });
    }
  }

  if (!input.response.body) {
    return "";
  }

  const decoder = new TextDecoder();
  let text = "";
  let totalBytes = 0;
  for await (const chunk of readHostedRuntimeResponseBodyChunks({
    body: input.response.body,
    description: input.description,
    signal: input.signal,
    timeoutMs: input.timeoutMs,
  })) {
    totalBytes += chunk.byteLength;
    if (maxBytes !== undefined && totalBytes > maxBytes) {
      throw createHostedWebControlPlaneResponseTooLargeError({
        description: input.description,
        maxBytes,
      });
    }
    text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  if (input.bodyMetrics) {
    input.bodyMetrics.bytesRead = totalBytes;
  }
  return text;
}

function buildHostedWebControlInvalidJsonError(params: {
  error: unknown;
  input: HostedWebControlPlaneJsonRequest;
  response: Response;
  responseMimeCategory: ReturnType<typeof readHostedWebControlResponseMimeCategory>;
}): Error {
  const finalError = params.input.sensitiveResponseBody
    ? new HostedWebControlPlaneSensitiveResponseInvalidJsonError(params.input.description)
    : new Error(`${params.input.description} returned invalid JSON.`, { cause: params.error });
  if (
    params.input.replayOnceOnRetryableFailure === true
    && params.input.replayOnceOnTruncatedJson === true
    && params.response.ok
    && params.responseMimeCategory === "json"
  ) {
    return new HostedWebControlPlaneTruncatedJsonResponseError(
      params.input.description,
      finalError,
    );
  }
  return finalError;
}

function unwrapHostedWebControlReplayError(error: unknown): unknown {
  return error instanceof HostedWebControlPlaneTruncatedJsonResponseError
    ? error.finalError
    : error;
}

function isRetryableHostedWebControlExactReplayError(error: unknown): boolean {
  if (
    error instanceof HostedWebControlPlaneIncompleteSnapshotResponseError
    || error instanceof HostedWebControlPlaneTruncatedJsonResponseError
  ) {
    return true;
  }
  if (error instanceof HostedWebControlPlaneResponseError) {
    return error.status >= 500 && error.status <= 599;
  }
  return isRetryableHostedRuntimeReplaySafeReadTransportError(error);
}

function createHostedWebControlPlaneResponseTooLargeError(input: {
  description: string;
  maxBytes: number;
}): Error {
  return new Error(
    `${input.description} response exceeded the ${input.maxBytes} byte safety limit.`,
  );
}

function createHostedWebControlPlaneResponseError(input: {
  description: string;
  detail: string;
  diagnosticCode?: string | undefined;
  forwardedFromWeb: boolean;
  requestId?: string | undefined;
  status: number;
}): HostedWebControlPlaneResponseError {
  const structured = parseHostedWebControlPlaneJsonError(input.detail);
  if (structured) {
    return new HostedWebControlPlaneResponseError({
      code: input.diagnosticCode ?? structured.code,
      description: input.description,
      forwardedFromWeb: input.forwardedFromWeb,
      message: structured.message,
      requestId: input.requestId,
      retryable: structured.retryable,
      status: input.status,
    });
  }

  return new HostedWebControlPlaneResponseError({
    code: input.diagnosticCode,
    description: input.description,
    forwardedFromWeb: input.forwardedFromWeb,
    message: input.detail,
    requestId: input.requestId,
    status: input.status,
  });
}

function readHostedAssistantAskDiagnosticCode(headers: Headers): string | undefined {
  const code = headers.get(HOSTED_RUNTIME_ASSISTANT_ASK_DIAGNOSTIC_CODE_HEADER);
  return isHostedRuntimeAssistantAskDiagnosticCode(code) ? code : undefined;
}

function readHostedAssistantAskRequestId(headers: Headers): string | undefined {
  const requestId = headers.get(HOSTED_RUNTIME_ASSISTANT_ASK_REQUEST_ID_HEADER);
  return isHostedRuntimeAssistantAskRequestId(requestId) ? requestId : undefined;
}

function formatHostedWebControlPlaneResponseErrorMessage(input: {
  description: string;
  message?: string | undefined;
  status: number;
}): string {
  const detail = input.message?.trim() ?? "";
  return detail.length > 0
    ? `${input.description} failed with HTTP ${input.status}. ${detail}`
    : `${input.description} failed with HTTP ${input.status}.`;
}

function parseHostedWebControlPlaneJsonError(detail: string): {
  code?: string | undefined;
  message?: string | undefined;
  retryable?: boolean | undefined;
} | null {
  if (!detail.startsWith("{")) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(detail);
  } catch {
    return null;
  }

  const record = readHostedWebControlPlaneRecord(parsed);
  const error = readHostedWebControlPlaneRecord(record?.error);
  if (!error) {
    return null;
  }

  const code = readHostedWebControlPlaneString(error.code);
  const message = readHostedWebControlPlaneString(error.message);
  const retryable = typeof error.retryable === "boolean" ? error.retryable : undefined;
  if (!code && !message && retryable === undefined) {
    return null;
  }

  return {
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
    ...(retryable === undefined ? {} : { retryable }),
  };
}

function readHostedWebControlPlaneRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readHostedWebControlPlaneString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

async function createHostedWebControlDirectHeaders(input: {
  description: string;
  headers?: Headers;
  transport: Extract<HostedWebControlTransport, { mode: "direct" }>;
}): Promise<Headers | undefined> {
  if (!input.transport.workspaceCheckpointBridge) {
    return input.headers;
  }

  const headers = new Headers(input.headers);
  const hasCompleteWriteFence = hasCompleteHostedRuntimeWriteFenceHeaders(headers);
  if (hasAnyHostedRuntimeWriteFenceHeader(headers)) {
    if (!hasCompleteWriteFence) {
      throw new Error(`${input.description} has incomplete hosted runtime write-fence headers.`);
    }
  }

  const writeFenceHeaders = await requireHostedRuntimeWriteFenceHeaders(
    input.transport.workspaceCheckpointBridge,
    input.description,
  );
  if (
    hasCompleteWriteFence
    && !hasMatchingHostedRuntimeWriteFenceHeaders(headers, writeFenceHeaders)
  ) {
    throw new Error(`${input.description} has stale hosted runtime write-fence headers.`);
  }
  writeFenceHeaders.forEach((value, name) => {
    headers.set(name, value);
  });
  return headers;
}

function hasCompleteHostedRuntimeWriteFenceHeaders(headers: Headers): boolean {
  return headers.has(HOSTED_RUNTIME_ATTEMPT_ID_HEADER)
    && headers.has(HOSTED_RUNTIME_LEASE_GENERATION_HEADER)
    && headers.has(HOSTED_RUNTIME_WORKSPACE_VERSION_HEADER);
}

function hasAnyHostedRuntimeWriteFenceHeader(headers: Headers): boolean {
  return headers.has(HOSTED_RUNTIME_ATTEMPT_ID_HEADER)
    || headers.has(HOSTED_RUNTIME_LEASE_GENERATION_HEADER)
    || headers.has(HOSTED_RUNTIME_WORKSPACE_VERSION_HEADER);
}

function hasMatchingHostedRuntimeWriteFenceHeaders(
  actual: Headers,
  expected: Headers,
): boolean {
  return actual.get(HOSTED_RUNTIME_ATTEMPT_ID_HEADER)
    === expected.get(HOSTED_RUNTIME_ATTEMPT_ID_HEADER)
    && actual.get(HOSTED_RUNTIME_LEASE_GENERATION_HEADER)
      === expected.get(HOSTED_RUNTIME_LEASE_GENERATION_HEADER)
    && actual.get(HOSTED_RUNTIME_WORKSPACE_VERSION_HEADER)
      === expected.get(HOSTED_RUNTIME_WORKSPACE_VERSION_HEADER);
}

function buildHostedWebControlRequestLogDetails(input: {
  body: string | undefined;
  description: string;
  method: "GET" | "POST";
  path: string;
  timeoutMs: number;
  transport: HostedWebControlTransport;
}): HostedExecutionStructuredLogDetails {
  return {
    bodyBytes: input.body === undefined ? 0 : new TextEncoder().encode(input.body).byteLength,
    bodyPresent: input.body !== undefined,
    description: input.description,
    method: input.method,
    path: createHostedWebControlLogPath(input.path),
    responseOrigin: readHostedWebControlResponseOrigin(input.transport),
    timeoutMs: input.timeoutMs,
    transport: input.transport.mode,
  };
}

function readHostedWebControlResponseOrigin(transport: HostedWebControlTransport): string {
  return transport.mode === "direct"
    ? new URL(transport.webControlBaseUrl).origin
    : CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.webControlPlane;
}

function createHostedWebControlProxyUrl(path: string): URL {
  return new URL(
    path.replace(/^\/+/u, ""),
    `${CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.webControlPlane}/`,
  );
}

function createHostedWebControlLogPath(path: string): string {
  const url = new URL(path.replace(/^\/+/u, ""), "https://hosted-runtime.invalid/");
  return url.pathname;
}

function createHostedWebControlProxyHeaders(input: {
  headers?: Headers;
  hasJsonBody: boolean;
}): Headers | undefined {
  const headers = new Headers(input.headers);
  let hasHeaders = false;

  if (input.hasJsonBody) {
    headers.set("content-type", "application/json");
    hasHeaders = true;
  }

  headers.forEach(() => {
    hasHeaders = true;
  });

  return hasHeaders ? headers : undefined;
}

import { ORACLE_LIFETIME_PAGE_CALLBACK_MS, ORACLE_LIFETIME_PAGE_HEADER } from "@murphai/hosted-execution/clinical-records-boundary";
import { parseInput, RequestInputError, RequestBodyTooLargeError } from "@murphai/hosted-execution/request-input";
import { boundUsageRequestCliTiming } from "../usage-record-body.ts";
import { readNativeRuntimeProviderContainer, type RuntimeProviderCaller } from "../runtime-provider-authorization.ts";
import { beginHostedRuntimeUsageSettlement } from "../runtime-usage-settlement.ts";
import { type readHostedExecutionEnvironment } from "../env.ts";
import {
  jsonError,
  parseJsonInput,
  methodNotAllowed,
  notFound,
  readRequestBodyText,
  unauthorized,
} from "../json.ts";
import {
  fetchHostedExecutionWebControlPlaneResponse,
  readHostedSnapshotResponseHeaderMetadata,
} from "../web-control-plane.ts";
import {
  parseHostedWorkspaceCheckpointRequest,
  parseHostedWorkspaceCheckpointResponse,
  parseHostedRuntimeUsageRecordResponse,
} from "@murphai/hosted-execution/parsers";
import {
  emitHostedExecutionStructuredLog,
} from "@murphai/hosted-execution";
import {
  HOSTED_VAULT_SHARE_DELIVERY_TRANSPORT_MARGIN_MS,
  HOSTED_VAULT_SHARE_EFFECT_DEADLINE_HEADER,
  parseHostedVaultShareEffectDeadlineAtEpochMs,
} from "@murphai/hosted-execution/vault-share";
import {
  HOSTED_RUNTIME_USAGE_RECORD_PATH
} from "@murphai/hosted-execution/routes";
import { HOSTED_WEB_REQUEST_MAX_BYTES } from "@murphai/hosted-execution/runtime-control";
import {
  createAssistantUsageReportingUserId,
} from "@murphai/hosted-execution/assistant-usage";
import {
  HOSTED_PHYSICAL_NOTE_SEND_TRANSPORT_TIMEOUT_MS,
} from "@murphai/hosted-execution/physical-notes";
import {
  HOSTED_RUNTIME_MAILBOX_PAYLOAD_DECODE_PATH,
} from "../runtime-mailbox-payload-decode-contract.ts";
import {
  requireRunnerRuntimeWriteFenceHeaders, RunnerRuntimeWriteFenceError,
  type RunnerRuntimeWriteFenceHeaders,
  writeRunnerRuntimeWriteFenceHeaders
} from "./write-fence.ts";
import {
  addRunnerMailboxCryptoContextRequest,
  handleRunnerMailboxPayloadDecodeRequest,
  completeRunnerMailboxFetchResponse,
} from "./mailbox-payload-decode.ts";
import {
  HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_SNAPSHOT_PATH,
  readHostedRunnerWebControlPolicy,
} from "./shared-web-control-policy.ts";
import {
  readHostedRunnerDiagnosticMethod,
  readHostedRunnerSafeResponseBodyMetadata,
} from "./diagnostics.ts";
import {
  type RunnerOutboundEnvironmentSource,
} from "./shared.ts";
import {
  HOSTED_RUNTIME_ATTEMPT_ID_HEADER,
  HOSTED_RUNTIME_LEASE_GENERATION_HEADER,
  HOSTED_WEB_CONTROL_FORWARDED_RESPONSE_HEADER,
  readHostedRuntimeFetchCorrelationId,
} from "./headers.ts";

export async function handleRunnerWebControlRequest(input: {
  caller?: RuntimeProviderCaller;
  onUsageReceiptPersisted?: () => void;
  env: RunnerOutboundEnvironmentSource;
  environment: ReturnType<typeof readHostedExecutionEnvironment>;
  request: Request;
  url: URL;
  userId: string;
}): Promise<Response> {
  const requestStartedAt = performance.now();
  const policy = readHostedRunnerWebControlPolicy({
    method: input.request.method,
    path: input.url.pathname,
  });
  const method = readHostedRunnerDiagnosticMethod(input.request.method);

  if (input.request.method !== "GET" && input.request.method !== "POST") {
    emitHostedExecutionStructuredLog({
      component: "runner",
      details: {
        method,
        operation: policy.operation,
        reason: "method_not_allowed",
      },
      level: "warn",
      message: "Hosted runner web-control request rejected.",
      phase: "wake.running",
    });
    return methodNotAllowed();
  }

  const requestMethod = input.request.method;

  if (input.url.pathname === HOSTED_RUNTIME_MAILBOX_PAYLOAD_DECODE_PATH) {
    emitHostedExecutionStructuredLog({
      component: "runner",
      details: {
        method,
        operation: policy.operation,
        workerOwned: true,
      },
      message: "Hosted runner web-control request routed to worker-owned handler.",
      phase: "wake.running",
    });
    return await handleRunnerMailboxPayloadDecodeRequest({
      env: input.env,
      environment: input.environment,
      request: input.request,
      userId: input.userId,
    });
  }

  if (!policy.allowed) {
    emitHostedExecutionStructuredLog({
      component: "runner",
      details: {
        method,
        operation: policy.operation,
        reason: "not_allowlisted",
      },
      level: "warn",
      message: "Hosted runner web-control request rejected.",
      phase: "wake.running",
    });
    return notFound();
  }

  // The allowlist above already proved each operation's HTTP method.
  const isCheckpointRequest = policy.operation === "workspace_checkpoint";
  const isUsageRecordRequest = policy.operation === "usage_recording";
  const isDeviceSyncRuntimeSnapshotRequest = policy.operation === "device_sync_runtime_snapshot";
  const isVaultShareDeliveryRequest = policy.operation === "vault_share_deliver";
  const vaultShareEffectDeadlineAtEpochMs = isVaultShareDeliveryRequest
    ? parseHostedVaultShareEffectDeadlineAtEpochMs(
      input.request.headers.get(HOSTED_VAULT_SHARE_EFFECT_DEADLINE_HEADER),
    )
    : null;
  const isClinicalRecordsRequest = ["apple_clinical_read", "apple_clinical_ack", "clinical_records_connect_link", "clinical_records_fetch_page",
    "clinical_records_read_run", "clinical_records_record_outcome"].includes(policy.operation)
    && input.request.method === "POST";
  let writeAuthority: RunnerRuntimeWriteFenceHeaders;
  try {
    writeAuthority = requireRunnerRuntimeWriteFenceHeaders(input.request);
  } catch (error) {
    if (error instanceof RunnerRuntimeWriteFenceError) {
      return unauthorized();
    }
    throw error;
  }

  let body: string | undefined;
  let checkpointRequest: ReturnType<typeof parseHostedWorkspaceCheckpointRequest> | null;
  try {
    body = input.request.method === "POST"
      ? await readOptionalHostedRunnerWebControlBody(input.request)
      : undefined;
    body = addRunnerMailboxCryptoContextRequest({
      body,
      environment: input.environment,
      mailboxFetch: policy.operation === "mailbox_fetch",
      userId: input.userId,
    });
    checkpointRequest = isCheckpointRequest
      ? parseInput(parseJsonInput(body ?? "{}"), parseHostedWorkspaceCheckpointRequest)
      : null;
  } catch (error) {
    return mapRunnerWebControlBodyReadError(error);
  }
  body = augmentHostedRunnerWebControlBody({
    body,
    env: input.env,
    includeDeviceSyncCredentialMaterial: isDeviceSyncRuntimeSnapshotRequest,
    path: input.url.pathname,
    userId: input.userId,
  });
  if (
    checkpointRequest
    && (
      writeAuthority.attemptId !== checkpointRequest.attemptId
      || writeAuthority.generation !== checkpointRequest.leaseGeneration
      || (
        writeAuthority.workspaceVersion !== null
        && writeAuthority.workspaceVersion !== checkpointRequest.expectedWorkspaceVersion
      )
    )
  ) {
    return unauthorized();
  }

  emitHostedExecutionStructuredLog({
    component: "runner",
    details: {
      allowHttpHostCount: input.environment.hostedWebAllowHttpHosts?.length ?? 0,
      bodyPresent: body !== undefined,
      callbackSigningConfigured: input.environment.webCallbackSigning !== null,
      ...readHostedWebBaseUrlLogDetails(input.environment.hostedWebBaseUrl),
      method,
      operation: policy.operation,
      searchPresent: input.url.search.length > 0,
      workspaceCheckpoint: isCheckpointRequest,
    },
    message: "Hosted runner web-control request forwarding.",
    phase: "wake.running",
  });
  const forwardHeaders = createRunnerRuntimeWriteFenceForwardHeaders(
    writeAuthority,
    checkpointRequest?.expectedWorkspaceVersion ?? writeAuthority.workspaceVersion,
  );
  if (vaultShareEffectDeadlineAtEpochMs !== null) {
    forwardHeaders.set(
      HOSTED_VAULT_SHARE_EFFECT_DEADLINE_HEADER,
      String(vaultShareEffectDeadlineAtEpochMs),
    );
  }
  const callbackTimeoutMs = clinicalPageCallbackTimeout(
    policy.operation, input.request.headers, forwardHeaders, input.environment.webControlTimeoutMs,
  );
  const forwardStartedAt = performance.now();
  const webControlTiming: { prepareMs?: number; fetchHeadersMs?: number } = {};
  const response = await forwardWithRuntimeUsageSettlement({
    onUsageReceiptPersisted: input.onUsageReceiptPersisted,
    caller: input.caller, env: input.env, userId: input.userId, writeAuthority, body, usageRecord: isUsageRecordRequest,
    forward: () => fetchHostedExecutionWebControlPlaneResponse({
      ...(input.environment.hostedWebAllowHttpHosts
        ? { allowHttpHosts: input.environment.hostedWebAllowHttpHosts }
        : {}),
      baseUrl: input.environment.hostedWebBaseUrl,
      body,
      boundUserId: input.userId,
      callbackSigning: input.environment.webCallbackSigning,
      timing: webControlTiming,
      method: requestMethod,
      path: input.url.pathname,
      search: input.url.search || null,
      headers: forwardHeaders,
      timeoutMs: policy.operation === "physical_note_send"
        ? Math.max(
          input.environment.webControlTimeoutMs,
          HOSTED_PHYSICAL_NOTE_SEND_TRANSPORT_TIMEOUT_MS,
        )
        : isVaultShareDeliveryRequest
        ? Math.max(
          1,
          requireHostedVaultShareSettlementDeadlineAtEpochMs(
            vaultShareEffectDeadlineAtEpochMs,
          ) - Date.now(),
        )
        : callbackTimeoutMs,
    }),
  });
  if (response.headers.has('x-murph-recap-scope')) await applyRecapMediaScope(input, policy.operation, response, writeAuthority);
  const mailboxResponse = policy.operation === "mailbox_fetch"
    ? await completeRunnerMailboxFetchResponse({ ...input, response, body, requestStartedAt, forwardStartedAt, webControlTiming })
    : null;
  const responseBodyMetadata = response.ok || isClinicalRecordsRequest
    ? {}
    : await readHostedRunnerSafeResponseBodyMetadata(response.clone());
  emitHostedExecutionStructuredLog({
    component: "runner",
    details: {
      contentTypePresent: response.headers.has("content-type"),
      method,
      operation: policy.operation,
      ...mailboxResponse?.timings,
      ...readMailboxFetchCorrelationDetails(input.request, policy.operation, writeAuthority.attemptId),
      ...responseBodyMetadata,
      ...readHostedSnapshotResponseHeaderMetadata(
        response,
        isDeviceSyncRuntimeSnapshotRequest,
      ),
      responseOk: response.ok,
      responseStatus: response.status,
      responseType: response.type,
      workspaceCheckpoint: isCheckpointRequest,
    },
    level: response.ok ? "info" : "warn",
    message: "Hosted runner web-control response received.",
    phase: "wake.running",
  });
  if (checkpointRequest && response.ok) {
    try {
      parseHostedWorkspaceCheckpointResponse(await response.clone().json());
    } catch {
      return jsonError("Hosted workspace checkpoint response was invalid.", 502);
    }
  }

  if (mailboxResponse) return mailboxResponse.response;

  if (!isVaultShareDeliveryRequest) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set(HOSTED_WEB_CONTROL_FORWARDED_RESPONSE_HEADER, "1");
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function readMailboxFetchCorrelationDetails(
  request: Request, operation: string, runtimeAttemptId: string,
): Record<string, string> {
  if (operation !== "mailbox_fetch") return {};
  const mailboxFetchCorrelationId = readHostedRuntimeFetchCorrelationId(request.headers);
  return mailboxFetchCorrelationId ? { mailboxFetchCorrelationId, runtimeAttemptId } : {};
}

async function forwardWithRuntimeUsageSettlement(input: {
  onUsageReceiptPersisted?: () => void;
  caller?: RuntimeProviderCaller;
  env: RunnerOutboundEnvironmentSource; userId: string; writeAuthority: RunnerRuntimeWriteFenceHeaders;
  body: string | undefined; usageRecord: boolean; forward: () => Promise<Response>;
}): Promise<Response> {
  if (!input.usageRecord) return input.forward();
  let payload: unknown;
  try { payload = parseJsonInput(input.body ?? "{}"); }
  catch (error) { return mapRunnerWebControlBodyReadError(error); }
  if (!isHostedRunnerRecord(payload) || typeof payload.usage.usageId !== "string") return jsonError("Usage identity is required.", 400);
  const receipt = await beginHostedRuntimeUsageSettlement({ caller: input.caller, env: input.env, userId: input.userId,
    authority: input.writeAuthority, reportId: payload.usage.usageId });
  input.onUsageReceiptPersisted?.();
  let response: Response;
  try {
    response = await input.forward();
  } catch (error) {
    await receipt.finish(false);
    throw error;
  }
  // Anything but an explicit allowance denies, including an unknown outcome.
  let allowed = false;
  if (response.ok) {
    try { allowed = parseHostedRuntimeUsageRecordResponse(await response.clone().json()).platformAiUsageAllowedAfter; }
    catch { /* An unreadable answer is not an allowance. */ }
  }
  await receipt.finish(allowed);
  return response;
}

function clinicalPageCallbackTimeout(operation: string, incoming: Headers, forwarded: Headers, defaultMs: number) {
  if (operation !== "clinical_records_fetch_page" || incoming.get(ORACLE_LIFETIME_PAGE_HEADER) !== "1") return defaultMs;
  forwarded.set(ORACLE_LIFETIME_PAGE_HEADER, "1");
  return Math.max(defaultMs, ORACLE_LIFETIME_PAGE_CALLBACK_MS);
}

function requireHostedVaultShareSettlementDeadlineAtEpochMs(
  effectDeadlineAtEpochMs: number | null,
): number {
  if (effectDeadlineAtEpochMs === null) {
    throw new TypeError("Hosted vault-share effect deadline is missing.");
  }
  return effectDeadlineAtEpochMs
    + HOSTED_VAULT_SHARE_DELIVERY_TRANSPORT_MARGIN_MS;
}

function createRunnerRuntimeWriteFenceForwardHeaders(
  writeAuthority: RunnerRuntimeWriteFenceHeaders,
  workspaceVersion: string | null,
): Headers {
  const headers = new Headers();
  if (workspaceVersion) {
    writeRunnerRuntimeWriteFenceHeaders(headers, {
      attemptId: writeAuthority.attemptId,
      generation: writeAuthority.generation,
      workspaceVersion,
    });
    return headers;
  }
  headers.set(HOSTED_RUNTIME_ATTEMPT_ID_HEADER, writeAuthority.attemptId);
  headers.set(HOSTED_RUNTIME_LEASE_GENERATION_HEADER, writeAuthority.generation);
  return headers;
}

function readHostedWebBaseUrlLogDetails(value: string): {
  hostedWebBaseUrlHost: string | null;
  hostedWebBaseUrlProtocol: string;
} {
  try {
    const url = new URL(value);
    return {
      hostedWebBaseUrlHost: url.hostname,
      hostedWebBaseUrlProtocol: url.protocol.replace(/:$/u, ""),
    };
  } catch {
    return {
      hostedWebBaseUrlHost: null,
      hostedWebBaseUrlProtocol: "invalid",
    };
  }
}

function augmentHostedRunnerWebControlBody(input: {
  body: string | undefined;
  env: RunnerOutboundEnvironmentSource;
  includeDeviceSyncCredentialMaterial: boolean;
  path: string;
  userId: string;
}): string | undefined {
  if (
    input.body !== undefined
    && input.includeDeviceSyncCredentialMaterial
    && input.path === HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_SNAPSHOT_PATH
  ) {
    return forceHostedRunnerRuntimeSnapshotCredentialMaterial(input.body);
  }

  if (
    input.body === undefined
    || input.path !== HOSTED_RUNTIME_USAGE_RECORD_PATH
  ) {
    return input.body;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(input.body);
  } catch {
    return input.body;
  }
  if (!isHostedRunnerRecord(payload)) {
    return input.body;
  }

  const reportingUserId = createAssistantUsageReportingUserId({
    memberId: input.userId,
    reportingSecret: readRunnerStringEnv(input.env, "HOSTED_AI_USAGE_REPORTING_SECRET"),
  });

  // Trusted attribution can expand the sender's fitted body. Apply the same
  // optional-timing policy to the final envelope before signing and Web's body read.
  return JSON.stringify(boundUsageRequestCliTiming({
    ...payload,
    usage: {
      ...payload.usage,
      reportingUserId: reportingUserId ?? null,
    },
  }));
}

function forceHostedRunnerRuntimeSnapshotCredentialMaterial(body: string): string {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return body;
  }
  if (!isJsonObject(payload)) {
    return body;
  }

  return JSON.stringify({
    ...payload,
    includeCredentialMaterial:
      typeof payload.includeCredentialMaterial === "boolean"
        ? payload.includeCredentialMaterial
        : true,
  });
}

function mapRunnerWebControlBodyReadError(error: unknown): Response {
  if (error instanceof RequestBodyTooLargeError) return jsonError("Request body too large.", 413);
  if (error instanceof RequestInputError) return jsonError("Invalid request.", 400);
  throw error;
}

async function readOptionalHostedRunnerWebControlBody(request: Request): Promise<string | undefined> {
  const bodyText = await readRequestBodyText(request, {
    limitBytes: HOSTED_WEB_REQUEST_MAX_BYTES,
  });
  return bodyText.length > 0 ? bodyText : undefined;
}

function isHostedRunnerRecord(value: unknown): value is {
  usage: Record<string, unknown>;
} {
  return isJsonObject(value)
    && typeof (value as { usage?: unknown }).usage === "object"
    && (value as { usage?: unknown }).usage !== null
    && !Array.isArray((value as { usage?: unknown }).usage);
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object"
    && value !== null
    && !Array.isArray(value);
}

function readRunnerStringEnv(
  env: RunnerOutboundEnvironmentSource,
  key: string,
): string | null {
  const value = env[key];
  return typeof value === "string" && value.trim() ? value : null;
}

async function applyRecapMediaScope(input: Parameters<typeof handleRunnerWebControlRequest>[0], operation: string, response: Response, writeAuthority: RunnerRuntimeWriteFenceHeaders): Promise<void> {
  const recapScope = response.headers.get('x-murph-recap-scope');
  if (response.ok && operation === 'group_tool' && recapScope) {
    await readNativeRuntimeProviderContainer(input.env, input.caller)?.setRecapMediaScope?.({ userId: input.userId,
      attemptId: writeAuthority.attemptId, generation: writeAuthority.generation, eventId: recapScope === 'clear' ? null : recapScope });
  }
 }

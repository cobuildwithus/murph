import type {
  HostedRuntimeEffectsPort,
  HostedRuntimeLinqRecentInboundEngagementResult,
} from "@murphai/assistant-runtime/hosted-runtime-contracts";
import type {
  HostedEmailDeliverySummary,
} from "@murphai/assistant-runtime/hosted-email";
import {
  emitHostedExecutionStructuredLog,
  parseHostedOperatorTaskControlResponse,
  type HostedExecutionAssistantNotificationRoute,
} from "@murphai/hosted-execution";
import {
  parseHostedExternalThreadRouteAuthorityResponse,
  parseHostedExecutionAssistantNotificationRoute,
} from "@murphai/hosted-execution/parsers";
import {
  parseHostedExecutionResolvedLinqDeliveryRoute,
  HOSTED_RUNTIME_LINQ_DELIVERY_BLOCK_CODES,
  HOSTED_RUNTIME_LINQ_DELIVERY_POSTURES,
} from "@murphai/hosted-execution/routes";

import { CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS } from "../internal-hosts.ts";
import { HOSTED_EXECUTION_RUNNER_EMAIL_SEND_PATH } from "../runner-email-route.ts";
import {
  buildHostedExecutionRunnerMealPhotoPath,
} from "../runner-meal-photo-route.ts";
import {
  HOSTED_EXECUTION_RUNNER_TELEGRAM_DOWNLOAD_FILE_PATH,
  HOSTED_EXECUTION_RUNNER_TELEGRAM_GET_FILE_PATH,
  parseHostedRunnerTelegramDownloadFileResponse,
  parseHostedRunnerTelegramGetFileResponse,
} from "../runner-effects-contract.ts";
import { HOSTED_RUNTIME_ATTEMPT_ID_HEADER } from "../runner-outbound/headers.ts";
import type { HostedWorkspaceCheckpointBridgeAuthority } from "./authority-headers.ts";
import { requireHostedRuntimeWriteFenceHeaders } from "./authority-headers.ts";
import {
  assertHostedOk,
  fetchHostedProviderEffectJson,
  fetchHostedResponse,
  readOptionalStringField,
} from "./hosted-http.ts";
import {
  fetchHostedWebControlPlaneJson,
  HOSTED_RUNNER_WEB_CONTROL_ROUTES,
  type HostedThreadRouteAuthorityResponseMetadata,
  type HostedWebControlTransport,
} from "./web-control-transport.ts";

function buildHostedExecutionRunnerEmailMessagePath(rawMessageKey: string): string {
  return `/messages/${encodeURIComponent(rawMessageKey)}`;
}

function createCloudflareRunnerProviderFileEffectsPort(input: {
  fetchImpl: typeof fetch;
  timeoutMs: number;
  workspaceCheckpointBridge: HostedWorkspaceCheckpointBridgeAuthority;
}): Partial<HostedRuntimeEffectsPort> {
  const post = async (requestInput: {
    body: unknown;
    description: string;
    path: string;
    signal?: AbortSignal | null;
  }) => await fetchHostedProviderEffectJson({
    body: requestInput.body,
    description: requestInput.description,
    fetchImpl: input.fetchImpl,
    headers: await requireHostedRuntimeWriteFenceHeaders(
      input.workspaceCheckpointBridge,
      requestInput.description,
    ),
    signal: requestInput.signal ?? null,
    timeoutMs: input.timeoutMs,
    url: new URL(
      requestInput.path,
      `${CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.effectsPort}/`,
    ),
  });

  return {
    async downloadTelegramFile(request, context) {
      const payload = await post({
        body: request,
        description: "Hosted Telegram file download",
        path: HOSTED_EXECUTION_RUNNER_TELEGRAM_DOWNLOAD_FILE_PATH,
        signal: context?.signal ?? null,
      });
      return parseHostedRunnerTelegramDownloadFileResponse(payload).file;
    },
    async getTelegramFile(request, context) {
      const payload = await post({
        body: request,
        description: "Hosted Telegram file lookup",
        path: HOSTED_EXECUTION_RUNNER_TELEGRAM_GET_FILE_PATH,
        signal: context?.signal ?? null,
      });
      return parseHostedRunnerTelegramGetFileResponse(payload).file;
    },
  };
}

export function createCloudflareEffectsPort(input: {
  boundUserId: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  webControlTransport?: HostedWebControlTransport | null;
  workspaceCheckpointBridge?: HostedWorkspaceCheckpointBridgeAuthority | null;
}): HostedRuntimeEffectsPort {
  const webControlTransport = input.webControlTransport ?? null;
  const providerFileEffectsPort = input.workspaceCheckpointBridge
    ? createCloudflareRunnerProviderFileEffectsPort({
        fetchImpl: input.fetchImpl,
        timeoutMs: input.timeoutMs,
        workspaceCheckpointBridge: input.workspaceCheckpointBridge,
      })
    : {};

  return {
    ...providerFileEffectsPort,
    async deleteMealPhoto(mealPhotoKey) {
      const response = await fetchHostedResponse({
        description: "Hosted meal photo delete",
        fetchImpl: input.fetchImpl,
        init: {
          headers: await requireHostedEffectsRuntimeWriteFenceHeaders({
            description: "Hosted meal photo delete",
            workspaceCheckpointBridge: input.workspaceCheckpointBridge ?? null,
          }),
          method: "DELETE",
        },
        timeoutMs: input.timeoutMs,
        url: new URL(
          buildHostedExecutionRunnerMealPhotoPath(mealPhotoKey),
          `${CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.effectsPort}/`,
        ),
      });
      assertHostedOk(response, "Hosted meal photo delete");
    },
    async readMealPhoto(mealPhotoKey) {
      const response = await fetchHostedResponse({
        description: "Hosted meal photo read",
        fetchImpl: input.fetchImpl,
        init: {
          headers: await requireHostedEffectsRuntimeWriteFenceHeaders({
            description: "Hosted meal photo read",
            workspaceCheckpointBridge: input.workspaceCheckpointBridge ?? null,
          }),
          method: "GET",
        },
        timeoutMs: input.timeoutMs,
        url: new URL(
          buildHostedExecutionRunnerMealPhotoPath(mealPhotoKey),
          `${CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.effectsPort}/`,
        ),
      });

      if (response.status === 404) {
        return null;
      }
      assertHostedOk(response, "Hosted meal photo read");
      return new Uint8Array(await response.arrayBuffer());
    },
    async readRawEmailMessage(rawMessageKey) {
      const response = await fetchHostedResponse({
        description: "Hosted raw email read",
        fetchImpl: input.fetchImpl,
        init: {
          headers: await requireHostedEffectsRuntimeWriteFenceHeaders({
            description: "Hosted raw email read",
            workspaceCheckpointBridge: input.workspaceCheckpointBridge ?? null,
          }),
        },
        timeoutMs: input.timeoutMs,
        url: new URL(
          buildHostedExecutionRunnerEmailMessagePath(rawMessageKey),
          `${CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.effectsPort}/`,
        ),
      });

      if (response.status === 404) {
        return null;
      }

      assertHostedOk(response, "Hosted raw email read");
      return new Uint8Array(await response.arrayBuffer());
    },
    ...(webControlTransport
      ? {
          async assertAssistantAskPrivateCompletionAuthority(request, context) {
            const description =
              "Hosted Assistant Ask private completion authority assertion";
            const payload = await fetchHostedWebControlPlaneJson({
              body: {
                authority: request.route,
                privateAssistantAskCompletion: {
                  answeredMailboxItemIds: request.answeredMailboxItemIds,
                  expiresAt: request.assistantAskCompletionExpiresAt,
                  idempotencyKey: request.idempotencyKey,
                  responseTextDigest: request.responseTextDigest,
                },
              },
              boundUserId: input.boundUserId,
              description,
              fetchImpl: input.fetchImpl,
              headers: await requireHostedEffectsRuntimeWriteFenceHeaders({
                description,
                workspaceCheckpointBridge: input.workspaceCheckpointBridge ?? null,
              }),
              route: HOSTED_RUNNER_WEB_CONTROL_ROUTES.threadRouteAuthority,
              signal: context?.signal ?? null,
              timeoutMs: input.timeoutMs,
              transport: webControlTransport,
            });
            const authorityResponse = payload as {
              assistantAskFallbackRequired?: unknown;
              authorized?: unknown;
            } | null;
            if (
              authorityResponse?.authorized === false
              && authorityResponse.assistantAskFallbackRequired === true
            ) {
              return { assistantAskFallbackRequired: true };
            }
            if (authorityResponse?.authorized !== true) {
              throw new TypeError(
                "Hosted Assistant Ask private completion authority response is invalid.",
              );
            }
          },
          async assertExternalThreadRouteAuthority(authority, context) {
            const responseMetadata: Partial<HostedThreadRouteAuthorityResponseMetadata> = {};
            const headers = await requireHostedEffectsRuntimeWriteFenceHeaders({
              description: "Hosted external thread route authority assertion",
              workspaceCheckpointBridge: input.workspaceCheckpointBridge ?? null,
            });
            const payload = await fetchHostedWebControlPlaneJson({
              body: context?.assistantAskCompletion
                ? {
                    assistantAskCompletion: context.assistantAskCompletion,
                    authority,
                  }
                : authority,
              boundUserId: input.boundUserId,
              description: "Hosted external thread route authority assertion",
              fetchImpl: input.fetchImpl,
              headers,
              route: HOSTED_RUNNER_WEB_CONTROL_ROUTES.threadRouteAuthority,
              routeAuthorityResponseMetadata: responseMetadata,
              signal: context?.signal ?? null,
              timeoutMs: input.timeoutMs,
              transport: webControlTransport,
            });
            try {
              return parseHostedExternalThreadRouteAuthorityResponse(payload);
            } catch (error) {
              try {
                const record = payload !== null
                  && typeof payload === "object"
                  && !Array.isArray(payload)
                  ? payload as Record<string, unknown>
                  : null;
                emitHostedExecutionStructuredLog({
                  component: "hosted.runtime.control-plane",
                  details: {
                    operation: HOSTED_RUNNER_WEB_CONTROL_ROUTES.threadRouteAuthority.operation,
                    ...responseMetadata,
                    responseIsObject: record !== null,
                    authorizedValid: record !== null && record.authorized === true,
                    assistantAskFallbackRequiredValid: record !== null && (
                      record.assistantAskFallbackRequired === undefined
                      || typeof record.assistantAskFallbackRequired === "boolean"
                    ),
                    threadIsDirectValid: record !== null && (
                      record.threadIsDirect === undefined
                      || typeof record.threadIsDirect === "boolean"
                    ),
                    transport: webControlTransport.mode,
                    workspaceAttemptId: headers.get(HOSTED_RUNTIME_ATTEMPT_ID_HEADER),
                  },
                  level: "warn",
                  message: "Hosted external thread route authority response validation failed.",
                  phase: "runtime.starting",
                  userId: null,
                });
              } finally {
                // Even a failing log sink must preserve the parser's exact error.
                throw error;
              }
            }
          },
          async controlOperatorTask(request, context) {
            return parseHostedOperatorTaskControlResponse(
              await fetchHostedWebControlPlaneJson({
                body: request,
                boundUserId: input.boundUserId,
                description: "Hosted operator task control",
                fetchImpl: input.fetchImpl,
                headers: await requireHostedEffectsRuntimeWriteFenceHeaders({
                  description: "Hosted operator task control",
                  workspaceCheckpointBridge: input.workspaceCheckpointBridge ?? null,
                }),
                route: HOSTED_RUNNER_WEB_CONTROL_ROUTES.operatorTaskControl,
                signal: context?.signal ?? null,
                timeoutMs: input.timeoutMs,
                transport: webControlTransport,
              }),
            );
          },
          async resolveCurrentVerifiedEmailRecipient(context) {
            const payload = await fetchHostedWebControlPlaneJson({
              body: {},
              boundUserId: input.boundUserId,
              description: "Hosted email recipient authority resolution",
              fetchImpl: input.fetchImpl,
              headers: await requireHostedEffectsRuntimeWriteFenceHeaders({
                description: "Hosted email recipient authority resolution",
                workspaceCheckpointBridge: input.workspaceCheckpointBridge ?? null,
              }),
              route: HOSTED_RUNNER_WEB_CONTROL_ROUTES.emailEgressRecipient,
              replayOnceOnRetryableFailure: true,
              replayOnceOnTruncatedJson: true,
              signal: context?.signal ?? null,
              timeoutMs: input.timeoutMs,
              transport: webControlTransport,
            });
            if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
              throw new TypeError(
                "Hosted email recipient authority response is invalid.",
              );
            }
            const deliveryTarget = (payload as {
              deliveryTarget?: unknown;
            }).deliveryTarget;
            if (deliveryTarget === null) {
              return null;
            }
            if (typeof deliveryTarget !== "string" || deliveryTarget.trim().length === 0) {
              throw new TypeError(
                "Hosted email recipient authority response is invalid.",
              );
            }
            return deliveryTarget;
          },
          async resolveMemberDirectThreadNotificationRoute(context) {
            const payload = await fetchHostedMemberNotificationRoutePayload({
              boundUserId: input.boundUserId,
              fetchImpl: input.fetchImpl,
              signal: context?.signal ?? null,
              timeoutMs: input.timeoutMs,
              webControlTransport,
              workspaceCheckpointBridge: input.workspaceCheckpointBridge ?? null,
            });
            return parseHostedMemberDirectThreadNotificationRoutesPayload(payload)[0] ?? null;
          },
          async resolveMemberDirectThreadNotificationRoutes(context) {
            const payload = await fetchHostedMemberNotificationRoutePayload({
              boundUserId: input.boundUserId,
              fetchImpl: input.fetchImpl,
              signal: context?.signal ?? null,
              timeoutMs: input.timeoutMs,
              webControlTransport,
              workspaceCheckpointBridge: input.workspaceCheckpointBridge ?? null,
            });
            return parseHostedMemberDirectThreadNotificationRoutesPayload(payload);
          },
          async resolveMemberNotificationRoute(context) {
            const payload = await fetchHostedMemberNotificationRoutePayload({
              boundUserId: input.boundUserId,
              fetchImpl: input.fetchImpl,
              signal: context?.signal ?? null,
              timeoutMs: input.timeoutMs,
              webControlTransport,
              workspaceCheckpointBridge: input.workspaceCheckpointBridge ?? null,
            });
            return payload.route === null ? null
              : parseHostedExecutionAssistantNotificationRoute(
                  payload.route,
                  "Hosted member notification route",
                );
          },
          async assertLinqRecentInboundEngagement(request, context) {
            const payload = await fetchHostedWebControlPlaneJson({
              body: request,
              boundUserId: input.boundUserId,
              description: "Hosted Linq egress authority assertion",
              fetchImpl: input.fetchImpl,
              headers: await requireHostedEffectsRuntimeWriteFenceHeaders({
                description: "Hosted Linq egress authority assertion",
                workspaceCheckpointBridge: input.workspaceCheckpointBridge ?? null,
              }),
              route: HOSTED_RUNNER_WEB_CONTROL_ROUTES.linqEgressEngagement,
              signal: context?.signal ?? null,
              timeoutMs: input.timeoutMs,
              transport: webControlTransport,
            });
            return parseHostedRuntimeLinqRecentInboundEngagementResult(payload);
          },
          async recordLinqDeliveryOutcome(request, context) {
            await fetchHostedWebControlPlaneJson({
              body: request,
              boundUserId: input.boundUserId,
              description: "Hosted Linq delivery outcome recording",
              fetchImpl: input.fetchImpl,
              headers: await requireHostedEffectsRuntimeWriteFenceHeaders({
                description: "Hosted Linq delivery outcome recording",
                workspaceCheckpointBridge: input.workspaceCheckpointBridge ?? null,
              }),
              route: HOSTED_RUNNER_WEB_CONTROL_ROUTES.linqDeliveryOutcome,
              signal: context?.signal ?? null,
              timeoutMs: input.timeoutMs,
              transport: webControlTransport,
            });
          },
          async recordPhoneCallResultDeliveryOutcome(request, context) {
            const description =
              "Hosted phone call result delivery outcome recording";
            await fetchHostedWebControlPlaneJson({
              body: request,
              boundUserId: input.boundUserId,
              description,
              fetchImpl: input.fetchImpl,
              headers: await requireHostedEffectsRuntimeWriteFenceHeaders({
                description,
                workspaceCheckpointBridge:
                  input.workspaceCheckpointBridge ?? null,
              }),
              route: HOSTED_RUNNER_WEB_CONTROL_ROUTES.phoneCallResultDelivery,
              signal: context?.signal ?? null,
              timeoutMs: input.timeoutMs,
              transport: webControlTransport,
            });
          },
          async recordOutboundMessageVolumeReceipt(request, context) {
            const payload = await fetchHostedWebControlPlaneJson({
              body: request,
              boundUserId: input.boundUserId,
              description: "Hosted outbound message-volume receipt recording",
              fetchImpl: input.fetchImpl,
              headers: await requireHostedEffectsRuntimeWriteFenceHeaders({
                description: "Hosted outbound message-volume receipt recording",
                workspaceCheckpointBridge: input.workspaceCheckpointBridge ?? null,
              }),
              route: HOSTED_RUNNER_WEB_CONTROL_ROUTES.outboundMessageVolumeReceipt,
              signal: context?.signal ?? null,
              timeoutMs: input.timeoutMs,
              transport: webControlTransport,
            });
            const recordedAt = readOptionalStringField(payload, "recordedAt");
            if (!recordedAt || !Number.isFinite(Date.parse(recordedAt))) {
              throw new TypeError(
                "Hosted outbound message-volume receipt response is invalid.",
              );
            }
            return { recordedAt };
          },
        }
      : {}),
    async sendEmail(request) {
      let headers: Headers;
      try {
        headers = await requireHostedEffectsRuntimeWriteFenceHeaders({
          description: "Hosted email send",
          workspaceCheckpointBridge: input.workspaceCheckpointBridge ?? null,
        });
      } catch (error) {
        throw Object.assign(
          error instanceof Error
            ? error
            : new Error("Hosted email write fence is unavailable.", { cause: error }),
          {
            deliveryMayHaveSucceeded: false,
            retryable: true,
          },
        );
      }
      const payload = await fetchHostedProviderEffectJson({
        body: request,
        boundedResponseBody: true,
        description: "Hosted email send",
        fetchImpl: input.fetchImpl,
        headers,
        timeoutMs: input.timeoutMs,
        url: new URL(
          HOSTED_EXECUTION_RUNNER_EMAIL_SEND_PATH,
          `${CLOUDFLARE_HOSTED_RUNTIME_BASE_URLS.effectsPort}/`,
        ),
      });
      const target = readOptionalStringField(payload, "target");
      const delivery = readOptionalHostedEmailDeliverySummary(payload);
      const fanoutRecipientMemberIds = readOptionalHostedEmailFanoutMemberIds(payload);

      return target
        ? {
            delivery,
            ...(fanoutRecipientMemberIds === null ? {} : { fanoutRecipientMemberIds }),
            target,
          }
        : undefined;
    },
  };
}

function parseHostedRuntimeLinqRecentInboundEngagementResult(
  value: unknown,
): HostedRuntimeLinqRecentInboundEngagementResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  const result: HostedRuntimeLinqRecentInboundEngagementResult = {};
  const response = value as {
    clinicalReplyAuthorized?: unknown;
    gameRematchAuthorityChecked?: unknown;
    assistantAskFallbackRequired?: unknown;
    deliveryBlockCode?: unknown;
    deliveryPosture?: unknown;
    progressUpdateSuppressed?: unknown;
    ackReaction?: unknown;
    ackCovered?: unknown;
    providerDispatchClaimed?: unknown;
    recapVideoCurrent?: unknown;
    resolvedRoute?: unknown;
  };
  if (response.clinicalReplyAuthorized === true) result.clinicalReplyAuthorized = true;
  if (response.gameRematchAuthorityChecked === true) result.gameRematchAuthorityChecked = true;
  if (typeof response.assistantAskFallbackRequired === "boolean") {
    result.assistantAskFallbackRequired = response.assistantAskFallbackRequired;
  }
  if (
    typeof response.deliveryBlockCode === "string"
    && (HOSTED_RUNTIME_LINQ_DELIVERY_BLOCK_CODES as readonly string[])
      .includes(response.deliveryBlockCode)
  ) {
    result.deliveryBlockCode = response.deliveryBlockCode as
      (typeof HOSTED_RUNTIME_LINQ_DELIVERY_BLOCK_CODES)[number];
  }
  if (
    typeof response.deliveryPosture === "string"
    && (HOSTED_RUNTIME_LINQ_DELIVERY_POSTURES as readonly string[])
      .includes(response.deliveryPosture)
  ) {
    result.deliveryPosture = response.deliveryPosture as
      (typeof HOSTED_RUNTIME_LINQ_DELIVERY_POSTURES)[number];
  }
  if (typeof response.providerDispatchClaimed === "boolean") {
    result.providerDispatchClaimed = response.providerDispatchClaimed;
  }
  if (response.progressUpdateSuppressed === true) {
    result.progressUpdateSuppressed = true;
  }
  if (typeof response.ackCovered === "boolean") result.ackCovered = response.ackCovered;
  if (response.recapVideoCurrent === true) result.recapVideoCurrent = true;
  const ackReaction = typeof response.ackReaction === "string" ? response.ackReaction.trim() : "";
  if (ackReaction && ackReaction.length <= 16) {
    result.ackReaction = ackReaction;
  }

  const resolvedRoute = parseHostedExecutionResolvedLinqDeliveryRoute(response.resolvedRoute);
  if (resolvedRoute) result.resolvedRoute = resolvedRoute;
  return result;
}

function readOptionalHostedEmailDeliverySummary(
  payload: unknown,
): HostedEmailDeliverySummary | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const delivery = (payload as Record<string, unknown>).delivery;
  if (delivery === null || delivery === undefined) {
    return null;
  }
  if (!delivery || typeof delivery !== "object" || Array.isArray(delivery)) {
    throw new TypeError("Hosted email send delivery must be an object.");
  }
  const record = delivery as Record<string, unknown>;
  const status = record.status;
  if (status !== "failed" && status !== "partial_failure" && status !== "sent") {
    throw new TypeError("Hosted email send delivery status is invalid.");
  }
  return {
    failedCount: readHostedEmailDeliveryCount(record.failedCount, "failedCount"),
    sentCount: readHostedEmailDeliveryCount(record.sentCount, "sentCount"),
    skippedCount: readHostedEmailDeliveryCount(record.skippedCount, "skippedCount"),
    status,
  };
}

function readOptionalHostedEmailFanoutMemberIds(payload: unknown): string[] | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const value = (payload as Record<string, unknown>).fanoutRecipientMemberIds;
  if (value === null || value === undefined) {
    return null;
  }
  if (!Array.isArray(value)) {
    throw new TypeError("Hosted email fanout recipient member ids must be an array.");
  }
  const memberIds = value.map((entry) => {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new TypeError("Hosted email fanout recipient member ids must be non-empty strings.");
    }
    return entry.trim();
  });
  if (new Set(memberIds).size !== memberIds.length) {
    throw new TypeError("Hosted email fanout recipient member ids must be unique.");
  }
  return memberIds;
}

function readHostedEmailDeliveryCount(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`Hosted email send delivery ${field} must be a non-negative integer.`);
  }
  return value;
}

async function fetchHostedMemberNotificationRoutePayload(input: {
  boundUserId: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal | null;
  timeoutMs: number;
  webControlTransport: HostedWebControlTransport;
  workspaceCheckpointBridge: HostedWorkspaceCheckpointBridgeAuthority | null;
}): Promise<Record<string, unknown>> {
  const description = "Hosted member notification route";
  const payload = await fetchHostedWebControlPlaneJson({
    body: {},
    boundUserId: input.boundUserId,
    description,
    fetchImpl: input.fetchImpl,
    headers: await requireHostedEffectsRuntimeWriteFenceHeaders({
      description,
      workspaceCheckpointBridge: input.workspaceCheckpointBridge,
    }),
    route: HOSTED_RUNNER_WEB_CONTROL_ROUTES.memberNotificationRoute,
    replayOnceOnRetryableFailure: true,
    replayOnceOnTruncatedJson: true,
    signal: input.signal,
    timeoutMs: input.timeoutMs,
    transport: input.webControlTransport,
  });
  if (!payload || typeof payload !== "object" || !("route" in payload)) {
    throw new TypeError("Hosted member notification route response is invalid.");
  }
  return payload as Record<string, unknown>;
}

function parseHostedMemberDirectThreadNotificationRoutesPayload(
  payload: Record<string, unknown>,
): HostedExecutionAssistantNotificationRoute[] {
  const description = "Hosted member notification route";
  if ("directThreadRoutes" in payload) {
    if (!Array.isArray(payload.directThreadRoutes)) {
      throw new TypeError("Hosted member notification directThreadRoutes response is invalid.");
    }
    return payload.directThreadRoutes.map((entry) =>
      parseHostedExecutionAssistantNotificationRoute(entry, description),
    );
  }
  const rawRoute = "directThreadRoute" in payload ? payload.directThreadRoute : payload.route;
  const route = rawRoute === null
    ? null
    : parseHostedExecutionAssistantNotificationRoute(rawRoute, description);
  if (route?.channel === "linq") {
    throw Object.assign(
      new Error("Hosted member direct thread route projection is unavailable."),
      { code: "HOSTED_MEMBER_DIRECT_THREAD_ROUTE_UNAVAILABLE", retryable: true },
    );
  }
  return route ? [route] : [];
}

async function requireHostedEffectsRuntimeWriteFenceHeaders(input: {
  description: string;
  workspaceCheckpointBridge: HostedWorkspaceCheckpointBridgeAuthority | null;
}): Promise<Headers> {
  if (!input.workspaceCheckpointBridge) {
    throw new Error(`${input.description} is missing a runtime write-fence authority.`);
  }
  return await requireHostedRuntimeWriteFenceHeaders(
    input.workspaceCheckpointBridge,
    input.description,
  );
}

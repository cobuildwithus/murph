import { RequestBodyTooLargeError } from "@murphai/hosted-execution/request-input";
import { createHostedDeviceSyncRegistry } from "./providers";
import {
  createDeviceSyncPublicIngress,
  resolveDeviceSyncWebhookPreflightResponse,
} from "@murphai/device-syncd/public-ingress";
import {
  canonicalizeJunctionProviderSlug,
  type DeviceSyncConnectTarget,
} from "@murphai/device-syncd/connect-config";
import { deviceSyncError } from "@murphai/device-syncd/errors";
import {
  DEVICE_SYNC_HISTORICAL_RESET_REVOKE_FAILED_ERROR_CODE,
  isEstablishedDeviceSyncConnection,
} from "@murphai/device-syncd/public-account";
import {
  DEFAULT_DEVICE_SYNC_HTTP_BODY_LIMIT_BYTES,
  DEVICE_SYNC_WEBHOOK_TRACE_COMPLETED,
  type BeginConnectionResult,
  type CompleteConnectionResult,
  type DeviceSyncAppConnectReturn,
  type HandleWebhookResult,
  type DeviceSyncWebhookPreflightResponse,
  type PublicDeviceSyncAccount,
  type PublicProviderDescriptor,
  type SdkSignInSessionResult,
  type StartConnectionSourceLifecycleProof,
  type DeviceSyncRegistry,
} from "@murphai/device-syncd/types";
import type { PreparedDeviceSyncWebhookV1 } from "@murphai/device-syncd/prepared-webhook";
import type { CompanionHrvRmssdObservation } from "@murphai/contracts";

import { runWithHostedDomainRootUnwrapCache } from "../hosted-crypto/domain-root-unwrap-cache";
import { formatHostedExecutionSafeLogErrorDetails } from "../hosted-execution/logging";
import { readHostedHealthDataConsentState } from "../legal/consent";
import type { HostedDeviceSyncControlPlaneContext } from "./control-plane-context";
import { createHostedDeviceSyncControlPlaneContext } from "./control-plane-context";
import {
  assertCompanionHrvRmssdObservationFresh,
  COMPANION_DEVICE_SYNC_STATUS_CONNECTION_LIMIT,
  resolveCompanionHrvRmssdConnection,
  type CompanionConnectionIntent,
} from "./companion";
import {
  createHostedBrowserConnectionId,
  toHostedBrowserDeviceSyncConnection,
  type HostedBrowserDeviceSyncConnection,
} from "./public-connection";
import {
  acceptHostedCompanionHrvRmssdObservation,
  beginHostedDeviceSyncConnectionSourceReconnect,
  buildHostedCompanionHrvRmssdDirtyResource,
  captureHostedDeviceSyncConnectionSourceReconnect,
  cleanupRejectedHostedDeviceSyncConnectionSource,
  disconnectHostedDeviceSyncConnection,
  disconnectHostedDeviceSyncConnectionSource,
  handleHostedDeviceSyncConnectionEstablished,
  handleHostedDeviceSyncUnknownWebhook,
  handleHostedDeviceSyncWebhookAccepted,
  prepareHostedDeviceSyncConnectionSourceStart,
} from "./wake-service";
import { completeHostedGoogleHealthFitbitMigration } from "./fitbit-migration-cutover";
import { queueHostedDeviceSyncManualReconcile } from "./hosted-runtime-reconcile";
import { readRawBodyBuffer } from "./http";
import { HostedDeviceSyncWebhookAdminService } from "./webhook-admin-service";
export class HostedDeviceSyncPublicIngressService {
  private readonly ingress;
  private readonly preparedSourceLifecycles = new Map<
    string,
    StartConnectionSourceLifecycleProof
  >();

  constructor(
    private readonly context: HostedDeviceSyncControlPlaneContext,
    private readonly webhookAdmin: HostedDeviceSyncWebhookAdminService,
    private readonly registry: DeviceSyncRegistry,
  ) {
    this.ingress = this.createIngress();
  }

  private createIngress(): ReturnType<typeof createDeviceSyncPublicIngress> {
    return createDeviceSyncPublicIngress({
      publicBaseUrl: this.context.publicIngressBaseUrl,
      allowedReturnOrigins: this.context.allowedReturnOrigins,
      registry: this.registry,
      store: this.context.store,
      hooks: {
        // Provider-authored Junction events can trigger exact-source
        // verification. Hosted admission still commits only after the provider
        // confirms access under the consent/app/connection/source fences.
        onConnectionSourceObserved: ({ account, sourceProviderSlug }) =>
          account.provider === "junction"
            && canonicalizeJunctionProviderSlug(sourceProviderSlug) !== null
            ? { sourceAdmissionDeferred: true }
            : undefined,
        onConnectionEstablished: async ({
          account,
          connection,
          connectionStartedAt,
          now,
          provider,
          sourceProviderSlug,
        }) => {
          if (await this.hasWithdrawnHealthDataConsent(account.id)) {
            throw deviceSyncError({
              code: "HEALTH_DATA_CONSENT_REQUIRED",
              httpStatus: 403,
              message: "Use Murph again before connecting a health source.",
              retryable: false,
            });
          }

          await handleHostedDeviceSyncConnectionEstablished({
            account,
            connection,
            connectionStartedAt: connectionStartedAt ?? null,
            now,
            sourceProviderSlug: sourceProviderSlug ?? null,
            store: this.context.store,
          });

          await this.webhookAdmin.ensureHostedWebhookAdminUpkeepForConnectionEstablished(provider);
          return {
            sourceAdmissionCommitted: true,
          };
        },
        onConnectionSourceAdmissionRejected: async ({
          account,
          connectionStartedAt,
          sourceProviderSlug,
        }) => {
          await cleanupRejectedHostedDeviceSyncConnectionSource({
            account,
            connectionStartedAt,
            registry: this.registry,
            sourceProviderSlug,
            store: this.context.store,
          });
        },
        onWebhookAccepted: async ({
          account,
          claimToken,
          connectionOwnerId,
          processingAttemptedAt,
          sourceAdmissionDeferred,
          traceId,
          webhook,
          now,
        }) => {
          await handleHostedDeviceSyncWebhookAccepted({
            account,
            claimToken,
            now,
            ownerId: connectionOwnerId,
            processingAttemptedAt,
            registry: this.registry,
            sourceAdmissionDeferred,
            store: this.context.store,
            traceId,
            webhook,
          });
          return {
            ...DEVICE_SYNC_WEBHOOK_TRACE_COMPLETED,
            receiptStateOwned: true,
          };
        },
        onUnknownWebhook: handleHostedDeviceSyncUnknownWebhook,
      },
    });
  }

  describeProviders(): PublicProviderDescriptor[] {
    return this.ingress.describeProviders();
  }

  async getConnectionStatus(
    userId: string,
    publicConnectionId: string,
  ): Promise<{ connection: HostedBrowserDeviceSyncConnection }> {
    const connection = await this.requireOwnedBrowserConnection(userId, publicConnectionId);

    return {
      connection: this.toBrowserConnection(connection),
    };
  }

  async startConnection(
    userId: string,
    provider: string,
    returnTo: string | null,
    options: {
      appReturn?: DeviceSyncAppConnectReturn | null;
      sourceProviderSlug?: string | null;
      connectSourceId?: string | null;
      connectTarget?: string | null;
    } = {},
  ): Promise<BeginConnectionResult> {
    return this.startConnectionWithIngress({
      ingress: this.ingress,
      options,
      provider,
      returnTo,
      userId,
    });
  }

  private startConnectionWithIngress(input: {
    ingress: ReturnType<typeof createDeviceSyncPublicIngress>;
    options: {
      appReturn?: DeviceSyncAppConnectReturn | null;
      sourceProviderSlug?: string | null;
      connectSourceId?: string | null;
      connectTarget?: string | null;
    };
    provider: string;
    returnTo: string | null;
    userId: string;
  }): Promise<BeginConnectionResult> {
    const sourceLifecycleKey = buildPreparedSourceLifecycleKey(
      input.userId,
      input.provider,
      input.options.sourceProviderSlug ?? null,
    );
    const sourceLifecycleProof = sourceLifecycleKey
      ? this.preparedSourceLifecycles.get(sourceLifecycleKey) ?? null
      : null;
    if (sourceLifecycleKey) {
      this.preparedSourceLifecycles.delete(sourceLifecycleKey);
    }

    return input.ingress.startConnection({
      provider: input.provider,
      returnTo: input.returnTo,
      appReturn: input.options.appReturn ?? null,
      ownerId: input.userId,
      sourceProviderSlug: input.options.sourceProviderSlug ?? null,
      sourceLifecycleProof,
      connectSourceId: input.options.connectSourceId ?? null,
      connectTarget: input.options.connectTarget ?? null,
    });
  }

  async prepareConnectionStart(
    userId: string,
    target: DeviceSyncConnectTarget,
  ): Promise<void> {
    if (target.provider !== "junction" || !target.sourceProviderSlug) {
      return;
    }

    const connections = (await this.context.store.listConnectionsForUser(userId))
      .filter((connection) =>
        connection.provider === target.provider
        && isEstablishedDeviceSyncConnection(connection)
      );

    let sourceLifecycleProof: StartConnectionSourceLifecycleProof | null = null;
    for (const connection of connections) {
      sourceLifecycleProof = await prepareHostedDeviceSyncConnectionSourceStart({
        connectionId: connection.id,
        registry: this.registry,
        sourceProviderSlug: target.sourceProviderSlug,
        store: this.context.store,
        userId,
      });
    }
    const sourceLifecycleKey = buildPreparedSourceLifecycleKey(
      userId,
      target.provider,
      target.sourceProviderSlug,
    );
    if (sourceLifecycleKey && sourceLifecycleProof) {
      this.preparedSourceLifecycles.set(sourceLifecycleKey, sourceLifecycleProof);
    }
  }

  async handleOAuthCallback(
    provider: string,
    options: { expectedOwnerId: string },
  ): Promise<CompleteConnectionResult> {
    return this.handleConnectionCallback(provider, options);
  }

  /**
   * Companion SDK sign-in. Only an explicit connect may change lifecycle
   * state, and only for the calling platform's own phone health source.
   */
  async createSdkSignInSession(
    userId: string,
    provider: string,
    connectionIntent: CompanionConnectionIntent | null,
    sourceProviderSlug: string,
  ): Promise<SdkSignInSessionResult> {
    const providerConnections = await this.context.store.listMemberConnectionStatuses({
      limit: COMPANION_DEVICE_SYNC_STATUS_CONNECTION_LIMIT,
      provider,
      status: "all",
      userId,
    });
    const establishedConnections = providerConnections.filter(
      isEstablishedDeviceSyncConnection,
    );

    if (connectionIntent === "connect") {
      if (establishedConnections.length > 1) {
        throw deviceSyncError({
          code: "SDK_SIGN_IN_CONNECTION_AMBIGUOUS",
          message: "The companion could not identify one active device-sync connection.",
          retryable: false,
          httpStatus: 409,
        });
      }
      const establishedConnection = establishedConnections[0] ?? null;
      const capturedReconnectProof = establishedConnection
        ? await captureHostedDeviceSyncConnectionSourceReconnect({
            connectionId: establishedConnection.id,
            sourceProviderSlug,
            store: this.context.store,
            userId,
          })
        : null;
      const session = await this.ingress.createSdkSignInSession({
        provider,
        ownerId: userId,
      });
      if (
        capturedReconnectProof
        && session.account.id !== capturedReconnectProof.connection.id
      ) {
        throw deviceSyncError({
          code: "SDK_SIGN_IN_CONNECTION_CHANGED",
          message: "The companion connection changed while sign-in was starting. Retry.",
          retryable: true,
          httpStatus: 409,
        });
      }
      const reconnectProof = capturedReconnectProof
        ?? await captureHostedDeviceSyncConnectionSourceReconnect({
          connectionId: session.account.id,
          sourceProviderSlug,
          store: this.context.store,
          userId,
        });
      await beginHostedDeviceSyncConnectionSourceReconnect({
        proof: reconnectProof,
        store: this.context.store,
        userId,
      });
      return session;
    }

    if (establishedConnections.length > 1) {
      throw deviceSyncError({
        code: "SDK_SIGN_IN_CONNECTION_AMBIGUOUS",
        message: "The companion could not identify one active device-sync connection.",
        retryable: false,
        httpStatus: 409,
      });
    }

    const establishedConnection = establishedConnections[0] ?? null;
    if (establishedConnection) {
      return this.ingress.resumeSdkSignInSession({
        accountId: establishedConnection.id,
        provider,
        ownerId: userId,
      });
    }

    // Older clients did not send an intent. Preserve their first connection,
    // but never interpret missing local state as authority to clear a durable
    // disconnect or other terminal server state.
    if (connectionIntent === null && providerConnections.length === 0) {
      return this.ingress.createSdkSignInSession({
        provider,
        ownerId: userId,
      });
    }

    throw deviceSyncError({
      code: "SDK_SIGN_IN_RECONNECT_REQUIRED",
      message: "Reconnect the device-sync provider before resuming SDK sign-in.",
      retryable: false,
      httpStatus: 409,
    });
  }

  async discardConnectionCallback(
    provider: string,
    options: { expectedOwnerId: string },
  ): Promise<void> {
    const url = new URL(this.context.request.url);
    const state = url.searchParams.get("murph_state") ?? url.searchParams.get("state");
    if (!state) {
      return;
    }

    await this.context.store.discardUnconsumedOAuthState(
      state,
      new Date().toISOString(),
      provider,
      options.expectedOwnerId,
    );
  }

  async acceptCompanionHrvRmssdObservation(input: {
    acceptedAt: string;
    observation: CompanionHrvRmssdObservation;
    userId: string;
  }): Promise<void> {
    const resource = buildHostedCompanionHrvRmssdDirtyResource(input.observation);
    const connections = await this.context.store.listMemberConnectionStatuses({
      userId: input.userId, provider: "junction", status: "all",
    });
    const receipt = await this.context.store.inspectCompanionHrvNightReceipt({
      connectionIds: connections.map(connection => connection.id),
      nightDate: input.observation.nightDate,
      now: input.acceptedAt,
      resource,
      userId: input.userId,
    });
    if (receipt === "exact") {
      return;
    }
    if (receipt === "conflict") {
      throw deviceSyncError({
        code: "COMPANION_HRV_NIGHT_CONFLICT",
        message: "A different overnight HRV summary was already accepted for this night.",
        retryable: false,
        httpStatus: 409,
      });
    }

    assertCompanionHrvRmssdObservationFresh(input.observation, {
      now: new Date(input.acceptedAt),
    });
    // Data ingress must never establish or reactivate a connection. The
    // explicit sign-in-token flow owns that lifecycle transition; queued
    // observations after disconnect fail closed here.
    const account = await resolveCompanionHrvRmssdConnection({
      connections: connections.map(connection => ({ ...connection, provider: "junction" })),
      memberId: input.userId,
      store: this.context.store,
    });

    await acceptHostedCompanionHrvRmssdObservation({
      acceptedAt: input.acceptedAt,
      account,
      resource,
      store: this.context.store,
      userId: input.userId,
    });
  }

  /**
   * `query` is the provider's return query when it did not arrive on this
   * request's own URL: the app forwards it in a body after its return bridge.
   */
  async handleConnectionCallback(
    provider: string,
    options: { expectedOwnerId: string; query?: URLSearchParams },
  ): Promise<CompleteConnectionResult> {
    const query = options.query ?? new URL(this.context.request.url).searchParams;
    const state = query.get("murph_state") ?? query.get("state");
    const ingress = this.ingress;
    const handleConnectionCallback =
      typeof Reflect.get(ingress, "handleConnectionCallback") === "function"
        ? ingress.handleConnectionCallback.bind(ingress)
        : ingress.handleOAuthCallback.bind(ingress);

    return handleConnectionCallback({
      provider,
      query,
      code: query.get("code"),
      expectedOwnerId: options.expectedOwnerId,
      state,
      scope: query.get("scope"),
      error: query.get("error"),
      errorDescription: query.get("error_description"),
    });
  }

  async readWebhookRawBody(): Promise<Buffer> {
    try {
      return await readRawBodyBuffer(this.context.request, {
        limitBytes: DEFAULT_DEVICE_SYNC_HTTP_BODY_LIMIT_BYTES,
      });
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        throw deviceSyncError({
          code: "PAYLOAD_TOO_LARGE",
          message: error.message,
          retryable: false,
          httpStatus: 413,
        });
      }

      throw error;
    }
  }

  async prepareWebhookForDurableEnqueue(
    provider: string,
    rawBody: Buffer,
    receivedAt: Date,
  ): Promise<PreparedDeviceSyncWebhookV1> {
    return this.ingress.prepareWebhookForDurableEnqueue(
      provider,
      this.context.request.headers,
      rawBody,
      receivedAt,
    );
  }

  async handlePreparedWebhook(
    prepared: PreparedDeviceSyncWebhookV1,
  ): Promise<HandleWebhookResult> {
    return runWithHostedDomainRootUnwrapCache(() =>
      this.ingress.handlePreparedWebhook(prepared),
    );
  }

  async handleWebhook(
    provider: string,
    rawBody?: Buffer,
    receivedAt?: Date,
  ): Promise<HandleWebhookResult> {
    const resolvedRawBody = rawBody ?? (await this.readWebhookRawBody());
    // One webhook request opens and seals several secure-box fields under the
    // member's device domain roots. Scope the unwrap memo to the request so
    // each distinct root key costs at most one KMS round trip per request
    // instead of one per field: the concrete root is unwrapped by the account
    // lookup before the admission transaction, while the @active root used for
    // sealing payloads is a separate cache key whose first unwrap still runs
    // inside the transaction. Hosted-onboarding webhooks use the same seam.
    return runWithHostedDomainRootUnwrapCache(() =>
      this.ingress.handleWebhook(
        provider,
        this.context.request.headers,
        resolvedRawBody,
        receivedAt,
      ),
    );
  }

  async resolveWebhookPreflight(
    provider: string,
    rawBody: Buffer,
  ): Promise<DeviceSyncWebhookPreflightResponse | null> {
    return resolveDeviceSyncWebhookPreflightResponse({
      provider,
      registry: this.registry,
      method: this.context.request.method,
      url: new URL(this.context.request.url),
      headers: this.context.request.headers,
      rawBody,
    });
  }

  async disconnectConnection(userId: string, connectionId: string): Promise<{
    connection: HostedBrowserDeviceSyncConnection;
    warning?: { code: string; historicalResetIncomplete?: true; message: string };
  }> {
    const connection = await this.requireOwnedBrowserConnection(userId, connectionId);
    const disconnected = await this.disconnectOwnedConnection(userId, connection.id);
    return {
      connection: this.toBrowserConnection(disconnected.connection),
      // The browser chooses the manual-removal-before-reconnect guidance from this
      // semantic flag instead of matching internal warning codes.
      ...(disconnected.warning
        ? {
            warning: {
              ...disconnected.warning,
              ...(disconnected.warning.code === DEVICE_SYNC_HISTORICAL_RESET_REVOKE_FAILED_ERROR_CODE
                ? { historicalResetIncomplete: true as const }
                : {}),
            },
          }
        : {}),
    };
  }

  /** The signed runtime already uses the canonical ID returned by list_accounts. */
  async disconnectOwnedConnection(userId: string, connectionId: string) {
    return disconnectHostedDeviceSyncConnection({
      connectionId,
      registry: this.registry,
      store: this.context.store,
      userId,
    });
  }

  async disconnectConnectionSource(
    userId: string,
    connectionId: string,
    sourceProviderSlug: string,
  ): Promise<{ sourceProviderSlug: string; status: "disconnected" }> {
    const connection = await this.requireOwnedBrowserConnection(userId, connectionId);

    const registry = this.registry;
    return disconnectHostedDeviceSyncConnectionSource({
      connectionId: connection.id,
      registry,
      sourceProviderSlug,
      store: this.context.store,
      userId,
    });
  }

  /** Queues a member-requested re-sync of a connection named by its public id. */
  async queueConnectionManualReconcile(
    userId: string,
    publicConnectionId: string,
    occurredAt: (connectedAt: string) => string,
  ): Promise<void> {
    const connection = await this.requireOwnedBrowserConnection(userId, publicConnectionId);
    await queueHostedDeviceSyncManualReconcile({
      connectionId: connection.id,
      occurredAt,
      store: this.context.store,
      userId,
    });
  }

  async completeGoogleHealthFitbitMigration(
    userId: string,
    connectionId: string,
  ): Promise<{ connectionId: string; status: "complete" | "pending" }> {
    const registry = this.registry;
    return completeHostedGoogleHealthFitbitMigration({
      connectionId,
      registry,
      store: this.context.store,
      userId,
    });
  }

  async completeBrowserGoogleHealthFitbitMigration(
    userId: string,
    publicConnectionId: string,
  ): Promise<{ connectionId: string; status: "complete" | "pending" }> {
    const connection = await this.requireOwnedBrowserConnection(
      userId,
      publicConnectionId,
    );
    return this.completeGoogleHealthFitbitMigration(userId, connection.id);
  }

  async disconnectAllConnections(userId: string, retryBefore?: Date): Promise<{
    attemptedCount: number;
    disconnectedCount: number;
    failedCount: number;
  }> {
    const connections = await this.context.store.listConnectionsRequiringCleanupForUser(userId);
    let attemptedCount = 0;
    let disconnectedCount = 0;
    let failedCount = 0;

    for (const connection of connections) {
      if (retryBefore && new Date(connection.updatedAt) > retryBefore) continue;
      if (await readHostedHealthDataConsentState({
        memberId: userId,
        prisma: this.context.store.prisma,
      }) !== "revoked") {
        break;
      }
      attemptedCount += 1;
      try {
        const disconnected = await disconnectHostedDeviceSyncConnection({
          connectionId: connection.id,
          registry: this.registry,
          store: this.context.store,
          userId,
        });
        if (disconnected.connection.status === "disconnected") {
          disconnectedCount += 1;
        } else {
          failedCount += 1;
        }
      } catch (error) {
        failedCount += 1;
        console.error("Health-data consent withdrawal could not disconnect a source.", {
          ...formatHostedExecutionSafeLogErrorDetails(error, {
            code: "HEALTH_DATA_CONSENT_SOURCE_DISCONNECT_FAILED",
          }),
          provider: connection.provider,
        });
      }
    }

    return {
      attemptedCount,
      disconnectedCount,
      failedCount,
    };
  }

  toBrowserConnection(account: PublicDeviceSyncAccount): HostedBrowserDeviceSyncConnection {
    return toHostedBrowserDeviceSyncConnection(account, this.context.env.routingIndexKey);
  }

  createBrowserConnectionId(connectionId: string): string {
    return createHostedBrowserConnectionId(this.context.env.routingIndexKey, connectionId);
  }

  private async hasWithdrawnHealthDataConsent(connectionId: string): Promise<boolean> {
    const memberId = await this.context.store.getConnectionOwnerId(connectionId);
    return memberId
      ? await this.hasWithdrawnHealthDataConsentForMember(memberId)
      : false;
  }

  private async hasWithdrawnHealthDataConsentForMember(memberId: string): Promise<boolean> {
    return await readHostedHealthDataConsentState({
      memberId,
      prisma: this.context.store.prisma,
    }) === "revoked";
  }

  private async requireOwnedBrowserConnection(
    userId: string,
    publicConnectionId: string,
  ): Promise<PublicDeviceSyncAccount> {
    const connections = await this.context.store.listConnectionsForUser(userId);
    const connection = connections.find(
      (candidate) => this.createBrowserConnectionId(candidate.id) === publicConnectionId,
    ) ?? null;

    if (connection) {
      return connection;
    }

    throw deviceSyncError({
      code: "CONNECTION_NOT_FOUND",
      message: "Hosted device-sync connection was not found for the current user.",
      retryable: false,
      httpStatus: 404,
    });
  }

}

function buildPreparedSourceLifecycleKey(
  userId: string,
  provider: string,
  sourceProviderSlug: string | null,
): string | null {
  const normalizedSourceProviderSlug = canonicalizeJunctionProviderSlug(sourceProviderSlug);
  return provider === "junction" && normalizedSourceProviderSlug
    ? `${userId}\u0000${normalizedSourceProviderSlug}`
    : null;
}

export function createHostedDeviceSyncPublicIngressService(
  request: Request,
): HostedDeviceSyncPublicIngressService {
  const context = createHostedDeviceSyncControlPlaneContext(request);
  const webhookAdmin = new HostedDeviceSyncWebhookAdminService(context);
  const registry = createHostedDeviceSyncRegistry(process.env);

  return new HostedDeviceSyncPublicIngressService(context, webhookAdmin, registry);
}

export async function disconnectAllHostedDeviceSyncConnectionsForUser(input: {
  request: Request;
  retryBefore?: Date;
  userId: string;
}) {
  return createHostedDeviceSyncPublicIngressService(input.request)
    .disconnectAllConnections(input.userId, input.retryBefore);
}

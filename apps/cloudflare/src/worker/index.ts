import {
  handleHostedEmailIngress,
} from "../hosted-email/worker-ingress.ts";
import type {
  WorkerExecutionContext,
  WorkerEnvironmentSource,
} from "../worker-routes/shared.ts";
import {
  mapWorkerRouteError,
} from "./errors.ts";
import {
  workerInternalRoutes,
} from "./internal-routes.ts";
import {
  workerPublicRoutes,
} from "./public-routes.ts";
import {
  createWorkerFetchHandler,
} from "./fetch-handler.ts";
import { handleHostedDeviceWebhookQueueBatch } from "../device-webhook-queue.ts";
import type { DeviceWebhookQueueEnvelopeV1 } from "@murphai/cloudflare-hosted-control/device-webhook-queue";
import {
  HOSTED_RUNNER_REGION,
  HOSTED_STANDBY_LOCATION_HINT,
  readHostedStandbyMode,
  readHostedStandbyReleaseId,
  resolveHostedStandbyCoordinatorName,
} from "../standby-runner-contract.ts";

export const handleWorkerFetch = createWorkerFetchHandler({
  internalRoutes: workerInternalRoutes,
  publicRoutes: workerPublicRoutes,
});

const DATABASE_HEALTH_SINGLETON_NAME = "production";
const DEVICE_WEBHOOK_QUEUE_HEALTH_SINGLETON_NAME = "production";

export function handleDatabaseHealthScheduled(
  controller: ScheduledController,
  env: WorkerEnvironmentSource,
  ctx: WorkerExecutionContext,
): void {
  if (env.HOSTED_DATABASE_ALERT_ENABLED !== "1") {
    return;
  }
  const namespace = env.DATABASE_HEALTH_MONITOR;
  if (!namespace) {
    throw new Error("DATABASE_HEALTH_MONITOR binding is required.");
  }
  ctx.waitUntil(
    namespace.getByName(DATABASE_HEALTH_SINGLETON_NAME).runScheduledCheck({
      scheduledAtMs: controller.scheduledTime,
    }),
  );
}

export function handleDeviceWebhookQueueHealthScheduled(
  controller: ScheduledController,
  env: WorkerEnvironmentSource,
  ctx: WorkerExecutionContext,
): void {
  if (env.HOSTED_DATABASE_ALERT_ENABLED !== "1") {
    return;
  }
  const namespace = env.DEVICE_WEBHOOK_QUEUE_MONITOR;
  if (!namespace) {
    throw new Error("DEVICE_WEBHOOK_QUEUE_MONITOR binding is required.");
  }
  ctx.waitUntil(
    namespace.getByName(DEVICE_WEBHOOK_QUEUE_HEALTH_SINGLETON_NAME)
      .runScheduledCheck({
        scheduledAtMs: controller.scheduledTime,
      }),
  );
}

export function handleStandbyRunnerScheduled(
  env: Pick<
    WorkerEnvironmentSource,
    "CF_VERSION_METADATA" | "HOSTED_EXECUTION_STANDBY_MODE" | "STANDBY_COORDINATOR"
  >,
  ctx: Pick<WorkerExecutionContext, "waitUntil">,
): void {
  if (env.HOSTED_EXECUTION_STANDBY_MODE === undefined) {
    return;
  }
  readHostedStandbyMode(env);
  const releaseId = readHostedStandbyReleaseId(env);
  if (!releaseId) {
    return;
  }
  const namespace = env.STANDBY_COORDINATOR;
  if (!namespace) {
    throw new Error("STANDBY_COORDINATOR binding is required.");
  }
  const coordinator = namespace.getByName(
    resolveHostedStandbyCoordinatorName({
      releaseId,
      region: HOSTED_RUNNER_REGION,
    }),
    { locationHint: HOSTED_STANDBY_LOCATION_HINT },
  );
  ctx.waitUntil(coordinator.ensureReadyStandby({
    releaseId,
    region: HOSTED_RUNNER_REGION,
  }));
}

export default {
  async fetch(
    request: Request,
    env: WorkerEnvironmentSource,
    ctx?: WorkerExecutionContext,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await handleWorkerFetch(request, env, ctx);
    } catch (error) {
      response = mapWorkerRouteError(request, error);
    }
    // Upgrades retain their WebSocket; every HTTP response is private to crawlers.
    if (response.status === 101) return response;
    const privateResponse = new Response(response.body, response);
    privateResponse.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive, nosnippet, noimageindex");
    return privateResponse;
  },
  async email(
    message: ForwardableEmailMessage,
    env: WorkerEnvironmentSource,
    ctx?: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<void> {
    await handleHostedEmailIngress(message, env, ctx);
  },
  async queue(
    batch: MessageBatch<DeviceWebhookQueueEnvelopeV1>,
    env: WorkerEnvironmentSource,
  ): Promise<void> {
    await handleHostedDeviceWebhookQueueBatch(batch, env);
  },
  scheduled(
    controller: ScheduledController,
    env: WorkerEnvironmentSource,
    ctx: WorkerExecutionContext,
  ): void {
    handleDatabaseHealthScheduled(controller, env, ctx);
    handleDeviceWebhookQueueHealthScheduled(controller, env, ctx);
    handleStandbyRunnerScheduled(env, ctx);
  },
};

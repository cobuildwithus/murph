import { readHostedExecutionSignatureHeaders } from "@murphai/hosted-execution/auth";
import { CLINICAL_DAILY_NOTICE_REVISION } from "@murphai/hosted-execution/clinical-records-boundary";
import { readHostedRunnerDeployment, scopeHostedRunnerReleaseEnvironment } from "../../hosted-runner-release.ts";
import {
  deriveHostedExecutionErrorCode,
  emitHostedExecutionStructuredLog,
  readHostedExecutionSafeErrorName,
} from "@murphai/hosted-execution";
import {
  HOSTED_TEMPORAL_WORKER_BINDING_ADMISSION_KIND,
  HOSTED_TEMPORAL_WORKER_BINDING_CONTRACT_REVISION,
  type HostedTemporalWorkerBindingAdmission,
} from "@murphai/hosted-execution/contracts";

import {
  json,
} from "../../json.ts";
import {
  createHostedR2PresignedPutUrl,
  readHostedR2PresignEnvironment,
} from "../../r2-presigned-url.ts";
import {
  asWorkerStringEnvironment,
} from "../../worker-contracts.ts";
import {
  type WorkerEnvironmentSource,
  type WorkerRouteContext,
} from "../../worker-routes/shared.ts";
import {
  HOSTED_WORKSPACE_SNAPSHOT_CONTENT_TYPE,
} from "../../workspace-snapshot-store.ts";
import {
  DEPLOY_LIVE_MODEL_TURN_SMOKE_MODEL,
} from "../../deploy-smoke-live-model.ts";
import type {
  DeclarativeRoute,
} from "../routes.ts";
import {
  matchExactPath,
} from "../routes.ts";
import {
  DEPLOY_CONTAINER_SMOKE_BODY_LIMIT_BYTES,
} from "../route-utils/json-body.ts";
import {
  readWorkerVersionId,
} from "../public-routes.ts";
import {
  HOSTED_RUNNER_REGION,
  HOSTED_STANDBY_LOCATION_HINT,
  HOSTED_STANDBY_READY_TIMEOUT_MS,
  createHostedRunnerSlotName,
  readHostedStandbyMode,
  readHostedStandbyReleaseId,
  resolveHostedStandbyEffectiveTarget,
  resolveHostedStandbyCoordinatorName,
  requireHostedRunnerSlotLifecycle,
} from "../../standby-runner-contract.ts";

const DEPLOY_DIRECT_R2_PRESIGNED_PUT_SMOKE_BYTES = 160 * 1024 * 1024;
const DEPLOY_DIRECT_R2_PRESIGNED_PUT_SMOKE_KEY_PREFIX =
  "deploy-smoke/direct-r2-presigned-put";
const TEMPORAL_WORKER_BINDING_ADMISSION_BODY_LIMIT_BYTES = 0;

export const deploySmokeRoutes: readonly DeclarativeRoute<WorkerRouteContext>[] = [
  {
    authorization: "vercel-oidc",
    match: matchExactPath("/internal/clinical-notice-readers"),
    methods: ["GET"],
    name: "clinical-notice-readers",
    handle(context) {
      const deployment = readHostedRunnerDeployment(context.env);
      const nonce = context.url.searchParams.get("nonce");
      const version = readWorkerVersionId(context.env);
      if (!version || !nonce || !/^[a-f0-9-]{36}$/u.test(nonce) || !deployment || deployment.candidate) {
        return json({ ok: false }, 503);
      }
      return Response.json({ nonce, version, runner: deployment.active.clinicalNoticeRevision ?? 0,
        cloudflarePort: CLINICAL_DAILY_NOTICE_REVISION }, { headers: { "cache-control": "no-store" } });
    },
  },
  {
    authorization: "web-callback-signature",
    handle: handleTemporalWorkerBindingAdmissionRoute,
    match: matchExactPath("/internal/temporal-worker/binding-admission"),
    methods: ["GET"],
    name: "temporal-worker-binding-admission",
    signatureBodyLimitBytes: TEMPORAL_WORKER_BINDING_ADMISSION_BODY_LIMIT_BYTES,
    wrongMethodResponse: "method-not-allowed",
  },
  {
    authorization: "web-callback-signature",
    handle: handleDeployArtifactSmokeRoute,
    match: matchExactPath("/internal/deploy/artifact-smoke"),
    methods: ["POST"],
    name: "deploy-artifact-smoke",
    signatureBodyLimitBytes: DEPLOY_CONTAINER_SMOKE_BODY_LIMIT_BYTES,
    wrongMethodResponse: "method-not-allowed",
  },
  {
    authorization: "web-callback-signature",
    async handle(context) {
      return handleDeployContainerSmokeRoute(context);
    },
    match: matchExactPath("/internal/deploy/container-smoke"),
    methods: ["POST"],
    name: "deploy-container-smoke",
    signatureBodyLimitBytes: DEPLOY_CONTAINER_SMOKE_BODY_LIMIT_BYTES,
    wrongMethodResponse: "method-not-allowed",
  },
];

export function handleTemporalWorkerBindingAdmissionRoute(
  context: WorkerRouteContext,
): Response {
  const { keyId: signingKeyId } = readHostedExecutionSignatureHeaders(context.request.headers);
  if (!signingKeyId) return json({ error: "Unauthorized" }, 401);
  const admission = {
    bindingContractRevision: HOSTED_TEMPORAL_WORKER_BINDING_CONTRACT_REVISION,
    environment: "production",
    kind: HOSTED_TEMPORAL_WORKER_BINDING_ADMISSION_KIND,
    owner: "cloudflare",
    signingKeyId,
  } satisfies HostedTemporalWorkerBindingAdmission;
  const response = json(admission);
  response.headers.set("cache-control", "no-store");
  response.headers.set("pragma", "no-cache");
  return response;
}

async function handleDeployArtifactSmokeRoute(context: WorkerRouteContext): Promise<Response> {
  const version = readWorkerVersionId(context.env);
  const expected = context.url.searchParams.get("workerVersion");
  if (expected !== null && expected !== version) {
    return json({ ok: false, error: "Candidate Worker has not reached this edge." }, 503);
  }
  const response = await handleDeployContainerSmokeRoute(context, true);
  if (version) response.headers.set("x-murph-artifact-worker-version", version);
  return response;
}

export async function handleDeployContainerSmokeRoute(
  context: WorkerRouteContext,
  artifactOnly = false,
  resolveStandbyTarget?: (env: WorkerEnvironmentSource) => number,
): Promise<Response> {
  const directR2PresignedPut = context.url.searchParams.get("directR2PresignedPut") === "1";
  let liveModelTurnModel: string | null;
  try {
    liveModelTurnModel = readDeployContainerSmokeLiveModelTurnModel(context.url);
  } catch {
    return json({
      error: "Unsupported deploy container smoke live model turn.",
      ok: false,
    }, 400);
  }
  let attempt: number | null;
  try {
    attempt = readDeployContainerSmokeAttempt(context.url);
  } catch {
    return json({
      error: "Unsupported deploy container smoke attempt.",
      ok: false,
    }, 400);
  }
  const checkServing = !artifactOnly;
  const standbyInventory = checkServing
    ? await readDeployStandbyInventory(
        scopeHostedRunnerReleaseEnvironment(context.env, "candidate"),
        resolveStandbyTarget,
      )
    : null;
  if (standbyInventory && !standbyInventory.ready) {
    return json({ ok: false, error: "Deploy standby inventory is not ready.", standbyInventory }, 503);
  }
  const container = context.env.RUNNER_CONTAINER_SMOKE
    .getByName(resolveDeployContainerSmokeObjectName(context.env, attempt));
  const directR2Smoke = directR2PresignedPut
    ? await createDeployContainerDirectR2PresignedPutSmoke(context)
    : null;
  let result: Awaited<ReturnType<typeof container.smokeHealth>>;
  let primaryError: unknown = null;

  try {
    // Inventory records can predate native image replacement. Keep the fresh
    // serving-target proof independent of the coordinator's cached ready count.
    if (checkServing) {
      await proveDeployRunnerTarget(context.env);
    }
    const previousDigest = context.url.searchParams.get("admission");
    const artifactModelTurn = {
      webModelAdmission: true as const,
      ...(previousDigest !== null ? { measure: true, previousDigest } : {}),
    };
    result = await container.smokeHealth({
      ...(directR2Smoke ? { directR2PresignedPut: directR2Smoke.containerInput } : {}),
      ...(liveModelTurnModel ? { liveModelTurn: artifactOnly ? artifactModelTurn : { model: liveModelTurnModel } } : {}),
    });

    if (directR2Smoke) {
      await assertDeployContainerDirectR2PresignedPutSmokeObject(context, {
        expectedByteLength: directR2Smoke.containerInput.byteLength,
        objectKey: directR2Smoke.objectKey,
        result: result.directR2PresignedPut ?? null,
      });
    }
  } catch (error) {
    primaryError = error;
    emitHostedExecutionStructuredLog({
      component: "cloudflare.worker",
      details: {
        errorCode: deriveHostedExecutionErrorCode(error),
        errorName: readHostedExecutionSafeErrorName(error),
      },
      error,
      level: "error",
      message: "Deploy container smoke failed.",
      phase: "failed",
    });
    // This internal deploy-only route carries content-free smoke diagnostics
    // in the error message; return them instead of the redacted generic 500
    // so CI smoke logs name the real failure.
    return json({
      detail: error instanceof Error ? error.message : String(error),
      error: "Deploy container smoke failed.",
      ok: false,
    }, 500);
  } finally {
    if (directR2Smoke) {
      await deleteDeployContainerDirectR2PresignedPutSmokeObject(context, directR2Smoke.objectKey)
        .catch((cleanupError: unknown) => {
          if (!primaryError) {
            throw cleanupError;
          }
          emitHostedExecutionStructuredLog({
            component: "cloudflare.worker",
            details: {
              errorCode: deriveHostedExecutionErrorCode(cleanupError),
              errorName: readHostedExecutionSafeErrorName(cleanupError),
            },
            level: "warn",
            message: "Deploy direct R2 presigned PUT smoke cleanup failed.",
            phase: "failed",
          });
        });
    }
  }

  if (result.liveModelTurnFailure !== undefined) {
    emitHostedExecutionStructuredLog({
      component: "cloudflare.worker",
      error: new Error(result.liveModelTurnFailure),
      level: "error",
      message: "Deploy live model turn smoke failed.",
      phase: "failed",
    });
  }

  return json({
    ok: result.ok === true,
    runnerContainer: result,
    ...(standbyInventory ? { standbyInventory } : {}),
    service: "cloudflare-hosted-runner",
  });
}

/** Prove the actual serving target before promotion, independently of warm inventory. */
async function proveDeployRunnerTarget(env: WorkerEnvironmentSource): Promise<void> {
  const deployment = readHostedRunnerDeployment(env);
  if (!deployment) return;
  const release = deployment.candidate ?? deployment.active;
  const namespace = release.bank === "next" ? env.NEXT_RUNNER_CONTAINER : env.RUNNER_CONTAINER;
  if (!namespace) throw new Error("Deploy runner target is unavailable.");
  const slotName = createHostedRunnerSlotName(release.id);
  const slot = requireHostedRunnerSlotLifecycle(namespace.getByName(slotName));
  try {
    const proof = await slot.prepareStandbySlot({
      releaseId: release.id,
      region: HOSTED_RUNNER_REGION,
      slotName,
      timeoutMs: HOSTED_STANDBY_READY_TIMEOUT_MS,
    });
    if ((release.clinicalNoticeRevision !== undefined && proof.runnerImage?.clinicalNoticeRevision !== release.clinicalNoticeRevision)
      || proof.runnerImage?.bundleFingerprint !== release.bundleFingerprint
      || proof.runnerImage?.sourceFingerprint !== release.sourceFingerprint) {
      throw new Error("Deploy runner target image proof does not match the candidate.");
    }
  } finally {
    await slot.retireStandbySlot({});
  }
}

async function readDeployStandbyInventory(
  env: WorkerEnvironmentSource,
  resolveStandbyTarget: (env: WorkerEnvironmentSource) => number = resolveHostedStandbyEffectiveTarget,
) {
  if (readHostedStandbyMode(env) === "off") return null;
  const releaseId = readHostedStandbyReleaseId(env);
  const namespace = env.STANDBY_COORDINATOR;
  if (!releaseId || !namespace) {
    throw new Error("Deploy standby inventory requires current release coordination.");
  }
  const coordinator = namespace.getByName(resolveHostedStandbyCoordinatorName({
    releaseId, region: HOSTED_RUNNER_REGION,
  }), { locationHint: HOSTED_STANDBY_LOCATION_HINT });
  if (!coordinator.readStandbyCoordinatorState) {
    throw new Error("Deploy standby inventory inspection is unavailable.");
  }
  // Reuse the same bounded fill owner as the scheduled coordinator maintenance.
  // This never claims a slot or invokes a member's runtime.
  await coordinator.ensureReadyStandby({ releaseId, region: HOSTED_RUNNER_REGION });
  const state = await coordinator.readStandbyCoordinatorState();
  const target = resolveStandbyTarget(env);
  const readyCount = new Set(state.readySlotNames).size;
  const provisioningCount = state.provisioningSlotNames.length;
  const releaseMatches = state.releaseId === releaseId && state.region === HOSTED_RUNNER_REGION;
  return {
    ready: releaseMatches && readyCount === target && provisioningCount === 0,
    readyCount,
    provisioningCount,
    target,
    releaseMatches,
  };
}

export async function createDeployContainerDirectR2PresignedPutSmoke(
  context: WorkerRouteContext,
): Promise<{
  containerInput: {
    byteLength: number;
    presignedPutUrl: string;
  };
  objectKey: string;
}> {
  const objectKey = [
    DEPLOY_DIRECT_R2_PRESIGNED_PUT_SMOKE_KEY_PREFIX,
    `${crypto.randomUUID()}.bin`,
  ].join("/");
  const { url } = await createHostedR2PresignedPutUrl({
    contentType: HOSTED_WORKSPACE_SNAPSHOT_CONTENT_TYPE,
    environment: readHostedR2PresignEnvironment(asWorkerStringEnvironment(context.env)),
    key: objectKey,
  });

  return {
    containerInput: {
      byteLength: DEPLOY_DIRECT_R2_PRESIGNED_PUT_SMOKE_BYTES,
      presignedPutUrl: url,
    },
    objectKey,
  };
}

export async function assertDeployContainerDirectR2PresignedPutSmokeObject(
  context: WorkerRouteContext,
  input: {
    expectedByteLength: number;
    objectKey: string;
    result: {
      byteLength?: number | null;
      ok?: boolean;
      payloadSha256?: string | null;
      status?: number | null;
    } | null;
  },
): Promise<void> {
  if (input.result?.ok !== true || input.result.status !== 200) {
    throw new Error("Deploy direct R2 presigned PUT smoke did not complete successfully.");
  }
  if (input.result.byteLength !== input.expectedByteLength) {
    throw new Error("Deploy direct R2 presigned PUT smoke reported an unexpected byte count.");
  }
  if (
    typeof input.result.payloadSha256 !== "string"
    || !/^[0-9a-f]{64}$/u.test(input.result.payloadSha256)
  ) {
    throw new Error("Deploy direct R2 presigned PUT smoke did not report a payload hash.");
  }

  const bucket = context.env.BUNDLES;
  if (typeof bucket.head !== "function") {
    throw new Error("Deploy direct R2 presigned PUT smoke requires R2 HEAD support.");
  }
  const object = await bucket.head(input.objectKey);
  if (!object) {
    throw new Error("Deploy direct R2 presigned PUT smoke object was not found in R2.");
  }
  if (object.size !== input.expectedByteLength) {
    throw new Error("Deploy direct R2 presigned PUT smoke object had an unexpected byte count.");
  }
}

export async function deleteDeployContainerDirectR2PresignedPutSmokeObject(
  context: WorkerRouteContext,
  objectKey: string,
): Promise<void> {
  if (typeof context.env.BUNDLES.delete !== "function") {
    throw new Error("Deploy direct R2 presigned PUT smoke requires R2 delete support.");
  }
  await context.env.BUNDLES.delete(objectKey);
}

// Optional live model turn: the deploy-signed smoke URL carries a boolean flag
// mirroring `directR2PresignedPut=1`, while the model stays fixed in code.
export function readDeployContainerSmokeLiveModelTurnModel(url: URL): string | null {
  const normalized = normalizeDeployContainerSmokeQueryValue(url.searchParams.get("liveModelTurn"));
  if (!normalized) {
    return null;
  }
  if (normalized !== "1") {
    throw new RangeError("Unsupported deploy container smoke live model turn flag.");
  }
  return DEPLOY_LIVE_MODEL_TURN_SMOKE_MODEL;
}

// Retry attempt: scopes the smoke Durable Object so each attempt gets its own
// container instance. Absent means the caller wants the unscoped object name.
export function readDeployContainerSmokeAttempt(url: URL): number | null {
  const normalized = normalizeDeployContainerSmokeQueryValue(url.searchParams.get("attempt"));
  if (!normalized) {
    return null;
  }
  if (!/^[1-9][0-9]{0,3}$/u.test(normalized)) {
    throw new RangeError("Unsupported deploy container smoke attempt.");
  }
  return Number(normalized);
}

function normalizeDeployContainerSmokeQueryValue(value: string | null): string | null {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized.length > 0 ? normalized : null;
}

export function resolveDeployContainerSmokeObjectName(
  env: Pick<
    WorkerEnvironmentSource,
    | "CF_VERSION_METADATA"
    | "MURPH_HOSTED_LOCAL_DEPLOY_SMOKE_USE_BUILD_ID"
    | "MURPH_HOSTED_RUNNER_LOCAL_BUILD_ID"
  >,
  attempt: number | null = null,
): string {
  const hostedLocalObjectIdentity = shouldUseHostedLocalDeploySmokeBuildId(env)
    ? readHostedLocalRunnerBuildIdSegment(env)
    : null;
  const objectIdentity = hostedLocalObjectIdentity
    ?? readWorkerVersionId(env);
  const baseName = objectIdentity
    ? `__deploy-smoke-${objectIdentity}`
    : "__deploy-smoke";
  // The worker version is fixed for a whole smoke run, so without the attempt every
  // retry would reuse one Durable Object and therefore one container instance. A
  // container provisioned before the rollout surfaced the new image would then stay
  // stale for the entire run.
  return attempt === null ? baseName : `${baseName}-attempt-${attempt}`;
}

function shouldUseHostedLocalDeploySmokeBuildId(
  env: Pick<
    WorkerEnvironmentSource,
    "MURPH_HOSTED_LOCAL_DEPLOY_SMOKE_USE_BUILD_ID"
  >,
): boolean {
  return env.MURPH_HOSTED_LOCAL_DEPLOY_SMOKE_USE_BUILD_ID === "1";
}

function readHostedLocalRunnerBuildIdSegment(
  env: Pick<WorkerEnvironmentSource, "MURPH_HOSTED_RUNNER_LOCAL_BUILD_ID">,
): string | null {
  const raw = env.MURPH_HOSTED_RUNNER_LOCAL_BUILD_ID;
  if (typeof raw !== "string") {
    return null;
  }

  const normalized = raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return normalized.length > 0 ? normalized : null;
}

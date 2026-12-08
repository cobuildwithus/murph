import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Agent } from "undici";
import {
  buildCloudflareHostedControlUserStatusPath,
} from "@murphai/cloudflare-hosted-control/routes";
import {
  parseHostedRunnerStatusResponse,
} from "@murphai/hosted-execution/parsers";
import {
  HOSTED_EXECUTION_USER_ID_HEADER,
} from "@murphai/hosted-execution/contracts";
import type {
  HostedRunnerStatusResponse,
} from "@murphai/hosted-execution/runtime-control";
import {
  parseOptionalStrictInteger,
  readBooleanEnv,
  normalizeOptionalString,
} from "./deploy-automation/shared.ts";
import {
  runnerBundleManifestFileName,
} from "./deploy-artifacts.ts";
import {
  readBearerAuthorizationToken,
} from "../src/auth-adapter.ts";
import {
  createHostedWebCallbackSignatureHeaders,
  readHostedWebCallbackSigningEnvironment,
} from "../src/web-callback-auth.ts";
import {
  HOSTED_RUNNER_SMOKE_CLI_SURFACE_HOT_PATH_PROOF_COUNT,
  HOSTED_RUNNER_SMOKE_HEALTH_COMMONS_CLI_GOAL_PROOF_COUNT,
} from "../src/hosted-runner-smoke-contract.ts";
import {
  DEPLOY_LIVE_MODEL_TURN_SMOKE_MODEL,
  deployAdmissionProbes,
} from "../src/deploy-smoke-live-model.ts";
import {
  readHostedStandbyMode,
  resolveHostedStandbyEffectiveTarget,
} from "../src/standby-runner-contract.ts";
import type {
  HostedStandbyMode,
} from "../src/standby-runner-contract.ts";

type EnvSource = Readonly<Record<string, string | undefined>>;

type FetchLike = typeof fetch;

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(scriptDir, "..");
// Edge propagation can outlast a few seconds after control-plane activation.
const WORKER_VERSION_SMOKE_MAX_ATTEMPTS = 30;
const WORKER_VERSION_SMOKE_RETRY_DELAY_MS = 2_000;
const DEFAULT_RUNNER_CONTAINER_SMOKE_MAX_ATTEMPTS = 120;
const DEFAULT_RUNNER_CONTAINER_SMOKE_RETRY_DELAY_MS = 10_000;
// Cloudflare gives a rolling container 15 minutes after SIGTERM before it is
// force-killed, so a rollout that has not surfaced the new bundle by then is not
// going to. Keep this under the deploy job timeout so the gate reports its own
// failure instead of dying as a cancelled job.
const DEFAULT_RUNNER_CONTAINER_SMOKE_MAX_WAIT_MS = 20 * 60 * 1000;
interface SmokeControlRequest {
  authorizationHeader: string;
  boundUserId: string;
  fetchImpl: FetchLike;
  url: string;
  versionOverrideHeaders: Record<string, string> | undefined;
}

type SmokeUserStatus = HostedRunnerStatusResponse;

interface SmokeRunnerBundleManifest {
  buildSkipped?: boolean;
  bundleFingerprint?: string;
  releaseSha?: string;
  sourceFingerprint?: string;
}

interface SmokeCodexShellResult {
  cliSurfaceContractBytes?: unknown;
  cliSurfaceHotPathProofCount?: unknown;
  client?: unknown;
  healthCommonsCliGoalProofCount?: unknown;
  noteAddBytes?: unknown;
  stderrBytes?: unknown;
  vaultCliLlmsBytes?: unknown;
  vaultCliPathBytes?: unknown;
  vaultShowBytes?: unknown;
}

interface SmokeDirectR2PresignedPutResult {
  byteLength?: unknown;
  ok?: unknown;
  payloadSha256?: unknown;
  status?: unknown;
}

interface SmokeLiveModelTurnResult {
  serviceTier?: unknown;
  durationMs?: unknown;
  egressGrantConsumed?: unknown;
  model?: unknown;
  stdoutBytes?: unknown;
}

interface SmokeRunnerRetryPolicy {
  maxAttempts: number;
  maxWaitMs: number;
  retryDelayMs: number;
}

class RunnerContainerSmokeRetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerContainerSmokeRetryableError";
  }
}

class SmokeWorkerVersionMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SmokeWorkerVersionMismatchError";
  }
}

export function resolveSmokeWorkerBaseUrl(source: EnvSource = process.env): string {
  const workerBaseUrl = readFirstConfiguredString(
    source.HOSTED_EXECUTION_SMOKE_WORKER_BASE_URL,
    source.CF_PUBLIC_BASE_URL,
  );

  if (!workerBaseUrl) {
    throw new Error(
      "HOSTED_EXECUTION_SMOKE_WORKER_BASE_URL or CF_PUBLIC_BASE_URL must be configured.",
    );
  }

  return workerBaseUrl.replace(/\/$/u, "");
}

export function buildVersionOverrideHeaders(
  source: EnvSource = process.env,
): Record<string, string> | undefined {
  const smokeVersionId = normalizeOptionalString(source.HOSTED_EXECUTION_SMOKE_VERSION_ID);

  if (!smokeVersionId) {
    return undefined;
  }

  const workerName = readFirstConfiguredString(
    source.HOSTED_EXECUTION_SMOKE_WORKER_NAME,
    source.CF_WORKER_NAME,
  );

  if (!workerName) {
    throw new Error("HOSTED_EXECUTION_SMOKE_WORKER_NAME or CF_WORKER_NAME must be configured.");
  }

  return {
    "Cloudflare-Workers-Version-Overrides": `${workerName}="${smokeVersionId}"`,
  };
}

export function resolveSmokeRunnerManifestPath(source: EnvSource = process.env): string {
  return normalizeOptionalString(source.HOSTED_EXECUTION_SMOKE_RUNNER_MANIFEST_PATH)
    ?? path.join(appDir, ".deploy", "runner-bundle", runnerBundleManifestFileName);
}

export function resolveSmokeExpectedStandbyMode(
  source: EnvSource = process.env,
): HostedStandbyMode | null {
  if (normalizeOptionalString(source.HOSTED_EXECUTION_SMOKE_EXPECTED_STANDBY_MODE) === null) {
    return null;
  }

  return readHostedStandbyMode({
    HOSTED_EXECUTION_STANDBY_MODE: source.HOSTED_EXECUTION_SMOKE_EXPECTED_STANDBY_MODE,
  });
}

export async function runSmokeHostedDeploy(input: {
  phase?: "artifact" | "serving";
  previousAdmissionDigest?: string | null;
  onModelAdmission?: (digest: string) => void;
  fetchImpl?: FetchLike;
  log?: (message: string) => void;
  source?: EnvSource;
} = {}): Promise<void> {
  const source = input.source ?? process.env;
  const fetchImpl = input.fetchImpl ?? fetch;
  const log = input.log ?? console.log;
  const workerBaseUrl = resolveSmokeWorkerBaseUrl(source);
  const smokeUserId = normalizeOptionalString(source.HOSTED_EXECUTION_SMOKE_USER_ID);
  const smokeVersionId = normalizeOptionalString(source.HOSTED_EXECUTION_SMOKE_VERSION_ID);
  const expectedStandbyMode = resolveSmokeExpectedStandbyMode(source);
  const shouldSmokeRunnerContainer = input.phase === "artifact" || readBooleanEnv(
    source.HOSTED_EXECUTION_SMOKE_RUNNER_CONTAINER,
    false,
  );
  const shouldSmokeDirectR2PresignedPut = readBooleanEnv(
    source.HOSTED_EXECUTION_SMOKE_DIRECT_R2_PRESIGNED_PUT,
    false,
  );
  if (shouldSmokeDirectR2PresignedPut && !shouldSmokeRunnerContainer) {
    throw new Error(
      "HOSTED_EXECUTION_SMOKE_DIRECT_R2_PRESIGNED_PUT requires HOSTED_EXECUTION_SMOKE_RUNNER_CONTAINER=true.",
    );
  }
  // Image admission is mandatory for production even when the optional
  // post-rollout Luna turn is disabled.
  const productionArtifact = input.phase === "artifact" && source.HOSTED_EXECUTION_VERCEL_OIDC_ENVIRONMENT === "production";
  const shouldSmokeLiveModelTurn = productionArtifact || readBooleanEnv(
    source.HOSTED_EXECUTION_SMOKE_LIVE_MODEL_TURN,
    false,
  );
  if (shouldSmokeLiveModelTurn && !shouldSmokeRunnerContainer) {
    throw new Error(
      "HOSTED_EXECUTION_SMOKE_LIVE_MODEL_TURN requires HOSTED_EXECUTION_SMOKE_RUNNER_CONTAINER=true.",
    );
  }
  const authorizationHeader = readSmokeOidcAuthorizationHeader(source);
  const versionOverrideHeaders = buildVersionOverrideHeaders(source);
  const smokeBaseUrl = `${workerBaseUrl}/`;

  await assertPublicWorkerSmoke({
    fetchImpl,
    healthUrl: new URL("/health", smokeBaseUrl).toString(),
    log,
    expectedStandbyMode,
    serviceBannerUrl: new URL("/", smokeBaseUrl).toString(),
    smokeVersionId,
    versionOverrideHeaders,
  });

  if (shouldSmokeRunnerContainer) {
    let runnerSmokeDispatcher: Agent | null = null;
    let runnerSmokeFetchImpl = fetchImpl;
    if (!input.fetchImpl) {
      runnerSmokeDispatcher = new Agent({
        bodyTimeout: 0,
        headersTimeout: 0,
      });
      const dispatcher = runnerSmokeDispatcher;
      runnerSmokeFetchImpl = (resource, init) => {
        const initWithDispatcher: RequestInit & { dispatcher: Agent } = {
          ...init,
          dispatcher,
        };
        return fetch(resource, initWithDispatcher);
      };
    }

    try {
      // One request per attempt runs every enabled check in the container that
      // attempt started. A second request would restart the container this
      // attempt just stopped, and that restart often misses the ready timeout.
      await assertRunnerContainerSmoke({
        fetchImpl: runnerSmokeFetchImpl,
        log,
        source,
        url: buildRunnerContainerSmokeUrl({
          directR2PresignedPut: shouldSmokeDirectR2PresignedPut,
          liveModelTurn: shouldSmokeLiveModelTurn,
          phase: input.phase,
          previousDigest: input.previousAdmissionDigest,
          workerVersion: smokeVersionId,
          smokeBaseUrl,
        }),
        versionOverrideHeaders,
        onModelAdmission: input.onModelAdmission,
        expectDirectR2PresignedPut: shouldSmokeDirectR2PresignedPut,
        expectLiveModelTurnModel: shouldSmokeLiveModelTurn
          ? DEPLOY_LIVE_MODEL_TURN_SMOKE_MODEL
          : null,
      });
    } finally {
      await runnerSmokeDispatcher?.close();
    }
  }

  if (input.phase === "artifact") {
    log("Isolated candidate artifact smoke checks passed.");
    return;
  }

  if (!smokeUserId) {
    log("Skipping authenticated hosted status check because HOSTED_EXECUTION_SMOKE_USER_ID is not configured.");
    log("Cloudflare hosted execution smoke checks passed.");
    return;
  }

  if (!authorizationHeader) {
    throw new Error(
      "HOSTED_EXECUTION_SMOKE_OIDC_TOKEN or VERCEL_OIDC_TOKEN is required when HOSTED_EXECUTION_SMOKE_USER_ID is set.",
    );
  }

  const status = await readSmokeUserStatus({
    authorizationHeader,
    boundUserId: smokeUserId,
    fetchImpl,
    url: new URL(buildCloudflareHostedControlUserStatusPath(smokeUserId), smokeBaseUrl).toString(),
    versionOverrideHeaders,
  });
  log(
    "Authenticated hosted status check passed. "
      + `mailboxLag=${JSON.stringify(status.mailboxLag)}`,
  );
  log("Cloudflare hosted execution smoke checks passed.");
}

async function assertRunnerContainerSmoke(input: {
  onModelAdmission?: (digest: string) => void;
  expectDirectR2PresignedPut: boolean;
  expectLiveModelTurnModel: string | null;
  fetchImpl: FetchLike;
  log: (message: string) => void;
  source: EnvSource;
  url: string;
  versionOverrideHeaders: Record<string, string> | undefined;
}): Promise<void> {
  // Validate retry configuration before touching the filesystem so a bad knob
  // reports itself rather than surfacing as a missing-manifest error.
  const retryPolicy = readRunnerContainerSmokeRetryPolicy(input.source);
  const expectedManifest = await readExpectedRunnerBundleManifest(input.source);
  const startedAtMs = Date.now();

  for (let attempt = 1; attempt <= retryPolicy.maxAttempts; attempt += 1) {
    const elapsedBeforeAttemptMs = Date.now() - startedAtMs;
    const requestDeadline = AbortSignal.timeout(
      Math.max(1, retryPolicy.maxWaitMs - elapsedBeforeAttemptMs),
    );
    try {
      // Each attempt addresses its own smoke Durable Object, so a retry gets a
      // fresh container-provisioning decision instead of re-reading the one
      // instance this run already pinned. Worker code updates immediately while
      // containers roll out gradually, so the first instance can legitimately be
      // pre-rollout, and polling it keeps it below the idle TTL that would
      // otherwise replace it.
      await readRunnerContainerSmoke({
        ...input,
        attempt,
        expectedManifest,
        signal: requestDeadline,
      });
      return;
    } catch (error) {
      const elapsedMs = Date.now() - startedAtMs;
      if (requestDeadline.aborted || elapsedMs >= retryPolicy.maxWaitMs) {
        const lastFailure = error instanceof Error ? error.message : String(error);
        throw new Error(
          `runner container smoke did not converge within ${retryPolicy.maxWaitMs}ms `
            + `(${attempt} attempts, ${elapsedMs}ms elapsed). Last failure: ${lastFailure}`,
        );
      }
      if (
        attempt >= retryPolicy.maxAttempts ||
        !(error instanceof RunnerContainerSmokeRetryableError)
      ) {
        throw error;
      }

      if (elapsedMs + retryPolicy.retryDelayMs >= retryPolicy.maxWaitMs) {
        throw new Error(
          `runner container smoke did not converge within ${retryPolicy.maxWaitMs}ms `
            + `(${attempt} attempts, ${elapsedMs}ms elapsed). Last failure: ${error.message}`,
        );
      }

      input.log(
        `Runner container smoke attempt ${attempt}/${retryPolicy.maxAttempts} failed `
          + `(${error.message}); retrying in ${retryPolicy.retryDelayMs}ms.`,
      );
      await sleep(retryPolicy.retryDelayMs);
    }
  }

  throw new Error("runner container smoke exhausted its attempts without a verdict.");
}

type SmokeStandbyInventory = {
  ready?: unknown;
  readyCount?: unknown;
  provisioningCount?: unknown;
  target?: unknown;
  releaseMatches?: unknown;
};

function assertSmokeStandbyInventory(
  inventory: SmokeStandbyInventory | null | undefined,
  source: Record<string, string | undefined>,
): void {
  const mode = resolveSmokeExpectedStandbyMode(source);
  if (mode === null || mode === "off") return;
  const target = resolveHostedStandbyEffectiveTarget({
    HOSTED_EXECUTION_STANDBY_MODE: mode,
    HOSTED_EXECUTION_STANDBY_TARGET: source.HOSTED_EXECUTION_STANDBY_TARGET,
  });
  if (!inventory || inventory.ready !== true || inventory.releaseMatches !== true
    || inventory.target !== target || inventory.readyCount !== target || inventory.provisioningCount !== 0) {
    throw new RunnerContainerSmokeRetryableError("Deploy standby inventory proof is missing or does not match the expected target.");
  }
}

async function readRunnerContainerSmoke(input: {
  log: (message: string) => void;
  attempt: number;
  onModelAdmission?: (digest: string) => void;
  expectDirectR2PresignedPut: boolean;
  expectLiveModelTurnModel: string | null;
  fetchImpl: FetchLike;
  expectedManifest: SmokeRunnerBundleManifest;
  signal: AbortSignal;
  source: EnvSource;
  url: string;
  versionOverrideHeaders: Record<string, string> | undefined;
}): Promise<SmokeRunnerBundleManifest | null> {
  const url = new URL(input.url);
  // Set before signing so the attempt is covered by the callback signature.
  url.searchParams.set("attempt", String(input.attempt));
  const payload = "";
  const signatureHeaders = await createHostedWebCallbackSignatureHeaders({
    environment: readHostedWebCallbackSigningEnvironment(input.source),
    method: "POST",
    path: url.pathname,
    payload,
    search: url.search,
  });
  const response = await input.fetchImpl(url, {
    body: payload,
    headers: {
      ...(input.versionOverrideHeaders ?? {}),
      ...signatureHeaders,
    },
    method: "POST",
    signal: input.signal,
  });

  if (!response.ok) {
    const failureBody = await readSmokeFailureBody(response);
    const message = `runner container smoke failed with HTTP ${response.status}${
      failureBody ? `: ${failureBody}` : "."
    }`;
    throw (
      response.status === 400 || response.status >= 500
      || (response.status === 404 && url.pathname === "/internal/deploy/artifact-smoke")
    )
      ? new RunnerContainerSmokeRetryableError(message)
      : new Error(message);
  }

  assertArtifactWorkerVersion(url, response);
  const responsePayload = await response.json() as {
    ok?: unknown;
    standbyInventory?: SmokeStandbyInventory | null;
    runnerContainer?: {
      codexShell?: SmokeCodexShellResult | null;
      directR2PresignedPut?: SmokeDirectR2PresignedPutResult | null;
      liveModelTurn?: SmokeLiveModelTurnResult | null;
      admissionDigest?: string;
      webModelTurns?: SmokeLiveModelTurnResult[];
      liveModelTurnFailure?: unknown;
      ok?: unknown;
      runnerBundle?: SmokeRunnerBundleManifest | null;
      service?: unknown;
    };
  };

  const liveModelTurnFailure = responsePayload.runnerContainer?.liveModelTurnFailure;
  if (typeof liveModelTurnFailure === "string") {
    // An old container's failed turn says nothing about this release, so rollout
    // skew is retried first. A failed turn on the expected bundle is final.
    assertSmokeRunnerBundleManifest(
      responsePayload.runnerContainer?.runnerBundle ?? null,
      input.expectedManifest,
    );
    throw new Error(
      `runner container live model turn smoke failed: ${
        redactSmokeFailureBody(liveModelTurnFailure).slice(0, 512)
      }`,
    );
  }

  if (responsePayload.ok !== true || responsePayload.runnerContainer?.ok !== true) {
    throw new RunnerContainerSmokeRetryableError(
      "runner container smoke did not return ok=true.",
    );
  }

  if (responsePayload.runnerContainer.service !== "cloudflare-hosted-runner-node") {
    throw new Error("runner container smoke did not return the expected service id.");
  }

  const runnerBundle = responsePayload.runnerContainer.runnerBundle ?? null;
  // A pre-rollout container can implement an older smoke response schema. Check
  // provenance before asserting current schema fields so that expected rollout
  // skew remains retryable instead of failing the deployment immediately.
  assertSmokeRunnerBundleManifest(runnerBundle, input.expectedManifest);
  if (new URL(input.url).pathname !== "/internal/deploy/artifact-smoke") {
    assertSmokeStandbyInventory(responsePayload.standbyInventory, input.source);
  }
  assertSmokeCodexShellResult(responsePayload.runnerContainer.codexShell);
  if (input.expectDirectR2PresignedPut) {
    assertSmokeDirectR2PresignedPutResult(responsePayload.runnerContainer.directR2PresignedPut);
  }
  if (input.expectLiveModelTurnModel !== null) {
    assertSmokeModelReceipts(url, responsePayload.runnerContainer, input.expectLiveModelTurnModel, input);
  }

  return runnerBundle;
}

async function readSmokeFailureBody(response: Response): Promise<string | null> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    return null;
  }

  const redacted = redactSmokeFailureBody(text)
    .replace(/\s+/gu, " ")
    .trim();
  return redacted.length > 0 ? redacted.slice(0, 512) : null;
}

function redactSmokeFailureBody(value: string): string {
  return value
    .replace(/(Authorization:\s*(?:Bearer|Basic)\s+)[^\s"',}]+/giu, "$1<REDACTED>")
    .replace(/(X-Amz-(?:Credential|Signature|Security-Token)=)[^&\s"',}]+/giu, "$1<REDACTED>")
    .replace(
      /("?(?:api|auth|access|refresh|id)?[_-]?(?:token|secret|password|private[_-]?jwk|key)"?\s*[:=]\s*["']?)[^"',\s}]+/giu,
      "$1<REDACTED>",
    );
}

function assertArtifactWorkerVersion(url: URL, response: Response): void {
  // The banner and this POST can reach different edge versions during propagation.
  const expected = url.searchParams.get("workerVersion");
  if (expected && response.headers.get("x-murph-artifact-worker-version") !== expected) {
    throw new RunnerContainerSmokeRetryableError("Candidate artifact smoke did not run the requested Worker version.");
  }
}

function buildRunnerContainerSmokeUrl(input: {
  directR2PresignedPut: boolean;
  liveModelTurn: boolean;
  previousDigest?: string | null;
  workerVersion: string | null;
  phase?: "artifact" | "serving";
  smokeBaseUrl: string;
}): string {
  const url = new URL(input.phase === "artifact"
    ? "/internal/deploy/artifact-smoke" : "/internal/deploy/container-smoke", input.smokeBaseUrl);
  if (input.phase === "artifact" && input.workerVersion) url.searchParams.set("workerVersion", input.workerVersion);
  if (input.phase === "artifact" && input.previousDigest !== undefined) url.searchParams.set("admission", input.previousDigest ?? "measure");
  if (input.directR2PresignedPut) {
    url.searchParams.set("directR2PresignedPut", "1");
  }
  if (input.liveModelTurn) {
    url.searchParams.set("liveModelTurn", "1");
  }
  return url.toString();
}

export function assertSmokeCodexShellResult(
  value: SmokeCodexShellResult | null | undefined,
): void {
  if (!value || typeof value !== "object") {
    throw new Error("runner container smoke did not return Codex shell metadata.");
  }
  if (value.client !== "codex-app-server") {
    throw new Error("runner container Codex shell smoke did not use the Codex app-server client.");
  }
  for (const [key, rawValue] of Object.entries({
    cliSurfaceContractBytes: value.cliSurfaceContractBytes,
    noteAddBytes: value.noteAddBytes,
    vaultCliLlmsBytes: value.vaultCliLlmsBytes,
    vaultCliPathBytes: value.vaultCliPathBytes,
    vaultShowBytes: value.vaultShowBytes,
  })) {
    if (typeof rawValue !== "number" || rawValue <= 0) {
      throw new Error(`runner container Codex shell smoke reported invalid ${key}.`);
    }
  }
  if (
    typeof value.cliSurfaceHotPathProofCount !== "number" ||
    value.cliSurfaceHotPathProofCount < HOSTED_RUNNER_SMOKE_CLI_SURFACE_HOT_PATH_PROOF_COUNT
  ) {
    throw new Error(
      "runner container Codex shell smoke did not prove assistant CLI surface hot-path schemas.",
    );
  }
  if (
    typeof value.healthCommonsCliGoalProofCount !== "number"
    || !Number.isInteger(value.healthCommonsCliGoalProofCount)
    || value.healthCommonsCliGoalProofCount
      !== HOSTED_RUNNER_SMOKE_HEALTH_COMMONS_CLI_GOAL_PROOF_COUNT
  ) {
    throw new Error(
      "runner container Codex shell smoke did not prove public Goal CLI round trips.",
    );
  }
  if (typeof value.stderrBytes !== "number" || value.stderrBytes < 0) {
    throw new Error("runner container Codex shell smoke reported invalid stderr bytes.");
  }
}

function assertSmokeDirectR2PresignedPutResult(
  value: SmokeDirectR2PresignedPutResult | null | undefined,
): void {
  if (!value || typeof value !== "object") {
    throw new Error("runner container direct R2 presigned PUT smoke did not return metadata.");
  }
  if (value.ok !== true || value.status !== 200) {
    throw new Error("runner container direct R2 presigned PUT smoke did not complete successfully.");
  }
  if (typeof value.byteLength !== "number" || value.byteLength <= 150 * 1024 * 1024) {
    throw new Error("runner container direct R2 presigned PUT smoke did not upload a large payload.");
  }
  if (typeof value.payloadSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(value.payloadSha256)) {
    throw new Error("runner container direct R2 presigned PUT smoke did not report a payload hash.");
  }
}

function assertSmokeModelReceipts(
  url: URL,
  container: { liveModelTurn?: SmokeLiveModelTurnResult | null; webModelTurns?: SmokeLiveModelTurnResult[]; admissionDigest?: string },
  expectedModel: string,
  evidence: { log: (message: string) => void; onModelAdmission?: (digest: string) => void },
): void {
  if (url.pathname !== "/internal/deploy/artifact-smoke") {
    assertSmokeLiveModelTurnResult(container.liveModelTurn, expectedModel);
    return;
  }
  const digest = container.admissionDigest;
  const measured = typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest) ? digest : null;
  const probes = deployAdmissionProbes(measured !== null && measured === url.searchParams.get("admission"));
  const turns = container.webModelTurns;
  if (!Array.isArray(turns) || turns.length !== probes.length) {
    throw new Error("Candidate runner did not prove all hosted web model admissions.");
  }
  probes.forEach(({ model, serviceTier }, index) => {
    assertSmokeLiveModelTurnResult(turns[index], model);
    if (turns[index]?.serviceTier !== serviceTier) throw new Error(`Candidate runner did not prove ${model} on ${serviceTier}.`);
  });
  evidence.log(`Live candidate model admission passed: ${probes.map(p => p.model + "/" + p.serviceTier).join(", ")}.`);
  if (measured) evidence.onModelAdmission?.(measured);
}

function assertSmokeLiveModelTurnResult(
  value: SmokeLiveModelTurnResult | null | undefined,
  expectedModel: string,
): void {
  if (!value || typeof value !== "object") {
    throw new Error("runner container live model turn smoke did not return metadata.");
  }
  if (value.model !== expectedModel) {
    throw new Error("runner container live model turn smoke did not use the expected model.");
  }
  if (typeof value.durationMs !== "number" || value.durationMs <= 0) {
    throw new Error("runner container live model turn smoke reported an invalid duration.");
  }
  if (value.egressGrantConsumed !== true) {
    throw new Error("runner container live model turn smoke did not consume the egress grant.");
  }
  if (typeof value.stdoutBytes !== "number" || value.stdoutBytes <= 0) {
    throw new Error("runner container live model turn smoke reported no codex exec output.");
  }
}

async function readExpectedRunnerBundleManifest(source: EnvSource): Promise<SmokeRunnerBundleManifest> {
  const manifestPath = resolveSmokeRunnerManifestPath(source);
  const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("runner smoke manifest must contain a JSON object.");
  }

  const manifest = parsed as SmokeRunnerBundleManifest;

  if (
    typeof manifest.bundleFingerprint !== "string" ||
    typeof manifest.sourceFingerprint !== "string"
  ) {
    throw new Error("runner smoke manifest is missing bundle/source fingerprints.");
  }
  if (
    manifest.releaseSha !== undefined
    && !/^[a-f0-9]{40}$/u.test(manifest.releaseSha)
  ) {
    throw new Error("runner smoke manifest has invalid public release provenance.");
  }

  return manifest;
}

function assertSmokeRunnerBundleManifest(
  actual: SmokeRunnerBundleManifest | null,
  expected: SmokeRunnerBundleManifest,
): void {
  const createManifestError = (message: string): Error =>
    new RunnerContainerSmokeRetryableError(message);

  if (!actual) {
    throw createManifestError(
      "runner container smoke did not return runner bundle metadata.",
    );
  }

  if (actual.buildSkipped === true) {
    throw new Error("runner container smoke returned a runner bundle assembled without rebuilding workspace artifacts.");
  }

  if (
    typeof actual.bundleFingerprint !== "string" ||
    typeof actual.sourceFingerprint !== "string" ||
    (expected.releaseSha !== undefined && typeof actual.releaseSha !== "string")
  ) {
    throw createManifestError(
      "runner container smoke returned incomplete runner bundle metadata.",
    );
  }

  if (
    actual.bundleFingerprint !== expected.bundleFingerprint ||
    actual.sourceFingerprint !== expected.sourceFingerprint ||
    actual.releaseSha !== expected.releaseSha
  ) {
    throw createManifestError(
      "runner container smoke did not run the expected runner bundle. "
        + `expected bundle=${expected.bundleFingerprint} source=${expected.sourceFingerprint} release=${expected.releaseSha ?? "legacy"}; `
        + `actual bundle=${actual.bundleFingerprint} source=${actual.sourceFingerprint} release=${actual.releaseSha ?? "legacy"}.`,
    );
  }
}

function readRunnerContainerSmokeRetryPolicy(source: EnvSource): SmokeRunnerRetryPolicy {
  const maxAttempts = parseOptionalStrictInteger(
    source.HOSTED_EXECUTION_SMOKE_RUNNER_MAX_ATTEMPTS,
    "HOSTED_EXECUTION_SMOKE_RUNNER_MAX_ATTEMPTS must be a positive integer.",
  ) ?? DEFAULT_RUNNER_CONTAINER_SMOKE_MAX_ATTEMPTS;
  const retryDelayMs = parseOptionalStrictInteger(
    source.HOSTED_EXECUTION_SMOKE_RUNNER_RETRY_DELAY_MS,
    "HOSTED_EXECUTION_SMOKE_RUNNER_RETRY_DELAY_MS must be a non-negative integer.",
  ) ?? DEFAULT_RUNNER_CONTAINER_SMOKE_RETRY_DELAY_MS;

  const maxWaitMs = parseOptionalStrictInteger(
    source.HOSTED_EXECUTION_SMOKE_RUNNER_MAX_WAIT_MS,
    "HOSTED_EXECUTION_SMOKE_RUNNER_MAX_WAIT_MS must be a non-negative integer.",
  ) ?? DEFAULT_RUNNER_CONTAINER_SMOKE_MAX_WAIT_MS;

  if (maxAttempts < 1) {
    throw new Error("HOSTED_EXECUTION_SMOKE_RUNNER_MAX_ATTEMPTS must be a positive integer.");
  }

  if (retryDelayMs < 0) {
    throw new Error("HOSTED_EXECUTION_SMOKE_RUNNER_RETRY_DELAY_MS must be a non-negative integer.");
  }

  if (maxWaitMs < 0) {
    throw new Error("HOSTED_EXECUTION_SMOKE_RUNNER_MAX_WAIT_MS must be a non-negative integer.");
  }

  return {
    maxAttempts,
    maxWaitMs,
    retryDelayMs,
  };
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return;
  }

  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function assertPublicWorkerSmoke(input: {
  expectedStandbyMode: HostedStandbyMode | null;
  fetchImpl: FetchLike;
  healthUrl: string;
  log: (message: string) => void;
  serviceBannerUrl: string;
  smokeVersionId: string | null;
  versionOverrideHeaders: Record<string, string> | undefined;
}): Promise<void> {
  for (let attempt = 1; attempt <= WORKER_VERSION_SMOKE_MAX_ATTEMPTS; attempt += 1) {
    try {
      await assertServiceBanner(
        input.fetchImpl,
        input.serviceBannerUrl,
        input.smokeVersionId,
        input.versionOverrideHeaders,
      );
      await assertHealth(
        input.fetchImpl,
        input.healthUrl,
        input.expectedStandbyMode,
        input.smokeVersionId,
        input.versionOverrideHeaders,
      );
      return;
    } catch (error) {
      if (
        !(error instanceof SmokeWorkerVersionMismatchError) ||
        attempt >= WORKER_VERSION_SMOKE_MAX_ATTEMPTS
      ) {
        throw error;
      }

      input.log(
        `Worker version smoke attempt ${attempt}/${WORKER_VERSION_SMOKE_MAX_ATTEMPTS} failed `
          + `(${error.message}); retrying in ${WORKER_VERSION_SMOKE_RETRY_DELAY_MS}ms.`,
      );
      await sleep(WORKER_VERSION_SMOKE_RETRY_DELAY_MS);
    }
  }
}

async function assertHealth(
  fetchImpl: FetchLike,
  url: string,
  expectedStandbyMode: HostedStandbyMode | null,
  expectedVersionId: string | null,
  versionOverrideHeaders: Record<string, string> | undefined,
): Promise<void> {
  const payload = await readSmokePublicPayload(fetchImpl, url, versionOverrideHeaders, "worker health check");

  if (payload.ok !== true) {
    throw new Error("worker health check did not return ok=true.");
  }

  if (expectedStandbyMode !== null && payload.standbyMode !== expectedStandbyMode) {
    throw new Error(
      `worker health check did not report standby mode ${expectedStandbyMode}.`,
    );
  }

  assertSmokeWorkerVersion(payload, expectedVersionId, "worker health check");
}

async function assertServiceBanner(
  fetchImpl: FetchLike,
  url: string,
  expectedVersionId: string | null,
  versionOverrideHeaders: Record<string, string> | undefined,
): Promise<void> {
  const payload = await readSmokePublicPayload(fetchImpl, url, versionOverrideHeaders, "worker banner check");

  if (payload.ok !== true) {
    throw new Error("worker banner check did not return ok=true.");
  }

  if (payload.service !== "cloudflare-hosted-runner") {
    throw new Error("worker banner check did not return the expected service id.");
  }

  assertSmokeWorkerVersion(payload, expectedVersionId, "worker banner check");
}

async function readSmokePublicPayload(
  fetchImpl: FetchLike,
  url: string,
  versionOverrideHeaders: Record<string, string> | undefined,
  action: string,
): Promise<{
  ok?: unknown;
  service?: unknown;
  standbyMode?: unknown;
  workerVersionId?: unknown;
}> {
  const response = await fetchImpl(url, {
    headers: versionOverrideHeaders,
  });

  if (!response.ok) {
    throw new Error(`${action} failed with HTTP ${response.status}.`);
  }

  return await response.json() as {
    ok?: unknown;
    service?: unknown;
    standbyMode?: unknown;
    workerVersionId?: unknown;
  };
}

function assertSmokeWorkerVersion(
  payload: { workerVersionId?: unknown },
  expectedVersionId: string | null,
  action: string,
): void {
  if (!expectedVersionId) {
    return;
  }

  if (
    typeof payload.workerVersionId !== "string" ||
    payload.workerVersionId.trim().length === 0
  ) {
    throw new Error(`${action} did not report Worker version metadata.`);
  }

  if (payload.workerVersionId !== expectedVersionId) {
    throw new SmokeWorkerVersionMismatchError(
      `${action} did not run the requested Worker version.`,
    );
  }
}

async function readSmokeUserStatus(input: SmokeControlRequest): Promise<SmokeUserStatus> {
  const response = await sendSmokeControlRequest({
    ...input,
    action: "Hosted execution status check",
  });

  return parseHostedRunnerStatusResponse(await response.json());
}

async function sendSmokeControlRequest(input: SmokeControlRequest & {
  action: string;
  body?: string;
  method?: "GET" | "POST";
}): Promise<Response> {
  const response = await input.fetchImpl(input.url, {
    body: input.body,
    headers: {
      ...(input.body ? { "content-type": "application/json; charset=utf-8" } : {}),
      ...(input.versionOverrideHeaders ?? {}),
      authorization: input.authorizationHeader,
      [HOSTED_EXECUTION_USER_ID_HEADER]: input.boundUserId,
    },
    method: input.method ?? "GET",
  });

  if (!response.ok) {
    throw new Error(`${input.action} failed with HTTP ${response.status}.`);
  }

  return response;
}

function readSmokeOidcAuthorizationHeader(source: EnvSource): string | null {
  const token = readFirstConfiguredString(
    source.HOSTED_EXECUTION_SMOKE_OIDC_TOKEN,
    source.VERCEL_OIDC_TOKEN,
  );

  if (!token) {
    return null;
  }

  const normalized = readBearerAuthorizationToken(token.startsWith("Bearer ") ? token : `Bearer ${token}`);
  return normalized ? `Bearer ${normalized}` : null;
}

function readFirstConfiguredString(...values: Array<string | undefined>): string | null {
  for (const value of values) {
    const normalized = normalizeOptionalString(value);

    if (normalized) {
      return normalized;
    }
  }

  return null;
}

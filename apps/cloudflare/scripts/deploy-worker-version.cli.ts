import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  runHostedWorkerDeployment,
  type DeploymentStatusPayload,
  type HostedWorkerDeploymentResult,
} from "./deploy-worker-version.shared.js";
import { assertPreparedDeployArtifacts, readRunnerBundleManifest } from "./deploy-artifacts.js";
import {
  parseJsonValue,
  requireConfiguredString,
} from "./deploy-automation/shared.ts";
import { assertHostedDeployEnvironmentAsync } from "./deploy-preflight.js";
import { assertPrivateGameImageVariants } from "./deploy-game-images.ts";
import { assertHostedWebProtocolAdmission } from "./deploy-web-protocol.ts";
import { resolveDeployWorkerCliPaths } from "./deploy-worker-version-paths.js";
import { assertReleaseNotBehindLive } from "./deploy-release-order.ts";
import { readLiveRunnerReleaseSha, stageHostedRunnerRelease } from "./stage-runner-release.ts";
import { previousAdmissionDigest, productionAdmissionProof, stampAdmissionProof } from "./deploy-model-admission.ts";
import { verifyRecoverySources } from "./deploy-rollback-recovery.ts";
import { createRunnerReleaseProvider } from "./runner-release-provider.ts";
import { runSmokeHostedDeploy } from "./smoke-hosted-deploy.shared.ts";
import { prepareHostedContainerDeployImage } from "./prepare-container-deploy-image.ts";
import {
  readRollbackSecretSources,
  assertRetiredInferenceSecretsRemoved,
  hasRetiredInferenceSecrets,
  readExpectedWorkerSecrets,
} from "./deploy-retired-inference-secrets.ts";
import {
  createCloudflareContainerProvider,
  buildContainerReleaseEntries,
  type WranglerContainerAction,
  parseWranglerWorkerVersionId,
  readCloudflareContainerApplicationIdentities,
  readRenderedContainerIdentities,
} from "./container-release-receipt.js";
import {
  buildHostedLifecycleWranglerArgs,
  resolveHostedLifecycleBucketNames,
} from "./r2-lifecycle.js";
import {
  runWranglerJson,
  runWranglerLogged,
  runWranglerLoggedCaptured,
} from "./wrangler-runner.js";

type EnvSource = Readonly<Record<string, string | undefined>>;

export async function runDeployWorkerVersionCli(
  argv: string[],
  options: {
    deployRoot?: string;
    env?: Readonly<Record<string, string | undefined>>;
    log?: boolean;
    runHostedWorkerDeployment?: typeof runHostedWorkerDeployment;
  } = {},
): Promise<HostedWorkerDeploymentResult> {
  const deployRoot = resolveDeployRoot(options.deployRoot);
  const { configPath, resultPath, runnerBundleDir, secretsFilePath } = resolveDeployWorkerCliPaths(argv, {
    deployRoot,
  });
  const env = options.env ?? process.env;
  const workerName = requireConfiguredString(env.CF_WORKER_NAME, "CF_WORKER_NAME");

  const result = await (options.runHostedWorkerDeployment ?? runHostedWorkerDeployment)({
    configPath,
    dependencies: {
      async deployDirect(input) {
        const retainServingRunner = input.containerRolloutMode === "worker-only";
        const immediate = input.containerRolloutMode === "immediate";
        const recovery = readRecoveryVersions(env, input.includeSecrets);
        // Retaining an image does not attest an older protocol requirement.
        // Worker-only deployments must preserve the same Web consumer floor.
        const admitWeb = () => assertHostedWebProtocolAdmission(env);
        const assertActivationAllowed = async (expectedLiveVersion: string): Promise<void> => {
          await admitWeb();
          await assertPrivateGameImageVariants(env);
          // Recheck Worker identity after the bounded Web I/O, not before it.
          await assertLiveVersion(input.workerName, input.configPath, expectedLiveVersion);
        };
        await admitWeb();
        await assertPrivateGameImageVariants(env);
        const containerProvider = createCloudflareContainerProvider({
          accountId: requireConfiguredString(env.CLOUDFLARE_ACCOUNT_ID, "CLOUDFLARE_ACCOUNT_ID"),
          apiToken: requireConfiguredString(env.CLOUDFLARE_API_TOKEN, "CLOUDFLARE_API_TOKEN"),
        });
        const releaseProvider = createRunnerReleaseProvider({
          accountId: requireConfiguredString(env.CLOUDFLARE_ACCOUNT_ID, "CLOUDFLARE_ACCOUNT_ID"),
          apiToken: requireConfiguredString(env.CLOUDFLARE_API_TOKEN, "CLOUDFLARE_API_TOKEN"),
        });
        const current = await readCurrentDeployment(input.workerName, input.configPath);
        const currentVersionId = requireSingleLiveVersion(current);
        const currentVersion = await releaseProvider.readWorkerVersion(input.workerName, currentVersionId);
        const { releaseSha } = await readRunnerBundleManifest(runnerBundleDir);
        await assertReleaseNotBehindLive({
          releaseSha, liveReleaseSha: readLiveRunnerReleaseSha(currentVersion), checkoutDir: deployRoot,
        });
        const stageSourceVersionId = recovery[0]?.id ?? currentVersionId;
        const readHistory = (expectedSourceVersionId: string) => releaseProvider.readRecentWorkerVersionIds(
          input.workerName, expectedSourceVersionId === recovery[0]?.id && recovery.length === 2 ? 3 : 2,
        );
        const assertUploadSource = async (expectedSourceVersionId: string): Promise<string[]> => {
          const before = await readHistory(expectedSourceVersionId);
          if (before[0] !== expectedSourceVersionId
            || (expectedSourceVersionId === recovery[0]?.id && (before.length !== recovery.length + 1
              || before[recovery.length] !== currentVersionId || recovery.some(({ id }, index) => before[index] !== id)))) {
            throw new Error("Worker inheritance source changed before upload; resolve version drift before retrying.");
          }
          return before;
        };
        const recoveredRollback = await verifyRecoverySources({
          currentVersion, currentVersionId, currentDeploymentCreatedOn: current!.created_on,
          sources: await Promise.all(recovery.map(async source => ({ ...source, version: await releaseProvider.readWorkerVersion(input.workerName, source.id) }))),
          assertRollbackHistory: () => releaseProvider.assertRollbackHistory(input.workerName, currentVersionId, recovery.map(({ id }) => id)),
        });
        if (recovery.length) await assertUploadSource(stageSourceVersionId);
        const preparedConfigPath = await prepareHostedContainerDeployImage({
          accountId: requireConfiguredString(env.CLOUDFLARE_ACCOUNT_ID, "CLOUDFLARE_ACCOUNT_ID"),
          configPath: input.configPath,
          ...(retainServingRunner ? {} : { release: { currentVersion, immediate, releaseSha, listApplications: containerProvider.listApplications } }),
        });
        await applyHostedTransientLifecycleRules({ deployRoot, source: env });
        const staged = await stageHostedRunnerRelease({
          configPath: preparedConfigPath,
          currentVersion, releaseSha, retainServingRunner, immediate, requireStableServingImage: recoveredRollback,
          currentVersionId,
          listApplications: containerProvider.listApplications,
        });
        const renderedContainers = await readRenderedContainerIdentities(staged.configPath);
        await assertLiveVersion(input.workerName, input.configPath, currentVersionId);
        const readPropagatedWorkerVersion = (versionId: string) => releaseProvider.readWorkerVersion(
          input.workerName,
          versionId,
          {
            waitForPropagation: true,
            ...(options.log ?? true ? {
              onPropagationRetry: () => {
                console.log("Uploaded Worker version read returned HTTP 404 (100146); waiting for Cloudflare version propagation.");
              },
            } : {}),
          },
        );
        const uploadVersion = async (configPath: string, expectedSourceVersionId: string): Promise<string> => {
          const expectedSecrets = await readExpectedWorkerSecrets({
            configPath, currentVersion, currentVersionId,
            ...(input.includeSecrets ? { secretsFilePath: input.secretsFilePath } : {}),
          });
          const before = await assertUploadSource(expectedSourceVersionId);
          const output = await runWranglerLoggedCaptured([
            "versions", "upload", "--config", configPath, "--name", input.workerName,
            "--message", input.deploymentMessage, "--tag", input.versionTag,
            ...(input.includeSecrets ? ["--secrets-file", input.secretsFilePath] : []),
          ]);
          let versionId = parseWranglerWorkerVersionId(`${output.stdout}\n${output.stderr}`);
          await waitForUploadHistory(before, versionId, () => readHistory(expectedSourceVersionId));
          let version = await readPropagatedWorkerVersion(versionId);
          const retainedSecrets = recoveredRollback && expectedSourceVersionId === stageSourceVersionId
            ? await readRollbackSecretSources(currentVersion, currentVersionId, input.secretsFilePath) : undefined;
          if (hasRetiredInferenceSecrets(version, versionId) || retainedSecrets) {
            const beforePatch = await releaseProvider.readRecentWorkerVersionIds(input.workerName);
            if (beforePatch[0] !== versionId) throw new Error("Worker version changed before secret retirement; no patch attempted.");
            const patchedId = await releaseProvider.removeRetiredInferenceSecrets({
              workerName: input.workerName, versionMessage: input.deploymentMessage, versionTag: input.versionTag,
              ...(retainedSecrets ? { retainedSecrets } : {}),
            });
            await waitForUploadHistory(
              beforePatch,
              patchedId,
              () => releaseProvider.readRecentWorkerVersionIds(input.workerName),
              {
                changedMessage: "Worker version history changed during secret retirement; patched version will not be activated.",
                timeoutMessage: "Patched Worker version did not appear in version history; patched version will not be activated.",
              },
            );
            versionId = patchedId;
            version = await readPropagatedWorkerVersion(versionId);
          }
          assertRetiredInferenceSecretsRemoved(version, versionId, expectedSecrets);
          return versionId;
        };
        const activateVersion = async (configPath: string, versionId: string, expectedLiveVersion: string): Promise<void> => {
          await assertActivationAllowed(expectedLiveVersion);
          await runWranglerLogged([
            "versions", "deploy", `${versionId}@100%`, "--yes", "--config", configPath,
            "--name", input.workerName, "--message", input.deploymentMessage,
          ]);
          await assertLiveVersion(input.workerName, input.configPath, versionId);
        };
        const stageVersionId = await uploadVersion(staged.configPath, stageSourceVersionId);
        await assertLiveVersion(input.workerName, input.configPath, currentVersionId);
        // One-time retirement is drain-proven and happens before increasing the
        // serving ceiling. Never refill the retired application on a retry.
        for (const retirement of staged.retirements) {
          await releaseProvider.assertDrained(retirement.applicationId);
          await assertActivationAllowed(currentVersionId);
          await releaseProvider.retireApplication(retirement);
        }
        const before = await readCloudflareContainerApplicationIdentities(
          renderedContainers, containerProvider.listApplications, "before", containerProvider.readRollout,
        );
        const serving = staged.applications.find(application => application.name === staged.activeApplicationName);
        if (serving?.applicationId) await releaseProvider.assertCapacity({
          applicationId: serving.applicationId, specification: serving.specification,
        });
        // Prove the isolated artifact before making the compatibility reader live.
        for (const application of staged.applications.filter(application => application.className === "DeploySmokeRunnerContainer")) {
          await assertActivationAllowed(currentVersionId);
          await releaseProvider.admitApplication(application);
          await releaseProvider.assertApplicationReady({ ...application, listApplications: containerProvider.listApplications });
        }
        await activateVersion(staged.configPath, stageVersionId, currentVersionId);
        const proof = serving && env.HOSTED_EXECUTION_VERCEL_OIDC_ENVIRONMENT === "production"
          ? await productionAdmissionProof({ deployRoot, releaseSha, workflowSha: env.GITHUB_SHA,
            secretsFile: input.includeSecrets ? input.secretsFilePath : undefined, day: new Date().toISOString().slice(0, 10) }) : null;
        let admittedDigest: string | null = null;
        if (serving) {
          // This endpoint cannot allocate member slots, even if an older Worker
          // receives the request during edge propagation (it returns 404).
          await runSmokeHostedDeploy({
            phase: "artifact",
            ...(proof ? {
              previousAdmissionDigest: previousAdmissionDigest(currentVersion, proof),
              onModelAdmission: (digest: string) => { admittedDigest = digest; },
            } : {}),
            source: {
              ...env,
              HOSTED_EXECUTION_SMOKE_RUNNER_CONTAINER: "true",
              HOSTED_EXECUTION_SMOKE_DIRECT_R2_PRESIGNED_PUT: "true",
              HOSTED_EXECUTION_SMOKE_VERSION_ID: stageVersionId,
              HOSTED_EXECUTION_SMOKE_RUNNER_MANIFEST_PATH: path.join(runnerBundleDir, ".murph-runner-bundle-manifest.json"),
            },
          }).catch(async (error: unknown) => {
            if (staged.rejectedConfigPath) {
              await assertLiveVersion(input.workerName, input.configPath, stageVersionId);
              const cleared = await uploadVersion(staged.rejectedConfigPath, stageVersionId);
              await activateVersion(staged.rejectedConfigPath, cleared, stageVersionId);
            }
            throw error;
          });
          await assertActivationAllowed(stageVersionId);
          await releaseProvider.admitApplication(serving);
          await releaseProvider.assertApplicationReady({ ...serving, listApplications: containerProvider.listApplications });
        }
        const prepared = await readCloudflareContainerApplicationIdentities(
          renderedContainers, containerProvider.listApplications, "after", containerProvider.readRollout,
        );
        // Receipts describe the completed native effect, including resumed
        // rollouts whose mutation was accepted during an earlier deploy attempt.
        const actions: WranglerContainerAction[] = renderedContainers.map(container => {
          const previous = before.find(entry => entry.applicationName === container.applicationName);
          const current = prepared.find(entry => entry.applicationName === container.applicationName);
          if (!current || (!staged.workerOnly && current.activeRollout)) throw new Error("Native runner distribution is incomplete.");
          const unchanged = previous && previous.version === current.version && previous.image === current.image
            && JSON.stringify(previous.activeRollout) === JSON.stringify(current.activeRollout);
          return { ...container, action: !previous ? "created" : unchanged ? "unchanged" : "modified" };
        });
        const containers = buildContainerReleaseEntries({ actions, before, after: prepared });
        await runSmokeHostedDeploy({
          source: {
            ...env,
            HOSTED_EXECUTION_RUNNER_DEPLOYMENT: JSON.stringify(staged.deployment),
            ...(staged.workerOnly && env.HOSTED_EXECUTION_VERCEL_OIDC_ENVIRONMENT === "production"
              ? { HOSTED_EXECUTION_SMOKE_LIVE_MODEL_TURN: "true" } : {}),
            HOSTED_EXECUTION_SMOKE_RUNNER_CONTAINER: "true",
            HOSTED_EXECUTION_SMOKE_VERSION_ID: stageVersionId,
            HOSTED_EXECUTION_SMOKE_RUNNER_MANIFEST_PATH: path.join(runnerBundleDir, ".murph-runner-bundle-manifest.json"),
          },
        });
        await assertLiveVersion(input.workerName, input.configPath, stageVersionId);
        if (admittedDigest) await stampAdmissionProof(staged.promotionConfigPath, `${proof}:${admittedDigest}`);
        const workerVersionId = staged.workerOnly ? stageVersionId : await uploadVersion(staged.promotionConfigPath, stageVersionId);
        if (!staged.workerOnly) await activateVersion(staged.promotionConfigPath, workerVersionId, stageVersionId);
        const after = await readCloudflareContainerApplicationIdentities(
          renderedContainers, containerProvider.listApplications, "after", containerProvider.readRollout,
        );
        // Version publication must not create or update any native application.
        buildContainerReleaseEntries({ before: prepared, after, actions: actions.map((entry) => ({ ...entry, action: "unchanged" })) });
        await writeFile(input.configPath, await readFile(staged.promotionConfigPath, "utf8"), "utf8");
        return { containers, workerVersionId };
      },
      mkdir,
      readCurrentDeployment,
      validateDeployEnvironment: async (input) => {
        await assertHostedDeployEnvironmentAsync(input.source, {
          deployWorker: input.deployWorker,
        });
      },
      validatePreparedArtifacts: assertPreparedDeployArtifacts,
      writeFile,
    },
    env,
    resultPath,
    runnerBundleDir,
    secretsFilePath,
    workerName,
  });

  if (options.log ?? true) {
    console.log("Deployed Cloudflare Worker with native runner rollout evidence.");
    console.log(`Smoke version: ${result.smokeVersionId}`);
  }

  return result;
}

async function waitForUploadHistory(
  before: readonly string[],
  uploadedId: string,
  readHistory: () => Promise<string[]>,
  messages: { changedMessage?: string; timeoutMessage?: string } = {},
): Promise<void> {
  const changedMessage = messages.changedMessage
    ?? "Worker version history changed during upload; uploaded version will not be activated.";
  const timeoutMessage = messages.timeoutMessage
    ?? "Uploaded Worker version did not appear in version history; uploaded version will not be activated.";
  if (before.includes(uploadedId)) {
    throw new Error(changedMessage);
  }
  const deadline = Date.now() + 10_000;
  const expected = [uploadedId, ...before].slice(0, Math.max(2, before.length));
  for (;;) {
    const observed = await readHistory();
    if (observed.length === expected.length && observed.every((id, index) => id === expected[index])) return;
    if (observed.length !== before.length || observed.some((id, i) => id !== before[i])) {
      throw new Error(changedMessage);
    }
    if (Date.now() >= deadline) {
      throw new Error(timeoutMessage);
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

function readRecoveryVersions(source: EnvSource, includeSecrets: boolean): { id: string; tag: string }[] {
  const idInput = source.HOSTED_EXECUTION_RECOVERY_VERSION_ID;
  const tagInput = source.HOSTED_EXECUTION_RECOVERY_VERSION_TAG;
  if (!idInput && !tagInput) return [];
  const ids = (idInput ?? "").split(",");
  // Preserve arbitrary legacy single tags. Two uploads require two exact, ordered tags.
  const tags = ids.length === 1 ? [tagInput ?? ""] : (tagInput ?? "").split(",");
  if (ids.length > 2 || new Set(ids).size !== ids.length || ids.length !== tags.length
    || ids.some(id => !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(id))
    || tags.some(tag => !tag.trim() || tag !== tag.trim())) {
    throw new Error("Worker recovery requires an exact full version UUID and nonempty version tag for each of one or two uploads.");
  }
  if (!includeSecrets) throw new Error("Worker recovery requires synchronized secrets.");
  return ids.map((id, index) => ({ id, tag: tags[index]! }));
}

async function applyHostedTransientLifecycleRules(input: {
  deployRoot: string;
  source: EnvSource;
}): Promise<void> {
  const lifecycleConfigPath = path.join(input.deployRoot, "r2-bundles-lifecycle.json");

  for (const bucketName of resolveHostedLifecycleBucketNames(input.source)) {
    await runWranglerLogged(
      buildHostedLifecycleWranglerArgs({
        bucketName,
        lifecycleConfigPath,
      }),
      {
        cwd: input.deployRoot,
      },
    );
  }
}

function resolveDeployRoot(deployRoot: string | undefined): string {
  if (deployRoot) {
    return path.resolve(deployRoot);
  }

  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

async function readCurrentDeployment(
  currentWorkerName: string,
  currentConfigPath: string,
): Promise<DeploymentStatusPayload | null> {
  try {
    const stdout = await runWranglerJson([
      "deployments",
      "status",
      "--config",
      currentConfigPath,
      "--json",
      "--name",
      currentWorkerName,
    ]);

    return parseJsonValue<DeploymentStatusPayload>(
      stdout,
      `Wrangler deployment status for worker ${currentWorkerName}`,
    );
  } catch (error) {
    if (isWranglerNoDeploymentsError(error)) {
      return null;
    }

    throw error;
  }
}

function isWranglerNoDeploymentsError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("has no deployments");
}

function requireSingleLiveVersion(deployment: DeploymentStatusPayload | null): string {
  if (deployment?.versions.length !== 1 || deployment.versions[0]?.percentage !== 100) {
    throw new Error("Staged runner deployment requires one authoritative live Worker version.");
  }
  return deployment.versions[0].version_id;
}

async function assertLiveVersion(workerName: string, configPath: string, expected: string): Promise<void> {
  if (requireSingleLiveVersion(await readCurrentDeployment(workerName, configPath)) !== expected) {
    throw new Error("Live Worker changed during runner preparation; promotion stopped.");
  }
}

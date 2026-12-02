import { randomUUID } from "node:crypto";
import process from "node:process";

import { assertHostedLocalVitestSelection } from "./e2e-test-selection.ts";

import {
  removeHostedLocalWebAuthorityFromProcessEnvironment,
  sanitizeHostedLocalGenericEnvironment,
} from "./authority-env.ts";
import {
  ForegroundCommandSignalError,
  runForegroundCommand,
} from "./process.ts";
import { hostedLocalHarnessRepoRoot } from "./repo.ts";
import {
  HOSTED_STRIPE_BILLING_LIVE_SCENARIO,
  partitionHostedStripeBillingLiveEnvironment,
} from "./stripe-billing-live-config.ts";

const HOSTED_RUNNER_LOCAL_BUILD_ID_ENV = "MURPH_HOSTED_RUNNER_LOCAL_BUILD_ID";
const HOSTED_LOCAL_E2E_RUNNER_SMOKE_ONCE_ENV =
  "MURPH_HOSTED_LOCAL_E2E_RUNNER_SMOKE_ONCE";
const HOSTED_LOCAL_E2E_RUNNER_SMOKE_PROVED_BUILD_ID_ENV =
  "MURPH_HOSTED_LOCAL_E2E_RUNNER_SMOKE_PROVED_BUILD_ID";
const HOSTED_WEB_PRISMA_GENERATED_PREPARED_ENV =
  "MURPH_HOSTED_WEB_PRISMA_GENERATED_PREPARED";
const HEALTH_COMMONS_GENERATED_PREPARED_ENV = "MURPH_HEALTH_COMMONS_GENERATED_PREPARED";
const SCENARIO_RUNNER_CLEANUP_TIMEOUT_MS = 60_000;
const HOSTED_LOCAL_E2E_TEST_CONTROLS_ENV =
  "MURPH_HOSTED_LOCAL_E2E_TEST_CONTROLS";
const FINAL_RUNNER_CLEANUP_TIMEOUT_MS = 60_000;
const JUNCTION_WEARABLE_LIVE_ENV = "MURPH_E2E_JUNCTION_WEARABLE_LIVE";
const JUNCTION_WEARABLE_RETIRED_ENV_KEYS = [
  "MURPH_E2E_OURA_PASSWORD",
] as const;
const JUNCTION_WEARABLE_LIVE_ENV_KEYS = [
  "JUNCTION_API_KEY",
  "JUNCTION_CLIENT_USER_ID_SECRET",
  "JUNCTION_ENV",
  "JUNCTION_REGION",
  "KERNEL_API_KEY",
  JUNCTION_WEARABLE_LIVE_ENV,
  "MURPH_E2E_GARMIN_EMAIL",
  "MURPH_E2E_GARMIN_PASSWORD",
  "MURPH_E2E_JUNCTION_GARMIN_MEMBER_ID",
  "MURPH_E2E_JUNCTION_OURA_MEMBER_ID",
  "MURPH_E2E_JUNCTION_WEARABLE_SOURCES",
  "MURPH_E2E_JUNCTION_WEARABLE_DATA",
  "MURPH_E2E_JUNCTION_WEARABLE_DATA_RECEIPT",
  "MURPH_E2E_JUNCTION_WHOOP_MEMBER_ID",
  "MURPH_E2E_KERNEL_CLI_PATH",
  "MURPH_E2E_OURA_EMAIL",
  "MURPH_E2E_OURA_OTP",
  "MURPH_E2E_PROVIDER_BROWSER",
  "MURPH_E2E_WHOOP_EMAIL",
  "MURPH_E2E_WHOOP_OTP",
  "MURPH_E2E_WHOOP_PASSWORD",
  "MURPH_E2E_WEARABLE_HEADLESS",
  "MURPH_E2E_WEARABLE_TIMEOUT_MS",
] as const;

interface HostedLocalE2eRunnerCleanupOptions {
  ignoreRunnerCleanupErrors: boolean;
  removeRunnerImages: boolean;
  runnerCleanupTimeoutMs: number;
}

export type HostedLocalE2eScenarioSelection = string | readonly string[];

export interface HostedLocalE2eScenario {
  aliases?: readonly HostedLocalE2eScenarioName[];
  file: string;
  dedicatedVitestProcess?: boolean;
  manualOnly?: boolean;
  name: Exclude<HostedLocalE2eScenarioName, "all">;
  requiresParserToolchain?: boolean;
  /**
   * Run one matching suite per Vitest process when a scenario needs multiple
   * process-scoped full-stack profiles from the same test file.
   */
  vitestProcessTestNamePatterns?: readonly [string, ...string[]];
  /** Optional parallel partition for a scenario that normally runs unfiltered. */
  vitestShardOnlyTestNamePatterns?: readonly [string, ...string[]];
  /**
   * Normal hosted E2E scenarios run the production Worker/Runner/UserRunner
   * graph. Set this only for deliberate fault-injection scenarios that need
   * hosted-local test RPCs such as active-operation drop, activity expiry, or
   * stuck-invocation setup.
   */
  testControls?: boolean;
}

// Each first-contact journey seeds its own member. Keep the ordered steps
// inside each journey together and balance the six fast-gate journeys 3 + 3.
const linqDeliveryProcessShardPatterns = [
  [
    "derives stable numeric",
    "extracts only the first retry_later",
    "summarizes direct-wake",
    "releases a blocked direct-wake",
    "sends the first-contact",
    "continues a real Web-model",
    "sends a Linq reply",
    "reconciles a lost rich-link",
    "does not repeat the signup",
    "hosted local Linq checkpoint replay",
  ].join("|"),
  [
    "falls back to URL text",
    "recovers a pre-accept rich-link",
    "delivers model-authored progress",
    "keeps Linq context",
    "keeps replying when",
    "hosted local Linq direct retry recovery",
    "hosted local Linq stale scheduled wake",
  ].join("|"),
] as const;

const scenarioRegistry = [
  {
    file: "apps/cloudflare/test/hosted-local-recap-files-e2e.test.ts",
    name: "recap-show-files",
    // Runs in the native Linux permission gate, not emulated Docker suites.
    manualOnly: true,
    dedicatedVitestProcess: true,
  },
  {
    manualOnly: true,
    name: "hot-admission-latency",
    testControls: true,
  },
  {
    manualOnly: true,
    name: "active-turn-latency",
    testControls: true,
  },
  { name: "checkpoint-baseline", file: "apps/cloudflare/test/hosted-runtime-checkpoint-baseline-e2e.test.ts" },
  {
    manualOnly: true,
    name: "cold-start-benchmark",
    testControls: true,
  },
  {
    manualOnly: true,
    name: "container-continuity",
    testControls: true,
  },
  {
    manualOnly: true,
    name: "codex-container-continuity",
    testControls: true,
  },
  { name: "codex-gateway-prefix", manualOnly: true },
  { name: "codex-long-thread", manualOnly: true },
  { name: "device-connect" },
  {
    dedicatedVitestProcess: true,
    file: "apps/cloudflare/test/hosted-local-web-browser-smoke-e2e.test.ts",
    manualOnly: true,
    name: "hosted-web-browser-smoke",
  },
  { name: "device-sync-wake", manualOnly: true },
  {
    manualOnly: true,
    name: "device-sync-junction-wearable-direct-resource-replay",
    dedicatedVitestProcess: true,
  },
  { name: "direct-r2-presigned-put" },
  { name: "canonical-receipt-lost-ack-recovery", testControls: true },
  { name: "idle-checkpoint-deferred-progress", testControls: true },
  { name: "idle-checkpoint-runtime-handoff", testControls: true },
  { name: "group-email-newsletter", dedicatedVitestProcess: true },
  { name: "group-sleep-source-sharing" },
  { name: "junction-link-connect" },
  { name: "junction-wearable-fixture", manualOnly: true },
  { name: "mailbox-platform-env" },
  { name: "imessage-member-action-timestamp", manualOnly: true },
  { name: "temporal-orchestration" },
  { name: "timezone-injection" },
  {
    aliases: ["linq-delivery"],
    name: "linq-first-contact",
    ...(process.env.MURPH_RUN_REAL_LINQ_FIRST_TURN_E2E === "1"
      ? {
          vitestProcessTestNamePatterns: [
            "continues a real Web-model first turn through the hosted runtime",
          ] as const,
        }
      : { vitestShardOnlyTestNamePatterns: linqDeliveryProcessShardPatterns }),
  },
  { name: "linq-group-ios-app-download", manualOnly: true },
  { name: "linq-group-route-drift" },
  { name: "linq-home-line-reroute-retry" },
  { name: "family-sponsored-group-roundtrip" },
  { name: "linq-unknown-first-contact-fallback" },
  {
    file: "apps/cloudflare/test/hosted-local-linq-first-contact-e2e.test.ts",
    name: "linq-first-contact-test-controls",
    testControls: true,
  },
  {
    manualOnly: true,
    name: "linq-lost-active-operation",
    testControls: true,
  },
  {
    file: "apps/cloudflare/test/hosted-local-onboarding-followup-e2e.test.ts",
    name: "linq-onboarding-followup",
    dedicatedVitestProcess: true,
  },
  { name: "openai-egress-authority", dedicatedVitestProcess: true },
  {
    dedicatedVitestProcess: true,
    manualOnly: true,
    name: "personalized-next-trials",
    testControls: true,
  },
  { name: "provider-egress-token-bridge", dedicatedVitestProcess: true },
  { name: "warm-reuse-egress", dedicatedVitestProcess: true },
  {
    name: "linq-scheduled-reminder",
    dedicatedVitestProcess: true,
    vitestProcessTestNamePatterns: [
      "^hosted local Linq scheduled reminder (e2e preserves the scheduled image reminder|timing helpers)",
      "^hosted local Linq scheduled reminder e2e delivers a due reminder",
      "^hosted local Linq scheduled reminder e2e delivers a scheduled nutrition card",
    ],
  },
  {
    dedicatedVitestProcess: true,
    manualOnly: true,
    name: "linq-reminder-device-sync-non-starvation",
    testControls: true,
  },
  { name: "telegram-scheduled-reminder", dedicatedVitestProcess: true },
  {
    name: "linq-webhook-audio",
    requiresParserToolchain: true,
    testControls: true,
  },
  { name: "linq-webhook", requiresParserToolchain: true },
  { name: "linq-same-wake-batching" },
  { name: "linq-first-turn-held", manualOnly: true },
  {
    file: "apps/cloudflare/test/hosted-local-postgres-runtime-e2e.test.ts",
    manualOnly: true,
    name: "postgres-runtime-warm-reuse",
    vitestProcessTestNamePatterns: ["empty Postgres: cold reply and warm typing", "rolling migration: cold reply and warm typing"],
  },
  {
    file: "apps/cloudflare/test/hosted-local-runner-warm-auth-recovery-e2e.test.ts",
    manualOnly: true,
    name: "runner-warm-reuse",
    testControls: true,
  },
  {
    manualOnly: true,
    name: "snapshot-stress",
    testControls: true,
  },
  {
    dedicatedVitestProcess: true,
    file:
      "apps/cloudflare/test/hosted-local-stripe-billing-browser-e2e.test.ts",
    manualOnly: true,
    name: HOSTED_STRIPE_BILLING_LIVE_SCENARIO,
  },
  {
    manualOnly: true,
    name: "stuck-invocation-recovery",
    testControls: true,
  },
  {
    manualOnly: true,
    name: "vault-persistence",
    testControls: true,
  },
  { name: "telegram-first-contact", aliases: ["telegram"] },
  { name: "snapshot-publication-fallback", testControls: true },
  { name: "computer-handoff-linq-roundtrip" },
  { name: "retell-call-result-roundtrip", testControls: true },
  { name: "usage-limit-ambiguous-send" },
  { name: "codex-image-media-delivery", testControls: true },
  { name: "retryable-outbox-foreground-restart", testControls: true },
  { name: "shutdown-checkpoint-conversation-ahead", testControls: true },
  { name: "vault-file-approval-resume", testControls: true },
  {
    name: "analyze-video-roundtrip",
    requiresParserToolchain: true,
    testControls: true,
  },
  {
    dedicatedVitestProcess: true,
    name: "foreground-reply-priority",
    testControls: true,
    vitestProcessTestNamePatterns: [
      "^hosted local foreground reply priority e2e",
      "^hosted local foreground checkpoint ordering e2e",
    ],
  },
  { name: "stale-deferred-replay", testControls: true },
] as const;

type ScenarioDefinition = (typeof scenarioRegistry)[number];
export type HostedLocalE2eScenarioName =
  | "all"
  | ScenarioDefinition["name"]
  | Extract<ScenarioDefinition, { aliases: readonly string[] }>["aliases"][number];

export const hostedLocalE2eScenarios: readonly HostedLocalE2eScenario[] = scenarioRegistry.map(
  (scenario) => ({
    file: `apps/cloudflare/test/hosted-local-${scenario.name}-e2e.test.ts`,
    ...scenario,
  }),
);

export interface HostedLocalE2eSuiteInput {
  env?: NodeJS.ProcessEnv;
  injectSkipRunnerBundleEnv?: boolean;
  prepareRunnerBundle?: boolean;
  processShard?: string;
  scenario?: HostedLocalE2eScenarioSelection;
}

export interface HostedLocalE2eSuiteResult {
  terminationSignal: NodeJS.Signals | null;
}

export function resolveHostedLocalE2eScenarios(
  selection: HostedLocalE2eScenarioSelection | null | undefined,
): readonly HostedLocalE2eScenario[] {
  const requestedNames = (typeof selection === "string" ? [selection] : selection ?? [])
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  const normalizedNames = requestedNames.length > 0 ? requestedNames : ["all"];

  if (normalizedNames.includes("all")) {
    if (normalizedNames.length > 1) {
      throw new Error("The hosted-local E2E 'all' selection cannot be combined with named scenarios.");
    }
    return hostedLocalE2eScenarios.filter((scenario) => scenario.manualOnly !== true);
  }

  const resolved: HostedLocalE2eScenario[] = [];
  const seenNames = new Set<HostedLocalE2eScenario["name"]>();
  for (const normalized of normalizedNames) {
    const scenario = hostedLocalE2eScenarios.find(
      (entry) => entry.name === normalized
        || entry.aliases?.some((alias) => alias === normalized),
    );
    if (!scenario) {
      throw new Error(
        [
          `Unsupported hosted-local E2E scenario: ${JSON.stringify(normalized)}`,
          `Supported scenarios: all, ${hostedLocalE2eScenarios
            .flatMap((entry) => [entry.name, ...(entry.aliases ?? [])])
            .join(", ")}`,
        ].join("\n"),
      );
    }
    if (seenNames.has(scenario.name)) {
      throw new Error(
        `Duplicate hosted-local E2E scenario selection: ${JSON.stringify(normalized)}`,
      );
    }
    seenNames.add(scenario.name);
    resolved.push(scenario);
  }
  return resolved;
}

export function listHostedLocalE2eScenarios(): readonly HostedLocalE2eScenario[] {
  return hostedLocalE2eScenarios;
}

function partitionLiveWearableEnvironment(input: {
  env: NodeJS.ProcessEnv;
  scenarios: readonly HostedLocalE2eScenario[];
}): {
  genericEnv: NodeJS.ProcessEnv;
  vitestEnvOverlay: NodeJS.ProcessEnv;
} {
  if (input.env[JUNCTION_WEARABLE_LIVE_ENV] !== "1") {
    return { genericEnv: input.env, vitestEnvOverlay: {} };
  }
  if (input.scenarios.length !== 1 || input.scenarios[0]?.name !== "device-connect") {
    throw new Error(
      "Run the live Junction wearable browser proof by itself: pnpm hosted-local e2e device-connect.",
    );
  }

  const genericEnv = { ...input.env };
  const vitestEnvOverlay: NodeJS.ProcessEnv = {};
  for (const key of JUNCTION_WEARABLE_RETIRED_ENV_KEYS) {
    delete genericEnv[key];
  }
  for (const key of JUNCTION_WEARABLE_LIVE_ENV_KEYS) {
    const value = genericEnv[key];
    if (value !== undefined) {
      vitestEnvOverlay[key] = value;
    }
    delete genericEnv[key];
  }
  return { genericEnv, vitestEnvOverlay };
}

function selectHostedLocalE2eProcessShard(
  scenarios: readonly HostedLocalE2eScenario[],
  shard: string | undefined,
): readonly HostedLocalE2eScenario[] {
  if (shard === undefined) return scenarios;
  const match = /^([1-9][0-9]*)\/([1-9][0-9]*)$/u.exec(shard);
  const scenario = scenarios[0];
  const patterns = scenario?.vitestShardOnlyTestNamePatterns ?? scenario?.vitestProcessTestNamePatterns;
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (
    !match || scenarios.length !== 1 || !patterns
    || !Number.isSafeInteger(index) || count !== patterns.length
    || index > count
  ) {
    throw new Error("E2E process shard must select i/n from one scenario's complete declared process inventory.");
  }
  return [{ ...scenario, vitestProcessTestNamePatterns: [patterns[index - 1]!] }];
}

export async function runHostedLocalE2eSuite(
  input: HostedLocalE2eSuiteInput = {},
): Promise<HostedLocalE2eSuiteResult> {
  const env = sanitizeHostedLocalGenericEnvironment(input.env ?? process.env);
  removeHostedLocalWebAuthorityFromProcessEnvironment();
  const scenarios = selectHostedLocalE2eProcessShard(
    resolveHostedLocalE2eScenarios(input.scenario ?? "all"),
    input.processShard,
  );
  const liveWearableEnvironment = partitionLiveWearableEnvironment({ env, scenarios });
  const liveStripeEnvironment = partitionHostedStripeBillingLiveEnvironment({
    environment: liveWearableEnvironment.genericEnv,
    selectedScenarioNames: scenarios.map((scenario) => scenario.name),
  });
  const prepareRunnerBundle = input.prepareRunnerBundle !== false;
  const injectSkipRunnerBundleEnv = input.injectSkipRunnerBundleEnv !== false;
  const suiteEnv = buildHostedLocalE2eSuiteEnv({
    env: liveStripeEnvironment.genericEnvironment,
    injectSkipRunnerBundleEnv,
  });
  let terminationSignal: NodeJS.Signals | null = null;
  const onSigint = (): void => {
    terminationSignal ??= "SIGINT";
  };
  const onSigterm = (): void => {
    terminationSignal ??= "SIGTERM";
  };
  const onSighup = (): void => {
    terminationSignal ??= "SIGHUP";
  };
  const assertWorkAdmission = (): void => {
    if (terminationSignal) {
      throw new ForegroundCommandSignalError(
        "Hosted local E2E suite",
        terminationSignal,
      );
    }
  };
  const runAdmittedStep = async (run: () => Promise<void>): Promise<void> => {
    assertWorkAdmission();
    await run();
    assertWorkAdmission();
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  if (process.platform !== "win32") {
    process.on("SIGHUP", onSighup);
  }

  try {
    try {
      if (prepareRunnerBundle) {
        await runAdmittedStep(async () => {
          await prepareHostedLocalRunnerBundle({ env: suiteEnv, scenarios });
        });
      } else {
        await runAdmittedStep(async () => {
          await runForegroundCommand({
            args: [
              `--workspace-concurrency=${suiteEnv.MURPH_RUNNER_BUNDLE_BUILD_CONCURRENCY ?? "1"}`,
              "--fail-if-no-match",
              "--filter-prod",
              "@murphai/cloudflare-runner^...",
              "run",
              "build",
            ],
            command: "pnpm",
            cwd: hostedLocalHarnessRepoRoot,
            env: suiteEnv,
            label: "Hosted local Worker workspace preparation",
          });
        });
      }
      assertWorkAdmission();
      prepareHostedLocalRunnerSmokeEnv(suiteEnv);
      await runAdmittedStep(async () => {
        await prepareHostedLocalRunnerBaseImage({ env: suiteEnv });
      });
      await runAdmittedStep(async () => {
        await prepareHostedLocalWebGeneratedArtifacts({
          assertWorkAdmission,
          env: suiteEnv,
          scenarios,
        });
      });
      if (liveWearableEnvironment.vitestEnvOverlay[JUNCTION_WEARABLE_LIVE_ENV] === "1") {
        suiteEnv.NEXT_DIST_DIR_MODE = "smoke";
        await runAdmittedStep(async () => {
          await runForegroundCommand({
            args: ["--dir", "apps/web", "build:hosted-local"],
            command: "pnpm",
            cwd: hostedLocalHarnessRepoRoot,
            env: suiteEnv,
            label: "Hosted local wearable production Web preparation",
          });
        });
      }
      await runAdmittedStep(async () => {
        await runHostedLocalVitest({
          assertWorkAdmission,
          env: suiteEnv,
          scenarios,
          vitestEnvOverlay: {
            ...liveWearableEnvironment.vitestEnvOverlay,
            ...liveStripeEnvironment.scenarioEnvironment,
          },
        });
      });
    } catch (error) {
      if (
        !terminationSignal
        || !(error instanceof ForegroundCommandSignalError)
        || error.commandSignal !== terminationSignal
      ) {
        throw error;
      }
    }
  } finally {
    try {
      await cleanupHostedLocalE2eRunnerArtifacts(suiteEnv, {
        ignoreRunnerCleanupErrors: true,
        removeRunnerImages: true,
        runnerCleanupTimeoutMs: FINAL_RUNNER_CLEANUP_TIMEOUT_MS,
      });
      if (terminationSignal) {
        process.exitCode = foregroundSignalExitCode(terminationSignal);
      }
    } finally {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      if (process.platform !== "win32") {
        process.off("SIGHUP", onSighup);
      }
    }
  }

  return { terminationSignal };
}

async function prepareHostedLocalRunnerBundle(input: {
  env: NodeJS.ProcessEnv;
  scenarios: readonly HostedLocalE2eScenario[];
}): Promise<void> {
  const env: NodeJS.ProcessEnv = {
    ...input.env,
    MURPH_RUNNER_BUNDLE_BUILD_CONCURRENCY:
      input.env.MURPH_RUNNER_BUNDLE_BUILD_CONCURRENCY ?? "1",
    MURPH_RUNNER_BUNDLE_SKIP_PACK_PREFLIGHTS: "1",
  };
  if (input.scenarios.some((scenario) => scenario.requiresParserToolchain)) {
    env.MURPH_RUNNER_BUNDLE_TEST_PARSER_TOOLCHAIN = "1";
  }
  await runForegroundCommand({
    args: ["--dir", "apps/cloudflare", "runner:bundle:hosted-local"],
    command: "pnpm",
    cwd: hostedLocalHarnessRepoRoot,
    env,
    label: "Hosted local runner bundle preparation",
  });
}

async function prepareHostedLocalRunnerBaseImage(input: {
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  await runForegroundCommand({
    args: ["--dir", "apps/cloudflare", "runner:docker:base"],
    command: "pnpm",
    cwd: hostedLocalHarnessRepoRoot,
    env: input.env,
    label: "Hosted local runner base image preparation",
  });
  input.env.MURPH_DEV_SKIP_RUNNER_DOCKER_BASE = "1";
}

function prepareHostedLocalRunnerSmokeEnv(env: NodeJS.ProcessEnv): void {
  // The suite owns final current-build image cleanup, so every non-isolated
  // stack in this invocation can reuse the same proved image and smoke proof.
  env[HOSTED_LOCAL_E2E_RUNNER_SMOKE_ONCE_ENV] = "1";
}

async function prepareHostedLocalWebGeneratedArtifacts(input: {
  assertWorkAdmission: () => void;
  env: NodeJS.ProcessEnv;
  scenarios: readonly HostedLocalE2eScenario[];
}): Promise<void> {
  const sharesGeneratedArtifacts = input.scenarios.length > 1
    || input.scenarios.some((scenario) =>
      (scenario.vitestProcessTestNamePatterns?.length ?? 1) > 1
    );
  if (!sharesGeneratedArtifacts) return;

  if (input.env[HOSTED_WEB_PRISMA_GENERATED_PREPARED_ENV] !== "1") {
    input.assertWorkAdmission();
    await runForegroundCommand({
      args: ["--dir", "apps/web", "prisma:generate"],
      command: "pnpm",
      cwd: hostedLocalHarnessRepoRoot,
      env: input.env,
      label: "Hosted local web Prisma client preparation",
    });
    input.env[HOSTED_WEB_PRISMA_GENERATED_PREPARED_ENV] = "1";
  }

  if (input.env[HEALTH_COMMONS_GENERATED_PREPARED_ENV] !== "1") {
    input.assertWorkAdmission();
    await runForegroundCommand({
      args: ["health-commons:generate"],
      command: "pnpm",
      cwd: hostedLocalHarnessRepoRoot,
      env: input.env,
      label: "Hosted local Health Commons generation",
    });
    input.env[HEALTH_COMMONS_GENERATED_PREPARED_ENV] = "1";
  }
}

async function runHostedLocalVitest(input: {
  assertWorkAdmission: () => void;
  env: NodeJS.ProcessEnv;
  scenarios: readonly HostedLocalE2eScenario[];
  vitestEnvOverlay: NodeJS.ProcessEnv;
}): Promise<void> {
  if (input.scenarios.length === 1) {
    const [scenario] = input.scenarios;
    await cleanupHostedLocalE2eRunnerArtifacts(input.env, {
      ignoreRunnerCleanupErrors: false,
      removeRunnerImages: false,
      runnerCleanupTimeoutMs: SCENARIO_RUNNER_CLEANUP_TIMEOUT_MS,
    });
    input.assertWorkAdmission();
    try {
      await runHostedLocalVitestForScenarios({
        env: { ...input.env, ...input.vitestEnvOverlay },
        label: [
          "Hosted local full-stack e2e scenario",
          `1/${input.scenarios.length}`,
          scenario.name,
        ].join(" "),
        scenarios: [scenario],
      });
    } finally {
      await cleanupHostedLocalE2eRunnerArtifacts(input.env, {
        ignoreRunnerCleanupErrors: true,
        removeRunnerImages: false,
        runnerCleanupTimeoutMs: SCENARIO_RUNNER_CLEANUP_TIMEOUT_MS,
      });
    }
    return;
  }

  await cleanupHostedLocalE2eRunnerArtifacts(input.env, {
    ignoreRunnerCleanupErrors: false,
    removeRunnerImages: false,
    runnerCleanupTimeoutMs: SCENARIO_RUNNER_CLEANUP_TIMEOUT_MS,
  });
  input.assertWorkAdmission();
  try {
    const batches = buildHostedLocalVitestBatches(input.scenarios);
    for (let index = 0; index < batches.length; index += 1) {
      const scenarios = batches[index] ?? [];
      input.assertWorkAdmission();
      await runHostedLocalVitestForScenarios({
        env: {
          ...buildHostedLocalVitestBatchEnv({
            env: input.env,
            scenarios,
          }),
          ...input.vitestEnvOverlay,
        },
        label: formatHostedLocalVitestBatchLabel({
          batchCount: batches.length,
          batchIndex: index,
          scenarios,
        }),
        scenarios,
      });
      if (index < batches.length - 1) {
        await cleanupHostedLocalE2eRunnerArtifacts(input.env, {
          ignoreRunnerCleanupErrors: true,
          removeRunnerImages: false,
          runnerCleanupTimeoutMs: SCENARIO_RUNNER_CLEANUP_TIMEOUT_MS,
        });
        input.assertWorkAdmission();
      }
    }
  } finally {
    await cleanupHostedLocalE2eRunnerArtifacts(input.env, {
      ignoreRunnerCleanupErrors: true,
      removeRunnerImages: false,
      runnerCleanupTimeoutMs: SCENARIO_RUNNER_CLEANUP_TIMEOUT_MS,
    });
  }
}

function buildHostedLocalVitestBatches(
  scenarios: readonly HostedLocalE2eScenario[],
): HostedLocalE2eScenario[][] {
  const batches: HostedLocalE2eScenario[][] = [];
  let currentBatch: HostedLocalE2eScenario[] = [];

  for (const scenario of scenarios) {
    if (scenario.dedicatedVitestProcess || scenario.testControls === true) {
      if (currentBatch.length > 0) {
        batches.push(currentBatch);
        currentBatch = [];
      }
      batches.push([scenario]);
      continue;
    }

    currentBatch.push(scenario);
  }

  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  return batches;
}

function formatHostedLocalVitestBatchLabel(input: {
  batchCount: number;
  batchIndex: number;
  scenarios: readonly HostedLocalE2eScenario[];
}): string {
  const prefix = `${input.batchIndex + 1}/${input.batchCount}`;

  if (input.scenarios.length === 1) {
    return [
      "Hosted local full-stack e2e scenario",
      prefix,
      input.scenarios[0]?.name ?? "unknown",
    ].join(" ");
  }

  return [
    "Hosted local full-stack e2e suite",
    prefix,
  ].join(" ");
}

function buildHostedLocalVitestBatchEnv(input: {
  env: NodeJS.ProcessEnv;
  scenarios: readonly HostedLocalE2eScenario[];
}): NodeJS.ProcessEnv {
  if (!input.scenarios.some((scenario) =>
    scenario.dedicatedVitestProcess || scenario.testControls === true
  )) {
    return input.env;
  }

  const env = { ...input.env };
  delete env[HOSTED_LOCAL_E2E_RUNNER_SMOKE_ONCE_ENV];
  delete env[HOSTED_LOCAL_E2E_RUNNER_SMOKE_PROVED_BUILD_ID_ENV];
  return env;
}

async function runHostedLocalVitestForScenarios(input: {
  env: NodeJS.ProcessEnv;
  label: string;
  scenarios: readonly HostedLocalE2eScenario[];
}): Promise<void> {
  const scenario = input.scenarios.length === 1 ? input.scenarios[0] : undefined;
  const testNamePatterns = scenario?.vitestProcessTestNamePatterns ?? [null];
  if (scenario?.vitestProcessTestNamePatterns) {
    await assertHostedLocalVitestSelection({
      config: "apps/cloudflare/vitest.e2e.config.ts",
      cwd: hostedLocalHarnessRepoRoot,
      env: buildHostedLocalVitestScenarioEnv(input),
      files: [scenario.file],
      // Shard admission still validates the complete registry partition.
      patterns: scenario.vitestShardOnlyTestNamePatterns
        ?? resolveHostedLocalE2eScenarios(scenario.name)[0]?.vitestProcessTestNamePatterns
        ?? scenario.vitestProcessTestNamePatterns,
    });
  }

  for (let index = 0; index < testNamePatterns.length; index += 1) {
    const testNamePattern = testNamePatterns[index] ?? null;
    await runForegroundCommand({
      args: [
        "exec",
        "vitest",
        "run",
        "--config",
        "apps/cloudflare/vitest.e2e.config.ts",
        ...input.scenarios.map((scenario) => scenario.file),
        ...(testNamePattern ? ["--testNamePattern", testNamePattern] : []),
        ...(input.scenarios.length > 1 ? ["--bail", "1"] : []),
        "--no-coverage",
      ],
      command: "pnpm",
      cwd: hostedLocalHarnessRepoRoot,
      env: buildHostedLocalVitestScenarioEnv({
        env: input.env,
        scenarios: input.scenarios,
      }),
      label: testNamePatterns.length > 1
        ? `${input.label} process ${index + 1}/${testNamePatterns.length}`
        : input.label,
    });
    if (index < testNamePatterns.length - 1) {
      await cleanupHostedLocalE2eRunnerArtifacts(input.env, {
        ignoreRunnerCleanupErrors: false,
        removeRunnerImages: false,
        runnerCleanupTimeoutMs: SCENARIO_RUNNER_CLEANUP_TIMEOUT_MS,
      });
    }
  }
}

function foregroundSignalExitCode(signal: NodeJS.Signals): number {
  switch (signal) {
    case "SIGHUP":
      return 129;
    case "SIGINT":
      return 130;
    case "SIGTERM":
      return 143;
    default:
      return 1;
  }
}

function buildHostedLocalE2eSuiteEnv(input: {
  env: NodeJS.ProcessEnv;
  injectSkipRunnerBundleEnv: boolean;
}): NodeJS.ProcessEnv {
  const localBuildId =
    input.env[HOSTED_RUNNER_LOCAL_BUILD_ID_ENV]?.trim()
    || input.env.MURPH_HOSTED_LOCAL_RUN_ID?.trim()
    || `hosted-local-e2e-${randomUUID()}`;
  const e2eDefaults = buildHostedLocalE2eIsolationDefaults({
    env: input.env,
    localBuildId,
  });
  const env: NodeJS.ProcessEnv = {
    ...input.env,
    ...e2eDefaults,
    MURPH_HOSTED_LOCAL_E2E_ISOLATION_REQUIRED: "1",
    [HOSTED_RUNNER_LOCAL_BUILD_ID_ENV]: localBuildId,
  };
  if (input.injectSkipRunnerBundleEnv) {
    env.MURPH_DEV_SKIP_RUNNER_BUNDLE = "1";
  }
  delete env.MURPH_DEV_CF_WRANGLER_LOG_LEVEL;
  return env;
}

function buildHostedLocalE2eIsolationDefaults(input: {
  env: NodeJS.ProcessEnv;
  localBuildId: string;
}): NodeJS.ProcessEnv {
  const offset = buildHostedLocalE2ePortOffset(input.localBuildId);
  const suffix = buildHostedLocalE2eSafeSuffix(input.localBuildId);
  return {
    MURPH_DEV_CF_PERSIST_DIR:
      input.env.MURPH_DEV_CF_PERSIST_DIR?.trim()
      || `.tmp/hosted-local-e2e/${suffix}/wrangler`,
    MURPH_DEV_WEB_PORT:
      input.env.MURPH_DEV_WEB_PORT?.trim()
      || String(30_000 + offset),
    MURPH_DEV_WORKER_PORT:
      input.env.MURPH_DEV_WORKER_PORT?.trim()
      || String(40_000 + offset),
    TEMPORAL_DEV_HEADLESS:
      input.env.TEMPORAL_DEV_HEADLESS?.trim()
      || "1",
    NEXT_DIST_DIR_MODE:
      input.env.NEXT_DIST_DIR_MODE?.trim()
      || "smoke",
    NEXT_DIST_DIR_SUFFIX:
      input.env.NEXT_DIST_DIR_SUFFIX?.trim()
      || `e2e-${suffix}`,
  };
}

function buildHostedLocalVitestScenarioEnv(input: {
  env: NodeJS.ProcessEnv;
  scenarios: readonly HostedLocalE2eScenario[];
}): NodeJS.ProcessEnv {
  const testControlsRequired = input.scenarios.some((scenario) =>
    scenario.testControls === true
  );
  if (!testControlsRequired && input.env[HOSTED_LOCAL_E2E_TEST_CONTROLS_ENV] !== "1") {
    return input.env;
  }
  const env = { ...input.env };
  if (testControlsRequired) {
    env[HOSTED_LOCAL_E2E_TEST_CONTROLS_ENV] = "1";
  } else {
    delete env[HOSTED_LOCAL_E2E_TEST_CONTROLS_ENV];
  }
  return env;
}

function buildHostedLocalE2ePortOffset(value: string): number {
  let hash = 0;
  for (const char of value) {
    hash = ((hash * 33) + char.charCodeAt(0)) >>> 0;
  }
  return hash % 10_000;
}

function buildHostedLocalE2eSafeSuffix(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return normalized.slice(0, 80) || "run";
}

async function cleanupHostedLocalE2eRunnerArtifacts(
  env: NodeJS.ProcessEnv,
  options: HostedLocalE2eRunnerCleanupOptions,
): Promise<void> {
  const {
    cleanupHostedRunnerContainers,
    cleanupHostedRunnerImages,
  } =
    await import("./dev-hosted-local/runtime.ts");
  const {
    cleanupHostedLocalMinioBuildContainersBestEffort,
  } =
    await import("./dev-hosted-local/minio.ts");

  await cleanupHostedRunnerContainers({
    cwd: hostedLocalHarnessRepoRoot,
    env,
    ignoreErrors: options.ignoreRunnerCleanupErrors,
    scope: "current-build",
    timeoutMs: options.runnerCleanupTimeoutMs,
  });
  if (options.removeRunnerImages) {
    await cleanupHostedRunnerImages({
      cwd: hostedLocalHarnessRepoRoot,
      env,
      ignoreErrors: true,
      timeoutMs: options.runnerCleanupTimeoutMs,
    });
  }
  const buildId = env[HOSTED_RUNNER_LOCAL_BUILD_ID_ENV]?.trim();
  if (buildId) {
    await cleanupHostedLocalMinioBuildContainersBestEffort(env, buildId);
  }
}

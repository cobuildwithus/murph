import { ContractValidationError } from "@murphai/contracts/validation-error";
import { parseInput } from "@murphai/hosted-execution/request-input";
import { readFileSync } from "node:fs";
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
} from "node:http";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getHeapStatistics } from "node:v8";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HostedAssistantConfigurationError } from "@murphai/operator-config/hosted-assistant-config";
import {
  attachHostedRuntimeFailurePhaseCode,
} from "@murphai/hosted-execution/runtime-control";
import type {
  HostedWorkspaceRestorePreparation,
} from "@murphai/assistant-runtime/hosted-workspace-restore-preparation";

type MockSpawnedProcess = EventEmitter & {
  kill: () => boolean;
  stderr: EventEmitter;
  stdin: {
    end: (chunk?: string | Uint8Array) => void;
  };
  stdout: EventEmitter;
};

type SpawnMock = (
  command: string,
  args?: readonly string[],
  options?: Readonly<{
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdio?: readonly string[];
  }>,
) => MockSpawnedProcess;

const mocks = vi.hoisted(() => ({
  drainHostedRuntimeDeferredUsageCompletionsBestEffort: vi.fn(async () => undefined),
  emitHostedExecutionStructuredLog: vi.fn(),
  recordHostedContainerRuntimeCompletionBestEffort: vi.fn(
    async (_input: {
      job: { request: { attemptId: string } };
      result: { status: string };
    }) => undefined,
  ),
  registerStopWarmCodexAppServer: vi.fn(),
  registerWaitForWarmCodexBackgroundWork: vi.fn(),
  runHostedWorkspaceInvocation: vi.fn(),
  spawn: vi.fn<SpawnMock>(),
  stopWarmCodexAppServer: vi.fn(),
  waitForWarmCodexBackgroundWork: vi.fn(),
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    spawn: mocks.spawn,
  };
});

vi.mock("@murphai/hosted-execution", async () => {
  const actual = await vi.importActual<typeof import("@murphai/hosted-execution")>(
    "@murphai/hosted-execution",
  );
  return {
    ...actual,
    emitHostedExecutionStructuredLog: mocks.emitHostedExecutionStructuredLog,
  };
});

vi.mock("../src/hosted-workspace-invocation.js", async () => {
  const actual = await vi.importActual<typeof import("../src/hosted-workspace-invocation.js")>(
    "../src/hosted-workspace-invocation.js",
  );
  return {
    ...actual,
    runHostedWorkspaceInvocation: mocks.runHostedWorkspaceInvocation,
  };
});

vi.mock("@murphai/assistant-engine/codex-lifecycle", () => ({
  registerStopWarmCodexAppServer: mocks.registerStopWarmCodexAppServer,
  registerWaitForWarmCodexBackgroundWork:
    mocks.registerWaitForWarmCodexBackgroundWork,
  stopWarmCodexAppServer: mocks.stopWarmCodexAppServer,
  waitForWarmCodexBackgroundWork: mocks.waitForWarmCodexBackgroundWork,
}));

vi.mock("@murphai/assistant-runtime/hosted-invocation", async () => {
  const actual = await vi.importActual<typeof import("@murphai/assistant-runtime/hosted-invocation")>(
    "@murphai/assistant-runtime/hosted-invocation",
  );
  return {
    ...actual,
    drainHostedRuntimeDeferredUsageCompletionsBestEffort:
      mocks.drainHostedRuntimeDeferredUsageCompletionsBestEffort,
  };
});

vi.mock("../src/container-runtime-completion.js", () => ({
  recordHostedContainerRuntimeCompletionBestEffort:
    mocks.recordHostedContainerRuntimeCompletionBestEffort,
}));

import {
  classifyRunnerJobError,
  createRequestAbortController,
  HOSTED_CONTAINER_CPU_PROFILER_ENABLED_ENV,
  isHostedContainerCpuProfilerEnabled,
  shouldWarmHostedContainerCodexBinary,
  startHostedContainerEntrypoint,
} from "../src/container-entrypoint.js";
import {
  buildHostedContainerCodexShellSmokeConfig,
  hostedContainerHeavyRuntime,
  resolveHostedContainerCodexSmokeHomeRoot,
  resolveHostedContainerHealthCommonsPackageRoot,
} from "../src/container-entrypoint-heavy-runtime.js";
import {
  DEPLOY_LIVE_MODEL_TURN_SMOKE_EXPECTED_OUTPUT,
  DEPLOY_LIVE_MODEL_TURN_SMOKE_MODEL,
  DEPLOY_LIVE_MODEL_TURN_SMOKE_PROMPT,
} from "../src/deploy-smoke-live-model.js";
import { HOSTED_RUNTIME_ARCHITECTURE_VERSION } from "../src/hosted-runtime-architecture.js";
import { HOSTED_RUNNER_SHUTTING_DOWN_ERROR_CODE } from "../src/runner-container-error-codes.js";
import {
  parseHostedExecutionRunnerJobInput,
} from "../src/runner-job-transport.js";
import { HostedRuntimeControlPlaneFetchError } from "../src/runtime-platform/control-plane-fetch.js";
import * as hostedInvocation from "../src/hosted-workspace-invocation.js";

const servers: Array<Awaited<ReturnType<typeof startHostedContainerEntrypoint>>> = [];
const nativeFetch = globalThis.fetch;
const hostedContainerRunRequestBodyLimitBytes = 8 * 1024 * 1024;
const TEST_SNAPSHOT_PATH_HASH_SECRET = "a".repeat(64);
const TEST_PUBLIC_RELEASE_SHA = "0123456789abcdef0123456789abcdef01234567";

function createTestHostedWorkspaceRestorePreparation(): HostedWorkspaceRestorePreparation {
  return {
    adoptRuntimeAbortGuard: vi.fn(),
    phaseLogger: {
      close: vi.fn(),
      emit: vi.fn(),
      failOpenPhases: vi.fn(() => []),
    },
    promise: new Promise<never>(() => undefined),
    runtimePhaseStartedAt: "2026-08-27T15:00:00.000Z",
    vaultRoot: path.join(tmpdir(), "murph-entrypoint-prepared-restore", "durable", "vault"),
  };
}

function createTestHostedWorkspaceRestorePreparer() {
  return vi.fn(async () => createTestHostedWorkspaceRestorePreparation());
}

beforeEach(() => {
  vi.unstubAllGlobals();
  globalThis.fetch = nativeFetch;
  mocks.drainHostedRuntimeDeferredUsageCompletionsBestEffort.mockResolvedValue(undefined);
  mocks.recordHostedContainerRuntimeCompletionBestEffort.mockResolvedValue(
    undefined,
  );
  mocks.runHostedWorkspaceInvocation.mockResolvedValue(buildWorkspaceRunnerResult());
  mocks.spawn.mockReset();
  mocks.stopWarmCodexAppServer.mockResolvedValue(undefined);
  mocks.waitForWarmCodexBackgroundWork.mockResolvedValue(undefined);
});

afterEach(async () => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  globalThis.fetch = nativeFetch;
  await Promise.all(servers.splice(0).map(async (server) => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });
  }));
});

interface ClassifiedRunnerPayload {
  code?: string;
  details?: {
    errorCodeDetail?: string;
    errorDetail?: string;
    stackPreview?: string[];
  };
  error?: string;
  errorName?: string;
}

async function sendHostedContainerJsonRequest(input: {
  authorization?: string;
  body: string;
  headers?: Record<string, string>;
  path: string;
  port: number;
}): Promise<{ headers: IncomingHttpHeaders; json: unknown; status: number }> {
  return await new Promise((resolve, reject) => {
    const request = httpRequest({
      headers: {
        ...(input.authorization ? { authorization: input.authorization } : {}),
        ...(input.headers ?? {}),
        "connection": "close",
        "content-type": "application/json; charset=utf-8",
      },
      host: "127.0.0.1",
      method: "POST",
      path: input.path,
      port: input.port,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        resolve({
          headers: response.headers,
          json: bodyText.length > 0 ? JSON.parse(bodyText) : null,
          status: response.statusCode ?? 0,
        });
      });
    });

    request.on("error", reject);
    request.write(input.body);
    request.end();
  });
}

async function sendHostedContainerGetRequest(input: {
  headers?: Record<string, string>;
  path: string;
  port: number;
}): Promise<{ json: unknown; status: number }> {
  return await new Promise((resolve, reject) => {
    const request = httpRequest({
      headers: {
        "connection": "close",
        ...input.headers,
      },
      host: "127.0.0.1",
      method: "GET",
      path: input.path,
      port: input.port,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        resolve({
          json: bodyText.length > 0 ? JSON.parse(bodyText) : null,
          status: response.statusCode ?? 0,
        });
      });
    });

    request.on("error", reject);
    request.end();
  });
}

async function sendHostedContainerDeclaredLengthRequest(input: {
  authorization?: string;
  contentLength: number;
  path: string;
  port: number;
}): Promise<{ json: unknown; status: number }> {
  return await new Promise((resolve, reject) => {
    const request = httpRequest({
      headers: {
        ...(input.authorization ? { authorization: input.authorization } : {}),
        "connection": "close",
        "content-length": String(input.contentLength),
        "content-type": "application/json; charset=utf-8",
      },
      host: "127.0.0.1",
      method: "POST",
      path: input.path,
      port: input.port,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        resolve({
          json: bodyText.length > 0 ? JSON.parse(bodyText) : null,
          status: response.statusCode ?? 0,
        });
      });
    });

    request.on("error", reject);
    request.end();
  });
}

async function sendHostedContainerChunkedRequest(input: {
  authorization?: string;
  chunks: string[];
  path: string;
  port: number;
}): Promise<{ json: unknown; status: number }> {
  return await new Promise((resolve, reject) => {
    const request = httpRequest({
      headers: {
        ...(input.authorization ? { authorization: input.authorization } : {}),
        "connection": "close",
        "content-type": "application/json; charset=utf-8",
      },
      host: "127.0.0.1",
      method: "POST",
      path: input.path,
      port: input.port,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        resolve({
          json: bodyText.length > 0 ? JSON.parse(bodyText) : null,
          status: response.statusCode ?? 0,
        });
      });
    });

    request.on("error", reject);
    for (const chunk of input.chunks) {
      request.write(chunk);
    }
    request.end();
  });
}

function buildJobBody(input: {
  wake: {
    event: Record<string, unknown>;
    eventId: string;
    occurredAt: string;
  };
}) {
  const userId = typeof input.wake.event.userId === "string" ? input.wake.event.userId : "u1";

  return {
    hostedRuntimeArchitectureVersion: HOSTED_RUNTIME_ARCHITECTURE_VERSION,
    job: {
      kind: "workspace-invocation",
      request: {
        attemptId: `attempt_${input.wake.eventId}`,
        leaseGeneration: "1",
        userId,
        workspaceVersion: "0",
      },
    },
  };
}

function buildWorkspaceRunnerResult() {
  return {
    nextWakeAt: null,
    redactedStatus: {
      importedCount: 0,
    },
    status: "idle" as const,
  };
}

function buildWorkspaceJobBody(identity: { attemptId?: string; leaseGeneration?: string } = {}) {
  return {
    hostedRuntimeArchitectureVersion: HOSTED_RUNTIME_ARCHITECTURE_VERSION,
    job: {
      kind: "workspace-invocation",
      request: {
        attemptId: identity.attemptId ?? "attempt_container_workspace",
        leaseGeneration: identity.leaseGeneration ?? "8",
        userId: "u_container_workspace",
        workspaceVersion: "5",
      },
      runtime: {
        forwardedEnv: {
          HOSTED_ASSISTANT_MODEL: "gpt-test",
        },
      },
    },
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });

  return {
    promise,
    reject,
    resolve,
  };
}

describe("startHostedContainerEntrypoint", () => {
  it("serves a lightweight health endpoint", async () => {
    const server = await startHostedContainerEntrypoint({
      port: 0,
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await sendHostedContainerGetRequest({
      path: "/health",
      port: address.port,
    });

    expect(response).toMatchObject({
      status: 200,
    });
    expect(response.json).toMatchObject({
      activeJobCount: 0,
      conversationWarmActivityCompletedAtEpochMs: null,
      hostedRuntimeArchitectureVersion: HOSTED_RUNTIME_ARCHITECTURE_VERSION,
      ok: true,
      poisoned: false,
      // scripts/container-latency-boot.mjs subtracts this from hydration completion.
      processStartedAtEpochMs: expect.any(Number),
      service: "cloudflare-hosted-runner-node",
    });
  });

  it("warms the Codex binary once on the first Codex-capable invocation without holding up work", async () => {
    const warmCodexBinary = vi.fn(
      (_input: { signal: AbortSignal }) => new Promise<void>(() => {}),
    );
    const loadHeavyRuntime = vi.fn(async () => ({
      ...hostedContainerHeavyRuntime,
      warmCodexBinary,
    }));
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        loadHeavyRuntime,
        prepareWorkspaceRestore: vi.fn().mockResolvedValue(
          createTestHostedWorkspaceRestorePreparation(),
        ),
      },
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    await vi.waitFor(() => {
      expect(loadHeavyRuntime).toHaveBeenCalledTimes(1);
    });
    // Boot hydration alone does not spawn a throwaway Codex process.
    expect(warmCodexBinary).not.toHaveBeenCalled();

    // Non-Codex modes and AI-blocked runs do not trigger Codex binary warmup.
    for (const [attemptId, requestPatch] of [
      ["attempt_system_mailbox", { processingMode: "system_mailbox" }],
      ["attempt_retention", { processingMode: "inbox_media_retention" }],
      ["attempt_ai_blocked", { assistantExecutionBlocked: true }],
    ] as const) {
      const body = buildWorkspaceJobBody({ attemptId });
      Object.assign(body.job.request, requestPatch);
      const response = await sendHostedContainerJsonRequest({
        body: JSON.stringify(body),
        path: "/internal/workspace-invocation",
        port: address.port,
      });
      expect(response.status).toBe(200);
      expect(warmCodexBinary).not.toHaveBeenCalled();
    }

    // First Codex-capable (default) invocation warms once without blocking work.
    const firstDefault = await sendHostedContainerJsonRequest({
      body: JSON.stringify(buildWorkspaceJobBody({ attemptId: "attempt_default_1" })),
      path: "/internal/workspace-invocation",
      port: address.port,
    });
    expect(firstDefault.status).toBe(200);
    await vi.waitFor(() => {
      expect(warmCodexBinary).toHaveBeenCalledTimes(1);
    });
    // The container shutdown signal: still live while the runner serves work.
    expect(warmCodexBinary.mock.calls[0]![0].signal.aborted).toBe(false);

    // Subsequent default invocations do not repeat the warmup.
    const secondDefault = await sendHostedContainerJsonRequest({
      body: JSON.stringify(buildWorkspaceJobBody({ attemptId: "attempt_default_2" })),
      path: "/internal/workspace-invocation",
      port: address.port,
    });
    expect(secondDefault.status).toBe(200);
    expect(mocks.runHostedWorkspaceInvocation).toHaveBeenCalledTimes(5);
    expect(warmCodexBinary).toHaveBeenCalledTimes(1);
    expect(loadHeavyRuntime).toHaveBeenCalledTimes(1);
  });

  it("keeps the V8 CPU profiler opt-in and gates Codex warmup to unblocked default runs", () => {
    expect(isHostedContainerCpuProfilerEnabled({})).toBe(false);
    expect(isHostedContainerCpuProfilerEnabled({ [HOSTED_CONTAINER_CPU_PROFILER_ENABLED_ENV]: "" })).toBe(false);
    expect(isHostedContainerCpuProfilerEnabled({ [HOSTED_CONTAINER_CPU_PROFILER_ENABLED_ENV]: "0" })).toBe(false);
    expect(isHostedContainerCpuProfilerEnabled({ [HOSTED_CONTAINER_CPU_PROFILER_ENABLED_ENV]: "true" })).toBe(false);
    expect(isHostedContainerCpuProfilerEnabled({ [HOSTED_CONTAINER_CPU_PROFILER_ENABLED_ENV]: "1" })).toBe(true);
    expect(isHostedContainerCpuProfilerEnabled({ [HOSTED_CONTAINER_CPU_PROFILER_ENABLED_ENV]: " 1 " })).toBe(true);

    expect(shouldWarmHostedContainerCodexBinary({})).toBe(true);
    expect(shouldWarmHostedContainerCodexBinary({ processingMode: "default" })).toBe(true);
    expect(shouldWarmHostedContainerCodexBinary({ processingMode: "system_mailbox" })).toBe(false);
    expect(shouldWarmHostedContainerCodexBinary({ processingMode: "inbox_media_retention" })).toBe(false);
    expect(shouldWarmHostedContainerCodexBinary({ assistantExecutionBlocked: true, processingMode: "default" })).toBe(false);
  });

  it("warms Codex on /health with x-murph-warm-codex: 1 (standby and cold-default) but not plain /health", async () => {
    const warmCodexBinary = vi.fn(async (_input: { signal: AbortSignal }) => undefined);
    const loadHeavyRuntime = vi.fn(async () => ({
      ...hostedContainerHeavyRuntime,
      warmCodexBinary,
    }));
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        loadHeavyRuntime,
        prepareWorkspaceRestore: vi.fn().mockResolvedValue(
          createTestHostedWorkspaceRestorePreparation(),
        ),
      },
    });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const plainHealth = await sendHostedContainerGetRequest({
      path: "/health",
      port: address.port,
    });
    expect(plainHealth.status).toBe(200);
    expect(warmCodexBinary).not.toHaveBeenCalled();

    const warmHealth = await sendHostedContainerGetRequest({
      headers: { "x-murph-warm-codex": "1" },
      path: "/health",
      port: address.port,
    });
    expect(warmHealth.status).toBe(200);
    await vi.waitFor(() => {
      expect(warmCodexBinary).toHaveBeenCalledTimes(1);
    });

    // Repeated warm health or later default invocation does not re-warm.
    await sendHostedContainerGetRequest({
      headers: { "x-murph-warm-codex": "1" },
      path: "/health",
      port: address.port,
    });
    const invocation = await sendHostedContainerJsonRequest({
      body: JSON.stringify(buildWorkspaceJobBody()),
      path: "/internal/workspace-invocation",
      port: address.port,
    });
    expect(invocation.status).toBe(200);
    expect(warmCodexBinary).toHaveBeenCalledTimes(1);
  });

  it("warms Codex when an unblocked system_mailbox job is promoted via default runtime wake", async () => {
    const warmCodexBinary = vi.fn(async (_input: { signal: AbortSignal }) => undefined);
    const invocationGate = createDeferred();
    mocks.runHostedWorkspaceInvocation.mockImplementationOnce(async (_job, options) => {
      options?.onRuntimeWakeReady?.(() => true);
      await invocationGate.promise;
      return { nextWakeAt: null, redactedStatus: null, status: "idle" };
    });
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        loadHeavyRuntime: vi.fn(async () => ({
          ...hostedContainerHeavyRuntime,
          warmCodexBinary,
        })),
        prepareWorkspaceRestore: vi.fn().mockResolvedValue(
          createTestHostedWorkspaceRestorePreparation(),
        ),
      },
    });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const body = buildWorkspaceJobBody({ attemptId: "attempt_sys_promoted", leaseGeneration: "9" });
    Object.assign(body.job.request, { processingMode: "system_mailbox" });
    const pendingInvocation = sendHostedContainerJsonRequest({
      body: JSON.stringify(body),
      path: "/internal/workspace-invocation",
      port: address.port,
    });
    await vi.waitFor(() => {
      expect(mocks.runHostedWorkspaceInvocation).toHaveBeenCalledTimes(1);
    });
    expect(warmCodexBinary).not.toHaveBeenCalled();

    // System-only wake keeps warmup skipped.
    const systemWake = await sendHostedContainerJsonRequest({
      body: JSON.stringify({
        attemptId: "attempt_sys_promoted",
        leaseGeneration: "9",
        requestedProcessingMode: "system_mailbox",
        userId: "u_container_workspace",
      }),
      path: "/internal/runtime-wake",
      port: address.port,
    });
    expect(systemWake.status).toBe(204);
    expect(warmCodexBinary).not.toHaveBeenCalled();

    // Foreground promotion wake triggers warmup once.
    const defaultWake = await sendHostedContainerJsonRequest({
      body: JSON.stringify({
        attemptId: "attempt_sys_promoted",
        leaseGeneration: "9",
        requestedProcessingMode: "default",
        userId: "u_container_workspace",
      }),
      path: "/internal/runtime-wake",
      port: address.port,
    });
    expect(defaultWake.status).toBe(204);
    await vi.waitFor(() => {
      expect(warmCodexBinary).toHaveBeenCalledTimes(1);
    });

    invocationGate.resolve();
    await expect(pendingInvocation).resolves.toMatchObject({ status: 200 });
  });

  it("starts workspace restore preparation while one heavy hydration remains pending", async () => {
    const heavyRuntimeHydration = createDeferred<typeof hostedContainerHeavyRuntime>();
    const loadHeavyRuntime = vi.fn(() => heavyRuntimeHydration.promise);
    const warmCodexStopped = createDeferred();
    const stopWarmCodex = vi.fn(async (reason?: string) => {
      expect(reason).toBe("hosted-workspace-restore");
      await warmCodexStopped.promise;
    });
    const firstPreparation = createTestHostedWorkspaceRestorePreparation();
    const prepareWorkspaceRestore = vi.fn()
      .mockResolvedValueOnce(firstPreparation)
      .mockResolvedValueOnce(createTestHostedWorkspaceRestorePreparation());
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        loadHeavyRuntime,
        prepareWorkspaceRestore,
        stopWarmCodex,
      },
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    expect(loadHeavyRuntime).toHaveBeenCalledTimes(1);
    expect(mocks.runHostedWorkspaceInvocation).not.toHaveBeenCalled();

    const pendingInvocation = sendHostedContainerJsonRequest({
      body: JSON.stringify(buildWorkspaceJobBody()),
      path: "/internal/workspace-invocation",
      port: address.port,
    });

    await vi.waitFor(async () => {
      const health = await sendHostedContainerGetRequest({
        path: "/health",
        port: address.port,
      });
      expect(health.json).toMatchObject({ activeJobCount: 1 });
    });
    expect(stopWarmCodex).toHaveBeenCalledTimes(1);
    expect(prepareWorkspaceRestore).not.toHaveBeenCalled();

    warmCodexStopped.resolve();
    await vi.waitFor(() => {
      expect(prepareWorkspaceRestore).toHaveBeenCalledTimes(1);
    });
    expect(prepareWorkspaceRestore).toHaveBeenCalledTimes(1);
    expect(prepareWorkspaceRestore).toHaveBeenCalledWith(expect.objectContaining({
      job: expect.objectContaining({ kind: "workspace-invocation" }),
      signal: expect.any(AbortSignal),
    }));
    expect(loadHeavyRuntime).toHaveBeenCalledTimes(1);
    expect(mocks.runHostedWorkspaceInvocation).not.toHaveBeenCalled();

    const concurrentInvocation = await sendHostedContainerJsonRequest({
      body: JSON.stringify(buildWorkspaceJobBody()),
      path: "/internal/workspace-invocation",
      port: address.port,
    });
    expect(concurrentInvocation.status).toBe(409);
    expect(loadHeavyRuntime).toHaveBeenCalledTimes(1);

    heavyRuntimeHydration.resolve(hostedContainerHeavyRuntime);
    await expect(pendingInvocation).resolves.toMatchObject({ status: 200 });
    expect(mocks.runHostedWorkspaceInvocation).toHaveBeenCalledTimes(1);
    expect(mocks.runHostedWorkspaceInvocation).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ kind: "workspace-invocation" }),
      expect.objectContaining({ preparedWorkspaceRestore: firstPreparation }),
    );
    expect(loadHeavyRuntime).toHaveBeenCalledTimes(1);

    const warmInvocation = await sendHostedContainerJsonRequest({
      body: JSON.stringify(buildWorkspaceJobBody()),
      path: "/internal/workspace-invocation",
      port: address.port,
    });
    expect(warmInvocation.status).toBe(200);
    expect(mocks.runHostedWorkspaceInvocation).toHaveBeenCalledTimes(2);
    expect(prepareWorkspaceRestore).toHaveBeenCalledTimes(2);
    expect(loadHeavyRuntime).toHaveBeenCalledTimes(1);
  });

  it("does not prepare or run a workspace when warm Codex cannot stop", async () => {
    const prepareWorkspaceRestore = createTestHostedWorkspaceRestorePreparer();
    const stopWarmCodex = vi.fn().mockRejectedValueOnce(
      new Error("synthetic warm Codex stop failure"),
    );
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: { prepareWorkspaceRestore, stopWarmCodex },
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const invocation = await sendHostedContainerJsonRequest({
      body: JSON.stringify(buildWorkspaceJobBody()),
      path: "/internal/workspace-invocation",
      port: address.port,
    });

    expect(invocation.status).toBe(500);
    expect(stopWarmCodex).toHaveBeenCalledWith(
      "hosted-workspace-restore",
    );
    expect(prepareWorkspaceRestore).not.toHaveBeenCalled();
    expect(mocks.runHostedWorkspaceInvocation).not.toHaveBeenCalled();
  });

  it.each([false, true])("publishes receipt warmth before housekeeping settles (failure=%s)", async (fail) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const receivedAtEpochMs = Date.parse("2026-07-22T13:00:00.000Z");
      vi.setSystemTime(receivedAtEpochMs + 120_000);
      const observed = createDeferred();
      const release = createDeferred();
      mocks.runHostedWorkspaceInvocation.mockImplementationOnce(async (_job, options) => {
        options.onConversationActivityObserved?.(receivedAtEpochMs);
        // Replays, unknown evidence and provider-future timestamps cannot mint
        // a later lease at observation or when the invocation settles.
        for (const receipt of [receivedAtEpochMs, receivedAtEpochMs - 1, NaN, -1, Date.now() + 1]) {
          options.onConversationActivityObserved?.(receipt);
        }
        observed.resolve();
        await release.promise;
        if (fail) throw new Error("synthetic checkpoint failure");
        return buildWorkspaceRunnerResult();
      });
      const server = await startHostedContainerEntrypoint({ port: 0 });
      servers.push(server);
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP port.");
      const invocation = sendHostedContainerJsonRequest({
        body: JSON.stringify(buildWorkspaceJobBody()),
        path: "/internal/workspace-invocation",
        port: address.port,
      });
      await observed.promise;
      expect((await sendHostedContainerGetRequest({ path: "/health", port: address.port })).json)
        .toMatchObject({
          activeJobCount: 1,
          conversationActivityReceivedAtEpochMs: receivedAtEpochMs,
          conversationWarmActivityCompletedAtEpochMs: receivedAtEpochMs,
        });
      vi.setSystemTime(receivedAtEpochMs + 900_000);
      release.resolve();
      expect((await invocation).status).toBe(fail ? 500 : 200);
      expect((await sendHostedContainerGetRequest({ path: "/health", port: address.port })).json)
        .toMatchObject({ activeJobCount: 0, conversationActivityReceivedAtEpochMs: receivedAtEpochMs });
    } finally {
      vi.useRealTimers();
    }
  });

  it("only a newer admitted receipt extends warmth; maintenance and process replacement do not", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const firstReceipt = Date.parse("2026-07-22T13:00:00.000Z");
      vi.setSystemTime(firstReceipt);
      const server = await startHostedContainerEntrypoint({ port: 0 });
      servers.push(server);
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP port.");
      for (const [receipt, expected] of [
        [firstReceipt, firstReceipt],
        [null, firstReceipt],
        [firstReceipt, firstReceipt],
        [firstReceipt + 599_999, firstReceipt + 599_999],
        [firstReceipt, firstReceipt + 599_999],
      ] as const) {
        vi.setSystemTime(firstReceipt + 599_999);
        mocks.runHostedWorkspaceInvocation.mockImplementationOnce(async (_job, options) => {
          if (receipt !== null) options.onConversationActivityObserved?.(receipt);
          return buildWorkspaceRunnerResult();
        });
        await sendHostedContainerJsonRequest({
          body: JSON.stringify(buildWorkspaceJobBody()),
          path: "/internal/workspace-invocation",
          port: address.port,
        });
        expect((await sendHostedContainerGetRequest({ path: "/health", port: address.port })).json)
          .toMatchObject({ conversationActivityReceivedAtEpochMs: expected });
      }
      const replacement = await startHostedContainerEntrypoint({ port: 0 });
      servers.push(replacement);
      const replacementAddress = replacement.address();
      if (!replacementAddress || typeof replacementAddress === "string") throw new Error("Expected a TCP port.");
      expect((await sendHostedContainerGetRequest({ path: "/health", port: replacementAddress.port })).json)
        .toMatchObject({ activeJobCount: 0, conversationActivityReceivedAtEpochMs: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("drains deferred usage completions before clean shutdown exit", async () => {
    const drainStarted = createDeferred();
    const releaseDrain = createDeferred();
    mocks.drainHostedRuntimeDeferredUsageCompletionsBestEffort.mockImplementationOnce(
      async () => {
        drainStarted.resolve();
        await releaseDrain.promise;
      },
    );
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const server = await startHostedContainerEntrypoint({
      port: 0,
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await sendHostedContainerJsonRequest({
      body: JSON.stringify(buildWorkspaceJobBody()),
      path: "/internal/workspace-invocation",
      port: address.port,
    });
    expect(response.status).toBe(200);

    process.emit("SIGTERM", "SIGTERM");

    await drainStarted.promise;
    expect(exit).not.toHaveBeenCalled();

    const lateResponse = await sendHostedContainerJsonRequest({
      body: JSON.stringify(buildWorkspaceJobBody()),
      path: "/internal/workspace-invocation",
      port: address.port,
    });
    expect(lateResponse).toMatchObject({
      json: {
        code: HOSTED_RUNNER_SHUTTING_DOWN_ERROR_CODE,
        error: "Hosted runner is shutting down.",
      },
      status: 503,
    });
    expect(mocks.runHostedWorkspaceInvocation).toHaveBeenCalledTimes(1);

    releaseDrain.resolve();
    await vi.waitFor(() => {
      expect(exit).toHaveBeenCalledWith(0);
    });
    const serverIndex = servers.indexOf(server);
    if (serverIndex !== -1) {
      servers.splice(serverIndex, 1);
    }
  });

  it("advertises absent for runtime wakes after shutdown only when no runner work is active", async () => {
    const drainStarted = createDeferred();
    const releaseDrain = createDeferred();
    mocks.drainHostedRuntimeDeferredUsageCompletionsBestEffort.mockImplementationOnce(async () => {
      drainStarted.resolve();
      await releaseDrain.promise;
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const server = await startHostedContainerEntrypoint({
      port: 0,
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    try {
      process.emit("SIGTERM", "SIGTERM");
      await drainStarted.promise;

      const lateWake = await fetch(`http://127.0.0.1:${address.port}/internal/runtime-wake`, {
        body: JSON.stringify({
          attemptId: "attempt_evt_runtime_wake_shutdown_idle",
          leaseGeneration: "1",
          userId: "u1",
        }),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });

      expect(lateWake.status).toBe(204);
      expect(lateWake.headers.get("x-runtime-wake-accepted")).toBe("0");
      expect(lateWake.headers.get("x-runtime-wake-absent")).toBe("1");
    } finally {
      releaseDrain.resolve();
    }

    await vi.waitFor(() => {
      expect(exit).toHaveBeenCalledWith(0);
    });
    const serverIndex = servers.indexOf(server);
    if (serverIndex !== -1) {
      servers.splice(serverIndex, 1);
    }
  });

  it("keeps a settling completion callback alive across shutdown without advertising absence", async () => {
    const completionStarted = createDeferred();
    const releaseCompletion = createDeferred();
    mocks.recordHostedContainerRuntimeCompletionBestEffort.mockImplementationOnce(async () => {
      completionStarted.resolve();
      await releaseCompletion.promise;
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const server = await startHostedContainerEntrypoint({ port: 0 });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    try {
      const response = await sendHostedContainerJsonRequest({
        body: JSON.stringify(buildWorkspaceJobBody()),
        path: "/internal/workspace-invocation",
        port: address.port,
      });
      expect(response.status).toBe(200);
      await completionStarted.promise;
      expect((await sendHostedContainerGetRequest({ path: "/health", port: address.port })).json)
        .toMatchObject({ activeJobCount: 1, settlingCompletionCallbackCount: 1 });

      process.emit("SIGTERM", "SIGTERM");
      const lateWake = await fetch(`http://127.0.0.1:${address.port}/internal/runtime-wake`, {
        body: JSON.stringify({ attemptId: "attempt_container_workspace", leaseGeneration: "8", userId: "u_container_workspace" }),
        headers: { "content-type": "application/json; charset=utf-8" },
        method: "POST",
      });
      expect(lateWake.headers.get("x-runtime-wake-accepted")).toBe("0");
      expect(lateWake.headers.get("x-runtime-wake-absent")).not.toBe("1");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(exit).not.toHaveBeenCalled();
    } finally {
      releaseCompletion.resolve();
    }

    await vi.waitFor(() => {
      expect(exit).toHaveBeenCalledWith(0);
    });
    const serverIndex = servers.indexOf(server);
    if (serverIndex !== -1) {
      servers.splice(serverIndex, 1);
    }
  });

  it("admits past settling callbacks but never past running work, and balances overlapping callbacks", async () => {
    const callbacks: Array<ReturnType<typeof createDeferred<void>>> = [];
    mocks.recordHostedContainerRuntimeCompletionBestEffort.mockImplementation(async () => {
      const callback = createDeferred();
      callbacks.push(callback);
      await callback.promise;
    });
    const releaseRunning = createDeferred();
    const runningStarted = createDeferred();
    mocks.runHostedWorkspaceInvocation
      .mockResolvedValueOnce(buildWorkspaceRunnerResult())
      .mockImplementationOnce(async () => {
        runningStarted.resolve();
        await releaseRunning.promise;
        return buildWorkspaceRunnerResult();
      });
    const server = await startHostedContainerEntrypoint({ port: 0 });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }
    const invoke = () => sendHostedContainerJsonRequest({
      body: JSON.stringify(buildWorkspaceJobBody()),
      path: "/internal/workspace-invocation",
      port: address.port,
    });
    const health = async () => (await sendHostedContainerGetRequest({ path: "/health", port: address.port })).json;

    expect((await invoke()).status).toBe(200);
    await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    const running = invoke();
    await runningStarted.promise;
    // Real running work still blocks admission while another callback settles.
    expect(await health()).toMatchObject({ activeJobCount: 2, settlingCompletionCallbackCount: 1 });
    expect((await invoke()).status).toBe(409);

    releaseRunning.resolve();
    expect((await running).status).toBe(200);
    await vi.waitFor(() => expect(callbacks).toHaveLength(2));
    expect(await health()).toMatchObject({ activeJobCount: 2, settlingCompletionCallbackCount: 2 });

    callbacks[1]?.resolve();
    await vi.waitFor(async () => expect(await health()).toMatchObject({ activeJobCount: 1, settlingCompletionCallbackCount: 1 }));
    callbacks[0]?.resolve();
    await vi.waitFor(async () => expect(await health()).toMatchObject({ activeJobCount: 0, settlingCompletionCallbackCount: 0 }));
    expect(mocks.runHostedWorkspaceInvocation).toHaveBeenCalledTimes(2);
  });

  it("an old completion callback settling after a successor is admitted leaves the successor's record alone", async () => {
    const completionStarted = createDeferred();
    const releaseCompletion = createDeferred();
    mocks.recordHostedContainerRuntimeCompletionBestEffort.mockImplementationOnce(async () => {
      completionStarted.resolve();
      await releaseCompletion.promise;
    });
    const successorStarted = createDeferred<AbortSignal | undefined>();
    const allowSuccessorReady = createDeferred();
    const successorReady = createDeferred();
    const releaseSuccessor = createDeferred();
    const oldSend = vi.fn(() => true);
    const successorSend = vi.fn(() => true);
    vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation")
      .mockImplementationOnce(async (_job, options) => {
        options.onRuntimeWakeReady?.(oldSend);
        return buildWorkspaceRunnerResult();
      })
      .mockImplementationOnce(async (_job, options) => {
        successorStarted.resolve(options.signal);
        await allowSuccessorReady.promise;
        options.onRuntimeWakeReady?.(successorSend);
        successorReady.resolve();
        await releaseSuccessor.promise;
        return buildWorkspaceRunnerResult();
      });
    const server = await startHostedContainerEntrypoint({ port: 0 });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("TCP listener missing.");
    const post = (path: string, body?: unknown) => sendHostedContainerJsonRequest({
      body: body === undefined ? "" : JSON.stringify(body), path, port: address.port,
    });
    const health = async () => (await sendHostedContainerGetRequest({ path: "/health", port: address.port })).json;
    const oldIdentity = { attemptId: "attempt_container_workspace", leaseGeneration: "8", userId: "u_container_workspace" };
    const successorIdentity = { ...oldIdentity, leaseGeneration: "9" };
    let successor: ReturnType<typeof post> | undefined;
    try {
      expect((await post("/internal/workspace-invocation", buildWorkspaceJobBody(oldIdentity))).status).toBe(200);
      await completionStarted.promise;
      successor = post("/internal/workspace-invocation", buildWorkspaceJobBody(successorIdentity));
      const signal = await successorStarted.promise;
      expect(signal?.aborted).toBe(false);
      expect(await health()).toMatchObject({ activeJobCount: 2, settlingCompletionCallbackCount: 1 });
      const legacy = await post("/internal/runtime-wake");
      expect(legacy.headers["x-runtime-wake-accepted"]).toBe("1");
      expect(legacy.headers["x-runtime-wake-pending"]).toBe("1");
      const firstIdentified = await post("/internal/runtime-wake", {
        ...successorIdentity, mailboxWakeHighWater: { conversation: "4", system: "3" },
        orchestration: { activeWakeStartedAtEpochMs: 1_777_009_999_950 }, requestedProcessingMode: "default",
      });
      expect(firstIdentified.headers["x-runtime-wake-accepted"]).toBe("1");
      expect(firstIdentified.headers["x-runtime-wake-pending"]).toBe("1");
      const stale = await post("/internal/runtime-wake", oldIdentity);
      expect(stale.headers["x-runtime-wake-accepted"]).toBe("0");
      expect(stale.headers["x-runtime-wake-mismatch"]).toBe("1");

      releaseCompletion.resolve();
      await vi.waitFor(async () => expect(await health()).toMatchObject({ activeJobCount: 1, settlingCompletionCallbackCount: 0 }));
      const stillPending = await post("/internal/runtime-wake", {
        ...successorIdentity, mailboxWakeHighWater: { conversation: "5", system: "2" },
        orchestration: { activeWakeStartedAtEpochMs: 1_777_010_000_000 }, requestedProcessingMode: "system_mailbox",
      });
      expect(stillPending.headers["x-runtime-wake-accepted"]).toBe("1");
      expect(stillPending.headers["x-runtime-wake-pending"]).toBe("1");
      expect(stillPending.headers["x-runtime-wake-absent"]).toBeUndefined();
      expect(successorSend).not.toHaveBeenCalled();
      allowSuccessorReady.resolve();
      await successorReady.promise;
      expect(successorSend).toHaveBeenCalledExactlyOnceWith({
        notifiedAtEpochMs: expect.any(Number),
        orchestration: {
          activeWakeAccepted: true,
          activeWakeFinishedAtEpochMs: expect.any(Number),
          activeWakeStartedAtEpochMs: 1_777_009_999_950,
        },
        requestedProcessingMode: "system_mailbox",
      });
      const direct = await post("/internal/runtime-wake", successorIdentity);
      expect(direct.headers["x-runtime-wake-accepted"]).toBe("1");
      expect(direct.headers["x-runtime-wake-pending"]).toBeUndefined();
      expect(successorSend).toHaveBeenCalledTimes(2);
      expect(oldSend).not.toHaveBeenCalled();
      expect((await post("/internal/workspace-invocation/abort", oldIdentity)).headers["x-workspace-invocation-abort-status"]).toBe("stale");
      expect(signal?.aborted).toBe(false);
      expect((await post("/internal/workspace-invocation/abort", successorIdentity)).headers["x-workspace-invocation-abort-status"]).toBe("accepted");
      expect(signal?.aborted).toBe(true);
    } finally {
      releaseCompletion.resolve();
      allowSuccessorReady.resolve();
      releaseSuccessor.resolve();
      await successor;
    }
  });

  it("a settling job is already detached", async () => {
    const completionStarted = createDeferred();
    const releaseCompletion = createDeferred();
    mocks.recordHostedContainerRuntimeCompletionBestEffort.mockImplementationOnce(async () => {
      completionStarted.resolve();
      await releaseCompletion.promise;
    });
    const oldSend = vi.fn(() => true);
    vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockImplementationOnce(async (_job, options) => {
      options.onRuntimeWakeReady?.(oldSend);
      return buildWorkspaceRunnerResult();
    });
    const successorSignal = createDeferred<AbortSignal>();
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        async prepareWorkspaceRestore(input) {
          if (input.job.request.leaseGeneration === "9") successorSignal.resolve(input.signal);
          input.signal.throwIfAborted();
          return createTestHostedWorkspaceRestorePreparation();
        },
      },
    });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("TCP listener missing.");
    const post = (path: string, body: unknown) => sendHostedContainerJsonRequest({
      body: JSON.stringify(body), path, port: address.port,
    });
    const oldIdentity = { attemptId: "attempt_container_workspace", leaseGeneration: "8", userId: "u_container_workspace" };
    const successorIdentity = { ...oldIdentity, leaseGeneration: "9" };
    try {
      expect((await post("/internal/workspace-invocation", buildWorkspaceJobBody(oldIdentity))).status).toBe(200);
      await completionStarted.promise;
      const wake = await post("/internal/runtime-wake", oldIdentity);
      expect(wake.headers["x-runtime-wake-accepted"]).toBe("0");
      expect(wake.headers["x-runtime-wake-absent"]).toBe("1");
      expect(oldSend).not.toHaveBeenCalled();
      expect((await post("/internal/workspace-invocation/abort", successorIdentity)).headers["x-workspace-invocation-abort-status"]).toBe("queued");
      expect((await post("/internal/workspace-invocation", buildWorkspaceJobBody(successorIdentity))).status).toBe(204);
      expect((await successorSignal.promise).aborted).toBe(true);
      expect(mocks.runHostedWorkspaceInvocation).toHaveBeenCalledTimes(1);
      await vi.waitFor(async () => expect((await sendHostedContainerGetRequest({ path: "/health", port: address.port })).json)
        .toMatchObject({ activeJobCount: 1, settlingCompletionCallbackCount: 1 }));
    } finally {
      releaseCompletion.resolve();
    }
    await vi.waitFor(async () => expect((await sendHostedContainerGetRequest({ path: "/health", port: address.port })).json)
      .toMatchObject({ activeJobCount: 0, settlingCompletionCallbackCount: 0 }));
  });

  it("a finished invocation's late readiness cannot replace its successor", async () => {
    const finishedOptions = createDeferred<Parameters<typeof hostedInvocation.runHostedWorkspaceInvocation>[1]>();
    const successorStarted = createDeferred();
    const allowSuccessorReady = createDeferred();
    const successorReady = createDeferred();
    const releaseSuccessor = createDeferred();
    const staleSend = vi.fn(() => true);
    const successorSend = vi.fn(() => true);
    vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation")
      .mockImplementationOnce(async (_job, options) => {
        finishedOptions.resolve(options);
        return buildWorkspaceRunnerResult();
      })
      .mockImplementationOnce(async (_job, options) => {
        successorStarted.resolve();
        await allowSuccessorReady.promise;
        options.onRuntimeWakeReady?.(successorSend);
        successorReady.resolve();
        await releaseSuccessor.promise;
        return buildWorkspaceRunnerResult();
      });
    const server = await startHostedContainerEntrypoint({ port: 0 });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("TCP listener missing.");
    const invoke = (leaseGeneration: string) => sendHostedContainerJsonRequest({
      body: JSON.stringify(buildWorkspaceJobBody({ leaseGeneration })),
      path: "/internal/workspace-invocation", port: address.port,
    });
    const wake = () => sendHostedContainerJsonRequest({
      body: JSON.stringify({ attemptId: "attempt_container_workspace", leaseGeneration: "9", userId: "u_container_workspace" }),
      path: "/internal/runtime-wake", port: address.port,
    });

    expect((await invoke("8")).status).toBe(200);
    await vi.waitFor(async () => expect((await sendHostedContainerGetRequest({ path: "/health", port: address.port })).json)
      .toMatchObject({ activeJobCount: 0, settlingCompletionCallbackCount: 0 }));
    const successor = invoke("9");
    try {
      await successorStarted.promise;
      const pending = await wake();
      expect(pending.headers["x-runtime-wake-accepted"]).toBe("1");
      expect(pending.headers["x-runtime-wake-pending"]).toBe("1");

      (await finishedOptions.promise).onRuntimeWakeReady?.(staleSend);
      expect((await wake()).headers["x-runtime-wake-pending"]).toBe("1");
      expect(staleSend).not.toHaveBeenCalled();
      allowSuccessorReady.resolve();
      await successorReady.promise;
      expect(successorSend).toHaveBeenCalledExactlyOnceWith({ notifiedAtEpochMs: expect.any(Number) });
      const direct = await wake();
      expect(direct.headers["x-runtime-wake-accepted"]).toBe("1");
      expect(direct.headers["x-runtime-wake-mismatch"]).toBeUndefined();
      expect(successorSend).toHaveBeenCalledTimes(2);
      expect(staleSend).not.toHaveBeenCalled();
    } finally {
      allowSuccessorReady.resolve();
      releaseSuccessor.resolve();
      await successor;
    }
  });

  it("reserves voice wakes only for a ready matching invocation", async () => {
    const started = createDeferred();
    const allowReady = createDeferred();
    const ready = createDeferred();
    const release = createDeferred();
    const sendWake = vi.fn(() => true);
    vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockImplementationOnce(async (_job, options) => {
      started.resolve();
      await allowReady.promise;
      options.onRuntimeWakeReady?.(sendWake);
      ready.resolve();
      await release.promise;
      return buildWorkspaceRunnerResult();
    });
    const server = await startHostedContainerEntrypoint({ port: 0 });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("TCP listener missing.");
    const voiceWake = (leaseGeneration: string) => sendHostedContainerJsonRequest({
      body: JSON.stringify({ attemptId: "attempt_container_workspace", leaseGeneration, userId: "u_container_workspace", voiceCallId: "call-synthetic" }),
      path: "/internal/runtime-wake", port: address.port,
    });
    const absent = await voiceWake("8");
    expect(absent.headers["x-runtime-wake-accepted"]).toBe("0");
    expect(absent.headers["x-runtime-wake-absent"]).toBe("1");
    const invocation = sendHostedContainerJsonRequest({
      body: JSON.stringify(buildWorkspaceJobBody()), path: "/internal/workspace-invocation", port: address.port,
    });
    try {
      await started.promise;
      for (const generation of ["8", "9"]) {
        const pending = await voiceWake(generation);
        expect(pending.headers["x-runtime-wake-accepted"]).toBe("0");
        expect(pending.headers["x-runtime-wake-pending"]).toBeUndefined();
        expect(pending.headers["x-runtime-wake-mismatch"]).toBeUndefined();
        expect(pending.headers["x-runtime-wake-absent"]).toBeUndefined();
      }
      allowReady.resolve();
      await ready.promise;
      const stale = await voiceWake("9");
      expect(stale.headers["x-runtime-wake-accepted"]).toBe("0");
      expect(stale.headers["x-runtime-wake-mismatch"]).toBe("1");
      expect(sendWake).not.toHaveBeenCalled();
    } finally {
      allowReady.resolve();
      release.resolve();
      await invocation;
    }
  });

  it("rejects active runtime wakes after shutdown starts without advertising absence", async () => {
    const invocationReady = createDeferred();
    const releaseInvocation = createDeferred();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const observedRuntime = {
      shutdownSignal: null as AbortSignal | null,
    };
    let runtimeWakeCount = 0;
    vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockImplementation(
      async (_job, options) => {
        observedRuntime.shutdownSignal = options?.shutdownSignal ?? null;
        options?.onRuntimeWakeReady?.(() => {
          runtimeWakeCount += 1;
          return true;
        });
        invocationReady.resolve();
        await releaseInvocation.promise;
        return buildWorkspaceRunnerResult();
      },
    );
    const server = await startHostedContainerEntrypoint({
      port: 0,
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const invocation = fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
      body: JSON.stringify(buildJobBody({
        wake: {
          event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
          eventId: "evt_runtime_wake_shutdown",
          occurredAt: "2026-03-26T12:00:00.000Z",
        },
      })),
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });

    await invocationReady.promise;
    expect(observedRuntime.shutdownSignal?.aborted).toBe(false);
    process.emit("SIGTERM", "SIGTERM");
    process.emit("SIGTERM", "SIGTERM");
    expect(observedRuntime.shutdownSignal?.aborted).toBe(true);
    expect(exit).not.toHaveBeenCalled();

    const lateWake = await fetch(`http://127.0.0.1:${address.port}/internal/runtime-wake`, {
      body: JSON.stringify({
        attemptId: "attempt_evt_runtime_wake_shutdown",
        leaseGeneration: "1",
        userId: "u1",
      }),
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });
    expect(exit).not.toHaveBeenCalled();
    releaseInvocation.resolve();
    const invocationResponse = await invocation;

    expect(lateWake.status).toBe(204);
    expect(lateWake.headers.get("x-runtime-wake-accepted")).toBe("0");
    expect(lateWake.headers.get("x-runtime-wake-absent")).toBeNull();
    expect(runtimeWakeCount).toBe(0);
    expect(invocationResponse.status).toBe(200);
    await vi.waitFor(() => {
      expect(exit).toHaveBeenCalledWith(0);
    });
    const serverIndex = servers.indexOf(server);
    if (serverIndex !== -1) {
      servers.splice(serverIndex, 1);
    }
  });

  it("rejects runtime wakes when shutdown starts while the wake body is being read", async () => {
    const invocationReady = createDeferred();
    const releaseInvocation = createDeferred();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    let runtimeWakeCount = 0;
    vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockImplementation(
      async (_job, options) => {
        options?.onRuntimeWakeReady?.(() => {
          runtimeWakeCount += 1;
          return true;
        });
        invocationReady.resolve();
        await releaseInvocation.promise;
        return buildWorkspaceRunnerResult();
      },
    );
    const server = await startHostedContainerEntrypoint({
      port: 0,
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const invocation = fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
      body: JSON.stringify(buildJobBody({
        wake: {
          event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
          eventId: "evt_runtime_wake_shutdown_body",
          occurredAt: "2026-03-26T12:00:00.000Z",
        },
      })),
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });

    await invocationReady.promise;
    const lateWakeResponse = new Promise<{
      headers: Record<string, string | string[] | undefined>;
      json: unknown;
      status: number;
    }>((resolve, reject) => {
      const request = httpRequest({
        headers: {
          connection: "close",
          "content-type": "application/json; charset=utf-8",
        },
        host: "127.0.0.1",
        method: "POST",
        path: "/internal/runtime-wake",
        port: address.port,
      }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        response.on("end", () => {
          const bodyText = Buffer.concat(chunks).toString("utf8");
          resolve({
            headers: response.headers,
            json: bodyText.length > 0 ? JSON.parse(bodyText) : null,
            status: response.statusCode ?? 0,
          });
        });
      });
      request.on("error", reject);
      request.write("{\"attemptId\":\"attempt_evt_runtime_wake_shutdown_body\",");
      setTimeout(() => {
        process.emit("SIGTERM", "SIGTERM");
        request.end("\"leaseGeneration\":\"1\",\"userId\":\"u1\"}");
      }, 25);
    });

    const lateWake = await lateWakeResponse;
    releaseInvocation.resolve();
    const invocationResponse = await invocation;

    expect(lateWake.status).toBe(204);
    expect(lateWake.headers["x-runtime-wake-accepted"]).toBe("0");
    expect(lateWake.headers["x-runtime-wake-absent"]).toBeUndefined();
    expect(lateWake.json).toBeNull();
    expect(runtimeWakeCount).toBe(0);
    expect(invocationResponse.status).toBe(200);
    await vi.waitFor(() => {
      expect(exit).toHaveBeenCalledWith(0);
    });
    const serverIndex = servers.indexOf(server);
    if (serverIndex !== -1) {
      servers.splice(serverIndex, 1);
    }
  });

  it("uses the default hosted process-lifetime shutdown hooks when the server closes", async () => {
    const server = await startHostedContainerEntrypoint({ port: 0 });
    servers.push(server);

    mocks.stopWarmCodexAppServer.mockClear();
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });
    const serverIndex = servers.indexOf(server);
    if (serverIndex !== -1) {
      servers.splice(serverIndex, 1);
    }

    expect(mocks.stopWarmCodexAppServer).toHaveBeenCalledTimes(1);
    expect(mocks.stopWarmCodexAppServer).toHaveBeenCalledWith("container-server-close");
  });

  it.each(["covered", "unknown first", "unknown second", "malformed second"])("coalesces %s mailbox coverage before runtime readiness", async (coverage) => {
    const invocationStarted = createDeferred();
    const allowInvocationReady = createDeferred();
    const invocationReady = createDeferred();
    const releaseInvocation = createDeferred();
    let runtimeWakeCount = 0;
    const runtimeWakeNotifications: unknown[] = [];
    const pendingWakeAcceptedAtEpochMs = 1_777_010_000_000;
    const secondPendingWakeAcceptedAtEpochMs = pendingWakeAcceptedAtEpochMs + 1_000;
    const runtimeReadyAtEpochMs = pendingWakeAcceptedAtEpochMs + 5_000;
    const firstWakeAcceptedAtEpochMs = runtimeReadyAtEpochMs + 1_000;
    const secondWakeAcceptedAtEpochMs = firstWakeAcceptedAtEpochMs + 1_000;
    let nowEpochMs = pendingWakeAcceptedAtEpochMs;
    vi.spyOn(Date, "now").mockImplementation(() => nowEpochMs);
    const runnerSpy = vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockImplementation(
      async (_job, options) => {
        invocationStarted.resolve();
        await allowInvocationReady.promise;
        options?.onRuntimeWakeReady?.((notification) => {
          runtimeWakeCount += 1;
          runtimeWakeNotifications.push(structuredClone(notification ?? null));
          return true;
        });
        invocationReady.resolve();
        await releaseInvocation.promise;
        return buildWorkspaceRunnerResult();
      },
    );

    const server = await startHostedContainerEntrypoint({ port: 0 });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const idleWake = await fetch(`http://127.0.0.1:${address.port}/internal/runtime-wake`, {
      method: "POST",
    });
    expect(idleWake.status).toBe(204);
    expect(idleWake.headers.get("x-runtime-wake-accepted")).toBe("0");

    const invocation = fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
      body: JSON.stringify(buildJobBody({
        wake: {
          event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
          eventId: "evt_runtime_wake_ready",
          occurredAt: "2026-03-26T12:00:00.000Z",
        },
      })),
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });

    await invocationStarted.promise;
    const pendingVoiceWake = await fetch(`http://127.0.0.1:${address.port}/internal/runtime-wake`, {
      body: JSON.stringify({
        attemptId: "attempt_evt_runtime_wake_ready", leaseGeneration: "1",
        userId: "u1", voiceCallId: "call-synthetic",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(pendingVoiceWake.headers.get("x-runtime-wake-accepted")).toBe("0");
    expect(pendingVoiceWake.headers.get("x-runtime-wake-pending")).toBeNull();
    const pendingWake = await fetch(`http://127.0.0.1:${address.port}/internal/runtime-wake`, {
      body: JSON.stringify({
        attemptId: "attempt_evt_runtime_wake_ready",
        leaseGeneration: "1",
        orchestration: {
          activeWakeStartedAtEpochMs: 1_777_009_999_950,
          cloudflareRouteReceivedAtEpochMs: 1_777_009_999_900,
        },
        ...(coverage === "unknown first" ? {} : { mailboxWakeHighWater: { conversation: "4", system: "3" } }),
        requestedProcessingMode: "default",
        userId: "u1",
      }),
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });
    nowEpochMs = secondPendingWakeAcceptedAtEpochMs;
    const secondPendingWake = await fetch(`http://127.0.0.1:${address.port}/internal/runtime-wake`, {
      ...(coverage === "unknown second" ? {} : {
        body: JSON.stringify({
          attemptId: "attempt_evt_runtime_wake_ready", leaseGeneration: "1", userId: "u1",
          mailboxWakeHighWater: coverage === "malformed second"
            ? { conversation: "5" } : { conversation: "5", system: "2" },
        }),
        headers: { "content-type": "application/json; charset=utf-8" },
      }),
      method: "POST",
    });
    nowEpochMs = runtimeReadyAtEpochMs;
    allowInvocationReady.resolve();
    await invocationReady.promise;

    nowEpochMs = firstWakeAcceptedAtEpochMs;
    const firstWake = await fetch(`http://127.0.0.1:${address.port}/internal/runtime-wake`, {
      body: JSON.stringify({
        attemptId: "attempt_evt_runtime_wake_ready", leaseGeneration: "1", userId: "u1", voiceCallId: "call-synthetic",
        mailboxWakeHighWater: { conversation: "6", system: "3" },
      }),
      headers: { "content-type": "application/json; charset=utf-8" },
      method: "POST",
    });
    nowEpochMs = secondWakeAcceptedAtEpochMs;
    const secondWake = await fetch(`http://127.0.0.1:${address.port}/internal/runtime-wake`, {
      method: "POST",
    });
    releaseInvocation.resolve();
    const invocationResponse = await invocation;

    expect(pendingWake.status).toBe(204);
    expect(pendingWake.headers.get("x-runtime-wake-accepted")).toBe("1");
    expect(pendingWake.headers.get("x-runtime-wake-identity-checked")).toBe("1");
    expect(pendingWake.headers.get("x-runtime-wake-pending")).toBe("1");
    expect(pendingWake.headers.get("x-runtime-wake-received-at-ms")).toBe(String(pendingWakeAcceptedAtEpochMs));
    expect(pendingWake.headers.get("x-runtime-wake-accepted-at-ms")).toBe(String(pendingWakeAcceptedAtEpochMs));
    expect(firstWake.headers.get("x-runtime-wake-received-at-ms")).toBe(String(firstWakeAcceptedAtEpochMs));
    expect(firstWake.headers.get("x-runtime-wake-accepted-at-ms")).toBe(String(firstWakeAcceptedAtEpochMs));
    expect(firstWake.headers.get("x-runtime-wake-pending")).toBeNull();
    expect(idleWake.headers.get("x-runtime-wake-accepted-at-ms")).toBeNull();
    expect(secondPendingWake.status).toBe(204);
    expect(secondPendingWake.headers.get("x-runtime-wake-accepted")).toBe("1");
    expect(secondPendingWake.headers.get("x-runtime-wake-pending")).toBe("1");
    expect(firstWake.status).toBe(204);
    expect(secondWake.status).toBe(204);
    expect(firstWake.headers.get("x-runtime-wake-accepted")).toBe("1");
    expect(secondWake.headers.get("x-runtime-wake-accepted")).toBe("1");
    expect(runtimeWakeCount).toBe(3);
    expect(runtimeWakeNotifications).toEqual([
      {
        ...(coverage === "covered" ? { mailboxWakeHighWater: { conversation: "5", system: "3" } } : {}),
        notifiedAtEpochMs: pendingWakeAcceptedAtEpochMs,
        orchestration: {
          activeWakeAccepted: true,
          activeWakeFinishedAtEpochMs: pendingWakeAcceptedAtEpochMs,
          activeWakeStartedAtEpochMs: 1_777_009_999_950,
          cloudflareRouteReceivedAtEpochMs: 1_777_009_999_900,
        },
        requestedProcessingMode: "default",
      },
      { notifiedAtEpochMs: firstWakeAcceptedAtEpochMs, voiceCallId: "call-synthetic", mailboxWakeHighWater: { conversation: "6", system: "3" } },
      { notifiedAtEpochMs: secondWakeAcceptedAtEpochMs },
    ]);
    expect(invocationResponse.status).toBe(200);
    expect(runnerSpy).toHaveBeenCalledTimes(1);
    const logInputs = mocks.emitHostedExecutionStructuredLog.mock.calls
      .map(([input]) => input);
    expect(logInputs).toContainEqual(expect.objectContaining({
      details: {
        activeHostedRunnerJobCount: 1,
        activeRuntimeWakePresent: true,
        pendingRuntimeWakeDelivered: true,
        workspaceAttemptId: "attempt_evt_runtime_wake_ready",
      },
      message: "Hosted container invocation reported runtime wake readiness.",
      userId: null,
    }));
    expect(logInputs
      .filter((input) =>
        input.message === "Hosted container entrypoint handled runtime wake request."
      )
      .map((input) => input.details)).toEqual([
        {
          activeHostedRunnerJobCount: 0,
          activeRuntimeWakePending: false,
          activeRuntimeWakePresent: false,
          runtimeWakeAccepted: false,
          runtimeWakeAbsent: false,
          runtimeWakeMismatch: false,
          runtimeWakePending: false,
          runtimeWakeReceivedAtEpochMs: expect.any(Number),
          runtimeWakeHandledAtEpochMs: expect.any(Number),
          workspaceAttemptId: null,
          workspacePendingAttemptId: null,
        },
        {
          activeHostedRunnerJobCount: 1,
          activeRuntimeWakePending: false,
          activeRuntimeWakePresent: false,
          runtimeWakeAccepted: false,
          runtimeWakeAbsent: false,
          runtimeWakeMismatch: false,
          runtimeWakePending: false,
          runtimeWakeReceivedAtEpochMs: expect.any(Number),
          runtimeWakeHandledAtEpochMs: expect.any(Number),
          workspaceAttemptId: null,
          workspacePendingAttemptId: "attempt_evt_runtime_wake_ready",
        },
        {
          activeHostedRunnerJobCount: 1,
          activeRuntimeWakePending: true,
          activeRuntimeWakePresent: false,
          runtimeWakeAccepted: true,
          runtimeWakeAbsent: false,
          runtimeWakeMismatch: false,
          runtimeWakePending: true,
          runtimeWakeReceivedAtEpochMs: expect.any(Number),
          runtimeWakeHandledAtEpochMs: expect.any(Number),
          workspaceAttemptId: null,
          workspacePendingAttemptId: "attempt_evt_runtime_wake_ready",
        },
        {
          activeHostedRunnerJobCount: 1,
          activeRuntimeWakePending: true,
          activeRuntimeWakePresent: false,
          runtimeWakeAccepted: true,
          runtimeWakeAbsent: false,
          runtimeWakeMismatch: false,
          runtimeWakePending: true,
          runtimeWakeReceivedAtEpochMs: expect.any(Number),
          runtimeWakeHandledAtEpochMs: expect.any(Number),
          workspaceAttemptId: null,
          workspacePendingAttemptId: "attempt_evt_runtime_wake_ready",
        },
        {
          activeHostedRunnerJobCount: 1,
          activeRuntimeWakePending: false,
          activeRuntimeWakePresent: true,
          runtimeWakeAccepted: true,
          runtimeWakeAbsent: false,
          runtimeWakeMismatch: false,
          runtimeWakePending: false,
          runtimeWakeReceivedAtEpochMs: expect.any(Number),
          runtimeWakeHandledAtEpochMs: expect.any(Number),
          workspaceAttemptId: "attempt_evt_runtime_wake_ready",
          workspacePendingAttemptId: "attempt_evt_runtime_wake_ready",
        },
        {
          activeHostedRunnerJobCount: 1,
          activeRuntimeWakePending: false,
          activeRuntimeWakePresent: true,
          runtimeWakeAccepted: true,
          runtimeWakeAbsent: false,
          runtimeWakeMismatch: false,
          runtimeWakePending: false,
          runtimeWakeReceivedAtEpochMs: expect.any(Number),
          runtimeWakeHandledAtEpochMs: expect.any(Number),
          workspaceAttemptId: "attempt_evt_runtime_wake_ready",
          workspacePendingAttemptId: "attempt_evt_runtime_wake_ready",
        },
      ]);
  });

  it("requires exact runtime wake identity before waking an active invocation", async () => {
    const invocationReady = createDeferred();
    const releaseInvocation = createDeferred();
    let runtimeWakeCount = 0;
    vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockImplementation(
      async (_job, options) => {
        options?.onRuntimeWakeReady?.(() => {
          runtimeWakeCount += 1;
          return true;
        });
        invocationReady.resolve();
        await releaseInvocation.promise;
        return buildWorkspaceRunnerResult();
      },
    );

    const server = await startHostedContainerEntrypoint({ port: 0 });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const invocation = fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
      body: JSON.stringify(buildJobBody({
        wake: {
          event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
          eventId: "evt_runtime_wake_identity",
          occurredAt: "2026-03-26T12:00:00.000Z",
        },
      })),
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });

    await invocationReady.promise;

    const staleWakeRequests = [
      {
        attemptId: "attempt_stale",
        leaseGeneration: "1",
        userId: "u1",
      },
      {
        attemptId: "attempt_evt_runtime_wake_identity",
        leaseGeneration: "2",
        userId: "u1",
      },
      {
        attemptId: "attempt_evt_runtime_wake_identity",
        leaseGeneration: "1",
        userId: "u2",
      },
    ];
    const staleWakes: Response[] = [];
    for (const wakeRequest of staleWakeRequests) {
      staleWakes.push(await fetch(`http://127.0.0.1:${address.port}/internal/runtime-wake`, {
        body: JSON.stringify(wakeRequest),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      }));
    }
    const matchingWake = await fetch(`http://127.0.0.1:${address.port}/internal/runtime-wake`, {
      body: JSON.stringify({
        attemptId: "attempt_evt_runtime_wake_identity",
        leaseGeneration: "1",
        userId: "u1",
      }),
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });
    releaseInvocation.resolve();
    const invocationResponse = await invocation;

    for (const staleWake of staleWakes) {
      expect(staleWake.status).toBe(204);
      expect(staleWake.headers.get("x-runtime-wake-accepted")).toBe("0");
      expect(staleWake.headers.get("x-runtime-wake-identity-checked")).toBeNull();
      expect(staleWake.headers.get("x-runtime-wake-mismatch")).toBe("1");
    }
    expect(matchingWake.status).toBe(204);
    expect(matchingWake.headers.get("x-runtime-wake-accepted")).toBe("1");
    expect(matchingWake.headers.get("x-runtime-wake-identity-checked")).toBe("1");
    expect(matchingWake.headers.get("x-runtime-wake-mismatch")).toBeNull();
    expect(runtimeWakeCount).toBe(1);
    expect(invocationResponse.status).toBe(200);
  });

  it("does not mark runtime wakes accepted when the active invocation cannot consume them", async () => {
    const invocationReady = createDeferred();
    const releaseInvocation = createDeferred();
    let invocationCanReceiveWake = false;
    vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockImplementation(
      async (_job, options) => {
        options?.onRuntimeWakeReady?.(() => invocationCanReceiveWake);
        invocationReady.resolve();
        await releaseInvocation.promise;
        return buildWorkspaceRunnerResult();
      },
    );

    const server = await startHostedContainerEntrypoint({ port: 0 });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const invocation = fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
      body: JSON.stringify(buildJobBody({
        wake: {
          event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
          eventId: "evt_runtime_wake_disconnected",
          occurredAt: "2026-03-26T12:00:00.000Z",
        },
      })),
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });

    await invocationReady.promise;

    const rejectedWake = await fetch(`http://127.0.0.1:${address.port}/internal/runtime-wake`, {
      method: "POST",
    });
    invocationCanReceiveWake = true;
    const acceptedWake = await fetch(`http://127.0.0.1:${address.port}/internal/runtime-wake`, {
      method: "POST",
    });
    releaseInvocation.resolve();
    const invocationResponse = await invocation;

    expect(rejectedWake.status).toBe(204);
    expect(rejectedWake.headers.get("x-runtime-wake-accepted")).toBe("0");
    expect(acceptedWake.status).toBe(204);
    expect(acceptedWake.headers.get("x-runtime-wake-accepted")).toBe("1");
    expect(invocationResponse.status).toBe(200);
    expect(mocks.emitHostedExecutionStructuredLog.mock.calls
      .map(([input]) => input)
      .filter((input) =>
        input.message === "Hosted container entrypoint handled runtime wake request."
      )
      .map((input) => input.details)).toEqual([
        {
          activeHostedRunnerJobCount: 1,
          activeRuntimeWakePending: false,
          activeRuntimeWakePresent: true,
          runtimeWakeAccepted: false,
          runtimeWakeAbsent: false,
          runtimeWakeMismatch: false,
          runtimeWakePending: false,
          runtimeWakeReceivedAtEpochMs: expect.any(Number),
          runtimeWakeHandledAtEpochMs: expect.any(Number),
          workspaceAttemptId: "attempt_evt_runtime_wake_disconnected",
          workspacePendingAttemptId: "attempt_evt_runtime_wake_disconnected",
        },
        {
          activeHostedRunnerJobCount: 1,
          activeRuntimeWakePending: false,
          activeRuntimeWakePresent: true,
          runtimeWakeAccepted: true,
          runtimeWakeAbsent: false,
          runtimeWakeMismatch: false,
          runtimeWakePending: false,
          runtimeWakeReceivedAtEpochMs: expect.any(Number),
          runtimeWakeHandledAtEpochMs: expect.any(Number),
          workspaceAttemptId: "attempt_evt_runtime_wake_disconnected",
          workspacePendingAttemptId: "attempt_evt_runtime_wake_disconnected",
        },
      ]);
  });

  it("includes runner bundle metadata on the health endpoint when the manifest is present", async () => {
    const readFile = vi.fn(async (filePath: string) => {
      expect(filePath.endsWith(".murph-runner-bundle-manifest.json")).toBe(true);
      return JSON.stringify({
        buildSkipped: false,
        bundleFingerprint: "bundle-fingerprint",
        generatedAt: "2026-04-24T00:00:00.000Z",
        releaseSha: TEST_PUBLIC_RELEASE_SHA,
        schemaVersion: 3,
        sourceFingerprint: "source-fingerprint",
      });
    });
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        processApi: {
          readFile,
        },
      },
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await sendHostedContainerGetRequest({
      path: "/health",
      port: address.port,
    });

    expect(response).toMatchObject({ status: 200 });
    expect(response.json).toMatchObject({
      ok: true,
      runnerBundle: {
        buildSkipped: false,
        bundleFingerprint: "bundle-fingerprint",
        generatedAt: "2026-04-24T00:00:00.000Z",
        releaseSha: TEST_PUBLIC_RELEASE_SHA,
        schemaVersion: 3,
        sourceFingerprint: "source-fingerprint",
      },
      service: "cloudflare-hosted-runner-node",
    });

    const secondResponse = await sendHostedContainerGetRequest({
      path: "/health",
      port: address.port,
    });

    expect(secondResponse.status).toBe(200);
    expect(secondResponse.json).toMatchObject({
      ok: true,
      runnerBundle: {
        bundleFingerprint: "bundle-fingerprint",
        sourceFingerprint: "source-fingerprint",
      },
    });
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it.each(["", "?scope=readiness"])("runs deployment smoke and publishes its legacy health receipt for query=%s", async (query) => {
    const runCodexShellSmoke = vi.fn(async () => ({
      client: "codex-app-server" as const,
      cliSurfaceContractBytes: 37282,
      cliSurfaceHotPathProofCount: 5,
      healthCommonsCliGoalProofCount: 6,
      noteAddBytes: 128,
      stderrBytes: 0,
      vaultCliLlmsBytes: 4096,
      vaultCliPathBytes: 32,
      vaultShowBytes: 256,
    }));
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        runCodexShellSmoke,
      },
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await sendHostedContainerJsonRequest({
      body: "",
      path: "/internal/deploy-codex-shell-smoke" + query,
      port: address.port,
    });

    expect(response.status).toBe(200);
    expect(response.json).toEqual({
      codexShell: {
        client: "codex-app-server",
        cliSurfaceContractBytes: 37282,
        cliSurfaceHotPathProofCount: 5,
        healthCommonsCliGoalProofCount: 6,
        noteAddBytes: 128,
        stderrBytes: 0,
        vaultCliLlmsBytes: 4096,
        vaultCliPathBytes: 32,
        vaultShowBytes: 256,
      },
      ok: true,
    });
    expect(runCodexShellSmoke).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
    });
    const health = await sendHostedContainerGetRequest({ path: "/health", port: address.port });
    expect(health.json).toMatchObject({
      codexShellPreflightStatus: "ready",
      codexShellPreflightCompletedAtEpochMs: expect.any(Number),
    });
  });

  it.each([
    ["", false],
    ["?scope=readiness", false],
    ["", true],
  ] as const)("runs full deployment proof for query=%s with invalid environment=%s", async (query, invalidEnvironment) => {
    const smokeHomeParent = await mkdtemp(path.join("/var/tmp", "murph-standby-proof-"));
    vi.stubEnv("HOSTED_HOME", smokeHomeParent);
    vi.stubEnv("MURPH_HEALTH_COMMONS_PACKAGE_ROOT", "/app/node_modules/@murphai/health-commons");
    const methods: string[] = [];
    const commands: string[][] = [];
    const kill = vi.fn(() => true);
    mocks.spawn.mockImplementationOnce(() => {
      const stdout = new EventEmitter();
      return Object.assign(new EventEmitter(), {
        stdout,
        stderr: new EventEmitter(),
        kill,
        stdin: {
          end() {},
          write(line: string, callback?: (error?: Error) => void) {
            const request = JSON.parse(line) as {
              id?: number; method: string; params: { command?: string[] };
            };
            methods.push(request.method);
            const command = request.params.command;
            if (command) commands.push(command);
            // Every deployment request must continue into the CLI suite.
            // Stop at that boundary so this test never launches real commands.
            const result = command ? {
              exitCode: command[0] === "node" ? 0 : 1,
              stderr: "",
              stdout: JSON.stringify({
                vaultCliPathBytes: 24,
                providerCredentialPresent: invalidEnvironment,
                vaultRootInherited: true,
              }),
            } : {};
            callback?.();
            if (request.id !== undefined) queueMicrotask(() => {
              stdout.emit("data", JSON.stringify({ id: request.id, result }) + "\n");
            });
          },
        },
      });
    });
    try {
      const server = await startHostedContainerEntrypoint({ port: 0 });
      servers.push(server);
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP listener");
      const response = await sendHostedContainerJsonRequest({
        body: "", port: address.port,
        path: "/internal/deploy-codex-shell-smoke" + query,
      });
      expect(response.status).toBe(500);
      expect(commands.map((command) => command[0])).toEqual(
        invalidEnvironment ? ["node"] : ["node", "vault-cli"],
      );
      expect(methods).toEqual([
        "initialize", "initialized", "command/exec",
        ...(invalidEnvironment ? [] : ["command/exec"]),
      ]);
      expect(kill).toHaveBeenCalledOnce();
      const health = await sendHostedContainerGetRequest({ path: "/health", port: address.port });
      expect(health.json).toMatchObject({
        codexShellPreflightStatus: "failed",
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(smokeHomeParent, { force: true, recursive: true });
    }
  });

  it("surfaces content-free Codex shell smoke failure diagnostics", async () => {
    const runCodexShellSmoke = vi.fn(async () => {
      throw new Error(
        "Hosted Codex shell smoke assistant CLI surface contract was missing hot-path schemas. proofCount=1",
      );
    });
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        runCodexShellSmoke,
      },
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await sendHostedContainerJsonRequest({
      body: "",
      path: "/internal/deploy-codex-shell-smoke",
      port: address.port,
    });

    expect(response.status).toBe(500);
    expect(response.json).toEqual({
      error: "Hosted Codex shell smoke failed.",
      ok: false,
      smokeErrorMessage:
        "Hosted Codex shell smoke assistant CLI surface contract was missing hot-path schemas. proofCount=1",
    });
  });

  it("configures native web admission with the image catalog for each model", () => {
    const catalog = "/synthetic/catalog.json";
    vi.stubEnv("MURPH_HOSTED_CODEX_MODEL_CATALOG_JSON", catalog);
    try {
      for (const [model, file] of [["gpt-6.2-sol", catalog], ["gpt-6.2-astra", catalog + ".astra"]] as const) {
        const config = buildHostedContainerCodexShellSmokeConfig(model, "default");
        expect(config).toContain(`model_catalog_json = "${file}"`);
        expect(config).toContain('web_search = "live"');
        expect(config).toContain("standalone_web_search = true");
        expect(config).toContain("supports_standalone_web_search = true");
        expect(config).not.toContain("service_tier =");
        expect(buildHostedContainerCodexShellSmokeConfig(model, "priority")).toContain('service_tier = "priority"');
      }
      for (const model of ["gpt-6.1-sol", "gpt-6.1-terra"]) {
        const config = buildHostedContainerCodexShellSmokeConfig(model, "flex");
        expect(config).toContain(`model_catalog_json = "${catalog}.flex"`);
        expect(config).toContain('service_tier = "flex"');
      }
      vi.stubEnv("MURPH_HOSTED_CODEX_MODEL_CATALOG_JSON", "");
      expect(() => buildHostedContainerCodexShellSmokeConfig("gpt-6.2-sol", "default")).toThrow(/catalog/u);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([undefined, "gpt-6.2-sol", "gpt-6.2-astra", "unconfigured"])("dispatches only admitted smoke models to Codex (%s)", async selected => {
    const model = selected ?? DEPLOY_LIVE_MODEL_TURN_SMOKE_MODEL;
    const runLiveModelTurnSmoke = vi.fn(async () => ({
      durationMs: 1_234,
      model,
      stdoutBytes: 2_048,
    }));
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        runLiveModelTurnSmoke,
      },
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await sendHostedContainerJsonRequest({
      body: "",
      headers: selected ? { "x-murph-smoke-model": selected } : {},
      path: "/internal/deploy-live-model-turn-smoke",
      port: address.port,
    });

    if (selected === "unconfigured") {
      expect(response.status).toBe(400);
      expect(runLiveModelTurnSmoke).not.toHaveBeenCalled();
      return;
    }
    expect(response.status).toBe(200);
    expect(response.json).toEqual({
      liveModelTurn: {
        durationMs: 1_234,
        model,
        stdoutBytes: 2_048,
      },
      ok: true,
    });
    expect(runLiveModelTurnSmoke).toHaveBeenCalledWith({
      model,
      signal: expect.any(AbortSignal),
    });
  });

  it("passes the managed-container live model turn smoke prompt through codex exec stdin", async () => {
    const smokeHomeParent = await mkdtemp(path.join(
      path.sep,
      "var",
      "tmp",
      "murph-codex-smoke-home-",
    ));
    const previousHostedHome = process.env.HOSTED_HOME;
    let codexConfigToml = "";
    const stdinChunks: string[] = [];
    process.env.HOSTED_HOME = smokeHomeParent;
    mocks.spawn.mockImplementationOnce((_command, _args, options) => {
      const codexHome = options?.env?.CODEX_HOME;
      if (!codexHome) {
        throw new Error("Expected deploy live-turn smoke to pass CODEX_HOME.");
      }
      codexConfigToml = readFileSync(path.join(codexHome, "config.toml"), "utf8");
      const stdout = new EventEmitter();
      const stderr = new EventEmitter();
      const process = new EventEmitter();
      const spawnedProcess = Object.assign(process, {
        kill: vi.fn(() => true),
        stderr,
        stdin: {
          end: vi.fn((chunk?: string | Uint8Array) => {
            if (typeof chunk === "string") {
              stdinChunks.push(chunk);
            } else if (chunk instanceof Uint8Array) {
              stdinChunks.push(Buffer.from(chunk).toString("utf8"));
            }
            queueMicrotask(() => {
              stdout.emit("data", `${JSON.stringify({
                item: {
                  text: DEPLOY_LIVE_MODEL_TURN_SMOKE_EXPECTED_OUTPUT,
                  type: "agent_message",
                },
                type: "item.completed",
              })}\n`);
              spawnedProcess.emit("close", 0, null);
            });
          }),
        },
        stdout,
      });
      return spawnedProcess;
    });

    try {
      const server = await startHostedContainerEntrypoint({ port: 0 });
      servers.push(server);
      const address = server.address();

      if (!address || typeof address === "string") {
        throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
      }

      const response = await sendHostedContainerJsonRequest({
        body: "",
        path: "/internal/deploy-live-model-turn-smoke",
        port: address.port,
      });

      expect(response.status).toBe(200);
      expect(response.json).toMatchObject({
        liveModelTurn: {
          model: DEPLOY_LIVE_MODEL_TURN_SMOKE_MODEL,
        },
        ok: true,
      });
      expect(stdinChunks).toEqual([DEPLOY_LIVE_MODEL_TURN_SMOKE_PROMPT]);
      expect(mocks.spawn).toHaveBeenCalledTimes(1);
      const spawnCall = mocks.spawn.mock.calls.at(0);
      expect(spawnCall).toBeDefined();
      if (!spawnCall) {
        throw new Error("Expected codex exec spawn call.");
      }
      expect(spawnCall[0]).toBe("codex");
      expect(spawnCall[1]).toEqual([
        "exec",
        "--json",
        "--skip-git-repo-check",
        "-",
      ]);
      expect(spawnCall[2]).toEqual(expect.objectContaining({
        cwd: expect.stringMatching(/vault$/u),
        stdio: ["pipe", "pipe", "pipe"],
      }));
      expect(codexConfigToml).toContain('model_provider = "hosted-shell-smoke"');
      expect(codexConfigToml).toContain('env_key = "OPENAI_API_KEY"');
      expect(codexConfigToml).toContain('wire_api = "responses"');
      expect(codexConfigToml).toContain("requires_openai_auth = false");
      expect(codexConfigToml).toContain("supports_websockets = false");
      expect(codexConfigToml).toContain("request_max_retries = 0");
      expect(codexConfigToml).toContain("stream_max_retries = 0");
      expect(codexConfigToml).toContain("multi_agent_v2 = true");
      expectCodexConfigDisablesLoginShellAtTopLevel(codexConfigToml);
    } finally {
      if (previousHostedHome === undefined) {
        delete process.env.HOSTED_HOME;
      } else {
        process.env.HOSTED_HOME = previousHostedHome;
      }
      await rm(smokeHomeParent, {
        force: true,
        recursive: true,
      });
    }
  });

  it("extracts redacted JSONL stdout diagnostics when live model turn smoke exits nonzero", async () => {
    const smokeHomeParent = await mkdtemp(path.join(
      path.sep,
      "var",
      "tmp",
      "murph-codex-smoke-home-",
    ));
    const previousHostedHome = process.env.HOSTED_HOME;
    const stdinChunks: string[] = [];
    process.env.HOSTED_HOME = smokeHomeParent;
    mocks.spawn.mockImplementationOnce(() => {
      const stdout = new EventEmitter();
      const stderr = new EventEmitter();
      const process = new EventEmitter();
      const spawnedProcess = Object.assign(process, {
        kill: vi.fn(() => true),
        stderr,
        stdin: {
          end: vi.fn((chunk?: string | Uint8Array) => {
            if (typeof chunk === "string") {
              stdinChunks.push(chunk);
            } else if (chunk instanceof Uint8Array) {
              stdinChunks.push(Buffer.from(chunk).toString("utf8"));
            }
            queueMicrotask(() => {
              stdout.emit("data", "plain text should be ignored\n");
              stdout.emit("data", `${JSON.stringify({
                error: {
                  message:
                    `unsupported hosted search api_key=<VALUE> sk-proj-${"a".repeat(24)} échoué`,
                },
                type: "error",
              })}\n`);
              stdout.emit("data", `${JSON.stringify({
                message:
                  `fallback message id_token=<VALUE> eyJ${"b".repeat(12)}.${"c".repeat(12)}.${"d".repeat(12)}`,
                type: "error",
              })}\n`);
              stderr.emit("data", "short stderr clue\n");
              spawnedProcess.emit("close", 1, null);
            });
          }),
        },
        stdout,
      });
      return spawnedProcess;
    });

    try {
      const server = await startHostedContainerEntrypoint({ port: 0 });
      servers.push(server);
      const address = server.address();

      if (!address || typeof address === "string") {
        throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
      }

      const response = await sendHostedContainerJsonRequest({
        body: "",
        path: "/internal/deploy-live-model-turn-smoke",
        port: address.port,
      });

      expect(response.status).toBe(500);
      expect(response.json).toMatchObject({
        error: "Hosted live model turn smoke failed.",
        ok: false,
      });
      const smokeErrorMessage = (response.json as { smokeErrorMessage?: unknown }).smokeErrorMessage;
      expect(typeof smokeErrorMessage).toBe("string");
      expect(smokeErrorMessage).toContain("stdoutExcerpt");
      expect(smokeErrorMessage).toContain("unsupported hosted search");
      expect(smokeErrorMessage).toContain("fallback message");
      expect(smokeErrorMessage).toContain("api_key=<REDACTED>");
      expect(smokeErrorMessage).toContain("id_token=<REDACTED>");
      expect(smokeErrorMessage).toContain("short stderr clue");
      expect(smokeErrorMessage).not.toContain("<VALUE>");
      expect(smokeErrorMessage).not.toContain("sk-proj-");
      expect(smokeErrorMessage).not.toContain("eyJ");
      expect(smokeErrorMessage).not.toContain("échoué");
      expect(smokeErrorMessage).not.toContain("plain text should be ignored");
      expect((smokeErrorMessage as string).length).toBeLessThanOrEqual(512);
      expect(stdinChunks).toEqual([DEPLOY_LIVE_MODEL_TURN_SMOKE_PROMPT]);
    } finally {
      if (previousHostedHome === undefined) {
        delete process.env.HOSTED_HOME;
      } else {
        process.env.HOSTED_HOME = previousHostedHome;
      }
      await rm(smokeHomeParent, {
        force: true,
        recursive: true,
      });
    }
  });

  it("keeps deploy-smoke Codex home outside the system temporary directory", () => {
    const hostedHome = path.join(path.sep, "home", "runner", ".murph");
    const runnerHome = path.join(path.sep, "home", "runner");

    expect(resolveHostedContainerCodexSmokeHomeRoot({
      HOME: path.join(tmpdir(), "hosted-codex-shell-smoke-home"),
      HOSTED_HOME: hostedHome,
    })).toBe(path.join(hostedHome, ".codex-deploy-smoke"));
    expect(resolveHostedContainerCodexSmokeHomeRoot({
      HOME: runnerHome,
    })).toBe(path.join(runnerHome, ".codex-deploy-smoke"));
  });

  it("rejects deploy-smoke Codex home parents under the system temporary directory", () => {
    expect(() => resolveHostedContainerCodexSmokeHomeRoot({
      HOME: path.join(tmpdir(), "hosted-codex-shell-smoke-home"),
      HOSTED_HOME: "relative-hosted-home",
    })).toThrow(
      "Hosted Codex shell smoke CODEX_HOME parent must not be under the system temporary directory.",
    );
  });

  it("uses only the image-owned Health Commons package root for managed smoke", () => {
    expect(resolveHostedContainerHealthCommonsPackageRoot({
      MURPH_HEALTH_COMMONS_PACKAGE_ROOT:
        " /app/node_modules/@murphai/health-commons ",
    })).toBe("/app/node_modules/@murphai/health-commons");
    expect(() => resolveHostedContainerHealthCommonsPackageRoot({
      MURPH_HEALTH_COMMONS_PACKAGE_ROOT: "relative/health-commons",
    })).toThrow(
      "Hosted Codex shell smoke requires the image Health Commons package root.",
    );
    expect(() => resolveHostedContainerHealthCommonsPackageRoot({})).toThrow(
      "Hosted Codex shell smoke requires the image Health Commons package root.",
    );
    expect(buildHostedContainerCodexShellSmokeConfig("gpt-test")).toContain(
      'include_only = ["PATH", "VAULT", "HOME", "CODEX_HOME", "TMPDIR", "MURPH_HEALTH_COMMONS_PACKAGE_ROOT"]',
    );
  });

  it("surfaces capped ASCII-only live model turn smoke failure diagnostics", async () => {
    const runLiveModelTurnSmoke = vi.fn(async () => {
      throw new Error(
        `Hosted live model turn smoke codex exec exited with 1. stdoutExcerpt="unsupported tool ${"y".repeat(600)}" stderrExcerpt="quota éxhausted ${"x".repeat(600)}"`,
      );
    });
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        runLiveModelTurnSmoke,
      },
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await sendHostedContainerJsonRequest({
      body: "",
      path: "/internal/deploy-live-model-turn-smoke",
      port: address.port,
    });

    expect(response.status).toBe(500);
    expect(response.json).toMatchObject({
      error: "Hosted live model turn smoke failed.",
      ok: false,
    });
    const smokeErrorMessage = (response.json as { smokeErrorMessage?: unknown }).smokeErrorMessage;
    expect(typeof smokeErrorMessage).toBe("string");
    expect(smokeErrorMessage).toContain("codex exec exited with 1");
    expect(smokeErrorMessage).toContain("stdoutExcerpt");
    expect(smokeErrorMessage).not.toContain("é");
    expect((smokeErrorMessage as string).length).toBeLessThanOrEqual(512);
  });

  it.each([4096, "4096", [4096], true])("runs the managed-container direct R2 presigned PUT smoke with byteLength %j", async (byteLength) => {
    const runDirectR2PresignedPutSmoke = vi.fn(async () => ({
      byteLength: Number(byteLength),
      durationMs: 12,
      ok: true,
      payloadSha256: "a".repeat(64),
      responseBodyBytes: 2,
      status: 200,
    }));
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        runDirectR2PresignedPutSmoke,
      },
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await sendHostedContainerJsonRequest({
      body: JSON.stringify({
        byteLength,
        presignedPutUrl:
          "https://example-account.r2.cloudflarestorage.com/test-bucket/snapshot.enc?X-Amz-Signature=test",
      }),
      path: "/internal/direct-r2-presigned-put-smoke",
      port: address.port,
    });

    expect(response.status).toBe(200);
    expect(response.json).toEqual({
      directR2PresignedPut: {
        byteLength: Number(byteLength),
        durationMs: 12,
        ok: true,
        payloadSha256: "a".repeat(64),
        responseBodyBytes: 2,
        status: 200,
      },
      ok: true,
    });
    expect(runDirectR2PresignedPutSmoke).toHaveBeenCalledWith({
      byteLength: Number(byteLength),
      presignedPutUrl:
        "https://example-account.r2.cloudflarestorage.com/test-bucket/snapshot.enc?X-Amz-Signature=test",
      signal: expect.any(AbortSignal),
    });
  });

  it.each([
    ["invalid URL", { presignedPutUrl: "not-a-url" }],
    ["unsupported URL protocol", { presignedPutUrl: "ftp://example.test/object" }],
    ["object byte length", { byteLength: { valueOf: 1, toString: 1 } }],
    ["null byte length", { byteLength: null }],
    ["non-numeric byte length", { byteLength: "invalid" }],
    ["zero byte length", { byteLength: 0 }],
    ["fractional byte length", { byteLength: 1.5 }],
    ["excessive byte length", { byteLength: Number.MAX_SAFE_INTEGER }],
    ["oversized CA certificate", { tlsCaCertificatePem: "x".repeat(8193) }],
  ])("rejects direct R2 smoke %s before network work", async (_label, fields) => {
    const runDirectR2PresignedPutSmoke = vi.fn();
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: { runDirectR2PresignedPutSmoke },
    });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await sendHostedContainerJsonRequest({
      body: JSON.stringify({ presignedPutUrl: "https://example.test/object", ...fields }),
      path: "/internal/direct-r2-presigned-put-smoke",
      port: address.port,
    });

    expect(response.status).toBe(400);
    expect(response.json).toMatchObject({
      code: _label === "invalid URL" || _label === "object byte length" ? "type_error" : "runtime_error",
      error: "Invalid request.",
      errorName: _label === "invalid URL" || _label === "object byte length" ? "TypeError" : "ContractValidationError",
    });
    expect(runDirectR2PresignedPutSmoke).not.toHaveBeenCalled();
    expect(mocks.emitHostedExecutionStructuredLog).toHaveBeenCalledWith(expect.objectContaining({
      level: "warn",
      message: "Hosted container entrypoint rejected the direct R2 presigned PUT smoke request body.",
    }));
  });

  it("rejects the removed legacy internal run alias", async () => {
    const server = await startHostedContainerEntrypoint({
      port: 0,
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/__internal/run`, {
      body: JSON.stringify(buildJobBody({
        wake: {
          event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
          eventId: "evt_removed_alias",
          occurredAt: "2026-03-26T12:00:00.000Z",
        },
      })),
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("Not found");
  });

  it("does not expose the removed browser-vault refresh side path", async () => {
    const runWorkspaceInvocation = vi.fn().mockResolvedValue(buildWorkspaceRunnerResult());
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        prepareWorkspaceRestore: createTestHostedWorkspaceRestorePreparer(),
        runWorkspaceInvocation,
      },
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/internal/browser-vault-refresh`, {
      body: "{]",
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("Not found");
    expect(runWorkspaceInvocation).not.toHaveBeenCalled();
  });

  it("does not expose the removed warm-shell health side route", async () => {
    const server = await startHostedContainerEntrypoint({
      port: 0,
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/internal/control-health`);
    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("Not found");
  });

  it("logs a structured listen failure when the container cannot start", async () => {
    await expect(startHostedContainerEntrypoint({
      port: -1,
    })).rejects.toThrow();

    expect(mocks.emitHostedExecutionStructuredLog).toHaveBeenCalledWith(
      expect.objectContaining({
        component: "container",
        details: expect.objectContaining({
          port: -1,
        }),
        level: "error",
        message: "Hosted container entrypoint failed to start listening.",
        phase: "failed",
      }),
    );
  });

  it.each([
    "/internal/workspace-invocation",
    "/internal/runtime-wake",
    "/internal/workspace-invocation/abort",
    "/internal/direct-r2-presigned-put-smoke",
  ])("returns a stable invalid JSON error for malformed requests to %s", async (requestPath) => {
    const server = await startHostedContainerEntrypoint({
      port: 0,
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}${requestPath}`, {
      body: "{]",
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      code: "syntax_error",
      details: {
        errorDetail: expect.stringContaining("Expected property name or '}'"),
      },
      error: "Invalid JSON.",
      errorName: "SyntaxError",
    });
    expect(mocks.emitHostedExecutionStructuredLog).toHaveBeenCalledWith(expect.objectContaining({
      level: "warn",
      message: expect.stringContaining("rejected"),
    }));
  });

  it("rejects oversized invocation requests before parsing JSON", async () => {
    const runnerSpy = vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockResolvedValue(
      buildWorkspaceRunnerResult(),
    );
    const server = await startHostedContainerEntrypoint({
      port: 0,
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await sendHostedContainerDeclaredLengthRequest({
      contentLength: hostedContainerRunRequestBodyLimitBytes + 1,
      path: "/internal/workspace-invocation",
      port: address.port,
    });

    expect(response.status).toBe(413);
    expect(response.json).toEqual({
      code: "request_body_too_large",
      error: "Request body too large.",
    });
    expect(runnerSpy).not.toHaveBeenCalled();
  });

  it("rejects oversized invocation requests while receiving the body", async () => {
    const runnerSpy = vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockResolvedValue(
      buildWorkspaceRunnerResult(),
    );
    const server = await startHostedContainerEntrypoint({
      port: 0,
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await sendHostedContainerChunkedRequest({
      chunks: [
        " ".repeat(hostedContainerRunRequestBodyLimitBytes),
        " ",
      ],
      path: "/internal/workspace-invocation",
      port: address.port,
    });

    expect(response.status).toBe(413);
    expect(response.json).toEqual({
      code: "request_body_too_large",
      error: "Request body too large.",
    });
    expect(runnerSpy).not.toHaveBeenCalled();
  });

  it("decodes invocation requests without bearer-token auth", async () => {
    const server = await startHostedContainerEntrypoint({
      port: 0,
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
      body: "{]",
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      code: "syntax_error",
      error: "Invalid JSON.",
    });
  });

  it("uses the narrow runner parser before direct invocation", async () => {
    const requestBody = buildJobBody({
      wake: {
        event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u_loader_split" },
        eventId: "evt_loader_split",
        occurredAt: "2026-04-21T12:00:00.000Z",
      },
    });
    const actualContractsModule =
      await vi.importActual<typeof import("@murphai/assistant-runtime/hosted-runtime-contracts")>(
        "@murphai/assistant-runtime/hosted-runtime-contracts",
      );
    const parsedJob =
      actualContractsModule.parseHostedAssistantWorkspaceRuntimeJobInput(requestBody.job);
    const parseHostedAssistantWorkspaceRuntimeJobInput = vi.fn(() => parsedJob);
    const parseRunnerJobInput = vi.fn((value: unknown) =>
      parseHostedExecutionRunnerJobInput(value, {
        parseWorkspaceJobInput: parseHostedAssistantWorkspaceRuntimeJobInput,
      })
    );
    const runWorkspaceInvocation = vi.fn().mockResolvedValue(buildWorkspaceRunnerResult());

    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        parseRunnerJobInput,
        prepareWorkspaceRestore: createTestHostedWorkspaceRestorePreparer(),
        processApi: {
          async readFile() {
            return JSON.stringify({
              releaseSha: TEST_PUBLIC_RELEASE_SHA,
            });
          },
        },
        runWorkspaceInvocation,
      },
    });
    servers.push(server);

    expect(runWorkspaceInvocation).not.toHaveBeenCalled();
    expect(parseRunnerJobInput).not.toHaveBeenCalled();

    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
      body: JSON.stringify(requestBody),
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });

    expect(response.status).toBe(200);
    expect(parseRunnerJobInput).toHaveBeenCalledTimes(1);
    expect(runWorkspaceInvocation).toHaveBeenCalledTimes(1);
    expect(parseHostedAssistantWorkspaceRuntimeJobInput).toHaveBeenCalledWith(requestBody.job);
    expect(runWorkspaceInvocation).toHaveBeenCalledWith(
      {
        ...parsedJob,
        kind: "workspace-invocation",
      },
      expect.objectContaining({
        releaseSha: TEST_PUBLIC_RELEASE_SHA,
        supervisorEnv: expect.any(Object),
      }),
    );
  });

  it("parses workspace-invocation requests through the workspace contract before direct invocation", async () => {
    const baseRequestBody = buildWorkspaceJobBody();
    const requestBody = {
      ...baseRequestBody,
      job: {
        ...baseRequestBody.job,
        diagnostics: {
          workspaceSnapshotPathHashSecret: TEST_SNAPSHOT_PATH_HASH_SECRET,
        },
      },
    };
    const actualContractsModule =
      await vi.importActual<typeof import("@murphai/assistant-runtime/hosted-runtime-contracts")>(
        "@murphai/assistant-runtime/hosted-runtime-contracts",
      );
    const parsedJob =
      actualContractsModule.parseHostedAssistantWorkspaceRuntimeJobInput(requestBody.job);
    const parseHostedAssistantWorkspaceRuntimeJobInput = vi.fn(() => parsedJob);
    const parseRunnerJobInput = vi.fn((value: unknown) =>
      parseHostedExecutionRunnerJobInput(value, {
        parseWorkspaceJobInput: parseHostedAssistantWorkspaceRuntimeJobInput,
      })
    );
    const runWorkspaceInvocation = vi.fn().mockResolvedValue(buildWorkspaceRunnerResult());
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        parseRunnerJobInput,
        prepareWorkspaceRestore: createTestHostedWorkspaceRestorePreparer(),
        runWorkspaceInvocation,
      },
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
      body: JSON.stringify(requestBody),
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });

    expect(response.status).toBe(200);
    expect(parseHostedAssistantWorkspaceRuntimeJobInput).toHaveBeenCalledWith(requestBody.job);
    expect(runWorkspaceInvocation).toHaveBeenCalledWith(
      {
        diagnostics: {
          workspaceSnapshotPathHashSecret: TEST_SNAPSHOT_PATH_HASH_SECRET,
        },
        ...parsedJob,
        kind: "workspace-invocation",
      },
      expect.objectContaining({
        supervisorEnv: expect.any(Object),
      }),
    );
  });

  it.each([
    {
      case: "Linux /proc/self/status",
      expected: { processRssAnonBytes: 300 * 1024, processRssFileBytes: 40 * 1024 },
      procStatus: "Name:\tnode\nVmRSS:\t     340 kB\nRssAnon:\t     300 kB\nRssFile:\t      40 kB\nRssShmem:\t       0 kB\n",
    },
    {
      case: "unreadable /proc/self/status",
      expected: { processRssAnonBytes: null, processRssFileBytes: null },
      procStatus: null,
    },
  ])("splits V8, external, and native memory on active job diagnostics ($case)", async ({ expected, procStatus }) => {
    const attemptId = procStatus ? "attempt-memory-diag-linux" : "attempt-memory-diag-missing";
    const memoryUsageSpy = vi.spyOn(process, "memoryUsage").mockReturnValue({
      arrayBuffers: 5,
      external: 4,
      heapTotal: 3,
      heapUsed: 2,
      rss: 1,
    });
    try {
      const files = new Map([
        ["/proc/self/status", procStatus],
        ["/sys/fs/cgroup/memory.current", "4096\n"],
        ["/sys/fs/cgroup/memory.max", "max\n"],
      ]);
      const server = await startHostedContainerEntrypoint({
        port: 0,
        runtime: {
          prepareWorkspaceRestore: createTestHostedWorkspaceRestorePreparer(),
          processApi: {
            async readFile(filePath) {
              const contents = files.get(filePath);
              if (typeof contents !== "string") {
                throw Object.assign(new Error("missing"), { code: "ENOENT" });
              }
              return contents;
            },
          },
          runWorkspaceInvocation: vi.fn().mockResolvedValue(buildWorkspaceRunnerResult()),
        },
      });
      servers.push(server);
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
      }

      const response = await sendHostedContainerJsonRequest({
        body: JSON.stringify(buildWorkspaceJobBody({ attemptId })),
        path: "/internal/workspace-invocation",
        port: address.port,
      });

      expect(response.status).toBe(200);
      const readDiagnostics = () => mocks.emitHostedExecutionStructuredLog.mock.calls
        .map(([input]) => input.details)
        .filter((details) =>
          details?.lifecycleStage === "entrypoint-active-job-diagnostic"
          && details?.workspaceAttemptId === attemptId);
      await vi.waitFor(() => {
        expect(readDiagnostics().map((details) => details?.stage)).toEqual([
          "active-job-started",
          "active-job-finished",
        ]);
      });
      for (const details of readDiagnostics()) {
        expect(details).toMatchObject({
          cgroupMemoryCurrentBytes: 4096,
          cgroupMemoryMaxBytes: null,
          processArrayBuffersBytes: 5,
          processExternalBytes: 4,
          processHeapTotalBytes: 3,
          processHeapUsedBytes: 2,
          processRssBytes: 1,
          v8HeapSizeLimitBytes: getHeapStatistics().heap_size_limit,
          ...expected,
        });
      }
    } finally {
      memoryUsageSpy.mockRestore();
    }
  });

  it("rejects malformed workspace snapshot diagnostics keys before direct invocation", async () => {
    const runHostedWorkspaceInvocation = vi
      .spyOn(hostedInvocation, "runHostedWorkspaceInvocation")
      .mockResolvedValue(buildWorkspaceRunnerResult());

    try {
      const baseRequestBody = buildWorkspaceJobBody();
      const server = await startHostedContainerEntrypoint({
        port: 0,
      });
      servers.push(server);
      const address = server.address();

      if (!address || typeof address === "string") {
        throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
      }

      const response = await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
        body: JSON.stringify({
          ...baseRequestBody,
          job: {
            ...baseRequestBody.job,
            diagnostics: {
              workspaceSnapshotPathHashSecret: "diagnostic-secret",
            },
          },
        }),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        code: "runtime_error",
        details: {
          errorDetail: expect.stringContaining(
            "workspaceSnapshotPathHashSecret must be a 64-character lowercase hexadecimal derived diagnostics key",
          ),
        },
        error: "Invalid request.",
        errorName: "ContractValidationError",
      });
      expect(runHostedWorkspaceInvocation).not.toHaveBeenCalled();
    } finally {
      runHostedWorkspaceInvocation.mockRestore();
    }
  });

  it("rejects stale architecture-version requests before direct invocation", async () => {
    const runHostedWorkspaceInvocation = vi
      .spyOn(hostedInvocation, "runHostedWorkspaceInvocation")
      .mockResolvedValue(buildWorkspaceRunnerResult());

    try {
      const server = await startHostedContainerEntrypoint({
        port: 0,
      });
      servers.push(server);
      const address = server.address();

      if (!address || typeof address === "string") {
        throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
      }

      const requestBody = {
        ...buildJobBody({
          wake: {
            event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
            eventId: "evt_runtime_architecture_mismatch",
            occurredAt: "2026-03-26T12:00:00.000Z",
          },
        }),
        hostedRuntimeArchitectureVersion: "legacy-child-v0",
      };
      const response = await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
        body: JSON.stringify(requestBody),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        actualVersion: "legacy-child-v0",
        code: "runtime_architecture_mismatch",
        error: "Hosted runtime architecture mismatch.",
        expectedVersion: HOSTED_RUNTIME_ARCHITECTURE_VERSION,
      });
      expect(runHostedWorkspaceInvocation).not.toHaveBeenCalled();
    } finally {
      runHostedWorkspaceInvocation.mockRestore();
    }
  });

  it("keeps startup health independent from direct invocation loading", async () => {
    const runWorkspaceInvocation = vi.fn().mockResolvedValue(buildWorkspaceRunnerResult());

    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        prepareWorkspaceRestore: createTestHostedWorkspaceRestorePreparer(),
        runWorkspaceInvocation,
      },
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await sendHostedContainerGetRequest({
      path: "/health",
      port: address.port,
    });

    expect(runWorkspaceInvocation).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({
      ok: true,
      service: "cloudflare-hosted-runner-node",
    });
  });

  it("forwards the hosted runner job, abort signal, and frozen supervisor env into direct invocation", async () => {
    const runnerSpy = vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockResolvedValue(
      buildWorkspaceRunnerResult(),
    );

    try {
      const server = await startHostedContainerEntrypoint({
        port: 0,
      });
      servers.push(server);
      const address = server.address();

      if (!address || typeof address === "string") {
        throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
      }

      const response = await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
        body: JSON.stringify(buildJobBody({
          wake: {
            event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
            eventId: "evt_direct_proxy_token_only",
            occurredAt: "2026-03-26T12:00:00.000Z",
          },
        })),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });

      expect(response.status).toBe(200);
      expect(runnerSpy).toHaveBeenCalledTimes(1);
      const options = runnerSpy.mock.calls[0]?.[1];
      expect(options?.onRuntimeWakeReady).toEqual(expect.any(Function));
      expect(options?.runnerJobAcceptedAt).toEqual(expect.any(String));
      expect(options?.signal).toEqual(expect.any(AbortSignal));
      expect(options?.supervisorEnv).toBeDefined();
      expect(Object.isFrozen(options?.supervisorEnv)).toBe(true);
    } finally {
      runnerSpy.mockRestore();
    }
  });

  it("attaches a numeric nodeStartupMs to the first (cold) invocation only and null thereafter", async () => {
    const runnerSpy = vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockResolvedValue(
      buildWorkspaceRunnerResult(),
    );

    try {
      const server = await startHostedContainerEntrypoint({
        port: 0,
      });
      servers.push(server);
      const address = server.address();

      if (!address || typeof address === "string") {
        throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
      }

      const sendInvocation = async (eventId: string) =>
        await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
          body: JSON.stringify(buildJobBody({
            wake: {
              event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
              eventId,
              occurredAt: "2026-03-26T12:00:00.000Z",
            },
          })),
          headers: {
            "content-type": "application/json; charset=utf-8",
          },
          method: "POST",
        });

      const first = await sendInvocation("evt_cold_node_startup_1");
      expect(first.status).toBe(200);
      const second = await sendInvocation("evt_warm_node_startup_2");
      expect(second.status).toBe(200);

      expect(runnerSpy).toHaveBeenCalledTimes(2);

      // The first (cold) invocation observes the node-startup span captured in the
      // server.listen callback: a non-negative finite number.
      const coldOptions = runnerSpy.mock.calls[0]?.[1];
      expect(typeof coldOptions?.nodeStartupMs).toBe("number");
      expect(Number.isFinite(coldOptions?.nodeStartupMs as number)).toBe(true);
      expect(coldOptions?.nodeStartupMs as number).toBeGreaterThanOrEqual(0);

      // A warm process predates its message, so its startup is not attributable to
      // that turn: the pending cold value is consumed once and reset to null.
      const warmOptions = runnerSpy.mock.calls[1]?.[1];
      expect(warmOptions?.nodeStartupMs ?? null).toBeNull();
    } finally {
      runnerSpy.mockRestore();
    }
  });

  it("parses x-dispatch-* headers into options.dispatch and drops invalid values", async () => {
    const runnerSpy = vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockResolvedValue(
      buildWorkspaceRunnerResult(),
    );

    try {
      const server = await startHostedContainerEntrypoint({
        port: 0,
      });
      servers.push(server);
      const address = server.address();

      if (!address || typeof address === "string") {
        throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
      }

      const sendInvocation = async (eventId: string, dispatchHeaders: Record<string, string>) =>
        await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
          body: JSON.stringify(buildJobBody({
            wake: {
              event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
              eventId,
              occurredAt: "2026-03-26T12:00:00.000Z",
            },
          })),
          headers: {
            "content-type": "application/json; charset=utf-8",
            ...dispatchHeaders,
          },
          method: "POST",
        });

      // Both stamps valid: parsed into options.dispatch as epoch-ms integers.
      const both = await sendInvocation("evt_dispatch_headers_valid", {
        "x-dispatch-container-ensure-ready-started-at-ms": "1777000000050",
        "x-dispatch-invoke-received-at-ms": "1777000000000",
      });
      expect(both.status).toBe(200);

      // Invalid stamps are diagnostics-only and must be dropped per value: the
      // non-numeric stamp disappears while the valid one survives, and the job
      // itself is never failed by a bad header.
      const partial = await sendInvocation("evt_dispatch_headers_partial", {
        "x-dispatch-container-ensure-ready-started-at-ms": "1777000000050",
        "x-dispatch-invoke-received-at-ms": "not-a-number",
      });
      expect(partial.status).toBe(200);

      // All invalid (non-numeric, negative): no dispatch object at all.
      const invalid = await sendInvocation("evt_dispatch_headers_invalid", {
        "x-dispatch-container-ensure-ready-started-at-ms": "-5",
        "x-dispatch-invoke-received-at-ms": "soon",
      });
      expect(invalid.status).toBe(200);

      // Absent headers: no dispatch object either.
      const absent = await sendInvocation("evt_dispatch_headers_absent", {});
      expect(absent.status).toBe(200);

      expect(runnerSpy).toHaveBeenCalledTimes(4);
      expect(runnerSpy.mock.calls[0]?.[1]?.dispatch).toEqual({
        containerEnsureReadyStartedAtEpochMs: 1_777_000_000_050,
        invokeReceivedAtEpochMs: 1_777_000_000_000,
      });
      expect(runnerSpy.mock.calls[1]?.[1]?.dispatch).toEqual({
        containerEnsureReadyStartedAtEpochMs: 1_777_000_000_050,
      });
      expect(runnerSpy.mock.calls[2]?.[1]?.dispatch ?? null).toBeNull();
      expect(runnerSpy.mock.calls[3]?.[1]?.dispatch ?? null).toBeNull();
    } finally {
      runnerSpy.mockRestore();
    }
  });

  it.each([
    [new ContractValidationError("Parser bug."), "runtime_error"],
    [new TypeError("Parser bug."), "type_error"],
    [new RangeError("Parser bug."), "range_error"],
    [new URIError("Parser bug."), "uri_error"],
    [new SyntaxError("Parser bug."), "syntax_error"],
  ])("reports a decoder %s as a server fault", async (error, code) => {
    const runWorkspaceInvocation = vi.fn();
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        parseRunnerJobInput: () => {
          if (error instanceof ContractValidationError) return Object.defineProperty({}, "request", { get() { throw error; } }) as never;
          throw error;
        },
        runWorkspaceInvocation,
      },
    });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await sendHostedContainerJsonRequest({
      body: JSON.stringify({ hostedRuntimeArchitectureVersion: HOSTED_RUNTIME_ARCHITECTURE_VERSION, job: {} }),
      path: "/internal/workspace-invocation",
      port: address.port,
    });

    expect(response.status).toBe(500);
    expect(response.json).toMatchObject({
      code,
      details: { errorDetail: "Parser bug." },
      error: "Internal error.",
      errorName: (error as Error).name,
    });
    expect(runWorkspaceInvocation).not.toHaveBeenCalled();
    expect(mocks.emitHostedExecutionStructuredLog).toHaveBeenCalledWith(expect.objectContaining({
      error,
      level: "error",
      message: "Hosted container entrypoint rejected the request body.",
    }));
  });

  it("answers explicit request rejection through the existing decode envelope", async () => {
    const parseRunnerJobInput = vi.fn((value: unknown) => parseInput(value, () => {
      throw new ContractValidationError("Invalid shape.");
    }));
    const runWorkspaceInvocation = vi.fn();
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: { parseRunnerJobInput, runWorkspaceInvocation },
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
      body: JSON.stringify({ hostedRuntimeArchitectureVersion: HOSTED_RUNTIME_ARCHITECTURE_VERSION, job: {} }),
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });

    expect(response.status).toBe(400);
    // Preserve the validator diagnostics after boundary translation.
    await expect(response.json()).resolves.toMatchObject({
      code: "runtime_error",
      details: { errorDetail: "Invalid shape." },
      error: "Invalid request.",
      errorName: "ContractValidationError",
    });
    expect(parseRunnerJobInput).toHaveBeenCalledTimes(1);
    expect(runWorkspaceInvocation).not.toHaveBeenCalled();
  });

  it("returns a stable invalid request error when the run body is not an object", async () => {
    const server = await startHostedContainerEntrypoint({
      port: 0,
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
      body: JSON.stringify(["not-an-object"]),
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      code: "runtime_error",
      details: {
        errorDetail: "Hosted container runner request must be an object.",
      },
      error: "Invalid request.",
      errorName: "ContractValidationError",
    });
  });

  it("surfaces the failing nested request field when the hosted runtime job payload is malformed", async () => {
    const server = await startHostedContainerEntrypoint({
      port: 0,
    });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
      body: JSON.stringify({
        ...buildJobBody({
          wake: {
            event: {
              kind: "member.activated",
              memberChannels: {
                email: false,
                linq: false,
                telegram: false,
              },
              userId: "member_123",
            },
            eventId: "evt_bad_nested_field",
            occurredAt: "2026-04-01T00:00:00.000Z",
          },
        }),
        job: {
          ...buildJobBody({
            wake: {
              event: {
                kind: "member.activated",
                memberChannels: {
                  email: false,
                  linq: false,
                  telegram: false,
                },
                userId: "member_123",
              },
              eventId: "evt_bad_nested_field",
              occurredAt: "2026-04-01T00:00:00.000Z",
            },
          }).job,
          runtime: {
            userEnv: {
              OPENAI_API_KEY: 123,
            },
          },
        },
      }),
      headers: {
        "content-type": "application/json; charset=utf-8",
      },
      method: "POST",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      code: "runtime_error",
      details: {
        errorDetail: expect.stringContaining("config.userEnv.OPENAI_API_KEY must be a string"),
      },
      error: "Invalid request.",
      errorName: "ContractValidationError",
    });
  });

  it("surfaces safe downstream runtime TypeError diagnostics after request decoding succeeds", async () => {
    const spy = vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockRejectedValue(
      new TypeError("missing hosted runtime config"),
    );

    try {
      const server = await startHostedContainerEntrypoint({
        port: 0,
      });
      servers.push(server);
      const address = server.address();

      if (!address || typeof address === "string") {
        throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
      }

      const response = await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
        body: JSON.stringify(buildJobBody({
          wake: {
            event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
            eventId: "evt_runtime_type_error",
            occurredAt: "2026-03-26T12:00:00.000Z",
          },
        })),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });

      expect(response.status).toBe(500);
      const payload = await response.json() as ClassifiedRunnerPayload;
      expect(payload).toMatchObject({
        code: "type_error",
        details: {
          detailsPresent: false,
          errorMessagePresent: true,
          errorName: "TypeError",
          stackPresent: true,
        },
        error: "Hosted execution runtime failed.",
        errorName: "TypeError",
      });
      expect(JSON.stringify(payload)).not.toContain("missing hosted runtime config");
    } finally {
      spy.mockRestore();
    }
  });

  it("does not promote legacy child-shaped diagnostics at the direct invocation boundary", async () => {
    const hiddenChildDetails = "hidden child detail";
    const spy = vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockRejectedValue(
      Object.assign(new Error("hidden direct runtime failure message"), {
        details: {
          childProcess: {
            abortedByParent: false,
            abortReasonMessage: hiddenChildDetails,
            exitCode: 1,
            stderrTail: hiddenChildDetails,
            stdoutTail: hiddenChildDetails,
          },
          childRuntimeErrorCode: "invalid_request",
          childRuntimeStage: "runtime.in-process",
          errorDetail: hiddenChildDetails,
        },
      }),
    );

    try {
      const server = await startHostedContainerEntrypoint({
        port: 0,
      });
      servers.push(server);
      const address = server.address();

      if (!address || typeof address === "string") {
        throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
      }

      const response = await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
        body: JSON.stringify(buildJobBody({
          wake: {
            event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
            eventId: "evt_runtime_legacy_child_details",
            occurredAt: "2026-03-26T12:00:00.000Z",
          },
        })),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });

      expect(response.status).toBe(500);
      const payload = await response.json() as Record<string, unknown>;
      expect(payload).toMatchObject({
        code: "runtime_error",
        details: {
          detailsKeys: [
            "childProcess",
            "childRuntimeErrorCode",
            "childRuntimeStage",
            "errorDetail",
          ],
          errorDetailPresent: true,
          errorMessagePresent: true,
          errorName: "Error",
          stackPresent: true,
        },
        error: "Hosted execution runtime failed.",
        errorName: "Error",
      });
      const details = payload.details as Record<string, unknown>;
      expect(details).not.toHaveProperty("childProcess");
      expect(details).not.toHaveProperty("childRuntimeErrorCode");
      expect(details).not.toHaveProperty("childRuntimeStage");
      const serializedPayload = JSON.stringify(payload);
      expect(serializedPayload).not.toContain("hidden direct runtime failure message");
      expect(serializedPayload).not.toContain(hiddenChildDetails);

      const failureLogInput = mocks.emitHostedExecutionStructuredLog.mock.calls
        .map(([input]) => input)
        .find((input) => input.message === "Hosted container entrypoint failed a runner job.");
      expect(failureLogInput).toEqual(expect.objectContaining({
        details: expect.objectContaining({
          detailsKeys: [
            "childProcess",
            "childRuntimeErrorCode",
            "childRuntimeStage",
            "errorDetail",
          ],
          errorDetailPresent: true,
        }),
        userId: null,
      }));
      const failureLogDetails = failureLogInput?.details as Record<string, unknown> | undefined;
      expect(failureLogDetails).not.toHaveProperty("childProcess");
      expect(failureLogDetails).not.toHaveProperty("childRuntimeErrorCode");
      expect(failureLogDetails).not.toHaveProperty("childRuntimeStage");
      const serializedFailureLog = JSON.stringify(failureLogInput);
      expect(serializedFailureLog).not.toContain("hidden direct runtime failure message");
      expect(serializedFailureLog).not.toContain(hiddenChildDetails);
    } finally {
      spy.mockRestore();
    }
  });

  it("redacts downstream runtime secrets while surfacing safe failure diagnostics", async () => {
    const spy = vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockRejectedValue(
      new Error("Authorization: Bearer placeholder for ops@example.com OPENAI_API_KEY=placeholder"),
    );

    try {
      const server = await startHostedContainerEntrypoint({
        port: 0,
      });
      servers.push(server);
      const address = server.address();

      if (!address || typeof address === "string") {
        throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
      }

      const response = await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
        body: JSON.stringify(buildJobBody({
          wake: {
            event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
            eventId: "evt_runtime_secret_error",
            occurredAt: "2026-03-26T12:00:00.000Z",
          },
        })),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });

      expect(response.status).toBe(500);
      const payload = await response.json() as ClassifiedRunnerPayload;
      expect(payload).toMatchObject({
        code: "authorization_error",
        details: {
          detailsPresent: false,
          errorMessagePresent: true,
          errorName: "Error",
          stackPresent: true,
        },
        error: "Hosted execution authorization failed.",
        errorName: "Error",
      });
      const serializedPayload = JSON.stringify(payload);
      expect(serializedPayload).not.toContain("placeholder");
      expect(serializedPayload).not.toContain("ops@example.com");
    } finally {
      spy.mockRestore();
    }
  });

  it("returns safe configuration error details from the inner hosted runtime", async () => {
    const spy = vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockRejectedValue(
      new HostedAssistantConfigurationError(
        "HOSTED_ASSISTANT_CONFIG_REQUIRED",
        "Hosted assistant defaults are missing.",
      ),
    );

    try {
      const server = await startHostedContainerEntrypoint({
        port: 0,
      });
      servers.push(server);
      const address = server.address();

      if (!address || typeof address === "string") {
        throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
      }

      const response = await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
        body: JSON.stringify(buildJobBody({
          wake: {
            event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
            eventId: "evt_runtime_config_error",
            occurredAt: "2026-03-26T12:00:00.000Z",
          },
        })),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });

      expect(response.status).toBe(503);
      const payload = await response.json() as ClassifiedRunnerPayload;
      expect(payload).toMatchObject({
        code: "HOSTED_ASSISTANT_CONFIG_REQUIRED",
        details: {
          detailsPresent: false,
          errorCodeDetail: "HOSTED_ASSISTANT_CONFIG_REQUIRED",
          errorMessagePresent: true,
          stackPresent: true,
        },
        error: "Hosted execution configuration is invalid.",
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("passes the workspace-invocation context through request parsing into the node runner", async () => {
    const spy = vi.spyOn(hostedInvocation, "runHostedWorkspaceInvocation").mockResolvedValue(
      buildWorkspaceRunnerResult(),
    );

    try {
      const server = await startHostedContainerEntrypoint({
        port: 0,
      });
      servers.push(server);
      const address = server.address();

      if (!address || typeof address === "string") {
        throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
      }

      const requestBody = buildWorkspaceJobBody();
      const response = await fetch(`http://127.0.0.1:${address.port}/internal/workspace-invocation`, {
        body: JSON.stringify(requestBody),
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        method: "POST",
      });

      expect(response.status).toBe(200);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          request: expect.objectContaining({
            attemptId: "attempt_container_workspace",
            leaseGeneration: "8",
            userId: "u_container_workspace",
            workspaceVersion: "5",
          }),
        }),
        expect.objectContaining({
          signal: expect.any(AbortSignal),
        }),
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects concurrent invocation requests inside one warm container shell", async () => {
    const server = await startHostedContainerEntrypoint({ port: 0 });
    servers.push(server);
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    const firstRequest: {
      finish: () => void;
      responsePromise: Promise<{ json: unknown; status: number }>;
    } = (() => {
      let request!: ClientRequest;
      const responsePromise = new Promise<{ json: unknown; status: number }>((resolve, reject) => {
        const initializedRequest = httpRequest({
          headers: {
            connection: "close",
            "content-type": "application/json; charset=utf-8",
          },
          host: "127.0.0.1",
          method: "POST",
          path: "/internal/workspace-invocation",
          port: address.port,
        }, (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          response.on("end", () => {
            const bodyText = Buffer.concat(chunks).toString("utf8");
            resolve({
              json: bodyText.length > 0 ? JSON.parse(bodyText) : null,
              status: response.statusCode ?? 0,
            });
          });
        });
        request = initializedRequest;
        initializedRequest.on("error", reject);
        initializedRequest.write("{");
      });
      return {
        finish: () => {
          request.end();
        },
        responsePromise,
      };
    })();

    const secondResponse = await sendHostedContainerJsonRequest({
      body: JSON.stringify(buildJobBody({
        wake: {
          event: { kind: "runtime.timer", triggerKind: "runtime_timer", userId: "u1" },
          eventId: "evt_busy",
          occurredAt: "2026-03-26T12:00:00.000Z",
        },
      })),
      path: "/internal/workspace-invocation",
      port: address.port,
    });
    expect(secondResponse.status).toBe(409);
    expect(secondResponse.json).toEqual({
      error: "Hosted runner is busy.",
    });

    firstRequest.finish();
    const firstResponse = await firstRequest.responsePromise;
    expect(firstResponse.status).toBe(400);
    expect(firstResponse.json).toMatchObject({
      code: "syntax_error",
      details: {
        errorDetail: expect.stringContaining("Expected property name or '}'"),
      },
      error: "Invalid JSON.",
      errorName: "SyntaxError",
    });
  });

  it.each([
    ["GET", "/health", "health", 200],
    ["POST", "/internal/runtime-wake", "runtime-wake", 400],
    ["POST", "/internal/workspace-invocation/abort", "workspace-invocation-abort", 400],
    ["POST", "/internal/voice-control", "unknown", 404],
    ["POST", "/internal/deploy-codex-shell-smoke", "codex-shell-smoke", 500],
    ["POST", "/internal/deploy-live-model-turn-smoke", "live-model-smoke", 500],
    ["POST", "/internal/direct-r2-presigned-put-smoke", "direct-r2-smoke", 400],
    ["POST", "/internal/workspace-invocation", "workspace-invocation", 409],
    ["POST", "/internal/synthetic-private-path", "unknown", 404],
    ["POST", "/health", "unknown", 404],
    ["GET", "/internal/workspace-invocation", "unknown", 404],
  ] as const)("logs only the finite request kind for %s %s", async (method, requestPath, requestKind, status) => {
    const failSmoke = vi.fn(async () => { throw new Error("Synthetic smoke failure."); });
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        runCodexShellSmoke: failSmoke,
        runDirectR2PresignedPutSmoke: failSmoke,
        runLiveModelTurnSmoke: failSmoke,
      },
    });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }
    server.prependListener("request", (_request, response) => {
      const end = response.end.bind(response);
      vi.spyOn(response, "end").mockImplementation((...args) => {
        // Inject the transport event before even synchronous routes finish.
        response.emit("close");
        return end(...args);
      });
    });
    const body = JSON.stringify({
      attemptId: "synthetic-private-unparsed-attempt",
      privateBody: "synthetic-private-body",
      userId: "synthetic-private-member",
    });
    const responseStatus = await new Promise<number>((resolve, reject) => {
      const request = httpRequest({
        headers: {
          "connection": "close",
          "content-length": Buffer.byteLength(body),
          "content-type": "application/json",
          "x-synthetic-private": "synthetic-private-header",
        },
        host: "127.0.0.1",
        method,
        path: `${requestPath}?private=synthetic-private-query`,
        port: address.port,
      }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode ?? 0));
        response.on("error", reject);
      });
      request.on("error", reject);
      request.end(body);
    });
    expect(responseStatus).toBe(status);
    const exitWarnings = mocks.emitHostedExecutionStructuredLog.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.details?.exitReason);
    expect(exitWarnings).toEqual([{
      component: "container",
      details: { exitReason: "response.closed", requestKind, workspaceAttemptId: false },
      level: "warn",
      message: "Hosted container entrypoint exited because the response closed before completion.",
      phase: "failed",
    }]);
    expect(JSON.stringify(exitWarnings)).not.toContain("synthetic-private-");
  });

  it.each(["response.closed", "request.aborted"] as const)(
    "preserves uncontextualized controller signals and one warning when %s happens first",
    (exitReason) => {
      const request = new EventEmitter();
      const response = new EventEmitter() as EventEmitter & { writableEnded: boolean };
      response.writableEnded = false;

      const controller = createRequestAbortController(request, response);
      const initialLogCount = mocks.emitHostedExecutionStructuredLog.mock.calls.length;

      if (exitReason === "response.closed") {
        response.emit("close");
      } else {
        request.emit("aborted");
      }

      expect(controller.signal.aborted).toBe(true);
      expect(controller.signal.reason).toBeInstanceOf(Error);
      const firstReason = controller.signal.reason;
      expect((firstReason as Error).message).toBe(exitReason === "response.closed"
        ? "Hosted runner response closed before completion."
        : "Hosted runner request aborted before completion.");
      expect(controller.requestSignal.aborted).toBe(exitReason === "request.aborted");
      expect(controller.responseClosed()).toBe(exitReason === "response.closed");
      expect(mocks.emitHostedExecutionStructuredLog).toHaveBeenCalledWith(
        expect.objectContaining({
          component: "container",
          details: { exitReason, requestKind: "unknown", workspaceAttemptId: false },
          level: "warn",
          message: exitReason === "response.closed"
            ? "Hosted container entrypoint exited because the response closed before completion."
            : "Hosted container entrypoint exited because the request aborted before completion.",
          phase: "failed",
        }),
      );

      request.emit("aborted");
      response.emit("close");
      request.emit("aborted");
      response.emit("close");
      expect(controller.signal.reason).toBe(firstReason);
      expect(controller.requestSignal.aborted).toBe(true);
      expect(controller.responseClosed()).toBe(true);
      expect(mocks.emitHostedExecutionStructuredLog).toHaveBeenCalledTimes(initialLogCount + 1);
      controller.cleanup();
      expect(request.listenerCount("aborted")).toBe(0);
      expect(response.listenerCount("close")).toBe(0);
    },
  );

  it.each(["completed", "cleaned up"])("ignores transport events after the response is %s", (state) => {
    const request = new EventEmitter();
    const response = Object.assign(new EventEmitter(), { writableEnded: state === "completed" });
    const controller = createRequestAbortController(request, response);
    if (state === "cleaned up") {
      controller.cleanup();
      request.emit("aborted");
    }
    response.emit("close");
    expect(controller.signal.aborted).toBe(false);
    expect(controller.requestSignal.aborted).toBe(false);
    expect(controller.responseClosed()).toBe(false);
    expect(mocks.emitHostedExecutionStructuredLog).not.toHaveBeenCalled();
    controller.cleanup();
    expect(request.listenerCount("aborted")).toBe(0);
    expect(response.listenerCount("close")).toBe(0);
  });

  it("bounds shutdown while heavy runtime hydration remains pending", async () => {
    const heavyRuntimeHydration = createDeferred<typeof hostedContainerHeavyRuntime>();
    const loadHeavyRuntime = vi.fn(() => heavyRuntimeHydration.promise);
    const prepareWorkspaceRestore = createTestHostedWorkspaceRestorePreparer();
    const exitScheduler = vi.fn();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const sigtermListenersBeforeStart = new Set(process.listeners("SIGTERM"));
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        exitScheduler,
        loadHeavyRuntime,
        prepareWorkspaceRestore,
        shutdownDrainTimeoutMs: 10,
      },
    });
    servers.push(server);
    const serverClosed = new Promise<void>((resolve) => {
      server.once("close", () => resolve());
    });
    const shutdownSignalHandler = process.listeners("SIGTERM").find(
      (listener) => !sigtermListenersBeforeStart.has(listener),
    );
    if (!shutdownSignalHandler) {
      throw new Error("Expected the hosted container entrypoint to register SIGTERM handling.");
    }

    shutdownSignalHandler("SIGTERM");

    expect(exit).not.toHaveBeenCalled();
    await serverClosed;
    const serverIndex = servers.indexOf(server);
    if (serverIndex !== -1) {
      servers.splice(serverIndex, 1);
    }

    expect(loadHeavyRuntime).toHaveBeenCalledTimes(1);
    expect(exitScheduler).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(prepareWorkspaceRestore).not.toHaveBeenCalled();
  });

  it("poisons and exits once when heavy runtime hydration fails", async () => {
    const heavyRuntimeHydration = createDeferred<typeof hostedContainerHeavyRuntime>();
    const loadHeavyRuntime = vi.fn(() => heavyRuntimeHydration.promise);
    const prepareWorkspaceRestore = createTestHostedWorkspaceRestorePreparer();
    const exitScheduler = vi.fn();
    const server = await startHostedContainerEntrypoint({
      port: 0,
      runtime: {
        exitScheduler,
        loadHeavyRuntime,
        prepareWorkspaceRestore,
      },
    });
    servers.push(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected the hosted container entrypoint to expose a TCP port.");
    }

    heavyRuntimeHydration.reject(new Error("synthetic heavy hydration failure"));
    await vi.waitFor(() => {
      expect(exitScheduler).toHaveBeenCalledTimes(1);
    });

    const health = await sendHostedContainerGetRequest({
      path: "/health",
      port: address.port,
    });
    expect(health).toMatchObject({
      json: {
        ok: true,
        poisoned: true,
      },
      status: 200,
    });

    const invocation = await sendHostedContainerJsonRequest({
      body: JSON.stringify(buildWorkspaceJobBody()),
      path: "/internal/workspace-invocation",
      port: address.port,
    });
    expect(invocation).toMatchObject({
      json: {
        error: "Hosted runner container is poisoned.",
      },
      status: 503,
    });
    expect(loadHeavyRuntime).toHaveBeenCalledTimes(1);
    expect(prepareWorkspaceRestore).not.toHaveBeenCalled();
    expect(exitScheduler).toHaveBeenCalledTimes(1);
  });

});

describe("classifyRunnerJobError", () => {
  it("returns a configuration failure payload for hosted assistant config errors", () => {
    const classified = classifyRunnerJobError(
      new HostedAssistantConfigurationError(
        "HOSTED_ASSISTANT_CONFIG_REQUIRED",
        "Hosted assistant defaults are missing.",
      ),
    );

    expect(classified).toMatchObject({
      payload: {
        code: "HOSTED_ASSISTANT_CONFIG_REQUIRED",
        details: {
          detailsPresent: false,
          errorCodeDetail: "HOSTED_ASSISTANT_CONFIG_REQUIRED",
          errorMessagePresent: true,
          stackPresent: true,
        },
        error: "Hosted execution configuration is invalid.",
      },
      statusCode: 503,
    });
  });

  it("surfaces safe generic runner failure metadata", () => {
    const classified = classifyRunnerJobError(new Error("boom"));

    expect(classified).toMatchObject({
      payload: {
        code: "runtime_error",
        details: {
          detailsPresent: false,
          errorMessagePresent: true,
          errorName: "Error",
          stackPresent: true,
        },
        error: "Hosted execution runtime failed.",
        errorName: "Error",
      },
      statusCode: 500,
    });
    expect(JSON.stringify(classified.payload)).not.toContain("boom");
  });

  it.each([
    "EACCES",
    "ASSISTANT_CODEX_BACKGROUND_WORK_UNTRACKED_COMPLETION",
    "ASSISTANT_CODEX_BACKGROUND_WORK_INTERACTED",
  ])("transports phase and finite failure code %s without private details", (code) => {
    const fetchFailure = new HostedRuntimeControlPlaneFetchError({
      cause: new TypeError("hidden control-plane transport failure"),
      description: "Hosted workspace snapshot",
      signalState: {
        callerSignalAborted: false,
        requestSignalAborted: false,
        timeoutMs: 5_000,
        timeoutSignalAborted: false,
      },
    });
    const wrappedFailure = Object.assign(
      new Error("hidden snapshot wrapper at /private/workspace/vault", {
        cause: fetchFailure,
      }),
      { code },
    );
    attachHostedRuntimeFailurePhaseCode(
      wrappedFailure,
      "workspace.checkpoint.idle_compact",
    );

    const classified = classifyRunnerJobError(wrappedFailure);

    expect(classified).toMatchObject({
      payload: {
        code: "runtime_error",
        details: {
          errorCodeDetail: code,
          runtimeFailurePhaseCode:
            "runtime_phase:workspace.checkpoint.idle_compact",
        },
        error: "Hosted execution runtime failed.",
      },
      statusCode: 500,
    });
    expect(JSON.stringify(classified.payload)).not.toContain(
      "hidden control-plane transport failure",
    );
    expect(JSON.stringify(classified.payload)).not.toContain("hidden snapshot wrapper");
    expect(JSON.stringify(classified.payload)).not.toContain("/private/workspace/vault");
  });

  it("surfaces bundle-validation failures with their dedicated code and safe properties", () => {
    const classified = classifyRunnerJobError(
      Object.assign(new Error("Hosted bundle archive is invalid."), {
        code: "bundle_archive_validation_error",
        details: {
          bundleArchiveOperation: "runner-input",
          bundleRefPresent: false,
        },
        name: "HostedBundleArchiveValidationError",
        operation: "runner-input",
      }),
    );

    expect(classified).toMatchObject({
      payload: {
        code: "bundle_archive_validation_error",
        details: {
          detailsKeys: ["bundleArchiveOperation", "bundleRefPresent"],
          detailsPresent: true,
          errorCodeDetail: "bundle_archive_validation_error",
          errorMessagePresent: true,
          stackPresent: true,
        },
        error: "Hosted bundle archive validation failed.",
        errorName: "HostedBundleArchiveValidationError",
      },
      statusCode: 500,
    });
  });
});

function expectCodexConfigDisablesLoginShellAtTopLevel(config: string): void {
  expect(config.match(/^allow_login_shell\s*=/gmu)).toEqual(["allow_login_shell ="]);
  expect(config).toMatch(/^allow_login_shell = false$/mu);

  const loginShellIndex = config.indexOf("allow_login_shell = false");
  const firstSectionIndex = config.search(/^\[/mu);
  expect(firstSectionIndex === -1 || loginShellIndex < firstSectionIndex).toBe(true);
}

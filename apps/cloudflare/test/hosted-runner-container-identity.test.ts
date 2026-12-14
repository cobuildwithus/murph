import { MURPH_NATIVE_SLEEP_CARD_ENABLED_ENV } from "@murphai/assistant-runtime/hosted-runtime-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  HostedWorkspaceState,
} from "@murphai/hosted-execution/runtime-control";
import { parseHostedWorkspaceInvocationRequest } from "@murphai/hosted-execution/parsers";
import {
  HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON,
} from "@murphai/hosted-execution/orchestration-control";
import {
  HOSTED_ASSISTANT_GPT_6_LUNA_MODEL,
  HOSTED_ASSISTANT_SOL_MODEL,
  HOSTED_ASSISTANT_DEFAULT_MODEL,
  type HostedAssistantModelOverride,
  type HostedAssistantReasoningEffortOverride,
} from "@murphai/hosted-execution/assistant-model";
import {
  HOSTED_RUNTIME_SUBAGENT_MODEL_OVERRIDES_ALLOWED_ENV,
} from "@murphai/hosted-execution/env";

import {
  readHostedRunnerContainerIdentity,
  resolveHostedExecutionRunnerContainerName,
} from "../src/hosted-runner-container-identity.js";
import {
  readHostedExecutionEnvironment,
} from "../src/env.js";
import type {
  HostedExecutionContainerNamespaceLike,
  HostedExecutionContainerStubLike,
} from "../src/runner-container.js";
import {
  createHostedRunnerContainerNamespaceRouter,
  HOSTED_STANDBY_REGION,
  type HostedStandbyRunnerContainerNamespaceLike,
  type HostedStandbyRunnerContainerStubLike,
} from "../src/standby-runner-contract.js";

import { RunnerSlotBindingStore } from "../src/runner-slot-binding.js";

import {
  type RunnerWriteFenceToken,
} from "../src/runtime-invocation-token.ts";
import {
  RuntimeInvocationPreparation,
} from "../src/runtime-invocation-preparation.js";

import { HOSTED_CLOUDFLARE_INJECTED_CREDENTIAL } from "../src/runner-injected-credential.ts";
import {
  type RunnerUserStores,
} from "../src/user-runner/runner-stores.js";

import {
  createHostedExecutionTestEnv,
} from "./hosted-execution-fixtures.js";
import {
  createTestHostedRuntimeCryptoContext,
  getTestHostedRuntimeRootKey,
} from "./hosted-runtime-crypto-fixtures.js";
import {
  createTestSqlStorage,
} from "./sql-storage.js";

const mocks = vi.hoisted(() => ({
  emitHostedExecutionStructuredLog: vi.fn(),
}));

vi.mock("@murphai/hosted-execution", async () => {
  const actual = await vi.importActual<typeof import("@murphai/hosted-execution")>(
    "@murphai/hosted-execution",
  );

  return {
    ...actual,
    emitHostedExecutionStructuredLog: mocks.emitHostedExecutionStructuredLog,
  };
});

const FIXED_NOW = "2026-06-03T00:00:00.000Z";
const TEST_USER_ID = "member_123";
describe("hosted runner container identity", () => {

  it("loads workspace metadata and runtime crypto concurrently before fenced preparation", async () => {
    const stateStore = createPreparationOwnerFixture();
    const token = await stateStore.beginWriteFence({
      runnerContainerName: TEST_USER_ID,
      userId: TEST_USER_ID,
    });
    const workspaceGate = createVoidGate();
    const cryptoGate = createVoidGate();
    const started: string[] = [];
    const service = createRuntimeInvocationPreparation({
      allowedRunnerSecretKeys: "EXAMPLE_LOOKUP_KEY",
      loadRunnerStores: async (userId) => {
        started.push("crypto");
        await cryptoGate.promise;
        return createTestRunnerStores(userId);
      },
      beforeWorkspaceRead: async () => {
        started.push("workspace");
        await workspaceGate.promise;
      },
      invokedContainerNames: [],
      runnerRuntimeEnvSource: {
        HOSTED_ASSISTANT_PROVIDER: "openai",
        OPENAI_API_KEY: "test-openai-key",
      },
      stateStore,
    });
    const prepared = service.prepareWithFence({
      input: { orchestrationAttemptId: "parallel-inputs", userId: TEST_USER_ID, voiceCallId: "call-synthetic" },
      token,
    });
    try {
      await vi.waitFor(() => expect(started).toEqual(["workspace", "crypto"]), { timeout: 250 });
      expect((await stateStore.readWriteFenceToken())?.workspaceVersion).toBeNull();
    } finally {
      workspaceGate.resolve();
      cryptoGate.resolve();
      expect((await prepared).job.request.voiceCallId).toBe("call-synthetic");
    }
    expect(started).toHaveLength(2);
  });

  it("keeps standby readiness independent of a slow runner input", async () => {
    const stateStore = createPreparationOwnerFixture();
    const token = await stateStore.beginWriteFence({ runnerContainerName: TEST_USER_ID, userId: TEST_USER_ID });
    const stores = await createTestRunnerStores(TEST_USER_ID);
    const gate = createVoidGate();
    const readRunnerSecrets = vi.fn(async () => {
      await gate.promise;
      return {};
    });
    const service = createRuntimeInvocationPreparation({
      allowedRunnerSecretKeys: "EXAMPLE_LOOKUP_KEY",
      loadRunnerStores: async () => ({ ...stores, readRunnerSecrets }),
      invokedContainerNames: [],
      runnerRuntimeEnvSource: { HOSTED_ASSISTANT_PROVIDER: "openai", OPENAI_API_KEY: "fixture-key" },
      stateStore,
    });
    const prepare = service.prepareForFreshStart({
      input: { orchestrationAttemptId: "slow-input", userId: TEST_USER_ID },
    });
    try {
      await vi.waitFor(() => expect(readRunnerSecrets).toHaveBeenCalledOnce());
      expect(await prepare.waitForInputsReadyWithin?.(0)).toBe(false);
      expect(await prepare.waitForInputsReadyWithin?.(1)).toBe(false);
      expect((await stateStore.readWriteFenceToken())?.workspaceVersion).toBeNull();
    } finally {
      gate.resolve();
    }
    expect(await prepare.waitForInputsReadyWithin?.(1_000)).toBe(true);
    expect(await prepare.waitForInputsReadyWithin?.(0)).toBe(true);
    await prepare(token);
    expect(readRunnerSecrets).toHaveBeenCalledOnce();
  });

  it("prepares a fresh workspace without loading unused runtime keys", async () => {
    const stateStore = createPreparationOwnerFixture();
    const token = await stateStore.beginWriteFence({ runnerContainerName: TEST_USER_ID, userId: TEST_USER_ID });
    const loadRunnerStores = vi.fn(async () => { throw new Error("Unexpected key access"); });
    const service = createRuntimeInvocationPreparation({
      invokedContainerNames: [], loadRunnerStores, stateStore,
      runnerRuntimeEnvSource: { HOSTED_ASSISTANT_PROVIDER: "openai", OPENAI_API_KEY: "fixture-key" },
    });
    await service.prepareWithFence({ token, input: { orchestrationAttemptId: "fresh-start", userId: TEST_USER_ID } });
    expect(loadRunnerStores).not.toHaveBeenCalled();
  });

  it.each(["workspace failure", "crypto failure", "foreign crypto", "expired budget"] as const)(
    "rejects early preparation on %s without binding invocation facts",
    async (scenario) => {
        const stateStore = createPreparationOwnerFixture();
      const token = await stateStore.beginWriteFence({
        runnerContainerName: TEST_USER_ID,
        userId: TEST_USER_ID,
      });
      const stores = await createTestRunnerStores(TEST_USER_ID);
      const budget = { deadlineAtMs: Date.now() + 1_000 };
      const invokedContainerNames: string[] = [];
      const service = createRuntimeInvocationPreparation({
        allowedRunnerSecretKeys: "EXAMPLE_LOOKUP_KEY",
        loadRunnerStores: async () => {
          if (scenario === "crypto failure") throw new Error("Synthetic crypto unavailable.");
          return scenario === "foreign crypto" ? { ...stores, userId: "member_other" } : stores;
        },
        beforeWorkspaceRead: async () => {
          if (scenario === "workspace failure") throw new Error("Synthetic workspace unavailable.");
          if (scenario === "expired budget") budget.deadlineAtMs = Date.now() - 1;
        },
        invokedContainerNames,
        runnerRuntimeEnvSource: {},
          stateStore,
      });
      const consume = service.prepareForFreshStart({
        commandBudget: budget,
        input: { orchestrationAttemptId: "early-preparation-failure", userId: TEST_USER_ID },
      });
      const expected = {
        "workspace failure": "Synthetic workspace unavailable.",
        "crypto failure": "Synthetic crypto unavailable.",
        "foreign crypto": "Hosted runtime preparation stores belong to another user.",
        "expired budget": "Hosted runner runtime processing command budget timed out.",
      }[scenario];
      await expect(consume(token)).rejects.toThrow(expected);
      expect((await stateStore.readWriteFenceToken())?.workspaceVersion).toBeNull();
      expect(invokedContainerNames).toEqual([]);
    },
  );

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    mocks.emitHostedExecutionStructuredLog.mockReset();
  });

  it("does not interpret opaque fleet targets as member identities", () => {
    for (const prefix of ["runner", "standby"]) {
      for (const source of [{}, { CF_VERSION_METADATA: { id: "release_1" } }]) {
        expect(readHostedRunnerContainerIdentity({
          containerName: `${prefix}--v-release_1--0123456789abcdef0123456789abcdef`,
          source,
        })).toBeNull();
      }
    }
  });

  it("round-trips a versioned runner container identity", () => {
    const source = {
      CF_VERSION_METADATA: {
        id: " version/123 ",
      },
    };

    const runnerContainerName = resolveHostedExecutionRunnerContainerName({
      source,
      userId: "member_123",
    });

    expect(runnerContainerName).toBe("member_123--v-version-123");
    expect(readHostedRunnerContainerIdentity({
      containerName: ` ${runnerContainerName} `,
      source,
    })).toEqual({
      runnerContainerName,
      userId: "member_123",
    });
  });

  it("derives the same user when the active worker version suffix differs", () => {
    expect(readHostedRunnerContainerIdentity({
      containerName: "member_123--v-version-a",
      source: {
        CF_VERSION_METADATA: {
          id: "version-b",
        },
      },
    })).toEqual({
      runnerContainerName: "member_123--v-version-a",
      userId: "member_123",
    });
  });

  it("keeps suffix-looking container names literal without worker version metadata", () => {
    expect(readHostedRunnerContainerIdentity({
      containerName: "member_123--v-version-a",
      source: {},
    })).toEqual({
      runnerContainerName: "member_123--v-version-a",
      userId: "member_123--v-version-a",
    });
  });

  it("returns null for missing or suffix-only container names", () => {
    const source = {
      CF_VERSION_METADATA: {
        id: "version-a",
      },
    };

    expect(readHostedRunnerContainerIdentity({
      containerName: "   ",
      source,
    })).toBeNull();
    expect(readHostedRunnerContainerIdentity({
      containerName: "--v-version-a",
      source,
    })).toBeNull();
  });

  it.each([
    {
      expectedModel: HOSTED_ASSISTANT_GPT_6_LUNA_MODEL,
      fleetModel: HOSTED_ASSISTANT_DEFAULT_MODEL,
      hostedAssistantModelOverride: HOSTED_ASSISTANT_GPT_6_LUNA_MODEL,
      name: "applies the saved Luna choice",
    },
    {
      expectedModel: HOSTED_ASSISTANT_SOL_MODEL,
      fleetModel: HOSTED_ASSISTANT_DEFAULT_MODEL,
      hostedAssistantModelOverride: HOSTED_ASSISTANT_SOL_MODEL,
      name: "applies the saved Sol choice",
    },
    {
      expectedModel: HOSTED_ASSISTANT_SOL_MODEL,
      fleetModel: "gpt-6-luna",
      hostedAssistantModelOverride: HOSTED_ASSISTANT_SOL_MODEL,
      name: "applies the saved Sol choice independently of the platform default",
    },
    {
      expectedModel: HOSTED_ASSISTANT_DEFAULT_MODEL,
      fleetModel: HOSTED_ASSISTANT_DEFAULT_MODEL,
      hostedAssistantModelOverride: null,
      name: "keeps the default model without an override",
    },
  ] as const)("$name", async ({
    expectedModel,
    fleetModel,
    hostedAssistantModelOverride,
  }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW));
    const stateStore = createPreparationOwnerFixture();
    const service = createRuntimeInvocationPreparation({
      ...(hostedAssistantModelOverride
        ? { hostedAssistantModelOverride }
        : {}),
      invokedContainerNames: [],
      runnerRuntimeEnvSource: {
        CF_VERSION_METADATA: {
          id: "version_1",
        },
        HOSTED_ASSISTANT_MODEL: fleetModel,
        HOSTED_ASSISTANT_PROVIDER: "openai",
        OPENAI_API_KEY: "test-openai-key",
      },
      stateStore,
    });
    const token = await stateStore.beginWriteFence({
      runnerContainerName: "member_123--v-version_1",
      userId: TEST_USER_ID,
    });

    const prepared = await service.prepareWithFence({
      input: {
        orchestrationAttemptId: "orchestration_attempt_model_override",
        userId: TEST_USER_ID,
      },
      token,
    });

    expect(prepared.job.runtime?.forwardedEnv?.HOSTED_ASSISTANT_MODEL)
      .toBe(expectedModel);
  });

  it.each([
    { expected: "1", projected: true },
    { expected: "0", projected: false },
    { expected: "0", projected: undefined },
  ])("forwards subagent model authority as $expected when projection is $projected", async ({
    expected,
    projected,
  }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW));
    const stateStore = createPreparationOwnerFixture();
    const service = createRuntimeInvocationPreparation({
      hostedAssistantSubagentModelOverridesAllowed: projected,
      invokedContainerNames: [],
      runnerRuntimeEnvSource: {
        CF_VERSION_METADATA: { id: "version_1" },
        HOSTED_ASSISTANT_PROVIDER: "openai",
        OPENAI_API_KEY: "test-openai-key",
      },
      stateStore,
    });
    const token = await stateStore.beginWriteFence({
      runnerContainerName: "member_123--v-version_1",
      userId: TEST_USER_ID,
    });

    const prepared = await service.prepareWithFence({
      input: {
        orchestrationAttemptId: "orchestration_attempt_subagent_model_authority",
        userId: TEST_USER_ID,
      },
      token,
    });

    expect(
      prepared.job.runtime?.forwardedEnv?.[
        HOSTED_RUNTIME_SUBAGENT_MODEL_OVERRIDES_ALLOWED_ENV
      ],
    ).toBe(expected);
  });

  it.each([
    { list: " hbm_testOther0002, , hbm_testAllowlisted0001 ,", userId: "hbm_testAllowlisted0001", expected: "1" },
    { list: "hbm_testOther0002,hbm_testAllowlisted0001", userId: "hbm_testNotListed0003", expected: undefined },
    { list: "hbm_testAllowlisted0001suffix", userId: "hbm_testAllowlisted0001", expected: undefined },
    { list: "hbm_testallowlisted0001", userId: "hbm_testAllowlisted0001", expected: undefined },
    { list: undefined, userId: "hbm_testAllowlisted0001", expected: undefined },
    { list: "", userId: "hbm_testAllowlisted0001", expected: undefined },
    { list: " , , ", userId: "hbm_testAllowlisted0001", expected: undefined },
  ])("derives the native sleep flag from exact Worker membership: $list / $userId", async ({ list, userId, expected }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW));
    const stateStore = createPreparationOwnerFixture();
    const service = createRuntimeInvocationPreparation({
      invokedContainerNames: [],
      runnerRuntimeEnvSource: {
        CF_VERSION_METADATA: { id: "version_1" },
        HOSTED_ASSISTANT_PROVIDER: "openai",
        OPENAI_API_KEY: "test-openai-key",
        MURPH_NATIVE_SLEEP_CARD_MEMBER_IDS: list,
        // An ambient flag must never enable members outside the Worker list.
        [MURPH_NATIVE_SLEEP_CARD_ENABLED_ENV]: "1",
      },
      stateStore,
    });
    const token = await stateStore.beginWriteFence({
      runnerContainerName: `${userId}--v-version_1`,
      userId,
    });
    const prepared = await service.prepareWithFence({
      input: { orchestrationAttemptId: "orchestration_attempt_sleep_card", userId },
      token,
    });

    expect(prepared.job.runtime?.forwardedEnv?.[MURPH_NATIVE_SLEEP_CARD_ENABLED_ENV]).toBe(expected);
    const payload = JSON.stringify(prepared.job);
    expect(payload).not.toContain("MURPH_NATIVE_SLEEP_CARD_MEMBER_IDS");
    expect(payload).not.toContain("hbm_testOther0002");
    if (list?.trim()) expect(payload).not.toContain(list);
  });

  it("forwards an OpenAI sentinel while keeping the Worker credential private", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW));
    const stateStore = createPreparationOwnerFixture();
    const sourceOpenAiKey = "test-openai-key";
    const service = createRuntimeInvocationPreparation({
      invokedContainerNames: [],
      runnerRuntimeEnvSource: {
        CF_VERSION_METADATA: {
          id: "version_1",
        },
        HOSTED_ASSISTANT_MODEL: HOSTED_ASSISTANT_DEFAULT_MODEL,
        HOSTED_ASSISTANT_PROVIDER: "openai",
        OPENAI_API_KEY: sourceOpenAiKey,
      },
      stateStore,
    });
    const token = await stateStore.beginWriteFence({
      runnerContainerName: "member_123--v-version_1",
      userId: TEST_USER_ID,
    });

    const prepared = await service.prepareWithFence({
      input: {
        orchestrationAttemptId: "orchestration_attempt_openai",
        userId: TEST_USER_ID,
      },
      token,
    });
    const forwardedEnv = prepared.job.runtime?.forwardedEnv;

    expect(forwardedEnv?.HOSTED_ASSISTANT_PROVIDER).toBe("openai");
    expect(forwardedEnv?.OPENAI_API_KEY).toBe(HOSTED_CLOUDFLARE_INJECTED_CREDENTIAL);
    expect(forwardedEnv?.OPENAI_API_KEY).not.toBe(sourceOpenAiKey);
  });

  it.each([false, true])("preserves first-day priority through invocation parsing (existing workspace: %s)", async (existing) => {
    const stateStore = createPreparationOwnerFixture();
    const workspace = existing ? {
      createdAt: FIXED_NOW,
      snapshotRef: null,
      updatedAt: FIXED_NOW,
      userId: TEST_USER_ID,
      version: "0",
    } : null;
    const beforeWorkspaceRead = vi.fn(async () => {});
    for (const hostedAssistantPriorityUntil of ["2026-06-04T00:00:00.000Z", undefined]) {
      const service = createRuntimeInvocationPreparation({
        beforeWorkspaceRead,
        hostedAssistantPriorityUntil,
        invokedContainerNames: [],
        runnerRuntimeEnvSource: {
          HOSTED_ASSISTANT_PROVIDER: "openai",
          OPENAI_API_KEY: "test-openai-key",
        },
        stateStore,
        workspace,
      });
      const token = await stateStore.beginWriteFence({
        runnerContainerName: TEST_USER_ID,
        userId: TEST_USER_ID,
      });
      const prepared = await service.prepareWithFence({
        input: { orchestrationAttemptId: "priority-prefetch", userId: TEST_USER_ID },
        token,
      });
      const request = parseHostedWorkspaceInvocationRequest(JSON.parse(JSON.stringify(prepared.job.request)));
      expect(request.hostedAssistantPriorityUntil).toBe(hostedAssistantPriorityUntil);
      if (workspace) expect(request.workspace).toMatchObject(workspace);
      else expect(request.workspace).toBeNull();
      expect(Object.hasOwn(request, "workspace")).toBe(true);
      expect(prepared.job.runtime?.forwardedEnv).not.toHaveProperty("HOSTED_ASSISTANT_PRIORITY_UNTIL");
    }
    expect(beforeWorkspaceRead).toHaveBeenCalledTimes(2);
  });

  it("projects the saved reasoning effort into the next runtime invocation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW));
    const stateStore = createPreparationOwnerFixture();
    const service = createRuntimeInvocationPreparation({
      hostedAssistantReasoningEffortOverride: "xhigh",
      invokedContainerNames: [],
      runnerRuntimeEnvSource: {
        CF_VERSION_METADATA: {
          id: "version_1",
        },
        HOSTED_ASSISTANT_MODEL: HOSTED_ASSISTANT_DEFAULT_MODEL,
        HOSTED_ASSISTANT_PROVIDER: "openai",
        HOSTED_ASSISTANT_REASONING_EFFORT: "low",
        OPENAI_API_KEY: "test-openai-key",
      },
      stateStore,
    });
    const token = await stateStore.beginWriteFence({
      runnerContainerName: "member_123--v-version_1",
      userId: TEST_USER_ID,
    });

    const prepared = await service.prepareWithFence({
      input: {
        orchestrationAttemptId: "orchestration_attempt_reasoning_override",
        userId: TEST_USER_ID,
      },
      token,
    });

    expect(
      prepared.job.runtime?.forwardedEnv?.HOSTED_ASSISTANT_REASONING_EFFORT,
    ).toBe("xhigh");
  });

  it("preserves an orchestration-owned assistant block with OpenAI", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW));
    const stateStore = createPreparationOwnerFixture();
    const service = createRuntimeInvocationPreparation({
      invokedContainerNames: [],
      platformAiUsageAllowed: true,
      runnerRuntimeEnvSource: {
        CF_VERSION_METADATA: { id: "version_1" },
        HOSTED_ASSISTANT_MODEL: HOSTED_ASSISTANT_DEFAULT_MODEL,
        HOSTED_ASSISTANT_PROVIDER: "openai",
        OPENAI_API_KEY: "test-openai-key",
      },
      stateStore,
    });
    const token = await stateStore.beginWriteFence({
      runnerContainerName: "member_123--v-version_1",
      userId: TEST_USER_ID,
    });

    const prepared = await service.prepareWithFence({
      input: {
        assistantExecutionBlocked: true,
        orchestrationAttemptId: "orchestration_attempt_blocked_openai",
        processingMode: "system_mailbox",
        userId: TEST_USER_ID,
      },
      token,
    });

    expect(prepared.job.request).toMatchObject({
      assistantExecutionBlocked: true,
      processingMode: "system_mailbox",
    });
    expect(prepared.job.runtime?.forwardedEnv).toMatchObject({
      HOSTED_ASSISTANT_MODEL: HOSTED_ASSISTANT_DEFAULT_MODEL,
      HOSTED_ASSISTANT_PROVIDER: "openai",
    });
  });

  it("narrows a denied managed default wake to model-free system mailbox work", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW));
    const stateStore = createPreparationOwnerFixture();
    const invokedContainerNames: string[] = [];
    const service = createRuntimeInvocationPreparation({
      invokedContainerNames,
      platformAiUsageAllowed: false,
      runnerRuntimeEnvSource: {
        CF_VERSION_METADATA: { id: "version_1" },
        HOSTED_ASSISTANT_MODEL: HOSTED_ASSISTANT_DEFAULT_MODEL,
        HOSTED_ASSISTANT_PROVIDER: "openai",
        OPENAI_API_KEY: "test-openai-key",
      },
      stateStore,
    });
    const token = await stateStore.beginWriteFence({
      runnerContainerName: "member_123--v-version_1",
      userId: TEST_USER_ID,
    });

    const prepared = await service.prepareWithFence({
      input: {
        orchestrationAttemptId: "orchestration_attempt_managed_denied",
        userId: TEST_USER_ID,
      },
      token,
    });
    expect(invokedContainerNames).toEqual([]);
    expect(prepared.job.request.processingMode).toBe("system_mailbox");
    await expect(stateStore.readBoundInvocation({
      userId: TEST_USER_ID,
    })).resolves.toMatchObject({
      platformAiUsageAllowed: false,
    });
  });

  it("keeps a due delivery-only wake on its outbox-owning phase while metered egress stays denied", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW));
    const stateStore = createPreparationOwnerFixture();
    const service = createRuntimeInvocationPreparation({
      invokedContainerNames: [],
      platformAiUsageAllowed: false,
      runnerRuntimeEnvSource: {
        CF_VERSION_METADATA: { id: "version_1" },
        HOSTED_ASSISTANT_MODEL: HOSTED_ASSISTANT_DEFAULT_MODEL,
        HOSTED_ASSISTANT_PROVIDER: "openai",
        OPENAI_API_KEY: "test-openai-key",
      },
      stateStore,
      workspace: {
        createdAt: "2026-06-02T23:59:00.000Z",
        nextWakeAt: "2026-06-02T23:59:59.000Z",
        nextWakeReason: HOSTED_RUNTIME_ASSISTANT_DELIVERY_WAKE_REASON,
        snapshotRef: null,
        updatedAt: "2026-06-02T23:59:59.000Z",
        userId: TEST_USER_ID,
        version: "5",
      },
    });
    const token = await stateStore.beginWriteFence({
      runnerContainerName: "member_123--v-version_1",
      userId: TEST_USER_ID,
    });

    const prepared = await service.prepareWithFence({
      input: {
        orchestrationAttemptId: "orchestration_attempt_delivery_denied",
        userId: TEST_USER_ID,
      },
      token,
    });

    expect(prepared.job.request.processingMode).toBeUndefined();
    expect(prepared.job.request.assistantExecutionBlocked).toBeUndefined();
    await expect(stateStore.readBoundInvocation({
      userId: TEST_USER_ID,
    })).resolves.toMatchObject({
      platformAiUsageAllowed: false,
    });
  });

  it("lets inbox media retention run under a denied allowance while metered egress stays blocked", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW));
    const stateStore = createPreparationOwnerFixture();
    const service = createRuntimeInvocationPreparation({
      invokedContainerNames: [],
      platformAiUsageAllowed: false,
      runnerRuntimeEnvSource: {
        CF_VERSION_METADATA: { id: "version_1" },
        HOSTED_ASSISTANT_MODEL: HOSTED_ASSISTANT_DEFAULT_MODEL,
        HOSTED_ASSISTANT_PROVIDER: "openai",
        OPENAI_API_KEY: "test-openai-key",
      },
      stateStore,
    });
    const token = await stateStore.beginWriteFence({
      runnerContainerName: "member_123--v-version_1",
      userId: TEST_USER_ID,
    });

    // System-mailbox work uses the same denied provider-egress fence as the
    // default runtime path.
    await expect(service.prepareWithFence({
      input: {
        orchestrationAttemptId: "orchestration_attempt_system_mailbox_denied",
        processingMode: "system_mailbox",
        userId: TEST_USER_ID,
      },
      token,
    })).resolves.toMatchObject({
      workspaceVersion: "0",
    });

    await expect(service.prepareWithFence({
      input: {
        orchestrationAttemptId: "orchestration_attempt_retention_denied",
        processingMode: "inbox_media_retention",
        userId: TEST_USER_ID,
      },
      token,
    })).resolves.toMatchObject({
      workspaceVersion: "0",
    });

    const validation = await stateStore.readBoundInvocation({
      userId: TEST_USER_ID,
    });
    expect(validation).toMatchObject({
      platformAiUsageAllowed: false,
    });
  });

  it("fails closed when runtime invocation parses a different user from the write-fence token name", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW));
    const stateStore = createPreparationOwnerFixture();
    const invokedContainerNames: string[] = [];
    const service = createRuntimeInvocationPreparation({
      invokedContainerNames,
      runnerRuntimeEnvSource: {
        CF_VERSION_METADATA: {
          id: "version_1",
        },
        HOSTED_ASSISTANT_PROVIDER: "openai",
        OPENAI_API_KEY: "test-openai-key",
      },
      stateStore,
    });
    const token = await stateStore.beginWriteFence({
      runnerContainerName: "member_456--v-version_1",
      userId: TEST_USER_ID,
    });

    await expect(service.prepareWithFence({
      input: {
        orchestrationAttemptId: "orchestration_attempt_1",
        userId: TEST_USER_ID,
      },
      token,
    })).rejects.toThrow(
      "Hosted runner container identity did not match the runtime invocation user.",
    );
    expect(invokedContainerNames).toEqual([]);
  });

  it("accepts an opaque standby target only after its durable binding proves the exact member", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW));
    const stateStore = createPreparationOwnerFixture();
    const slotName =
      "standby--v-release_1--0123456789abcdef0123456789abcdef";
    const readStandbySlotBinding = vi.fn<
      HostedStandbyRunnerContainerStubLike["readStandbySlotBinding"]
    >(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return {
        claimId: "standby-claim-12345678-1234-4123-8123-123456789abc",
        releaseId: "release_1",
        region: HOSTED_STANDBY_REGION,
        slotName,
        state: "bound",
        userId: TEST_USER_ID,
      };
    });
    const service = createRuntimeInvocationPreparation({
      invokedContainerNames: [],
      runnerRuntimeEnvSource: {
        CF_VERSION_METADATA: { id: "release_1" },
        HOSTED_ASSISTANT_PROVIDER: "openai",
        OPENAI_API_KEY: "test-openai-key",
      },
      standbyContainerNamespace: createStandbyNamespace({
        readStandbySlotBinding,
        slotName,
        userId: TEST_USER_ID,
      }),
      stateStore,
    });
    await stateStore.reserveRunnerContainerStopTarget({ runnerContainerName: slotName, userId: TEST_USER_ID });
    const token = await stateStore.beginWriteFence({
      runnerContainerName: slotName,
      userId: TEST_USER_ID,
    });

    const prepared = service.prepareWithFence({
      commandBudget: { deadlineAtMs: Date.now() + 1_000 },
      input: {
        orchestrationAttemptId: "orchestration_attempt_1",
        userId: TEST_USER_ID,
      },
      token,
    });
    await vi.waitFor(() => expect(readStandbySlotBinding).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(300);
    await expect(prepared).resolves.toMatchObject({ runnerContainerName: slotName });

    const mismatchedService = createRuntimeInvocationPreparation({
      invokedContainerNames: [],
      runnerRuntimeEnvSource: {
        CF_VERSION_METADATA: { id: "release_1" },
        HOSTED_ASSISTANT_PROVIDER: "openai",
        OPENAI_API_KEY: "test-openai-key",
      },
      standbyContainerNamespace: createStandbyNamespace({
        slotName,
        userId: "member_456",
      }),
      stateStore,
    });
    await expect(mismatchedService.prepareWithFence({
      input: {
        orchestrationAttemptId: "orchestration_attempt_2",
        userId: TEST_USER_ID,
      },
      token,
    })).rejects.toThrow(
      "Hosted standby slot binding did not match the runtime invocation user.",
    );
  });

});

async function createTestRunnerStores(userId: string): Promise<RunnerUserStores> {
  const cryptoContext = await createTestHostedRuntimeCryptoContext(userId);
  const rootKeyId = "udrk:runtime:test-root";
  const rootKey = getTestHostedRuntimeRootKey("runtime");
  return {
    crypto: {
      cacheMaxAgeMs: 60_000,
      cryptoContextVersion: null,
      domain: "runtime",
      envelope: cryptoContext.envelopes.runtime,
      fetchedAtMs: Date.now(),
      keysById: { [rootKeyId]: rootKey },
      resolveKeyById: async (keyId) => keyId === rootKeyId ? rootKey : null,
      rootKey,
      rootKeyId,
    },
    readRunnerSecrets: async () => ({}),
    userId,
  };
}

function createRuntimeInvocationPreparation(input: {
  allowedRunnerSecretKeys?: string;
  loadRunnerStores?: (userId: string) => Promise<RunnerUserStores>;
  runnerContainerNamespace?: HostedExecutionContainerNamespaceLike;
  beforeWorkspaceRead?: () => Promise<void>;
  hostedAssistantPriorityUntil?: string;
  hostedAssistantModelOverride?: HostedAssistantModelOverride;
  hostedAssistantReasoningEffortOverride?: HostedAssistantReasoningEffortOverride;
  hostedAssistantSubagentModelOverridesAllowed?: boolean;
  invokedContainerNames: string[];
  platformAiUsageAllowed?: boolean;
  runnerRuntimeEnvSource: Readonly<Record<string, unknown>>;
  standbyContainerNamespace?: HostedStandbyRunnerContainerNamespaceLike;
  stateStore: ReturnType<typeof createPreparationOwnerFixture>;
  workspace?: HostedWorkspaceState | null;
}): RuntimeInvocationPreparation {
  return new RuntimeInvocationPreparation({
    assertWorkspaceBelongsToRunnerUser(workspace, userId) {
      if (workspace && workspace.userId !== userId) {
        throw new Error("Workspace belonged to a different user.");
      }
    },
    env: { ...createHostedExecutionEnvironment(), allowedRunnerSecretKeys: input.allowedRunnerSecretKeys ?? null },
    readHostedWorkspaceFromWeb: async () => {
      await input.beforeWorkspaceRead?.();
      return ({
      fetchedAt: FIXED_NOW,
      ...(input.hostedAssistantPriorityUntil
        ? { hostedAssistantPriorityUntil: input.hostedAssistantPriorityUntil }
        : {}),
      ...(input.platformAiUsageAllowed === undefined
        ? {}
        : { platformAiUsageAllowed: input.platformAiUsageAllowed }),
      ...(input.hostedAssistantModelOverride
        ? { hostedAssistantModelOverride: input.hostedAssistantModelOverride }
        : {}),
      ...(input.hostedAssistantReasoningEffortOverride
        ? {
            hostedAssistantReasoningEffortOverride:
              input.hostedAssistantReasoningEffortOverride,
          }
        : {}),
      ...(input.hostedAssistantSubagentModelOverridesAllowed === undefined
        ? {}
        : {
            hostedAssistantSubagentModelOverridesAllowed:
              input.hostedAssistantSubagentModelOverridesAllowed,
          }),
      workspace: input.workspace ?? null,
      });
    },
    runnerContainerNamespace: input.runnerContainerNamespace ?? createHostedRunnerContainerNamespaceRouter({
      RUNNER_CONTAINER: createRunnerContainerNamespace({ invokedContainerNames: input.invokedContainerNames }),
      STANDBY_RUNNER_CONTAINER: input.standbyContainerNamespace ?? null,
    }),
    runnerRuntimeEnvSource: input.runnerRuntimeEnvSource,
    loadRunnerStores: input.loadRunnerStores ?? createTestRunnerStores,
    bindInvocation: input.stateStore.bindInvocation,
  });
}

function createStandbyNamespace(input: {
  readStandbySlotBinding?: HostedStandbyRunnerContainerStubLike["readStandbySlotBinding"];
  resolveRetainedStandbySlot?: HostedStandbyRunnerContainerStubLike[
    "resolveRetainedStandbySlot"
  ];
  slotName: string;
  userId: string;
}): HostedStandbyRunnerContainerNamespaceLike {
  return {
    getByName(name) {
      return {
        async bindStandbySlot(binding) {
          return { bound: true, ...binding };
        },
        async destroyInstance() {},
        async invoke() {
          throw new Error("Invocation was not expected in this test.");
        },
        async prepareStandbySlot(preparation) {
          return { prepared: true, ...preparation };
        },
        async readStandbySlotBinding() {
          if (input.readStandbySlotBinding) {
            return await input.readStandbySlotBinding();
          }
          return {
            claimId: "standby-claim-12345678-1234-4123-8123-123456789abc",
            releaseId: "release_1",
            region: HOSTED_STANDBY_REGION,
            slotName: input.slotName,
            state: "bound" as const,
            userId: input.userId,
          };
        },
        async readStandbySlotCoordinatorState() {
          return {
            coordinatorOwned: false,
            releaseId: "release_1",
            slotName: input.slotName,
            state: "bound" as const,
          };
        },
        async resolveRetainedStandbySlot(resolution) {
          if (input.resolveRetainedStandbySlot) {
            return await input.resolveRetainedStandbySlot(resolution);
          }
          return {
            claimId: "standby-claim-12345678-1234-4123-8123-123456789abc",
            releaseId: resolution.currentReleaseId,
            region: resolution.region,
            slotName: resolution.slotName,
            state: "bound" as const,
            userId: resolution.userId,
          };
        },
        async retireStandbySlot() {
          return { retired: true } as const;
        },
        async smokeHealth() {
          return {
            ok: true,
            runnerBundle: null,
            service: "test",
            status: 200,
          };
        },
      };
    },
  };
}

function createHostedExecutionEnvironment() {
  return readHostedExecutionEnvironment(createHostedExecutionTestEnv({
    HOSTED_EXECUTION_RUNNER_IDLE_TTL_MS: "54000",
    HOSTED_EXECUTION_RUNNER_COMMIT_TIMEOUT_MS: "35000",
  }));
}

function createRunnerContainerNamespace(input: {
  ensuredContainerNames?: string[];
  invokedContainerNames?: string[];
  readyContainerNames?: string[];
}): HostedExecutionContainerNamespaceLike {
  const stubs = new Map<string, HostedExecutionContainerStubLike>();
  return {
    getByName(name) {
      const existing = stubs.get(name);
      if (existing) return existing;
      const stub = createRunnerContainerStub({
        ensuredContainerNames: input.ensuredContainerNames,
        name,
        invokedContainerNames: input.invokedContainerNames,
        readyContainerNames: input.readyContainerNames,
      });
      stubs.set(name, stub);
      return stub;
    },
  };
}

function createRunnerContainerStub(input: {
  ensuredContainerNames?: string[];
  invokedContainerNames?: string[];
  name: string;
  readyContainerNames?: string[];
}): HostedExecutionContainerStubLike {
  const bindings = new RunnerSlotBindingStore(createTestSqlStorage());
  let warm = false;
  return {
    async bindStandbySlot(claim) {
      bindings.initialize(claim);
      bindings.bind(claim);
      return { bound: true, ...claim };
    },
    async prepareStandbySlot(preparation) {
      bindings.initialize(preparation);
      warm = true;
      return { prepared: true, ...preparation };
    },
    async readStandbySlotBinding() { return bindings.read(); },
    async readStandbySlotCoordinatorState() {
      const binding = bindings.read();
      return { coordinatorOwned: binding.userId === null, releaseId: binding.releaseId, slotName: binding.slotName, state: binding.state };
    },
    async resolveRetainedStandbySlot(request) {
      const binding = bindings.read();
      if (binding.state === "bound" && warm && binding.releaseId === request.currentReleaseId) return binding;
      bindings.beginRetirement(binding.claimId === null ? {} : { claimId: binding.claimId });
      bindings.finishRetirement();
      return bindings.read();
    },
    async retireStandbySlot(request) {
      const binding = bindings.read();
      bindings.beginRetirement(request.claimId ? { claimId: request.claimId } : binding.claimId ? { claimId: binding.claimId } : {});
      bindings.finishRetirement();
      warm = false;
      return { retired: true };
    },
    destroyInstance: async () => { warm = false; },
    ensureReadyForProcessing: async () => {
      warm = true;
      input.readyContainerNames?.push(input.name);
      return { kind: "ready" };
    },
    ...(input.ensuredContainerNames
      ? {
          ensureProcessing: async () => {
            input.ensuredContainerNames?.push(input.name);
            return {
              action: "already_running",
              kind: "accepted",
            };
          },
        }
      : {}),
    invoke: async () => {
      input.invokedContainerNames?.push(input.name);
      return {
        nextWakeAt: null,
        status: "idle",
      };
    },
    smokeHealth: async () => ({
      ok: true,
      runnerBundle: null,
      service: "runner",
      status: 200,
    }),
  };
}


function createVoidGate(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function createPreparationOwnerFixture() {
  let token: RunnerWriteFenceToken | null = null;
  let bound: { platformAiUsageAllowed: boolean | null } | null = null;
  return {
    reserveRunnerContainerStopTarget: async (_input: { runnerContainerName: string; userId: string }) => true,
    async beginWriteFence(input: { runnerContainerName?: string; userId: string; processingMode?: RunnerWriteFenceToken["processingMode"] }): Promise<RunnerWriteFenceToken> {
      token = { attemptId: "synthetic-attempt", generation: "1", kind: "runtime", processingMode: input.processingMode ?? "default", runnerContainerName: input.runnerContainerName ?? null, startedAt: FIXED_NOW, userId: input.userId, workspaceVersion: null };
      return token;
    },
    readWriteFenceToken: async (_userId?: string) => token,
    bindInvocation: async (input: Parameters<ConstructorParameters<typeof RuntimeInvocationPreparation>[0]["bindInvocation"]>[0]) => {
      bound = input;
      token = { ...input.token, workspaceVersion: input.workspaceVersion, processingMode: input.processingMode ?? input.token.processingMode };
      return token;
    },
    readBoundInvocation: async (_input: unknown) => bound,
  };
}

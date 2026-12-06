import * as runtimeOwnerClient from "../src/runtime-owner-client.ts";
import type { HostedRuntimeOwnerResponse } from "@murphai/hosted-execution/runtime-owner";
import { SmallRunnerContainer } from "../src/standby-runner-container.js";
import { RunnerSlotBindingStore } from "../src/runner-slot-binding.js";
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HOSTED_RUNTIME_ARCHITECTURE_VERSION } from "../src/hosted-runtime-architecture.js";
import { destroyHostedExecutionContainer, RunnerContainer } from "../src/runner-container.js";
import {
  HOSTED_RUNNER_REGION,
  HOSTED_STANDBY_LOCATION_HINT,
  HOSTED_STANDBY_ORPHAN_GRACE_MS,
  HOSTED_STANDBY_READY_TIMEOUT_MS,
  HOSTED_STANDBY_REGION,
  HOSTED_STANDBY_RETRY_MS,
  createHostedRunnerContainerNamespaceRouter,
  createHostedRunnerSlotName,
  createHostedStandbyClaimId,
  createHostedStandbySlotName,
  isHostedStandbyQuietWindow,
  isHostedStandbySlotName,
  readHostedStandbyMode,
  readHostedStandbyTarget,
  resolveHostedStandbyCoordinatorName,
  resolveHostedStandbyEffectiveTarget,
  type HostedStandbyRunnerContainerStubLike,
  type HostedStandbySlotBinding,
} from "../src/standby-runner-contract.js";
import {
  HOSTED_STANDBY_INVENTORY_ANALYTICS_SCHEMA,
  StandbyRunnerCoordinatorDurableObject,
} from "../src/worker/standby-runner-coordinator-durable-object.js";
import type { WorkerAnalyticsEngineDatasetLike } from "../src/worker-contracts.js";
import { handleStandbyRunnerScheduled } from "../src/worker/index.js";
import { handleTestEnsureStandbyReadyRoute } from "../src/worker/route-handlers/test-standby.js";
import {
  HostedLocalTestStandbyRunnerContainer,
} from "../src/hosted-local-test/standby-runner-container.js";
import {
  HostedLocalTestStandbyRunnerCoordinatorDurableObject,
  resolveHostedLocalTestStandbyTarget,
} from "../src/hosted-local-test/standby-runner-coordinator.js";
import type {
  DurableObjectSqlCursorLike,
  DurableObjectSqlStorageLike,
  DurableObjectSqlValue,
  DurableObjectStateLike,
} from "../src/user-runner/types.js";

const RELEASE_ID = "release_1";
const BUNDLE_FINGERPRINT = "bundle-fingerprint";
const SOURCE_FINGERPRINT = "source-fingerprint";
const CLAIMED_AT_MS = Date.UTC(2026, 7, 31, 12);
const ACTIVE_IMAGE = { bank: "primary", id: RELEASE_ID, bundleFingerprint: "a".repeat(64), sourceFingerprint: "b".repeat(64) };
const CANDIDATE_IMAGE = { ...ACTIVE_IMAGE, bundleFingerprint: "c".repeat(64), sourceFingerprint: "d".repeat(64), image: `registry.example.test/runner@sha256:${"e".repeat(64)}` };
const TRANSITION_ENV = {
  HOSTED_EXECUTION_RUNNER_DEPLOYMENT: JSON.stringify({ active: ACTIVE_IMAGE, candidate: CANDIDATE_IMAGE, previous: null }),
};

beforeEach(() => {
  // Keep non-schedule tests deterministic even when CI runs between 01:00 and
  // 06:00 America/New_York; schedule tests override the system clock explicitly.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(CLAIMED_AT_MS);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("hosted standby contract", () => {
  it("parses rollout modes strictly and creates opaque release-scoped identities", () => {
    expect(readHostedStandbyMode({})).toBe("off");
    expect(readHostedStandbyMode({ HOSTED_EXECUTION_STANDBY_MODE: "shadow" }))
      .toBe("shadow");
    expect(readHostedStandbyMode({ HOSTED_EXECUTION_STANDBY_MODE: "allocate" }))
      .toBe("allocate");
    expect(() => readHostedStandbyMode({ HOSTED_EXECUTION_STANDBY_MODE: "on" }))
      .toThrow("must be off, shadow, or allocate");

    const slotName = createHostedStandbySlotName(RELEASE_ID);
    expect(isHostedStandbySlotName(slotName)).toBe(true);
    expect(slotName).not.toContain("member");
    expect(resolveHostedStandbyCoordinatorName({
      releaseId: RELEASE_ID,
      region: HOSTED_STANDBY_REGION,
    })).toBe("standby-coordinator--v-release_1--r-enam");
  });

  it("applies the 01:00-06:00 America/New_York quiet window across EST, EDT, and DST transitions", () => {
    const cases: Array<[string, boolean]> = [
      // EST (UTC-5)
      ["2026-01-15T05:00:00Z", false], // 00:00 EST
      ["2026-01-15T05:59:59Z", false], // 00:59 EST
      ["2026-01-15T06:00:00Z", true],  // 01:00 EST
      ["2026-01-15T10:59:59Z", true],  // 05:59 EST
      ["2026-01-15T11:00:00Z", false], // 06:00 EST
      // EDT (UTC-4)
      ["2026-07-15T04:00:00Z", false], // 00:00 EDT
      ["2026-07-15T04:59:59Z", false], // 00:59 EDT
      ["2026-07-15T05:00:00Z", true],  // 01:00 EDT
      ["2026-07-15T09:59:59Z", true],  // 05:59 EDT
      ["2026-07-15T10:00:00Z", false], // 06:00 EDT
      // Spring-forward (2026-03-08: 01:59 EST -> 03:00 EDT)
      ["2026-03-08T05:59:59Z", false], // 00:59 EST
      ["2026-03-08T06:00:00Z", true],  // 01:00 EST
      ["2026-03-08T07:00:00Z", true],  // 03:00 EDT
      ["2026-03-08T09:59:59Z", true],  // 05:59 EDT
      ["2026-03-08T10:00:00Z", false], // 06:00 EDT
      // Fall-back (2026-11-01: 01:00 EDT repeated as 01:00 EST)
      ["2026-11-01T04:59:59Z", false], // 00:59 EDT
      ["2026-11-01T05:00:00Z", true],  // 01:00 EDT
      ["2026-11-01T06:00:00Z", true],  // 01:00 EST
      ["2026-11-01T10:59:59Z", true],  // 05:59 EST
      ["2026-11-01T11:00:00Z", false], // 06:00 EST
    ];
    for (const [iso, expectedQuiet] of cases) {
      const nowMs = Date.parse(iso);
      expect(isHostedStandbyQuietWindow(nowMs), iso).toBe(expectedQuiet);
      expect(resolveHostedStandbyEffectiveTarget({
        HOSTED_EXECUTION_STANDBY_MODE: "allocate",
        HOSTED_EXECUTION_STANDBY_TARGET: "2",
      }, nowMs), iso).toBe(expectedQuiet ? 0 : 2);
      expect(resolveHostedStandbyEffectiveTarget({
        HOSTED_EXECUTION_STANDBY_MODE: "shadow",
        HOSTED_EXECUTION_STANDBY_TARGET: "1",
      }, nowMs), iso).toBe(expectedQuiet ? 0 : 1);
      expect(resolveHostedStandbyEffectiveTarget({
        HOSTED_EXECUTION_STANDBY_MODE: "off",
        HOSTED_EXECUTION_STANDBY_TARGET: "2",
      }, nowMs), iso).toBe(0);
    }
    const quietMs = Date.parse("2026-01-15T07:00:00Z"); // 02:00 EST
    expect(() => resolveHostedStandbyEffectiveTarget({
      HOSTED_EXECUTION_STANDBY_MODE: "invalid",
      HOSTED_EXECUTION_STANDBY_TARGET: "2",
    }, quietMs)).toThrow("must be off, shadow, or allocate");
    expect(() => resolveHostedStandbyEffectiveTarget({
      HOSTED_EXECUTION_STANDBY_MODE: "allocate",
      HOSTED_EXECUTION_STANDBY_TARGET: "99",
    }, quietMs)).toThrow("integer from 0 to 32");
  });

  it("routes only opaque standby names through the standby namespace", () => {
    const exactStub = createSlotStub("exact");
    const standbyStub = createSlotStub("standby");
    const exactGet = vi.fn(() => exactStub);
    const standbyGet = vi.fn(() => standbyStub);
    const router = createHostedRunnerContainerNamespaceRouter({
      RUNNER_CONTAINER: { getByName: exactGet },
      STANDBY_RUNNER_CONTAINER: { getByName: standbyGet },
    });
    if (!router) {
      throw new Error("Expected a routed container namespace.");
    }
    const standbyName = createHostedStandbySlotName(RELEASE_ID);

    expect(router.getByName("member_123")).toBe(exactStub);
    expect(router.getByName(standbyName)).toBe(standbyStub);
    expect(exactGet).toHaveBeenCalledWith("member_123");
    expect(standbyGet).toHaveBeenCalledWith(standbyName, {
      locationHint: HOSTED_STANDBY_LOCATION_HINT,
    });
  });
});

describe("standby health observation", () => {
  it.each(["onStop", "onError"] as const)("%s reports pristine standby loss without waiting for the coordinator", async (hook) => {
    const gate = createDeferred<void>();
    const reportStandbySlotStopped = vi.fn(async () => {
      await gate.promise;
      throw new Error("synthetic report rejection");
    });
    const getByName = vi.fn(() => ({ reportStandbySlotStopped }));
    const h = createStandbyContainerHarness({
      environment: { STANDBY_COORDINATOR: { getByName } },
    });
    const identity = { slotName: h.slotName, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION };
    await h.container.prepareStandbySlot({ ...identity, timeoutMs: 1_000 });
    h.setNativeStatus("stopped");
    const error = new Error("synthetic container loss");
    if (hook === "onError") expect(() => h.container.onError(error)).toThrow(error);
    else expect(() => h.container.onStop({ exitCode: 137, reason: "runtime_signal" })).not.toThrow();
    expect(getByName).toHaveBeenCalledExactlyOnceWith(
      resolveHostedStandbyCoordinatorName(identity),
      { locationHint: HOSTED_STANDBY_LOCATION_HINT },
    );
    expect(reportStandbySlotStopped).toHaveBeenCalledExactlyOnceWith(identity);
    gate.resolve(undefined);
    await expect(h.flushWaitUntil()).resolves.toBeUndefined();
  });

  it.each(["bound", "retiring", "retired", "small", "uninitialized", "no namespace"] as const)(
    "does not report container loss for %s slots", async (kind) => {
      const reportStandbySlotStopped = vi.fn(async () => {});
      const getByName = vi.fn(() => ({ reportStandbySlotStopped }));
      const h = createStandbyContainerHarness({
        ...(kind === "small" ? {
          containerClass: SmallRunnerContainer,
          slotName: `runner-small--v-${RELEASE_ID}--${"a".repeat(32)}`,
          unbound: true,
        } : {}),
        environment: kind === "no namespace" ? {} : { STANDBY_COORDINATOR: { getByName } },
      });
      const identity = { slotName: h.slotName, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION };
      if (kind !== "uninitialized" && kind !== "small") {
        await h.container.prepareStandbySlot({ ...identity, timeoutMs: 1_000 });
        if (kind === "bound") {
          await h.container.bindStandbySlot({ ...identity, claimId: createHostedStandbyClaimId(), userId: "member_bound" });
        } else if (kind === "retiring") {
          h.destroy.mockRejectedValueOnce(new Error("synthetic pending retirement"));
          await expect(h.container.retireStandbySlot({})).rejects.toThrow("failed to destroy cleanly");
        } else if (kind === "retired") {
          await h.container.retireStandbySlot({});
        }
      }
      h.container.onStop({ exitCode: 0, reason: "exit" });
      const error = new Error("synthetic container loss");
      expect(() => h.container.onError(error)).toThrow(error);
      await h.flushWaitUntil();
      expect(getByName).not.toHaveBeenCalled();
      expect(reportStandbySlotStopped).not.toHaveBeenCalled();
    },
  );

  it("binds through the real lifecycle owner while a native health request is pending", async () => {
    const h = createStandbyContainerHarness();
    const identity = { slotName: h.slotName, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION };
    await h.container.prepareStandbySlot({ ...identity, timeoutMs: 1_000 });
    const gate = createDeferred<Response>();
    h.nativeFetch.mockImplementationOnce(() => gate.promise);
    h.containerFetch.mockClear();
    h.startAndWaitForPorts.mockClear();
    const check = h.container.prepareStandbySlot({ ...identity, timeoutMs: 1_000, recheck: true });
    await until(() => h.nativeFetch.mock.results.some((result) => result.value === gate.promise));
    await h.container.bindStandbySlot({ ...identity, claimId: createHostedStandbyClaimId(), userId: "member_recheck" });
    assert.equal((await h.container.readStandbySlotBinding()).state, "bound");
    gate.resolve(new Response(JSON.stringify(createStandbyHealth())));
    await check;
    expect(h.containerFetch).not.toHaveBeenCalled();
    expect(h.startAndWaitForPorts).not.toHaveBeenCalled();
    expect(h.destroy).not.toHaveBeenCalled();
  });

  it("does not restart a stopped standby during a recheck", async () => {
    const h = createStandbyContainerHarness();
    const identity = { slotName: h.slotName, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION };
    await h.container.prepareStandbySlot({ ...identity, timeoutMs: 1_000 });
    h.setNativeStatus("stopped");
    h.startAndWaitForPorts.mockClear();
    h.containerFetch.mockClear();
    await expect(h.container.prepareStandbySlot({ ...identity, timeoutMs: 1_000, recheck: true }))
      .rejects.toThrow("not eligible for recheck");
    expect(h.startAndWaitForPorts).not.toHaveBeenCalled();
    expect(h.containerFetch).not.toHaveBeenCalled();
    expect(h.destroy).not.toHaveBeenCalled();
  });
});

describe("retained small namespace", () => {
  const slotName = `runner-small--v-${RELEASE_ID}--${"a".repeat(32)}`;
  const owner = { claimId: "standby-claim-12345678-1234-4123-8123-123456789abc", userId: "member_retained" };
  const identity = { slotName, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION };

  it("rejects fresh preparation and binding without starting a container", async () => {
    const h = createStandbyContainerHarness({ containerClass: SmallRunnerContainer, slotName });
    await expect(h.container.prepareStandbySlot({ ...identity, timeoutMs: 1000 })).rejects.toThrow("drain-only");
    await expect(h.container.bindStandbySlot({ ...identity, ...owner })).rejects.toThrow("drain-only");
    expect(h.startAndWaitForPorts).not.toHaveBeenCalled();
  });

  it("preserves the exact persisted binding and retires it through the existing owner", async () => {
    const h = createStandbyContainerHarness({ containerClass: SmallRunnerContainer, slotName, bound: owner });
    await expect(h.container.bindStandbySlot({ ...identity, ...owner })).resolves.toMatchObject({ bound: true });
    await expect(h.container.bindStandbySlot({ ...identity, ...owner, userId: "member_other" })).rejects.toThrow("another claim");
    await expect(h.container.retireStandbySlot({ target: { slotName, userId: owner.userId } })).resolves.toEqual({ retired: true });
    await expect(h.container.readStandbySlotBinding()).resolves.toMatchObject({ state: "retired", userId: null });
    expect(h.startAndWaitForPorts).not.toHaveBeenCalled();
  });

  it("withdraws an unbound pending target and fences a late bind", async () => {
    const h = createStandbyContainerHarness({ containerClass: SmallRunnerContainer, slotName });
    await expect(h.container.retireStandbySlot({ target: { slotName, userId: owner.userId } })).resolves.toEqual({ retired: true });
    await expect(h.container.bindStandbySlot({ ...identity, ...owner })).rejects.toThrow("drain-only");
    expect(h.startAndWaitForPorts).not.toHaveBeenCalled();
  });

  it("routes persisted names only to their original namespace and allocates ordinary names", () => {
    const small = createSlotStub(slotName), regular = createSlotStub("regular");
    const exactGet = vi.fn(() => regular), smallGet = vi.fn(() => small);
    const router = createHostedRunnerContainerNamespaceRouter({ RUNNER_CONTAINER: { getByName: exactGet }, SMALL_RUNNER_CONTAINER: { getByName: smallGet }, STANDBY_RUNNER_CONTAINER: null })!;
    expect(router.getByName(slotName)).toBe(small);
    expect(exactGet).not.toHaveBeenCalled();
    expect(router.getByName(createHostedRunnerSlotName(RELEASE_ID))).toBe(regular);
    const missing = createHostedRunnerContainerNamespaceRouter({ RUNNER_CONTAINER: { getByName: exactGet }, STANDBY_RUNNER_CONTAINER: null })!;
    expect(() => missing.getByName(slotName)).toThrow("binding is unavailable");
    expect(exactGet).toHaveBeenCalledOnce();
  });
});

describe("RunnerContainer slot lifecycle", () => {
  it.each([["active", ACTIVE_IMAGE], ["candidate", CANDIDATE_IMAGE]] as const)(
    "prepares the exact %s image through both health gates and keeps one-time member binding",
    async (_name, image) => {
      const h = createStandbyContainerHarness({
        environment: TRANSITION_ENV,
        healthOverrides: () => ({ runnerBundle: image }),
      });
      const prepare = { releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION, slotName: h.slotName, timeoutMs: 75_000 };
      await expect(h.container.prepareStandbySlot(prepare)).resolves.toMatchObject({ prepared: true, runnerImage: { bundleFingerprint: image.bundleFingerprint, sourceFingerprint: image.sourceFingerprint } });
      expect(h.destroy).not.toHaveBeenCalled();
      expect(h.startAndWaitForPorts).not.toHaveBeenCalled();
      await expect(h.container.readStandbySlotBinding()).resolves.toMatchObject({ state: "unbound", userId: null });
      const binding = { ...prepare, claimId: createHostedStandbyClaimId(), userId: "member_transition" };
      await expect(h.container.bindStandbySlot(binding)).resolves.toMatchObject({ bound: true });
      await expect(h.container.bindStandbySlot(binding)).resolves.toMatchObject({ bound: true });
      await expect(h.container.bindStandbySlot({ ...binding, claimId: createHostedStandbyClaimId(), userId: "member_other" }))
        .rejects.toThrow("already bound to another claim");
      await expect(h.container.ensureReadyForProcessing({ userId: "member_other", timeoutMs: 1_000 }))
        .rejects.toThrow("not bound to the runtime user");
      await expect(h.container.prepareStandbySlot(prepare)).rejects.toThrow("not eligible");
    },
  );

  it.each([
    ["old bundle/new source", { bundleFingerprint: ACTIVE_IMAGE.bundleFingerprint, sourceFingerprint: CANDIDATE_IMAGE.sourceFingerprint }],
    ["new bundle/old source", { bundleFingerprint: CANDIDATE_IMAGE.bundleFingerprint, sourceFingerprint: ACTIVE_IMAGE.sourceFingerprint }],
    ["unknown pair", { bundleFingerprint: "8".repeat(64), sourceFingerprint: "9".repeat(64) }],
    ["missing bundle", { sourceFingerprint: CANDIDATE_IMAGE.sourceFingerprint }],
    ["missing source", { bundleFingerprint: CANDIDATE_IMAGE.bundleFingerprint }],
    ["missing image", undefined],
  ])("rejects %s in the final pristine proof even after ordinary health passed", async (_name, runnerBundle) => {
    const h = createStandbyContainerHarness({
      environment: TRANSITION_ENV,
      healthOverrides: (read) => ({ runnerBundle: read === 1 ? CANDIDATE_IMAGE : runnerBundle }),
    });
    await expect(h.container.prepareStandbySlot({ releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION,
      slotName: h.slotName, timeoutMs: 75_000 }))
      .rejects.toThrow("pristine readiness proof: runner_image_fingerprints");
    expect(h.startAndWaitForPorts).not.toHaveBeenCalled();
  });

  it.each([
    ["active_job_count", { activeJobCount: 1 }],
    ["poisoned", { poisoned: true }],
    ["workspace_invocation_accepted_count", { workspaceInvocationAcceptedCount: 1 }],
    ["hosted_runtime_architecture_version", { hostedRuntimeArchitectureVersion: "other" }],
    ["hosted_worker_release_id", { hostedWorkerReleaseId: "other" }],
  ] as const)("preserves the %s pristine gate during a transition", async (check, health) => {
    const h = createStandbyContainerHarness({
      environment: TRANSITION_ENV,
      healthOverrides: (read) => ({ runnerBundle: ACTIVE_IMAGE, ...(read === 1 ? {} : health) }),
    });
    await expect(h.container.prepareStandbySlot({ releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION,
      slotName: h.slotName, timeoutMs: 75_000 })).rejects.toThrow(check);
  });

  it.each([undefined, "", " "])("requires configured fingerprints even when the health pair is absent (%s)", async (missing) => {
    const h = createStandbyContainerHarness({
      environment: { HOSTED_EXECUTION_RUNNER_BUNDLE_FINGERPRINT: missing, HOSTED_EXECUTION_RUNNER_SOURCE_FINGERPRINT: missing },
      healthOverrides: () => ({ runnerBundle: undefined }),
    });
    await expect(h.container.prepareStandbySlot({ releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION,
      slotName: h.slotName, timeoutMs: 75_000 })).rejects.toThrow("is required for hosted standby readiness");
  });

  it("reproves an unbound slot on the candidate image after native stop without changing its allocation identity", async () => {
    let image = ACTIVE_IMAGE;
    const h = createStandbyContainerHarness({ environment: TRANSITION_ENV, healthOverrides: () => ({ runnerBundle: image }) });
    const input = { releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION, slotName: h.slotName, timeoutMs: 75_000 };
    await h.container.prepareStandbySlot(input);
    image = CANDIDATE_IMAGE;
    h.setNativeStatus("stopped");
    h.container.onStop({ exitCode: 0, reason: "exit" });
    await expect(h.container.prepareStandbySlot(input)).resolves.toMatchObject({ prepared: true, slotName: h.slotName });
    expect(h.startAndWaitForPorts).toHaveBeenCalledOnce();
    expect(h.destroy).not.toHaveBeenCalled();
    await expect(h.container.readStandbySlotBinding()).resolves.toMatchObject({ state: "unbound", userId: null, releaseId: RELEASE_ID });
  });

  it("keeps the previous bank drain-only even when its image is valid", async () => {
    const active = { ...CANDIDATE_IMAGE, bank: "next", id: "next-active" };
    const h = createStandbyContainerHarness({ environment: {
      HOSTED_EXECUTION_RUNNER_DEPLOYMENT: JSON.stringify({ active, candidate: null, previous: ACTIVE_IMAGE }),
    }, healthOverrides: () => ({ runnerBundle: ACTIVE_IMAGE }) });
    await expect(h.container.prepareStandbySlot({ releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION,
      slotName: h.slotName, timeoutMs: 75_000 })).rejects.toThrow("Previous runner inventory is drain-only");
    await expect(h.container.bindStandbySlot({ releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION,
      slotName: h.slotName, claimId: createHostedStandbyClaimId(), userId: "member_previous" }))
      .rejects.toThrow("Only the active runner release");
    expect(h.startAndWaitForPorts).not.toHaveBeenCalled();
  });

  it("uses SIGTERM for the hosted-local shutdown checkpoint control", async () => {
    const stop = vi.fn(async () => undefined);
    const container: HostedLocalTestStandbyRunnerContainer = Object.create(
      HostedLocalTestStandbyRunnerContainer.prototype,
    );
    Object.defineProperty(container, "stop", { value: stop });

    await expect(container.beginShutdownCheckpointGracefulStopForTest({
      userId: "member_shutdown_checkpoint_signal",
    })).resolves.toEqual({ ok: true });
    expect(stop).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledWith("SIGTERM");
  });

  it.each(["ENAM", "WEUR", "APAC", "REGN"])(
    "prepares global inventory when native placement is %s",
    async (healthRegion) => {
      const harness = createStandbyContainerHarness({ healthRegion });
      await expect(harness.container.prepareStandbySlot({
        releaseId: RELEASE_ID,
        region: HOSTED_RUNNER_REGION,
        slotName: harness.slotName,
        timeoutMs: 75_000,
      })).resolves.toMatchObject({ prepared: true, region: HOSTED_RUNNER_REGION });
    },
  );

  it.each(["running", "stopped"])("prepares a %s container through ordinary health while hydration is pending", async (nativeStatus) => {
    const harness = createStandbyContainerHarness({ nativeStatus,
      healthOverrides: () => ({ heavyRuntimeHydrationStatus: "pending", heavyRuntimeHydrationCompletedAtEpochMs: null }),
    });
    const slotName = harness.slotName;
    const prepared = await harness.container.prepareStandbySlot({
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      timeoutMs: 75_000,
    });

    expect(prepared).toEqual({
      prepared: true,
      runnerImage: { bundleFingerprint: BUNDLE_FINGERPRINT, sourceFingerprint: SOURCE_FINGERPRINT },
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
    });
    expect(harness.containerFetch.mock.calls.map(([url]) => new URL(url).pathname))
      .toEqual(["/health", "/health"]);
    expect(harness.startAndWaitForPorts).toHaveBeenCalledTimes(nativeStatus === "stopped" ? 1 : 0);

    const claimId = createHostedStandbyClaimId();
    await expect(harness.container.bindStandbySlot({
      claimId,
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      userId: "member_123",
    })).resolves.toMatchObject({ bound: true, claimId, userId: "member_123" });
    await expect(harness.container.bindStandbySlot({
      claimId,
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      userId: "member_123",
    })).resolves.toMatchObject({ bound: true, claimId });
    await expect(harness.container.bindStandbySlot({
      claimId: createHostedStandbyClaimId(),
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      userId: "member_456",
    })).rejects.toThrow("already bound to another claim");

    await expect(harness.container.ensureReadyForProcessing({
      timeoutMs: 1_000,
      userId: "member_456",
    })).rejects.toThrow("not bound to the runtime user");
    await expect(harness.container.ensureProcessing({
      userId: "member_456",
    })).rejects.toThrow("not bound to the runtime user");
    await expect(harness.container.ensureProcessing({
      activeRuntime: {
        attemptId: "attempt_wrong_member_wake",
        leaseGeneration: "1",
        userId: "member_456",
      },
      userId: "member_456",
    })).rejects.toThrow("not bound to the runtime user");
    await expect(harness.container.onRuntimeCompletionRecorded({
      attemptId: "attempt_wrong_member",
      leaseGeneration: "1",
      userId: "member_456",
    })).rejects.toThrow("not bound to the runtime user");
    await expect(harness.container.ensureReadyForProcessing({
      timeoutMs: 1_000,
      userId: "member_123",
    })).resolves.toMatchObject({ kind: "ready" });

    await expect(harness.container.retireStandbySlot({
      claimId: createHostedStandbyClaimId(),
    })).rejects.toThrow("claim did not match");
    await expect(harness.container.retireStandbySlot({ claimId }))
      .resolves.toEqual({ retired: true });
    await expect(harness.container.readStandbySlotBinding()).resolves.toEqual({
      claimId: null,
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      state: "retired",
      userId: null,
    });
  });

  it("reuses a claimed slot while warm and retires it after native stop", async () => {
    const harness = createStandbyContainerHarness();
    const slotName = harness.slotName;
    await harness.container.prepareStandbySlot({
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      timeoutMs: 75_000,
    });
    const claimId = createHostedStandbyClaimId();
    await harness.container.bindStandbySlot({
      claimId,
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      userId: "member_123",
    });
    harness.renewActivityTimeout.mockClear();

    const resolution = {
      currentReleaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      userId: "member_123",
    } as const;
    await expect(harness.container.resolveRetainedStandbySlot(resolution))
      .resolves.toMatchObject({ claimId, state: "bound", userId: "member_123" });
    await expect(harness.container.resolveRetainedStandbySlot(resolution))
      .resolves.toMatchObject({ claimId, state: "bound", userId: "member_123" });
    expect(harness.renewActivityTimeout).toHaveBeenCalledTimes(2);

    harness.setNativeStatus("stopped");
    const cachedStatus = vi.spyOn(harness.container, "getState").mockClear()
      .mockRejectedValue(new Error("cached status is unavailable"));
    await expect(harness.container.resolveRetainedStandbySlot(resolution))
      .resolves.toMatchObject({ claimId: null, state: "retired", userId: null });
    await expect(harness.container.readStandbySlotBinding()).resolves
      .toMatchObject({ claimId: null, state: "retired", userId: null });
    expect(cachedStatus).not.toHaveBeenCalled();
    expect(harness.destroy).not.toHaveBeenCalled();
    await expect(harness.container.bindStandbySlot({
      claimId, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION, slotName, userId: "member_123",
    })).rejects.toThrow();
  });

  it("never resolves a retained slot as retired when native destruction times out", async () => {
    vi.useFakeTimers();
    const destroy = createDeferred<void>();
    const bound = { claimId: createHostedStandbyClaimId(), userId: "member_reserved" };
    const h = createStandbyContainerHarness({ bound, destroy: () => destroy.promise,
      environment: { CF_VERSION_METADATA: { id: "release_2" } } });
    const resolution = { currentReleaseId: "release_2", region: HOSTED_RUNNER_REGION,
      slotName: h.slotName, userId: "member_reserved" };
    const result = expect(h.container.resolveRetainedStandbySlot(resolution))
      .rejects.toThrow("failed to destroy cleanly");
    await vi.advanceTimersByTimeAsync(5_000);
    await result;
    expect(h.destroy).toHaveBeenCalledOnce();
    expect(await h.container.readStandbySlotBinding()).toMatchObject({ ...bound, state: "retiring" });
    destroy.resolve(undefined);
    expect(await h.container.resolveRetainedStandbySlot(resolution)).toMatchObject({
      state: "retired", claimId: null, userId: null,
    });
  });

  it("keeps a claimed slot assigned for foreign users or ambiguous liveness", async () => {
    const harness = createStandbyContainerHarness();
    const slotName = harness.slotName;
    await harness.container.prepareStandbySlot({
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      timeoutMs: 75_000,
    });
    const claimId = createHostedStandbyClaimId();
    await harness.container.bindStandbySlot({
      claimId,
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      userId: "member_123",
    });

    await expect(harness.container.resolveRetainedStandbySlot({
      currentReleaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      userId: "member_456",
    })).rejects.toThrow("belongs to another member");
    harness.setNativeStatus("stopping");

    await expect(harness.container.resolveRetainedStandbySlot({
      currentReleaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      userId: "member_123",
    })).rejects.toThrow("native liveness is unsettled");
    await expect(harness.container.readStandbySlotBinding()).resolves
      .toMatchObject({ claimId, state: "bound", userId: "member_123" });
    expect(harness.destroy).not.toHaveBeenCalled();
  });

  it("keeps an unbound ready slot alive at ordinary activity expiry", async () => {
    const harness = createStandbyContainerHarness();
    const slotName = harness.slotName;
    await harness.container.prepareStandbySlot({
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      timeoutMs: 75_000,
    });
    const prepareDuringExpiry = vi.spyOn(
      harness.container,
      "prepareStandbySlot",
    );

    await harness.container.onActivityExpired();

    expect(prepareDuringExpiry).not.toHaveBeenCalled();
    expect(harness.renewActivityTimeout).toHaveBeenCalled();
    expect(harness.destroy).not.toHaveBeenCalled();
  });

  it("retires a stopped member slot before asynchronously clearing its assignment", async () => {
    const notification = createDeferred<HostedRuntimeOwnerResponse>();
    const recordRunnerContainerRetired = vi.spyOn(runtimeOwnerClient, "commandHostedRuntimeOwner")
      .mockImplementation(async ({ command }) => command.operation === "reconcile"
        ? { cutover: "postgres", status: "observed", owner: null }
        : await notification.promise);
    const h = createStandbyContainerHarness();
    const input = { claimId: createHostedStandbyClaimId(), releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION, slotName: h.slotName, userId: "member_123" };
    await h.container.bindStandbySlot(input);

    // An unresolved callback must not hold the slot lifecycle lock.
    await h.container.onActivityExpired();
    expect(h.destroy).toHaveBeenCalledOnce();
    await expect(h.container.readStandbySlotBinding()).resolves.toMatchObject({
      state: "retired", userId: null, claimId: null,
    });
    expect(recordRunnerContainerRetired).toHaveBeenCalledWith({
      source: expect.any(Object), userId: "member_123",
      command: { operation: "target_retired", runnerContainerName: h.slotName },
    });
    await expect(h.container.bindStandbySlot(input)).rejects.toThrow("cannot be rebound");
    notification.resolve({ cutover: "postgres", status: "updated", owner: null });
    await h.flushWaitUntil();
  });

  it("keeps stopped-slot recovery cheap when the retirement notification fails", async () => {
    const recordRunnerContainerRetired = vi.spyOn(runtimeOwnerClient, "commandHostedRuntimeOwner")
      .mockImplementation(async ({ command }) => {
        if (command.operation === "reconcile") return { cutover: "postgres", status: "observed", owner: null };
        throw new Error("unavailable");
      });
    const h = createStandbyContainerHarness();
    await h.container.bindStandbySlot({ claimId: createHostedStandbyClaimId(), releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION, slotName: h.slotName, userId: "member_123" });
    await h.container.onActivityExpired();
    await h.flushWaitUntil();
    expect(recordRunnerContainerRetired.mock.calls.filter(([input]) => input.command.operation === "target_retired")).toHaveLength(1);
    const nativeRead = vi.spyOn(h.container, "getState").mockClear().mockRejectedValue(new Error("slow native lookup"));
    await expect(h.container.resolveRetainedStandbySlot({ currentReleaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION, slotName: h.slotName, userId: "member_123" }))
      .resolves.toMatchObject({ state: "retired" });
    expect(nativeRead).not.toHaveBeenCalled();
    expect(h.destroy).toHaveBeenCalledOnce();
  });

  it("does not publish retirement after an unconfirmed native stop", async () => {
    const recordRunnerContainerRetired = vi.spyOn(runtimeOwnerClient, "commandHostedRuntimeOwner")
      .mockImplementation(async ({ command }) => ({
        cutover: "postgres", status: command.operation === "reconcile" ? "observed" : "updated", owner: null,
      }));
    const h = createStandbyContainerHarness({
      destroy: async () => { throw new Error("platform unavailable"); },
    });
    await h.container.bindStandbySlot({ claimId: createHostedStandbyClaimId(), releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION, slotName: h.slotName, userId: "member_123" });
    await h.container.onActivityExpired();
    await h.flushWaitUntil();
    expect(recordRunnerContainerRetired.mock.calls.filter(([input]) => input.command.operation === "target_retired")).toHaveLength(0);
    await expect(h.container.readStandbySlotBinding()).resolves.toMatchObject({ state: "bound" });
  });

  for (const prepared of [false, true]) {
    it(`retires a reserved unbound target with its allocation claim (prepared=${prepared})`, async () => {
      const h = createStandbyContainerHarness();
      const identity = { releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION, slotName: h.slotName };
      const owner = { claimId: createHostedStandbyClaimId(), userId: "member_reserved" };
      if (prepared) await h.container.prepareStandbySlot({ ...identity, timeoutMs: 20_000 });

      await expect(h.container.retireStandbySlot({
        claimId: owner.claimId, target: { slotName: h.slotName, userId: owner.userId },
      })).resolves.toEqual({ retired: true });
      await expect(h.container.readStandbySlotBinding()).resolves.toMatchObject({
        state: "retired", claimId: null, userId: null,
      });
      await expect(h.container.bindStandbySlot({ ...identity, ...owner })).rejects.toThrow("cannot be rebound");
      expect(h.destroy).toHaveBeenCalledOnce();
    });
  }

  it("retries claimed unbound retirement after an uncertain stop without admitting a late bind", async () => {
    const destroy = vi.fn().mockRejectedValueOnce(new Error("platform unavailable")).mockResolvedValue(undefined);
    const h = createStandbyContainerHarness({ destroy });
    const owner = { claimId: createHostedStandbyClaimId(), userId: "member_reserved" };
    const request = { claimId: owner.claimId, target: { slotName: h.slotName, userId: owner.userId } };
    await expect(h.container.retireStandbySlot(request)).rejects.toThrow("failed to destroy cleanly");
    await expect(h.container.readStandbySlotBinding()).resolves.toMatchObject({
      state: "retiring", claimId: null, userId: null,
    });
    await expect(h.container.bindStandbySlot({
      ...owner, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION, slotName: h.slotName,
    })).rejects.toThrow("cannot be rebound");
    await expect(h.container.retireStandbySlot(request)).resolves.toEqual({ retired: true });
    expect(destroy).toHaveBeenCalledTimes(2);
  });

  it("still rejects claim-only retirement of an unbound slot", async () => {
    const h = createStandbyContainerHarness();
    await h.container.prepareStandbySlot({
      releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION, slotName: h.slotName, timeoutMs: 20_000,
    });
    await expect(h.container.retireStandbySlot({ claimId: createHostedStandbyClaimId() }))
      .rejects.toThrow("unbound retirement must not assert a claim");
    expect(h.destroy).not.toHaveBeenCalled();
  });

  it.each([false, true])("cancels bound cold preparation before exact retirement (stop fails: %s)", async stopFails => {
    const owner = { claimId: createHostedStandbyClaimId(), userId: "member_background" };
    const stop = createDeferred<void>();
    const started = createDeferred<void>();
    const h = createStandbyContainerHarness({ bound: owner, nativeStatus: "stopped", destroy: async () => { await stop.promise; if (stopFails) throw new Error("synthetic stop failure"); } });
    const start = vi.fn(async (input: { cancellationOptions: { abort: AbortSignal } }) => {
      h.setNativeStatus("running");
      started.resolve(undefined);
      await new Promise<never>((_resolve, reject) => {
        input.cancellationOptions.abort.addEventListener("abort", () => reject(input.cancellationOptions.abort.reason), { once: true });
      });
    });
    Object.assign(h.container, { startAndWaitForPorts: start });
    const readiness = h.container.ensureReadyForProcessing({ userId: owner.userId, timeoutMs: 15_000 });
    const readinessResult = Promise.allSettled([readiness]);
    await started.promise;
    const queuedReadiness = Promise.allSettled([h.container.ensureReadyForProcessing({ userId: owner.userId, timeoutMs: 15_000 })]);
    const request = { claimId: owner.claimId, target: { slotName: h.slotName, userId: owner.userId } };
    const retirement = h.container.retireStandbySlot(request);
    const retired = Promise.allSettled([retirement]);
    await until(() => h.destroy.mock.calls.length > 0);
    expect(start.mock.calls[0]?.[0].cancellationOptions.abort.aborted).toBe(true);
    expect(await h.container.readStandbySlotBinding()).toMatchObject({ state: "retiring" });
    await expect(h.container.ensureReadyForProcessing({ userId: owner.userId, timeoutMs: 15_000 })).rejects.toThrow();
    stop.resolve(undefined);
    const [result] = await retired;
    expect(result.status).toBe(stopFails ? "rejected" : "fulfilled");
    expect(await h.container.readStandbySlotBinding()).toMatchObject({ state: stopFails ? "retiring" : "retired" });
    const [preparation] = await readinessResult;
    if (preparation.status === "fulfilled") expect(preparation.value.kind).toBe("cleanup_unsettled");
    expect((await queuedReadiness)[0]?.status).toBe("rejected");
    expect(start).toHaveBeenCalledOnce();
    expect(Reflect.get(h.container, "readinessOperations").size).toBe(0);
  });

  it("preserves target and bound claim authority for claimed retirement", async () => {
    const owner = { claimId: createHostedStandbyClaimId(), userId: "member_bound" };
    const h = createStandbyContainerHarness({ bound: owner });
    const target = { slotName: h.slotName, userId: owner.userId };
    await expect(h.container.retireStandbySlot({
      claimId: createHostedStandbyClaimId(), target,
    })).rejects.toThrow("claim did not match");
    await expect(h.container.retireStandbySlot({
      claimId: owner.claimId, target: { ...target, userId: "member_other" },
    })).rejects.toThrow("belongs to another member");
    await expect(h.container.retireStandbySlot({
      claimId: owner.claimId, target: { ...target, slotName: createHostedRunnerSlotName(RELEASE_ID) },
    })).rejects.toThrow("does not match the addressed Durable Object");
    expect(h.destroy).not.toHaveBeenCalled();
    await expect(h.container.retireStandbySlot({ claimId: owner.claimId, target })).resolves.toEqual({ retired: true });
  });

  it("keeps retryable unbound retirement member-free", async () => {
    const destroy = vi.fn()
      .mockRejectedValueOnce(new Error("platform unavailable"))
      .mockResolvedValue(undefined);
    const harness = createStandbyContainerHarness({ destroy });
    const slotName = harness.slotName;
    await harness.container.prepareStandbySlot({
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      timeoutMs: 75_000,
    });

    await expect(harness.container.retireStandbySlot({})).rejects.toThrow(
      "failed to destroy cleanly",
    );
    await expect(harness.container.readStandbySlotBinding()).resolves.toMatchObject({
      claimId: null,
      state: "retiring",
      userId: null,
    });
    await expect(harness.container.retireStandbySlot({})).resolves.toEqual({
      retired: true,
    });
  });

  it("refuses to retire another member's bound slot", async () => {
    const harness = createStandbyContainerHarness();
    const slotName = harness.slotName;
    await harness.container.prepareStandbySlot({
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      timeoutMs: 20_000,
    });
    await harness.container.bindStandbySlot({
      claimId: createHostedStandbyClaimId(),
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName,
      userId: "member_a",
    });

    await expect(destroyHostedExecutionContainer({
      runnerContainerName: slotName,
      runnerContainerNamespace: {
        getByName: () => harness.container,
      },
      userId: "member_b",
    })).resolves.toMatchObject({ attempted: true, ok: false });
    await expect(harness.container.readStandbySlotBinding()).resolves.toMatchObject({
      state: "bound",
      userId: "member_a",
    });
    expect(harness.destroy).not.toHaveBeenCalled();
  });
});

describe("StandbyRunnerCoordinatorDurableObject", () => {
  it("keeps transition inventory claimable and refillable through promotion with exact claim replay", async () => {
    const h = createCoordinatorHarness({ target: "2", runnerImage: () => CANDIDATE_IMAGE });
    Object.assign(h.environment, TRANSITION_ENV);
    h.ensure();
    await h.flush();
    const claimId = createHostedStandbyClaimId();
    const claimed = h.claim(claimId);
    expect(claimed.outcome).toBe("claimed");
    await h.flush();
    const prepared = prepareCount(h);
    const readyBefore = h.coordinator.readStandbyCoordinatorState().readySlotNames;
    h.ensure();
    await h.flush();
    expect(h.coordinator.readStandbyCoordinatorState().readySlotNames).toEqual(readyBefore);
    expect(prepareCount(h)).toBe(prepared);
    expect(h.claim(claimId)).toEqual(claimed);
    expect(h.claim().outcome).toBe("claimed");
    await h.flush();
    expect(prepareCount(h)).toBe(prepared + 1);
    const readyDuring = h.coordinator.readStandbyCoordinatorState().readySlotNames;
    expect(readyDuring).toHaveLength(2);
    h.environment.HOSTED_EXECUTION_RUNNER_DEPLOYMENT = JSON.stringify({ active: CANDIDATE_IMAGE, candidate: null, previous: null });
    h.ensure();
    await h.flush();
    expect(h.coordinator.readStandbyCoordinatorState().readySlotNames).toEqual(readyDuring);
    expect(prepareCount(h)).toBe(prepared + 1);
    expect(h.claim(claimId)).toEqual(claimed);
    await h.flush();
    for (const slot of h.slots.values()) expect(slot.retireStandbySlot).not.toHaveBeenCalled();
  });

  it("fills transition inventory through real pristine preparation of both admitted images", async () => {
    const pending: Promise<unknown>[] = [];
    const state = createDurableObjectState(new DatabaseSync(":memory:"), pending);
    const slots = new Map<string, ReturnType<typeof createStandbyContainerHarness>>();
    const environment = {
      ...TRANSITION_ENV, HOSTED_EXECUTION_STANDBY_MODE: "allocate", HOSTED_EXECUTION_STANDBY_TARGET: "2",
      RUNNER_CONTAINER: { getByName(slotName: string) {
        let slot = slots.get(slotName);
        if (!slot) {
          const image = slots.size % 2 === 0 ? ACTIVE_IMAGE : CANDIDATE_IMAGE;
          slot = createStandbyContainerHarness({ slotName, environment: TRANSITION_ENV,
            healthOverrides: () => ({ runnerBundle: image }) });
          slots.set(slotName, slot);
        }
        return slot.container;
      } },
    };
    const coordinator = new StandbyRunnerCoordinatorDurableObject(state, environment);
    const identity = { releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION };
    coordinator.ensureReadyStandby(identity);
    await flushBackgroundWork(pending);
    expect(coordinator.readStandbyCoordinatorState().readySlotNames).toHaveLength(2);
    expect(slots.size).toBe(2);
    const claimId = createHostedStandbyClaimId();
    const request = { ...identity, claimId, deadlineAtEpochMs: Date.now() + 1_000 };
    const claimed = coordinator.claimReadyStandby(request);
    expect(claimed.outcome).toBe("claimed");
    if (claimed.outcome !== "claimed") throw new Error("Expected a ready transition slot.");
    await environment.RUNNER_CONTAINER.getByName(claimed.slotName).bindStandbySlot({
      ...identity, claimId, slotName: claimed.slotName, userId: "member_transition",
    });
    expect(coordinator.claimReadyStandby(request)).toEqual(claimed);
    await flushBackgroundWork(pending);
    expect(coordinator.readStandbyCoordinatorState().readySlotNames).toHaveLength(2);
    expect(slots.size).toBe(3);
    for (const slot of slots.values()) {
      expect(slot.destroy).not.toHaveBeenCalled();
    }
  });

  it("warms a candidate without making it claimable, then reuses that inventory on promotion", async () => {
    const active = { bank: "primary", id: RELEASE_ID, bundleFingerprint: "a".repeat(64), sourceFingerprint: "b".repeat(64) };
    const candidate = { bank: "next", id: "next-candidate", bundleFingerprint: "c".repeat(64), sourceFingerprint: "d".repeat(64) };
    const h = createCoordinatorHarness({ target: "2", runnerImage: () => candidate });
    const nextGet = vi.fn(h.runnerGet);
    h.environment.NEXT_RUNNER_CONTAINER = { getByName: nextGet };
    h.environment.HOSTED_EXECUTION_RUNNER_DEPLOYMENT = JSON.stringify({ active, candidate, previous: null });
    const input = { releaseId: candidate.id, region: HOSTED_RUNNER_REGION };
    await h.coordinator.ensureReadyStandby(input);
    await h.flush();
    expect(nextGet).toHaveBeenCalled();
    expect(h.coordinator.readStandbyCoordinatorState().readySlotNames).toHaveLength(2);
    const claim = { ...input, claimId: createHostedStandbyClaimId(), deadlineAtEpochMs: Date.now() + 250 };
    expect(h.coordinator.claimReadyStandby(claim)).toEqual({ outcome: "stale_release" });
    const preparedCount = prepareCount(h);
    h.environment.HOSTED_EXECUTION_RUNNER_DEPLOYMENT = JSON.stringify({ active: candidate, candidate: null, previous: active });
    expect(h.coordinator.claimReadyStandby(claim)).toMatchObject({ outcome: "claimed" });
    // Promotion consumes the already-ready slot; it does not await a new startup.
    expect(prepareCount(h)).toBe(preparedCount);
    await h.flush();
  });

  it("drains an old image reproof after promotion and refills in the same pass", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    let oldSlot: string | null = null;
    const h = createCoordinatorHarness({ target: "1", runnerImage: (name) =>
      oldSlot === null || name === oldSlot ? ACTIVE_IMAGE : CANDIDATE_IMAGE });
    Object.assign(h.environment, TRANSITION_ENV);
    h.ensure();
    await h.flush();
    oldSlot = h.coordinator.readStandbyCoordinatorState().readySlotNames[0]!;
    // The coordinator resets onto the promoted Worker; the slot still reports
    // its old image as prepared under the transition Worker's expectations.
    const promoted = new StandbyRunnerCoordinatorDurableObject(h.state, {
      ...h.environment,
      HOSTED_EXECUTION_RUNNER_DEPLOYMENT: JSON.stringify({ active: CANDIDATE_IMAGE, candidate: null, previous: null }),
    });
    vi.setSystemTime(CLAIMED_AT_MS + 60_000);
    await promoted.alarm();
    await h.flush();
    const state = promoted.readStandbyCoordinatorState();
    expect((await h.slots.get(oldSlot)!.readStandbySlotBinding()).state).toBe("retired");
    expect(state.readySlotNames).toHaveLength(1);
    expect(state.readySlotNames).not.toContain(oldSlot);
    expect(state.provisioningSlotNames).toEqual([]);
    expect(prepareCount(h)).toBe(3);
    expect(standbyPoints(h, "prepare").map(({ detail, outcome }) => [detail, outcome]))
      .toEqual([["refill", "ready"], ["reproof", "failed"], ["refill", "ready"]]);
  });

  it.each([
    { label: "old image", image: ACTIVE_IMAGE },
    { label: "mixed image pair", image: { ...CANDIDATE_IMAGE, sourceFingerprint: ACTIVE_IMAGE.sourceFingerprint } },
  ])("drains a refill reporting an unadmitted $label", async ({ image }) => {
    const h = createCoordinatorHarness({ target: "1", runnerImage: () => image });
    h.environment.HOSTED_EXECUTION_RUNNER_DEPLOYMENT = JSON.stringify({ active: CANDIDATE_IMAGE, candidate: null, previous: null });
    h.ensure();
    await h.flush();
    expect(prepareCount(h)).toBe(1);
    expect(h.coordinator.readStandbyCoordinatorState().readySlotNames).toEqual([]);
    for (const slot of h.slots.values()) {
      expect((await slot.readStandbySlotBinding()).state).toBe("retired");
    }
    expect(standbyPoints(h, "prepare").map(({ detail, outcome }) => [detail, outcome]))
      .toEqual([["refill", "failed"]]);
  });

  it("logs intentional standby-retire SIGKILL at info without emitting a non-zero stop warning", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = createStandbyContainerHarness();
    const identity = { releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION, slotName: h.slotName };
    h.container.onStart();
    await h.container.prepareStandbySlot({ ...identity, timeoutMs: 1_000 });
    h.destroy.mockImplementationOnce(async () => {
      h.container.onStop({ exitCode: 137, reason: "exit" });
    });
    infoSpy.mockClear();
    warnSpy.mockClear();

    await expect(h.container.retireStandbySlot({})).resolves.toEqual({ retired: true });

    const infoRecords = infoSpy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
    expect(infoRecords).toContainEqual(expect.objectContaining({
      component: "container",
      details: expect.objectContaining({
        destroyRequestPresent: true,
        destroyRequestReason: "standby-retire",
        exitCode: 137,
        stopClassification: "requested-nonzero-stop",
      }),
      level: "info",
      message: "Hosted execution container lifecycle hook reported stop.",
      phase: "container.ready",
    }));
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("logs deploy-time image-mismatch reproof recycles at info while preserving refill failure warnings", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let oldSlot: string | null = null;
    const h = createCoordinatorHarness({ target: "1", runnerImage: (name) =>
      oldSlot === null || name === oldSlot ? ACTIVE_IMAGE : CANDIDATE_IMAGE });
    Object.assign(h.environment, TRANSITION_ENV);
    h.ensure();
    await h.flush();
    oldSlot = h.coordinator.readStandbyCoordinatorState().readySlotNames[0]!;
    infoSpy.mockClear();
    warnSpy.mockClear();

    const promoted = new StandbyRunnerCoordinatorDurableObject(h.state, {
      ...h.environment,
      HOSTED_EXECUTION_RUNNER_DEPLOYMENT: JSON.stringify({ active: CANDIDATE_IMAGE, candidate: null, previous: null }),
    });
    vi.setSystemTime(CLAIMED_AT_MS + 60_000);
    await promoted.alarm();
    await h.flush();

    const infoRecords = infoSpy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
    expect(infoRecords).toContainEqual(expect.objectContaining({
      component: "cloudflare.standby",
      details: expect.objectContaining({
        standbyFailureReason: "image_mismatch",
        standbyPreparationKind: "reproof",
      }),
      level: "info",
      message: "Hosted standby slot recycled after release or image update.",
      phase: "container.ready",
    }));
    expect(warnSpy).not.toHaveBeenCalled();

    const failing = createCoordinatorHarness({
      prepare: async () => {
        throw new Error("Synthetic RPC outage");
      },
      target: "1",
    });
    failing.ensure();
    await failing.flush();

    const warnRecords = warnSpy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
    expect(warnRecords).toContainEqual(expect.objectContaining({
      component: "cloudflare.standby",
      details: expect.objectContaining({
        errorName: "Error",
        standbyFailureReason: "rpc_error",
        standbyPreparationKind: "refill",
      }),
      level: "warn",
      message: "Hosted standby provisioning failed.",
      phase: "failed",
    }));
  });

  it.each([
    { label: "steady state", image: CANDIDATE_IMAGE, active: CANDIDATE_IMAGE, candidate: null },
    { label: "transition active", image: ACTIVE_IMAGE, active: ACTIVE_IMAGE, candidate: CANDIDATE_IMAGE },
    { label: "transition candidate", image: CANDIDATE_IMAGE, active: ACTIVE_IMAGE, candidate: CANDIDATE_IMAGE },
  ])("keeps an admitted $label image ready through reproof", async ({ image, active, candidate }) => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const h = createCoordinatorHarness({ target: "1", runnerImage: () => image });
    h.environment.HOSTED_EXECUTION_RUNNER_DEPLOYMENT = JSON.stringify({ active, candidate, previous: null });
    h.ensure();
    await h.flush();
    const ready = h.coordinator.readStandbyCoordinatorState().readySlotNames;
    expect(ready).toHaveLength(1);
    vi.setSystemTime(CLAIMED_AT_MS + 60_000);
    await h.coordinator.alarm();
    await h.flush();
    expect(h.coordinator.readStandbyCoordinatorState().readySlotNames).toEqual(ready);
    expect(prepareCount(h)).toBe(2);
    expect(h.slots.get(ready[0]!)!.retireStandbySlot).not.toHaveBeenCalled();
  });

  it("strictly bounds the configured target and defaults absent or blank values", () => {
    assert.equal(readHostedStandbyTarget({}), 2);
    for (const value of ["", " "]) {
      assert.equal(readHostedStandbyTarget({ HOSTED_EXECUTION_STANDBY_TARGET: value }), 2);
    }
    for (const value of [0, 1, 2, 32, "0", "1", "2", "32", "02", " 2", "2 "]) {
      assert.equal(readHostedStandbyTarget({ HOSTED_EXECUTION_STANDBY_TARGET: value }), Number(value));
    }
    for (const value of [null, "2.0", "2e0", "+2", -1, 33, 1.5, NaN, Infinity, true]) {
      assert.throws(() => readHostedStandbyTarget({ HOSTED_EXECUTION_STANDBY_TARGET: value }), /integer from 0 to 32/u);
    }
  });

  it("fills two GLOBAL slots in shadow without allocating or using the legacy namespace", async () => {
    const h = createCoordinatorHarness({ mode: "shadow" });
    h.ensure();
    await h.flush();
    assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 2);
    assert.equal(h.claim().outcome, "disabled");
    await h.flush();
    assert.equal(h.legacyGet.mock.calls.length, 0);
    assert.equal(h.slots.size, 2);
    for (const [name, options] of h.runnerGet.mock.calls) {
      assert.match(name, /^runner--v-release_1--[a-f0-9]{32}$/u);
      assert.deepEqual(options, { locationHint: HOSTED_STANDBY_LOCATION_HINT });
    }
    for (const slot of h.slots.values()) {
      assert.equal(slot.prepareStandbySlot.mock.calls[0]?.[0].region, HOSTED_RUNNER_REGION);
    }
  });

  it("atomically gives two concurrent claims distinct slots, misses the third, and replays the exact handoff", async () => {
    const h = createCoordinatorHarness();
    h.ensure();
    await h.flush();
    const claimId = createHostedStandbyClaimId();
    const [first, second, third] = await Promise.all([
      Promise.resolve().then(() => h.claim(claimId)),
      Promise.resolve().then(() => h.claim()),
      Promise.resolve().then(() => h.claim()),
    ]);
    assert.equal(first?.outcome, "claimed");
    assert.equal(second?.outcome, "claimed");
    assert.equal(third?.outcome, "no_ready_slot");
    assert(first?.outcome === "claimed" && second?.outcome === "claimed");
    assert.notEqual(first.slotName, second.slotName);
    assert.deepEqual(h.claim(claimId), first);
    await h.flush();
    assert.equal(h.slots.size, 4);
    assert.equal(countClaimTombstones(h.db), 2);
    assert.deepEqual(h.claim(claimId), first);
    h.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
    h.environment.CF_VERSION_METADATA = { id: "release_2" };
    assert.deepEqual(h.coordinator.claimReadyStandby({
      claimId, deadlineAtEpochMs: 1, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION,
    }), first);
    await h.flush();
    assert.equal(h.slots.size, 4);
    const facts = JSON.stringify(h.db.prepare("SELECT * FROM standby_claim_tombstone").all());
    assert(!facts.includes("member"));
  });

  it("records each claim with the ready inventory it saw and each refill without identifiers", async () => {
    const h = createCoordinatorHarness();
    h.ensure();
    await h.flush();
    assert.deepEqual(standbyPoints(h, "prepare").map(({ detail, outcome }) => [detail, outcome]), [
      ["refill", "ready"],
      ["refill", "ready"],
    ]);
    h.analytics.writeDataPoint.mockClear();
    const claimId = createHostedStandbyClaimId();
    const first = h.claim(claimId);
    assert.equal(first.outcome, "claimed");
    assert.equal(h.claim().outcome, "claimed");
    assert.equal(h.claim().outcome, "no_ready_slot");
    assert.deepEqual(h.claim(claimId), first);
    assert.deepEqual(standbyPoints(h, "claim"), [
      { detail: "claimed", outcome: "", ready: 2, provisioning: 0, target: 2 },
      { detail: "claimed", outcome: "", ready: 1, provisioning: 0, target: 2 },
      { detail: "no_ready_slot", outcome: "", ready: 0, provisioning: 0, target: 2 },
      { detail: "replayed", outcome: "", ready: 0, provisioning: 0, target: 2 },
    ]);
    await h.flush();
    assert.deepEqual(
      standbyPoints(h, "prepare").map(({ detail, outcome, ready }) => [detail, outcome, ready]).sort(),
      [["refill", "ready", 1], ["refill", "ready", 2]],
    );
    const serialized = JSON.stringify(h.analytics.writeDataPoint.mock.calls);
    assert(!serialized.includes(claimId));
    for (const slotName of h.slots.keys()) assert(!serialized.includes(slotName));
  });

  it("keeps claims and refills independent of analytics failures", async () => {
    const h = createCoordinatorHarness();
    h.analytics.writeDataPoint.mockImplementation(() => {
      throw new Error("synthetic analytics failure");
    });
    h.ensure();
    await h.flush();
    assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 2);
    assert.equal(h.claim().outcome, "claimed");
    await h.flush();
    assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 2);
    assert.equal(prepareCount(h), 3);
  });

  it("records reproof and failed preparation outcomes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    let preparing = 0;
    const h = createCoordinatorHarness({ async prepare() {
      preparing += 1;
      if (preparing === 4) throw new Error("synthetic reproof failure");
    } });
    h.ensure();
    await h.flush();
    vi.setSystemTime(CLAIMED_AT_MS + 60_000);
    await h.coordinator.alarm();
    await h.flush();
    vi.setSystemTime(CLAIMED_AT_MS + 120_000);
    await h.coordinator.alarm();
    await h.flush();
    h.ensure();
    await h.flush();
    const prepares = standbyPoints(h, "prepare");
    assert.deepEqual(prepares.slice(0, 4).map(({ detail, outcome }) => [detail, outcome]), [
      ["refill", "ready"],
      ["refill", "ready"],
      ["reproof", "ready"],
      ["reproof", "failed"],
    ]);
    assert.deepEqual(prepares.at(-1), {
      detail: "refill", outcome: "ready", ready: 2, provisioning: 0, target: 2,
    });
  });

  it("recovers a synchronous claim from SQLite under its already-persisted inventory alarm", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const original = createCoordinatorHarness();
    original.ensure();
    await original.flush();
    const alarmAt = original.setAlarm.mock.lastCall?.[0];
    assert.equal(typeof alarmAt, "number");
    assert(typeof alarmAt === "number" && alarmAt > Date.now());
    const claimId = createHostedStandbyClaimId();
    const claim = original.claim(claimId);
    assert(claim.outcome === "claimed");
    // Snapshot before any post-claim maintenance microtask runs.
    const recovered = createCoordinatorHarness({ db: copyCoordinatorDatabase(original.db) });
    assert.deepEqual(recovered.claim(claimId), claim);
    assert.equal(countClaimTombstones(recovered.db), 1);
    original.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
    await original.flush();
    await recovered.coordinator.alarm();
    await recovered.flush();
    assert.equal(recovered.coordinator.readStandbyCoordinatorState().readySlotNames.length, 2);
    recovered.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
    vi.setSystemTime(CLAIMED_AT_MS + HOSTED_STANDBY_ORPHAN_GRACE_MS + 1);
    await recovered.coordinator.alarm();
    await recovered.flush();
    assert.equal(countClaimTombstones(recovered.db), 0);
    assert.equal((await recovered.slots.get(claim.slotName)?.readStandbySlotBinding())?.state, "retired");
  });

  it("keeps target zero idle and ENAM coordinators cleanup-only", async () => {
    for (const region of [HOSTED_RUNNER_REGION, HOSTED_STANDBY_REGION]) {
      const h = createCoordinatorHarness({ target: region === HOSTED_RUNNER_REGION ? "0" : "2" });
      h.coordinator.ensureReadyStandby({ releaseId: RELEASE_ID, region });
      await h.flush();
      assert.deepEqual(h.coordinator.readStandbyCoordinatorState().readySlotNames, []);
      assert.equal(h.runnerGet.mock.calls.length, 0);
      assert.equal(h.legacyGet.mock.calls.length, 0);
      const result = h.coordinator.claimReadyStandby({
        claimId: createHostedStandbyClaimId(), deadlineAtEpochMs: Date.now() + 250,
        releaseId: RELEASE_ID, region,
      });
      assert.equal(result.outcome, region === HOSTED_RUNNER_REGION ? "no_ready_slot" : "stale_release");
      await h.flush();
    }
  });

  it("overlaps cold preparations with a maximum of two workers, including targets above two", async () => {
    const gates: ReturnType<typeof createDeferred<void>>[] = [];
    let active = 0;
    let peak = 0;
    const h = createCoordinatorHarness({ target: "5", async prepare() {
      active += 1;
      peak = Math.max(peak, active);
      const gate = createDeferred<void>();
      gates.push(gate);
      await gate.promise;
      active -= 1;
    } });
    h.ensure();
    await until(() => gates.length === 2);
    assert.equal(active, 2);
    gates[0]?.resolve(undefined);
    await until(() => gates.length === 3);
    assert.equal(active, 2);
    assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 1);
    gates[1]?.resolve(undefined);
    await until(() => gates.length === 4);
    gates[2]?.resolve(undefined);
    await until(() => gates.length === 5);
    gates[3]?.resolve(undefined);
    gates[4]?.resolve(undefined);
    await h.flush();
    assert.equal(peak, 2);
    assert.equal(h.slots.size, 5);
    assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 5);
  });

  it("refills staggered claims immediately while another preparation is pending", async () => {
    const gates: ReturnType<typeof createDeferred<void>>[] = [];
    let active = 0;
    let peak = 0;
    let prepared = 0;
    const h = createCoordinatorHarness({ async prepare() {
      prepared += 1;
      if (prepared <= 2) return;
      const gate = createDeferred<void>();
      gates.push(gate);
      active += 1;
      peak = Math.max(peak, active);
      await gate.promise;
      active -= 1;
    } });
    h.ensure();
    await h.flush();
    assert.equal(h.claim().outcome, "claimed");
    // Refill reservation work stays outside the synchronous claim handler.
    assert.equal(h.coordinator.readStandbyCoordinatorState().provisioningSlotNames.length, 0);
    await until(() => gates.length === 1);
    assert.equal(h.claim().outcome, "claimed");
    try {
      await until(() => gates.length === 2);
      assert.equal(active, 2);
      assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 0);
      gates[1]?.resolve(undefined);
      await until(() => h.coordinator.readStandbyCoordinatorState().readySlotNames.length === 1);
      assert.equal(h.claim().outcome, "claimed");
      await until(() => gates.length === 3);
      assert.equal(active, 2);
      assert.equal(peak, 2);
    } finally {
      // End demand before draining every owned preparation, including failures.
      h.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
      for (const gate of gates) gate.resolve(undefined);
      await h.flush();
    }
  });

  it("recovers a failed preparation lane without exceeding the shared concurrency cap", async () => {
    const gate = createDeferred<void>();
    let active = 0;
    let peak = 0;
    const h = createCoordinatorHarness({ target: "5", async prepare() {
      active += 1;
      peak = Math.max(peak, active);
      await gate.promise;
      active -= 1;
    } });
    h.setAlarm.mockRejectedValueOnce(new Error("alarm unavailable"));
    h.ensure();
    await until(() => active === 1);
    // Let the rejected lane settle while its peer remains in external I/O.
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    h.ensure();
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    try {
      assert.equal(active, 2);
    } finally {
      gate.resolve(undefined);
      await h.flush();
    }
    assert(peak <= 2);
    assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 5);
  });

  it("coalesces repeated ensure, claim misses and alarms without another preparation pass", async () => {
    const gate = createDeferred<void>();
    const h = createCoordinatorHarness({ prepare: () => gate.promise });
    h.ensure();
    await until(() => h.slots.size === 2);
    const alarms: Promise<void>[] = [];
    for (let index = 0; index < 100; index += 1) {
      h.ensure();
      assert.equal(h.claim().outcome, "no_ready_slot");
      alarms.push(h.coordinator.alarm());
    }
    gate.resolve(undefined);
    await Promise.all(alarms);
    await h.flush();
    assert.equal(h.slots.size, 2);
    for (const slot of h.slots.values()) assert.equal(slot.prepareStandbySlot.mock.calls.length, 1);
  });

  it("persists two intents and awaits durable recovery alarms before obtaining any external stub", async () => {
    const alarm = createDeferred<void>();
    const h = createCoordinatorHarness();
    h.setAlarm.mockImplementation(() => alarm.promise);
    h.ensure();
    await until(() => h.setAlarm.mock.calls.length >= 2);
    const names = h.coordinator.readStandbyCoordinatorState().provisioningSlotNames;
    assert.equal(names.length, 2);
    assert.equal(h.runnerGet.mock.calls.length, 0);
    alarm.resolve(undefined);
    await h.flush();
    assert.deepEqual(new Set(h.coordinator.readStandbyCoordinatorState().readySlotNames), new Set(names));
  });

  it("recovers the exact persisted intents after alarm persistence interrupted dispatch", async () => {
    const h = createCoordinatorHarness();
    h.setAlarm.mockRejectedValueOnce(new Error("alarm unavailable"))
      .mockRejectedValueOnce(new Error("alarm unavailable"));
    h.ensure();
    await h.flush();
    const names = h.coordinator.readStandbyCoordinatorState().provisioningSlotNames;
    assert.equal(names.length, 2);
    assert.equal(h.runnerGet.mock.calls.length, 0);
    const recovered = new StandbyRunnerCoordinatorDurableObject(h.state, h.environment);
    await recovered.alarm();
    await h.flush();
    assert.deepEqual(new Set(recovered.readStandbyCoordinatorState().readySlotNames), new Set(names));
    assert.equal(h.slots.size, 2);
  });

  it("restarts a SQLite snapshot taken during external preparation without substituting names", async () => {
    const gate = createDeferred<void>();
    const original = createCoordinatorHarness({ prepare: () => gate.promise });
    original.ensure();
    await until(() => original.slots.size === 2);
    const names = original.coordinator.readStandbyCoordinatorState().provisioningSlotNames;
    // A separate SQLite snapshot models loss of the original invocation: its
    // eventual continuations cannot mutate the recovered owner's database.
    const recovered = createCoordinatorHarness({ db: copyCoordinatorDatabase(original.db) });
    await recovered.coordinator.alarm();
    await recovered.flush();
    assert.deepEqual(new Set(recovered.coordinator.readStandbyCoordinatorState().readySlotNames), new Set(names));
    assert.deepEqual(new Set(recovered.slots.keys()), new Set(names));
    original.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
    gate.resolve(undefined);
    await original.flush();
  });

  for (const change of ["off", "release", "zero", "one"] as const) {
    it(`drains surplus and late preparation completion after a ${change} change`, async () => {
      const gate = createDeferred<void>();
      const h = createCoordinatorHarness({ prepare: () => gate.promise });
      h.ensure();
      await until(() => h.slots.size === 2);
      if (change === "off") h.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
      if (change === "release") h.environment.CF_VERSION_METADATA = { id: "release_2" };
      if (change === "zero") h.environment.HOSTED_EXECUTION_STANDBY_TARGET = "0";
      if (change === "one") h.environment.HOSTED_EXECUTION_STANDBY_TARGET = "1";
      h.ensure();
      gate.resolve(undefined);
      await h.flush();
      const expected = change === "one" ? 1 : 0;
      assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, expected);
      assert.equal(h.coordinator.readStandbyCoordinatorState().provisioningSlotNames.length, 0);
      assert.equal(h.slots.size, 2);
      const bindings = await Promise.all([...h.slots.values()].map((slot) => slot.readStandbySlotBinding()));
      assert.equal(bindings.filter((binding) => binding.state === "retired").length, 2 - expected);
    });
  }

  it("drops a fresh undispatched intent when mode changes while its alarm is pending", async () => {
    const gate = createDeferred<void>();
    const h = createCoordinatorHarness();
    h.setAlarm.mockImplementation(() => gate.promise);
    h.ensure();
    await until(() => h.coordinator.readStandbyCoordinatorState().provisioningSlotNames.length === 2);
    h.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
    h.ensure();
    gate.resolve(undefined);
    await h.flush();
    assert.equal(h.runnerGet.mock.calls.length, 0);
    assert.equal(h.db.prepare("SELECT * FROM standby_coordinator_slot").all().length, 0);
  });

  for (const result of ["ready", "failed", "timeout"] as const) {
    it(`keeps the sole standby claimable and ignores ${result} reproof after handoff`, async () => {
      vi.useFakeTimers();
      vi.setSystemTime(CLAIMED_AT_MS);
      const gate = createDeferred<void>();
      const h = createCoordinatorHarness({ target: "1", async prepare(input) {
        if (input.recheck) {
          await gate.promise;
          if (result === "failed") throw new Error("synthetic reproof failure");
        }
      } });
      h.ensure();
      await h.flush();
      const name = h.coordinator.readStandbyCoordinatorState().readySlotNames[0]!;
      const slot = h.slots.get(name)!;
      vi.setSystemTime(CLAIMED_AT_MS + 60_000);
      const alarm = h.coordinator.alarm();
      await until(() => slot.prepareStandbySlot.mock.calls.length === 2);
      assert.deepEqual(h.coordinator.readStandbyCoordinatorState().readySlotNames, [name]);
      assert.deepEqual(h.coordinator.readStandbyCoordinatorState().provisioningSlotNames, []);
      // Repeated triggers cannot duplicate an in-flight check, even past its due time.
      vi.setSystemTime(Date.now() + 60_001);
      h.ensure();
      await until(() => h.pending.length > 0);
      const claimId = createHostedStandbyClaimId();
      assert.deepEqual(h.claim(claimId), { outcome: "claimed", slotName: name });
      if (result === "timeout") await vi.advanceTimersByTimeAsync(HOSTED_STANDBY_READY_TIMEOUT_MS);
      gate.resolve(undefined);
      await alarm;
      await h.flush();
      // A claim is already authoritative before its bind RPC arrives.
      assert.equal(slot.retireStandbySlot.mock.calls.length, 0);
      assert.equal(slot.prepareStandbySlot.mock.calls.length, 2);
      assert.equal((await slot.readStandbySlotBinding()).state, "unbound");
      assert(!h.coordinator.readStandbyCoordinatorState().readySlotNames.includes(name));
      assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 1);
      await slot.bindStandbySlot({ claimId, slotName: name, releaseId: RELEASE_ID,
        region: HOSTED_RUNNER_REGION, userId: "member_recheck" });
      assert.equal((await slot.readStandbySlotBinding()).state, "bound");
      assert.deepEqual(h.claim(claimId), { outcome: "claimed", slotName: name });
      await h.flush();
    });
  }

  it("retires a failed unclaimed recheck and replenishes the sole standby", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const h = createCoordinatorHarness({ target: "1", async prepare(input) {
      if (input.recheck) throw new Error("synthetic unhealthy standby");
    } });
    h.ensure();
    await h.flush();
    const name = h.coordinator.readStandbyCoordinatorState().readySlotNames[0]!;
    vi.setSystemTime(CLAIMED_AT_MS + 60_000);
    await h.coordinator.alarm();
    await h.flush();
    h.ensure();
    await h.flush();
    assert.equal((await h.slots.get(name)!.readStandbySlotBinding()).state, "retired");
    assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 1);
    assert(!h.coordinator.readStandbyCoordinatorState().readySlotNames.includes(name));
  });

  it("replaces a failed sole recheck in the same alarm pass without another trigger", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const h = createCoordinatorHarness({ target: "1", async prepare(input) {
      if (input.recheck) throw new Error("synthetic unhealthy standby");
    } });
    h.ensure();
    await h.flush();
    const name = h.coordinator.readStandbyCoordinatorState().readySlotNames[0]!;
    vi.setSystemTime(CLAIMED_AT_MS + 60_000);
    await h.coordinator.alarm();
    await h.flush();
    const state = h.coordinator.readStandbyCoordinatorState();
    assert.equal((await h.slots.get(name)!.readStandbySlotBinding()).state, "retired");
    assert.deepEqual(state.provisioningSlotNames, []);
    assert.equal(state.readySlotNames.length, 1);
    assert.notEqual(state.readySlotNames[0], name);
    assert.equal(prepareCount(h), 3);
    assert.deepEqual(standbyPoints(h, "prepare").map(({ detail, outcome }) => [detail, outcome]),
      [["refill", "ready"], ["reproof", "failed"], ["refill", "ready"]]);
  });

  it("keeps a failed replacement after a failed recheck within the lane's existing bound", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    let first: string | null = null;
    const h = createCoordinatorHarness({ target: "1", async prepare(input) {
      first ??= input.slotName;
      if (input.recheck || input.slotName !== first) throw new Error("synthetic unhealthy standby");
    } });
    h.ensure();
    await h.flush();
    vi.setSystemTime(CLAIMED_AT_MS + 60_000);
    h.setAlarm.mockClear();
    await h.coordinator.alarm();
    await h.flush();
    assert.equal(prepareCount(h), 3);
    assert.deepEqual(h.coordinator.readStandbyCoordinatorState().readySlotNames, []);
    assert.deepEqual(standbyPoints(h, "prepare").map(({ detail, outcome }) => [detail, outcome]),
      [["refill", "ready"], ["reproof", "failed"], ["refill", "failed"]]);
    // The failed refill keeps its existing backoff: the next attempt belongs to the recovery alarm.
    assert(h.setAlarm.mock.calls.some(([at]) => Number(at) === Date.now() + HOSTED_STANDBY_RETRY_MS));
  });

  for (const fence of ["off", "release"] as const) {
    it(`does not replace a failed recheck after ${fence === "off" ? "standby is turned off" : "the release changes"}`, async () => {
      vi.useFakeTimers();
      vi.setSystemTime(CLAIMED_AT_MS);
      const gate = createDeferred<void>();
      const h = createCoordinatorHarness({ target: "1", async prepare(input) {
        if (input.recheck) {
          await gate.promise;
          throw new Error("synthetic unhealthy standby");
        }
      } });
      h.ensure();
      await h.flush();
      vi.setSystemTime(CLAIMED_AT_MS + 60_000);
      const alarm = h.coordinator.alarm();
      await until(() => prepareCount(h) === 2);
      if (fence === "off") h.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
      else h.environment.CF_VERSION_METADATA = { id: "release_2" };
      gate.resolve(undefined);
      await alarm;
      await h.flush();
      assert.equal(prepareCount(h), 2);
      assert.deepEqual(h.coordinator.readStandbyCoordinatorState().readySlotNames, []);
      assert.deepEqual(h.coordinator.readStandbyCoordinatorState().provisioningSlotNames, []);
    });
  }
  it("refills reported loss while reproof is pending and ignores its late result", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const gate = createDeferred<void>();
    const h = createCoordinatorHarness({ target: "1", async prepare(input) {
      if (input.recheck) await gate.promise;
    } });
    h.ensure();
    await h.flush();
    const slotName = h.coordinator.readStandbyCoordinatorState().readySlotNames[0]!;
    vi.setSystemTime(CLAIMED_AT_MS + 60_000);
    const alarm = h.coordinator.alarm();
    await until(() => prepareCount(h) === 2);
    h.coordinator.reportStandbySlotStopped({ slotName, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION });
    await until(() => h.coordinator.readStandbyCoordinatorState().readySlotNames.length === 1);
    const replacement = h.coordinator.readStandbyCoordinatorState().readySlotNames[0]!;
    assert.notEqual(replacement, slotName);
    gate.resolve(undefined);
    await alarm;
    await h.flush();
    assert.deepEqual(h.coordinator.readStandbyCoordinatorState().readySlotNames, [replacement]);
    assert.equal((await h.slots.get(slotName)!.readStandbySlotBinding()).state, "retired");
    assert.equal(prepareCount(h), 3);
    assert.equal(standbyPoints(h, "loss").length, 1);
  });

  it("immediately refills and retires a reported ready loss, recording it only once", async () => {
    const h = createCoordinatorHarness({ target: "1" });
    h.ensure();
    await h.flush();
    const slotName = h.coordinator.readStandbyCoordinatorState().readySlotNames[0]!;
    const report = { slotName, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION };
    h.coordinator.reportStandbySlotStopped(report);
    assert.deepEqual(h.coordinator.readStandbyCoordinatorState().readySlotNames, []);
    h.coordinator.reportStandbySlotStopped(report);
    assert.deepEqual(standbyPoints(h, "loss"), [
      { detail: "stopped", outcome: "", ready: 0, provisioning: 0, target: 1 },
    ]);
    await h.flush();
    expect(h.slots.get(slotName)!.retireStandbySlot).toHaveBeenCalledExactlyOnceWith({});
    assert.equal((await h.slots.get(slotName)!.readStandbySlotBinding()).state, "retired");
    const replacement = h.coordinator.readStandbyCoordinatorState().readySlotNames[0]!;
    assert.notEqual(replacement, slotName);
    assert.deepEqual(h.claim(), { outcome: "claimed", slotName: replacement });
    await h.flush();
  });

  it("ignores provisioning and unknown loss reports without triggering work", async () => {
    const gate = createDeferred<void>();
    const h = createCoordinatorHarness({ target: "1", prepare: () => gate.promise });
    h.ensure();
    await until(() => prepareCount(h) === 1);
    const before = h.coordinator.readStandbyCoordinatorState();
    const pending = h.pending.length;
    for (const slotName of [before.provisioningSlotNames[0]!, createHostedRunnerSlotName(RELEASE_ID)]) {
      h.coordinator.reportStandbySlotStopped({ slotName, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION });
    }
    assert.deepEqual(h.coordinator.readStandbyCoordinatorState(), before);
    assert.equal(h.pending.length, pending);
    assert.deepEqual(standbyPoints(h, "loss"), []);
    gate.resolve(undefined);
    await h.flush();
    assert.equal(prepareCount(h), 1);
    expect(h.slots.get(before.provisioningSlotNames[0]!)!.retireStandbySlot).not.toHaveBeenCalled();
  });

  it.each(["claim first", "report first"] as const)("fences racing loss and claim: %s", async (order) => {
    const h = createCoordinatorHarness({ target: "1" });
    h.ensure();
    await h.flush();
    const slotName = h.coordinator.readStandbyCoordinatorState().readySlotNames[0]!;
    const identity = { slotName, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION };
    const claimId = createHostedStandbyClaimId();
    if (order === "claim first") {
      assert.deepEqual(h.claim(claimId), { outcome: "claimed", slotName });
      const pending = h.pending.length;
      h.coordinator.reportStandbySlotStopped(identity);
      assert.equal(h.pending.length, pending);
      assert.deepEqual(standbyPoints(h, "loss"), []);
    } else {
      h.coordinator.reportStandbySlotStopped(identity);
      assert.equal(h.claim(claimId).outcome, "no_ready_slot");
    }
    await h.flush();
    const slot = h.slots.get(slotName)!;
    if (order === "claim first") {
      expect(slot.retireStandbySlot).not.toHaveBeenCalled();
      await slot.bindStandbySlot({ ...identity, claimId, userId: "member_claimed" });
      h.coordinator.reportStandbySlotStopped(identity);
      await h.flush();
      assert.equal((await slot.readStandbySlotBinding()).state, "bound");
      assert.deepEqual(h.claim(claimId), { outcome: "claimed", slotName });
      await h.flush();
      expect(slot.retireStandbySlot).not.toHaveBeenCalled();
    } else {
      assert.equal((await slot.readStandbySlotBinding()).state, "retired");
    }
  });

  it("rejects loss reports with a different coordinator identity", async () => {
    const h = createCoordinatorHarness({ target: "1" });
    h.ensure();
    await h.flush();
    const before = h.coordinator.readStandbyCoordinatorState();
    const slotName = before.readySlotNames[0]!;
    for (const identity of [
      { releaseId: "release_2", region: HOSTED_RUNNER_REGION },
      { releaseId: RELEASE_ID, region: HOSTED_STANDBY_REGION },
    ]) {
      expect(() => h.coordinator.reportStandbySlotStopped({ ...identity, slotName }))
        .toThrow("identity is immutable");
    }
    assert.deepEqual(h.coordinator.readStandbyCoordinatorState(), before);
    assert.deepEqual(standbyPoints(h, "loss"), []);
    expect(h.slots.get(slotName)!.retireStandbySlot).not.toHaveBeenCalled();
  });

  it("keeps rechecking inventory claimable across coordinator reset", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const gate = createDeferred<void>();
    const h = createCoordinatorHarness({ target: "1", async prepare(input) {
      if (input.recheck) await gate.promise;
    } });
    h.ensure();
    await h.flush();
    const name = h.coordinator.readStandbyCoordinatorState().readySlotNames[0]!;
    vi.setSystemTime(CLAIMED_AT_MS + 60_000);
    const alarm = h.coordinator.alarm();
    await until(() => prepareCount(h) === 2);
    const recovered = createCoordinatorHarness({ target: "1", db: copyCoordinatorDatabase(h.db) });
    assert.deepEqual(recovered.claim(), { outcome: "claimed", slotName: name });
    await recovered.flush();
    // Shrink while the old observer is pending: success cannot restore inventory.
    h.environment.HOSTED_EXECUTION_STANDBY_TARGET = "0";
    h.ensure();
    gate.resolve(undefined);
    await alarm;
    await h.flush();
    assert.deepEqual(h.coordinator.readStandbyCoordinatorState().readySlotNames, []);
    assert.equal((await h.slots.get(name)!.readStandbySlotBinding()).state, "retired");
  });

  it("rechecks a sole ready slot every minute without extending its own deadline twice", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const h = createCoordinatorHarness({ target: "1" });
    h.ensure();
    await h.flush();
    for (let minute = 1; minute <= 3; minute += 1) {
      vi.setSystemTime(CLAIMED_AT_MS + minute * 60_000);
      await h.coordinator.alarm();
      await h.flush();
      assert.equal(prepareCount(h), minute + 1);
      assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 1);
    }
  });

  it("staggers overdue reproofs even after downtime and repeated ensure calls", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const h = createCoordinatorHarness();
    h.ensure();
    await h.flush();
    vi.setSystemTime(CLAIMED_AT_MS + 10 * 60_000);
    await h.coordinator.alarm();
    for (let index = 0; index < 10; index += 1) h.ensure();
    await h.flush();
    assert.equal(prepareCount(h), 3);
    assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 2);
    vi.setSystemTime(Date.now() + 30_000);
    await h.coordinator.alarm();
    await h.flush();
    assert.equal(prepareCount(h), 4);
  });

  it("migrates production singleton rows and tombstones into legacy-only drain without reviving them on reset", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS + HOSTED_STANDBY_ORPHAN_GRACE_MS + 1);
    const db = new DatabaseSync(":memory:");
    const ready = createHostedStandbySlotName(RELEASE_ID);
    const pending = createHostedStandbySlotName(RELEASE_ID);
    const claimed = createHostedStandbySlotName(RELEASE_ID);
    seedLegacyCoordinator(db, ready, pending, claimed);
    const h = createCoordinatorHarness({ db });
    assert.equal(h.coordinator.readStandbyCoordinatorState().region, HOSTED_STANDBY_REGION);
    assert.deepEqual(h.coordinator.readStandbyCoordinatorState().readySlotNames, []);
    const bound = h.legacyGet(claimed);
    await bound.bindStandbySlot({
      claimId: createHostedStandbyClaimId(), releaseId: RELEASE_ID,
      region: HOSTED_STANDBY_REGION, slotName: claimed, userId: "member_legacy",
    });
    await h.coordinator.alarm();
    await h.flush();
    assert.equal(h.runnerGet.mock.calls.length, 0);
    assert.equal(h.legacySlots.get(ready)?.retireStandbySlot.mock.calls.length, 1);
    assert.equal(h.legacySlots.get(pending)?.retireStandbySlot.mock.calls.length, 1);
    assert.equal(bound.retireStandbySlot.mock.calls.length, 0);
    assert.equal(countClaimTombstones(db), 0);
    assert.equal(db.prepare("SELECT * FROM standby_coordinator_slot").all().length, 0);
    const recovered = new StandbyRunnerCoordinatorDurableObject(h.state, h.environment);
    await recovered.alarm();
    await h.flush();
    assert.equal(h.legacySlots.get(ready)?.retireStandbySlot.mock.calls.length, 1);
    for (const [, options] of h.legacyGet.mock.calls.slice(1)) {
      assert.equal(options?.locationHint, HOSTED_STANDBY_LOCATION_HINT);
    }
  });

  it("never retires a member that binds during its handoff grace period", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const h = createCoordinatorHarness();
    h.ensure();
    await h.flush();
    const claimId = createHostedStandbyClaimId();
    const claim = h.claim(claimId);
    assert(claim.outcome === "claimed");
    const slot = h.slots.get(claim.slotName);
    assert(slot);
    h.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
    await h.coordinator.alarm();
    await slot.bindStandbySlot({
      claimId, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION,
      slotName: claim.slotName, userId: "member_late_bind",
    });
    vi.setSystemTime(Date.now() + HOSTED_STANDBY_ORPHAN_GRACE_MS + 1);
    await h.coordinator.alarm();
    await h.flush();
    assert.equal(slot.retireStandbySlot.mock.calls.length, 0);
    assert.equal(countClaimTombstones(h.db), 0);
    assert.equal((await slot.readStandbySlotBinding()).state, "bound");
  });

  it("lets the slot's existing fence reject a bind racing the coordinator's retirement read", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const h = createCoordinatorHarness();
    h.ensure();
    await h.flush();
    const claimId = createHostedStandbyClaimId();
    const claim = h.claim(claimId);
    assert(claim.outcome === "claimed");
    const slot = h.slots.get(claim.slotName);
    assert(slot);
    slot.readStandbySlotCoordinatorState.mockImplementationOnce(async () => {
      await slot.bindStandbySlot({ claimId, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION,
        slotName: claim.slotName, userId: "member_racing_bind" });
      return { coordinatorOwned: true, state: "unbound", releaseId: RELEASE_ID, slotName: claim.slotName };
    });
    h.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
    vi.setSystemTime(Date.now() + HOSTED_STANDBY_ORPHAN_GRACE_MS + 1);
    await h.coordinator.alarm();
    await h.flush();
    assert.equal(countClaimTombstones(h.db), 1);
    assert.equal((await slot.readStandbySlotBinding()).state, "bound");
    vi.setSystemTime(Date.now() + HOSTED_STANDBY_RETRY_MS);
    await h.coordinator.alarm();
    await h.flush();
    assert.equal(countClaimTombstones(h.db), 0);
    assert.equal(slot.retireStandbySlot.mock.calls.length, 1);
  });

  it("releases retiring non-coordinator ownership, but keeps unknown exact targets", async () => {
    const h = createCoordinatorHarness();
    h.ensure();
    await h.flush();
    const [first, second] = [...h.slots.entries()];
    assert(first && second);
    first[1].readStandbySlotCoordinatorState.mockResolvedValue({
      coordinatorOwned: false, state: "retiring", releaseId: RELEASE_ID, slotName: first[0],
    });
    second[1].readStandbySlotCoordinatorState.mockRejectedValue(new Error("binding unavailable"));
    h.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
    h.ensure();
    await h.flush();
    assert.equal(first[1].retireStandbySlot.mock.calls.length, 0);
    assert.equal(second[1].retireStandbySlot.mock.calls.length, 0);
    const rows = h.db.prepare("SELECT slot_name FROM standby_coordinator_slot").all();
    assert.deepEqual(rows.map((row) => row.slot_name), [second[0]]);
  });

  it("refills while a bounded indexed tombstone cleanup batch has a hanging RPC", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const h = createCoordinatorHarness();
    h.ensure();
    await h.flush();
    const oldNames: string[] = [];
    for (let index = 0; index < 80; index += 1) {
      const name = createHostedRunnerSlotName(RELEASE_ID);
      oldNames.push(name);
      h.db.prepare(`INSERT INTO standby_claim_tombstone
        (claim_id, slot_name, claimed_at_ms, check_at_ms) VALUES (?, ?, ?, ?)`)
        .run(createHostedStandbyClaimId(), name, CLAIMED_AT_MS - HOSTED_STANDBY_ORPHAN_GRACE_MS, index);
    }
    const first = oldNames[0];
    assert(first);
    h.runnerGet(first).readStandbySlotCoordinatorState.mockImplementation(() => new Promise(() => {}));
    const alarm = h.coordinator.alarm();
    await until(() => h.slots.get(first)?.readStandbySlotCoordinatorState.mock.calls.length === 1);
    assert.equal(h.claim().outcome, "claimed");
    assert.equal(h.claim().outcome, "claimed");
    await until(() => h.coordinator.readStandbyCoordinatorState().readySlotNames.length === 2);
    // No timer has advanced: fill completed before the hanging cleanup read.
    assert.equal(Date.now(), CLAIMED_AT_MS);
    await vi.advanceTimersByTimeAsync(1_000);
    await alarm;
    await h.flush();
    assert(h.db.prepare("SELECT slot_name FROM standby_claim_tombstone WHERE slot_name = ?").get(first));
    assert(countClaimTombstones(h.db) > 60);
    const plan = h.db.prepare(`EXPLAIN QUERY PLAN SELECT claim_id, slot_name
      FROM standby_claim_tombstone WHERE check_at_ms <= ?
      ORDER BY check_at_ms, claim_id LIMIT 4`).all(Date.now());
    assert(JSON.stringify(plan).includes("standby_claim_check"));
    const reads = h.slots.get(first)?.readStandbySlotCoordinatorState.mock.calls.length;
    const remaining = countClaimTombstones(h.db);
    await h.coordinator.alarm();
    await h.flush();
    assert.equal(h.slots.get(first)?.readStandbySlotCoordinatorState.mock.calls.length, reads);
    assert(countClaimTombstones(h.db) < remaining);
  });

  it("retains failed retirement facts across alarms and never prepares the used slot again", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const h = createCoordinatorHarness();
    h.ensure();
    await h.flush();
    const claim = h.claim();
    assert(claim.outcome === "claimed");
    const slot = h.slots.get(claim.slotName);
    assert(slot);
    slot.retireStandbySlot.mockRejectedValueOnce(new Error("retirement unavailable"));
    h.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
    vi.setSystemTime(Date.now() + HOSTED_STANDBY_ORPHAN_GRACE_MS + 1);
    await h.coordinator.alarm();
    await h.flush();
    assert.equal(countClaimTombstones(h.db), 1);
    assert.equal(h.db.prepare("SELECT slot_name FROM standby_claim_tombstone").get()?.slot_name, claim.slotName);
    vi.setSystemTime(Date.now() + HOSTED_STANDBY_RETRY_MS);
    await h.coordinator.alarm();
    await h.flush();
    assert.equal(countClaimTombstones(h.db), 0);
    assert.equal(slot.prepareStandbySlot.mock.calls.length, 1);
    assert.equal((await slot.readStandbySlotBinding()).state, "retired");
  });

  it("keeps a timed-out retirement until late completion is proven by a later binding read", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const h = createCoordinatorHarness({ target: "1" });
    h.ensure();
    await h.flush();
    const [name, slot] = [...h.slots.entries()][0] ?? [];
    assert(name && slot);
    const gate = createDeferred<void>();
    const retire = slot.retireStandbySlot.getMockImplementation();
    assert(retire);
    slot.retireStandbySlot.mockImplementationOnce(async (input) => { await gate.promise; return retire(input); });
    h.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
    const alarm = h.coordinator.alarm();
    await until(() => slot.retireStandbySlot.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(1_000);
    await alarm;
    await h.flush();
    assert.equal(h.db.prepare("SELECT slot_name FROM standby_coordinator_slot").get()?.slot_name, name);
    gate.resolve(undefined);
    await until(async () => (await slot.readStandbySlotBinding()).state === "retired");
    vi.setSystemTime(Date.now() + HOSTED_STANDBY_RETRY_MS);
    await h.coordinator.alarm();
    await h.flush();
    assert.equal(h.db.prepare("SELECT * FROM standby_coordinator_slot").all().length, 0);
    assert.equal(slot.retireStandbySlot.mock.calls.length, 1);
  });

  it("replaces a failed preparation without ever re-preparing its unresolved drain target", async () => {
    const h = createCoordinatorHarness({ target: "1", async prepare(input) {
      if (h.slots.size === 1) {
        h.slots.get(input.slotName)?.readStandbySlotCoordinatorState
          .mockRejectedValue(new Error("binding unavailable"));
        throw new Error("preparation failed");
      }
    } });
    h.ensure();
    await h.flush();
    const old = [...h.slots.entries()][0];
    assert(old);
    assert.equal(h.db.prepare("SELECT slot_name FROM standby_coordinator_slot WHERE phase = 'draining'").get()?.slot_name, old[0]);
    h.ensure();
    await h.flush();
    assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 1);
    assert.notEqual(h.coordinator.readStandbyCoordinatorState().readySlotNames[0], old[0]);
    assert.equal(old[1].prepareStandbySlot.mock.calls.length, 1);
    assert.equal(h.slots.size, 2);
  });

  it("preserves inventory on a mismatched binding proof rather than retiring another target", async () => {
    const h = createCoordinatorHarness({ target: "1" });
    h.ensure();
    await h.flush();
    const entry = [...h.slots.entries()][0];
    assert(entry);
    entry[1].readStandbySlotCoordinatorState.mockResolvedValue({
      coordinatorOwned: true, releaseId: RELEASE_ID,
      slotName: createHostedRunnerSlotName(RELEASE_ID), state: "unbound",
    });
    h.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
    await h.coordinator.alarm();
    await h.flush();
    assert.equal(entry[1].retireStandbySlot.mock.calls.length, 0);
    assert.equal(h.db.prepare("SELECT slot_name FROM standby_coordinator_slot").get()?.slot_name, entry[0]);
  });

  it("surfaces failed recovery-alarm persistence for platform retry without external retirement", async () => {
    const h = createCoordinatorHarness();
    h.ensure();
    await h.flush();
    h.environment.HOSTED_EXECUTION_STANDBY_MODE = "off";
    h.setAlarm.mockRejectedValue(new Error("alarm persistence unavailable"));
    await assert.rejects(h.coordinator.alarm(), /alarm persistence unavailable/u);
    await assert.rejects(h.flush(), /alarm persistence unavailable/u);
    assert.equal(h.db.prepare("SELECT * FROM standby_coordinator_slot").all().length, 2);
    for (const slot of h.slots.values()) assert.equal(slot.retireStandbySlot.mock.calls.length, 0);
  });

  it("remembers a late preparation after its deadline even after an earlier cleanup settled", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(CLAIMED_AT_MS);
    const gate = createDeferred<void>();
    const h = createCoordinatorHarness({ target: "1", prepare: () => gate.promise });
    h.ensure();
    await until(() => h.slots.size === 1);
    const [name, slot] = [...h.slots.entries()][0] ?? [];
    assert(name && slot);
    await vi.advanceTimersByTimeAsync(HOSTED_STANDBY_READY_TIMEOUT_MS);
    await h.flush();
    assert.equal((await slot.readStandbySlotBinding()).state, "retired");
    assert.equal(h.db.prepare("SELECT * FROM standby_coordinator_slot").all().length, 0);
    const reads = slot.readStandbySlotCoordinatorState.mock.calls.length;
    gate.resolve(undefined);
    await until(() => slot.readStandbySlotCoordinatorState.mock.calls.length > reads);
    await h.flush();
    assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 0);
    assert.equal(h.slots.size, 1);
    assert.equal(slot.prepareStandbySlot.mock.calls.length, 1);
    assert.equal(h.db.prepare("SELECT * FROM standby_coordinator_slot").all().length, 0);
  });

  it("drains idle standby slots at 01:00 ET without touching bound slots, stays dormant overnight, and refills at 06:00 ET", async () => {
    const beforeQuietMs = Date.parse("2026-01-15T05:59:30Z"); // 00:59:30 EST
    const quietStartMs = Date.parse("2026-01-15T06:00:00Z");  // 01:00:00 EST
    const quietMidMs = Date.parse("2026-01-15T08:30:00Z");    // 03:30:00 EST
    const daytimeResumeMs = Date.parse("2026-01-15T11:00:00Z"); // 06:00:00 EST

    vi.setSystemTime(beforeQuietMs);
    const h = createCoordinatorHarness({ target: "2" });
    h.ensure();
    await h.flush();
    assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 2);

    // Bind one claimed slot before quiet hours start; it must stay untouched.
    const preQuietClaimId = createHostedStandbyClaimId();
    const preQuietClaim = h.claim(preQuietClaimId);
    assert.equal(preQuietClaim.outcome, "claimed");
    if (preQuietClaim.outcome !== "claimed") throw new Error("Expected a pre-quiet claim.");
    const boundSlot = h.slots.get(preQuietClaim.slotName)!;
    await boundSlot.bindStandbySlot({
      claimId: preQuietClaimId,
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
      slotName: preQuietClaim.slotName,
      userId: "member_overnight",
    });
    await h.flush();
    const idleReadyBeforeQuiet = h.coordinator.readStandbyCoordinatorState().readySlotNames;
    assert.equal(idleReadyBeforeQuiet.length, 2);

    // Cross into 01:00 EST: recovery alarm drains and retires all idle slots
    // while preserving the bound member slot and pre-quiet claim replay.
    vi.setSystemTime(quietStartMs);
    h.setAlarm.mockClear();
    await h.coordinator.alarm();
    await h.flush();
    assert.deepEqual(h.coordinator.readStandbyCoordinatorState().readySlotNames, []);
    assert.deepEqual(h.coordinator.readStandbyCoordinatorState().provisioningSlotNames, []);
    for (const idleName of idleReadyBeforeQuiet) {
      assert.equal((await h.slots.get(idleName)!.readStandbySlotBinding()).state, "retired");
    }
    assert.equal((await boundSlot.readStandbySlotBinding()).state, "bound");
    assert.equal(boundSlot.retireStandbySlot.mock.calls.length, 0);

    // Pre-quiet claim replay still succeeds during quiet hours; fresh claims
    // miss cleanly with target: 0 and trigger no refills.
    assert.deepEqual(h.claim(preQuietClaimId), preQuietClaim);
    vi.setSystemTime(quietMidMs);
    const preparedBeforeMid = prepareCount(h);
    h.analytics.writeDataPoint.mockClear();
    assert.equal(h.claim().outcome, "no_ready_slot");
    assert.deepEqual(standbyPoints(h, "claim"), [
      { detail: "no_ready_slot", outcome: "", ready: 0, provisioning: 0, target: 0 },
    ]);
    // After the pre-quiet claim tombstone expires and cleans up, the coordinator
    // schedules no further recovery alarms while quiet.
    await h.coordinator.alarm();
    await h.flush();
    h.setAlarm.mockClear();
    h.ensure();
    await h.flush();
    assert.equal(prepareCount(h), preparedBeforeMid);
    assert.equal(h.setAlarm.mock.calls.length, 0);
    assert.deepEqual(h.coordinator.readStandbyCoordinatorState().readySlotNames, []);

    // Cross 06:00 EST: scheduled ensureReadyStandby refills daytime inventory.
    vi.setSystemTime(daytimeResumeMs);
    h.ensure();
    await h.flush();
    assert.equal(h.coordinator.readStandbyCoordinatorState().readySlotNames.length, 2);
    assert.equal(prepareCount(h), preparedBeforeMid + 2);
  });

  it("keeps the hosted-local test coordinator active during the overnight quiet window", async () => {
    vi.setSystemTime(Date.parse("2026-01-15T08:00:00Z")); // 03:00 EST
    expect(resolveHostedLocalTestStandbyTarget({
      HOSTED_EXECUTION_STANDBY_MODE: "allocate",
      HOSTED_EXECUTION_STANDBY_TARGET: "2",
    })).toBe(2);
    expect(resolveHostedLocalTestStandbyTarget({
      HOSTED_EXECUTION_STANDBY_MODE: "off",
      HOSTED_EXECUTION_STANDBY_TARGET: "2",
    })).toBe(0);
    const h = createCoordinatorHarness({ target: "2" });
    const localCoordinator = new HostedLocalTestStandbyRunnerCoordinatorDurableObject(
      h.state,
      h.environment as never,
    );
    localCoordinator.ensureReadyStandby({ releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION });
    await h.flush();
    assert.equal(localCoordinator.readStandbyCoordinatorState().readySlotNames.length, 2);
  });
});

describe("standby scheduled bootstrap", () => {
  it("targets the current release in GLOBAL and leaves convergence to the coordinator", async () => {
    const ensureReadyStandby = vi.fn(async () => ({ accepted: true as const }));
    const getByName = vi.fn(() => ({
      claimReadyStandby: vi.fn(),
      ensureReadyStandby,
      reportStandbySlotStopped: vi.fn(),
    }));
    const pending: Promise<unknown>[] = [];

    handleStandbyRunnerScheduled({
      CF_VERSION_METADATA: { id: RELEASE_ID },
      HOSTED_EXECUTION_STANDBY_MODE: "off",
      STANDBY_COORDINATOR: { getByName },
    }, {
      waitUntil(promise) {
        pending.push(promise);
      },
    });
    await Promise.all(pending);

    expect(getByName).toHaveBeenCalledWith(
      "standby-coordinator--v-release_1--r-global",
      { locationHint: HOSTED_STANDBY_LOCATION_HINT },
    );
    expect(ensureReadyStandby).toHaveBeenCalledWith({
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
    });
  });

  it("does nothing for an older deployment that has no standby variable", () => {
    const getByName = vi.fn();
    const waitUntil = vi.fn();

    handleStandbyRunnerScheduled({
      CF_VERSION_METADATA: { id: RELEASE_ID },
      STANDBY_COORDINATOR: { getByName },
    }, { waitUntil });

    expect(getByName).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });
});

describe("hosted-local standby readiness route", () => {
  it("polls an in-progress slot without enqueueing duplicate maintenance", async () => {
    const state = {
      provisioningSlotNames: [createHostedRunnerSlotName(RELEASE_ID), createHostedRunnerSlotName(RELEASE_ID)],
      readySlotNames: [],
      releaseId: RELEASE_ID,
      region: HOSTED_RUNNER_REGION,
    };
    const ensureReadyStandby = vi.fn(async () => ({ accepted: true as const }));
    const readStandbyCoordinatorState = vi.fn(async () => state);

    const response = await handleTestEnsureStandbyReadyRoute({
      env: {
        CF_VERSION_METADATA: { id: RELEASE_ID },
        HOSTED_EXECUTION_STANDBY_MODE: "allocate",
        MURPH_HOSTED_LOCAL_TEST_ROUTES: "1",
        NODE_ENV: "test",
        STANDBY_COORDINATOR: {
          getByName: vi.fn(() => ({
            claimReadyStandby: vi.fn(),
            ensureReadyStandby,
            readStandbyCoordinatorState,
          })),
        },
      },
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(state);
    expect(ensureReadyStandby).not.toHaveBeenCalled();
    expect(readStandbyCoordinatorState).toHaveBeenCalledOnce();
  });
  for (const [count, target, expectedEnsures] of [[1, "2", 1], [2, "1", 1], [0, "0", 0]] as const) {
    it(`reconciles readiness count ${count} against target ${target}`, async () => {
      const state = {
        provisioningSlotNames: Array.from({ length: count }, () => createHostedRunnerSlotName(RELEASE_ID)),
        readySlotNames: [], releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION,
      };
      const ensureReadyStandby = vi.fn(async () => ({ accepted: true as const }));
      const getByName = vi.fn(() => ({
        claimReadyStandby: vi.fn(), ensureReadyStandby,
        readStandbyCoordinatorState: vi.fn(async () => state),
      }));
      const response = await handleTestEnsureStandbyReadyRoute({ env: {
        CF_VERSION_METADATA: { id: RELEASE_ID }, HOSTED_EXECUTION_STANDBY_MODE: "allocate",
        HOSTED_EXECUTION_STANDBY_TARGET: target, MURPH_HOSTED_LOCAL_TEST_ROUTES: "1",
        NODE_ENV: "test", STANDBY_COORDINATOR: { getByName },
      } } as never);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), state);
      assert.equal(ensureReadyStandby.mock.calls.length, expectedEnsures);
      assert.deepEqual(getByName.mock.calls, [[
        "standby-coordinator--v-release_1--r-global",
        { locationHint: HOSTED_STANDBY_LOCATION_HINT },
      ]]);
    });
  }

  it("returns the complete claimable inventory for the foreground E2E poller", async () => {
    const h = createCoordinatorHarness();
    h.ensure();
    await h.flush();
    const response = await handleTestEnsureStandbyReadyRoute({ env: {
      ...h.environment, MURPH_HOSTED_LOCAL_TEST_ROUTES: "1", NODE_ENV: "test",
      STANDBY_COORDINATOR: { getByName: () => ({
        async claimReadyStandby(input: Parameters<typeof h.coordinator.claimReadyStandby>[0]) {
          return h.coordinator.claimReadyStandby(input);
        },
        async ensureReadyStandby(input: Parameters<typeof h.coordinator.ensureReadyStandby>[0]) {
          return h.coordinator.ensureReadyStandby(input);
        },
        async readStandbyCoordinatorState() { return h.coordinator.readStandbyCoordinatorState(); },
      }) },
    } } as never);
    const body: { readySlotNames: string[] } = await response.json();
    assert.equal(body.readySlotNames.length, 2);
    const claim = h.claim();
    assert(claim.outcome === "claimed");
    assert.equal(body.readySlotNames[0], claim.slotName);
    assert(!("readySlotName" in body));
    await h.flush();
  });

});

function createCoordinatorHarness(input: {
  db?: DatabaseSync;
  mode?: "off" | "shadow" | "allocate";
  target?: string;
  prepare?: (input: Parameters<HostedStandbyRunnerContainerStubLike["prepareStandbySlot"]>[0]) => Promise<void>;
  runnerImage?: (slotName: string) => { bundleFingerprint: string; sourceFingerprint: string };
} = {}) {
  const pending: Promise<unknown>[] = [];
  const db = input.db ?? new DatabaseSync(":memory:");
  const setAlarm = vi.fn(async (_time: number | Date) => {});
  const state = createDurableObjectState(db, pending, { setAlarm });
  const slots = new Map<string, ReturnType<typeof createCoordinatorSlot>>();
  const legacySlots = new Map<string, ReturnType<typeof createCoordinatorSlot>>();
  const runnerGet = vi.fn((name: string, _options?: { locationHint?: string }) => {
    let slot = slots.get(name);
    if (!slot) {
      slot = createCoordinatorSlot(name, input.prepare, input.runnerImage);
      slots.set(name, slot);
    }
    return slot;
  });
  const legacyGet = vi.fn((name: string, _options?: { locationHint?: string }) => {
    let slot = legacySlots.get(name);
    if (!slot) {
      slot = createCoordinatorSlot(name);
      legacySlots.set(name, slot);
    }
    return slot;
  });
  const analytics = { writeDataPoint: vi.fn<WorkerAnalyticsEngineDatasetLike["writeDataPoint"]>() };
  const environment: Record<string, unknown> & {
    RUNNER_CONTAINER: { getByName: typeof runnerGet };
    STANDBY_RUNNER_CONTAINER: { getByName: typeof legacyGet };
  } = {
    CF_VERSION_METADATA: { id: RELEASE_ID },
    HOSTED_EXECUTION_RUNNER_BUNDLE_FINGERPRINT: BUNDLE_FINGERPRINT,
    HOSTED_EXECUTION_RUNNER_SOURCE_FINGERPRINT: SOURCE_FINGERPRINT,
    HOSTED_STANDBY_ANALYTICS: analytics,
    HOSTED_EXECUTION_STANDBY_MODE: input.mode ?? "allocate",
    HOSTED_EXECUTION_STANDBY_TARGET: input.target,
    RUNNER_CONTAINER: { getByName: runnerGet },
    STANDBY_RUNNER_CONTAINER: { getByName: legacyGet },
  };
  const coordinator = new StandbyRunnerCoordinatorDurableObject(state, environment);
  return {
    analytics, coordinator, db, environment, legacyGet, legacySlots, pending, runnerGet, setAlarm, slots, state,
    claim(claimId = createHostedStandbyClaimId()) {
      return coordinator.claimReadyStandby({
        claimId, deadlineAtEpochMs: Date.now() + 250, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION,
      });
    },
    ensure() { return coordinator.ensureReadyStandby({ releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION }); },
    flush() { return flushBackgroundWork(pending); },
  };
}

function createCoordinatorSlot(
  slotName: string,
  prepare?: (input: Parameters<HostedStandbyRunnerContainerStubLike["prepareStandbySlot"]>[0]) => Promise<void>,
  runnerImage?: (slotName: string) => { bundleFingerprint: string; sourceFingerprint: string },
) {
  const base = createSlotStub(slotName);
  return {
    ...base,
    prepareStandbySlot: vi.fn<HostedStandbyRunnerContainerStubLike["prepareStandbySlot"]>(async (input) => {
      if ((await base.readStandbySlotBinding()).state !== "unbound") throw new Error("Slot is terminal or bound.");
      await prepare?.(input);
      if ((await base.readStandbySlotBinding()).state !== "unbound") throw new Error("Slot became terminal or bound.");
      return { ...await base.prepareStandbySlot(input), runnerImage: runnerImage?.(slotName)
        ?? { bundleFingerprint: BUNDLE_FINGERPRINT, sourceFingerprint: SOURCE_FINGERPRINT } };
    }),
    readStandbySlotCoordinatorState: vi.fn(base.readStandbySlotCoordinatorState),
    retireStandbySlot: vi.fn<HostedStandbyRunnerContainerStubLike["retireStandbySlot"]>(async (input) => {
      const binding = await base.readStandbySlotBinding();
      if (binding.state === "bound" || (binding.state === "retiring" && binding.userId !== null)) {
        throw new Error("Coordinator has no bound-slot retirement authority.");
      }
      return base.retireStandbySlot(input);
    }),
  };
}

function standbyPoints(h: ReturnType<typeof createCoordinatorHarness>, event: "claim" | "prepare" | "loss") {
  return h.analytics.writeDataPoint.mock.calls.map(([point]) => point)
    .filter((point) => point.indexes?.[0] === event)
    .map((point) => {
      assert.deepEqual(point.indexes, [event]);
      assert.equal(point.blobs?.[0], HOSTED_STANDBY_INVENTORY_ANALYTICS_SCHEMA);
      assert.equal(point.blobs?.[1], event);
      assert.equal(point.doubles?.[0], 1);
      assert((point.doubles?.[4] ?? -1) >= 0);
      return {
        detail: point.blobs?.[2],
        outcome: point.blobs?.[3],
        ready: point.doubles?.[1],
        provisioning: point.doubles?.[2],
        target: point.doubles?.[3],
      };
    });
}

function prepareCount(h: ReturnType<typeof createCoordinatorHarness>): number {
  return [...h.slots.values()].reduce((count, slot) => count + slot.prepareStandbySlot.mock.calls.length, 0);
}

async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await predicate()) return;
    await Promise.resolve();
  }
  assert.fail("Expected the asynchronous coordinator boundary to be reached.");
}

function copyCoordinatorDatabase(source: DatabaseSync): DatabaseSync {
  const copy = new DatabaseSync(":memory:");
  for (const table of ["standby_coordinator_meta", "standby_claim_tombstone", "standby_coordinator_slot"]) {
    const schema = source.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.sql;
    assert.equal(typeof schema, "string");
    assert(typeof schema === "string");
    copy.exec(schema);
    for (const row of source.prepare(`SELECT * FROM ${table}`).all()) {
      const values = Object.values(row);
      copy.prepare(`INSERT INTO ${table} VALUES (${values.map(() => "?").join(", ")})`).run(...values);
    }
  }
  return copy;
}

function seedLegacyCoordinator(db: DatabaseSync, ready: string, pending: string, claimed: string): void {
  db.exec(`CREATE TABLE standby_coordinator_meta (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), release_id TEXT NOT NULL,
    region TEXT NOT NULL, ready_slot_name TEXT, provisioning_slot_name TEXT
  ); CREATE TABLE standby_claim_tombstone (
    claim_id TEXT PRIMARY KEY, slot_name TEXT NOT NULL, claimed_at_ms INTEGER NOT NULL
  )`);
  db.prepare("INSERT INTO standby_coordinator_meta VALUES (1, ?, ?, ?, ?)")
    .run(RELEASE_ID, HOSTED_STANDBY_REGION, ready, pending);
  db.prepare("INSERT INTO standby_claim_tombstone VALUES (?, ?, ?)")
    .run(createHostedStandbyClaimId(), claimed, CLAIMED_AT_MS);
}

function createStandbyContainerHarness(input: {
  containerClass?: typeof RunnerContainer;
  bound?: { claimId: string; userId: string };
  unbound?: boolean;
  destroy?: () => Promise<void>;
  nativeStatus?: string;
  environment?: Record<string, unknown>;
  healthRegion?: string;
  healthOverrides?: (read: number) => Record<string, unknown>;
  slotName?: string;
} = {}) {
  const db = new DatabaseSync(":memory:");
  const pending: Promise<unknown>[] = [];
  const state = createDurableObjectState(db, pending);
  let healthReadCount = 0;
  let nativeStatus = input.nativeStatus ?? "running";
  const slotName = input.slotName ?? createHostedRunnerSlotName(RELEASE_ID);
  const environment: Record<string, unknown> = {
    CF_VERSION_METADATA: { id: RELEASE_ID },
    HOSTED_EXECUTION_RUNNER_BUNDLE_FINGERPRINT: BUNDLE_FINGERPRINT,
    HOSTED_EXECUTION_RUNNER_SOURCE_FINGERPRINT: SOURCE_FINGERPRINT,
    ...input.environment,
  };
  if (input.bound || input.unbound) {
    const store = new RunnerSlotBindingStore(state.storage.sql!);
    const identity = { slotName, releaseId: RELEASE_ID, region: HOSTED_RUNNER_REGION };
    store.initialize(identity);
    if (input.bound) store.bind({ ...identity, ...input.bound });
  }
  const containerFetch = vi.fn(async (url: string) => {
    if (url.endsWith("/health")) {
      return new Response(JSON.stringify({
        ...createStandbyHealth(input.healthRegion),
        ...input.healthOverrides?.(++healthReadCount),
      }), {
        headers: { "content-type": "application/json; charset=utf-8" },
        status: 200,
      });
    }
    throw new Error(`Unexpected container URL: ${url}`);
  });
  const nativeFetch = vi.fn((url: string) => containerFetch(url));
  const container = new (input.containerClass ?? RunnerContainer)({
    ...state,
    id: { name: slotName },
    container: {
      get running() { return nativeStatus !== "stopped"; },
      getTcpPort: () => ({ fetch: nativeFetch }),
    },
  }, environment);
  const platformDestroy = input.destroy;
  const destroy = vi.fn(async () => {
    await platformDestroy?.();
    nativeStatus = "stopped";
  });
  const startAndWaitForPorts = vi.fn(async () => {
    nativeStatus = "running";
  });
  const renewActivityTimeout = vi.fn();
  Object.assign(container, {
    containerFetch,
    destroy,
    getState: vi.fn(async () => ({
      lastChange: Date.now(),
      status: nativeStatus,
    })),
    renewActivityTimeout,
    startAndWaitForPorts,
  });
  return {
    async flushWaitUntil() { await Promise.all(pending.splice(0)); },
    nativeFetch,
    containerFetch,
    container,
    environment,
    destroy,
    renewActivityTimeout,
    setNativeStatus(status: string) {
      nativeStatus = status;
    },
    slotName,
    startAndWaitForPorts,
  };
}

function createStandbyHealth(
  cloudflareRegion: string = HOSTED_STANDBY_REGION,
): Record<string, unknown> {
  return {
    activeJobCount: 0,
    codexShellPreflightCompletedAtEpochMs: null,
    codexShellPreflightStatus: "pending",
    cloudflareRegion,
    conversationWarmActivityCompletedAtEpochMs: null,
    heavyRuntimeHydrationCompletedAtEpochMs: Date.now(),
    heavyRuntimeHydrationStatus: "ready",
    hostedRuntimeArchitectureVersion: HOSTED_RUNTIME_ARCHITECTURE_VERSION,
    hostedWorkerReleaseId: RELEASE_ID,
    ok: true,
    poisoned: false,
    processStartedAtEpochMs: Date.now() - 20,
    runnerBundle: {
      bundleFingerprint: BUNDLE_FINGERPRINT,
      sourceFingerprint: SOURCE_FINGERPRINT,
    },
    serverListeningAtEpochMs: Date.now() - 10,
    workspaceInvocationAcceptedCount: 0,
  };
}

function createSlotStub(slotName: string): HostedStandbyRunnerContainerStubLike {
  let binding: HostedStandbySlotBinding = {
    claimId: null,
    releaseId: RELEASE_ID,
    region: HOSTED_STANDBY_REGION,
    slotName,
    state: "unbound",
    userId: null,
  };
  return {
    async bindStandbySlot(input) {
      binding = {
        claimId: input.claimId,
        releaseId: input.releaseId,
        region: input.region,
        slotName: input.slotName,
        state: "bound",
        userId: input.userId,
      };
      return { bound: true, ...input };
    },
    async destroyInstance() {},
    async invoke() {
      throw new Error("Invocation was not expected in this test.");
    },
    async prepareStandbySlot(input) {
      binding = {
        claimId: null,
        releaseId: input.releaseId,
        region: input.region,
        slotName: input.slotName,
        state: "unbound",
        userId: null,
      };
      return { prepared: true, ...input };
    },
    async readStandbySlotBinding() {
      return binding;
    },
    async readStandbySlotCoordinatorState() {
      return {
        coordinatorOwned: binding.userId === null,
        releaseId: binding.releaseId,
        slotName: binding.slotName,
        state: binding.state,
      };
    },
    async resolveRetainedStandbySlot() {
      return binding;
    },
    async retireStandbySlot() {
      binding = {
        claimId: null,
        releaseId: binding.releaseId,
        region: HOSTED_STANDBY_REGION,
        slotName: binding.slotName,
        state: "retired",
        userId: null,
      };
      return { retired: true };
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
}

async function flushBackgroundWork(pending: Promise<unknown>[]): Promise<void> {
  while (pending.length > 0) {
    await Promise.all(pending.splice(0));
  }
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve = (_value: T): void => {
    throw new Error("Deferred promise was resolved before initialization.");
  };
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}

function createDurableObjectState(
  db: DatabaseSync,
  pending: Promise<unknown>[],
  input: {
    setAlarm?: (scheduledTime: number | Date) => Promise<void>;
  } = {},
): DurableObjectStateLike {
  const sql = new SqliteDurableObjectSqlStorage(db);
  const values = new Map<string, unknown>();
  return {
    storage: {
      async delete(key) {
        return values.delete(key);
      },
      async deleteAlarm() {},
      async get<T>(key: string) {
        return values.get(key) as T | undefined;
      },
      async getAlarm() {
        return null;
      },
      async put<T>(key: string, value: T) {
        values.set(key, value);
      },
      setAlarm: input.setAlarm ?? (async () => {}),
      sql,
      transactionSync<T>(callback: () => T): T {
        db.exec("BEGIN IMMEDIATE");
        try {
          const result = callback();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    },
    waitUntil(promise) {
      pending.push(promise);
    },
  };
}

function countClaimTombstones(db: DatabaseSync): number {
  return db.prepare(
    "SELECT claim_id FROM standby_claim_tombstone",
  ).all().length;
}

class SqliteDurableObjectSqlStorage implements DurableObjectSqlStorageLike {
  constructor(private readonly db: DatabaseSync) {}

  exec<T extends Record<string, DurableObjectSqlValue>>(
    query: string,
    ...bindings: unknown[]
  ): DurableObjectSqlCursorLike<T> {
    const statement = this.db.prepare(query);
    const normalized = query.trimStart().toUpperCase();
    if (
      normalized.startsWith("SELECT")
      || normalized.startsWith("PRAGMA")
      || normalized.startsWith("WITH")
    ) {
      const rows = statement.all(...bindings as SQLInputValue[]) as T[];
      return new SqliteCursor(
        rows,
        statement.columns().map((column) => column.name),
        rows.length,
        0,
      );
    }
    const result = statement.run(...bindings as SQLInputValue[]);
    return new SqliteCursor([], [], 0, Number(result.changes));
  }
}

class SqliteCursor<T extends Record<string, DurableObjectSqlValue>>
  implements DurableObjectSqlCursorLike<T> {
  private index = 0;

  constructor(
    private readonly rows: T[],
    readonly columnNames: string[],
    readonly rowsRead: number,
    readonly rowsWritten: number,
  ) {}

  [Symbol.iterator](): Iterator<T> {
    return this.rows[Symbol.iterator]();
  }

  next(): IteratorResult<T> {
    const value = this.rows[this.index];
    if (!value) {
      return { done: true, value: undefined };
    }
    this.index += 1;
    return { done: false, value };
  }

  one(): T {
    const row = this.rows[0];
    if (!row) {
      throw new Error("Expected one SQLite row.");
    }
    return row;
  }

  toArray(): T[] {
    return [...this.rows];
  }

  *raw<U extends DurableObjectSqlValue[]>(): IterableIterator<U> {
    for (const row of this.rows) {
      yield Object.values(row) as U;
    }
  }
}

import { createCloudflareHostedControlClient, readCloudflareHostedControlHttpError } from "@murphai/cloudflare-hosted-control/client";
import {
  buildHostedWorkspaceSnapshotV2Aad,
  HOSTED_WORKSPACE_SNAPSHOT_V2_REF_SCHEMA,
  HOSTED_WORKSPACE_SNAPSHOT_V2_ENCRYPTION_SCHEME,
  HOSTED_WORKSPACE_SNAPSHOT_UPLOAD_KIND,
  type HostedWorkspaceSnapshotV2Ref,
} from "@murphai/hosted-execution/workspace-snapshot-v2";
import { BROWSER_VAULT_REPLICA_CURRENT_GENERATION } from "@murphai/contracts/browser-vault";
import { BROWSER_VAULT_REPLICA_DEFAULT_MAX_AGE_MS } from "@murphai/hosted-execution/browser-vault";
import type { BrowserVaultEntity } from "@murphai/query/browser-replica-client";
import * as runtimeState from "@murphai/runtime-state";
import {
  buildHostedStorageAad,
  encryptHostedStoragePayload,
  wrapHostedBrowserSessionKey,
  type HostedBrowserSessionPublicKeyJwk,
} from "@murphai/runtime-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  latency: vi.fn(), authority: vi.fn(), runtimeAccess: vi.fn(), control: vi.fn(), memberId: vi.fn(), pending: vi.fn(), session: vi.fn(), workspace: vi.fn(),
}));
vi.mock("@/src/lib/hosted-onboarding/member-access", () => ({
  assertActiveHostedMemberAccessAllowed: mocks.authority,
  readHostedRuntimeAiAccessDecision: mocks.runtimeAccess,
}));
vi.mock("@/src/lib/hosted-execution/control", () => ({ readHostedExecutionControlClientIfConfigured: mocks.control }));
vi.mock("@/src/lib/hosted-onboarding/linq-production-canary", () => ({ readHostedLinqProductionCanaryMemberId: mocks.memberId }));
vi.mock("@/src/lib/hosted-runtime-latency/store", () => ({
  readHostedLinqProductionCanaryLatencyDiagnostics: mocks.latency,
}));
vi.mock("@/src/lib/hosted-mailbox/store", () => ({ readHostedMailboxLatestPendingConversationItem: mocks.pending }));
vi.mock("@/src/lib/hosted-workspace/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/src/lib/hosted-workspace/store")>(),
  readHostedWorkspace: mocks.workspace,
}));

import * as browserVaultLoader from "@/src/lib/browser-vault/loader";
import { HostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { jsonError } from "@/src/lib/hosted-onboarding/http";
import { readHostedLinqProductionCanaryOutcome } from "@/src/lib/hosted-onboarding/linq-production-canary-outcome";
import type { HostedWorkspaceRecord } from "@/src/lib/hosted-workspace/store";

const prisma = {} as Parameters<typeof readHostedLinqProductionCanaryOutcome>[0]["prisma"];
const memberId = "member_synthetic_canary";
const goalId = "goal_01K4A000000000000000000001";
const otherGoalId = "goal_01K4A000000000000000000002";
const generatedAt = "2026-09-10T12:00:00.000Z";
const notReady = { ready: false, totalGoalCount: 0, matchingGoalCount: 0, matchingGoalIdCount: 0 };
const emptyLatencyDiagnostics = { status: "empty", failedTurnMatched: false, truncated: false, traces: [] };
const unavailableLatencyDiagnostics = { ...emptyLatencyDiagnostics, status: "unavailable" };
const observedLatencyDiagnostics = {
  status: "observed", failedTurnMatched: false, truncated: false,
  traces: [{ stage: "runtime_provider", stale: false, incomplete: true, ageMs: 45_000, preRuntimeMs: 1_000, runtimeToProviderMs: 500 }],
};
const diagnosticMessage = "Hosted Linq production canary outcome read failed.";
const readOrder = ["memberId", "authority", "pending", "workspace", "control", "keys", "session",
  "pending", "workspace", "memberId", "authority"];

describe("production canary canonical outcome observer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(runtimeState, "generateHostedUserRecipientMlKem768KeyPair");
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(generatedAt) + 60_000);
    mocks.memberId.mockReset().mockResolvedValue(memberId);
    mocks.authority.mockReset().mockResolvedValue(undefined);
    mocks.runtimeAccess.mockReset().mockResolvedValue({ allowed: true });
    mocks.pending.mockReset().mockResolvedValue(null);
    mocks.control.mockReturnValue({ createBrowserVaultSession: mocks.session });
    mocks.latency.mockReset().mockResolvedValue(emptyLatencyDiagnostics);
  });

  afterEach(() => vi.restoreAllMocks());

  it("timing diagnostics remain available while the canonical turn is not checkpointed", async () => {
    mocks.pending.mockResolvedValue({ id: "synthetic-pending-conversation" });
    mocks.latency.mockResolvedValue(observedLatencyDiagnostics);
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({
      ...notReady, diagnostics: observedLatencyDiagnostics,
    });
    expect(mocks.latency).toHaveBeenCalledExactlyOnceWith({ prisma, memberId });
    expect(mocks.latency.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.runtimeAccess.mock.invocationCallOrder[0]!);
    expect(mocks.latency.mock.invocationCallOrder[0]).toBeLessThan(mocks.pending.mock.invocationCallOrder[0]!);
    expect(mocks.memberId).toHaveBeenCalledTimes(2);
    expect(mocks.authority).toHaveBeenCalledTimes(2);
    expect(mocks.runtimeAccess).toHaveBeenCalledTimes(2);
    expect(mocks.runtimeAccess.mock.invocationCallOrder[1]).toBeGreaterThan(mocks.latency.mock.invocationCallOrder[0]!);
    expect(mocks.session).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each(["missing identity", "access denied", "health data withdrawn"])(
    "timing diagnostics never read a trace after %s", async (reason) => {
      if (reason === "missing identity") mocks.memberId.mockResolvedValue(null);
      if (reason === "access denied") mocks.authority.mockRejectedValueOnce(new HostedOnboardingError({
        code: "HOSTED_ACCESS_REQUIRED", httpStatus: 403, message: "Synthetic access denial.",
      }));
      if (reason === "health data withdrawn") mocks.runtimeAccess.mockResolvedValueOnce({
        allowed: false, reason: "health_data_consent_withdrawn",
      });
      const result = await readHostedLinqProductionCanaryOutcome({ prisma }).catch((error: unknown) => error);
      if (reason === "missing identity") expect(result).toEqual({ ...notReady, diagnostics: unavailableLatencyDiagnostics });
      else await expectUnavailable(result);
      expect(mocks.latency).not.toHaveBeenCalled();
    },
  );

  it("timing diagnostics discard observations if the configured identity changes during the read", async () => {
    mocks.pending.mockResolvedValue({ id: "synthetic-pending-conversation" });
    mocks.latency.mockResolvedValue(observedLatencyDiagnostics);
    mocks.memberId.mockResolvedValueOnce(memberId).mockResolvedValueOnce("member_synthetic_replacement");
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({ ...notReady, diagnostics: unavailableLatencyDiagnostics });
    expect(mocks.latency).toHaveBeenCalledExactlyOnceWith({ prisma, memberId });
    expect(mocks.memberId).toHaveBeenCalledTimes(2);
    expect(mocks.authority).toHaveBeenCalledOnce();
  });

  it.each(["access", "consent"])("timing diagnostics fail closed on a final %s denial while Goals are not ready", async (gate) => {
    mocks.pending.mockResolvedValue({ id: "synthetic-pending-conversation" });
    mocks.latency.mockResolvedValue(observedLatencyDiagnostics);
    if (gate === "access") mocks.authority.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new HostedOnboardingError({
      code: "HOSTED_ACCESS_REQUIRED", httpStatus: 403, message: "Synthetic access denial.",
    }));
    else mocks.runtimeAccess.mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce({
      allowed: false, reason: "health_data_consent_withdrawn",
    });
    const error = await readHostedLinqProductionCanaryOutcome({ prisma }).catch((caught: unknown) => caught);
    await expectUnavailable(error);
    expect(mocks.latency).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(diagnosticMessage, {
      stage: "final_authority", authorityFailureReason: gate === "access" ? "access_required" : "consent_required",
    });
  });

  it("timing diagnostics distinguish an unavailable trace read without changing canonical Goal counts", async () => {
    await installEncryptedReplica([goal()]);
    const inspect = vi.fn(() => { throw new Error("synthetic-private-inspection"); });
    mocks.latency.mockRejectedValue(new Proxy(new Error("synthetic-private-trace"), {
      get: inspect, ownKeys: inspect, getOwnPropertyDescriptor: inspect, getPrototypeOf: inspect,
    }));
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({
      ready: true, totalGoalCount: 1, matchingGoalCount: 1, matchingGoalIdCount: 1,
      diagnostics: { status: "unavailable", failedTurnMatched: false, truncated: false, traces: [] },
    });
    expect(mocks.latency).toHaveBeenCalledOnce();
    expect(mocks.runtimeAccess).toHaveBeenCalledTimes(2);
    expect(inspect).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("timing diagnostics do not replace an existing canonical Goal read failure", async () => {
    await installEncryptedReplica([goal()]);
    mocks.latency.mockResolvedValue(observedLatencyDiagnostics);
    mocks.session.mockRejectedValueOnce(new Error("synthetic-private-session"));
    const error = await readHostedLinqProductionCanaryOutcome({ prisma }).catch((caught: unknown) => caught);
    await expectUnavailable(error);
    expect(mocks.latency).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(diagnosticMessage, {
      stage: "session_request", sessionRequestFailureReason: "other",
    });
    expect(error).not.toHaveProperty("diagnostics");
  });

  it.each([
    { entities: [], total: 0, count: 0, ids: 0 },
    { entities: [goal()], total: 1, count: 1, ids: 1 },
    { entities: [goal(), goal({ id: otherGoalId })], total: 2, count: 2, ids: 2 },
    { entities: [goal(), goal()], total: 2, count: 2, ids: 1 },
    { entities: [goal({ recordClass: "ledger" })], total: 1, count: 1, ids: 0 },
    { entities: [goal({ id: "invented-goal-id" })], total: 1, count: 1, ids: 0 },
    { entities: [goal({ title: "Walk more consistently" }), goal({ family: "event" })], total: 1, count: 1, ids: 1 },
    { entities: [goal({ status: "paused" })], total: 1, count: 0, ids: 0 },
    { entities: [goal({ status: "completed" })], total: 1, count: 0, ids: 0 },
  ])("decrypts the actual replica protocol and reports canonical cardinality ($count/$ids)", async ({ entities, total, count, ids }) => {
    await installEncryptedReplica(entities);
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({
      ready: true, totalGoalCount: total, matchingGoalCount: count, matchingGoalIdCount: ids,
      diagnostics: emptyLatencyDiagnostics,
    });
    expect(mocks.session).toHaveBeenCalledWith(expect.objectContaining({ userId: memberId, requestedShards: ["core"] }));
    expect(mocks.authority).toHaveBeenCalledTimes(2);
    expect(mocks.runtimeAccess).toHaveBeenCalledTimes(2);
    for (const index of [0, 1]) {
      expect(mocks.runtimeAccess.mock.invocationCallOrder[index])
        .toBeGreaterThan(mocks.authority.mock.invocationCallOrder[index]!);
    }
    expect(mocks.runtimeAccess.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.pending.mock.invocationCallOrder[0]!);
    expect(mocks.memberId).toHaveBeenCalledWith({ prisma });
    expectReadOrder(readOrder);
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("does not read any other identity when the fixed canary is absent", async () => {
    mocks.memberId.mockResolvedValue(null);
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({ ...notReady, diagnostics: unavailableLatencyDiagnostics });
    expectReadOrder(readOrder.slice(0, 1));
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
    expect(mocks.workspace).not.toHaveBeenCalled();
    expect(mocks.session).not.toHaveBeenCalled();
  });

  it.each(["initial", "final"])("refuses withdrawn runtime consent at the %s authority check", async (stage) => {
    await installEncryptedReplica([goal()]);
    if (stage === "final") mocks.runtimeAccess.mockResolvedValueOnce({ allowed: true });
    mocks.runtimeAccess.mockResolvedValueOnce({ allowed: false, reason: "health_data_consent_withdrawn" });
    await expect(readHostedLinqProductionCanaryOutcome({ prisma })).rejects.toMatchObject({
      code: "HOSTED_LINQ_PRODUCTION_CANARY_OUTCOME_UNAVAILABLE", httpStatus: 503,
    });
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(diagnosticMessage, {
      stage: `${stage}_authority`, authorityFailureReason: "consent_required",
    });
    if (stage === "initial") expect(mocks.session).not.toHaveBeenCalled();
  });

  it("refuses runtime access lost between the active-access and runtime checks", async () => {
    mocks.runtimeAccess.mockResolvedValueOnce({ allowed: false, reason: "inactive" });
    await expect(readHostedLinqProductionCanaryOutcome({ prisma })).rejects.toMatchObject({
      code: "HOSTED_LINQ_PRODUCTION_CANARY_OUTCOME_UNAVAILABLE", httpStatus: 503,
    });
    expect(mocks.pending).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(diagnosticMessage, {
      stage: "initial_authority", authorityFailureReason: "access_required",
    });
  });

  it("reads a v2 checkpoint whose archive and canonical replica source hashes differ", async () => {
    await installEncryptedReplica([goal()]);
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({
      ready: true, totalGoalCount: 1, matchingGoalCount: 1, matchingGoalIdCount: 1,
      diagnostics: emptyLatencyDiagnostics,
    });
    expectReadOrder(readOrder);
  });

  it("rejects a retired replica generation even when its goal exists", async () => {
    await installEncryptedReplica([goal()], { replicaGeneration: BROWSER_VAULT_REPLICA_CURRENT_GENERATION - 1 });
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({ ...notReady, diagnostics: emptyLatencyDiagnostics });
    expect(mocks.session).not.toHaveBeenCalled();
  });

  it.each([
    { name: "another member", ref: () => snapshotRef(undefined, "member_synthetic_other") },
    { name: "retired bundle format", ref: () => ({ hash: "a".repeat(64), key: "synthetic/retired.bundle.json", size: 128, updatedAt: generatedAt }) },
  ])("rejects a checkpoint for $name before opening a session", async ({ ref }) => {
    const workspace = await installEncryptedReplica([goal()]);
    mocks.workspace.mockResolvedValue({ ...workspace, snapshotRef: ref() });
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({ ...notReady, diagnostics: emptyLatencyDiagnostics });
    expect(mocks.session).not.toHaveBeenCalled();
    expectReadOrder([...readOrder.slice(0, 4), "memberId", "authority"]);
  });

  it("fails closed on malformed v2 archive metadata", async () => {
    const workspace = await installEncryptedReplica([goal()]);
    const ref = snapshotRef();
    mocks.workspace.mockResolvedValue({ ...workspace, snapshotRef: {
      ...ref, archive: { ...ref.archive, encryptedObjectSha256: "invalid" },
    } });
    await expect(readHostedLinqProductionCanaryOutcome({ prisma })).rejects.toMatchObject({
      code: "HOSTED_LINQ_PRODUCTION_CANARY_OUTCOME_UNAVAILABLE", httpStatus: 503,
    });
    expect(mocks.session).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(diagnosticMessage, { stage: "initial_readiness" });
  });

  it("rejects a v2 archive change during decryption even if the workspace version is unchanged", async () => {
    const workspace = await installEncryptedReplica([goal()]);
    mocks.workspace.mockResolvedValueOnce(workspace).mockResolvedValueOnce({
      ...workspace, snapshotRef: snapshotRef("e".repeat(64)),
    });
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({ ...notReady, diagnostics: emptyLatencyDiagnostics });
    expectReadOrder(readOrder);
    expect(mocks.authority).toHaveBeenCalledTimes(2);
  });

  it("refuses a replica after the freshness window even with the current generation", async () => {
    await installEncryptedReplica([goal()]);
    vi.mocked(Date.now).mockReturnValue(Date.parse(generatedAt) + BROWSER_VAULT_REPLICA_DEFAULT_MAX_AGE_MS + 1);
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({ ...notReady, diagnostics: emptyLatencyDiagnostics });
    expectReadOrder([...readOrder.slice(0, 4), "memberId", "authority"]);
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
    expect(mocks.session).not.toHaveBeenCalled();
  });

  it("waits when a reply has been delivered but its conversation turn is not checkpointed", async () => {
    await installEncryptedReplica([goal()]);
    mocks.pending.mockResolvedValue({ id: "synthetic-pending-conversation" });
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({ ...notReady, diagnostics: emptyLatencyDiagnostics });
    expectReadOrder([...readOrder.slice(0, 3), "memberId", "authority"]);
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
    expect(mocks.session).not.toHaveBeenCalled();
  });

  it("rejects a newly pending conversation that races replica decryption", async () => {
    await installEncryptedReplica([goal()]);
    mocks.pending.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "synthetic-pending-conversation" });
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({ ...notReady, diagnostics: emptyLatencyDiagnostics });
    expectReadOrder([...readOrder.slice(0, 8), "memberId", "authority"]);
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("rejects a checkpoint or replica publication that races decryption", async () => {
    const workspace = await installEncryptedReplica([goal()]);
    mocks.workspace.mockResolvedValueOnce(workspace).mockResolvedValueOnce({ ...workspace, version: "2" });
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({ ...notReady, diagnostics: emptyLatencyDiagnostics });
    expectReadOrder(readOrder);
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("rejects a reset that replaces the canary identity during the read", async () => {
    await installEncryptedReplica([goal()]);
    mocks.memberId.mockResolvedValueOnce(memberId).mockResolvedValueOnce("member_synthetic_replacement");
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({ ...notReady, diagnostics: unavailableLatencyDiagnostics });
    expectReadOrder(readOrder.slice(0, 10));
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("rejects encrypted data bound to another member", async () => {
    await installEncryptedReplica([goal()], { sessionMemberId: "member_synthetic_unrelated" });
    await expect(readHostedLinqProductionCanaryOutcome({ prisma })).rejects.toMatchObject({
      code: "HOSTED_LINQ_PRODUCTION_CANARY_OUTCOME_UNAVAILABLE",
    });
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(diagnosticMessage, { stage: "decryption" });
    expectReadOrder(readOrder.slice(0, 7));
  });

  it.each([
    { stage: "member_lookup", reads: 1, fail: (error: Error) => mocks.memberId.mockRejectedValueOnce(error) },
    { stage: "initial_readiness", reads: 3, fail: (error: Error) => mocks.pending.mockRejectedValueOnce(error) },
    { stage: "initial_readiness", reads: 4, fail: (error: Error) => mocks.workspace.mockRejectedValueOnce(error) },
    { stage: "control_configuration", reads: 5, fail: () => mocks.control.mockReturnValueOnce(null) },
    { stage: "control_configuration", reads: 5, fail: (error: Error) => mocks.control.mockImplementationOnce(() => { throw error; }) },
    { stage: "key_generation", reads: 6, fail: (error: Error) => vi.mocked(runtimeState.generateHostedUserRecipientMlKem768KeyPair).mockRejectedValueOnce(error) },
    { stage: "session_request", reads: 7, fail: (error: Error) => mocks.session.mockRejectedValueOnce(error) },
    { stage: "session_parsing", reads: 7, fail: () => mocks.session.mockResolvedValueOnce(null) },
    { stage: "session_parsing", reads: 7, fail: () => mocks.session.mockResolvedValueOnce({ state: "ready", privatePayload: "synthetic-private-response" }) },
    { stage: "decryption", reads: 7, fail: () => installEncryptedReplica([goal()], { corruptCiphertext: true }) },
    { stage: "final_readiness", reads: 8, fail: (error: Error) => mocks.pending.mockResolvedValueOnce(null).mockRejectedValueOnce(error) },
    { stage: "final_readiness", reads: 9, fail: (error: Error, workspace: HostedWorkspaceRecord) =>
      mocks.workspace.mockResolvedValueOnce(workspace).mockRejectedValueOnce(error) },
    { stage: "final_readiness", reads: 10, fail: (error: Error) => mocks.memberId.mockResolvedValueOnce(memberId).mockRejectedValueOnce(error) },
  ])("logs bounded $stage diagnostics after $reads operations, without retrying", async ({ stage, reads, fail }) => {
    const workspace = await installEncryptedReplica([goal()]);
    const privateError = new Error("synthetic-private-message", { cause: new Error("synthetic-private-cause") });
    privateError.stack = "synthetic-private-stack";
    await fail(privateError, workspace);
    const error: unknown = await readHostedLinqProductionCanaryOutcome({ prisma }).catch((caught: unknown) => caught);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(diagnosticMessage, {
      stage, ...(stage === "session_request" ? { sessionRequestFailureReason: "other" } : {}),
    });
    expect(console.error).not.toHaveBeenCalled();
    expectReadOrder(readOrder.slice(0, reads));
    await expectUnavailable(error);
    expect(JSON.stringify([vi.mocked(console.warn).mock.calls, vi.mocked(console.error).mock.calls]))
      .not.toContain("synthetic-private");
  });

  it.each([
    { failure: "HTTP 429", diagnostic: { sessionRequestFailureReason: "http", httpStatus: 429 },
      respond: () => Response.json({ error: { code: "synthetic-private-server-code" } }, { status: 429 }) },
    { failure: "HTTP 503", diagnostic: { sessionRequestFailureReason: "http", httpStatus: 503 },
      respond: () => Response.json({ error: { code: "synthetic-private-server-code" } }, { status: 503 }) },
    { failure: "native timeout", diagnostic: { sessionRequestFailureReason: "timeout" },
      respond: () => { throw new DOMException("synthetic-private-timeout", "TimeoutError"); } },
    { failure: "native abort", diagnostic: { sessionRequestFailureReason: "abort" },
      respond: () => { throw new DOMException("synthetic-private-abort", "AbortError"); } },
    { failure: "fetch TypeError", diagnostic: { sessionRequestFailureReason: "other" },
      respond: () => { throw new TypeError("synthetic-private-transport"); } },
    { failure: "fetch SyntaxError", diagnostic: { sessionRequestFailureReason: "other" },
      respond: () => { throw new SyntaxError("synthetic-private-fetch"); } },
    { failure: "malformed JSON", diagnostic: { sessionRequestFailureReason: "other" },
      respond: () => new Response("synthetic-private-not-json", { status: 200 }) },
    { failure: "typed response validation", diagnostic: { sessionRequestFailureReason: "other" },
      respond: () => Response.json({ privatePayload: "synthetic-private-response" }) },
  ] as const)("distinguishes $failure through the real control client without retrying", async ({ respond, diagnostic }) => {
    await installEncryptedReplica([goal()]);
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => respond());
    const { getBearerToken } = installSyntheticControl(fetchImpl);
    await expectSessionRequestFailure(diagnostic);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(getBearerToken).toHaveBeenCalledOnce();
    expect(getBearerToken.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.session.mock.invocationCallOrder[0]!);
    expect(fetchImpl.mock.invocationCallOrder[0]).toBeGreaterThan(getBearerToken.mock.invocationCallOrder[0]!);
  });

  it.each([
    { name: "TimeoutError", reason: "timeout" }, { name: "AbortError", reason: "abort" },
  ] as const)("uses the native $name brand without reading private getters", async ({ name, reason }) => {
    await installEncryptedReplica([goal()]);
    const rejection = new DOMException("synthetic-private-message", name);
    const inspect = vi.fn(() => { throw new Error("synthetic-private-inspection"); });
    for (const key of ["stack", "name", "message", "code", "status", "cause", "payload", "memberId", "keys"]) {
      Object.defineProperty(rejection, key, { get: inspect });
    }
    mocks.session.mockRejectedValueOnce(rejection);
    await expectSessionRequestFailure({ sessionRequestFailureReason: reason });
    expect(inspect).not.toHaveBeenCalled();
  });

  it.each([503, NaN, Infinity, -Infinity, "503", null, undefined, "getter", "coercible"])(
    "retains genuine HTTP classification without getters or status coercion (%s)", async (status) => {
      await installEncryptedReplica([goal()]);
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({ error: { code: "synthetic-private-server-code" } }, { status: 503 }),
      );
      const { control, getBearerToken } = installSyntheticControl(fetchImpl);
      const inspect = vi.fn(() => { throw new Error("synthetic-private-inspection"); });
      mocks.session.mockImplementationOnce(async (input) => {
        try {
          return await control.createBrowserVaultSession(input);
        } catch (rejection) {
          expect(readCloudflareHostedControlHttpError(rejection)?.status).toBe(503);
          for (const key of ["stack", "name", "message", "code", "cause", "payload", "memberId", "keys"]) {
            Object.defineProperty(rejection, key, { get: inspect });
          }
          Object.defineProperty(rejection, "status", status === "getter" ? { get: inspect } : {
            value: status === "coercible" ? { [Symbol.toPrimitive]: inspect } : status,
          });
          throw rejection;
        }
      });
      await expectSessionRequestFailure({
        sessionRequestFailureReason: "http",
        ...(typeof status === "number" && Number.isFinite(status) ? { httpStatus: status } : {}),
      });
      expect(inspect).not.toHaveBeenCalled();
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(getBearerToken).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { failure: "null", create: () => null },
    { failure: "undefined", create: () => undefined },
    { failure: "primitive", create: () => "synthetic-private-thrown-value" },
    { failure: "symbol", create: () => Symbol("synthetic-private-symbol") },
    { failure: "HTTP lookalike", create: () => ({ name: "HostedExecutionHttpResponseError", status: 503 }) },
    { failure: "timeout name lookalike", create: () => Object.assign(new Error(), { name: "TimeoutError" }) },
    { failure: "unbranded DOMException", create: () => Object.create(DOMException.prototype) },
    { failure: "private getters", create: (inspect: () => never) => Object.defineProperties({}, {
      name: { get: inspect }, code: { get: inspect }, status: { get: inspect }, message: { get: inspect },
    }) },
    { failure: "property proxy", create: (inspect: () => never) => new Proxy({}, { get: inspect, ownKeys: inspect }) },
    { failure: "prototype trap", create: (_inspect: () => never, reflect: () => never) =>
      new Proxy({}, { getPrototypeOf: reflect }) },
    { failure: "descriptor trap", create: (_inspect: () => never, reflect: () => never) =>
      new Proxy({}, { getOwnPropertyDescriptor: reflect }) },
    { failure: "revoked proxy", create: () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy;
    } },
  ])("keeps other explicit for a $failure at session_request", async ({ create }) => {
    await installEncryptedReplica([goal()]);
    const inspect = vi.fn(() => { throw new Error("synthetic-private-inspection"); });
    const reflect = vi.fn(() => { throw new Error("synthetic-private-reflection"); });
    mocks.session.mockRejectedValueOnce(create(inspect, reflect));
    await expectSessionRequestFailure({ sessionRequestFailureReason: "other" });
    expect(inspect).not.toHaveBeenCalled();
  });

  describe.each([
    { stage: "initial_authority", reads: 2 },
    { stage: "final_authority", reads: 11 },
  ])("$stage diagnostics", ({ stage, reads }) => {
    beforeEach(async () => {
      await installEncryptedReplica([goal()]);
      if (stage === "final_authority") mocks.authority.mockResolvedValueOnce(undefined);
    });

    it.each([
      { code: "HOSTED_ACCESS_REQUIRED", reason: "access_required" },
      { code: "HOSTED_MEMBER_SUSPENDED", reason: "member_suspended" },
      { code: "HOSTED_CONSENT_REQUIRED", reason: "consent_required" },
      { code: "synthetic-private-code", reason: "other" },
    ])("classifies local $code as $reason without reading private fields", async ({ code, reason }) => {
      const rejection = new HostedOnboardingError({
        code, httpStatus: 403, message: "synthetic-private-message",
        cause: new Error("synthetic-private-cause"), details: { payload: "synthetic-private-details" },
      });
      const inspect = vi.fn(() => { throw new Error("synthetic-private-inspection"); });
      for (const key of ["name", "message", "stack", "cause", "details"]) {
        Object.defineProperty(rejection, key, { get: inspect });
      }
      mocks.authority.mockRejectedValueOnce(rejection);
      const error: unknown = await readHostedLinqProductionCanaryOutcome({ prisma }).catch((caught: unknown) => caught);
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(diagnosticMessage, { stage, authorityFailureReason: reason });
      expect(console.error).not.toHaveBeenCalled();
      expectReadOrder(readOrder.slice(0, reads));
      await expectUnavailable(error);
      expect(inspect).not.toHaveBeenCalled();
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("synthetic-private");
    });

    it.each([
      { failure: "database error", create: () => new Error("synthetic-private-database", { cause: "synthetic-private-cause" }) },
      { failure: "lookalike object", create: () => ({ code: "HOSTED_ACCESS_REQUIRED", message: "synthetic-private-message" }) },
      { failure: "foreign error class", create: () => new (class HostedOnboardingError extends Error {
        readonly code = "HOSTED_MEMBER_SUSPENDED";
      })("synthetic-private-message") },
      { failure: "lookalike code getter", create: (inspect: () => never) =>
        Object.defineProperty({}, "code", { get: inspect }) },
      { failure: "non-string local code", create: (inspect: () => never) =>
        Object.defineProperty(new HostedOnboardingError({
          code: "HOSTED_CONSENT_REQUIRED", httpStatus: 403, message: "synthetic-private-message",
        }), "code", { value: { [Symbol.toPrimitive]: inspect } }) },
    ])("reports other for a $failure", async ({ create }) => {
      const inspect = vi.fn(() => { throw new Error("synthetic-private-inspection"); });
      mocks.authority.mockRejectedValueOnce(create(inspect));
      const error: unknown = await readHostedLinqProductionCanaryOutcome({ prisma }).catch((caught: unknown) => caught);
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(diagnosticMessage, { stage, authorityFailureReason: "other" });
      expect(console.error).not.toHaveBeenCalled();
      expectReadOrder(readOrder.slice(0, reads));
      await expectUnavailable(error);
      expect(inspect).not.toHaveBeenCalled();
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("synthetic-private");
    });

    it.each(["prototype", "code"] as const)("falls back to other when %s inspection throws", async (boundary) => {
      const rejection = new HostedOnboardingError({
        code: "HOSTED_CONSENT_REQUIRED", httpStatus: 403, message: "synthetic-private-message",
      });
      const inspect = vi.fn(() => { throw new Error("synthetic-private-inspection"); });
      mocks.authority.mockRejectedValueOnce(boundary === "prototype"
        ? new Proxy(rejection, { getPrototypeOf: inspect })
        : Object.defineProperty(rejection, "code", { get: inspect }));
      const error: unknown = await readHostedLinqProductionCanaryOutcome({ prisma }).catch((caught: unknown) => caught);
      expect(inspect).toHaveBeenCalledTimes(1);
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(diagnosticMessage, { stage, authorityFailureReason: "other" });
      expect(console.error).not.toHaveBeenCalled();
      expectReadOrder(readOrder.slice(0, reads));
      await expectUnavailable(error);
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("synthetic-private");
    });

    it("preserves the generic 503 when logging a policy outcome throws", async () => {
      mocks.authority.mockRejectedValueOnce(new HostedOnboardingError({
        code: "HOSTED_ACCESS_REQUIRED", httpStatus: 403, message: "synthetic-private-message",
      }));
      vi.mocked(console.warn).mockImplementation(() => { throw new Error("synthetic-private-logger"); });
      const error: unknown = await readHostedLinqProductionCanaryOutcome({ prisma }).catch((caught: unknown) => caught);
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(diagnosticMessage, { stage, authorityFailureReason: "access_required" });
      expect(console.error).not.toHaveBeenCalled();
      expectReadOrder(readOrder.slice(0, reads));
      await expectUnavailable(error);
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("synthetic-private");
    });
  });

  it.each([
    { gate: "missing workspace", reads: 4, arrange: () => mocks.workspace.mockResolvedValueOnce(null) },
    { gate: "missing replica ref", reads: 4, arrange: (workspace: HostedWorkspaceRecord) =>
      mocks.workspace.mockResolvedValueOnce({ ...workspace, browserVaultReplicaRef: null }) },
    { gate: "missing checkpoint", reads: 4, arrange: (workspace: HostedWorkspaceRecord) =>
      mocks.workspace.mockResolvedValueOnce({ ...workspace, snapshotRef: null }) },
    { gate: "empty session", reads: 7, arrange: () => mocks.session.mockResolvedValueOnce({
      state: "empty", memberId, encryptedReplica: null, replicaAad: null, replicaKeyEnvelope: null, replicaRef: null,
    }) },
  ])("keeps the ordinary $gate gate silent", async ({ arrange, reads }) => {
    const workspace = await installEncryptedReplica([goal()]);
    arrange(workspace);
    expect(await readHostedLinqProductionCanaryOutcome({ prisma })).toEqual({ ...notReady, diagnostics: emptyLatencyDiagnostics });
    expectReadOrder([...readOrder.slice(0, reads), "memberId", "authority"]);
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("never inspects a caught decryption exception", async () => {
    await installEncryptedReplica([goal()]);
    const inspect = vi.fn(() => { throw new Error("synthetic-private-inspection"); });
    const rejection = new Proxy(new Error("synthetic-private-message"), {
      get: inspect, ownKeys: inspect, getOwnPropertyDescriptor: inspect, getPrototypeOf: inspect,
    });
    vi.spyOn(browserVaultLoader, "decodeReadyBrowserVaultSession").mockRejectedValueOnce(rejection);
    const error: unknown = await readHostedLinqProductionCanaryOutcome({ prisma }).catch((caught: unknown) => caught);
    expect(inspect).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(diagnosticMessage, { stage: "decryption" });
    expectReadOrder(readOrder.slice(0, 7));
    await expectUnavailable(error);
    expect(inspect).not.toHaveBeenCalled();
  });

  it("preserves the generic error and HTTP 503 when the diagnostic itself throws", async () => {
    await installEncryptedReplica([goal()]);
    mocks.session.mockRejectedValueOnce(new Error("synthetic-private-transport"));
    vi.mocked(console.warn).mockImplementation(() => { throw new Error("synthetic-private-logger"); });
    const error: unknown = await readHostedLinqProductionCanaryOutcome({ prisma }).catch((caught: unknown) => caught);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(diagnosticMessage, {
      stage: "session_request", sessionRequestFailureReason: "other",
    });
    expectReadOrder(readOrder.slice(0, 7));
    expect(console.error).not.toHaveBeenCalled();
    await expectUnavailable(error);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("synthetic-private");
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("synthetic-private");
  });

  it("keeps stages local when an earlier authority check fails after another read reaches control", async () => {
    await installEncryptedReplica([goal()]);
    let rejectAuthority!: (reason: Error) => void;
    mocks.authority.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectAuthority = reject; }));
    mocks.session.mockRejectedValueOnce(new Error("synthetic-private-transport"));
    const first = readHostedLinqProductionCanaryOutcome({ prisma }).catch((caught: unknown) => caught);
    const second = readHostedLinqProductionCanaryOutcome({ prisma }).catch((caught: unknown) => caught);
    const secondError = await second;
    rejectAuthority(new Error("synthetic-private-authority"));
    const firstError = await first;
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      [diagnosticMessage, { stage: "session_request", sessionRequestFailureReason: "other" }],
      [diagnosticMessage, { stage: "initial_authority", authorityFailureReason: "other" }],
    ]);
    expectReadOrder(["memberId", "memberId", "authority", "authority", "pending", "workspace", "control", "keys", "session"]);
    await expectUnavailable(firstError);
    await expectUnavailable(secondError);
  });
});

function expectReadOrder(expected: readonly string[]): void {
  const { runtimeAccess: _runtimeAccess, latency: _latency, ...stageOperations } = mocks;
  const operations = { ...stageOperations, keys: vi.mocked(runtimeState.generateHostedUserRecipientMlKem768KeyPair) };
  const actual = Object.entries(operations).flatMap(([operation, mock]) =>
    mock.mock.invocationCallOrder.map((order) => ({ operation, order })));
  expect(actual.sort((a, b) => a.order - b.order).map(({ operation }) => operation)).toEqual(expected);
  if (expected.includes("control")) expect(mocks.control).toHaveBeenCalledWith(10_000);
}

function installSyntheticControl(fetchImpl: typeof fetch) {
  const getBearerToken = vi.fn(async () => "synthetic-private-token");
  const control = createCloudflareHostedControlClient({
    baseUrl: "https://control.example.test", fetchImpl, getBearerToken, timeoutMs: 10_000,
  });
  mocks.session.mockImplementation((input) => control.createBrowserVaultSession(input));
  return { control, getBearerToken };
}

async function expectSessionRequestFailure(diagnostic: {
  sessionRequestFailureReason: "http" | "timeout" | "abort" | "other";
  httpStatus?: number;
}): Promise<void> {
  const error: unknown = await readHostedLinqProductionCanaryOutcome({ prisma }).catch((caught: unknown) => caught);
  expect(console.warn).toHaveBeenCalledExactlyOnceWith(diagnosticMessage, { stage: "session_request", ...diagnostic });
  expect(console.error).not.toHaveBeenCalled();
  expectReadOrder(readOrder.slice(0, 7));
  expect(mocks.session).toHaveBeenCalledOnce();
  expect(mocks.runtimeAccess).toHaveBeenCalledOnce();
  await expectUnavailable(error);
  expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("synthetic-private");
}

async function expectUnavailable(error: unknown): Promise<void> {
  expect(error).toBeInstanceOf(HostedOnboardingError);
  expect(error).toMatchObject({
    name: "HostedOnboardingError", code: "HOSTED_LINQ_PRODUCTION_CANARY_OUTCOME_UNAVAILABLE",
    httpStatus: 503, message: "The production canary outcome is unavailable.",
    cause: undefined, details: undefined, retryable: false,
  });
  expect(error).not.toHaveProperty("stage");
  expect(error).not.toHaveProperty("authorityFailureReason");
  expect(error).not.toHaveProperty("sessionRequestFailureReason");
  const response = jsonError(error);
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.text()).toBe(JSON.stringify({ error: {
    code: "HOSTED_LINQ_PRODUCTION_CANARY_OUTCOME_UNAVAILABLE",
    message: "The production canary outcome is unavailable.", retryable: false,
  } }));
}

function goal(overrides: Partial<BrowserVaultEntity> = {}): BrowserVaultEntity {
  return {
    attributes: {}, bodyPreview: null, date: null, experimentSlug: null,
    family: "goal", id: goalId, kind: "goal", links: [], lookupIds: [goalId],
    occurredAt: null, recordClass: "bank", status: "active", stream: null, tags: [],
    title: "A lunchtime walking habit", ...overrides,
  };
}

function snapshotRef(hash = "b".repeat(64), snapshotMemberId = memberId) {
  const objectKey = "users/hsn_abcdef0123456789abcdef01/workspace-snapshots/synthetic_canary.snapshot.enc";
  const snapshotId = "synthetic_canary";
  return {
    archive: {
      compression: "zstd", encryptedByteSize: 1024, encryptedObjectSha256: hash,
      fileCount: 12, format: "tar", plaintextArchiveSha256: "c".repeat(64), totalPlainBytes: 2048,
    },
    createdAt: generatedAt,
    encryption: {
      aad: { ...buildHostedWorkspaceSnapshotV2Aad({ objectKey, snapshotId, userId: snapshotMemberId }) },
      ivBase64: "AQIDBAUGBwgJCgsM", rootKeyId: "udrk:runtime:synthetic-canary",
      scheme: HOSTED_WORKSPACE_SNAPSHOT_V2_ENCRYPTION_SCHEME, wrappedDataKey: "synthetic-wrapped-key",
    },
    objectKey, schema: HOSTED_WORKSPACE_SNAPSHOT_V2_REF_SCHEMA, snapshotId,
    upload: HOSTED_WORKSPACE_SNAPSHOT_UPLOAD_KIND, userId: snapshotMemberId,
  } satisfies HostedWorkspaceSnapshotV2Ref;
}

async function installEncryptedReplica(
  entities: BrowserVaultEntity[],
  options: { sessionMemberId?: string; corruptCiphertext?: boolean; replicaGeneration?: number } = {},
): Promise<HostedWorkspaceRecord> {
  const source = { dataVersion: "d".repeat(64), sourceBundleHash: "a".repeat(64) };
  const plaintext = new TextEncoder().encode(JSON.stringify({
    assistantSummary: { highlights: [], latestDate: null },
    entities, experimentOutcomes: [], experimentRunCards: [], generatedAt,
    generation: options.replicaGeneration ?? BROWSER_VAULT_REPLICA_CURRENT_GENERATION, hasLabBiomarkers: false,
    labResultRows: [], metricGoalProgressRows: [], metricRows: [], metricSelectionRows: [],
    policy: { bodyPreviewChars: 280, excludedFamilies: [], id: "health-vault-browser", includedFamilies: ["goal"], metricLookbackDays: 365 },
    schema: "murph.browser-vault-replica", searchRows: [], source,
    sourceHealthRows: [], timelineRows: [], weeklySampleSummaries: [],
  }));
  const replicaRef = {
    byteLength: plaintext.byteLength, ...source, generatedAt,
    generation: options.replicaGeneration ?? BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
    keyId: "synthetic-browser-vault-key", objectKey: "synthetic/canary-replica.json",
    replicaSchema: "murph.browser-vault-replica", runtimeRootKeyId: "udrk:runtime:synthetic-canary",
    schema: "murph.hosted-browser-vault-replica-ref.v1",
  };
  const sessionMemberId = options.sessionMemberId ?? memberId;
  const replicaAad = {
    ...source, objectKey: replicaRef.objectKey, purpose: "browser-vault-replica",
    runtimeRootKeyId: replicaRef.runtimeRootKeyId, schema: "murph.browser-vault-replica", userId: sessionMemberId,
  };
  const key = crypto.getRandomValues(new Uint8Array(32));
  const encryptedReplica = await encryptHostedStoragePayload({
    aad: buildHostedStorageAad(replicaAad), key, keyId: replicaRef.keyId, plaintext, scope: "browser-vault-replica",
  });
  if (options.corruptCiphertext) {
    const ciphertext = Buffer.from(encryptedReplica.ciphertext, "base64");
    ciphertext[0] = ciphertext[0]! ^ 1;
    encryptedReplica.ciphertext = ciphertext.toString("base64");
  }
  mocks.session.mockImplementation(async ({ browserPublicKeyJwk }: { browserPublicKeyJwk: HostedBrowserSessionPublicKeyJwk }) => ({
    encryptedReplica, replicaAad, replicaRef, state: "ready",
    replicaKeyEnvelope: await wrapHostedBrowserSessionKey({
      keyBytes: key, keyId: replicaRef.keyId, publicKeyJwk: browserPublicKeyJwk,
      purpose: "browser-vault-replica", userId: sessionMemberId,
    }),
  }));
  const workspace: HostedWorkspaceRecord = {
    browserVaultReplicaRef: replicaRef, snapshotRef: snapshotRef(), userId: memberId, version: "1",
    checkpointedAt: generatedAt, createdAt: generatedAt, updatedAt: generatedAt,
    inboxMediaRetentionWakeAt: null, nextWakeAt: null, nextWakeReason: null,
    nextDefaultProcessingWakeAt: null, nextDefaultProcessingWakeReason: null,
    redactedStatusJson: null, systemMailboxProgressGeneration: null,
  };
  mocks.workspace.mockResolvedValue(workspace);
  return workspace;
}

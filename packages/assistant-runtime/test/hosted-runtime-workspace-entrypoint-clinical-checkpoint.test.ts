import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { initializeVault } from "@murphai/core";
import type { ClinicalDocumentExtractionOutput } from "@murphai/clinical-records";
import type { HostedWorkspaceCheckpointRequest } from "@murphai/hosted-execution/runtime-control";
import { listMetricPoints } from "@murphai/query";
import * as clinicalState from "@murphai/vault-usecases/clinical-enrichment";
import { readClinicalEnrichmentStatus, type ClinicalExtractionUnit } from "@murphai/vault-usecases/clinical-enrichment";
import { OCCURRED_AT } from "./clinical-enrichment-source.fixture.ts";
import { expect, test, vi } from "vitest";
import * as clinicalEnrichment from "../src/hosted-runtime/clinical-enrichment.ts";
import type { HostedRuntimeUsageRecordPort } from "../src/hosted-runtime/platform.ts";
import { createCoalescingRuntimeWakeSignal } from "../src/hosted-runtime.ts";
import { importClinicalEnrichmentSource, importClinicalStructuredSources } from "./clinical-enrichment-source.fixture.ts";
import {
  advanceHostedMailboxLaneWatermark,
  createEmptyHostedMailboxImportState,
  writeHostedMailboxImportState,
} from "../src/hosted-runtime/mailbox-state.ts";
import { enqueueHostedSystemMailboxItem } from "../src/hosted-runtime/system-mailbox.ts";
import { readHostedSystemMailboxState, updateHostedSystemMailboxState } from "../src/hosted-runtime/system-mailbox-state.ts";
import { admitHostedClinicalEnrichmentWake, isHostedClinicalEnrichmentWakeItem } from "../src/hosted-runtime/clinical-enrichment-wake.ts";
import {
  TEST_NOW, TEST_USER_ID, createDeferred, createMailboxItem, createMailboxPort, createPlatform,
  createSnapshotFixtureRef, createVaultSnapshotBundle, createWorkspacePort, createWorkspaceRuntimeJobInput,
  createWorkspaceState, removeTempRoot, runHostedWorkspaceRuntimeJobInProcess,
  ensureHostedBootstrapMetadataForSystemMailboxTest, waitForFakeTimerScheduled, withRealTimeout,
} from "./hosted-runtime-workspace-entrypoint.harness.ts";

const EMPTY: ClinicalDocumentExtractionOutput = { status: "complete", records: [] };
const syntheticUsage = (ordinal: number) => ({ stage: "answer" as const, usage: {
  occurredAt: TEST_NOW, provider: "codex-cli", providerRequestOrdinal: ordinal, providerRequestOutcome: "succeeded" as const,
  usage: {
    apiKeyEnv: null, baseUrl: null, cacheWriteTokens: null, cachedInputTokens: null, inputTokens: 10, outputTokens: 2,
    providerMetadataJson: null, providerName: "OpenAI", providerRequestId: null, rawUsageJson: null, reasoningTokens: null,
    requestedModel: "gpt-synthetic", servedModel: "gpt-synthetic", tokenPricingBasis: "standard" as const, totalTokens: 12,
    turnProfileJson: null, usageExtractionSourcePath: "test.clinical-units", usageExtractionVersion: "test-v1",
  },
} });
const usageRecordPort = (events: string[]): HostedRuntimeUsageRecordPort => ({ async recordUsage(record) {
  events.push(`page-${record.providerRequestOrdinal}:usage`);
  return { recorded: true, usageId: record.usageId, platformAiUsageAllowedAfter: true };
} });

/**
 * Synthetic queue of `total` units: planning, provider work and cache saves are
 * fakes; the runtime, controller, checkpoints and effects are real. `hold`
 * keeps a unit's provider call open until it resolves or is aborted.
 */
function mockClinicalUnits(events: string[], total: number, hold?: (page: number, signal: AbortSignal) => Promise<void>) {
  const saved: number[] = [];
  const signals = new Map<number, AbortSignal>();
  let inFlight = 0;
  let maxInFlight = 0;
  const unit = (page: number): ClinicalExtractionUnit => ({
    key: `synthetic/${page}.json`, jobId: "a".repeat(64), cursor: page === saved.length + 1, cursorRef: `0:0:${page}`,
    // One attachment per unit keeps one call per unit here; page groups have their own runner tests.
    locator: { attachmentIndex: page - 1 }, cacheSha256: "c".repeat(64), page, failures: 0, timeZone: "UTC",
    source: { rawRef: "raw/clinical-records/synthetic/source.pdf", sha256: "b".repeat(64), mediaType: "application/pdf" },
    documentPath: "/synthetic-vault/raw/clinical-records/synthetic/source.pdf",
  });
  const actual = clinicalEnrichment.createHostedClinicalEnrichmentRunner;
  const runner = vi.spyOn(clinicalEnrichment, "createHostedClinicalEnrichmentRunner").mockImplementation((input) => actual({
    ...input,
    async onWorkUpdated() {},
    state: {
      async planClinicalExtractionUnits({ limit, exclude }) {
        return Array.from({ length: total }, (_, index) => unit(index + 1))
          .filter((candidate) => !saved.includes(candidate.page) && !exclude?.(candidate)).slice(0, limit);
      },
      async saveClinicalExtraction({ unit: done }) {
        saved.push(done.page);
        events.push(`page-${done.page}:done`);
        return "saved" as const;
      },
      blockClinicalEnrichment: vi.fn(),
      deferClinicalEnrichment: vi.fn(),
    },
    async prepareDocument({ page, signal }) {
      if (!signal) throw new Error("Clinical extraction must carry its owner signal.");
      signals.set(page, signal);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      events.push(`page-${page}:start`);
      try {
        await (hold ? hold(page, signal) : setImmediate());
      } finally {
        inFlight -= 1;
      }
      signal.throwIfAborted();
      return { totalPages: total, renderedPages: [{ page, path: "/synthetic-scratch/page.png" }], scratchRoots: [], async cleanup() {} };
    },
    async executeExtraction(request) {
      request.onProviderUsage?.(syntheticUsage(request.renderedPages?.[0]?.page ?? 0));
      return EMPTY;
    },
  }));
  return { runner, saved, signals, inFlight: () => inFlight, maxInFlight: () => maxInFlight };
}

const untilAborted = (signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) resolve();
  else signal.addEventListener("abort", () => resolve(), { once: true });
});

async function runClinicalPagesInvocation(input: {
  attemptId: string;
  events: string[];
  onSnapshot?(): void;
  // Foreground passes wait for this, so the invocation cannot finish first.
  foregroundHeldUntil?: Promise<void>;
  // The held foreground pass then commits a reply whose effect follows its checkpoint.
  replyEffect?: () => Promise<void>;
  shutdownSignal?: AbortSignal;
  // Restores this vault instead of bootstrapping an empty one.
  snapshot?: Awaited<ReturnType<typeof createVaultSnapshotBundle>>;
  usageRecordPort?: HostedRuntimeUsageRecordPort;
  vaultRoot: string;
}) {
  return await withRealTimeout(runHostedWorkspaceRuntimeJobInProcess(
    createWorkspaceRuntimeJobInput({ request: { attemptId: input.attemptId, leaseGeneration: "7" } }),
    {
      vaultRoot: input.vaultRoot,
      runtimeWakeSignal: createCoalescingRuntimeWakeSignal(),
      ...(input.shutdownSignal ? { shutdownSignal: input.shutdownSignal } : {}),
      async createCheckpointSnapshot() {
        input.onSnapshot?.();
        input.events.push("snapshot");
        return { snapshotRef: createSnapshotFixtureRef({ hash: "c".repeat(64), size: 512 }) };
      },
      async importItem() { return { status: "imported" }; },
      async runAssistantPhase() {
        await input.foregroundHeldUntil;
        input.foregroundHeldUntil = undefined;
        const replyEffect = input.replyEffect;
        if (!replyEffect) return { progressed: false, nextWakeAt: null, nextWakeReason: null };
        input.replyEffect = undefined;
        return { progressed: true, checkpointReason: "assistant_runtime_commit" as const,
          afterCheckpoint: async () => ({ afterDurableCheckpoint: replyEffect, checkpointReason: "assistant_runtime_commit" as const }) };
      },
      platform: {
        ...createPlatform({
          artifactBytesByHash: new Map(input.snapshot ? [[input.snapshot.hash, input.snapshot.bytes]] : []),
          mailboxPort: createMailboxPort({ events: input.events, items: [] }),
          workspacePort: createWorkspacePort({
            events: input.events, checkpointRequests: [],
            workspace: createWorkspaceState({ version: "0", snapshotRef: input.snapshot?.snapshotRef ?? null }),
            checkpointWorkspace(request) {
              return createWorkspaceState({
                version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
                snapshotRef: request.snapshotRef,
                nextWakeAt: request.nextWakeAt ?? null,
                nextWakeReason: request.nextWakeReason ?? null,
              });
            },
          }),
        }),
        ...(input.usageRecordPort ? { usageRecordPort: input.usageRecordPort } : {}),
      },
    },
  ), 15_000, () => input.events.join(","));
}


const pageProgress = (events: readonly string[]) =>
  events.filter((event) => event === "snapshot" || /^page-\d+:(done|usage)$/u.test(event));

test("starts independent clinical runs before checkpoint while preserving generation order", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-queued-retrieval-"));
  const events: string[] = [];
  const items = [createMailboxItem()];
  const requests = [
    { runId: "clinical_run_a", generation: 1 },
    { runId: "clinical_run_a", generation: 2 },
    { runId: "clinical_run_b", generation: 1 },
  ];
  const started = createDeferred<void>();
  const retrieval = createDeferred<void>();
  const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
  const shutdown = new AbortController();
  let activeVaultRoot = vaultRoot;
  let firstPass = true;
  let job: ReturnType<typeof runHostedWorkspaceRuntimeJobInProcess> | undefined;
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    vi.setSystemTime(new Date(TEST_NOW));
    await initializeVault({ vaultRoot, createdAt: TEST_NOW });
    job = runHostedWorkspaceRuntimeJobInProcess(
      createWorkspaceRuntimeJobInput({ request: { runnerIdleTtlMs: 60_000 } }), {
        vaultRoot, runtimeWakeSignal, shutdownSignal: shutdown.signal,
        async importItem(item) {
          events.push(`import:${item.item.kind}`);
          if (item.item.kind !== "clinical-records.sync-requested") return { status: "imported" };
          return enqueueHostedSystemMailboxItem({ item, vaultRoot: activeVaultRoot, wake: {
            kind: item.item.kind, eventId: item.item.dedupeKey, occurredAt: TEST_NOW,
            userId: item.item.userId, ...requests[Number(item.item.laneSeq) - 1]!,
          } });
        },
        async runAssistantPhase({ restored }) {
          activeVaultRoot = restored.vaultRoot;
          if (firstPass) {
            await ensureHostedBootstrapMetadataForSystemMailboxTest(activeVaultRoot);
            firstPass = false;
            started.resolve();
            return { progressed: true, checkpointReason: "assistant_runtime_commit" };
          }
          return { progressed: false };
        },
        async createCheckpointSnapshot() {
          events.push("snapshot");
          return { snapshotRef: createSnapshotFixtureRef({ hash: "c".repeat(64), size: 512 }) };
        },
        platform: {
          ...createPlatform({
            mailboxPort: createMailboxPort({ events, items }),
            workspacePort: createWorkspacePort({ checkpointRequests: [], events, workspace: createWorkspaceState() }),
          }),
          clinicalRecordsPort: {
            searchDirectory: vi.fn(),
            async readRun({ runId, generation }) {
              events.push(`read:${runId}:${generation}`);
              if (runId === "clinical_run_b") retrieval.resolve();
              return { status: "unavailable", errorCode: "authorization-required", retryable: false };
            },
            async fetchPage() { throw new Error("Synthetic unavailable run has no pages"); },
            async recordOutcome() {},
          },
        },
      });
    void job.catch(() => undefined);
    await withRealTimeout(started.promise, 5_000, () => events.join(","));
    await waitForFakeTimerScheduled(() => events.join(","));
    items.push(...requests.map(({ runId, generation }, index) => createMailboxItem({
      id: `${runId}_${generation}`, kind: "clinical-records.sync-requested", lane: "system", laneSeq: String(index + 1),
    })));
    runtimeWakeSignal.notify();
    await withRealTimeout(retrieval.promise, 5_000, () => events.join(","));
    expect(events.filter((event) => event.startsWith("read:"))).toEqual(["read:clinical_run_a:1", "read:clinical_run_b:1"]);
    expect(events).not.toContain("snapshot");
  } finally {
    shutdown.abort();
    try {
      await job;
    } finally {
      vi.useRealTimers();
      await removeTempRoot(vaultRoot);
    }
  }
});

test("keeps a clinical provider call running across a checkpoint while durable effects drain", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-checkpoint-"));
  const events: string[] = [];
  const started = createDeferred<void>();
  const released = createDeferred<void>();
  const units = mockClinicalUnits(events, 1, async (_page, signal) => {
    started.resolve();
    await Promise.race([released.promise, untilAborted(signal)]);
  });
  const abortedAtSnapshot: boolean[] = [];
  const durableEffect = vi.fn(async () => {
    events.push("durable-effect");
    released.resolve();
  });
  try {
    await initializeVault({ vaultRoot, createdAt: TEST_NOW });
    await runClinicalPagesInvocation({
      attemptId: "attempt_synthetic_clinical_checkpoint_effects", events, vaultRoot,
      foregroundHeldUntil: started.promise,
      replyEffect: durableEffect,
      onSnapshot: () => { abortedAtSnapshot.push(units.signals.get(1)?.aborted ?? false); },
      usageRecordPort: usageRecordPort(events),
    });
    expect(durableEffect).toHaveBeenCalledOnce();
    // The checkpoint neither aborted the call nor published its result early.
    expect(abortedAtSnapshot[0], events.join(",")).toBe(false);
    expect(events.indexOf("snapshot")).toBeLessThan(events.indexOf("page-1:done"));
    expect(events.indexOf("durable-effect")).toBeLessThan(events.indexOf("page-1:done"));
    expect(units.saved).toEqual([1]);
    expect(events.lastIndexOf("snapshot")).toBeGreaterThan(events.indexOf("page-1:done"));
  } finally {
    units.runner.mockRestore();
    await removeTempRoot(vaultRoot);
  }
});

test("publishes a held clinical result when fresh input continues the invocation after a checkpoint", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-continuation-"));
  const events: string[] = [];
  const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
  const mailboxItems: ReturnType<typeof createMailboxItem>[] = [];
  const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
  const started = createDeferred<void>();
  const released = createDeferred<void>();
  const units = mockClinicalUnits(events, 1, async (_page, signal) => {
    started.resolve();
    await Promise.race([released.promise, untilAborted(signal)]);
  });
  let assistantPass = 0;
  const durableEffect = vi.fn(async () => { events.push("durable-effect"); });
  try {
    await initializeVault({ vaultRoot, createdAt: TEST_NOW });
    await withRealTimeout(runHostedWorkspaceRuntimeJobInProcess(
      createWorkspaceRuntimeJobInput({ request: {
        attemptId: "attempt_synthetic_clinical_continuation",
        leaseGeneration: "7",
      } }),
      {
        vaultRoot, runtimeWakeSignal,
        async createCheckpointSnapshot() {
          events.push("snapshot");
          return { snapshotRef: createSnapshotFixtureRef({ hash: "c".repeat(64), size: 512 }) };
        },
        async importItem() { return { status: "imported" }; },
        async runAssistantPhase() {
          assistantPass += 1;
          if (assistantPass === 1) {
            await started.promise;
            return {
              progressed: true, checkpointReason: "assistant_runtime_commit",
              afterCheckpoint: async () => ({
                afterDurableCheckpoint: durableEffect, checkpointReason: "assistant_runtime_commit",
              }),
            };
          }
          // Fresh input continues this invocation; the held result must still publish.
          released.resolve();
          await setImmediate();
          return { progressed: false, nextWakeAt: null, nextWakeReason: null };
        },
        platform: createPlatform({
          mailboxPort: createMailboxPort({ events, items: mailboxItems }),
          workspacePort: createWorkspacePort({
            events, checkpointRequests, workspace: createWorkspaceState({ version: "0" }),
            checkpointWorkspace(request) {
              if (request.expectedWorkspaceVersion === "0") {
                mailboxItems.push(createMailboxItem());
                runtimeWakeSignal.notify();
              }
              return createWorkspaceState({
                version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
                snapshotRef: request.snapshotRef,
                nextWakeAt: request.nextWakeAt ?? null,
                nextWakeReason: request.nextWakeReason ?? null,
              });
            },
          }),
        }),
      },
    ), 15_000, () => events.join(","));
    expect(assistantPass).toBeGreaterThan(1);
    expect(units.signals.get(1)?.aborted).toBe(false);
    expect(units.saved, events.join(",")).toEqual([1]);
    expect(events.indexOf("snapshot")).toBeLessThan(events.indexOf("page-1:done"));
    expect(durableEffect).toHaveBeenCalledOnce();
  } finally {
    units.runner.mockRestore();
    await removeTempRoot(vaultRoot);
  }
});

test("extracts clinical units concurrently and batches them into one checkpoint", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-pages-"));
  const events: string[] = [];
  const allStarted = createDeferred<void>();
  let starts = 0;
  const units = mockClinicalUnits(events, 3, async () => {
    starts += 1;
    if (starts === 3) allStarted.resolve();
    await allStarted.promise;
  });
  try {
    await initializeVault({ vaultRoot, createdAt: TEST_NOW });
    await runClinicalPagesInvocation({
      attemptId: "attempt_synthetic_clinical_pages", events, vaultRoot,
      foregroundHeldUntil: allStarted.promise, usageRecordPort: usageRecordPort(events),
    });
    expect(units.saved.sort(), events.join(",")).toEqual([1, 2, 3]);
    expect(units.maxInFlight()).toBe(3);
    // Finished units share one snapshot; each call's usage was recorded as it ended.
    const progress = pageProgress(events);
    expect(progress.filter((event) => event === "snapshot")).toHaveLength(1);
    expect(progress.at(-1)).toBe("snapshot");
    for (const page of [1, 2, 3]) expect(events.indexOf(`page-${page}:usage`)).toBeLessThan(events.indexOf(`page-${page}:done`));
  } finally {
    units.runner.mockRestore();
    await removeTempRoot(vaultRoot);
  }
});

test("aborts unfinished clinical units and leaves them to the durable successor once shutdown starts", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-pages-shutdown-"));
  const events: string[] = [];
  const shutdown = new AbortController();
  const units = mockClinicalUnits(events, 4, async (page, signal) => {
    if (page <= 2) return;
    // Later units are still extracting when the container is told to stop.
    while (units.saved.length < 2) await setImmediate();
    shutdown.abort(new DOMException("Synthetic container SIGTERM.", "AbortError"));
    await untilAborted(signal);
  });
  try {
    await initializeVault({ vaultRoot, createdAt: TEST_NOW });
    await runClinicalPagesInvocation({
      attemptId: "attempt_synthetic_clinical_pages_shutdown", events,
      shutdownSignal: shutdown.signal, vaultRoot, usageRecordPort: usageRecordPort(events),
    });
    expect(units.saved.sort(), events.join(",")).toEqual([1, 2]);
    expect([3, 4].filter((page) => units.signals.has(page)).every((page) => units.signals.get(page)!.aborted)).toBe(true);
    expect(events.filter((event) => /^page-[34]:done$/u.test(event))).toEqual([]);
  } finally {
    units.runner.mockRestore();
    await removeTempRoot(vaultRoot);
  }
});

test("batches real clinical page applies into the job's checkpoints", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-real-pages-"));
  const events: string[] = [];
  const glucose = [91, 92, 93];
  const collectedAt = (page: number) => `2026-04-0${page}T12:00:00.000Z`;
  const allStarted = createDeferred<void>();
  let extracting = 0;
  let maxExtracting = 0;
  let snapshots = 0;
  // Only the provider is synthetic. Rendering, planning, cache, mailbox apply and vault state are real.
  const executeExtraction = vi.fn<NonNullable<clinicalEnrichment.HostedClinicalEnrichmentInput["executeExtraction"]>>(async (request) => {
    await request.beforeProviderEntry?.();
    const page = request.textWindow?.index ?? 1;
    extracting += 1;
    maxExtracting = Math.max(maxExtracting, extracting);
    // All three pages are in flight at once before any finishes.
    if (extracting === 3) allStarted.resolve();
    await allStarted.promise.finally(() => { extracting -= 1; });
    if (request.abortSignal?.aborted) {
      events.push(`page-${page}:requeued`);
      throw request.abortSignal.reason;
    }
    request.onProviderUsage?.({ stage: "answer", usage: {
      occurredAt: TEST_NOW, provider: "codex-cli", providerRequestOrdinal: page, providerRequestOutcome: "succeeded",
      usage: {
        apiKeyEnv: null, baseUrl: null, cacheWriteTokens: null, cachedInputTokens: null, inputTokens: 10, outputTokens: 2,
        providerMetadataJson: null, providerName: "OpenAI", providerRequestId: null, rawUsageJson: null, reasoningTokens: null,
        requestedModel: "gpt-synthetic", servedModel: "gpt-synthetic", tokenPricingBasis: "standard", totalTokens: 12,
        turnProfileJson: null, usageExtractionSourcePath: "test.clinical-pages", usageExtractionVersion: "test-v1",
      },
    } });
    events.push(`page-${page}:done`);
    return { status: "complete", records: [{
      dateBasis: "document", dateEvidence: `Collected ${collectedAt(page)}`, page, payload: {
        kind: "test", occurredAt: collectedAt(page), title: `Synthetic glucose ${page}`, note: null, testName: "Glucose",
        specimenType: "serum", resultStatus: "normal", results: [{ analyte: "Glucose", value: glucose[page - 1]!, unit: "mg/dL" }],
      },
    }] };
  });
  const actualRunner = clinicalEnrichment.createHostedClinicalEnrichmentRunner;
  const runner = vi.spyOn(clinicalEnrichment, "createHostedClinicalEnrichmentRunner")
    .mockImplementation((input) => actualRunner({ ...input, executeExtraction }));
  try {
    await initializeVault({ vaultRoot, timezone: "UTC", createdAt: TEST_NOW });
    // Text windows are 12,000 characters at an 11,000 character stride: three pages.
    const text = glucose.map((value, index) =>
      `Synthetic page ${index + 1}. Collected ${collectedAt(index + 1)}. Serum glucose ${value} mg/dL.`.padEnd(11_000, ".")).join("");
    // Like production query-slices-v2 imports, the wake carries no change run.
    const job = await importClinicalEnrichmentSource(vaultRoot, undefined, { bytes: Buffer.from(text), mediaType: "text/plain" });
    await runClinicalPagesInvocation({
      attemptId: "attempt_synthetic_clinical_real_pages", events, vaultRoot,
      onSnapshot: () => { snapshots += 1; },
      // The startup units must own the invocation before an idle foreground pass can release it.
      foregroundHeldUntil: allStarted.promise,
      snapshot: await createVaultSnapshotBundle({ vaultRoot }),
      usageRecordPort: usageRecordPort(events),
    });
    expect(await readClinicalEnrichmentStatus({ vaultRoot, jobId: job.jobId }), events.join(","))
      .toMatchObject({ status: "complete", counts: { created: 3, held: 0, pages: 3 } });
    const points = await listMetricPoints(vaultRoot, { limit: 10 });
    expect(points.map((point) => point.value)).toEqual(expect.arrayContaining(glucose));
    expect(points).toHaveLength(glucose.length);
    expect(executeExtraction.mock.calls.map(([request]) => `${request.textWindow?.index}:${request.family}`).sort())
      .toEqual(["1:all", "2:all", "3:all"]);
    expect(maxExtracting).toBe(3);
    expect(events.filter((event) => event.endsWith(":requeued")), events.join(",")).toEqual([]);
    // The cursor applies the cached pages in order; usage was recorded per call.
    expect(snapshots, events.join(",")).toBeLessThanOrEqual(2);
    expect(events.filter((event) => event.endsWith(":usage")).sort()).toEqual(["page-1:usage", "page-2:usage", "page-3:usage"]);
  } finally {
    runner.mockRestore();
    await removeTempRoot(vaultRoot);
  }
});

test("batches several one-page clinical jobs into the window's checkpoints", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-real-jobs-"));
  const events: string[] = [];
  const glucose = [94, 95, 96];
  const collectedAt = (document: number) => `2026-05-0${document}T12:00:00.000Z`;
  const allStarted = createDeferred<void>();
  let extracting = 0;
  let maxExtracting = 0;
  let snapshots = 0;
  // Only the provider is synthetic. Each document is its own import batch, so its own job.
  const executeExtraction = vi.fn<NonNullable<clinicalEnrichment.HostedClinicalEnrichmentInput["executeExtraction"]>>(async (request) => {
    await request.beforeProviderEntry?.();
    const document = Number(/Synthetic document (\d)/u.exec(request.extractedText ?? "")?.[1]);
    extracting += 1;
    maxExtracting = Math.max(maxExtracting, extracting);
    if (extracting === 3) allStarted.resolve();
    await allStarted.promise.finally(() => { extracting -= 1; });
    if (request.abortSignal?.aborted) {
      events.push(`page-${document}:requeued`);
      throw request.abortSignal.reason;
    }
    request.onProviderUsage?.({ stage: "answer", usage: {
      occurredAt: TEST_NOW, provider: "codex-cli", providerRequestOrdinal: document, providerRequestOutcome: "succeeded",
      usage: {
        apiKeyEnv: null, baseUrl: null, cacheWriteTokens: null, cachedInputTokens: null, inputTokens: 10, outputTokens: 2,
        providerMetadataJson: null, providerName: "OpenAI", providerRequestId: null, rawUsageJson: null, reasoningTokens: null,
        requestedModel: "gpt-synthetic", servedModel: "gpt-synthetic", tokenPricingBasis: "standard", totalTokens: 12,
        turnProfileJson: null, usageExtractionSourcePath: "test.clinical-jobs", usageExtractionVersion: "test-v1",
      },
    } });
    events.push(`page-${document}:done`);
    return { status: "complete", records: [{
      dateBasis: "document", dateEvidence: `Collected ${collectedAt(document)}`, payload: {
        kind: "test", occurredAt: collectedAt(document), title: `Synthetic glucose ${document}`, note: null, testName: "Glucose",
        specimenType: "serum", resultStatus: "normal", results: [{ analyte: "Glucose", value: glucose[document - 1]!, unit: "mg/dL" }],
      },
    }] };
  });
  const actualRunner = clinicalEnrichment.createHostedClinicalEnrichmentRunner;
  const runner = vi.spyOn(clinicalEnrichment, "createHostedClinicalEnrichmentRunner")
    .mockImplementation((input) => actualRunner({ ...input, executeExtraction }));
  try {
    await initializeVault({ vaultRoot, timezone: "UTC", createdAt: TEST_NOW });
    const jobs = [];
    for (const [index, value] of glucose.entries()) {
      const document = index + 1;
      const text = `Synthetic document ${document}. Collected ${collectedAt(document)}. Serum glucose ${value} mg/dL.`;
      // Like production query-slices-v2 imports, the wake carries no change run.
      jobs.push(await importClinicalEnrichmentSource(vaultRoot, {
        resourceType: "DocumentReference", status: "current", resourceId: `synthetic-lab-document-${document}`,
        revision: `2026-05-0${document}T13:00:00.000Z`,
      }, { bytes: Buffer.from(text), mediaType: "text/plain" }));
    }
    await runClinicalPagesInvocation({
      attemptId: "attempt_synthetic_clinical_real_jobs", events, vaultRoot,
      onSnapshot: () => { snapshots += 1; },
      foregroundHeldUntil: allStarted.promise,
      snapshot: await createVaultSnapshotBundle({ vaultRoot }),
      usageRecordPort: usageRecordPort(events),
    });
    for (const job of jobs) {
      expect(await readClinicalEnrichmentStatus({ vaultRoot, jobId: job.jobId }), events.join(","))
        .toMatchObject({ status: "complete", counts: { created: 1, held: 0, pages: 1 } });
    }
    const points = await listMetricPoints(vaultRoot, { limit: 10 });
    expect(points.map((point) => point.value).sort()).toEqual(glucose);
    expect(events.filter((event) => event.endsWith(":requeued")), events.join(",")).toEqual([]);
    // Three jobs extract at once and their applies share one snapshot.
    expect(maxExtracting).toBe(3);
    expect(snapshots, events.join(",")).toBe(1);
  } finally {
    runner.mockRestore();
    await removeTempRoot(vaultRoot);
  }
});

const glucoseResult = (page: number, value: number, at: string): ClinicalDocumentExtractionOutput => ({ status: "complete", records: [{
  dateBasis: "document", dateEvidence: `Collected ${at}`, page, payload: {
    kind: "test", occurredAt: at, title: `Synthetic glucose ${page}`, note: null, testName: "Glucose",
    specimenType: "serum", resultStatus: "normal", results: [{ analyte: "Glucose", value, unit: "mg/dL" }],
  },
}] });
const multiPageText = (values: readonly number[], at: (page: number) => string) => values.map((value, index) =>
  `Synthetic page ${index + 1}. Collected ${at(index + 1)}. Serum glucose ${value} mg/dL.`.padEnd(11_000, ".")).join("");

interface DurableRuntimeState {
  artifacts: Map<string, Uint8Array>;
  workspace: ReturnType<typeof createWorkspaceState>;
  /** A killed container's later writes never reach the durable state. */
  frozen: boolean;
  snapshots: number;
}

async function createDurableRuntimeState(vaultRoot: string): Promise<DurableRuntimeState> {
  const bundle = await createVaultSnapshotBundle({ vaultRoot });
  return { artifacts: new Map([[bundle.hash, bundle.bytes]]), frozen: false, snapshots: 0,
    workspace: createWorkspaceState({ version: "0", snapshotRef: bundle.snapshotRef }) };
}

/** One container invocation against durable state that survives it: real snapshots, receipt log and status. */
async function runDurableClinicalInvocation(input: {
  attemptId: string;
  events: string[];
  useRuntimeAssistantPhase?: boolean;
  vaultRoot: string;
  state: DurableRuntimeState;
  shutdownSignal?: AbortSignal;
  signal?: AbortSignal;
  usageRecordPort: HostedRuntimeUsageRecordPort;
}) {
  return await withRealTimeout(runHostedWorkspaceRuntimeJobInProcess(
    createWorkspaceRuntimeJobInput({ request: {
      attemptId: input.attemptId, leaseGeneration: "7", workspaceVersion: input.state.workspace.version,
    } }),
    {
      vaultRoot: input.vaultRoot,
      runtimeWakeSignal: createCoalescingRuntimeWakeSignal(),
      ...(input.shutdownSignal ? { shutdownSignal: input.shutdownSignal } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      async createCheckpointSnapshot() {
        const bundle = await createVaultSnapshotBundle({ vaultRoot: input.vaultRoot });
        if (!input.state.frozen) {
          input.state.artifacts.set(bundle.hash, bundle.bytes);
          input.state.snapshots += 1;
        }
        input.events.push("snapshot");
        return { snapshotRef: bundle.snapshotRef };
      },
      async importItem() { return { status: "imported" }; },
      ...(input.useRuntimeAssistantPhase ? {} : {
        async runAssistantPhase() { return { progressed: false, nextWakeAt: null, nextWakeReason: null }; },
      }),
      platform: {
        ...createPlatform({
          artifactBytesByHash: input.state.artifacts,
          mailboxPort: createMailboxPort({ events: input.events, items: [] }),
          workspacePort: createWorkspacePort({
            events: input.events, checkpointRequests: [], workspace: input.state.workspace,
            checkpointWorkspace(request) {
              const next = createWorkspaceState({
                version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
                snapshotRef: request.snapshotRef,
                nextWakeAt: request.nextWakeAt ?? null,
                nextWakeReason: request.nextWakeReason ?? null,
                redactedStatus: request.redactedStatus ?? null,
              });
              if (!input.state.frozen) input.state.workspace = next;
              return next;
            },
          }),
        }),
        usageRecordPort: input.usageRecordPort,
      },
    },
  ), 60_000, () => input.events.join(","));
}

test("a restored failing enrichment job settles on its retry after a foreground recheck", async () => {
  const source = await mkdtemp(path.join(tmpdir(), "clinical-retry-source-"));
  const restored = await mkdtemp(path.join(tmpdir(), "clinical-retry-restored-"));
  try {
    await initializeVault({ vaultRoot: source, createdAt: OCCURRED_AT });
    await ensureHostedBootstrapMetadataForSystemMailboxTest(source);
    await admitHostedClinicalEnrichmentWake({
      vaultRoot: source, jobId: "e".repeat(64), userId: TEST_USER_ID, occurredAt: OCCURRED_AT,
    });
    await updateHostedSystemMailboxState(source, state => ({
      pending: state.pending.map(item => ({ ...item, attemptCount: 17, lastErrorCode: "HOSTED_SYSTEM_MAILBOX_AMBIGUOUS" })),
    }));
    const state = await createDurableRuntimeState(source);
    state.workspace.nextWakeAt = new Date(Date.now() - 1_000).toISOString();
    state.workspace.nextWakeReason = "assistant";
    const events: string[] = [];
    await runDurableClinicalInvocation({
      attemptId: "synthetic_retry", vaultRoot: restored, state, events,
      useRuntimeAssistantPhase: true, usageRecordPort: recordingUsage(events, []),
    });
    const [item] = (await readHostedSystemMailboxState(restored)).pending;
    expect(item?.lastErrorCode).toBeTruthy();
    if (!item?.lastAttemptAt || !item.nextAttemptAt) throw new Error("Expected a durable retry.");
    expect(Date.parse(item.nextAttemptAt) - Date.parse(item.lastAttemptAt)).toBe(15 * 60_000);
    const recheckRoot = await mkdtemp(path.join(tmpdir(), "clinical-retry-recheck-"));
    try {
      const result = await runDurableClinicalInvocation({
        attemptId: "synthetic_retry_recheck", vaultRoot: recheckRoot, state, events,
        useRuntimeAssistantPhase: true, usageRecordPort: recordingUsage(events, []),
      });
      expect((await readHostedSystemMailboxState(recheckRoot)).pending[0]?.attemptCount).toBe(item.attemptCount);
      expect(result.nextWakeAt).toBe(item.nextAttemptAt);
      expect(state.workspace.nextWakeAt).toBe(item.nextAttemptAt);
    } finally { await removeTempRoot(recheckRoot); }
  } finally {
    await removeTempRoot(source);
    await removeTempRoot(restored);
  }
});

const recordingUsage = (events: string[], usageIds: string[]): HostedRuntimeUsageRecordPort => ({ async recordUsage(record) {
  usageIds.push(record.usageId);
  events.push(`page-${record.providerRequestOrdinal}:usage`);
  return { recorded: true, usageId: record.usageId, platformAiUsageAllowedAfter: true };
} });

test("completes a multi-job import of pages and resources in one invocation", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-one-invocation-"));
  const events: string[] = [];
  const usageIds: string[] = [];
  const at = (page: number) => `2026-06-0${page}T12:00:00.000Z`;
  const glucose = [101, 102, 103, 104];
  let extracting = 0;
  let maxExtracting = 0;
  let snapshots = 0;
  const executeExtraction = vi.fn<NonNullable<clinicalEnrichment.HostedClinicalEnrichmentInput["executeExtraction"]>>(async (request) => {
    await request.beforeProviderEntry?.();
    extracting += 1;
    maxExtracting = Math.max(maxExtracting, extracting);
    await setImmediate().finally(() => { extracting -= 1; });
    if (request.source.resource) {
      request.onProviderUsage?.(syntheticUsage(100 + Number(request.source.resource.resourceId.slice(-1))));
      const excerpt = `Resting heart rate ${70 + Number(request.source.resource.resourceId.slice(-1))} bpm.`;
      return { status: "complete", records: [{ dateBasis: "source", excerpt, payload: { kind: "measurement", occurredAt: request.source.clinicalOccurredAt ?? OCCURRED_AT,
        note: undefined, title: "Resting heart rate", measurements: [{ metric: "resting-heart-rate", value: 70 + Number(request.source.resource.resourceId.slice(-1)), unit: "bpm" }] } }] };
    }
    const page = request.textWindow?.index ?? 1;
    const reading = request.textWindow ? page : 4;
    request.onProviderUsage?.(syntheticUsage(reading));
    return glucoseResult(page, glucose[reading - 1]!, at(reading));
  });
  const actualRunner = clinicalEnrichment.createHostedClinicalEnrichmentRunner;
  const runner = vi.spyOn(clinicalEnrichment, "createHostedClinicalEnrichmentRunner")
    .mockImplementation((input) => actualRunner({ ...input, executeExtraction }));
  try {
    await initializeVault({ vaultRoot, timezone: "UTC", createdAt: TEST_NOW });
    // Three jobs, as one import makes from separate fetched pages: a three-page
    // document, a one-page document and a page of three narrative observations.
    const jobs = [
      await importClinicalEnrichmentSource(vaultRoot, { resourceType: "DocumentReference", status: "current", resourceId: "synthetic-long", revision: "2026-06-10T13:00:00.000Z" },
        { bytes: Buffer.from(multiPageText(glucose.slice(0, 3), at)), mediaType: "text/plain" }),
      await importClinicalEnrichmentSource(vaultRoot, { resourceType: "DocumentReference", status: "current", resourceId: "synthetic-short", revision: "2026-06-11T13:00:00.000Z" },
        { bytes: Buffer.from(`Synthetic single report. Collected ${at(4)}. Serum glucose ${glucose[3]} mg/dL.`), mediaType: "text/plain" }),
      await importClinicalStructuredSources(vaultRoot, [1, 2, 3].map((index) => ({
        id: `synthetic-vital-${index}`, text: `Resting heart rate ${70 + index} bpm.`, occurredAt: `2020-03-1${index}T12:00:00.000Z`,
      }))),
    ];
    const state = await createDurableRuntimeState(vaultRoot);
    const containerRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-one-invocation-container-"));
    try {
      await runDurableClinicalInvocation({
        attemptId: "attempt_synthetic_clinical_one_invocation", events, vaultRoot: containerRoot,
        state, usageRecordPort: recordingUsage(events, usageIds),
      });
      snapshots = state.snapshots;
      // Everything finished in this one container start: every job is done and no clinical wake is left for a successor.
      const statuses = await Promise.all(jobs.map((job) => readClinicalEnrichmentStatus({ vaultRoot: containerRoot, jobId: job.jobId })));
      for (const status of statuses) {
        expect(status, JSON.stringify(statuses)).toMatchObject({ status: "complete", counts: { held: 0 } });
      }
      expect((await readHostedSystemMailboxState(containerRoot)).pending.filter(isHostedClinicalEnrichmentWakeItem)).toEqual([]);
      expect(state.workspace.nextWakeAt).toBeNull();
      expect(executeExtraction).toHaveBeenCalledTimes(7);
      expect(maxExtracting).toBeGreaterThan(1);
      expect(new Set(usageIds).size).toBe(7);
      expect(snapshots, events.join(",")).toBeLessThanOrEqual(2);
    } finally {
      await removeTempRoot(containerRoot);
    }
  } finally {
    runner.mockRestore();
    await removeTempRoot(vaultRoot);
  }
});

test("resumes an import after a graceful rollout stop without losing, duplicating or re-extracting applied work", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-rollout-"));
  const events: string[] = [];
  const usageIds: string[] = [];
  const at = (page: number) => `2026-07-0${page}T12:00:00.000Z`;
  const glucose = [111, 112, 113, 114];
  const shutdown = new AbortController();
  const extractedPages: number[] = [];
  const laterPageInFlight = createDeferred<void>();
  const apply = clinicalState.applyClinicalEnrichmentProposals;
  const applied = vi.spyOn(clinicalState, "applyClinicalEnrichmentProposals").mockImplementation(async (input) => {
    const result = await apply(input);
    if (result.counts.pages === 2) {
      void laterPageInFlight.promise.then(() => {
        shutdown.abort(new DOMException("Synthetic rollout SIGTERM.", "AbortError"));
      });
    }
    return result;
  });
  let invocation = 1;
  const executeExtraction = vi.fn<NonNullable<clinicalEnrichment.HostedClinicalEnrichmentInput["executeExtraction"]>>(async (request) => {
    await request.beforeProviderEntry?.();
    const page = request.textWindow?.index ?? 1;
    if (invocation === 1 && page > 2) {
      // Keep the remaining provider work in flight until the cursor commits page two.
      laterPageInFlight.resolve();
      await untilAborted(request.abortSignal!);
      throw request.abortSignal!.reason;
    }
    await setImmediate();
    extractedPages.push(page);
    request.onProviderUsage?.(syntheticUsage(page));
    return glucoseResult(page, glucose[page - 1]!, at(page));
  });
  const actualRunner = clinicalEnrichment.createHostedClinicalEnrichmentRunner;
  const runner = vi.spyOn(clinicalEnrichment, "createHostedClinicalEnrichmentRunner")
    .mockImplementation((input) => actualRunner({ ...input, executeExtraction }));
  const roots = [vaultRoot];
  try {
    await initializeVault({ vaultRoot, timezone: "UTC", createdAt: TEST_NOW });
    const job = await importClinicalEnrichmentSource(vaultRoot, undefined, { bytes: Buffer.from(multiPageText(glucose, at)), mediaType: "text/plain" });
    const state = await createDurableRuntimeState(vaultRoot);
    const first = await mkdtemp(path.join(tmpdir(), "murph-clinical-rollout-old-"));
    roots.push(first);
    await runDurableClinicalInvocation({ attemptId: "attempt_synthetic_clinical_rollout_old", events, vaultRoot: first, state,
      shutdownSignal: shutdown.signal, usageRecordPort: recordingUsage(events, usageIds) });
    expect(shutdown.signal.aborted).toBe(true);
    expect(applied).toHaveBeenCalledTimes(2);
    // The stopped container published a final snapshot inside its grace period.
    expect(state.snapshots, events.join(",")).toBeGreaterThanOrEqual(1);
    invocation = 2;
    const second = await mkdtemp(path.join(tmpdir(), "murph-clinical-rollout-new-"));
    roots.push(second);
    await runDurableClinicalInvocation({ attemptId: "attempt_synthetic_clinical_rollout_new", events, vaultRoot: second, state,
      usageRecordPort: recordingUsage(events, usageIds) });
    expect(await readClinicalEnrichmentStatus({ vaultRoot: second, jobId: job.jobId }), events.join(","))
      .toMatchObject({ status: "complete", counts: { pages: 4, held: 0 } });
    const points = await listMetricPoints(second, { limit: 20 });
    expect(points.map((point) => point.value).sort()).toEqual(glucose);
    expect(applied).toHaveBeenCalledTimes(4);
    // The successor extracts only the pages left unfinished by the rollout.
    expect(extractedPages.filter((page) => page <= 2).sort()).toEqual([1, 2]);
    expect(extractedPages.filter((page) => page > 2).sort()).toEqual([3, 4]);
    expect(new Set(usageIds).size).toBe(usageIds.length);
    expect(usageIds).toHaveLength(4);
  } finally {
    applied.mockRestore();
    runner.mockRestore();
    for (const root of roots) await removeTempRoot(root);
  }
});

test("recovers an import after a hard kill from the last snapshot plus the receipt log", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-kill-"));
  const events: string[] = [];
  const usageIds: string[] = [];
  const at = (page: number) => `2026-08-0${page}T12:00:00.000Z`;
  const glucose = [121, 122, 123, 124];
  const kill = new AbortController();
  const extractedPages: number[] = [];
  let state!: DurableRuntimeState;
  let first = "";
  let jobId: string | undefined;
  let invocation = 1;
  const executeExtraction = vi.fn<NonNullable<clinicalEnrichment.HostedClinicalEnrichmentInput["executeExtraction"]>>(async (request) => {
    await request.beforeProviderEntry?.();
    const page = request.textWindow?.index ?? 1;
    if (invocation === 1 && page > 2) {
      // Pages 1 and 2 apply: each canonical write's receipt reaches the durable
      // log before the write returns. Then the container dies with no checkpoint.
      while ((await readClinicalEnrichmentStatus({ vaultRoot: first, jobId: jobId! })).counts.pages < 2 && !request.abortSignal!.aborted) await setImmediate();
      // The last write's receipt is acknowledged asynchronously; let its status checkpoint land.
      const version = BigInt(state.workspace.version);
      for (let turn = 0; turn < 200 && BigInt(state.workspace.version) <= version; turn += 1) await setImmediate();
      state.frozen = true;
      kill.abort(new DOMException("Synthetic SIGKILL.", "AbortError"));
      await untilAborted(request.abortSignal!);
      throw request.abortSignal!.reason;
    }
    await setImmediate();
    extractedPages.push(page);
    request.onProviderUsage?.(syntheticUsage(page));
    return glucoseResult(page, glucose[page - 1]!, at(page));
  });
  const actualRunner = clinicalEnrichment.createHostedClinicalEnrichmentRunner;
  const runner = vi.spyOn(clinicalEnrichment, "createHostedClinicalEnrichmentRunner")
    .mockImplementation((input) => actualRunner({ ...input, executeExtraction }));
  const roots = [vaultRoot];
  try {
    await initializeVault({ vaultRoot, timezone: "UTC", createdAt: TEST_NOW });
    const job = await importClinicalEnrichmentSource(vaultRoot, undefined, { bytes: Buffer.from(multiPageText(glucose, at)), mediaType: "text/plain" });
    jobId = job.jobId;
    state = await createDurableRuntimeState(vaultRoot);
    first = await mkdtemp(path.join(tmpdir(), "murph-clinical-kill-old-"));
    roots.push(first);
    await runDurableClinicalInvocation({ attemptId: "attempt_synthetic_clinical_kill_old", events, vaultRoot: first, state,
      signal: kill.signal, usageRecordPort: recordingUsage(events, usageIds) }).catch(() => undefined);
    // No snapshot survived the kill; only the initial one and the receipt log are durable.
    expect(state.snapshots).toBe(0);
    invocation = 2;
    const second = await mkdtemp(path.join(tmpdir(), "murph-clinical-kill-new-"));
    roots.push(second);
    await runDurableClinicalInvocation({ attemptId: "attempt_synthetic_clinical_kill_new", events, vaultRoot: second, state,
      usageRecordPort: recordingUsage(events, usageIds) });
    expect(await readClinicalEnrichmentStatus({ vaultRoot: second, jobId: job.jobId }), events.join(","))
      .toMatchObject({ status: "complete", counts: { pages: 4, held: 0 } });
    const points = await listMetricPoints(second, { limit: 20 });
    expect(points.map((point) => point.value).sort()).toEqual(glucose);
    // Durably applied pages replay from their receipts without another model call.
    expect(extractedPages.filter((page) => page <= 2).sort()).toEqual([1, 2]);
    expect(new Set(usageIds).size).toBe(usageIds.length);
    expect(usageIds).toHaveLength(extractedPages.length);
  } finally {
    runner.mockRestore();
    for (const root of roots) await removeTempRoot(root);
  }
});

test("does not latch a stale due wake when sibling clinical applies fail and defer", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-stale-wake-"));
  const events: string[] = [];
  const usageIds: string[] = [];
  const applied = vi.spyOn(clinicalState, "applyClinicalEnrichmentProposals")
    .mockRejectedValue(Object.assign(new Error("Synthetic clinical apply validation failure."), { code: "EVENT_BATCH_INVALID" }));
  let extractionOrdinal = 0;
  const executeExtraction = vi.fn<NonNullable<clinicalEnrichment.HostedClinicalEnrichmentInput["executeExtraction"]>>(async (request) => {
    await request.beforeProviderEntry?.();
    await setImmediate();
    const ordinal = ++extractionOrdinal;
    request.onProviderUsage?.(syntheticUsage(ordinal));
    return glucoseResult(1, 100 + ordinal, `2026-06-0${ordinal}T12:00:00.000Z`);
  });
  const actualRunner = clinicalEnrichment.createHostedClinicalEnrichmentRunner;
  const runner = vi.spyOn(clinicalEnrichment, "createHostedClinicalEnrichmentRunner")
    .mockImplementation((input) => actualRunner({ ...input, executeExtraction }));
  const roots = [vaultRoot];
  try {
    await initializeVault({ vaultRoot, timezone: "UTC", createdAt: TEST_NOW });
    await importClinicalEnrichmentSource(vaultRoot, { resourceType: "DocumentReference", status: "current", resourceId: "synthetic-fail-1", revision: "2026-06-10T13:00:00.000Z" },
      { bytes: Buffer.from("Synthetic report one. Collected 2026-06-01T12:00:00.000Z. Serum glucose 101 mg/dL."), mediaType: "text/plain" });
    await importClinicalEnrichmentSource(vaultRoot, { resourceType: "DocumentReference", status: "current", resourceId: "synthetic-fail-2", revision: "2026-06-11T13:00:00.000Z" },
      { bytes: Buffer.from("Synthetic report two. Collected 2026-06-02T12:00:00.000Z. Serum glucose 102 mg/dL."), mediaType: "text/plain" });
    const state = await createDurableRuntimeState(vaultRoot);
    const containerRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-stale-wake-container-"));
    roots.push(containerRoot);
    const startedMs = Date.now();
    await runDurableClinicalInvocation({
      attemptId: "attempt_synthetic_clinical_stale_wake", events, vaultRoot: containerRoot,
      state, usageRecordPort: recordingUsage(events, usageIds),
    });
    expect(applied.mock.calls.length).toBeGreaterThanOrEqual(2);
    const pending = (await readHostedSystemMailboxState(containerRoot)).pending.filter(isHostedClinicalEnrichmentWakeItem);
    expect(pending).toHaveLength(2);
    for (const item of pending) {
      expect(item.consecutiveFailureCount).toBeGreaterThanOrEqual(1);
      expect(Date.parse(item.nextAttemptAt ?? "")).toBeGreaterThanOrEqual(startedMs + 55_000);
    }
    // The idle checkpoint must publish the deferred retry wake (~+60s), never
    // a stale due timestamp captured while the second sibling was still pending.
    expect(state.workspace.nextWakeAt).not.toBeNull();
    expect(Date.parse(state.workspace.nextWakeAt!)).toBeGreaterThanOrEqual(startedMs + 55_000);
  } finally {
    applied.mockRestore();
    runner.mockRestore();
    for (const root of roots) await removeTempRoot(root);
  }
});

const SYNTHETIC_CLINICAL_RUN = {
  connectionId: "connection_synthetic_sync",
  evidenceRepresentation: "original-json-v1" as const,
  fetchedAt: TEST_NOW,
  fhirBaseUrlHash: "a".repeat(64),
  generation: 1,
  grantedScopes: ["patient/Observation.read"],
  patientIdHash: "b".repeat(64),
  requestedScopes: ["patient/Observation.read"],
  retrievalJobId: "clinical_run_sync_1",
  retrievalProtocol: "query-slices-v2" as const,
  retrievalSlices: [{
    coverage: "whole-family" as const,
    queryFingerprint: "c".repeat(64),
    queryScopeId: "observation",
    resourceType: "Observation" as const,
    sliceId: "whole",
  }],
  runId: "clinical_run_sync_1",
  sourceSystem: "epic-fhir" as const,
};

async function enqueueSyntheticClinicalSyncItem(input: {
  itemId: string;
  vaultRoot: string;
}): Promise<void> {
  const syncItem = createMailboxItem({
    id: input.itemId,
    kind: "clinical-records.sync-requested",
    lane: "system",
    laneSeq: "1",
  });
  const wake = {
    eventId: syncItem.dedupeKey,
    generation: 1,
    kind: "clinical-records.sync-requested" as const,
    occurredAt: TEST_NOW,
    runId: SYNTHETIC_CLINICAL_RUN.runId,
    userId: TEST_USER_ID,
  };
  await enqueueHostedSystemMailboxItem({
    item: {
      item: syncItem,
      payload: {
        decodedWake: wake,
        payloadCiphertext: syncItem.payloadInlineCiphertext ?? "",
        payloadSchema: syncItem.payloadSchema,
        requestId: null,
        source: "inline",
        status: "resolved",
      },
      route: {
        action: "run-clinical-records-sync",
        advanceProgress: true,
        itemRef: {
          id: syncItem.id,
          kind: syncItem.kind,
          lane: syncItem.lane,
          laneSeq: syncItem.laneSeq,
        },
        state: "route",
      },
    },
    vaultRoot: input.vaultRoot,
    wake,
  });
  await writeHostedMailboxImportState({
    state: advanceHostedMailboxLaneWatermark(createEmptyHostedMailboxImportState(), {
      lane: "system",
      seq: "1",
    }).state,
    vaultRoot: input.vaultRoot,
  });
}

const EMPTY_FHIR_BUNDLE = JSON.stringify({
  entry: [],
  resourceType: "Bundle",
  type: "searchset",
});

test("waits for freshly imported clinical-records.sync-requested in default mode instead of aborting at idle_shutdown", async () => {
  const source = await mkdtemp(path.join(tmpdir(), "murph-clinical-sync-dirty-source-"));
  const restored = await mkdtemp(path.join(tmpdir(), "murph-clinical-sync-dirty-restored-"));
  const events: string[] = [];
  const checkpointRequests: HostedWorkspaceCheckpointRequest[] = [];
  const fetchStarted = createDeferred<void>();
  const releaseFetch = createDeferred<void>();
  let fetchAborted = false;
  const recordedOutcomes: unknown[] = [];
  const syncItem = createMailboxItem({
    id: "clinical_sync_item_1",
    kind: "clinical-records.sync-requested",
    lane: "system",
    laneSeq: "1",
  });
  let activeVaultRoot = restored;
  try {
    await initializeVault({ vaultRoot: source, createdAt: TEST_NOW });
    await ensureHostedBootstrapMetadataForSystemMailboxTest(source);
    const state = await createDurableRuntimeState(source);
    const job = withRealTimeout(runHostedWorkspaceRuntimeJobInProcess(
      createWorkspaceRuntimeJobInput({
        request: {
          attemptId: "attempt_clinical_sync_dirty",
          leaseGeneration: "7",
          runnerIdleTtlMs: 1,
          workspaceVersion: state.workspace.version,
        },
      }),
      {
        vaultRoot: restored,
        runtimeWakeSignal: createCoalescingRuntimeWakeSignal(),
        async createCheckpointSnapshot() {
          const bundle = await createVaultSnapshotBundle({ vaultRoot: restored });
          state.artifacts.set(bundle.hash, bundle.bytes);
          state.snapshots += 1;
          events.push("snapshot");
          return { snapshotRef: bundle.snapshotRef };
        },
        async importItem(item) {
          events.push(`import:${item.item.kind}`);
          if (item.item.kind !== "clinical-records.sync-requested") return { status: "imported" };
          return enqueueHostedSystemMailboxItem({
            item,
            vaultRoot: activeVaultRoot,
            wake: {
              eventId: item.item.dedupeKey,
              generation: 1,
              kind: "clinical-records.sync-requested",
              occurredAt: TEST_NOW,
              runId: SYNTHETIC_CLINICAL_RUN.runId,
              userId: TEST_USER_ID,
            },
          });
        },
        async runAssistantPhase({ restored: restoredContext }) {
          activeVaultRoot = restoredContext.vaultRoot;
          events.push("assistant-pass");
          return { progressed: false, nextWakeAt: null, nextWakeReason: null };
        },
        platform: {
          ...createPlatform({
            artifactBytesByHash: state.artifacts,
            mailboxPort: createMailboxPort({ events, items: [syncItem] }),
            workspacePort: createWorkspacePort({
              checkpointRequests,
              events,
              workspace: state.workspace,
              checkpointWorkspace(request) {
                const next = createWorkspaceState({
                  nextDefaultProcessingWakeAt: request.nextDefaultProcessingWakeAt ?? null,
                  nextDefaultProcessingWakeReason: request.nextDefaultProcessingWakeReason ?? null,
                  nextWakeAt: request.nextWakeAt ?? null,
                  nextWakeReason: request.nextWakeReason ?? null,
                  redactedStatus: request.redactedStatus ?? null,
                  snapshotRef: request.snapshotRef,
                  systemMailboxProgressGeneration: request.systemMailboxProgressGeneration ?? null,
                  version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
                });
                state.workspace = next;
                return next;
              },
            }),
          }),
          clinicalRecordsPort: {
            searchDirectory: vi.fn(),
            async readRun() {
              events.push("clinical:readRun");
              return { status: "ready", run: SYNTHETIC_CLINICAL_RUN };
            },
            async fetchPage(_request, options) {
              events.push("clinical:fetchPage:start");
              fetchStarted.resolve();
              options?.signal?.addEventListener("abort", () => {
                fetchAborted = true;
                events.push("clinical:fetchPage:aborted");
              }, { once: true });
              await Promise.race([
                releaseFetch.promise,
                ...(options?.signal ? [untilAborted(options.signal)] : []),
              ]);
              options?.signal?.throwIfAborted();
              events.push("clinical:fetchPage:done");
              return { body: EMPTY_FHIR_BUNDLE, nextCursor: null, status: "page" };
            },
            async recordOutcome(request) {
              events.push("clinical:recordOutcome");
              recordedOutcomes.push(request);
            },
          },
        },
      },
    ), 15_000, () => events.join(","));

    await withRealTimeout(fetchStarted.promise, 5_000, () => events.join(","));
    // Let the foreground pass finish and reach the checkpoint boundary while fetchPage is still in flight.
    for (let turn = 0; turn < 10; turn += 1) await setImmediate();
    releaseFetch.resolve();

    const result = await job;
    expect(fetchAborted, events.join(",")).toBe(false);
    expect(recordedOutcomes, events.join(",")).toHaveLength(1);
    expect((await readHostedSystemMailboxState(restored)).pending).toEqual([]);
    expect(checkpointRequests.at(-1)?.redactedStatus?.hostedMailboxSystemHandledThroughSeq).toBe("1");
    expect(result.nextWakeAt).toBeNull();
  } finally {
    releaseFetch.resolve();
    await removeTempRoot(source);
    await removeTempRoot(restored);
  }
});

test("waits for restored clinical-records.sync-requested on a clean default start without falsely disproving the default wake", async () => {
  const source = await mkdtemp(path.join(tmpdir(), "murph-clinical-sync-clean-source-"));
  const restored = await mkdtemp(path.join(tmpdir(), "murph-clinical-sync-clean-restored-"));
  const events: string[] = [];
  const fetchStarted = createDeferred<void>();
  const releaseFetch = createDeferred<void>();
  let fetchAborted = false;
  const recordedOutcomes: unknown[] = [];
  try {
    await initializeVault({ vaultRoot: source, createdAt: TEST_NOW });
    await ensureHostedBootstrapMetadataForSystemMailboxTest(source);
    await enqueueSyntheticClinicalSyncItem({ itemId: "clinical_sync_clean_1", vaultRoot: source });
    const state = await createDurableRuntimeState(source);
    state.workspace.nextWakeAt = new Date(Date.now() - 1_000).toISOString();
    state.workspace.nextWakeReason = "assistant";
    state.workspace.nextDefaultProcessingWakeAt = state.workspace.nextWakeAt;
    state.workspace.nextDefaultProcessingWakeReason = "assistant";
    state.workspace.redactedStatus = {
      hostedMailboxSystemHandledThroughSeq: "0",
      hostedMailboxSystemImportedSeq: "1",
    };

    const job = withRealTimeout(runHostedWorkspaceRuntimeJobInProcess(
      createWorkspaceRuntimeJobInput({
        request: {
          attemptId: "attempt_clinical_sync_clean",
          leaseGeneration: "7",
          runnerIdleTtlMs: 1,
          workspaceVersion: state.workspace.version,
        },
      }),
      {
        vaultRoot: restored,
        runtimeWakeSignal: createCoalescingRuntimeWakeSignal(),
        async createCheckpointSnapshot() {
          const bundle = await createVaultSnapshotBundle({ vaultRoot: restored });
          state.artifacts.set(bundle.hash, bundle.bytes);
          state.snapshots += 1;
          events.push("snapshot");
          return { snapshotRef: bundle.snapshotRef };
        },
        async importItem() { return { status: "imported" }; },
        platform: {
          ...createPlatform({
            artifactBytesByHash: state.artifacts,
            mailboxPort: createMailboxPort({ events, items: [] }),
            workspacePort: createWorkspacePort({
              checkpointRequests: [],
              events,
              workspace: state.workspace,
              checkpointWorkspace(request) {
                const next = createWorkspaceState({
                  nextDefaultProcessingWakeAt: request.nextDefaultProcessingWakeAt ?? null,
                  nextDefaultProcessingWakeReason: request.nextDefaultProcessingWakeReason ?? null,
                  nextWakeAt: request.nextWakeAt ?? null,
                  nextWakeReason: request.nextWakeReason ?? null,
                  redactedStatus: request.redactedStatus ?? null,
                  snapshotRef: request.snapshotRef,
                  systemMailboxProgressGeneration: request.systemMailboxProgressGeneration ?? null,
                  version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
                });
                state.workspace = next;
                return next;
              },
            }),
          }),
          clinicalRecordsPort: {
            searchDirectory: vi.fn(),
            async readRun() {
              events.push("clinical:readRun");
              return { status: "ready", run: SYNTHETIC_CLINICAL_RUN };
            },
            async fetchPage(_request, options) {
              events.push("clinical:fetchPage:start");
              fetchStarted.resolve();
              options?.signal?.addEventListener("abort", () => {
                fetchAborted = true;
                events.push("clinical:fetchPage:aborted");
              }, { once: true });
              await Promise.race([
                releaseFetch.promise,
                ...(options?.signal ? [untilAborted(options.signal)] : []),
              ]);
              options?.signal?.throwIfAborted();
              events.push("clinical:fetchPage:done");
              return { body: EMPTY_FHIR_BUNDLE, nextCursor: null, status: "page" };
            },
            async recordOutcome(request) {
              events.push("clinical:recordOutcome");
              recordedOutcomes.push(request);
            },
          },
          usageRecordPort: recordingUsage(events, []),
        },
      },
    ), 30_000, () => events.join(","));

    await withRealTimeout(fetchStarted.promise, 10_000, () => events.join(","));
    // Hold fetchPage past the real assistant phase's completion so any premature
    // clean-release quiesce or false stale-default-wake disproof would abort it.
    await delay(150);
    releaseFetch.resolve();

    const result = await job;
    expect(fetchAborted, events.join(",")).toBe(false);
    expect(recordedOutcomes, events.join(",")).toHaveLength(1);
    expect((await readHostedSystemMailboxState(restored)).pending).toEqual([]);
    expect(state.workspace.redactedStatus?.hostedMailboxSystemHandledThroughSeq).toBe("1");
    expect(result.nextWakeAt).toBeNull();
  } finally {
    releaseFetch.resolve();
    await removeTempRoot(source);
    await removeTempRoot(restored);
  }
});

test("serves foreground conversation wakes immediately while clinical retrieval waits on a clean start, and respects shutdown", async () => {
  const source = await mkdtemp(path.join(tmpdir(), "murph-clinical-sync-fg-source-"));
  const restored = await mkdtemp(path.join(tmpdir(), "murph-clinical-sync-fg-restored-"));
  const events: string[] = [];
  const fetchStarted = createDeferred<void>();
  const releaseFetch = createDeferred<void>();
  const foregroundAnswered = createDeferred<void>();
  const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
  const mailboxItems: ReturnType<typeof createMailboxItem>[] = [];
  let fetchAborted = false;
  const recordedOutcomes: unknown[] = [];
  try {
    await initializeVault({ vaultRoot: source, createdAt: TEST_NOW });
    await ensureHostedBootstrapMetadataForSystemMailboxTest(source);
    await enqueueSyntheticClinicalSyncItem({ itemId: "clinical_sync_fg_1", vaultRoot: source });
    const state = await createDurableRuntimeState(source);
    state.workspace.redactedStatus = {
      hostedMailboxSystemHandledThroughSeq: "0",
      hostedMailboxSystemImportedSeq: "1",
    };

    const job = withRealTimeout(runHostedWorkspaceRuntimeJobInProcess(
      createWorkspaceRuntimeJobInput({
        request: {
          attemptId: "attempt_clinical_sync_fg",
          leaseGeneration: "7",
          runnerIdleTtlMs: 1,
          workspaceVersion: state.workspace.version,
        },
      }),
      {
        vaultRoot: restored,
        runtimeWakeSignal,
        async createCheckpointSnapshot() {
          const bundle = await createVaultSnapshotBundle({ vaultRoot: restored });
          state.artifacts.set(bundle.hash, bundle.bytes);
          events.push("snapshot");
          return { snapshotRef: bundle.snapshotRef };
        },
        async importItem(item) {
          events.push(`import:${item.item.kind}`);
          return { status: "imported" };
        },
        async runAssistantPhase({ initialMailboxImport }) {
          if (initialMailboxImport?.importResult.conversationImportedCount) {
            events.push("foreground:replied");
            foregroundAnswered.resolve();
            return { checkpointReason: "assistant_runtime_commit", progressed: true };
          }
          return { progressed: false, nextWakeAt: null, nextWakeReason: null };
        },
        platform: {
          ...createPlatform({
            artifactBytesByHash: state.artifacts,
            mailboxPort: createMailboxPort({ events, items: mailboxItems }),
            workspacePort: createWorkspacePort({
              checkpointRequests: [],
              events,
              workspace: state.workspace,
              checkpointWorkspace(request) {
                const next = createWorkspaceState({
                  nextDefaultProcessingWakeAt: request.nextDefaultProcessingWakeAt ?? null,
                  nextDefaultProcessingWakeReason: request.nextDefaultProcessingWakeReason ?? null,
                  nextWakeAt: request.nextWakeAt ?? null,
                  nextWakeReason: request.nextWakeReason ?? null,
                  redactedStatus: request.redactedStatus ?? null,
                  snapshotRef: request.snapshotRef,
                  systemMailboxProgressGeneration: request.systemMailboxProgressGeneration ?? null,
                  version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
                });
                state.workspace = next;
                return next;
              },
            }),
          }),
          clinicalRecordsPort: {
            searchDirectory: vi.fn(),
            async readRun() {
              events.push("clinical:readRun");
              return { status: "ready", run: SYNTHETIC_CLINICAL_RUN };
            },
            async fetchPage(_request, options) {
              events.push("clinical:fetchPage:start");
              fetchStarted.resolve();
              options?.signal?.addEventListener("abort", () => {
                fetchAborted = true;
                events.push("clinical:fetchPage:aborted");
              }, { once: true });
              await Promise.race([
                releaseFetch.promise,
                ...(options?.signal ? [untilAborted(options.signal)] : []),
              ]);
              options?.signal?.throwIfAborted();
              events.push("clinical:fetchPage:done");
              return { body: EMPTY_FHIR_BUNDLE, nextCursor: null, status: "page" };
            },
            async recordOutcome(request) {
              events.push("clinical:recordOutcome");
              recordedOutcomes.push(request);
            },
          },
        },
      },
    ), 15_000, () => events.join(","));

    await withRealTimeout(fetchStarted.promise, 5_000, () => events.join(","));
    for (let turn = 0; turn < 10; turn += 1) await setImmediate();
    // Arrive a foreground conversation message while clinical retrieval is still awaiting fetchPage.
    mailboxItems.push(createMailboxItem({ id: "conv_during_sync", lane: "conversation", laneSeq: "1" }));
    runtimeWakeSignal.notify({ notifiedAtEpochMs: Date.now(), requestedProcessingMode: "default" });
    await withRealTimeout(foregroundAnswered.promise, 5_000, () => events.join(","));
    expect(fetchAborted, events.join(",")).toBe(false);
    releaseFetch.resolve();
    await job;
    expect(events.indexOf("foreground:replied")).toBeLessThan(events.indexOf("clinical:fetchPage:done"));
    expect(recordedOutcomes, events.join(",")).toHaveLength(1);
  } finally {
    releaseFetch.resolve();
    await removeTempRoot(source);
    await removeTempRoot(restored);
  }
});

test("aborts in-flight clinical retrieval promptly on shutdownSignal and checkpoints the pending wake cleanly", async () => {
  const source = await mkdtemp(path.join(tmpdir(), "murph-clinical-sync-shutdown-source-"));
  const restored = await mkdtemp(path.join(tmpdir(), "murph-clinical-sync-shutdown-restored-"));
  const events: string[] = [];
  const fetchStarted = createDeferred<void>();
  const shutdown = new AbortController();
  let fetchAborted = false;
  try {
    await initializeVault({ vaultRoot: source, createdAt: TEST_NOW });
    await ensureHostedBootstrapMetadataForSystemMailboxTest(source);
    await enqueueSyntheticClinicalSyncItem({ itemId: "clinical_sync_shutdown_1", vaultRoot: source });
    const state = await createDurableRuntimeState(source);
    state.workspace.redactedStatus = {
      hostedMailboxSystemHandledThroughSeq: "0",
      hostedMailboxSystemImportedSeq: "1",
    };

    const job = withRealTimeout(runHostedWorkspaceRuntimeJobInProcess(
      createWorkspaceRuntimeJobInput({
        request: {
          attemptId: "attempt_clinical_sync_shutdown",
          leaseGeneration: "7",
          runnerIdleTtlMs: 60_000,
          workspaceVersion: state.workspace.version,
        },
      }),
      {
        vaultRoot: restored,
        runtimeWakeSignal: createCoalescingRuntimeWakeSignal(),
        shutdownSignal: shutdown.signal,
        async createCheckpointSnapshot() {
          const bundle = await createVaultSnapshotBundle({ vaultRoot: restored });
          state.artifacts.set(bundle.hash, bundle.bytes);
          state.snapshots += 1;
          events.push("snapshot");
          return { snapshotRef: bundle.snapshotRef };
        },
        async importItem() { return { status: "imported" }; },
        async runAssistantPhase() {
          return { progressed: false, nextWakeAt: null, nextWakeReason: null };
        },
        platform: {
          ...createPlatform({
            artifactBytesByHash: state.artifacts,
            mailboxPort: createMailboxPort({ events, items: [] }),
            workspacePort: createWorkspacePort({
              checkpointRequests: [],
              events,
              workspace: state.workspace,
              checkpointWorkspace(request) {
                const next = createWorkspaceState({
                  nextWakeAt: request.nextWakeAt ?? null,
                  nextWakeReason: request.nextWakeReason ?? null,
                  redactedStatus: request.redactedStatus ?? null,
                  snapshotRef: request.snapshotRef,
                  version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
                });
                state.workspace = next;
                return next;
              },
            }),
          }),
          clinicalRecordsPort: {
            searchDirectory: vi.fn(),
            async readRun() {
              events.push("clinical:readRun");
              return { status: "ready", run: SYNTHETIC_CLINICAL_RUN };
            },
            async fetchPage(_request, options) {
              events.push("clinical:fetchPage:start");
              fetchStarted.resolve();
              options?.signal?.addEventListener("abort", () => {
                fetchAborted = true;
                events.push("clinical:fetchPage:aborted");
              }, { once: true });
              await (options?.signal ? untilAborted(options.signal) : new Promise<void>(() => {}));
              options?.signal?.throwIfAborted();
              return { body: EMPTY_FHIR_BUNDLE, nextCursor: null, status: "page" };
            },
            async recordOutcome() {},
          },
        },
      },
    ), 15_000, () => events.join(","));

    await withRealTimeout(fetchStarted.promise, 5_000, () => events.join(","));
    for (let turn = 0; turn < 10; turn += 1) await setImmediate();
    shutdown.abort(new DOMException("Synthetic rollout SIGTERM.", "AbortError"));
    await job;
    expect(fetchAborted, events.join(",")).toBe(true);
    expect(state.snapshots, events.join(",")).toBeGreaterThanOrEqual(1);
    expect((await readHostedSystemMailboxState(restored)).pending).toEqual([
      expect.objectContaining({
        itemId: "clinical_sync_shutdown_1",
        lastErrorCode: null,
        routeAction: "run-clinical-records-sync",
        status: "pending",
      }),
    ]);
  } finally {
    shutdown.abort();
    await removeTempRoot(source);
    await removeTempRoot(restored);
  }
});

test("delivers a foreground reply before clinical retrieval, then continues clinical retrieval in the same invocation", async () => {
  const source = await mkdtemp(path.join(tmpdir(), "murph-clinical-sync-cont-source-"));
  const restored = await mkdtemp(path.join(tmpdir(), "murph-clinical-sync-cont-restored-"));
  const events: string[] = [];
  const firstFetchStarted = createDeferred<void>();
  const recordedOutcomes: unknown[] = [];
  let fetchAttempts = 0;
  let replied = false;
  try {
    await initializeVault({ vaultRoot: source, createdAt: TEST_NOW });
    await ensureHostedBootstrapMetadataForSystemMailboxTest(source);
    await enqueueSyntheticClinicalSyncItem({ itemId: "clinical_sync_cont_1", vaultRoot: source });
    const state = await createDurableRuntimeState(source);
    state.workspace.redactedStatus = {
      hostedMailboxSystemHandledThroughSeq: "0",
      hostedMailboxSystemImportedSeq: "1",
    };

    const result = await withRealTimeout(runHostedWorkspaceRuntimeJobInProcess(
      createWorkspaceRuntimeJobInput({
        request: {
          attemptId: "attempt_clinical_sync_cont",
          leaseGeneration: "7",
          runnerIdleTtlMs: 1,
          workspaceVersion: state.workspace.version,
        },
      }),
      {
        vaultRoot: restored,
        runtimeWakeSignal: createCoalescingRuntimeWakeSignal(),
        async createCheckpointSnapshot() {
          const bundle = await createVaultSnapshotBundle({ vaultRoot: restored });
          state.artifacts.set(bundle.hash, bundle.bytes);
          state.snapshots += 1;
          events.push("snapshot");
          return { snapshotRef: bundle.snapshotRef };
        },
        async importItem() { return { status: "imported" }; },
        async runAssistantPhase() {
          if (!replied) {
            replied = true;
            // Hold the first foreground reply just until clinical retrieval starts fetching,
            // then return a durable reply effect so the checkpoint publishes the reply first.
            await withRealTimeout(firstFetchStarted.promise, 5_000, () => events.join(","));
            return {
              checkpointReason: "assistant_runtime_commit",
              progressed: true,
              afterCheckpoint: async () => ({
                checkpointReason: "assistant_runtime_commit",
                afterDurableCheckpoint: async () => {
                  events.push("reply:delivered");
                },
              }),
            };
          }
          return { progressed: false, nextWakeAt: null, nextWakeReason: null };
        },
        platform: {
          ...createPlatform({
            artifactBytesByHash: state.artifacts,
            mailboxPort: createMailboxPort({ events, items: [] }),
            workspacePort: createWorkspacePort({
              checkpointRequests: [],
              events,
              workspace: state.workspace,
              checkpointWorkspace(request) {
                const next = createWorkspaceState({
                  nextDefaultProcessingWakeAt: request.nextDefaultProcessingWakeAt ?? null,
                  nextDefaultProcessingWakeReason: request.nextDefaultProcessingWakeReason ?? null,
                  nextWakeAt: request.nextWakeAt ?? null,
                  nextWakeReason: request.nextWakeReason ?? null,
                  redactedStatus: request.redactedStatus ?? null,
                  snapshotRef: request.snapshotRef,
                  systemMailboxProgressGeneration: request.systemMailboxProgressGeneration ?? null,
                  version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
                });
                state.workspace = next;
                return next;
              },
            }),
          }),
          clinicalRecordsPort: {
            searchDirectory: vi.fn(),
            async readRun() {
              events.push("clinical:readRun");
              return { status: "ready", run: SYNTHETIC_CLINICAL_RUN };
            },
            async fetchPage(_request, options) {
              fetchAttempts += 1;
              events.push(`clinical:fetchPage:start:${fetchAttempts}`);
              if (fetchAttempts === 1) {
                firstFetchStarted.resolve();
                await (options?.signal ? untilAborted(options.signal) : new Promise<void>(() => {}));
                options?.signal?.throwIfAborted();
              }
              events.push(`clinical:fetchPage:done:${fetchAttempts}`);
              return { body: EMPTY_FHIR_BUNDLE, nextCursor: null, status: "page" };
            },
            async recordOutcome(request) {
              events.push("clinical:recordOutcome");
              recordedOutcomes.push(request);
            },
          },
        },
      },
    ), 20_000, () => events.join(","));

    expect(fetchAttempts, events.join(",")).toBe(2);
    expect(events.indexOf("reply:delivered")).toBeGreaterThan(-1);
    expect(events.indexOf("reply:delivered")).toBeLessThan(events.indexOf("clinical:fetchPage:done:2"));
    expect(recordedOutcomes, events.join(",")).toHaveLength(1);
    expect((await readHostedSystemMailboxState(restored)).pending).toEqual([]);
    expect(state.workspace.redactedStatus?.hostedMailboxSystemHandledThroughSeq).toBe("1");
    expect(result.nextWakeAt).toBeNull();
  } finally {
    firstFetchStarted.resolve();
    await removeTempRoot(source);
    await removeTempRoot(restored);
  }
});

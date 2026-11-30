import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { initializeVault } from "@murphai/core";
import type { ClinicalExtractionUnit } from "@murphai/vault-usecases/clinical-enrichment";
import { listMetricPoints } from "@murphai/query";
import { expect, test, vi } from "vitest";
import * as clinicalEnrichment from "../src/hosted-runtime/clinical-enrichment.ts";
import { createCoalescingRuntimeWakeSignal } from "../src/hosted-runtime.ts";
import { importClinicalEnrichmentSource } from "./clinical-enrichment-source.fixture.ts";
import {
  TEST_NOW, createMailboxItem, createMailboxPort, createPlatform,
  createSnapshotFixtureRef, createVaultSnapshotBundle, createWorkspacePort, createWorkspaceRuntimeJobInput,
  createWorkspaceState, removeTempRoot, runHostedWorkspaceRuntimeJobInProcess, withRealTimeout,
} from "./hosted-runtime-workspace-entrypoint.harness.ts";

// A member message must not wait behind a long clinical rebuild. A cached
// backlog keeps the runtime dirty, so the message is answered within a few units.
const PAGES = 24;
const collectedAt = (page: number) => new Date(Date.UTC(2026, 3, 1, 12) + page * 3_600_000).toISOString();

test("answers a member message that arrives while cached clinical pages are still applying", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-apply-foreground-"));
  const events: string[] = [];
  const mailboxItems: ReturnType<typeof createMailboxItem>[] = [];
  const wakeSignal = createCoalescingRuntimeWakeSignal();
  let appliedWhenAnswered: number | null = null;
  let memberImported = false;
  let stopSender = false;
  // Each canonical page apply commits its receipt through the workspace port.
  const commits = () => events.filter((event) => event === "workspace.checkpoint").length;
  // Only the provider is synthetic: every page extracts at once, so the rest is
  // a back-to-back chain of cached page applies, as after a large reimport.
  const executeExtraction = vi.fn<NonNullable<clinicalEnrichment.HostedClinicalEnrichmentInput["executeExtraction"]>>(
    async (request) => {
      await request.beforeProviderEntry?.();
      const page = request.textWindow?.index ?? 1;
      return { status: "complete", records: [{
        dateBasis: "document", dateEvidence: `Collected ${collectedAt(page)}`, page, payload: {
          kind: "test", occurredAt: collectedAt(page), title: `Synthetic glucose ${page}`, note: null, testName: "Glucose",
          specimenType: "serum", resultStatus: "normal", results: [{ analyte: "Glucose", value: 80 + page, unit: "mg/dL" }],
        },
      }] };
    },
  );
  const actualRunner = clinicalEnrichment.createHostedClinicalEnrichmentRunner;
  const runner = vi.spyOn(clinicalEnrichment, "createHostedClinicalEnrichmentRunner")
    .mockImplementation((input) => actualRunner({ ...input, executeExtraction }));
  try {
    await initializeVault({ vaultRoot, timezone: "UTC", createdAt: TEST_NOW });
    const text = Array.from({ length: PAGES }, (_, index) =>
      `Synthetic page ${index + 1}. Collected ${collectedAt(index + 1)}. Serum glucose ${81 + index} mg/dL.`.padEnd(11_000, "."),
    ).join("");
    await importClinicalEnrichmentSource(vaultRoot, undefined, { bytes: Buffer.from(text), mediaType: "text/plain" });
    const snapshot = await createVaultSnapshotBundle({ vaultRoot });
    const sendWhenApplying = (async () => {
      // The message arrives once the apply chain is under way.
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (stopSender) return;
        if (commits() >= 6) break;
      }
      mailboxItems.push(createMailboxItem({ id: "mailbox_item_member_message", laneSeq: "1" }));
      events.push("message.sent");
      wakeSignal.notify({ mailboxWakeHighWater: null });
    })();
    await withRealTimeout(runHostedWorkspaceRuntimeJobInProcess(
      createWorkspaceRuntimeJobInput({ request: { attemptId: "attempt_synthetic_apply_foreground", leaseGeneration: "7" } }),
      {
        vaultRoot,
        runtimeWakeSignal: wakeSignal,
        async createCheckpointSnapshot() {
          events.push("snapshot");
          return { snapshotRef: createSnapshotFixtureRef({ hash: "c".repeat(64), size: 512 }) };
        },
        async importItem() {
          events.push("import");
          memberImported = true;
          return { status: "imported" };
        },
        async runAssistantPhase() {
          // Answered means the runtime took in the member's message, then ran a turn.
          if (memberImported && appliedWhenAnswered === null) {
            appliedWhenAnswered = commits();
            events.push(`answered:${appliedWhenAnswered}`);
          }
          return { progressed: false, nextWakeAt: null, nextWakeReason: null };
        },
        platform: createPlatform({
          artifactBytesByHash: new Map([[snapshot.hash, snapshot.bytes]]),
          mailboxPort: createMailboxPort({ events, items: mailboxItems }),
          workspacePort: createWorkspacePort({
            events, checkpointRequests: [],
            workspace: createWorkspaceState({ version: "0", snapshotRef: snapshot.snapshotRef }),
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
      },
    ), 120_000, () => events.join(","));
    await sendWhenApplying;
    const applied = (await listMetricPoints(vaultRoot, { limit: PAGES })).length;
    expect(applied, events.join(",")).toBe(PAGES);
    // The member is answered while pages are still applying, not after the whole backlog.
    expect(appliedWhenAnswered, events.join(",")).not.toBeNull();
    expect(appliedWhenAnswered!, events.join(",")).toBeLessThan(commits() - 4);
  } finally {
    stopSender = true;
    runner.mockRestore();
    await removeTempRoot(vaultRoot);
  }
});

test("answers a member message while cached clinical units keep the planner busy", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-planning-foreground-"));
  const events: string[] = [];
  const mailboxItems: ReturnType<typeof createMailboxItem>[] = [];
  const wakeSignal = createCoalescingRuntimeWakeSignal();
  const total = 400;
  const saved = new Set<number>();
  let savedWhenAnswered: number | null = null;
  let memberImported = false;
  let stopSender = false;
  // Cached results: each unit plans, "extracts" and saves at once, and every save
  // plans again, so planning is almost never idle while the backlog lasts.
  const unit = (page: number): ClinicalExtractionUnit => ({
    key: `synthetic/${page}.json`, jobId: "a".repeat(64), cursor: true, cursorRef: `0:0:${page}`,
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
        await new Promise((resolve) => setTimeout(resolve, 15));
        return Array.from({ length: total }, (_, index) => unit(index + 1))
          .filter((candidate) => !saved.has(candidate.page) && !exclude?.(candidate)).slice(0, limit);
      },
      async saveClinicalExtraction({ unit: done }) {
        saved.add(done.page);
        return "saved" as const;
      },
      blockClinicalEnrichment: vi.fn(),
      deferClinicalEnrichment: vi.fn(),
    },
    async prepareDocument({ page }) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { totalPages: total, renderedPages: [{ page, path: "/synthetic-scratch/page.png" }], scratchRoots: [], async cleanup() {} };
    },
    async executeExtraction() {
      return { status: "complete", records: [] };
    },
  }));
  try {
    await initializeVault({ vaultRoot, timezone: "UTC", createdAt: TEST_NOW });
    await importClinicalEnrichmentSource(vaultRoot);
    const snapshot = await createVaultSnapshotBundle({ vaultRoot });
    const sendWhenBusy = (async () => {
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (stopSender) return;
        if (saved.size >= 20) break;
      }
      mailboxItems.push(createMailboxItem({ id: "mailbox_item_member_message", laneSeq: "1" }));
      events.push(`message.sent:${saved.size}`);
      wakeSignal.notify({ mailboxWakeHighWater: null });
    })();
    await withRealTimeout(runHostedWorkspaceRuntimeJobInProcess(
      createWorkspaceRuntimeJobInput({ request: { attemptId: "attempt_synthetic_planning_foreground", leaseGeneration: "7" } }),
      {
        vaultRoot,
        runtimeWakeSignal: wakeSignal,
        async createCheckpointSnapshot() {
          events.push(`snapshot:${saved.size}`);
          return { snapshotRef: createSnapshotFixtureRef({ hash: "c".repeat(64), size: 512 }) };
        },
        async importItem() {
          events.push(`import:${saved.size}`);
          memberImported = true;
          return { status: "imported" };
        },
        async runAssistantPhase() {
          if (memberImported && savedWhenAnswered === null) {
            savedWhenAnswered = saved.size;
            events.push(`answered:${saved.size}`);
          }
          return { progressed: false, nextWakeAt: null, nextWakeReason: null };
        },
        platform: createPlatform({
          artifactBytesByHash: new Map([[snapshot.hash, snapshot.bytes]]),
          mailboxPort: createMailboxPort({ events, items: mailboxItems }),
          workspacePort: createWorkspacePort({
            events, checkpointRequests: [],
            workspace: createWorkspaceState({ version: "0", snapshotRef: snapshot.snapshotRef }),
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
      },
    ), 120_000, () => events.join(","));
    stopSender = true;
    await sendWhenBusy;
    expect(savedWhenAnswered, events.join(",")).not.toBeNull();
    // Answered within a few cached units of arriving, not after the backlog drains.
    expect(savedWhenAnswered!, events.join(",")).toBeLessThan(total / 2);
  } finally {
    stopSender = true;
    runner.mockRestore();
    await removeTempRoot(vaultRoot);
  }
});

test("answers a member message during one long planning round once the runtime is dirty", async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "murph-clinical-long-round-foreground-"));
  const events: string[] = [];
  const mailboxItems: ReturnType<typeof createMailboxItem>[] = [];
  const wakeSignal = createCoalescingRuntimeWakeSignal();
  const saved = new Set<number>();
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let roundReleased = false;
  let answeredDuringRound: boolean | null = null;
  let memberImported = false;
  // A few cached units make the runtime dirty, then one round reads a long
  // source list without yielding a unit, as a large cached backlog can.
  const unit = (page: number): ClinicalExtractionUnit => ({
    key: `synthetic/${page}.json`, jobId: "a".repeat(64), cursor: true, cursorRef: `0:0:${page}`,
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
        if (saved.size >= 4) {
          if (!roundReleased) {
            events.push("round.long");
            mailboxItems.push(createMailboxItem({ id: "mailbox_item_member_message", laneSeq: "1" }));
            wakeSignal.notify({ mailboxWakeHighWater: null });
            await Promise.race([released, new Promise((resolve) => setTimeout(resolve, 20_000))]);
            roundReleased = true;
          }
          return [];
        }
        return [unit(saved.size + 1)].filter((candidate) => !exclude?.(candidate)).slice(0, limit);
      },
      async saveClinicalExtraction({ unit: done }) {
        saved.add(done.page);
        return "saved" as const;
      },
      blockClinicalEnrichment: vi.fn(),
      deferClinicalEnrichment: vi.fn(),
    },
    async prepareDocument({ page }) {
      return { totalPages: 100, renderedPages: [{ page, path: "/synthetic-scratch/page.png" }], scratchRoots: [], async cleanup() {} };
    },
    async executeExtraction() {
      return { status: "complete", records: [] };
    },
  }));
  try {
    await initializeVault({ vaultRoot, timezone: "UTC", createdAt: TEST_NOW });
    await importClinicalEnrichmentSource(vaultRoot);
    const snapshot = await createVaultSnapshotBundle({ vaultRoot });
    await withRealTimeout(runHostedWorkspaceRuntimeJobInProcess(
      createWorkspaceRuntimeJobInput({ request: { attemptId: "attempt_synthetic_long_round_foreground", leaseGeneration: "7" } }),
      {
        vaultRoot,
        runtimeWakeSignal: wakeSignal,
        async createCheckpointSnapshot() {
          events.push(`snapshot:${saved.size}`);
          return { snapshotRef: createSnapshotFixtureRef({ hash: "c".repeat(64), size: 512 }) };
        },
        async importItem() {
          events.push("import");
          memberImported = true;
          return { status: "imported" };
        },
        async runAssistantPhase() {
          if (memberImported && answeredDuringRound === null) {
            answeredDuringRound = !roundReleased;
            events.push(`answered:${answeredDuringRound}`);
            release();
          }
          return { progressed: false, nextWakeAt: null, nextWakeReason: null };
        },
        platform: createPlatform({
          artifactBytesByHash: new Map([[snapshot.hash, snapshot.bytes]]),
          mailboxPort: createMailboxPort({ events, items: mailboxItems }),
          workspacePort: createWorkspacePort({
            events, checkpointRequests: [],
            workspace: createWorkspaceState({ version: "0", snapshotRef: snapshot.snapshotRef }),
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
      },
    ), 120_000, () => events.join(","));
    expect(events, events.join(",")).toContain("round.long");
    // The member is answered while the long round is still pending.
    expect(answeredDuringRound, events.join(",")).toBe(true);
  } finally {
    release();
    runner.mockRestore();
    await removeTempRoot(vaultRoot);
  }
});

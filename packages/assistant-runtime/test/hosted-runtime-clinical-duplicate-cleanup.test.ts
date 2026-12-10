import { createHash, randomUUID } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import path from "node:path";

import {
  clinicalFhirResourceText,
  hashClinicalFhirBaseUrl,
  hashClinicalFhirPatientId,
  type ClinicalDocumentAttachment,
  type ClinicalFhirRetrievalSlice,
} from "@murphai/clinical-records";
import { CLINICAL_RECEIPT_PROTOCOL } from "@murphai/clinical-records/retrieval-limits";
import {
  applyHostedCanonicalWriteReceipt,
  HostedCanonicalWriteOutcomeUnknownError,
  initializeVault,
  validateVault,
  withHostedCanonicalWritePort,
  type HostedCanonicalWriteReceipt,
} from "@murphai/core";
import type { HostedWorkspaceState } from "@murphai/hosted-execution/runtime-control";
import { resolveRuntimePaths } from "@murphai/runtime-state/node";
import {
  CLINICAL_DUPLICATE_CLEANUP_DRY_RUN_MARKER_FILENAME,
  LEGACY_CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAMES,
  classifyClinicalRawRetirement,
  readClinicalRawBatchSetSha256,
  retireClinicalRawBatches,
} from "@murphai/vault-usecases/clinical-duplicate-cleanup";
import {
  enqueueClinicalEnrichment,
  readClinicalEnrichmentStatus,
  readNextClinicalEnrichment,
} from "@murphai/vault-usecases/clinical-enrichment";
import {
  importClinicalFhirSnapshot,
  type ClinicalFhirSnapshotImportInput,
} from "@murphai/vault-usecases/clinical-records";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  HOSTED_CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_SCHEMA,
  HOSTED_CLINICAL_DUPLICATE_CLEANUP_MARKER_SCHEMA,
  HOSTED_CLINICAL_DUPLICATE_CLEANUP_MODE,
  HOSTED_CLINICAL_DUPLICATE_CLEANUP_REFRESH_MS,
  HOSTED_CLINICAL_DUPLICATE_CLEANUP_RETRY_BACKOFF_MS,
  HostedClinicalDuplicateCleanupFatalError,
  isFatalClinicalCleanupError,
  resolveClinicalDuplicateCleanupAttemptMarkerPath,
  resolveClinicalDuplicateCleanupMarkerPath,
  runHostedClinicalDuplicateCleanupAtQuiescentBoundary,
} from "../src/hosted-runtime/clinical-duplicate-cleanup.ts";
import { admitHostedClinicalEnrichmentWake } from "../src/hosted-runtime/clinical-enrichment-wake.ts";
import { createCoalescingRuntimeWakeSignal } from "../src/hosted-runtime/runtime-wake.ts";
import { updateHostedSystemMailboxState } from "../src/hosted-runtime/system-mailbox-state.ts";
import {
  restoreHostedWorkspaceRuntimeJobWorkspace,
  writeHostedWorkspaceCleanCheckpointMarkerBestEffort,
} from "../src/hosted-runtime/workspace-restore.ts";
import {
  TEST_NOW,
  createMailboxPort,
  createPlatform,
  createVaultSnapshotBundle,
  createWorkspacePort,
  createWorkspaceRuntimeJobInput,
  createWorkspaceState,
  ensureHostedBootstrapMetadataForSystemMailboxTest,
  runHostedWorkspaceRuntimeJobInProcess,
  withRealTimeout,
} from "./hosted-runtime-workspace-entrypoint.harness.ts";

const fsSpy = vi.hoisted(() => ({
  onReadPath: null as null | ((filePath: string) => void),
  onWriteFile: null as null | ((filePath: string) => void),
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createReadStream: (...args: Parameters<typeof actual.createReadStream>) => {
      if (fsSpy.onReadPath && typeof args[0] === "string") {
        fsSpy.onReadPath(args[0]);
      }
      return actual.createReadStream(...args);
    },
    promises: {
      ...actual.promises,
      readFile: (...args: Parameters<typeof actual.promises.readFile>) => {
        if (fsSpy.onReadPath && typeof args[0] === "string") {
          fsSpy.onReadPath(args[0]);
        }
        return actual.promises.readFile(...args);
      },
      open: (...args: Parameters<typeof actual.promises.open>) => {
        if (fsSpy.onReadPath && typeof args[0] === "string") {
          fsSpy.onReadPath(args[0]);
        }
        return actual.promises.open(...args);
      },
      writeFile: (...args: Parameters<typeof actual.promises.writeFile>) => {
        if (fsSpy.onWriteFile && typeof args[0] === "string") {
          fsSpy.onWriteFile(args[0]);
        }
        return actual.promises.writeFile(...args);
      },
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      if (fsSpy.onReadPath && typeof args[0] === "string") {
        fsSpy.onReadPath(args[0]);
      }
      return actual.readFile(...args);
    },
    open: (...args: Parameters<typeof actual.open>) => {
      if (fsSpy.onReadPath && typeof args[0] === "string") {
        fsSpy.onReadPath(args[0]);
      }
      return actual.open(...args);
    },
    writeFile: (...args: Parameters<typeof actual.writeFile>) => {
      if (fsSpy.onWriteFile && typeof args[0] === "string") {
        fsSpy.onWriteFile(args[0]);
      }
      return actual.writeFile(...args);
    },
  };
});

const chunkSpy = vi.hoisted(() => ({ oneBatchPerCommit: false }));
vi.mock("@murphai/vault-usecases/clinical-duplicate-cleanup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@murphai/vault-usecases/clinical-duplicate-cleanup")>();
  return {
    ...actual,
    chunkClinicalRawRetirement: (batches: Parameters<typeof actual.chunkClinicalRawRetirement>[0]) =>
      chunkSpy.oneBatchPerCommit ? batches.map((batch) => [batch]) : actual.chunkClinicalRawRetirement(batches),
  };
});

const tempRoots: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  fsSpy.onReadPath = null;
  fsSpy.onWriteFile = null;
  chunkSpy.oneBatchPerCommit = false;
  vi.restoreAllMocks();
  while (tempRoots.length > 0) {
    await rm(tempRoots.pop()!, { recursive: true, force: true });
  }
});

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

const CONNECTION_ID = "conn_hosted_cleanup_1";
const BASE_URL_HASH = hashClinicalFhirBaseUrl("https://synthetic-hosted-ehr.example.test/r4");
const PATIENT_HASH = hashClinicalFhirPatientId("synthetic-hosted-patient");

const DOC_SLICE: ClinicalFhirRetrievalSlice = {
  queryScopeId: "document-references-notes",
  sliceId: "whole",
  resourceType: "DocumentReference",
  coverage: "whole-family",
  queryFingerprint: sha256("epic-fhir-r4:DocumentReference:search:patient:category=clinical-note:_count=100:v1"),
};

function makeDocBundle(): string {
  return JSON.stringify({
    resourceType: "Bundle",
    type: "searchset",
    id: randomUUID(),
    meta: { lastUpdated: "2026-12-01T00:00:00.000Z" },
    link: [{ relation: "self", url: "https://synthetic-hosted-ehr.example.test/r4/DocumentReference" }],
    total: 1,
    entry: [
      {
        fullUrl: "urn:uuid:00000000-0000-4000-8000-000000000001",
        resource: {
          resourceType: "DocumentReference",
          id: "doc-hosted-1",
          status: "current",
          meta: { lastUpdated: "2026-06-01T10:00:00.000Z" },
          date: "2026-06-01T09:00:00.000Z",
          subject: { reference: "Patient/synthetic-hosted-patient" },
          content: [{ attachment: { contentType: "text/html", url: "Binary/doc-hosted-1" } }],
        },
      },
    ],
  });
}

async function seedThreeGenerationVault(vaultRoot: string, extraUnboundRuns = 0) {
  await initializeVault({ vaultRoot, timezone: "UTC", createdAt: "2020-01-01T00:00:00.000Z" });
  const htmlBytes = Buffer.from("<html><body><p>Synthetic clinical note: Heart rate 72 bpm.</p></body></html>");
  const htmlSha = sha256(htmlBytes);
  const relPath = `attachments/${htmlSha}.bin`;

  const importGen = async (runId: string, generation: number, fetchedAt: string, rememberLocator = false, bound = true) => {
    const content = makeDocBundle();
    const att: ClinicalDocumentAttachment = {
      parentPageSha256: sha256(content),
      resourceType: "DocumentReference",
      resourceId: "doc-hosted-1",
      attachmentIndex: 0,
      status: "downloaded",
      relativePath: relPath,
      mediaType: "text/html",
      sha256: htmlSha,
      byteLength: htmlBytes.length,
    };
    const snapshotInput: ClinicalFhirSnapshotImportInput = {
      vaultRoot,
      connectionId: CONNECTION_ID,
      retrievalJobId: `${runId}-batch-0`,
      retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
      ...(bound ? { evidenceRepresentation: "original-json-v1" as const } : {}),
      sourceSystem: "epic-fhir",
      fhirBaseUrlHash: BASE_URL_HASH,
      patientIdHash: PATIENT_HASH,
      fetchedAt,
      generation,
      requestedScopes: ["patient/DocumentReference.read", "offline_access"],
      grantedScopes: ["patient/DocumentReference.read", "offline_access"],
      retrievalSlices: [DOC_SLICE],
      completedRetrievalSlices: [],
      batch: { runId, index: 0 },
      pages: [{ queryScopeId: DOC_SLICE.queryScopeId, sliceId: DOC_SLICE.sliceId, resourceType: "DocumentReference", content }],
      documentAttachments: [att],
      attachments: [{ relativePath: relPath, contentBase64: htmlBytes.toString("base64") }],
      assertCurrent: async () => {},
    };
    return await importClinicalFhirSnapshot(snapshotInput, rememberLocator ? 0 : undefined);
  };

  const gen1 = await importGen("run_hosted_1", 1, "2026-12-01T01:00:00.000Z", false);
  // Gen 2 predates receipt binding, so nothing names its page or attachment.
  const gen2 = await importGen("run_hosted_2", 2, "2026-12-02T01:00:00.000Z", false, false);
  // More unbound earlier copies, each a retirable batch of its own.
  for (let index = 0; index < extraUnboundRuns; index += 1) {
    await importGen(`run_hosted_extra_${index}`, 3 + index, `2026-12-0${3 + index}T01:00:00.000Z`, false, false);
  }
  const gen7 = await importGen("run_hosted_7", 7, "2026-12-07T01:00:00.000Z", true);
  const gen2Directory = path.posix.dirname(gen2.manifestPath);
  return { gen1, gen2, gen7, gen2Attachment: `${gen2Directory}/${relPath}`, gen2RetiredRecord: `${gen2Directory}/retired.json` };
}

describe("hosted runtime clinical raw retirement: restore, faults, dry-run, and backoff", () => {
  it.each(["complete", "blocked"] as const)(
    "restore case (%s job): pre-cleanup snapshot commits terminal enrichment state so a crash after the retirement receipt ack never reads retired raw on cold restore",
    async (terminalStatus) => {
      const seedParent = await createTempDir("murph-p1-seed-");
      const seedVaultRoot = path.join(seedParent, "vault");
      await mkdir(seedVaultRoot, { recursive: true });
      const { gen2, gen2Attachment, gen2RetiredRecord } = await seedThreeGenerationVault(seedVaultRoot);
      await ensureHostedBootstrapMetadataForSystemMailboxTest(seedVaultRoot);

      // Enqueue a pending enrichment job on gen 2 BEFORE taking the initial snapshot!
      const { jobId } = await enqueueClinicalEnrichment({
        vaultRoot: seedVaultRoot,
        manifestPath: gen2.manifestPath,
        manifestSha256: gen2.manifestSha256,
        keptAttachments: gen2.keptDocumentAttachments,
      });
      expect((await readClinicalEnrichmentStatus({ vaultRoot: seedVaultRoot, jobId })).status).toBe("pending");

      // Snapshot #0: the last persisted snapshot BEFORE this invocation still has the job as pending!
      const initialSnapshot = await createVaultSnapshotBundle({ vaultRoot: seedVaultRoot });
      const artifactBytesByHash = new Map<string, Uint8Array>([[initialSnapshot.hash, initialSnapshot.bytes]]);
      const events: string[] = [];
      const checkpointRequests: Parameters<NonNullable<ReturnType<typeof createWorkspacePort>["checkpoint"]>>[0][] = [];

      let latestWorkspace: HostedWorkspaceState = createWorkspaceState({
        version: "1",
        snapshotRef: initialSnapshot.snapshotRef,
      });

      const workParent = await createTempDir("murph-p1-work-");
      const workVaultRoot = path.join(workParent, "vault");
      await mkdir(workVaultRoot, { recursive: true });

      const platform = createPlatform({
        artifactBytesByHash,
        events,
        snapshotFixtureVaultRelativePath: "vault",
        mailboxPort: createMailboxPort({ events, items: [] }),
        workspacePort: createWorkspacePort({
          events,
          checkpointRequests,
          workspace: latestWorkspace,
          checkpointWorkspace(request) {
            latestWorkspace = createWorkspaceState({
              version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
              snapshotRef: request.snapshotRef,
              nextWakeAt: request.nextWakeAt ?? null,
              nextWakeReason: request.nextWakeReason ?? null,
              redactedStatus: request.redactedStatus ?? null,
            });
            return latestWorkspace;
          },
        }),
      });

      let snapshotCallCount = 0;
      let settledPendingJob = false;

      // Run invocation with apply mode; crash right before post-cleanup snapshot (#2)!
      await expect(
        withRealTimeout(
          runHostedWorkspaceRuntimeJobInProcess(
            createWorkspaceRuntimeJobInput({
              request: { attemptId: `p1-restore-${terminalStatus}`, leaseGeneration: "2", workspaceVersion: "1" },
            }),
            {
              vaultRoot: workVaultRoot,
              clinicalDuplicateCleanupMode: "apply",
              async createCheckpointSnapshot() {
                snapshotCallCount += 1;
                events.push(`snapshot:${snapshotCallCount}`);
                if (snapshotCallCount === 2) {
                  throw new Error("Simulated crash after cleanup receipt ack before post-cleanup snapshot");
                }
                const bundle = await createVaultSnapshotBundle({ vaultRoot: workVaultRoot });
                artifactBytesByHash.set(bundle.hash, bundle.bytes);
                return { snapshotRef: bundle.snapshotRef };
              },
              async importItem() {
                return { status: "imported" };
              },
              async runAssistantPhase({ restored }) {
                if (!settledPendingJob) {
                  settledPendingJob = true;
                  // Finish the pending job right before the idle checkpoint!
                  const jobFile = path.join(
                    restored.vaultRoot,
                    ".runtime/operations/clinical-records/enrichment",
                    `${jobId}.json`,
                  );
                  const job = JSON.parse(await readFile(jobFile, "utf8"));
                  job.status = terminalStatus;
                  if (terminalStatus === "blocked") {
                    job.counts.held = 1;
                    job.reason = "Some clinical document records require review.";
                  }
                  await writeFile(jobFile, JSON.stringify(job, null, 2));
                  // Compact enrichment/pending.json
                  await readNextClinicalEnrichment({ vaultRoot: restored.vaultRoot, jobId });
                  return { progressed: true, checkpointReason: "assistant_runtime_commit" as const };
                }
                return { progressed: false, nextWakeAt: null, nextWakeReason: null };
              },
              platform,
            },
          ),
          30_000,
          () => events.join(","),
        ),
      ).rejects.toThrow("Simulated crash after cleanup receipt ack before post-cleanup snapshot");

      // Pre-cleanup snapshot ran (snapshotCallCount >= 1), then canonical delete receipt was acknowledged, then snapshot #2 crashed!
      expect(snapshotCallCount).toBe(2);
      expect(latestWorkspace.snapshotRef).not.toEqual(initialSnapshot.snapshotRef);

      // Cold restore into a brand-new directory from latestWorkspace (pre-cleanup snapshot + acknowledged canonical delete receipt)!
      const coldParent = await createTempDir("murph-p1-cold-");
      const coldVaultRoot = path.join(coldParent, "vault");
      await mkdir(coldVaultRoot, { recursive: true });
      const coldRestored = await restoreHostedWorkspaceRuntimeJobWorkspace({
        platform,
        vaultRoot: coldVaultRoot,
        workspace: latestWorkspace,
      });
      expect(coldRestored.canonicalWriteReceiptCount).toBeGreaterThanOrEqual(1);

      // The crash came after a retirement commit, so the restore holds the snapshot's attempt
      // marker together with the replayed receipt, and the pass backs off.
      await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(coldVaultRoot))).resolves.toBeDefined();

      // Receipt replay on cold restore retired gen 2's copies and recorded them; its manifest stays.
      await expect(stat(path.join(coldVaultRoot, gen2Attachment))).rejects.toThrow();
      await expect(stat(path.join(coldVaultRoot, gen2RetiredRecord))).resolves.toBeDefined();
      await expect(stat(path.join(coldVaultRoot, gen2.manifestPath))).resolves.toBeDefined();

      // Portable test-fixture bundles omit empty scaffold dirs, so assert zero non-scaffold
      // validation issues (no dangling refs, bad manifests, or broken ledgers).
      const validation = await validateVault({ vaultRoot: coldVaultRoot });
      expect(validation.issues.filter((issue) => issue.code !== "VAULT_MISSING_DIRECTORY")).toEqual([]);

      // Terminal enrichment job status survived cold restore, and enrichment NEVER tries to read retired gen 2 raw!
      expect((await readClinicalEnrichmentStatus({ vaultRoot: coldVaultRoot, jobId })).status).toBe(terminalStatus);
      expect(await readNextClinicalEnrichment({ vaultRoot: coldVaultRoot })).toBeNull();
    },
    45_000,
  );

  it("treats injected rollback failure after commit start as fatal: no worker resume, no post-cleanup snapshot, no completion marker, clean-checkpoint marker cleared", async () => {
    const seedParent = await createTempDir("murph-rb-seed-");
    const seedVaultRoot = path.join(seedParent, "vault");
    await mkdir(seedVaultRoot, { recursive: true });
    await seedThreeGenerationVault(seedVaultRoot);
    await ensureHostedBootstrapMetadataForSystemMailboxTest(seedVaultRoot);
    const initialSnapshot = await createVaultSnapshotBundle({ vaultRoot: seedVaultRoot });

    const workParent = await createTempDir("murph-rb-work-");
    const workVaultRoot = path.join(workParent, "vault");
    await mkdir(workVaultRoot, { recursive: true });

    const artifactBytesByHash = new Map<string, Uint8Array>([[initialSnapshot.hash, initialSnapshot.bytes]]);
    const events: string[] = [];
    const checkpointRequests: Parameters<NonNullable<ReturnType<typeof createWorkspacePort>["checkpoint"]>>[0][] = [];
    let latestWorkspace = createWorkspaceState({ version: "1", snapshotRef: initialSnapshot.snapshotRef });
    let snapshotCount = 0;
    let firstPass = true;

    const platform = createPlatform({
      artifactBytesByHash,
      events,
      snapshotFixtureVaultRelativePath: "vault",
      mailboxPort: createMailboxPort({ events, items: [] }),
      workspacePort: createWorkspacePort({
        events,
        checkpointRequests,
        workspace: latestWorkspace,
        checkpointWorkspace(request) {
          latestWorkspace = createWorkspaceState({
            version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
            snapshotRef: request.snapshotRef,
            redactedStatus: request.redactedStatus ?? null,
          });
          return latestWorkspace;
        },
      }),
    });

    const rollbackError = new Error("Injected WriteBatch rollback failure");
    let caughtError: unknown;
    try {
      await runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: { attemptId: "rollback-fatal-test", leaseGeneration: "3", workspaceVersion: "1" },
        }),
        {
          vaultRoot: workVaultRoot,
          clinicalDuplicateCleanupMode: "apply",
          executeClinicalRawRetirement: async (input) => {
            // Seed a clean-checkpoint marker to prove fatal error clears it!
            await writeHostedWorkspaceCleanCheckpointMarkerBestEffort({
              vaultRoot: input.vaultRoot,
              workspace: latestWorkspace,
            });
            input.onCommitStart?.();
            throw rollbackError;
          },
          async createCheckpointSnapshot() {
            snapshotCount += 1;
            events.push(`snapshot:${snapshotCount}`);
            const bundle = await createVaultSnapshotBundle({ vaultRoot: workVaultRoot });
            artifactBytesByHash.set(bundle.hash, bundle.bytes);
            return { snapshotRef: bundle.snapshotRef };
          },
          async importItem() {
            return { status: "imported" };
          },
          async runAssistantPhase() {
            if (firstPass) {
              firstPass = false;
              return { progressed: true, checkpointReason: "assistant_runtime_commit" as const };
            }
            return { progressed: false, nextWakeAt: null, nextWakeReason: null };
          },
          platform,
        },
      );
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(HostedClinicalDuplicateCleanupFatalError);
    expect(isFatalClinicalCleanupError(caughtError)).toBe(true);
    // Only the pre-cleanup snapshot ran; NO post-cleanup snapshot was published!
    expect(snapshotCount).toBe(1);
    // Completion marker was NOT written.
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(workVaultRoot))).rejects.toThrow();
    // Clean-checkpoint marker was cleared.
    const cleanMarkerPath = path.join(path.dirname(path.resolve(workVaultRoot)), ".murph-clean-checkpoint-marker.json");
    await expect(stat(cleanMarkerPath)).rejects.toThrow();

    // The pre-cleanup snapshot carries the attempt marker, so the cold restore after the
    // crash backs off instead of failing the same commit at every idle checkpoint.
    const coldParent = await createTempDir("murph-rb-cold-");
    const coldVaultRoot = path.join(coldParent, "vault");
    await mkdir(coldVaultRoot, { recursive: true });
    await restoreHostedWorkspaceRuntimeJobWorkspace({ platform, vaultRoot: coldVaultRoot, workspace: latestWorkspace });
    await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(coldVaultRoot))).resolves.toBeDefined();
    expect(await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot: coldVaultRoot,
      userId: "member_synthetic_rb",
      mode: "apply",
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    })).toEqual({ status: "skipped", reason: "attempt_backoff" });
  }, 30_000);

  it("retries a final snapshot that a wake interrupts, so the durable workspace drops the attempt marker", async () => {
    const seedParent = await createTempDir("murph-wake-final-seed-");
    const seedVaultRoot = path.join(seedParent, "vault");
    await mkdir(seedVaultRoot, { recursive: true });
    const { gen2Attachment } = await seedThreeGenerationVault(seedVaultRoot);
    await ensureHostedBootstrapMetadataForSystemMailboxTest(seedVaultRoot);
    const initialSnapshot = await createVaultSnapshotBundle({ vaultRoot: seedVaultRoot });

    const workParent = await createTempDir("murph-wake-final-work-");
    const workVaultRoot = path.join(workParent, "vault");
    await mkdir(workVaultRoot, { recursive: true });

    const artifactBytesByHash = new Map<string, Uint8Array>([[initialSnapshot.hash, initialSnapshot.bytes]]);
    const events: string[] = [];
    const checkpointRequests: Parameters<NonNullable<ReturnType<typeof createWorkspacePort>["checkpoint"]>>[0][] = [];
    let latestWorkspace = createWorkspaceState({ version: "1", snapshotRef: initialSnapshot.snapshotRef });
    const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
    let snapshotCount = 0;
    let finalSnapshotInterrupted = false;
    let firstPass = true;

    const platform = createPlatform({
      artifactBytesByHash,
      events,
      snapshotFixtureVaultRelativePath: "vault",
      mailboxPort: createMailboxPort({ events, items: [] }),
      workspacePort: createWorkspacePort({
        events,
        checkpointRequests,
        workspace: latestWorkspace,
        checkpointWorkspace(request) {
          latestWorkspace = createWorkspaceState({
            version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
            snapshotRef: request.snapshotRef,
            redactedStatus: request.redactedStatus ?? null,
          });
          return latestWorkspace;
        },
      }),
    });

    await withRealTimeout(
      runHostedWorkspaceRuntimeJobInProcess(
        createWorkspaceRuntimeJobInput({
          request: { attemptId: "wake-final-snapshot-test", leaseGeneration: "4", workspaceVersion: "1" },
        }),
        {
          vaultRoot: workVaultRoot,
          clinicalDuplicateCleanupMode: "apply",
          runtimeWakeSignal,
          async createCheckpointSnapshot(_input, context) {
            snapshotCount += 1;
            events.push(`snapshot:${snapshotCount}`);
            if (snapshotCount === 2) {
              // A wake with no conversation input interrupts the snapshot after the pass.
              runtimeWakeSignal.notify({ requestedProcessingMode: "default" });
              await setImmediate();
              finalSnapshotInterrupted = context?.signal?.aborted === true;
              context?.signal?.throwIfAborted();
            }
            const bundle = await createVaultSnapshotBundle({ vaultRoot: workVaultRoot });
            artifactBytesByHash.set(bundle.hash, bundle.bytes);
            return { snapshotRef: bundle.snapshotRef };
          },
          async importItem() {
            return { status: "imported" };
          },
          async runAssistantPhase() {
            if (firstPass) {
              firstPass = false;
              return { progressed: true, checkpointReason: "assistant_runtime_commit" as const };
            }
            return { progressed: false, nextWakeAt: null, nextWakeReason: null };
          },
          platform,
        },
      ),
      30_000,
      () => events.join(","),
    );

    expect(finalSnapshotInterrupted).toBe(true);
    expect(snapshotCount).toBeGreaterThanOrEqual(3);
    const coldParent = await createTempDir("murph-wake-final-cold-");
    const coldVaultRoot = path.join(coldParent, "vault");
    await mkdir(coldVaultRoot, { recursive: true });
    await restoreHostedWorkspaceRuntimeJobWorkspace({ platform, vaultRoot: coldVaultRoot, workspace: latestWorkspace });
    await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(coldVaultRoot))).rejects.toThrow();
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(coldVaultRoot))).resolves.toBeDefined();
    await expect(stat(path.join(coldVaultRoot, gen2Attachment))).rejects.toThrow();
  }, 30_000);

  it("handles pre-commit cancellation as non-fatal and post-commit cancellation/outcome-unknown as fatal", async () => {
    const vaultRoot = await createTempDir("murph-cancel-");
    await seedThreeGenerationVault(vaultRoot);

    // 0. A failed pre-cleanup snapshot rethrows and leaves no local attempt marker, so the
    //    next idle checkpoint is not backed off by a pass that never started.
    await expect(
      runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
        vaultRoot,
        userId: "member_synthetic_1",
        mode: "apply",
        idleCheckpointTrigger: "idle_window",
        runtimeOwnerHandoffRequested: false,
        canonicalWriteReceiptRecoveryFailed: false,
        publishPreCleanupSnapshot: async () => {
          await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot))).resolves.toBeDefined();
          throw new Error("pre-cleanup snapshot failed");
        },
        persistCanonicalCleanupRun: async (write) => await write(),
      }),
    ).rejects.toThrow("pre-cleanup snapshot failed");
    await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot))).rejects.toThrow();

    // 1. Pre-commit abort (before onCommitStart): propagates raw abort error, NOT fatal!
    const preAbort = new AbortController();
    let fatalCalled = false;
    await expect(
      runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
        vaultRoot,
        userId: "member_synthetic_1",
        mode: "apply",
        idleCheckpointTrigger: "idle_window",
        runtimeOwnerHandoffRequested: false,
        canonicalWriteReceiptRecoveryFailed: false,
        signal: preAbort.signal,
        publishPreCleanupSnapshot: async () => {
          preAbort.abort(new Error("pre-commit abort"));
        },
        persistCanonicalCleanupRun: async (write) => await write(),
        onFatalBeforeThrow: async () => {
          fatalCalled = true;
        },
      }),
    ).rejects.toThrow("pre-commit abort");
    expect(fatalCalled).toBe(false);
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))).rejects.toThrow();
    await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot))).rejects.toThrow();

    // 2. Abort during commit (after onCommitStart): FATAL!
    const commitAbort = new AbortController();
    fatalCalled = false;
    await expect(
      runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
        vaultRoot,
        userId: "member_synthetic_1",
        mode: "apply",
        idleCheckpointTrigger: "idle_window",
        runtimeOwnerHandoffRequested: false,
        canonicalWriteReceiptRecoveryFailed: false,
        signal: commitAbort.signal,
        publishPreCleanupSnapshot: async () => {},
        persistCanonicalCleanupRun: async (write) => await write(),
        executeRetirement: async (input) => {
          input.onCommitStart?.();
          commitAbort.abort(new Error("aborted during commit"));
          throw commitAbort.signal.reason;
        },
        onFatalBeforeThrow: async () => {
          fatalCalled = true;
        },
      }),
    ).rejects.toBeInstanceOf(HostedClinicalDuplicateCleanupFatalError);
    expect(fatalCalled).toBe(true);

    // 3. HostedCanonicalWriteOutcomeUnknownError after onCommitStart is preserved directly (still fatal)!
    fatalCalled = false;
    const unknownErr = new HostedCanonicalWriteOutcomeUnknownError({
      cause: new Error("Outcome unknown after persist"),
    });
    await expect(
      runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
        vaultRoot,
        userId: "member_synthetic_1",
        mode: "apply",
        idleCheckpointTrigger: "idle_window",
        runtimeOwnerHandoffRequested: false,
        canonicalWriteReceiptRecoveryFailed: false,
        publishPreCleanupSnapshot: async () => {},
        persistCanonicalCleanupRun: async (write) => await write(),
        executeRetirement: async (input) => {
          input.onCommitStart?.();
          throw unknownErr;
        },
        onFatalBeforeThrow: async () => {
          fatalCalled = true;
        },
      }),
    ).rejects.toBe(unknownErr);
    expect(fatalCalled).toBe(true);
    expect(isFatalClinicalCleanupError(unknownErr)).toBe(true);
  });

  it("stays fatal when releasing the cleanup locks fails after a destructive commit started", async () => {
    const vaultRoot = await createTempDir("murph-lock-release-");
    await seedThreeGenerationVault(vaultRoot);
    const locksDir = path.join(vaultRoot, ".runtime/locks");
    let fatalCalls = 0;
    try {
      await expect(
        runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
          vaultRoot,
          userId: "member_synthetic_lock_release",
          mode: "apply",
          idleCheckpointTrigger: "idle_window",
          runtimeOwnerHandoffRequested: false,
          canonicalWriteReceiptRecoveryFailed: false,
          publishPreCleanupSnapshot: async () => {},
          persistCanonicalCleanupRun: async (write) => await write(),
          onFatalBeforeThrow: async () => {
            fatalCalls += 1;
          },
          executeRetirement: async (input) => {
            input.onCommitStart?.();
            // The next lock release (a directory rename) fails with EACCES.
            await chmod(locksDir, 0o555);
            throw new Error("synthetic fault after commit start");
          },
        }),
      ).rejects.toBeInstanceOf(HostedClinicalDuplicateCleanupFatalError);
    } finally {
      await chmod(locksDir, 0o755);
    }
    expect(fatalCalls).toBe(1);
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))).rejects.toThrow();
    await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot))).rejects.toThrow();
  });

  it("replays a committed retirement receipt onto a pre-commit vault, which then validates", async () => {
    const vaultRoot = await createTempDir("murph-replay-live-");
    const { gen2, gen2Attachment, gen2RetiredRecord } = await seedThreeGenerationVault(vaultRoot);

    const preCommitCopy = await createTempDir("murph-replay-restore-");
    await cp(vaultRoot, preCommitCopy, { recursive: true });
    const classification = await classifyClinicalRawRetirement({ vaultRoot });
    const gen2Batch = classification.retirableBatches.find((batch) => batch.directory === path.posix.dirname(gen2.manifestPath))!;
    expect(gen2Batch.files.map((file) => file.relativePath)).toContain(gen2Attachment);

    let capturedReceipt: HostedCanonicalWriteReceipt | null = null;
    const payloadsBySha = new Map<string, Buffer>();
    await withHostedCanonicalWritePort(
      {
        async persistCanonicalWrite(writeInput) {
          capturedReceipt = writeInput.receipt;
          for (const payload of writeInput.payloads) {
            payloadsBySha.set(payload.sha256, Buffer.from(payload.bytes));
          }
        },
      },
      async () => {
        const res = await retireClinicalRawBatches({ vaultRoot, batches: [gen2Batch], retiredAt: "2026-12-08T00:00:00.000Z" });
        expect(res.retiredFileCount).toBe(gen2Batch.files.length);
      },
    );
    expect(capturedReceipt).not.toBeNull();

    // Replay the captured receipt onto the pre-commit vault copy (simulating crash before post-cleanup snapshot)
    await applyHostedCanonicalWriteReceipt({
      vaultRoot: preCommitCopy,
      receipt: capturedReceipt!,
      readPayload: async (ref) => payloadsBySha.get(ref.sha256) ?? null,
    });

    await expect(stat(path.join(preCommitCopy, gen2Attachment))).rejects.toThrow();
    await expect(stat(path.join(preCommitCopy, gen2RetiredRecord))).resolves.toBeDefined();
    expect((await validateVault({ vaultRoot: preCommitCopy })).issues).toEqual([]);
  });

  it("dry-run writes only its own marker, never mutates raw, and emits one aggregate log", async () => {
    expect(HOSTED_CLINICAL_DUPLICATE_CLEANUP_MODE).toBe("apply");
    const vaultRoot = await createTempDir("murph-dry-run-");
    const { gen2Attachment } = await seedThreeGenerationVault(vaultRoot);
    const dryRunMarkerPath = path.join(
      resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot,
      CLINICAL_DUPLICATE_CLEANUP_DRY_RUN_MARKER_FILENAME,
    );

    const previousStdioLogs = process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS;
    process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS = "1";
    const loggedLines: string[] = [];
    vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      loggedLines.push(args.map(String).join(" "));
    });

    let preSnapshotCalled = false;
    let outcome;
    try {
      outcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
        vaultRoot,
        userId: "member_synthetic_dry",
        mode: "dry-run",
        idleCheckpointTrigger: "idle_window",
        runtimeOwnerHandoffRequested: false,
        canonicalWriteReceiptRecoveryFailed: false,
        publishPreCleanupSnapshot: async () => {
          preSnapshotCalled = true;
        },
        persistCanonicalCleanupRun: async (write) => await write(),
      });
    } finally {
      if (previousStdioLogs === undefined) delete process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS;
      else process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS = previousStdioLogs;
    }

    expect(outcome.status).toBe("dry_run");
    if (outcome.status !== "dry_run") throw new Error("Expected a dry run.");
    expect(outcome.classification.retirableFileCount).toBeGreaterThanOrEqual(2);
    expect(preSnapshotCalled).toBe(false);
    // Gen 2 files remain untouched; only the dry-run marker is written, never the completion marker.
    await expect(stat(path.join(vaultRoot, gen2Attachment))).resolves.toBeDefined();
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))).rejects.toThrow();
    await expect(stat(dryRunMarkerPath)).resolves.toBeDefined();

    const parsedLog = loggedLines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.message === "Hosted clinical raw retirement dry-run completed.");
    expect(parsedLog).toBeDefined();
    expect(parsedLog?.details).toMatchObject({
      clinicalDuplicateCleanupMode: "dry-run",
      clinicalDuplicateCleanupUnreadablePins: false,
      clinicalDuplicateCleanupRetirableBatches: outcome.classification.retirableBatches.length,
      clinicalDuplicateCleanupRetirableFiles: outcome.classification.retirableFileCount,
    });

    // Dry-run logs once per vault; apply still runs afterwards.
    const boundary = {
      vaultRoot, userId: "member_synthetic_dry", mode: "dry-run" as const, idleCheckpointTrigger: "idle_window" as const,
      runtimeOwnerHandoffRequested: false, canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {}, persistCanonicalCleanupRun: async <T>(write: () => Promise<T>) => await write(),
    };
    expect(await runHostedClinicalDuplicateCleanupAtQuiescentBoundary(boundary))
      .toEqual({ status: "skipped", reason: "already_completed" });
    const applied = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({ ...boundary, mode: "apply" });
    expect(applied).toMatchObject({ status: "applied", completed: true, retiredCommits: 1 });
    await expect(stat(dryRunMarkerPath)).rejects.toThrow();
  });

  it("backs off without completing when pin state turns unreadable before the locked recheck", async () => {
    const vaultRoot = await createTempDir("murph-recheck-unreadable-");
    const { gen2Attachment } = await seedThreeGenerationVault(vaultRoot);
    const pendingPath = path.join(resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot, "enrichment/pending.json");
    const t0 = Date.parse("2026-12-08T00:00:00.000Z");

    const outcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_recheck",
      mode: "apply",
      now: () => t0,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      // Classification read the pins; an index entry without its job file appears before the recheck.
      publishPreCleanupSnapshot: async () => {
        await mkdir(path.dirname(pendingPath), { recursive: true });
        await writeFile(pendingPath, JSON.stringify({ pending: [sha256("missing-job")] }));
      },
      persistCanonicalCleanupRun: async (write) => await write(),
    });

    expect(outcome).toEqual({
      status: "failed_non_fatal",
      preCleanupSnapshotPublished: true,
      retiredCommits: 0,
      errorName: "ClinicalRawRetirementPinsUnreadableError",
      errorCode: null,
    });
    await expect(stat(path.join(vaultRoot, gen2Attachment))).resolves.toBeDefined();
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))).rejects.toThrow();
    expect(JSON.parse(await readFile(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot), "utf8")))
      .toMatchObject({ attemptedAt: new Date(t0).toISOString() });
  });

  it("backs off for 20 h when pin state is unreadable, then completes, clears stale markers, and skips afterwards", async () => {
    const vaultRoot = await createTempDir("murph-defer-complete-");
    const { gen2Attachment } = await seedThreeGenerationVault(vaultRoot);
    const clinicalRuntimeRoot = resolveRuntimePaths(vaultRoot).clinicalRecordsRuntimeRoot;
    const t0 = Date.parse("2026-12-07T00:00:00.000Z");
    for (const filename of LEGACY_CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAMES) {
      await writeFile(path.join(clinicalRuntimeRoot, filename), "{}");
    }

    // 1. An enrichment index entry without its job file leaves a pinned root unknown.
    const pendingPath = path.join(clinicalRuntimeRoot, "enrichment/pending.json");
    await mkdir(path.dirname(pendingPath), { recursive: true });
    await writeFile(pendingPath, JSON.stringify({ pending: [sha256("missing-job")] }));

    const deferredOutcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_defer",
      mode: "apply",
      now: () => t0,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(deferredOutcome).toMatchObject({
      status: "applied",
      completed: false,
      attemptMarkerWritten: true,
      retiredCommits: 0,
    });
    await expect(stat(path.join(vaultRoot, gen2Attachment))).resolves.toBeDefined();
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))).rejects.toThrow();
    const attemptMarker = JSON.parse(await readFile(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot), "utf8"));
    expect(attemptMarker).toEqual({
      schema: HOSTED_CLINICAL_DUPLICATE_CLEANUP_ATTEMPT_MARKER_SCHEMA,
      attemptedAt: new Date(t0).toISOString(),
    });
    await rm(pendingPath);

    // 2. A pass within 20 h is skipped by the attempt backoff, even once the state is readable.
    const backedOffOutcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_defer",
      mode: "apply",
      now: () => t0 + 19 * 60 * 60 * 1000,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(backedOffOutcome).toEqual({ status: "skipped", reason: "attempt_backoff" });
    await expect(stat(path.join(vaultRoot, gen2Attachment))).resolves.toBeDefined();

    // 3. A pass after 20 h retires gen 2, writes the completion marker, and clears the attempt and legacy markers.
    const completedOutcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_defer",
      mode: "apply",
      now: () => t0 + HOSTED_CLINICAL_DUPLICATE_CLEANUP_RETRY_BACKOFF_MS + 1,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(completedOutcome).toMatchObject({ status: "applied", completed: true, retiredCommits: 1 });
    await expect(stat(path.join(vaultRoot, gen2Attachment))).rejects.toThrow();
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))).resolves.toBeDefined();
    await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot))).rejects.toThrow();
    for (const filename of LEGACY_CLINICAL_DUPLICATE_CLEANUP_MARKER_FILENAMES) {
      await expect(stat(path.join(clinicalRuntimeRoot, filename))).rejects.toThrow();
    }

    // 4. Subsequent pass hits O(1) already_completed skip
    const skippedOutcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_defer",
      mode: "apply",
      now: () => t0 + HOSTED_CLINICAL_DUPLICATE_CLEANUP_RETRY_BACKOFF_MS + 10_000,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(skippedOutcome).toEqual({ status: "skipped", reason: "already_completed" });
  });

  it("runs again over an earlier pass's marker, after a sync stores a batch, and a week after completing", async () => {
    const vaultRoot = await createTempDir("murph-standing-");
    const { gen2, gen2Attachment } = await seedThreeGenerationVault(vaultRoot);
    const t0 = Date.parse("2026-12-09T12:00:00.000Z");
    const pass = (nowMs: number) => runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_standing",
      mode: "apply",
      now: () => nowMs,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    // Markers from earlier rules cover nothing now, even one from this week over the same batches.
    const markerPath = resolveClinicalDuplicateCleanupMarkerPath(vaultRoot);
    await mkdir(path.dirname(markerPath), { recursive: true });
    await writeFile(markerPath, JSON.stringify({ schema: "murph.clinical-raw-retirement-pass.v1", cutoffIso: "2026-12-06T03:36:00.000Z" }));
    expect(await pass(t0)).toMatchObject({ status: "applied", completed: true, retiredCommits: 1 });
    await writeFile(markerPath, JSON.stringify({
      schema: "murph.clinical-raw-retirement-pass.v6",
      batchSetSha256: await readClinicalRawBatchSetSha256(vaultRoot),
      completedAt: new Date(t0).toISOString(),
    }));
    expect(await pass(t0 + 500)).toMatchObject({ status: "applied", completed: true });
    await expect(stat(path.join(vaultRoot, gen2Attachment))).rejects.toThrow();
    expect(await pass(t0 + 1_000)).toEqual({ status: "skipped", reason: "already_completed" });

    // A sync that stores a batch reopens the pass once the batch's manifest has landed.
    const batchDirectory = path.join(vaultRoot, path.posix.dirname(path.posix.dirname(gen2.manifestPath)), "run_hosted_8-batch-0");
    await mkdir(batchDirectory);
    expect(await pass(t0 + 2_000)).toEqual({ status: "skipped", reason: "already_completed" });
    await writeFile(path.join(batchDirectory, "manifest.json"), "{}");
    expect(await pass(t0 + 3_000)).toMatchObject({ status: "applied", completed: true });
    expect(await pass(t0 + 4_000)).toEqual({ status: "skipped", reason: "already_completed" });

    // A week on, it runs again with no new batch, for pins released since.
    expect(await pass(t0 + 3_000 + HOSTED_CLINICAL_DUPLICATE_CLEANUP_REFRESH_MS)).toMatchObject({ status: "applied", completed: true });
  });

  it("commits batch by batch, stops at its deadline after the first commit without a marker, and finishes on later passes", async () => {
    chunkSpy.oneBatchPerCommit = true;
    const boundary = (vaultRoot: string, deadlineMs?: number) => ({
      vaultRoot,
      userId: "member_synthetic_chunks",
      mode: "apply" as const,
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async <T>(write: () => Promise<T>) => await write(),
    });

    // Without a deadline, one pass makes one commit per batch and completes.
    const wholeRoot = await createTempDir("murph-chunks-whole-");
    await seedThreeGenerationVault(wholeRoot, 2);
    const whole = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary(boundary(wholeRoot));
    if (whole.status !== "applied") throw new Error("Expected an applied pass.");
    const batchCount = whole.classification.retirableBatches.length;
    expect(batchCount).toBeGreaterThanOrEqual(3);
    expect(whole).toMatchObject({ completed: true, stoppedEarly: false, retiredCommits: batchCount });
    expect(whole.retiredFiles).toBe(whole.classification.retirableFileCount);
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(wholeRoot))).resolves.toBeDefined();

    // A spent deadline still allows the first commit, then stops with no marker before
    // subsequent commits or runtime pruning, so later idle checkpoints finish cleanly.
    const timedRoot = await createTempDir("murph-chunks-deadline-");
    await seedThreeGenerationVault(timedRoot, 2);
    const passes = [];
    for (let pass = 0; pass <= batchCount; pass += 1) {
      passes.push(await runHostedClinicalDuplicateCleanupAtQuiescentBoundary(boundary(timedRoot, 0)));
      if (pass < batchCount) {
        await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(timedRoot))).rejects.toThrow();
        await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(timedRoot))).rejects.toThrow();
      }
    }
    expect(passes.map((outcome) => outcome.status === "applied"
      ? { retiredCommits: outcome.retiredCommits, stoppedEarly: outcome.stoppedEarly, completed: outcome.completed }
      : outcome.status)).toEqual([
      ...Array.from({ length: batchCount }, () => ({ retiredCommits: 1, stoppedEarly: true, completed: false })),
      { retiredCommits: 0, stoppedEarly: false, completed: true },
    ]);
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(timedRoot))).resolves.toBeDefined();
    const validation = await validateVault({ vaultRoot: timedRoot });
    expect(validation.issues).toEqual([]);
  });

  it("yields mid-keeper-index without writing any marker, and completes on a later pass", async () => {
    const vaultRoot = await createTempDir("murph-abort-keeper-");
    const { gen2Attachment } = await seedThreeGenerationVault(vaultRoot);
    const isKeeperPage = (filePath: string) =>
      (filePath.includes("/run_hosted_1-batch-") || filePath.includes("/run_hosted_7-batch-"))
      && /\/page-\d+\.json$/u.test(filePath);
    const baseInput = {
      vaultRoot,
      userId: "member_synthetic_abort",
      mode: "apply" as const,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      persistCanonicalCleanupRun: async <T>(write: () => Promise<T>) => await write(),
    };

    // A runtime abort keeps its existing checkpoint semantics: it propagates.
    const abortController = new AbortController();
    const abortReason = new Error("runtime aborted mid-keeper-index");
    fsSpy.onReadPath = (filePath) => {
      if (isKeeperPage(filePath)) abortController.abort(abortReason);
    };
    await expect(
      runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
        ...baseInput,
        signal: abortController.signal,
        publishPreCleanupSnapshot: async () => {},
      }),
    ).rejects.toBe(abortReason);

    // An incoming message (cooperative yield) is a quiet skip.
    let yieldRequested = false;
    let keeperPageReads = 0;
    fsSpy.onReadPath = (filePath) => {
      if (isKeeperPage(filePath)) {
        keeperPageReads += 1;
        yieldRequested = true;
      }
    };

    let preSnapshotCalled = false;
    const yieldedOutcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      ...baseInput,
      shouldYield: () => yieldRequested,
      publishPreCleanupSnapshot: async () => {
        preSnapshotCalled = true;
      },
    });
    expect(yieldedOutcome).toEqual({ status: "yielded" });
    expect(keeperPageReads).toBe(1);
    expect(preSnapshotCalled).toBe(false);

    // Neither completion nor attempt marker was written; gen 2 remains intact.
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))).rejects.toThrow();
    await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot))).rejects.toThrow();
    await expect(stat(path.join(vaultRoot, gen2Attachment))).resolves.toBeDefined();

    // A later pass without abort completes and writes the completion marker.
    fsSpy.onReadPath = null;
    const completed = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_abort",
      mode: "apply",
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(completed).toMatchObject({ status: "applied", completed: true, retiredCommits: 1 });
    await expect(stat(path.join(vaultRoot, gen2Attachment))).rejects.toThrow();
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))).resolves.toBeDefined();
  });

  it("never re-reads kept pages during apply's locked recheck and commit", async () => {
    const vaultRoot = await createTempDir("murph-o-run-recheck-");
    await initializeVault({ vaultRoot, timezone: "UTC", createdAt: "2020-01-01T00:00:00.000Z" });
    const htmlBytes = Buffer.from("<html><body><p>Synthetic clinical note: Heart rate 72 bpm.</p></body></html>");
    const htmlSha = sha256(htmlBytes);
    const relPath = `attachments/${htmlSha}.bin`;
    const importGen = async (runId: string, generation: number, fetchedAt: string, rememberLocator = false) => {
      const content = makeDocBundle();
      const att: ClinicalDocumentAttachment = {
        parentPageSha256: sha256(content),
        resourceType: "DocumentReference",
        resourceId: "doc-hosted-1",
        attachmentIndex: 0,
        status: "downloaded",
        relativePath: relPath,
        mediaType: "text/html",
        sha256: htmlSha,
        byteLength: htmlBytes.length,
      };
      return await importClinicalFhirSnapshot(
        {
          vaultRoot,
          connectionId: CONNECTION_ID,
          retrievalJobId: `${runId}-batch-0`,
          retrievalProtocol: CLINICAL_RECEIPT_PROTOCOL,
          evidenceRepresentation: "original-json-v1",
          sourceSystem: "epic-fhir",
          fhirBaseUrlHash: BASE_URL_HASH,
          patientIdHash: PATIENT_HASH,
          fetchedAt,
          generation,
          requestedScopes: ["patient/DocumentReference.read", "offline_access"],
          grantedScopes: ["patient/DocumentReference.read", "offline_access"],
          retrievalSlices: [DOC_SLICE],
          completedRetrievalSlices: [],
          batch: { runId, index: 0 },
          pages: [{ queryScopeId: DOC_SLICE.queryScopeId, sliceId: DOC_SLICE.sliceId, resourceType: "DocumentReference", content }],
          documentAttachments: [att],
          attachments: [{ relativePath: relPath, contentBase64: htmlBytes.toString("base64") }],
          assertCurrent: async () => {},
        },
        rememberLocator ? 0 : undefined,
      );
    };

    await importGen("run_hosted_1", 1, "2026-12-01T01:00:00.000Z", false);
    await importGen("run_hosted_2", 2, "2026-12-02T01:00:00.000Z", false);
    await importGen("run_hosted_3", 3, "2026-12-03T01:00:00.000Z", false);
    await importGen("run_hosted_7", 7, "2026-12-07T01:00:00.000Z", true);
    // Kept files: gen 1's event-named page and everything gen 7 holds.

    let inPerRunApplyPhase = false;
    const keeperReadsDuringClassification: string[] = [];
    const keeperReadsDuringPerRunRecheck: string[] = [];
    fsSpy.onReadPath = (filePath) => {
      if (
        (filePath.includes("/run_hosted_1-batch-") && /\/page-\d+\.json$/u.test(filePath))
        || (filePath.includes("/run_hosted_7-batch-") && (/\/page-\d+\.json$/u.test(filePath) || filePath.includes("/attachments/")))
      ) {
        if (inPerRunApplyPhase) keeperReadsDuringPerRunRecheck.push(filePath);
        else keeperReadsDuringClassification.push(filePath);
      }
    };

    const outcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_recheck",
      mode: "apply",
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {
        inPerRunApplyPhase = true;
      },
      persistCanonicalCleanupRun: async (write) => await write(),
    });

    expect(outcome).toMatchObject({ status: "applied", completed: true, retiredCommits: 1 });
    if (outcome.status !== "applied") throw new Error("Expected an applied pass.");
    expect(outcome.retiredFiles).toBeGreaterThanOrEqual(2);
    expect(keeperReadsDuringClassification.length).toBeGreaterThan(0);
    expect(keeperReadsDuringPerRunRecheck).toEqual([]);
  });

  it("treats a thrown non-abort error before commit as non-fatal: publishes snapshot, writes attempt marker, logs name/code only, and leaves no worker paused", async () => {
    const seedParent = await createTempDir("murph-nonfatal-seed-");
    const seedVaultRoot = path.join(seedParent, "vault");
    await mkdir(seedVaultRoot, { recursive: true });
    await seedThreeGenerationVault(seedVaultRoot);
    await ensureHostedBootstrapMetadataForSystemMailboxTest(seedVaultRoot);
    const initialSnapshot = await createVaultSnapshotBundle({ vaultRoot: seedVaultRoot });

    const workParent = await createTempDir("murph-nonfatal-work-");
    const workVaultRoot = path.join(workParent, "vault");
    await mkdir(workVaultRoot, { recursive: true });

    const artifactBytesByHash = new Map<string, Uint8Array>([[initialSnapshot.hash, initialSnapshot.bytes]]);
    const events: string[] = [];
    const checkpointRequests: Parameters<NonNullable<ReturnType<typeof createWorkspacePort>["checkpoint"]>>[0][] = [];
    let latestWorkspace = createWorkspaceState({ version: "1", snapshotRef: initialSnapshot.snapshotRef });
    let snapshotCount = 0;
    let assistantPassCount = 0;
    let executorCalls = 0;
    let triggeredPostCheckpointWake = false;

    const platform = createPlatform({
      artifactBytesByHash,
      events,
      snapshotFixtureVaultRelativePath: "vault",
      mailboxPort: createMailboxPort({ events, items: [] }),
      workspacePort: createWorkspacePort({
        events,
        checkpointRequests,
        workspace: latestWorkspace,
        checkpointWorkspace(request) {
          latestWorkspace = createWorkspaceState({
            version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
            snapshotRef: request.snapshotRef,
            redactedStatus: request.redactedStatus ?? null,
          });
          return latestWorkspace;
        },
      }),
    });

    // Inject a conversationInputAhead=true signal on the post-error checkpoint so the runtime
    // runs a follow-up foreground pass -> second idle checkpoint, proving workers are not left paused
    // and the attempt backoff marker skips cleanup on the next checkpoint!
    const workspacePort = platform.workspacePort!;
    const origCheckpoint = workspacePort.checkpoint!.bind(workspacePort);
    workspacePort.checkpoint = async (request) => {
      const response = await origCheckpoint(request);
      if (snapshotCount === 2 && !triggeredPostCheckpointWake) {
        triggeredPostCheckpointWake = true;
        return { ...response, conversationInputAhead: true };
      }
      return response;
    };

    const previousStdioLogs = process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS;
    process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS = "1";
    const warnLines: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnLines.push(args.map(String).join(" "));
    });

    try {
      const jobResult = await withRealTimeout(
        runHostedWorkspaceRuntimeJobInProcess(
          createWorkspaceRuntimeJobInput({
            request: { attemptId: "nonfatal-precommit-test", leaseGeneration: "4", workspaceVersion: "1" },
          }),
          {
            vaultRoot: workVaultRoot,
            clinicalDuplicateCleanupMode: "apply",
            executeClinicalRawRetirement: async () => {
              executorCalls += 1;
              throw Object.assign(new Error("Synthetic error at /vault/raw/secret-path.json"), { code: "EACCES" });
            },
            async createCheckpointSnapshot() {
              snapshotCount += 1;
              events.push(`snapshot:${snapshotCount}`);
              const bundle = await createVaultSnapshotBundle({ vaultRoot: workVaultRoot });
              artifactBytesByHash.set(bundle.hash, bundle.bytes);
              return { snapshotRef: bundle.snapshotRef };
            },
            async importItem() {
              return { status: "imported" };
            },
            async runAssistantPhase() {
              assistantPassCount += 1;
              if (assistantPassCount === 1 || triggeredPostCheckpointWake && assistantPassCount === 3) {
                return { progressed: true, checkpointReason: "assistant_runtime_commit" as const };
              }
              return { progressed: false, nextWakeAt: null, nextWakeReason: null };
            },
            platform,
          },
        ),
        30_000,
        () => events.join(","),
      );
      expect(jobResult).toBeDefined();
    } finally {
      if (previousStdioLogs === undefined) delete process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS;
      else process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS = previousStdioLogs;
    }

    // Executor was called once on checkpoint #1, failed non-fatally, wrote attempt marker, published snapshot #2,
    // continued cleanly into the follow-up wake pass, and backoff skipped cleanup on checkpoint #3!
    expect(executorCalls).toBe(1);
    expect(snapshotCount).toBeGreaterThanOrEqual(2);
    await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(workVaultRoot))).resolves.toBeDefined();
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(workVaultRoot))).rejects.toThrow();

    // Verify cold restore from published snapshot contains the attempt marker!
    const restoredParent = await createTempDir("murph-nonfatal-restore-");
    const restoredVault = path.join(restoredParent, "vault");
    await mkdir(restoredVault, { recursive: true });
    await restoreHostedWorkspaceRuntimeJobWorkspace({
      platform,
      vaultRoot: restoredVault,
      workspace: latestWorkspace,
    });
    await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(restoredVault))).resolves.toBeDefined();

    // Verify aggregate warn log has ONLY error name & code — never the path or raw message.
    const parsedWarn = warnLines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.message === "Hosted clinical raw retirement failed before commit; backing off.");
    expect(parsedWarn).toBeDefined();
    expect(parsedWarn?.details).toMatchObject({
      clinicalDuplicateCleanupMode: "apply",
      clinicalDuplicateCleanupErrorName: "Error",
      clinicalDuplicateCleanupErrorCode: "EACCES",
      clinicalDuplicateCleanupRetiredCommits: 0,
    });
    expect(JSON.stringify(parsedWarn)).not.toContain("/vault/raw/secret-path.json");
    expect(JSON.stringify(parsedWarn)).not.toContain("Synthetic error");
  }, 30_000);

  it("treats a WriteBatch staging error before onCommitStart as non-fatal and writes the attempt marker", async () => {
    const vaultRoot = await createTempDir("murph-staging-nonfatal-");
    const { gen2Attachment } = await seedThreeGenerationVault(vaultRoot);

    let stagingFailed = false;
    fsSpy.onWriteFile = (filePath) => {
      if (
        !stagingFailed
        && filePath.includes(`${path.sep}.runtime${path.sep}operations${path.sep}`)
        && !filePath.includes(`${path.sep}clinical-records${path.sep}`)
      ) {
        stagingFailed = true;
        throw Object.assign(new Error("ENOSPC /secret/staging/batch.json"), { code: "ENOSPC" });
      }
    };

    const previousStdioLogs = process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS;
    process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS = "1";
    const warnLines: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnLines.push(args.map(String).join(" "));
    });

    let fatalCalled = false;
    let commitStartCalled = false;
    let outcome;
    try {
      outcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
        vaultRoot,
        userId: "member_synthetic_stage",
        mode: "apply",
        idleCheckpointTrigger: "idle_window",
        runtimeOwnerHandoffRequested: false,
        canonicalWriteReceiptRecoveryFailed: false,
        publishPreCleanupSnapshot: async () => {},
        persistCanonicalCleanupRun: async (write) => await write(),
        executeRetirement: (retireInput) =>
          retireClinicalRawBatches({
            ...retireInput,
            onCommitStart: () => {
              commitStartCalled = true;
              retireInput.onCommitStart?.();
            },
          }),
        onFatalBeforeThrow: async () => {
          fatalCalled = true;
        },
      });
    } finally {
      fsSpy.onWriteFile = null;
      if (previousStdioLogs === undefined) delete process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS;
      else process.env.MURPH_HOSTED_EXECUTION_STDIO_LOGS = previousStdioLogs;
    }

    expect(stagingFailed).toBe(true);
    expect(commitStartCalled).toBe(false);
    expect(fatalCalled).toBe(false);
    expect(outcome).toMatchObject({
      status: "failed_non_fatal",
      preCleanupSnapshotPublished: true,
      retiredCommits: 0,
      errorName: "Error",
      errorCode: "ENOSPC",
    });

    // Attempt marker written, completion marker NOT written, gen 2 raw files untouched.
    await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot))).resolves.toBeDefined();
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))).rejects.toThrow();
    await expect(stat(path.join(vaultRoot, gen2Attachment))).resolves.toBeDefined();

    // Structured warn log leaks no paths or raw error message.
    const parsedWarn = warnLines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.message === "Hosted clinical raw retirement failed before commit; backing off.");
    expect(parsedWarn).toBeDefined();
    expect(parsedWarn?.details).toMatchObject({
      clinicalDuplicateCleanupErrorName: "Error",
      clinicalDuplicateCleanupErrorCode: "ENOSPC",
    });
    expect(JSON.stringify(parsedWarn)).not.toContain("/secret/staging/batch.json");
  });

  it("prunes dead clinical runtime artifacts on a v8 pass even when zero raw files are retirable, and respects active enrichment and unreadable runtime state", async () => {
    const vaultRoot = await createTempDir("murph-p1-runtime-prune-hosted-");
    const { gen2 } = await seedThreeGenerationVault(vaultRoot);
    const t0 = Date.parse("2026-12-10T00:00:00.000Z");

    // Complete an initial pass so no raw files remain retirable.
    const first = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_rt_prune",
      mode: "apply",
      now: () => t0,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(first).toMatchObject({ status: "applied", completed: true, retiredFiles: 3 });

    // Downgrade the completion marker to v7 to prove v8 triggers on an already-retired vault.
    const markerPath = resolveClinicalDuplicateCleanupMarkerPath(vaultRoot);
    const marker = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
    await writeFile(markerPath, JSON.stringify({ ...marker, schema: "murph.clinical-raw-retirement-pass.v7" }));

    // 1. Active enrichment defers completion without writing an attempt backoff marker.
    const deferred = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_rt_prune",
      mode: "apply",
      now: () => t0 + 1_000,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
      executeRuntimePrune: async () => ({
        prunedRepeatEvidenceEntries: 0,
        prunedRepeatEvidenceFiles: 0,
        prunedEnrichmentJobs: 0,
        prunedExtractionCacheDirs: 0,
        prunedExtractionCacheFiles: 0,
        prunedBytes: 0,
        skippedDueToActiveEnrichment: true,
        unreadableRuntimeState: false,
      }),
    });
    expect(deferred).toMatchObject({
      status: "applied",
      completed: false,
      stoppedEarly: true,
      attemptMarkerWritten: false,
      retiredFiles: 0,
    });
    await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot))).rejects.toThrow();

    // 2. Unreadable runtime state writes attempt backoff without writing completion marker.
    const unreadable = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_rt_prune",
      mode: "apply",
      now: () => t0 + 2_000,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
      executeRuntimePrune: async () => ({
        prunedRepeatEvidenceEntries: 0,
        prunedRepeatEvidenceFiles: 0,
        prunedEnrichmentJobs: 0,
        prunedExtractionCacheDirs: 0,
        prunedExtractionCacheFiles: 0,
        prunedBytes: 0,
        skippedDueToActiveEnrichment: false,
        unreadableRuntimeState: true,
      }),
    });
    expect(unreadable).toMatchObject({
      status: "applied",
      completed: false,
      stoppedEarly: false,
      attemptMarkerWritten: true,
    });
    await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot))).resolves.toBeDefined();

    // 3. After backoff expires, a real dead retired-batch job is pruned and the v8 marker is written.
    const enrDir = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment");
    await mkdir(enrDir, { recursive: true });
    const deadJobPath = path.join(enrDir, `${gen2.manifestSha256}.json`);
    await writeFile(deadJobPath, JSON.stringify({
      schema: "murph.clinical-enrichment.v3",
      jobId: gen2.manifestSha256,
      root: { manifestPath: gen2.manifestPath, sha256: gen2.manifestSha256 },
      attachmentIndex: 1,
      page: 1,
      status: "complete",
      counts: { created: 0, existing: 0, held: 0, pages: 1, documents: 1 },
      holdReasons: [],
    }));
    const afterBackoff = t0 + HOSTED_CLINICAL_DUPLICATE_CLEANUP_RETRY_BACKOFF_MS + 5_000;
    const cleaned = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_rt_prune",
      mode: "apply",
      now: () => afterBackoff,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(cleaned).toMatchObject({
      status: "applied",
      completed: true,
      retiredFiles: 0,
      runtimePrune: { prunedEnrichmentJobs: 1, unreadableRuntimeState: false, skippedDueToActiveEnrichment: false },
    });
    await expect(stat(deadJobPath)).rejects.toThrow();
    const finalMarker = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
    expect(finalMarker.schema).toBe(HOSTED_CLINICAL_DUPLICATE_CLEANUP_MARKER_SCHEMA);
  });

  it("keeps a runtime-prune failure after raw commits non-fatal while preserving committed raw counts", async () => {
    const vaultRoot = await createTempDir("murph-p1-post-commit-rt-err-");
    await seedThreeGenerationVault(vaultRoot);
    let fatalCalled = false;

    const outcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_post_commit_rt",
      mode: "apply",
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
      executeRuntimePrune: async () => {
        throw Object.assign(new Error("Synthetic runtime prune error"), { code: "EIO" });
      },
      onFatalBeforeThrow: async () => {
        fatalCalled = true;
      },
    });

    expect(fatalCalled).toBe(false);
    expect(outcome).toMatchObject({
      status: "applied",
      completed: false,
      attemptMarkerWritten: true,
      retiredCommits: 1,
      retiredFiles: 3,
    });
    await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot))).resolves.toBeDefined();
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))).rejects.toThrow();
  });

  it("pins terminal enrichment jobs still referenced by a pending hosted mailbox retry, and fails closed when mailbox state is corrupt", async () => {
    const vaultRoot = await createTempDir("murph-p1-mailbox-pin-");
    const { gen2 } = await seedThreeGenerationVault(vaultRoot);
    const cls = await classifyClinicalRawRetirement({ vaultRoot });
    await retireClinicalRawBatches({ vaultRoot, batches: cls.retirableBatches, retiredAt: "2026-12-09T11:00:00.000Z" });

    const enrDir = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment");
    await mkdir(enrDir, { recursive: true });
    const jobId = gen2.manifestSha256;
    const jobPath = path.join(enrDir, `${jobId}.json`);
    await writeFile(jobPath, JSON.stringify({
      schema: "murph.clinical-enrichment.v3",
      jobId,
      root: { manifestPath: gen2.manifestPath, sha256: jobId },
      attachmentIndex: 1,
      page: 1,
      status: "complete",
      counts: { created: 0, existing: 0, held: 0, pages: 1, documents: 1 },
      holdReasons: [],
    }));
    // Admit a pending hosted enrichment wake (simulating a retry after readNextClinicalEnrichment compacted pending.json).
    await admitHostedClinicalEnrichmentWake({
      vaultRoot,
      userId: "member_synthetic_mb_pin",
      jobId,
      occurredAt: "2026-12-09T11:30:00.000Z",
    });

    const t0 = Date.parse("2026-12-09T12:00:00.000Z");
    const pinnedOutcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_mb_pin",
      mode: "apply",
      now: () => t0,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(pinnedOutcome).toMatchObject({
      status: "applied",
      completed: true,
      runtimePrune: { prunedEnrichmentJobs: 0, unreadableRuntimeState: false },
    });
    // The mailbox-pinned job survived so the wake retry can still read its status.
    expect((await readClinicalEnrichmentStatus({ vaultRoot, jobId })).status).toBe("complete");

    // Corrupt mailbox state must fail closed and write the attempt backoff marker without deleting the job.
    await rm(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot), { force: true });
    const mailboxStatePath = path.join(vaultRoot, ".runtime/operations/assistant/hosted-system-mailbox.json");
    await writeFile(mailboxStatePath, "{corrupt-mailbox");
    const corruptOutcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_mb_pin",
      mode: "apply",
      now: () => t0 + 1_000,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(corruptOutcome).toMatchObject({
      status: "applied",
      completed: false,
      attemptMarkerWritten: true,
      runtimePrune: { prunedEnrichmentJobs: 0, unreadableRuntimeState: true },
    });
    await expect(stat(jobPath)).resolves.toBeDefined();

    // A dangling symlink at the mailbox path must also fail closed rather than reading as empty.
    await rm(mailboxStatePath, { force: true });
    await symlink("/nonexistent/hosted-system-mailbox.json", mailboxStatePath);
    const danglingOutcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_mb_pin",
      mode: "apply",
      now: () => t0 + 1_000 + HOSTED_CLINICAL_DUPLICATE_CLEANUP_RETRY_BACKOFF_MS + 1_000,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(danglingOutcome).toMatchObject({
      status: "applied",
      completed: false,
      attemptMarkerWritten: true,
      runtimePrune: { prunedEnrichmentJobs: 0, unreadableRuntimeState: true },
    });
    await expect(stat(jobPath)).resolves.toBeDefined();

    // Once the mailbox wake settles and is cleared, the next pass prunes the dead retired job cleanly.
    await rm(mailboxStatePath, { force: true });
    await updateHostedSystemMailboxState(vaultRoot, () => ({ pending: [] }));
    const afterBackoff = t0 + 1_000 + 2 * HOSTED_CLINICAL_DUPLICATE_CLEANUP_RETRY_BACKOFF_MS + 5_000;
    const prunedOutcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_mb_pin",
      mode: "apply",
      now: () => afterBackoff,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(prunedOutcome).toMatchObject({
      status: "applied",
      completed: true,
      runtimePrune: { prunedEnrichmentJobs: 1, unreadableRuntimeState: false },
    });
    await expect(stat(jobPath)).rejects.toThrow();
  });

  it.each(["with_raw_retirements", "zero_raw_retirements"] as const)(
    "publishes runtime-prune deletions durably through cold restore (%s)",
    async (branch) => {
      const seedParent = await createTempDir(`murph-rt-cold-seed-${branch}-`);
      const seedVaultRoot = path.join(seedParent, "vault");
      await mkdir(seedVaultRoot, { recursive: true });
      const { gen2, gen2Attachment } = await seedThreeGenerationVault(seedVaultRoot);
      if (branch === "zero_raw_retirements") {
        // Pre-retire raw files and plant a v7 marker so v8 runs with retiredFiles === 0.
        const cls = await classifyClinicalRawRetirement({ vaultRoot: seedVaultRoot });
        await retireClinicalRawBatches({ vaultRoot: seedVaultRoot, batches: cls.retirableBatches, retiredAt: "2026-12-09T11:00:00.000Z" });
        const markerPath = resolveClinicalDuplicateCleanupMarkerPath(seedVaultRoot);
        await mkdir(path.dirname(markerPath), { recursive: true });
        await writeFile(markerPath, JSON.stringify({
          schema: "murph.clinical-raw-retirement-pass.v7",
          batchSetSha256: await readClinicalRawBatchSetSha256(seedVaultRoot),
          completedAt: "2026-12-09T11:05:00.000Z",
        }));
      }
      // Plant a dead terminal job for gen2 and an unreachable extraction-v4 cache dir.
      const enrDir = path.join(seedVaultRoot, ".runtime/operations/clinical-records/enrichment");
      const deadCacheDir = path.join(enrDir, "extraction-v4", createHash("sha256").update(`dead-cold-${branch}`).digest("hex"));
      await mkdir(deadCacheDir, { recursive: true });
      const deadJobRel = `.runtime/operations/clinical-records/enrichment/${gen2.manifestSha256}.json`;
      await writeFile(path.join(seedVaultRoot, deadJobRel), JSON.stringify({
        schema: "murph.clinical-enrichment.v3",
        jobId: gen2.manifestSha256,
        root: { manifestPath: gen2.manifestPath, sha256: gen2.manifestSha256 },
        attachmentIndex: 1,
        page: 1,
        status: "complete",
        counts: { created: 0, existing: 0, held: 0, pages: 1, documents: 1 },
        holdReasons: [],
      }));
      const deadCacheFileRel = path.relative(seedVaultRoot, path.join(deadCacheDir, "1.json"));
      await writeFile(path.join(seedVaultRoot, deadCacheFileRel), '{"page":1}');
      await ensureHostedBootstrapMetadataForSystemMailboxTest(seedVaultRoot);
      const initialSnapshot = await createVaultSnapshotBundle({ vaultRoot: seedVaultRoot });

      const workParent = await createTempDir(`murph-rt-cold-work-${branch}-`);
      const workVaultRoot = path.join(workParent, "vault");
      await mkdir(workVaultRoot, { recursive: true });
      const artifactBytesByHash = new Map<string, Uint8Array>([[initialSnapshot.hash, initialSnapshot.bytes]]);
      const events: string[] = [];
      let latestWorkspace = createWorkspaceState({ version: "1", snapshotRef: initialSnapshot.snapshotRef });
      const platform = createPlatform({
        artifactBytesByHash,
        events,
        snapshotFixtureVaultRelativePath: "vault",
        mailboxPort: createMailboxPort({ events, items: [] }),
        workspacePort: createWorkspacePort({
          events,
          checkpointRequests: [],
          workspace: latestWorkspace,
          checkpointWorkspace(request) {
            latestWorkspace = createWorkspaceState({
              version: String(BigInt(request.expectedWorkspaceVersion) + 1n),
              snapshotRef: request.snapshotRef,
              redactedStatus: request.redactedStatus ?? null,
            });
            return latestWorkspace;
          },
        }),
      });

      let ranFirstTurn = false;
      await withRealTimeout(
        runHostedWorkspaceRuntimeJobInProcess(
          createWorkspaceRuntimeJobInput({
            request: { attemptId: `rt-cold-${branch}`, leaseGeneration: "2", workspaceVersion: "1" },
          }),
          {
            vaultRoot: workVaultRoot,
            clinicalDuplicateCleanupMode: "apply",
            async createCheckpointSnapshot() {
              const bundle = await createVaultSnapshotBundle({ vaultRoot: workVaultRoot });
              artifactBytesByHash.set(bundle.hash, bundle.bytes);
              return { snapshotRef: bundle.snapshotRef };
            },
            async importItem() {
              return { status: "imported" };
            },
            async runAssistantPhase() {
              if (!ranFirstTurn) {
                ranFirstTurn = true;
                return { progressed: true, checkpointReason: "assistant_runtime_commit" as const };
              }
              return { progressed: false, nextWakeAt: null, nextWakeReason: null };
            },
            platform,
          },
        ),
        30_000,
        () => events.join(","),
      );

      // Cold restore the published snapshot into a brand-new vault directory and verify deletions persisted.
      const coldParent = await createTempDir(`murph-rt-cold-restored-${branch}-`);
      const coldVaultRoot = path.join(coldParent, "vault");
      await mkdir(coldVaultRoot, { recursive: true });
      await restoreHostedWorkspaceRuntimeJobWorkspace({
        platform,
        vaultRoot: coldVaultRoot,
        workspace: latestWorkspace,
      });

      await expect(stat(path.join(coldVaultRoot, gen2Attachment))).rejects.toThrow();
      await expect(stat(path.join(coldVaultRoot, deadJobRel))).rejects.toThrow();
      await expect(stat(path.join(coldVaultRoot, deadCacheFileRel))).rejects.toThrow();
      const restoredMarker = JSON.parse(
        await readFile(resolveClinicalDuplicateCleanupMarkerPath(coldVaultRoot), "utf8"),
      ) as Record<string, unknown>;
      expect(restoredMarker.schema).toBe(HOSTED_CLINICAL_DUPLICATE_CLEANUP_MARKER_SCHEMA);
      const validation = await validateVault({ vaultRoot: coldVaultRoot });
      expect(validation.issues.filter((issue) => issue.code !== "VAULT_MISSING_DIRECTORY")).toEqual([]);
    },
    45_000,
  );

  it("refuses symlinked clinical runtime root during marker reads and writes without writing outside the vault", async () => {
    const vaultRoot = await createTempDir("murph-p1-marker-symlink-");
    const outsideDir = await createTempDir("murph-p1-marker-outside-");
    await seedThreeGenerationVault(vaultRoot);
    const runtimeOpsDir = path.join(vaultRoot, ".runtime/operations");
    await rm(path.join(runtimeOpsDir, "clinical-records"), { recursive: true, force: true });
    await mkdir(runtimeOpsDir, { recursive: true });
    await symlink(outsideDir, path.join(runtimeOpsDir, "clinical-records"));

    const outcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_marker_symlink",
      mode: "apply",
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(outcome).toMatchObject({ status: "failed_non_fatal", retiredCommits: 0 });
    await expect(stat(path.join(outsideDir, path.basename(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))))).rejects.toThrow();
    await expect(stat(path.join(outsideDir, path.basename(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot))))).rejects.toThrow();
  });

  it("checks attempt backoff before reading a symlinked completion marker", async () => {
    const vaultRoot = await createTempDir("murph-p1-completion-symlink-");
    const outsideDir = await createTempDir("murph-p1-completion-outside-");
    await seedThreeGenerationVault(vaultRoot);
    const outsideFile = path.join(outsideDir, "marker.json");
    await writeFile(outsideFile, "{}");
    const runtimeDir = path.join(vaultRoot, ".runtime/operations/clinical-records");
    await mkdir(runtimeDir, { recursive: true });
    await symlink(outsideFile, resolveClinicalDuplicateCleanupMarkerPath(vaultRoot));

    const t0 = Date.parse("2026-12-09T12:00:00.000Z");
    const first = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_comp_symlink",
      mode: "apply",
      now: () => t0,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(first).toMatchObject({ status: "failed_non_fatal", retiredCommits: 0 });
    await expect(stat(resolveClinicalDuplicateCleanupAttemptMarkerPath(vaultRoot))).resolves.toBeDefined();

    // Second checkpoint within 20 h skips immediately via attempt_backoff instead of failing again.
    const second = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_comp_symlink",
      mode: "apply",
      now: () => t0 + 60_000,
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(second).toEqual({ status: "skipped", reason: "attempt_backoff" });
  });

  it("pins a mailbox-held terminal job's raw batch during raw retirement so its structured source page stays readable for runtime pruning", async () => {
    const vaultRoot = await createTempDir("murph-p1-mailbox-structured-pin-");
    const { gen2 } = await seedThreeGenerationVault(vaultRoot);
    const gen2Manifest = JSON.parse(await readFile(path.join(vaultRoot, gen2.manifestPath), "utf8")) as {
      resourceFiles: Array<{ relativePath: string; resourceType: string }>;
    };
    const sourceFile = gen2Manifest.resourceFiles[0]!;
    const sourceRawRef = path.posix.join(path.posix.dirname(gen2.manifestPath), sourceFile.relativePath);
    const sourceBundle = JSON.parse(await readFile(path.join(vaultRoot, sourceRawRef), "utf8")) as {
      entry: Array<{ resource: Record<string, unknown> }>;
    };
    const sourceResource = sourceBundle.entry[0]!.resource;
    const sourceId = String(sourceResource.id);
    const enrDir = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment");
    await mkdir(enrDir, { recursive: true });
    const jobId = gen2.manifestSha256;
    await writeFile(path.join(enrDir, `${jobId}.json`), JSON.stringify({
      schema: "murph.clinical-enrichment.v3",
      jobId,
      root: { manifestPath: gen2.manifestPath, sha256: jobId },
      attachmentIndex: 1,
      page: 1,
      status: "complete",
      structuredSources: [{
        rawRef: sourceRawRef,
        resourceType: sourceFile.resourceType,
        resourceId: sourceId,
        sha256: createHash("sha256").update(clinicalFhirResourceText(sourceResource)).digest("hex"),
      }],
      counts: { created: 0, existing: 0, held: 0, pages: 1, documents: 1 },
      holdReasons: [],
    }));
    await admitHostedClinicalEnrichmentWake({
      vaultRoot,
      userId: "member_synthetic_mb_struct",
      jobId,
      occurredAt: "2026-12-09T11:30:00.000Z",
    });

    const outcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_mb_struct",
      mode: "apply",
      now: () => Date.parse("2026-12-09T12:00:00.000Z"),
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(outcome).toMatchObject({
      status: "applied",
      completed: true,
      retiredFiles: 1,
      runtimePrune: { prunedEnrichmentJobs: 0, unreadableRuntimeState: false },
    });
    await expect(stat(path.join(vaultRoot, sourceRawRef))).resolves.toBeDefined();
  });
});

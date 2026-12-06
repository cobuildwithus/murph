import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  hashClinicalFhirBaseUrl,
  hashClinicalFhirPatientId,
  type ClinicalDocumentAttachment,
  type ClinicalFhirRetrievalSlice,
} from "@murphai/clinical-records";
import { CLINICAL_RECEIPT_PROTOCOL } from "@murphai/clinical-records/retrieval-limits";
import {
  applyHostedCanonicalWriteReceipt,
  clinicalChangeRunRef,
  HostedCanonicalWriteOutcomeUnknownError,
  initializeVault,
  validateVault,
  withHostedCanonicalWritePort,
  type HostedCanonicalWriteReceipt,
} from "@murphai/core";
import type { HostedWorkspaceState } from "@murphai/hosted-execution/runtime-control";
import { resolveAssistantStatePaths } from "@murphai/runtime-state/node/assistant-state-fs";
import {
  executeClinicalDuplicateRunCleanup,
  pruneEmptyClinicalDuplicateBatchDirectories,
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
  HOSTED_CLINICAL_DUPLICATE_CLEANUP_MODE,
  HostedClinicalDuplicateCleanupFatalError,
  isFatalClinicalCleanupError,
  readHostedClinicalDuplicateExternalDeferrals,
  resolveClinicalDuplicateCleanupMarkerPath,
  runHostedClinicalDuplicateCleanupAtQuiescentBoundary,
} from "../src/hosted-runtime/clinical-duplicate-cleanup.ts";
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

const tempRoots: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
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

async function seedThreeGenerationVault(vaultRoot: string) {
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
    const snapshotInput: ClinicalFhirSnapshotImportInput = {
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
    };
    return await importClinicalFhirSnapshot(snapshotInput, rememberLocator ? 0 : undefined);
  };

  const gen1 = await importGen("run_hosted_1", 1, "2026-12-01T01:00:00.000Z", false);
  const gen2 = await importGen("run_hosted_2", 2, "2026-12-02T01:00:00.000Z", false);
  const gen7 = await importGen("run_hosted_7", 7, "2026-12-07T01:00:00.000Z", true);
  return { gen1, gen2, gen7 };
}

describe("hosted runtime clinical duplicate raw cleanup — ReviewGPT P1 restore, faults, dry-run, and deferrals", () => {
  it.each(["complete", "blocked"] as const)(
    "ReviewGPT P1 restore case (%s job): pre-cleanup snapshot commits terminal enrichment state so a crash after cleanup receipt ack never reads retired raw on cold restore",
    async (terminalStatus) => {
      const seedParent = await createTempDir("murph-p1-seed-");
      const seedVaultRoot = path.join(seedParent, "vault");
      await mkdir(seedVaultRoot, { recursive: true });
      const { gen2 } = await seedThreeGenerationVault(seedVaultRoot);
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

      // Gen 2 raw and receipt shard were removed by receipt replay on cold restore!
      await expect(stat(path.join(coldVaultRoot, gen2.manifestPath))).rejects.toThrow();
      await expect(
        stat(path.join(coldVaultRoot, "ledger/clinical-change-receipts", `${clinicalChangeRunRef("run_hosted_2")}.jsonl`)),
      ).rejects.toThrow();

      // Empty batch dirs sweep cleanly; portable test-fixture bundles omit empty scaffold dirs,
      // so assert zero non-scaffold validation issues (no dangling refs, bad manifests, or broken ledgers).
      await pruneEmptyClinicalDuplicateBatchDirectories(coldVaultRoot);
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
          executeClinicalDuplicateRunCleanup: async (input) => {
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
  }, 30_000);

  it("handles pre-commit cancellation as non-fatal and post-commit cancellation/outcome-unknown as fatal", async () => {
    const vaultRoot = await createTempDir("murph-cancel-");
    await seedThreeGenerationVault(vaultRoot);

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
    ).resolves.toMatchObject({ status: "applied", stoppedEarly: true, deletedRuns: 0, completed: false });
    expect(fatalCalled).toBe(false);
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))).rejects.toThrow();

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
        executeRunCleanup: async (input) => {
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
        executeRunCleanup: async (input) => {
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

  it("replays a committed cleanup delete_if_match receipt onto a pre-commit vault and sweeps leftover empty batch dirs", async () => {
    const vaultRoot = await createTempDir("murph-replay-live-");
    const { gen2 } = await seedThreeGenerationVault(vaultRoot);

    const preCommitCopy = await createTempDir("murph-replay-restore-");
    await cp(vaultRoot, preCommitCopy, { recursive: true });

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
        const res = await executeClinicalDuplicateRunCleanup({
          vaultRoot,
          connectionId: CONNECTION_ID,
          runId: "run_hosted_2",
        });
        expect(res.deleted).toBe(true);
      },
    );
    expect(capturedReceipt).not.toBeNull();

    // Replay the captured receipt onto the pre-commit vault copy (simulating crash before post-cleanup snapshot)
    await applyHostedCanonicalWriteReceipt({
      vaultRoot: preCommitCopy,
      receipt: capturedReceipt!,
      readPayload: async (ref) => payloadsBySha.get(ref.sha256) ?? null,
    });

    await expect(stat(path.join(preCommitCopy, gen2.manifestPath))).rejects.toThrow();
    await expect(
      stat(path.join(preCommitCopy, "ledger/clinical-change-receipts", `${clinicalChangeRunRef("run_hosted_2")}.jsonl`)),
    ).rejects.toThrow();

    // Sweep empty batch directories left by file-only receipt replay
    expect(await pruneEmptyClinicalDuplicateBatchDirectories(preCommitCopy)).toBeGreaterThanOrEqual(1);
    expect((await validateVault({ vaultRoot: preCommitCopy })).valid).toBe(true);
  });

  it("dry-run defaults as compiled mode, never writes marker, never mutates raw, and emits aggregate log with runtime-other subdir counts", async () => {
    expect(HOSTED_CLINICAL_DUPLICATE_CLEANUP_MODE).toBe("dry-run");
    const vaultRoot = await createTempDir("murph-dry-run-");
    const { gen2 } = await seedThreeGenerationVault(vaultRoot);

    // Add a synthetic extraction-v4 cache file to verify runtime-other attribution
    const cacheDir = path.join(vaultRoot, ".runtime/operations/clinical-records/enrichment/extraction-v4/synthetic-key");
    await mkdir(cacheDir, { recursive: true });
    await writeFile(path.join(cacheDir, "page-1.json"), '{"synthetic":true}');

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
    expect(preSnapshotCalled).toBe(false);
    // Gen 2 files remain untouched and marker is NOT written
    await expect(stat(path.join(vaultRoot, gen2.manifestPath))).resolves.toBeDefined();
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))).rejects.toThrow();

    const parsedLog = loggedLines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.message === "Hosted clinical duplicate raw cleanup dry-run completed.");
    expect(parsedLog).toBeDefined();
    expect(parsedLog?.details).toMatchObject({
      clinicalDuplicateCleanupMode: "dry-run",
      clinicalDuplicateCleanupEligibleRuns: 1,
      clinicalDuplicateCleanupRuntimeOtherSubdirFileCounts: {
        enrichmentExtractionCache: 1,
        repeatEvidence: 1,
      },
    });

    // Dry-run logs once per vault; apply still runs afterwards.
    const boundary = {
      vaultRoot, userId: "member_synthetic_dry", idleCheckpointTrigger: "idle_window" as const,
      runtimeOwnerHandoffRequested: false, canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {}, persistCanonicalCleanupRun: async <T>(write: () => Promise<T>) => await write(),
    };
    expect(await runHostedClinicalDuplicateCleanupAtQuiescentBoundary(boundary))
      .toEqual({ status: "skipped", reason: "already_completed" });
    const applied = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({ ...boundary, mode: "apply" });
    expect(applied).toMatchObject({ status: "applied", deletedRuns: 1 });
  });

  it("defers on mailbox, cron, and outbox clinical work without writing marker, then completes and writes marker on a later pass", async () => {
    const vaultRoot = await createTempDir("murph-defer-complete-");
    const { gen2 } = await seedThreeGenerationVault(vaultRoot);
    const assistantPaths = resolveAssistantStatePaths(vaultRoot);
    const runRef = clinicalChangeRunRef("run_hosted_2");

    // 1. Outbox deferral check
    await mkdir(assistantPaths.outboxDirectory, { recursive: true });
    const outboxIntentPath = path.join(assistantPaths.outboxDirectory, "intent-clinical-1.json");
    await writeFile(
      outboxIntentPath,
      JSON.stringify({ status: "pending", deliveryIdempotencyKey: "clinical-change:v1:run_hosted_2:detail" }),
    );
    let ext = await readHostedClinicalDuplicateExternalDeferrals(vaultRoot);
    expect(ext.deferredRunIds?.has("run_hosted_2")).toBe(true);
    await rm(outboxIntentPath);

    // 2. Cron deferral prevents deletion AND prevents completion marker
    await mkdir(path.dirname(assistantPaths.cronJobsPath), { recursive: true });
    await writeFile(
      assistantPaths.cronJobsPath,
      JSON.stringify({
        version: 1,
        jobs: [{ jobId: `cron_clinical_change_${runRef}`, clinicalChange: { runId: "run_hosted_2", receiptRef: runRef } }],
      }),
    );

    const deferredOutcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_defer",
      mode: "apply",
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(deferredOutcome).toMatchObject({ status: "applied", completed: false, deletedRuns: 0 });
    await expect(stat(path.join(vaultRoot, gen2.manifestPath))).resolves.toBeDefined();
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))).rejects.toThrow();

    // 3. Clear cron deferral -> next pass retires gen 2 and writes completion marker!
    await rm(assistantPaths.cronJobsPath);
    const completedOutcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_defer",
      mode: "apply",
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(completedOutcome).toMatchObject({ status: "applied", completed: true, deletedRuns: 1 });
    await expect(stat(path.join(vaultRoot, gen2.manifestPath))).rejects.toThrow();
    await expect(stat(resolveClinicalDuplicateCleanupMarkerPath(vaultRoot))).resolves.toBeDefined();

    // 4. Subsequent pass hits O(1) already_completed skip
    const skippedOutcome = await runHostedClinicalDuplicateCleanupAtQuiescentBoundary({
      vaultRoot,
      userId: "member_synthetic_defer",
      mode: "apply",
      idleCheckpointTrigger: "idle_window",
      runtimeOwnerHandoffRequested: false,
      canonicalWriteReceiptRecoveryFailed: false,
      publishPreCleanupSnapshot: async () => {},
      persistCanonicalCleanupRun: async (write) => await write(),
    });
    expect(skippedOutcome).toEqual({ status: "skipped", reason: "already_completed" });
  });
});

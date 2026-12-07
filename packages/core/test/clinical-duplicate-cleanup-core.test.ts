import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { stageClinicalChangeReceipt } from "../src/clinical-change-receipts.ts";
import {
  applyCanonicalWriteBatch,
  clinicalChangeRunRef,
  initializeVault,
  inspectClinicalChangeReceiptShard,
  listClinicalChangeReceiptRunRefs,
  runCanonicalWrite,
  safeStatAndHashVaultFile,
  type ClinicalChangeReceiptIdentity,
} from "../src/index.ts";
import { WriteBatch } from "../src/operations/write-batch.ts";

const tempRoots: string[] = [];

async function createTempVault(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "murph-core-clinical-cleanup-"));
  tempRoots.push(root);
  await initializeVault({ vaultRoot: root, timezone: "UTC" });
  return root;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function baseIdentity(overrides: Partial<ClinicalChangeReceiptIdentity> = {}): ClinicalChangeReceiptIdentity {
  return {
    connectionId: "conn_synthetic_1",
    runId: "run_synthetic_1",
    unit: { kind: "retrieval", batch: 0, generation: 2 },
    inputDigest: sha256("input-0"),
    ...overrides,
  };
}

function zeroPresentation(overrides: Partial<{
  createdCount: number;
  supersededCount: number;
  retractedCount: number;
  labResultCount: number;
  reviewDecisionCount: number;
  visibleChanges: Array<{
    action: "created" | "superseded" | "retracted";
    eventId: string;
    revision: number;
    externalRef: { system: string; resourceType: string; resourceId: string };
  }>;
}> = {}) {
  return {
    createdCount: 0,
    supersededCount: 0,
    retractedCount: 0,
    labResultCount: 0,
    reviewDecisionCount: 1,
    visibleChanges: [],
    ...overrides,
  };
}

function baseBinding(runId = "run_synthetic_1") {
  return {
    representation: "original-json-v1" as const,
    sourceSystem: "epic-fhir" as const,
    connectionId: "conn_synthetic_1",
    fhirBaseUrlHash: sha256("https://ehr.example.test/fhir"),
    patientIdHash: sha256("patient-synthetic"),
    manifestPath: `raw/clinical/fhir/conn_synthetic_1/${runId}-batch-0/manifest.json`,
    manifestSha256: sha256("manifest-0"),
    parents: [
      {
        type: "Observation" as const,
        id: "obs-1",
        version: "2026-06-01T00:00:00.000Z",
        rawRef: `raw/clinical/fhir/conn_synthetic_1/${runId}-batch-0/labs/whole/Observation/page-0001.json`,
        pageSha256: sha256("page-0"),
        contentSha256: sha256("obs-content-1"),
        system: "epic-fhir-conn-1",
      },
    ],
  };
}

describe("inspectClinicalChangeReceiptShard and listClinicalChangeReceiptRunRefs", () => {
  it("reports zero durable effects and exposes binding parents for a pure no-op run", async () => {
    const vaultRoot = await createTempVault();
    const runId = "run_noop_1";
    const runRef = clinicalChangeRunRef(runId);

    await runCanonicalWrite({
      vaultRoot,
      operationType: "test_clinical_receipt",
      summary: "Stage zero-effect retrieval and enrichment receipts",
      mutate: async ({ batch }) => {
        await stageClinicalChangeReceipt(
          batch,
          baseIdentity({ runId, unit: { kind: "retrieval", batch: 0, generation: 2 } }),
          [],
          [],
          { binding: baseBinding(runId), presentation: zeroPresentation() },
        );
        await stageClinicalChangeReceipt(
          batch,
          baseIdentity({
            runId,
            unit: { kind: "enrichment", batch: 0, jobId: sha256("job-0"), sourceId: sha256("src-0"), page: 1 },
          }),
          [],
          [],
        );
      },
    });

    expect(await listClinicalChangeReceiptRunRefs(vaultRoot)).toEqual([runRef]);
    const inspected = await inspectClinicalChangeReceiptShard(vaultRoot, runRef);
    expect(inspected.exists).toBe(true);
    expect(inspected.valid).toBe(true);
    expect(inspected.rowCount).toBe(2);
    expect(inspected.connectionId).toBe("conn_synthetic_1");
    expect(inspected.runId).toBe(runId);
    expect(inspected.generation).toBe(2);
    expect(inspected.hasInconsistentIdentity).toBe(false);
    expect(inspected.duplicateRetrievalBatch).toBe(false);
    expect(inspected.hasDurableEffects).toBe(false);
    expect(inspected.retrievalBatches).toHaveLength(1);
    expect(inspected.retrievalBatches[0]!.manifestPath).toContain(`${runId}-batch-0/manifest.json`);
    expect(inspected.bindingParents).toHaveLength(1);
    expect(inspected.bindingParents[0]!.system).toBe("epic-fhir-conn-1");
  });

  it("flags invalidatedFacets, retractions, bookkeeping counts, witnesses, and enrichment changes as durable effects", async () => {
    const vaultRoot = await createTempVault();
    const cases = [
      {
        runId: "run_invalidated_facets",
        stage: async (batch: WriteBatch) => {
          await stageClinicalChangeReceipt(
            batch,
            baseIdentity({ runId: "run_invalidated_facets" }),
            [],
            [{ eventId: "evt_01", revision: 2 }],
            { binding: baseBinding("run_invalidated_facets"), presentation: zeroPresentation() },
          );
        },
      },
      {
        runId: "run_retracted_change",
        stage: async (batch: WriteBatch) => {
          await stageClinicalChangeReceipt(
            batch,
            baseIdentity({ runId: "run_retracted_change" }),
            [
              {
                action: "retracted",
                eventId: "evt_02",
                revision: 2,
                externalRef: { system: "epic-fhir-conn-1", resourceType: "observation", resourceId: "obs-1" },
              },
            ],
            [],
            { binding: baseBinding("run_retracted_change"), presentation: zeroPresentation({ retractedCount: 1 }) },
          );
        },
      },
      {
        runId: "run_bookkeeping_retracted_only",
        stage: async (batch: WriteBatch) => {
          await stageClinicalChangeReceipt(
            batch,
            baseIdentity({ runId: "run_bookkeeping_retracted_only" }),
            [],
            [],
            { binding: baseBinding("run_bookkeeping_retracted_only"), presentation: zeroPresentation({ retractedCount: 1 }) },
          );
        },
      },
      {
        runId: "run_missing_presentation",
        stage: async (batch: WriteBatch) => {
          await stageClinicalChangeReceipt(
            batch,
            baseIdentity({ runId: "run_missing_presentation" }),
            [],
            [],
            { binding: baseBinding("run_missing_presentation") },
          );
        },
      },
      {
        runId: "run_enrichment_created",
        stage: async (batch: WriteBatch) => {
          await stageClinicalChangeReceipt(
            batch,
            baseIdentity({ runId: "run_enrichment_created" }),
            [],
            [],
            { binding: baseBinding("run_enrichment_created"), presentation: zeroPresentation() },
          );
          await stageClinicalChangeReceipt(
            batch,
            baseIdentity({
              runId: "run_enrichment_created",
              unit: { kind: "enrichment", batch: 0, jobId: sha256("job-1"), sourceId: sha256("src-1"), page: 1 },
            }),
            [
              {
                action: "created",
                eventId: "evt_03",
                revision: 1,
                externalRef: { system: "epic-fhir-conn-1", resourceType: "document-reference", resourceId: "doc-1" },
              },
            ],
            [],
          );
        },
      },
      {
        runId: "run_witness_present",
        stage: async (batch: WriteBatch) => {
          const binding = baseBinding("run_witness_present");
          const directLocator = { ...binding, ...binding.parents[0]! };
          const appleLocator = {
            ...directLocator,
            sourceSystem: "apple-health-fhir" as const,
            connectionId: `apple-health-${sha256("apple-bundle")}`,
            manifestPath: `raw/clinical/fhir/apple-health-${sha256("apple-bundle")}/apple-batch-1/manifest.json`,
            rawRef: `raw/clinical/fhir/apple-health-${sha256("apple-bundle")}/apple-batch-1/labs/Observation/Observation/page-0001.json`,
          };
          await stageClinicalChangeReceipt(
            batch,
            baseIdentity({ runId: "run_witness_present" }),
            [],
            [],
            { binding, presentation: zeroPresentation(), witnesses: [{ direct: directLocator, apple: appleLocator }] },
          );
        },
      },
    ];

    for (const item of cases) {
      await runCanonicalWrite({
        vaultRoot,
        operationType: "test_clinical_receipt",
        summary: item.runId,
        mutate: async ({ batch }) => {
          await item.stage(batch);
        },
      });
      const inspected = await inspectClinicalChangeReceiptShard(vaultRoot, clinicalChangeRunRef(item.runId));
      expect(inspected.valid, item.runId).toBe(true);
      expect(inspected.hasDurableEffects, item.runId).toBe(true);
      if (item.runId === "run_witness_present") {
        expect(inspected.witnessPaths.length).toBeGreaterThan(0);
      }
    }
  });

  it("marks corrupt or unsupported receipt shards invalid", async () => {
    const vaultRoot = await createTempVault();
    const runRef = clinicalChangeRunRef("run_corrupt_1");
    const shardRelativePath = `ledger/clinical-change-receipts/${runRef}.jsonl`;
    await mkdir(path.dirname(path.join(vaultRoot, shardRelativePath)), { recursive: true });
    await writeFile(path.join(vaultRoot, shardRelativePath), JSON.stringify({ schema: "murph.clinical-change-receipt.v99" }) + "\n", "utf8");
    const inspected = await inspectClinicalChangeReceiptShard(vaultRoot, runRef);
    expect(inspected.exists).toBe(true);
    expect(inspected.valid).toBe(false);
  });
});

describe("WriteBatch guarded clinical receipt shard delete policy", () => {
  it("allows guarded delete of a clinical change-receipt shard with matching preimage and rejects unguarded or mismatched deletes", async () => {
    const vaultRoot = await createTempVault();
    const runId = "run_guarded_delete";
    const runRef = clinicalChangeRunRef(runId);
    const shardRelativePath = `ledger/clinical-change-receipts/${runRef}.jsonl`;

    await runCanonicalWrite({
      vaultRoot,
      operationType: "test_clinical_receipt",
      summary: "Create receipt shard",
      mutate: async ({ batch }) => {
        await stageClinicalChangeReceipt(
          batch,
          baseIdentity({ runId }),
          [],
          [],
          { binding: baseBinding(runId), presentation: zeroPresentation() },
        );
      },
    });

    // Reject delete without expectedTargetReceipt (even if allowAppendOnlyJsonl is passed).
    const unguardedBatch = await WriteBatch.create({ vaultRoot, operationType: "test_delete", summary: "unguarded" });
    await expect(
      unguardedBatch.stageDelete(shardRelativePath, { allowAppendOnlyJsonl: true }),
    ).rejects.toThrow();

    // Reject delete with mismatched expectedTargetReceipt at commit time.
    const hashed = await safeStatAndHashVaultFile(vaultRoot, shardRelativePath);
    expect(hashed.kind).toBe("ok");
    if (hashed.kind !== "ok") throw new Error("Expected shard file to exist");

    await expect(
      applyCanonicalWriteBatch({
        vaultRoot,
        operationType: "test_delete_mismatch",
        summary: "Mismatched preimage",
        audit: { action: "vault_repair", commandName: "test", summary: "Mismatched preimage" },
        deletes: [
          {
            relativePath: shardRelativePath,
            expectedTargetReceipt: { sha256: sha256("wrong"), byteLength: hashed.integrity.byteSize },
          },
        ],
      }),
    ).rejects.toThrow();

    // Succeeds with exact preimage.
    await applyCanonicalWriteBatch({
      vaultRoot,
      operationType: "clinical_duplicate_raw_cleanup",
      summary: "Guarded delete of clinical change-receipt shard",
      audit: { action: "vault_repair", commandName: "test", summary: "Guarded shard delete" },
      deletes: [
        {
          relativePath: shardRelativePath,
          expectedTargetReceipt: { sha256: hashed.integrity.sha256, byteLength: hashed.integrity.byteSize },
        },
      ],
    });
    expect(await safeStatAndHashVaultFile(vaultRoot, shardRelativePath)).toEqual({ kind: "missing" });
  });

  it("rejects deleting non-receipt append-only JSONL files even with expectedTargetReceipt and allowAppendOnlyJsonl", async () => {
    const vaultRoot = await createTempVault();
    const auditRelativePath = "audit/2026/2026-01.jsonl";
    const eventRelativePath = "ledger/events/2026/2026-01.jsonl";
    const badReceiptName = "ledger/clinical-change-receipts/not-a-hex-digest.jsonl";

    for (const rel of [auditRelativePath, eventRelativePath, badReceiptName]) {
      const fullPath = path.join(vaultRoot, rel);
      await writeFile(fullPath, '{"synthetic":true}\n', "utf8").catch(async () => {
        const { mkdir } = await import("node:fs/promises");
        await mkdir(path.dirname(fullPath), { recursive: true });
        await writeFile(fullPath, '{"synthetic":true}\n', "utf8");
      });
      const bytes = await readFile(fullPath);
      const batch = await WriteBatch.create({ vaultRoot, operationType: "test_reject", summary: rel });
      await expect(
        batch.stageDelete(rel, {
          allowAppendOnlyJsonl: true,
          expectedTargetReceipt: { sha256: sha256(bytes.toString("utf8")), byteLength: bytes.length },
        }),
      ).rejects.toThrow();
    }
  });

  it("invokes onBeforeCommit only after staging succeeds and right before commit deletes the target", async () => {
    const vaultRoot = await createTempVault();
    const runId = "run_on_before_commit";
    const runRef = clinicalChangeRunRef(runId);
    const shardRelativePath = `ledger/clinical-change-receipts/${runRef}.jsonl`;

    await runCanonicalWrite({
      vaultRoot,
      operationType: "test_clinical_receipt",
      summary: "Create receipt shard for onBeforeCommit test",
      mutate: async ({ batch }) => {
        await stageClinicalChangeReceipt(
          batch,
          baseIdentity({ runId }),
          [],
          [],
          { binding: baseBinding(runId), presentation: zeroPresentation() },
        );
      },
    });

    // 1. Staging error (policy rejection during stageDelete) must NOT invoke onBeforeCommit.
    let beforeCommitCalls = 0;
    const auditRelativePath = "audit/2026/2026-01.jsonl";
    await mkdir(path.dirname(path.join(vaultRoot, auditRelativePath)), { recursive: true });
    await writeFile(path.join(vaultRoot, auditRelativePath), '{"synthetic":true}\n', "utf8");
    const auditBytes = await readFile(path.join(vaultRoot, auditRelativePath));
    await expect(
      applyCanonicalWriteBatch({
        vaultRoot,
        operationType: "clinical_duplicate_raw_cleanup",
        summary: "Invalid staging target",
        audit: { action: "vault_repair", commandName: "test", summary: "Invalid staging target" },
        onBeforeCommit: () => {
          beforeCommitCalls += 1;
        },
        deletes: [
          {
            relativePath: auditRelativePath,
            expectedTargetReceipt: { sha256: sha256(auditBytes.toString("utf8")), byteLength: auditBytes.length },
          },
        ],
      }),
    ).rejects.toThrow();
    expect(beforeCommitCalls).toBe(0);

    // 2. Valid delete invokes onBeforeCommit once, while the target file is still intact on disk.
    const hashed = await safeStatAndHashVaultFile(vaultRoot, shardRelativePath);
    expect(hashed.kind).toBe("ok");
    if (hashed.kind !== "ok") throw new Error("Expected shard file to exist");

    let targetStillPresentAtCallback = false;
    await applyCanonicalWriteBatch({
      vaultRoot,
      operationType: "clinical_duplicate_raw_cleanup",
      summary: "Valid guarded shard delete",
      audit: { action: "vault_repair", commandName: "test", summary: "Valid guarded shard delete" },
      onBeforeCommit: () => {
        beforeCommitCalls += 1;
        targetStillPresentAtCallback = existsSync(path.join(vaultRoot, shardRelativePath));
      },
      deletes: [
        {
          relativePath: shardRelativePath,
          expectedTargetReceipt: { sha256: hashed.integrity.sha256, byteLength: hashed.integrity.byteSize },
        },
      ],
    });
    expect(beforeCommitCalls).toBe(1);
    expect(targetStillPresentAtCallback).toBe(true);
    expect(await safeStatAndHashVaultFile(vaultRoot, shardRelativePath)).toEqual({ kind: "missing" });
  });
});

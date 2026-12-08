import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { stageClinicalChangeReceipt } from "../src/clinical-change-receipts.ts";
import {
  applyCanonicalWriteBatch,
  clinicalChangeRunRef,
  initializeVault,
  listClinicalReceiptRawReferences,
  runCanonicalWrite,
  safeStatAndHashVaultFile,
} from "../src/index.ts";

const tempRoots: string[] = [];

async function createTempVault(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "murph-core-clinical-retirement-"));
  tempRoots.push(root);
  await initializeVault({ vaultRoot: root, timezone: "UTC" });
  return root;
}

afterEach(async () => {
  while (tempRoots.length > 0) await rm(tempRoots.pop()!, { recursive: true, force: true });
});

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const batchDirectory = "raw/clinical/fhir/conn_synthetic_1/run_synthetic_1-batch-0";

function binding() {
  return {
    representation: "original-json-v1" as const,
    sourceSystem: "epic-fhir" as const,
    connectionId: "conn_synthetic_1",
    fhirBaseUrlHash: sha256("https://ehr.example.test/fhir"),
    patientIdHash: sha256("patient-synthetic"),
    manifestPath: `${batchDirectory}/manifest.json`,
    manifestSha256: sha256("manifest-0"),
    parents: [{
      type: "Observation" as const,
      id: "obs-1",
      version: "2026-06-01T00:00:00.000Z",
      rawRef: `${batchDirectory}/labs/whole/Observation/page-0001.json`,
      pageSha256: sha256("page-0"),
      contentSha256: sha256("obs-content-1"),
      system: "epic-fhir-conn-1",
    }],
  };
}

const presentation = {
  createdCount: 0, supersededCount: 0, retractedCount: 0, labResultCount: 0, reviewDecisionCount: 0, visibleChanges: [],
};

describe("listClinicalReceiptRawReferences", () => {
  it("lists the binding manifest, binding parents, and both sides of Apple witnesses", async () => {
    const vaultRoot = await createTempVault();
    expect(await listClinicalReceiptRawReferences(vaultRoot)).toEqual(new Set());

    const direct = { ...binding(), ...binding().parents[0]! };
    const appleDirectory = `raw/clinical/fhir/apple-health-${sha256("apple-bundle")}/apple-batch-1`;
    const apple = {
      ...direct,
      sourceSystem: "apple-health-fhir" as const,
      connectionId: `apple-health-${sha256("apple-bundle")}`,
      manifestPath: `${appleDirectory}/manifest.json`,
      rawRef: `${appleDirectory}/labs/Observation/Observation/page-0001.json`,
    };
    await runCanonicalWrite({
      vaultRoot,
      operationType: "test_clinical_receipt",
      summary: "Stage a bound receipt with a witness",
      mutate: async ({ batch }) => {
        await stageClinicalChangeReceipt(
          batch,
          {
            connectionId: "conn_synthetic_1",
            runId: "run_synthetic_1",
            unit: { kind: "retrieval", batch: 0, generation: 2 },
            inputDigest: sha256("input-0"),
          },
          [],
          [],
          { binding: binding(), presentation, witnesses: [{ direct, apple }] },
        );
      },
    });

    expect([...await listClinicalReceiptRawReferences(vaultRoot)].sort()).toEqual([
      `${batchDirectory}/labs/whole/Observation/page-0001.json`,
      `${batchDirectory}/manifest.json`,
      `${appleDirectory}/labs/Observation/Observation/page-0001.json`,
      `${appleDirectory}/manifest.json`,
    ].sort());
  });

  it("throws on an unreadable shard so callers fail closed", async () => {
    const vaultRoot = await createTempVault();
    const shard = path.join(vaultRoot, "ledger/clinical-change-receipts", `${clinicalChangeRunRef("run_corrupt")}.jsonl`);
    await mkdir(path.dirname(shard), { recursive: true });
    await writeFile(shard, `${JSON.stringify({ schema: "murph.clinical-change-receipt.v99" })}\n`, "utf8");
    await expect(listClinicalReceiptRawReferences(vaultRoot)).rejects.toThrow();
  });
});

describe("applyCanonicalWriteBatch onBeforeCommit", () => {
  it("runs once after staging succeeds, while the delete target is still on disk", async () => {
    const vaultRoot = await createTempVault();
    const rawPath = `${batchDirectory}/labs/whole/Observation/page-0001.json`;
    await mkdir(path.dirname(path.join(vaultRoot, rawPath)), { recursive: true });
    await writeFile(path.join(vaultRoot, rawPath), "{}", "utf8");
    const hashed = await safeStatAndHashVaultFile(vaultRoot, rawPath);
    if (hashed.kind !== "ok") throw new Error("Expected the raw file to exist.");
    const receipt = { sha256: hashed.integrity.sha256, byteLength: hashed.integrity.byteSize };
    const audit = { action: "vault_repair" as const, commandName: "test", summary: "Retire one raw file" };

    let calls = 0;
    // A delete that staging refuses (raw without allowRaw) never reaches the callback.
    await expect(applyCanonicalWriteBatch({
      vaultRoot, operationType: "clinical_raw_retirement", summary: "Refused", audit,
      onBeforeCommit: () => { calls += 1; },
      deletes: [{ relativePath: rawPath, expectedTargetReceipt: receipt }],
    })).rejects.toThrow();
    expect(calls).toBe(0);

    let presentAtCallback = false;
    await applyCanonicalWriteBatch({
      vaultRoot, operationType: "clinical_raw_retirement", summary: "Accepted", audit,
      onBeforeCommit: () => {
        calls += 1;
        presentAtCallback = existsSync(path.join(vaultRoot, rawPath));
      },
      deletes: [{ relativePath: rawPath, allowRaw: true, expectedTargetReceipt: receipt }],
    });
    expect(calls).toBe(1);
    expect(presentAtCallback).toBe(true);
    expect(await safeStatAndHashVaultFile(vaultRoot, rawPath)).toEqual({ kind: "missing" });
  });
});

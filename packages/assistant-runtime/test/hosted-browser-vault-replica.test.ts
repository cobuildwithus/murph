import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserVaultReplicaSourceStep } from "@murphai/query/browser-replica-server";
import {
  BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
} from "@murphai/contracts/browser-vault";
import { createIntegratedVaultServices } from "@murphai/vault-usecases";
import type {
  HostedBrowserVaultReplicaRef,
} from "@murphai/hosted-execution/contracts";
import type {
  HostedWorkspaceState,
} from "@murphai/hosted-execution/runtime-control";
import type {
  HostedRuntimePlatform,
} from "../src/hosted-runtime/platform.ts";

vi.unmock("@murphai/contracts");
vi.unmock("@murphai/query");
vi.unmock("@murphai/query/browser");
vi.unmock("@murphai/runtime-state/node");

beforeEach(() => {
  vi.resetModules();
  vi.doUnmock("@murphai/contracts");
  vi.doUnmock("@murphai/query");
  vi.doUnmock("@murphai/query/browser");
  vi.doUnmock("@murphai/runtime-state/node");
});

describe("hosted browser-vault replica refresh preparation", () => {
  it("projects the resolved name and refreshes an old digest without a generation bump", async () => {
    const { createHash } = await import("node:crypto");
    const { setMemoryDisplayName, readMemoryDemographics } = await import("@murphai/core");
    const { hashCanonicalQuerySources } = await import("@murphai/query/browser-replica-server");
    const { createHostedBrowserVaultReplicaForSourceState, hashHostedBrowserVaultReplicaSources, refreshHostedBrowserVaultReplicaFromRuntime } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const root = await mkdtemp(path.join(os.tmpdir(), "display-name-replica-"));
    try {
      await setMemoryDisplayName(root, { displayName: "Avery" });
      const oldHash = createHash("sha256").update("murph.hosted-browser-vault-source.v1\0")
        .update((await hashCanonicalQuerySources(root)).hash).update("\0demographics\0")
        .update(JSON.stringify(await readMemoryDemographics(root))).update("\0").digest("hex");
      const hash = await hashHostedBrowserVaultReplicaSources(root);
      expect(hash.hash).not.toBe(oldHash);
      const replica = await createHostedBrowserVaultReplicaForSourceState({ vaultRoot: root, sourceStateHash: hash.hash });
      expect(replica.displayName).toBe("Avery");
      expect(replica.generation).toBe(BROWSER_VAULT_REPLICA_CURRENT_GENERATION);
      const publishRef = vi.fn().mockResolvedValue({ published: true });
      const write = vi.fn(async ({ replica }: { replica: unknown }) => createReplicaRefFromReplica(replica));
      const workspace = createWorkspaceState();
      workspace.browserVaultReplicaRef = { ...createReplicaRefFromReplica(replica), sourceBundleHash: oldHash };
      const refreshed = await refreshHostedBrowserVaultReplicaFromRuntime({ vaultRoot: root, workspace,
        platform: createPlatform({ browserVaultReplicaPort: { publishRef, write } }),
      });
      expect(refreshed.status).toBe("published");
      expect(write).toHaveBeenCalledTimes(1);
      expect(publishRef).toHaveBeenCalledTimes(1);
      await setMemoryDisplayName(root, { displayName: "Robin" });
      expect((await hashHostedBrowserVaultReplicaSources(root)).hash).not.toBe(hash.hash);
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("still constructs and hashes a replica when the name resolver throws", async () => {
    const projection = await import("../src/hosted-runtime/vault-share-projection.ts");
    const readName = vi.spyOn(projection, "readProjectableProfileName").mockRejectedValue(new Error("Synthetic read failure"));
    const { createHostedBrowserVaultReplicaForSourceState, hashHostedBrowserVaultReplicaSources } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const root = await mkdtemp(path.join(os.tmpdir(), "display-name-unreadable-"));
    try {
      const hash = await hashHostedBrowserVaultReplicaSources(root);
      const replica = await createHostedBrowserVaultReplicaForSourceState({ vaultRoot: root, sourceStateHash: hash.hash });
      expect(replica.displayName).toBeUndefined();
      expect(readName).toHaveBeenCalledTimes(2);
    } finally { readName.mockRestore(); await rm(root, { force: true, recursive: true }); }
  });

  it("projects only resolved demographics and hashes only the recognized memory input", async () => {
    const { setMemoryDemographics, upsertMemory, readMemoryDemographics } = await import("@murphai/core");
    const { createHostedBrowserVaultReplicaForSourceState, hashHostedBrowserVaultReplicaSources } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const { splitBrowserVaultReplica, parseBrowserVaultReplica, parseBrowserVaultReplicaShards, assembleBrowserVaultReplicaShards } = await import("@murphai/query/browser-replica-client");
    const root = await mkdtemp(path.join(os.tmpdir(), "demographics-replica-"));
    try {
      const empty = await hashHostedBrowserVaultReplicaSources(root);
      await upsertMemory(root, { section: "Identity", text: "Date of birth: 1986-07-12" });
      await setMemoryDemographics(root, { biologicalSex: "female" });
      const changed = await hashHostedBrowserVaultReplicaSources(root);
      expect(changed.hash).not.toBe(empty.hash);
      await upsertMemory(root, { section: "Preferences", text: "Private unrelated preference" });
      expect(await hashHostedBrowserVaultReplicaSources(root)).toEqual(changed);
      const replica = await createHostedBrowserVaultReplicaForSourceState({ vaultRoot: root, sourceStateHash: changed.hash });
      expect(replica.generation).toBe(BROWSER_VAULT_REPLICA_CURRENT_GENERATION);
      expect(replica.demographics).toEqual(await readMemoryDemographics(root));
      const shards = await splitBrowserVaultReplica(replica);
      const decoded = await parseBrowserVaultReplicaShards(JSON.parse(JSON.stringify(shards)));
      expect(assembleBrowserVaultReplicaShards(decoded).demographics).toEqual(replica.demographics);
      expect(parseBrowserVaultReplica(replica).demographics).toEqual(replica.demographics);
      const serialized = JSON.stringify(shards);
      for (const secret of ["1986-07-12", "Date of birth", "Private unrelated preference", "Biological sex:"]) expect(serialized).not.toContain(secret);
      // A year against the saved DOB is rejected and changes nothing.
      expect((await setMemoryDemographics(root, { birthYear: 1980 })).status).toBe("rejected");
      expect((await hashHostedBrowserVaultReplicaSources(root)).hash).toBe(changed.hash);
      await setMemoryDemographics(root, { biologicalSex: "male" });
      expect((await hashHostedBrowserVaultReplicaSources(root)).hash).not.toBe(changed.hash);
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("publishes the full-vault medical summary only in the labs shard", async () => {
    const { initializeVault, setMemoryDisplayName, upsertAllergy, upsertMemory } = await import("@murphai/core");
    const { readMedicalSummary } = await import("@murphai/query/browser-replica-server");
    const { createBrowserVaultLabsQueryClient, splitBrowserVaultReplica } = await import("@murphai/query/browser-replica-client");
    const { createHostedBrowserVaultReplicaForSourceState } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const root = await mkdtemp(path.join(os.tmpdir(), "summary-parity-"));
    try {
      await initializeVault({ vaultRoot: root, timezone: "America/Chicago" });
      await setMemoryDisplayName(root, { displayName: "Indigo" });
      await upsertMemory(root, { section: "Identity", text: "Date of birth: 1975-10-03" });
      await upsertAllergy({ vaultRoot: root, title: "Synthetic allergy", substance: "Millet", status: "active" });
      const expected = await readMedicalSummary(root);
      expect(expected).toMatchObject({ timeZone: "America/Chicago", name: "Indigo", dob: "1975-10-03",
        sections: [{ heading: "Allergies", rows: [{ label: "Millet", detail: "" }] }] });
      const replica = await createHostedBrowserVaultReplicaForSourceState({ vaultRoot: root, sourceStateHash: "sample" });
      const { labs, ...other } = await splitBrowserVaultReplica(replica);
      expect(JSON.stringify(other)).not.toContain("1975-10-03");
      expect(createBrowserVaultLabsQueryClient(other.core, labs).replica.medicalSummary).toEqual(expected);
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("projects unreadable memory as unknown without failing the refresh", async () => {
    const { createHostedBrowserVaultReplicaForSourceState, hashHostedBrowserVaultReplicaSources } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const root = await mkdtemp(path.join(os.tmpdir(), "demographics-unreadable-"));
    try {
      await mkdir(path.join(root, "bank"), { recursive: true });
      await writeFile(path.join(root, "bank/memory.md"), "broken memory");
      const hashed = await hashHostedBrowserVaultReplicaSources(root);
      const replica = await createHostedBrowserVaultReplicaForSourceState({ vaultRoot: root, sourceStateHash: hashed.hash });
      expect(replica.generation).toBe(BROWSER_VAULT_REPLICA_CURRENT_GENERATION);
      expect(replica.demographics).toBeUndefined();
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it.each(["construction", "write"] as const)("defers a demographics change during %s before publication", async stage => {
    const { setMemoryDemographics } = await import("@murphai/core");
    const root = await mkdtemp(path.join(os.tmpdir(), "demographics-race-"));
    if (stage === "construction") {
      vi.doMock("@murphai/query/browser-replica-server", async importOriginal => {
        const actual = await importOriginal<typeof import("@murphai/query/browser-replica-server")>();
        return { ...actual, async createBrowserVaultReplica(input: Parameters<typeof actual.createBrowserVaultReplica>[0]) {
          const replica = await actual.createBrowserVaultReplica(input);
          await setMemoryDemographics(root, { birthYear: 1981 });
          return replica;
        } };
      });
    }
    const { refreshHostedBrowserVaultReplicaFromRuntime } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const publishRef = vi.fn();
    const write = vi.fn(async ({ replica }: { replica: unknown }) => {
      const ref = createReplicaRefFromReplica(replica);
      if (stage === "write") await setMemoryDemographics(root, { birthYear: 1981 });
      return ref;
    });
    try {
      await setMemoryDemographics(root, { birthYear: 1986 });
      const result = await refreshHostedBrowserVaultReplicaFromRuntime({ vaultRoot: root,
        platform: createPlatform({ browserVaultReplicaPort: { publishRef, write } }),
        workspace: createWorkspaceState(),
      });
      expect(result.status).toBe("deferred_source_changed");
      expect(write).toHaveBeenCalledTimes(stage === "write" ? 1 : 0);
      expect(publishRef).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("@murphai/query/browser-replica-server");
      await rm(root, { force: true, recursive: true });
    }
  });

  it("builds lab and metric rows from projection points while readVault stays sparse", async () => {
    const {
      getQueryProjectionStatus,
      listMetricPoints,
      readVault,
    } = await import("@murphai/query");
    const {
      createHostedBrowserVaultReplicaForSourceState,
      summarizeHostedBrowserVaultReplicaContent,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));

    try {
      await writeVaultFile(
        vaultRoot,
        "ledger/events/2026/2026-05.jsonl",
        [
          JSON.stringify({
            schemaVersion: "murph.event.v1",
            id: "evt_projection_test",
            kind: "test",
            occurredAt: "2026-05-02T08:00:00.000Z",
            recordedAt: "2026-05-02T18:00:00.000Z",
            dayKey: "2026-05-02",
            source: "manual",
            title: "Blood panel",
            resultStatus: "mixed",
            fastingStatus: "non_fasting",
            results: [
              {
                analyte: "Apolipoprotein B",
                biomarkerSlug: "apob",
                unit: "mg/dL",
                value: 87,
              },
            ],
          }),
          "",
        ].join("\n"),
      );
      await writeVaultFile(
        vaultRoot,
        "ledger/events/2020/2020-02.jsonl",
        [
          JSON.stringify({
            schemaVersion: "murph.event.v1",
            id: "evt_old_live_lab",
            kind: "test",
            occurredAt: "2020-02-01T08:00:00.000Z",
            recordedAt: "2020-02-01T18:00:00.000Z",
            dayKey: "2020-02-01",
            source: "manual",
            title: "Older blood panel",
            results: [{
              analyte: "Hemoglobin A1c",
              biomarkerSlug: "hba1c",
              unit: "percent",
              value: 5.1,
            }],
          }),
          JSON.stringify({
            schemaVersion: "murph.event.v1",
            id: "evt_old_live_lab",
            kind: "test",
            occurredAt: "2020-02-01T08:00:00.000Z",
            recordedAt: "2020-02-02T18:00:00.000Z",
            dayKey: "2020-02-01",
            source: "manual",
            title: "Corrected older blood panel",
            lifecycle: { revision: 2 },
            results: [{
              analyte: "Hemoglobin A1c",
              biomarkerSlug: "hba1c",
              unit: "percent",
              value: 5.3,
            }],
          }),
          JSON.stringify({
            schemaVersion: "murph.event.v1",
            id: "evt_old_deleted_lab",
            kind: "test",
            occurredAt: "2020-02-03T08:00:00.000Z",
            recordedAt: "2020-02-03T18:00:00.000Z",
            dayKey: "2020-02-03",
            source: "manual",
            title: "Removed older blood panel",
            results: [{
              analyte: "Hemoglobin A1c",
              biomarkerSlug: "hba1c",
              unit: "percent",
              value: 9.9,
            }],
          }),
          JSON.stringify({
            schemaVersion: "murph.event.v1",
            id: "evt_old_deleted_lab",
            kind: "test",
            occurredAt: "2020-02-03T08:00:00.000Z",
            recordedAt: "2020-02-04T18:00:00.000Z",
            dayKey: "2020-02-03",
            source: "manual",
            title: "Removed older blood panel",
            lifecycle: { revision: 2, state: "deleted" },
            results: [{
              analyte: "Hemoglobin A1c",
              biomarkerSlug: "hba1c",
              unit: "percent",
              value: 9.9,
            }],
          }),
          "",
        ].join("\n"),
      );
      await writeVaultFile(
        vaultRoot,
        "ledger/samples/glucose/2026/2026-05.jsonl",
        [
          JSON.stringify({
            schemaVersion: "murph.sample.v1",
            id: "smp_dense_glucose",
            recordedAt: "2026-05-02T09:00:00.000Z",
            source: "device",
            stream: "glucose",
            unit: "mg/dL",
            value: 101,
          }),
          "",
        ].join("\n"),
      );

      const vault = await readVault(vaultRoot);
      const points = await listMetricPoints(vaultRoot, { limit: null });
      const refreshSteps: string[] = [];
      await writeVaultFile(
        vaultRoot,
        "journal/2026/2026-05-03.md",
        "---\ndayKey: 2026-05-03\n---\n# New journal entry\n",
      );
      expect((await getQueryProjectionStatus(vaultRoot)).fresh).toBe(false);
      const replica = await createHostedBrowserVaultReplicaForSourceState({
        generatedAt: "2026-05-10T00:00:00.000Z",
        onRefreshStep: (step) => refreshSteps.push(step),
        sourceStateHash: "browser-vault-source-state-test",
        vaultRoot,
      });

      expect((await getQueryProjectionStatus(vaultRoot)).fresh).toBe(false);
      expect(vault.entities.some((entity) => entity.entityId === "smp_dense_glucose")).toBe(false);
      expect(vault.samples.some((sample) => sample.entityId === "smp_dense_glucose")).toBe(false);
      expect(points.some((point) => point.metricKey === "apob" && point.value === 87)).toBe(true);
      expect(points.some((point) => point.metricKey === "hba1c" && point.value === 5.3)).toBe(true);
      expect(points.some((point) => point.metricKey === "hba1c" && point.value === 5.1)).toBe(false);
      expect(points.some((point) => point.metricKey === "hba1c" && point.value === 9.9)).toBe(false);
      expect(points.some((point) => point.source.recordId === "smp_dense_glucose")).toBe(false);
      expect(replica.entities.some((entity) => entity.id === "smp_dense_glucose")).toBe(false);
      expect(replica.entities.some((entity) => entity.id === "journal:2026-05-03")).toBe(true);
      expect(replica.generation).toBe(BROWSER_VAULT_REPLICA_CURRENT_GENERATION);
      expect(replica.metricRows.some((row) => row.metricKey === "apob" && row.value === 87)).toBe(true);
      expect(replica.metricRows.some((row) => row.metricKey === "hba1c")).toBe(false);
      expect(replica.metricRows.some((row) => row.metricKey === "glucose" && row.value === 101)).toBe(false);
      expect(replica.labResultRows).toHaveLength(2);
      expect(replica.labResultRows).toEqual(expect.arrayContaining([
        expect.objectContaining({
          analyte: "Apolipoprotein B",
          drawId: expect.stringMatching(/^draw:[0-9a-f]{16}$/u),
          fastingStatus: "non_fasting",
          metricKey: "apob",
          parentResultStatus: "mixed",
          value: 87,
        }),
        expect.objectContaining({
          analyte: "Hemoglobin A1c",
          fastingStatus: "unknown",
          metricKey: "hba1c",
          parentResultStatus: "unknown",
          value: 5.3,
        }),
      ]));
      expect(replica.labResultRows.some((row) => row.value === 5.1 || row.value === 9.9)).toBe(false);
      expect(refreshSteps).toEqual([
        "replica_construction_source_read",
        "replica_construction_experiment_outcome_read",
        "replica_construction_projection",
      ]);

      const labOnlyContent = summarizeHostedBrowserVaultReplicaContent({
        ...replica,
        entities: [],
        metricGoalProgressRows: [],
        metricRows: [],
        searchRows: [],
        sourceHealthRows: [],
        timelineRows: [],
        weeklySampleSummaries: [],
      });
      expect(labOnlyContent).toMatchObject({
        hasPrivateContent: true,
        labResultRows: 2,
      });
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("joins real canonical refresh work after deadline and foreground-wake cancellation", async () => {
    const {
      getQueryProjectionStatus,
      readVault,
    } = await import("@murphai/query");
    const {
      createHostedBrowserVaultReplicaForSourceState,
      hashHostedBrowserVaultReplicaSources,
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const {
      createCoalescingRuntimeWakeSignal,
    } = await import("../src/hosted-runtime/runtime-wake.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const workspace = createWorkspaceState();
    const publishRef = vi.fn(async (input: { replicaRef: HostedBrowserVaultReplicaRef }) => ({
      published: true as const,
      workspace: {
        ...workspace,
        browserVaultReplicaRef: input.replicaRef,
      },
    }));
    const write = vi.fn(async (input: { replica: unknown }) =>
      createReplicaRefFromReplica(input.replica)
    );

    try {
      await readVault(vaultRoot);
      await writeVaultFile(
        vaultRoot,
        "ledger/events/2026/2026-05.jsonl",
        createBrowserVaultCancellationLedger(2_048),
      );
      expect((await getQueryProjectionStatus(vaultRoot)).fresh).toBe(false);

      const timedOut = await refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: { publishRef, write },
        }),
        timeoutMs: 0,
        vaultRoot,
        workspace,
      });

      expect(timedOut).toMatchObject({
        attempt: "initial",
        configuredTimeoutMs: 0,
        refreshStage: "initial_source_hash",
        refreshStep: "initial_source_hash",
        source: { fileCount: 0, totalBytes: 0 },
        status: "deferred_timeout",
      });
      if (timedOut.status !== "deferred_timeout") {
        throw new Error("Expected an immediate Browser Vault timeout.");
      }
      expect([
        timedOut.configuredTimeoutMs,
        timedOut.currentStepElapsedMs,
        timedOut.refreshElapsedMs,
      ].every((value) => Number.isSafeInteger(value) && value >= 0)).toBe(true);
      expect(timedOut.currentStepElapsedMs).toBeLessThanOrEqual(
        timedOut.refreshElapsedMs,
      );
      expect(write).not.toHaveBeenCalled();
      expect(publishRef).not.toHaveBeenCalled();

      const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
      const wakeResultPromise = refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: { publishRef, write },
        }),
        runtimeWakeSignal,
        timeoutMs: 60_000,
        vaultRoot,
        workspace,
      });
      setTimeout(() => runtimeWakeSignal.notify(), 0);
      await expect(wakeResultPromise).resolves.toMatchObject({
        status: "deferred_runtime_wake",
      });
      expect(write).not.toHaveBeenCalled();
      expect(publishRef).not.toHaveBeenCalled();

      const source = await hashHostedBrowserVaultReplicaSources(vaultRoot);
      const replica = await createHostedBrowserVaultReplicaForSourceState({
        generatedAt: "2026-05-10T00:01:00.000Z",
        sourceStateHash: source.hash,
        vaultRoot,
      });
      expect(replica.metricRows.length).toBeGreaterThan(0);

      const completed = await refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: { publishRef, write },
        }),
        timeoutMs: 60_000,
        vaultRoot,
        workspace,
      });

      expect(completed).toMatchObject({ status: "published" });
      expect(write).toHaveBeenCalledOnce();
      expect(publishRef).toHaveBeenCalledOnce();
      expect((await getQueryProjectionStatus(vaultRoot)).fresh).toBe(false);
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("projects a validated referenced outcome and hashes changes to its bytes", async () => {
    const {
      createHostedBrowserVaultReplicaForSourceState,
      hashHostedBrowserVaultReplicaSources,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-outcome-"));
    const experimentId = "exp_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const outcomePath = "bank/experiments/outcomes/private-trial-2026-05-14.json";
    const outcome = createCanonicalOutcome({ experimentId });

    try {
      await writeVaultFile(
        vaultRoot,
        "bank/experiments/private-trial.md",
        createExperimentDocument({
          experimentId,
          outcomePath,
          outcomeId: outcome.outcomeId,
          outcomeGeneratedAt: outcome.generatedAt,
          slug: "private-trial",
          status: "completed",
        }),
      );
      await writeVaultFile(vaultRoot, outcomePath, `${JSON.stringify(outcome, null, 2)}\n`);

      const firstHash = await hashHostedBrowserVaultReplicaSources(vaultRoot);
      const replica = await createHostedBrowserVaultReplicaForSourceState({
        generatedAt: "2027-06-20T12:00:00.000Z",
        sourceStateHash: firstHash.hash,
        vaultRoot,
      });

      expect(replica.experimentOutcomes).toEqual([outcome]);
      expect(firstHash.fileCount).toBe(2);

      const revisedOutcome = {
        ...outcome,
        conclusion: {
          ...outcome.conclusion,
          headline: "The revised saved headline",
        },
      };
      await writeVaultFile(
        vaultRoot,
        outcomePath,
        `${JSON.stringify(revisedOutcome, null, 2)}\n`,
      );
      const secondHash = await hashHostedBrowserVaultReplicaSources(vaultRoot);

      expect(secondHash.hash).not.toBe(firstHash.hash);
      expect(secondHash.fileCount).toBe(firstHash.fileCount);
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("matches full-vault hash identity and accounting for mixed sources and referenced outcomes", async () => {
    let fullVault = false;
    vi.doMock("@murphai/query/browser-replica-server", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@murphai/query/browser-replica-server")>();
      return {
        ...actual,
        async readBrowserVaultReplicaExperiments(
          ...args: Parameters<typeof actual.readBrowserVaultReplicaExperiments>
        ) {
          // Reuse the old source owner and the production hash/outcome algorithm.
          // Only experiment hydration differs; there is no second hash implementation.
          return fullVault
            ? (await actual.readBrowserVaultReplicaVault(...args)).entities
              .filter((entity) => entity.family === "experiment")
            : await actual.readBrowserVaultReplicaExperiments(...args);
        },
      };
    });
    const { hashCanonicalQuerySources } =
      await import("@murphai/query/browser-replica-server");
    const { createHostedBrowserVaultReplicaForSourceState, hashHostedBrowserVaultReplicaSources } =
      await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-hash-"));
    const first = createCanonicalOutcome({
      experimentId: "exp_01ARZ3NDEKTSV4RRFFQ69G5FAV", outcomeId: "outcome_z", slug: "z-first",
    });
    const second = createCanonicalOutcome({
      experimentId: "exp_01ARZ3NDEKTSV4RRFFQ69G5FAW", outcomeId: "outcome_a", slug: "a-second",
    });
    const outcomeFiles = {
      z: `${JSON.stringify(first)}\n`,
      a: `${JSON.stringify(second)}\n`,
      malformed: "{\n",
      invalid: '{"schemaVersion":"not-an-outcome"}\n',
      mismatched: `${JSON.stringify(first)}\n`,
    };
    const compareHash = async () => {
      fullVault = false;
      const narrow = await hashHostedBrowserVaultReplicaSources(vaultRoot);
      fullVault = true;
      try {
        expect(await hashHostedBrowserVaultReplicaSources(vaultRoot)).toEqual(narrow);
      } finally {
        fullVault = false;
      }
      return narrow;
    };
    try {
      for (const [slug, suffix, outcomeName] of [
        ["a-second", "W", "a"],
        ["z-first", "V", "z"],
        ["duplicate", "X", "z"],
        ["missing", "Y", "missing"],
        ["malformed", "Z", "malformed"],
        ["invalid", "0", "invalid"],
        ["mismatched", "1", "mismatched"],
      ]) {
        await writeVaultFile(vaultRoot, `bank/experiments/${slug}.md`, createExperimentDocument({
          experimentId: `exp_01ARZ3NDEKTSV4RRFFQ69G5FA${suffix}`,
          outcomeGeneratedAt: first.generatedAt,
          outcomeId: `outcome_${outcomeName}`,
          outcomePath: `bank/experiments/outcomes/${outcomeName}.json`,
          slug,
          status: "completed",
        }));
      }
      for (const [name, contents] of Object.entries(outcomeFiles)) {
        await writeVaultFile(vaultRoot, `bank/experiments/outcomes/${name}.json`, contents);
      }
      await writeVaultFile(vaultRoot, "ledger/events/2026/2026-05.jsonl", createBrowserVaultCancellationLedger(3));
      await writeVaultFile(vaultRoot, "journal/2026/2026-05-03.md", "---\ndayKey: 2026-05-03\n---\n# Synthetic journal\n");
      const canonical = await hashCanonicalQuerySources(vaultRoot);
      const initial = await compareHash();
      expect(initial).toMatchObject({
        fileCount: canonical.fileCount + 6,
        totalBytes: canonical.totalBytes + [...Object.values(outcomeFiles), outcomeFiles.z]
          .reduce((bytes, contents) => bytes + Buffer.byteLength(contents), 0),
      });
      const replica = await createHostedBrowserVaultReplicaForSourceState({
        generatedAt: "2026-05-20T00:00:00.000Z", sourceStateHash: initial.hash, vaultRoot,
      });
      // Entity order differs from outcome path order; the duplicate ref is hashed
      // twice but cannot project an outcome belonging to a different experiment.
      expect(replica.experimentOutcomes).toEqual([first, second]);
      await writeVaultFile(vaultRoot, "bank/experiments/outcomes/unreferenced.json", "{\n");
      expect(await compareHash()).toEqual(initial);

      const vocabularyPath = "derived/knowledge/pages/journal-pattern-vocabulary.md";
      await writeVaultFile(vaultRoot, vocabularyPath, createBrowserVaultVocabularyDocument());
      const withVocabulary = await compareHash();
      expect(withVocabulary).toEqual(initial);
      await writeVaultFile(vaultRoot, "ledger/events/2026/2026-05.jsonl", createBrowserVaultCancellationLedger(4));
      let previous = await compareHash();
      expect(previous.hash).not.toBe(withVocabulary.hash);
      for (const [name, contents] of Object.entries({ ...outcomeFiles, missing: "{}\n" })) {
        await writeVaultFile(vaultRoot, `bank/experiments/outcomes/${name}.json`, `${contents} `);
        const changed = await compareHash();
        expect(changed.hash).not.toBe(previous.hash);
        previous = changed;
      }
    } finally {
      vi.doUnmock("@murphai/query/browser-replica-server");
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("ignores the retired Pattern vocabulary without scheduling a replica refresh", async () => {
    const { hashHostedBrowserVaultReplicaSources } = await import(
      "../src/hosted-runtime/browser-vault-replica.ts"
    );
    const testTempRoot = process.env.MURPH_VITEST_TEMP_ROOT;
    if (!testTempRoot) throw new Error("MURPH_VITEST_TEMP_ROOT is required.");
    const vaultRoot = await mkdtemp(
      path.join(testTempRoot, "murph-browser-vault-vocabulary-"),
    );

    try {
      const initialHash = await hashHostedBrowserVaultReplicaSources(vaultRoot);
      await writeVaultFile(
        vaultRoot,
        "derived/knowledge/pages/journal-pattern-vocabulary.md",
        createBrowserVaultVocabularyDocument(),
      );
      const vocabularyHash =
        await hashHostedBrowserVaultReplicaSources(vaultRoot);

      expect(vocabularyHash).toEqual(initialHash);
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("projects the output of the canonical experiment outcome writer", async () => {
    const {
      createHostedBrowserVaultReplicaForSourceState,
      hashHostedBrowserVaultReplicaSources,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-writer-"));

    try {
      const services = createIntegratedVaultServices();
      await services.core.init({ requestId: null, timezone: "UTC", vault: vaultRoot });
      await services.core.startExperiment({
        payload: {
          analysisPlan: {
            desiredDirection: "decrease",
            primaryBiomarkerKey: "biomarker:resting-heart-rate",
          },
          experiment: {
            slug: "writer-projection",
            startedOn: "2026-06-01",
            title: "Writer projection",
          },
          runPlan: {
            baselineEnd: "2026-06-03",
            baselineStart: "2026-06-01",
            interventionEnd: "2026-06-10",
            interventionStart: "2026-06-04",
          },
          source: { kind: "custom" },
        },
        requestId: null,
        vault: vaultRoot,
      });
      const written = await services.core.writeExperimentOutcome({
        asOf: "2026-06-15",
        lookup: "writer-projection",
        requestId: null,
        vault: vaultRoot,
      });
      await services.core.stopExperiment({
        lookup: "writer-projection",
        occurredAt: "2026-06-15T12:00:00.000Z",
        requestId: null,
        vault: vaultRoot,
      });
      await services.core.updateExperiment({
        lookup: "writer-projection",
        requestId: null,
        runPlan: {
          baselineEnd: "2026-06-04",
          baselineStart: "2026-06-02",
          interventionEnd: "2026-06-20",
          interventionStart: "2026-06-05",
        },
        status: "paused",
        title: "Renamed writer projection",
        vault: vaultRoot,
      });
      const sourceHash = await hashHostedBrowserVaultReplicaSources(vaultRoot);
      const replica = await createHostedBrowserVaultReplicaForSourceState({
        generatedAt: "2027-06-20T12:00:00.000Z",
        sourceStateHash: sourceHash.hash,
        vaultRoot,
      });

      expect(replica.experimentOutcomes).toEqual([written.outcome]);
      expect(replica.entities.find((entity) =>
        entity.family === "experiment" && entity.experimentSlug === "writer-projection"
      )).toMatchObject({
        status: "paused",
        title: "Renamed writer projection",
      });
      expect(written.outcome.windows).toEqual({
        baselineEnd: "2026-06-03",
        baselineStart: "2026-06-01",
        interventionEnd: "2026-06-10",
        interventionStart: "2026-06-04",
      });
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("fails closed for missing escaping mismatched and invalid outcome references", async () => {
    const {
      createHostedBrowserVaultReplicaForSourceState,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-invalid-outcome-"));
    const cases = [
      {
        experimentId: "exp_01ARZ3NDEKTSV4RRFFQ69G5FAW",
        outcomePath: "bank/experiments/outcomes/missing.json",
        slug: "missing-outcome",
      },
      {
        experimentId: "exp_01ARZ3NDEKTSV4RRFFQ69G5FAX",
        outcomePath: "../outside.json",
        slug: "escaping-outcome",
      },
      {
        experimentId: "exp_01ARZ3NDEKTSV4RRFFQ69G5FAY",
        outcomePath: "bank/experiments/outcomes/mismatched.json",
        slug: "mismatched-outcome",
      },
      {
        experimentId: "exp_01ARZ3NDEKTSV4RRFFQ69G5FAZ",
        outcomePath: "bank/experiments/outcomes/invalid.json",
        slug: "invalid-outcome",
      },
    ];

    try {
      for (const entry of cases) {
        await writeVaultFile(
          vaultRoot,
          `bank/experiments/${entry.slug}.md`,
          createExperimentDocument({
            ...entry,
            outcomeGeneratedAt: "2026-05-15T12:00:00.000Z",
            outcomeId: `outcome_${entry.slug}`,
            status: "completed",
          }),
        );
      }
      await writeVaultFile(
        vaultRoot,
        "bank/experiments/unrelated-run.md",
        createExperimentDocument({
          experimentId: "exp_01ARZ3NDEKTSV4RRFFQ69G5FB0",
          slug: "unrelated-run",
          status: "active",
        }),
      );
      await writeVaultFile(
        vaultRoot,
        "bank/experiments/outcomes/mismatched.json",
        `${JSON.stringify(createCanonicalOutcome({
          experimentId: "exp_01ARZ3NDEKTSV4RRFFQ69G5FB1",
          outcomeId: "outcome_mismatched-outcome",
          slug: "different-run",
        }), null, 2)}\n`,
      );
      await writeVaultFile(
        vaultRoot,
        "bank/experiments/outcomes/invalid.json",
        "{\"schemaVersion\":\"not-an-outcome\"}\n",
      );

      const replica = await createHostedBrowserVaultReplicaForSourceState({
        generatedAt: "2026-05-20T12:00:00.000Z",
        sourceStateHash: "invalid-outcome-test",
        vaultRoot,
      });

      expect(replica.experimentOutcomes).toEqual([]);
      expect(replica.entities.some((entity) => entity.id ===
        "exp_01ARZ3NDEKTSV4RRFFQ69G5FB0")).toBe(true);
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("summarizes restored canonical source separately from default metric selection rows", async () => {
    const { VAULT_LAYOUT } = await import("@murphai/contracts");
    const { listCanonicalSourceManifest } = await import("@murphai/query");
    const {
      createHostedBrowserVaultReplicaRefreshFromWorkspace,
      hashHostedBrowserVaultReplicaSources,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const experimentPath = path.posix.join(VAULT_LAYOUT.experimentsDirectory, "trial.md");
    try {
      await writeVaultFile(vaultRoot, experimentPath, [
        "---",
        "experimentId: exp_trial",
        "slug: trial",
        "title: Private Trial",
        "status: active",
        "startedOn: 2026-05-01",
        "---",
        "# Private Trial",
        "",
        "Private browser-vault content.",
        "",
      ].join("\n"));

      const directManifest = await listCanonicalSourceManifest(vaultRoot);
      const directSourceHash = await hashHostedBrowserVaultReplicaSources(vaultRoot);
      expect(directManifest.map((entry) => entry.relativePath)).toEqual([experimentPath]);

      const prepared = await createHostedBrowserVaultReplicaRefreshFromWorkspace({
        generatedAt: "2026-05-10T00:00:00.000Z",
        platform: createPlatform(),
        vaultRoot,
        workspace: null,
      });

      expect(prepared.source.fileCount).toBe(1);
      expect(prepared.source.totalBytes).toBeGreaterThan(0);
      expect(prepared.replica.source.sourceBundleHash).toBe(directSourceHash.hash);
      expect(prepared.content.entities).toBe(1);
      expect(prepared.content.searchRows).toBe(1);
      expect(prepared.content.metricSelectionRows).toBeGreaterThan(0);
      expect(prepared.content.hasPrivateContent).toBe(true);
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
      await rm(`${vaultRoot}-operator-home`, { force: true, recursive: true });
    }
  });

  it("publishes an empty current replica instead of leaving stale data visible", async () => {
    const {
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const workspace = createWorkspaceState({
      browserVaultReplicaRef: null,
      checkpointedAt: "2026-05-10T00:00:00.000Z",
    });
    const publishRef = vi.fn(async (input: { replicaRef: HostedBrowserVaultReplicaRef }) => ({
      published: true,
      workspace: {
        ...workspace,
        browserVaultReplicaRef: input.replicaRef,
      },
    }));
    const write = vi.fn(async (input: { replica: unknown }) =>
      createReplicaRefFromReplica(input.replica)
    );

    try {
      const result = await refreshHostedBrowserVaultReplicaFromRuntime({
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: {
            publishRef,
            write,
          },
        }),
        vaultRoot,
        workspace,
      });

      expect(result).toMatchObject({
        status: "published",
        source: {
          fileCount: 0,
          totalBytes: 0,
        },
      });
      expect(write).toHaveBeenCalledOnce();
      expect(write).toHaveBeenCalledWith(expect.objectContaining({
        replacedReplicaRef: null,
      }));
      expect(publishRef).toHaveBeenCalledOnce();
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("skips unchanged sources and leaves newer evidence pending after a calculation race", async () => {
    const { VAULT_LAYOUT } = await import("@murphai/contracts");
    const vaultRoot = await mkdtemp(
      path.join(os.tmpdir(), "murph-browser-vault-refresh-"),
    );
    const sourcePath = path.posix.join(
      VAULT_LAYOUT.experimentsDirectory,
      "trial.md",
    );
    const initialSource =
      "---\nexperimentId: exp_trial\nslug: trial\nstatus: active\n---\n# Trial\n";
    const changedSource = initialSource.replace("# Trial", "# Corrected trial");

    try {
      await writeVaultFile(vaultRoot, sourcePath, initialSource);
      const initialModule = await import(
        "../src/hosted-runtime/browser-vault-replica.ts"
      );
      const initialHash =
        await initialModule.hashHostedBrowserVaultReplicaSources(vaultRoot);
      const currentRef: HostedBrowserVaultReplicaRef = {
        byteLength: 128,
        dataVersion: "browser-data-v1",
        generatedAt: "2026-05-10T13:00:00.000Z",
        generation: BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
        keyId: "browser-vault-replica:key",
        objectKey: "users/browser-vault-replicas/member_123/current.json",
        replicaSchema: "murph.browser-vault-replica",
        runtimeRootKeyId: "udrk:runtime:test-root",
        schema: "murph.hosted-browser-vault-replica-ref.v1",
        sourceBundleHash: initialHash.hash,
      };
      const workspace = createWorkspaceState({
        browserVaultReplicaRef: currentRef,
      });
      const write = vi.fn(async (input: { replica: unknown }) =>
        createReplicaRefFromReplica(input.replica),
      );
      const publishRef = vi.fn(
        async (input: { replicaRef: HostedBrowserVaultReplicaRef }) => ({
          published: true as const,
          workspace: createWorkspaceState({
            browserVaultReplicaRef: input.replicaRef,
          }),
        }),
      );
      const platform = createPlatform({
        browserVaultReplicaPort: { publishRef, write },
      });
      const unchanged =
        await initialModule.refreshHostedBrowserVaultReplicaFromRuntime({
          generatedAt: "2026-05-10T13:00:01.000Z",
          platform,
          vaultRoot,
          workspace,
        });

      expect(unchanged).toMatchObject({ status: "skipped_current" });
      expect(write).not.toHaveBeenCalled();
      expect(publishRef).not.toHaveBeenCalled();

      vi.resetModules();
      vi.doUnmock("@murphai/contracts");
      vi.doUnmock("@murphai/query");
      vi.doUnmock("@murphai/runtime-state/node");
      vi.doMock(
        "@murphai/query/browser-replica-server",
        async (importOriginal) => {
          const actual =
            await importOriginal<
              typeof import("@murphai/query/browser-replica-server")
            >();
          return {
            ...actual,
            async createBrowserVaultReplica(
              input: Parameters<typeof actual.createBrowserVaultReplica>[0],
            ) {
              const replica = await actual.createBrowserVaultReplica(input);
              await writeVaultFile(vaultRoot, sourcePath, changedSource);
              return replica;
            },
          };
        },
      );
      const racedModule = await import(
        "../src/hosted-runtime/browser-vault-replica.ts"
      );
      const raced =
        await racedModule.refreshHostedBrowserVaultReplicaFromRuntime({
          force: true,
          generatedAt: "2026-05-10T13:01:00.000Z",
          platform,
          vaultRoot,
          workspace,
        });

      expect(raced).toMatchObject({
        status: "deferred_source_changed",
      });
      expect(write).not.toHaveBeenCalled();
      expect(publishRef).not.toHaveBeenCalled();

      vi.resetModules();
      vi.doUnmock("@murphai/contracts");
      vi.doUnmock("@murphai/query");
      vi.doUnmock("@murphai/query/browser-replica-server");
      vi.doUnmock("@murphai/runtime-state/node");
      const retryModule = await import(
        "../src/hosted-runtime/browser-vault-replica.ts"
      );
      const retried =
        await retryModule.refreshHostedBrowserVaultReplicaFromRuntime({
          generatedAt: "2026-05-10T13:02:00.000Z",
          platform,
          vaultRoot,
          workspace,
        });
      const changedHash =
        await retryModule.hashHostedBrowserVaultReplicaSources(vaultRoot);

      expect(retried).toMatchObject({
        replicaRef: { sourceBundleHash: changedHash.hash },
        status: "published",
      });
      expect(write).toHaveBeenCalledOnce();
      expect(publishRef).toHaveBeenCalledOnce();
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("does not publish when evidence changes while the replica object is written", async () => {
    const { VAULT_LAYOUT } = await import("@murphai/contracts");
    const { refreshHostedBrowserVaultReplicaFromRuntime } = await import(
      "../src/hosted-runtime/browser-vault-replica.ts"
    );
    const vaultRoot = await mkdtemp(
      path.join(os.tmpdir(), "murph-browser-vault-refresh-"),
    );
    const sourcePath = path.posix.join(
      VAULT_LAYOUT.experimentsDirectory,
      "trial.md",
    );
    const workspace = createWorkspaceState({ browserVaultReplicaRef: null });
    const publishRef = vi.fn(
      async (input: { replicaRef: HostedBrowserVaultReplicaRef }) => ({
        published: true as const,
        workspace: createWorkspaceState({
          browserVaultReplicaRef: input.replicaRef,
        }),
      }),
    );
    const write = vi.fn(async (input: { replica: unknown }) => {
      const replicaRef = createReplicaRefFromReplica(input.replica);
      await writeVaultFile(
        vaultRoot,
        sourcePath,
        "---\nexperimentId: exp_trial\nslug: trial\nstatus: active\n---\n# Changed during write\n",
      );
      return replicaRef;
    });

    try {
      await writeVaultFile(
        vaultRoot,
        sourcePath,
        "---\nexperimentId: exp_trial\nslug: trial\nstatus: active\n---\n# Initial trial\n",
      );
      const result = await refreshHostedBrowserVaultReplicaFromRuntime({
        generatedAt: "2026-05-10T13:00:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: { publishRef, write },
        }),
        vaultRoot,
        workspace,
      });

      expect(result).toMatchObject({ status: "deferred_source_changed" });
      expect(write).toHaveBeenCalledOnce();
      expect(publishRef).not.toHaveBeenCalled();
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("remembers an oversized source, skips rebuilding it while unchanged, and forgets it once a replica fits", async () => {
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-oversize-"));
    const ledgerPath = "ledger/events/2026/2026-05.jsonl";
    const generatedAt = "2026-05-10T00:01:00.000Z";
    let maxBytes = Number.MAX_SAFE_INTEGER;
    let constructions = 0;
    vi.doMock("@murphai/hosted-execution", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@murphai/hosted-execution")>();
      return { ...actual, get HOSTED_BROWSER_VAULT_REPLICA_MAX_BYTES() { return maxBytes; } };
    });
    vi.doMock("@murphai/query/browser-replica-server", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@murphai/query/browser-replica-server")>();
      return {
        ...actual,
        readBrowserVaultReplicaSource(...args: Parameters<typeof actual.readBrowserVaultReplicaSource>) {
          constructions += 1;
          return actual.readBrowserVaultReplicaSource(...args);
        },
      };
    });
    const {
      createHostedBrowserVaultReplicaForSourceState,
      hashHostedBrowserVaultReplicaSources,
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const { HOSTED_BROWSER_VAULT_REPLICA_OVERSIZE_RELATIVE_PATH } =
      await import("../src/hosted-runtime/browser-vault-replica-oversize.ts");
    const markerPath = path.join(vaultRoot, HOSTED_BROWSER_VAULT_REPLICA_OVERSIZE_RELATIVE_PATH);
    const measure = async () => Buffer.byteLength(JSON.stringify(
      await createHostedBrowserVaultReplicaForSourceState({
        generatedAt,
        sourceStateHash: "0".repeat(64),
        vaultRoot,
      }),
    ));
    const write = vi.fn(async (input: { replica: unknown }) => createReplicaRefFromReplica(input.replica));
    const publishRef = vi.fn(async () => ({ published: true as const, workspace: createWorkspaceState() }));
    const refresh = (force?: boolean) => refreshHostedBrowserVaultReplicaFromRuntime({
      force,
      generatedAt,
      platform: createPlatform({ browserVaultReplicaPort: { publishRef, write } }),
      vaultRoot,
      workspace: createWorkspaceState(),
    });

    try {
      await writeBrowserVaultStageSource(vaultRoot);
      const fittingBytes = await measure();
      await writeVaultFile(vaultRoot, ledgerPath, createBrowserVaultCancellationLedger(40));
      const oversizedBytes = await measure();
      maxBytes = Math.floor((fittingBytes + oversizedBytes) / 2);
      constructions = 0;

      const oversized = await refresh();
      expect(oversized).toEqual({
        byteLength: oversizedBytes,
        maxBytes,
        source: expect.objectContaining({ fileCount: 2 }),
        status: "refresh_failed_too_large",
      });
      expect(constructions).toBe(1);
      expect(JSON.parse(await readFile(markerPath, "utf8"))).toEqual({
        schema: "murph.hosted-browser-vault-replica-oversize.v1",
        schemaVersion: 1,
        value: {
          byteLength: oversizedBytes,
          sourceStateHash: (await hashHostedBrowserVaultReplicaSources(vaultRoot)).hash,
        },
      });

      // Unchanged source: the same outcome without rebuilding the replica.
      await expect(refresh()).resolves.toEqual(oversized);
      expect(constructions).toBe(1);
      // An explicit forced refresh always rebuilds.
      await expect(refresh(true)).resolves.toEqual(oversized);
      expect(constructions).toBe(2);
      expect(write).not.toHaveBeenCalled();

      // Changed source: rebuilt at once; the replica fits, publishes, and the marker goes.
      await rm(path.join(vaultRoot, ledgerPath));
      await expect(refresh()).resolves.toMatchObject({ byteLength: fittingBytes, status: "published" });
      expect(constructions).toBe(3);
      expect(write).toHaveBeenCalledOnce();
      expect(publishRef).toHaveBeenCalledOnce();
      await expect(readFile(markerPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      vi.doUnmock("@murphai/hosted-execution");
      vi.doUnmock("@murphai/query/browser-replica-server");
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("detects a same-size edit during construction from the stat manifest alone and publishes on retry", async () => {
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-stat-race-"));
    const sourcePath = path.join(vaultRoot, "bank/experiments/timeout-stage.md");
    let canonicalHashes = 0;
    let editDuringConstruction = true;
    vi.doMock("@murphai/query/browser-replica-server", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@murphai/query/browser-replica-server")>();
      return {
        ...actual,
        hashCanonicalQuerySources(...args: Parameters<typeof actual.hashCanonicalQuerySources>) {
          canonicalHashes += 1;
          return actual.hashCanonicalQuerySources(...args);
        },
        async createBrowserVaultReplica(input: Parameters<typeof actual.createBrowserVaultReplica>[0]) {
          const replica = await actual.createBrowserVaultReplica(input);
          if (editDuringConstruction) {
            editDuringConstruction = false;
            // Same byte length, so only the modification time can reveal it.
            await writeFile(sourcePath, BROWSER_VAULT_STAGE_SOURCE_DOCUMENT.replace("# timeout-stage", "# timeout-stagf"));
            await utimes(sourcePath, new Date("2030-01-01T00:00:00.000Z"), new Date("2030-01-01T00:00:00.000Z"));
          }
          return replica;
        },
      };
    });
    const {
      hashHostedBrowserVaultReplicaSources,
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const write = vi.fn(async (input: { replica: unknown }) => createReplicaRefFromReplica(input.replica));
    const publishRef = vi.fn(async () => ({ published: true as const, workspace: createWorkspaceState() }));
    const refresh = () => refreshHostedBrowserVaultReplicaFromRuntime({
      generatedAt: "2026-05-10T00:01:00.000Z",
      platform: createPlatform({ browserVaultReplicaPort: { publishRef, write } }),
      vaultRoot,
      workspace: createWorkspaceState(),
    });

    try {
      const expectedSource = await writeBrowserVaultStageSource(vaultRoot);
      await expect(refresh()).resolves.toEqual({ source: expectedSource, status: "deferred_source_changed" });
      expect(canonicalHashes).toBe(1);
      expect(write).not.toHaveBeenCalled();

      const retried = await refresh();
      expect(retried).toMatchObject({
        replicaRef: { sourceBundleHash: (await hashHostedBrowserVaultReplicaSources(vaultRoot)).hash },
        source: expectedSource,
        status: "published",
      });
      expect(write).toHaveBeenCalledOnce();
      expect(publishRef).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("@murphai/query/browser-replica-server");
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("force refreshes a metadata-current replica when web reported it unreadable", async () => {
    const { VAULT_LAYOUT } = await import("@murphai/contracts");
    const {
      hashHostedBrowserVaultReplicaSources,
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const publishRef = vi.fn(async (input: { replicaRef: HostedBrowserVaultReplicaRef }) => ({
      published: true,
      workspace: createWorkspaceState({
        browserVaultReplicaRef: input.replicaRef,
      }),
    }));
    const write = vi.fn(async (input: { replica: unknown }) =>
      createReplicaRefFromReplica(input.replica)
    );

    try {
      await writeVaultFile(
        vaultRoot,
        path.posix.join(VAULT_LAYOUT.experimentsDirectory, "trial.md"),
        "---\nexperimentId: exp_trial\nslug: trial\nstatus: active\n---\n# Trial\n",
      );
      const sourceHash = await hashHostedBrowserVaultReplicaSources(vaultRoot);
      const workspace = createWorkspaceState({
        browserVaultReplicaRef: {
          byteLength: 128,
          dataVersion: "browser-data-v1",
          generatedAt: "2026-05-10T00:01:00.000Z",
          generation: BROWSER_VAULT_REPLICA_CURRENT_GENERATION,
          keyId: "browser-vault-replica:key",
          objectKey: "users/browser-vault-replicas/member_123/missing.json",
          replicaSchema: "murph.browser-vault-replica",
          runtimeRootKeyId: "udrk:runtime:test-root",
          schema: "murph.hosted-browser-vault-replica-ref.v1",
          sourceBundleHash: sourceHash.hash,
        },
      });

      const platform = createPlatform({
        browserVaultReplicaPort: {
          publishRef,
          write,
        },
      });
      const current = await refreshHostedBrowserVaultReplicaFromRuntime({
        generatedAt: "2026-05-10T00:01:30.000Z",
        platform,
        vaultRoot,
        workspace,
      });
      expect(current.status).toBe("skipped_current");
      expect(write).not.toHaveBeenCalled();
      expect(publishRef).not.toHaveBeenCalled();

      const result = await refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        generatedAt: "2026-05-10T00:01:30.000Z",
        platform,
        vaultRoot,
        workspace,
      });

      expect(result).toMatchObject({
        status: "published",
      });
      expect(write).toHaveBeenCalledOnce();
      expect(write).toHaveBeenCalledWith(expect.objectContaining({
        replacedReplicaRef: expect.objectContaining({
          objectKey: workspace.browserVaultReplicaRef?.objectKey,
        }),
      }));
      expect(publishRef).toHaveBeenCalledOnce();
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("retains cleanup context when publishing the new replica conflicts", async () => {
    const {
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const currentReplicaRef: HostedBrowserVaultReplicaRef = {
      byteLength: 128,
      dataVersion: "browser-data-v1",
      generatedAt: "2026-05-10T00:00:00.000Z",
      keyId: "browser-vault-replica:key",
      objectKey: "users/browser-vault-replicas/member_123/current.json",
      replicaSchema: "murph.browser-vault-replica",
      runtimeRootKeyId: "udrk:runtime:test-root",
      schema: "murph.hosted-browser-vault-replica-ref.v1",
      sourceBundleHash: "a".repeat(64),
    };
    const workspace = createWorkspaceState({
      browserVaultReplicaRef: currentReplicaRef,
    });
    const publishRef = vi.fn(async () => ({
      published: false as const,
      workspace,
    }));
    const write = vi.fn(async (input: { replica: unknown }) =>
      createReplicaRefFromReplica(input.replica)
    );

    try {
      const result = await refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: {
            publishRef,
            write,
          },
        }),
        vaultRoot,
        workspace,
      });

      expect(result).toEqual({ status: "publish_conflict" });
      expect(write).toHaveBeenCalledWith(expect.objectContaining({
        replacedReplicaRef: currentReplicaRef,
      }));
      expect(publishRef).toHaveBeenCalledOnce();
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("does not publish a replica when refresh preparation times out", async () => {
    const {
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const publishRef = vi.fn();
    const write = vi.fn(async () => await new Promise<HostedBrowserVaultReplicaRef>(() => {}));

    try {
      const result = await refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: {
            publishRef,
            write,
          },
        }),
        timeoutMs: 0,
        vaultRoot,
        workspace: createWorkspaceState(),
      });

      expect(result).toMatchObject({ status: "deferred_timeout" });
      expect(publishRef).not.toHaveBeenCalled();
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("publishes after 35 seconds with one content hash, stat-only rechecks, and one build and serialization", async () => {
    const reads = { canonicalHash: 0, manifest: 0, experiments: 0, fullVault: 0, construction: 0, stringify: 0 };
    vi.doMock("@murphai/query/browser-replica-server", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@murphai/query/browser-replica-server")>();
      return {
        ...actual,
        hashCanonicalQuerySources(...args: Parameters<typeof actual.hashCanonicalQuerySources>) {
          reads.canonicalHash += 1;
          return actual.hashCanonicalQuerySources(...args);
        },
        listCanonicalSourceManifest(...args: Parameters<typeof actual.listCanonicalSourceManifest>) {
          reads.manifest += 1;
          return actual.listCanonicalSourceManifest(...args);
        },
        stringifyJsonCooperatively(...args: Parameters<typeof actual.stringifyJsonCooperatively>) {
          reads.stringify += 1;
          return actual.stringifyJsonCooperatively(...args);
        },
        readBrowserVaultReplicaExperiments(...args: Parameters<typeof actual.readBrowserVaultReplicaExperiments>) {
          reads.experiments += 1;
          return actual.readBrowserVaultReplicaExperiments(...args);
        },
        readBrowserVaultReplicaVault(...args: Parameters<typeof actual.readBrowserVaultReplicaVault>) {
          reads.fullVault += 1;
          return actual.readBrowserVaultReplicaVault(...args);
        },
        readBrowserVaultReplicaSource(...args: Parameters<typeof actual.readBrowserVaultReplicaSource>) {
          reads.construction += 1;
          return actual.readBrowserVaultReplicaSource(...args);
        },
      };
    });
    const { refreshHostedBrowserVaultReplicaFromRuntime } =
      await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-budget-"));
    const workspace = createWorkspaceState();
    const write = vi.fn(async (input: { replica: unknown; serializedReplicaJson?: string }) => {
      await vi.advanceTimersByTimeAsync(35_000);
      return createReplicaRefFromReplica(input.replica);
    });
    const publishRef = vi.fn(async () => ({ published: true as const, workspace }));
    // Virtualize the deadline, but keep the real builder's zero-delay yields.
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const fakeSetTimeout = globalThis.setTimeout;
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) =>
      (delay === 0 ? realSetTimeout : fakeSetTimeout)(callback, delay, ...args)
    );
    try {
      await writeBrowserVaultStageSource(vaultRoot);
      await writeVaultFile(vaultRoot, "ledger/events/2026/2026-05.jsonl", createBrowserVaultCancellationLedger(8));
      const result = await refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({ browserVaultReplicaPort: { publishRef, write } }),
        vaultRoot,
        workspace,
      });
      expect(result).toMatchObject({ status: "published" });
      expect(write).toHaveBeenCalledOnce();
      expect(publishRef).toHaveBeenCalledOnce();
      // Mid- and post-build checks compare the stat manifest; file contents are hashed once.
      expect(reads).toEqual({ canonicalHash: 1, manifest: 3, experiments: 3, fullVault: 0, construction: 1, stringify: 1 });
      // The measured JSON is the payload written: exact bytes, no second stringify.
      const { replica, serializedReplicaJson } = write.mock.calls[0]![0];
      expect(serializedReplicaJson).toBe(JSON.stringify(replica));
      expect(result).toMatchObject({ byteLength: Buffer.byteLength(serializedReplicaJson!, "utf8") });
    } finally {
      timers.mockRestore();
      vi.useRealTimers();
      vi.doUnmock("@murphai/query/browser-replica-server");
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it.each(["wake", "abort", "timeout"] as const)("joins all hash children without publishing after %s", async (cause) => {
    const releases = new Map<string, () => void>();
    let started = () => {};
    const childrenStarted = new Promise<void>((resolve) => { started = resolve; });
    let childrenSettled = 0;
    async function hold<T>(name: string, operation: Promise<T>): Promise<T> {
      const value = await operation;
      await new Promise<void>((resolve) => {
        releases.set(name, resolve);
        if (releases.size === 2) started();
      });
      childrenSettled += 1;
      return value;
    }
    vi.doMock("@murphai/query/browser-replica-server", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@murphai/query/browser-replica-server")>();
      return {
        ...actual,
        async hashCanonicalQuerySources(...args: Parameters<typeof actual.hashCanonicalQuerySources>) {
          const value = await hold("canonical", actual.hashCanonicalQuerySources(...args));
          args[1]?.signal?.throwIfAborted();
          return value;
        },
        async readBrowserVaultReplicaExperiments(...args: Parameters<typeof actual.readBrowserVaultReplicaExperiments>) {
          const value = await hold("experiments", actual.readBrowserVaultReplicaExperiments(...args));
          args[1]?.signal?.throwIfAborted();
          return value;
        },
        readBrowserVaultReplicaVault(...args: Parameters<typeof actual.readBrowserVaultReplicaVault>) {
          return hold("experiments", actual.readBrowserVaultReplicaVault(...args));
        },
      };
    });
    const { refreshHostedBrowserVaultReplicaFromRuntime } =
      await import("../src/hosted-runtime/browser-vault-replica.ts");
    const { createCoalescingRuntimeWakeSignal } = await import("../src/hosted-runtime/runtime-wake.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-join-"));
    const controller = new AbortController();
    const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
    const write = vi.fn();
    const publishRef = vi.fn();
    let pending: Promise<unknown> | undefined;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      await writeBrowserVaultStageSource(vaultRoot);
      pending = refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        platform: createPlatform({ browserVaultReplicaPort: { publishRef, write } }),
        runtimeWakeSignal,
        signal: controller.signal,
        vaultRoot,
        workspace: createWorkspaceState(),
      });
      let settled = false;
      void pending.then(() => { settled = true; }, () => { settled = true; });
      await childrenStarted;
      await vi.advanceTimersByTimeAsync(cause === "timeout" ? 60_000 : 35_000);
      if (cause === "wake") runtimeWakeSignal.notify();
      else if (cause === "abort") controller.abort(new Error("Synthetic host abort"));
      releases.get("canonical")!();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(childrenSettled).toBe(1);
      expect(settled).toBe(false);
      releases.get("experiments")!();
      await expect(pending).resolves.toMatchObject({
        status: cause === "wake" ? "deferred_runtime_wake"
          : cause === "abort" ? "deferred_aborted" : "deferred_timeout",
        ...(cause === "timeout" ? {
          configuredTimeoutMs: 60_000,
          refreshElapsedMs: 60_000,
          refreshStage: "initial_source_hash",
          source: { fileCount: 0, totalBytes: 0 },
        } : {}),
      });
      expect(childrenSettled).toBe(2);
      expect(write).not.toHaveBeenCalled();
      expect(publishRef).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      releases.forEach((release) => release());
      await pending;
      vi.useRealTimers();
      vi.doUnmock("@murphai/query/browser-replica-server");
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("uses a 60-second default refresh deadline", async () => {
    mockImmediateBrowserVaultReplicaBuild();
    const {
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    let resolveWriteStarted: (() => void) | null = null;
    const writeStarted = new Promise<void>((resolve) => {
      resolveWriteStarted = resolve;
    });
    let writeStopped = false;
    const publishRef = vi.fn();
    const write = vi.fn(async (input: { signal?: AbortSignal | null }) => {
      resolveWriteStarted?.();
      await new Promise<void>((resolve) => {
        if (input.signal?.aborted) {
          resolve();
          return;
        }
        input.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      writeStopped = true;
      input.signal?.throwIfAborted();
      throw new Error("Expected the Browser Vault write to be cancelled.");
    });

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const expectedSource = await writeBrowserVaultStageSource(vaultRoot);
      const resultPromise = refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: {
            publishRef,
            write,
          },
        }),
        vaultRoot,
        workspace: createWorkspaceState(),
      });
      let settled = false;
      void resultPromise.finally(() => {
        settled = true;
      });
      await writeStarted;

      await vi.advanceTimersByTimeAsync(59_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      await expect(resultPromise).resolves.toEqual({
        attempt: "initial",
        configuredTimeoutMs: 60_000,
        currentStepElapsedMs: 60_000,
        refreshElapsedMs: 60_000,
        refreshStage: "replica_write",
        refreshStep: "replica_write",
        source: expectedSource,
        status: "deferred_timeout",
      });
      expect(writeStopped).toBe(true);
      expect(publishRef).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("@murphai/query/browser-replica-server");
      vi.useRealTimers();
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("records the replica-write stage before invoking the injected write", async () => {
    mockImmediateBrowserVaultReplicaBuild();
    const {
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    let signalWasAbortedBeforeTimeout: boolean | null = null;
    let signalWasAbortedAfterTimeout: boolean | null = null;
    const publishRef = vi.fn();
    const write = vi.fn((input: { signal?: AbortSignal | null }) => {
      signalWasAbortedBeforeTimeout = input.signal?.aborted ?? null;
      vi.advanceTimersByTime(1_000);
      signalWasAbortedAfterTimeout = input.signal?.aborted ?? null;
      return new Promise<never>(() => undefined);
    });

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const expectedSource = await writeBrowserVaultStageSource(vaultRoot);
      const result = await refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: {
            publishRef,
            write,
          },
        }),
        timeoutMs: 1_000,
        vaultRoot,
        workspace: createWorkspaceState(),
      });

      expect(result).toEqual({
        attempt: "initial",
        configuredTimeoutMs: 1_000,
        currentStepElapsedMs: 1_000,
        refreshElapsedMs: 1_000,
        refreshStage: "replica_write",
        refreshStep: "replica_write",
        source: expectedSource,
        status: "deferred_timeout",
      });
      expect(signalWasAbortedBeforeTimeout).toBe(false);
      expect(signalWasAbortedAfterTimeout).toBe(true);
      expect(write).toHaveBeenCalledOnce();
      expect(publishRef).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("@murphai/query/browser-replica-server");
      vi.useRealTimers();
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it.each([
    "canonical_source_read",
    "read_model_construction",
    "metric_projection",
    "default_entity_projection",
    "between_operations",
  ] as const)("retains source deadline attribution for %s when the timer runs late", async (slowStep) => {
    let nowMs = 10_000;
    vi.doMock("@murphai/query/browser-replica-server", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@murphai/query/browser-replica-server")>();
      return {
        ...actual,
        async readBrowserVaultReplicaSource(
          vaultRoot: Parameters<typeof actual.readBrowserVaultReplicaSource>[0],
          options?: Parameters<typeof actual.readBrowserVaultReplicaSource>[1],
        ) {
          let activeStep: BrowserVaultReplicaSourceStep | null = null;
          const result = await actual.readBrowserVaultReplicaSource(vaultRoot, {
            ...options,
            onSourceStep(step) {
              if (step === null) {
                nowMs += activeStep === slowStep ? 1_200 : 1;
              }
              options?.onSourceStep?.(step);
              if (slowStep === "between_operations" && step === null
                && activeStep === "canonical_source_read") {
                nowMs += 1_200;
              }
              activeStep = step;
            },
          });
          // All real source operations finish before the overdue timer runs.
          // Moving only Date.now models synchronous work without a busy loop.
          vi.advanceTimersByTime(1_000);
          return result;
        },
      };
    });
    const { refreshHostedBrowserVaultReplicaFromRuntime } =
      await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const write = vi.fn();
    const publishRef = vi.fn();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const clock = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const source = await writeBrowserVaultStageSource(vaultRoot);
      const result = await refreshHostedBrowserVaultReplicaFromRuntime({
        deadlineMs: 11_000,
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({ browserVaultReplicaPort: { publishRef, write } }),
        timeoutMs: 30_000,
        vaultRoot,
        workspace: createWorkspaceState(),
      });
      expect(result).toEqual({
        attempt: "initial",
        configuredTimeoutMs: 30_000,
        currentStepElapsedMs: nowMs - 10_000,
        refreshElapsedMs: nowMs - 10_000,
        refreshStage: "replica_construction",
        refreshStep: "replica_construction_source_read",
        source,
        ...(slowStep === "between_operations" ? {} : {
          sourceReadAtDeadline: { elapsedMs: 1_200, step: slowStep },
        }),
        status: "deferred_timeout",
      });
      expect(write).not.toHaveBeenCalled();
      expect(publishRef).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
      vi.doUnmock("@murphai/query/browser-replica-server");
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it.each([
    "canonical_source_read",
  ] as const)("attributes an active %s timeout and joins cancellation", async (targetStep) => {
    let resolveStarted = () => {};
    const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
    let sourceStopped = false;
    vi.doMock("@murphai/query/browser-replica-server", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@murphai/query/browser-replica-server")>();
      return {
        ...actual,
        async readBrowserVaultReplicaSource(
          vaultRoot: Parameters<typeof actual.readBrowserVaultReplicaSource>[0],
          options?: Parameters<typeof actual.readBrowserVaultReplicaSource>[1],
        ) {
          try {
            return await actual.readBrowserVaultReplicaSource(vaultRoot, {
              ...options,
              onSourceStep(step) {
                options?.onSourceStep?.(step);
                if (step === targetStep) {
                  resolveStarted();
                }
              },
            });
          } finally {
            sourceStopped = true;
          }
        },
      };
    });
    const { refreshHostedBrowserVaultReplicaFromRuntime } =
      await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const write = vi.fn();
    const publishRef = vi.fn();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      await writeBrowserVaultStageSource(vaultRoot);
      const resultPromise = refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        platform: createPlatform({ browserVaultReplicaPort: { publishRef, write } }),
        timeoutMs: 1_000,
        vaultRoot,
        workspace: createWorkspaceState(),
      });
      await started;
      vi.advanceTimersByTime(1_000);
      await expect(resultPromise).resolves.toMatchObject({
        refreshStage: "replica_construction",
        refreshStep: "replica_construction_source_read",
        sourceReadAtDeadline: { elapsedMs: 1_000, step: targetStep },
        status: "deferred_timeout",
      });
      expect(sourceStopped).toBe(true);
      expect(write).not.toHaveBeenCalled();
      expect(publishRef).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.doUnmock("@murphai/query/browser-replica-server");
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("joins an aborted local replica build before returning its timeout", async () => {
    let resolveSourceReadStarted: (() => void) | null = null;
    const sourceReadStarted = new Promise<void>((resolve) => {
      resolveSourceReadStarted = resolve;
    });
    let releaseSourceRead = () => {};
    const sourceReadRelease = new Promise<void>((resolve) => {
      releaseSourceRead = resolve;
    });
    let resolveBuildStarted: (() => void) | null = null;
    const buildStarted = new Promise<void>((resolve) => {
      resolveBuildStarted = resolve;
    });
    let buildStopped = false;
    vi.doMock(
      "@murphai/query/browser-replica-server",
      async (importOriginal) => {
        const actual = await importOriginal<
          typeof import("@murphai/query/browser-replica-server")
        >();
        return {
          ...actual,
          async readBrowserVaultReplicaSource(
            vaultRoot: Parameters<typeof actual.readBrowserVaultReplicaSource>[0],
            options?: Parameters<typeof actual.readBrowserVaultReplicaSource>[1],
          ) {
            resolveSourceReadStarted?.();
            await sourceReadRelease;
            return await actual.readBrowserVaultReplicaSource(vaultRoot, options);
          },
          async createBrowserVaultReplica(input: {
            signal?: AbortSignal;
          }) {
            resolveBuildStarted?.();
            await new Promise<void>((resolve) => {
              if (input.signal?.aborted) {
                resolve();
                return;
              }
              input.signal?.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
            buildStopped = true;
            input.signal?.throwIfAborted();
            throw new Error("Expected the local Browser Vault build to be cancelled.");
          },
        };
      },
    );
    const {
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const publishRef = vi.fn();
    const write = vi.fn();

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const expectedSource = await writeBrowserVaultStageSource(vaultRoot);
      const resultPromise = refreshHostedBrowserVaultReplicaFromRuntime({
        attempt: "retry",
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: {
            publishRef,
            write,
          },
        }),
        timeoutMs: 1_000,
        vaultRoot,
        workspace: createWorkspaceState(),
      });
      await sourceReadStarted;
      await vi.advanceTimersByTimeAsync(400);
      releaseSourceRead();
      await buildStarted;
      await vi.advanceTimersByTimeAsync(600);

      await expect(resultPromise).resolves.toEqual({
        attempt: "retry",
        configuredTimeoutMs: 1_000,
        currentStepElapsedMs: 600,
        refreshElapsedMs: 1_000,
        refreshStage: "replica_construction",
        refreshStep: "replica_construction_projection",
        source: expectedSource,
        status: "deferred_timeout",
      });
      expect(buildStopped).toBe(true);
      expect(write).not.toHaveBeenCalled();
      expect(publishRef).not.toHaveBeenCalled();
    } finally {
      releaseSourceRead();
      vi.doUnmock("@murphai/query/browser-replica-server");
      vi.useRealTimers();
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("attributes a timeout during replica serialization and retains the known source summary", async () => {
    let resolveSerializationStarted: (() => void) | null = null;
    const serializationStarted = new Promise<void>((resolve) => {
      resolveSerializationStarted = resolve;
    });
    let serializationStopped = false;
    vi.doMock(
      "@murphai/query/browser-replica-server",
      async (importOriginal) => {
        const actual = await importOriginal<
          typeof import("@murphai/query/browser-replica-server")
        >();
        return {
          ...actual,
          async createBrowserVaultReplica(
            input: Parameters<typeof actual.createBrowserVaultReplica>[0],
          ) {
            const { signal: _signal, ...uncancelledInput } = input;
            return await actual.createBrowserVaultReplica(uncancelledInput);
          },
          async stringifyJsonCooperatively(
            value: Parameters<typeof actual.stringifyJsonCooperatively>[0],
            options?: Parameters<typeof actual.stringifyJsonCooperatively>[1],
          ) {
            const signal = options?.signal;
            if (!signal) {
              throw new Error("Browser Vault serialization must receive cancellation.");
            }
            resolveSerializationStarted?.();
            await waitForAbort(signal);
            serializationStopped = true;
            signal.throwIfAborted();
            return await actual.stringifyJsonCooperatively(value, options);
          },
        };
      },
    );
    const {
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const publishRef = vi.fn();
    const write = vi.fn();

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const expectedSource = await writeBrowserVaultStageSource(vaultRoot);
      const resultPromise = refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: {
            publishRef,
            write,
          },
        }),
        timeoutMs: 1_000,
        vaultRoot,
        workspace: createWorkspaceState(),
      });
      await serializationStarted;
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(resultPromise).resolves.toEqual({
        attempt: "initial",
        configuredTimeoutMs: 1_000,
        currentStepElapsedMs: 1_000,
        refreshElapsedMs: 1_000,
        refreshStage: "replica_serialization",
        refreshStep: "replica_serialization",
        source: expectedSource,
        status: "deferred_timeout",
      });
      expect(serializationStopped).toBe(true);
      expect(write).not.toHaveBeenCalled();
      expect(publishRef).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("@murphai/query/browser-replica-server");
      vi.useRealTimers();
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("attributes a timeout during the second source check before replica write", async () => {
    let manifestCallCount = 0;
    let resolveSecondHashStarted: (() => void) | null = null;
    const secondHashStarted = new Promise<void>((resolve) => {
      resolveSecondHashStarted = resolve;
    });
    let secondHashStopped = false;
    vi.doMock(
      "@murphai/query/browser-replica-server",
      async (importOriginal) => {
        const actual = await importOriginal<
          typeof import("@murphai/query/browser-replica-server")
        >();
        return {
          ...actual,
          async createBrowserVaultReplica(
            input: Parameters<typeof actual.createBrowserVaultReplica>[0],
          ) {
            const { signal: _signal, ...uncancelledInput } = input;
            return await actual.createBrowserVaultReplica(uncancelledInput);
          },
          async listCanonicalSourceManifest(
            vaultRoot: Parameters<typeof actual.listCanonicalSourceManifest>[0],
            options?: Parameters<typeof actual.listCanonicalSourceManifest>[1],
          ) {
            manifestCallCount += 1;
            if (manifestCallCount === 1) {
              return await actual.listCanonicalSourceManifest(vaultRoot, options);
            }
            const signal = options?.signal;
            if (!signal) {
              throw new Error("Browser Vault source checks must receive cancellation.");
            }
            resolveSecondHashStarted?.();
            await waitForAbort(signal);
            secondHashStopped = true;
            signal.throwIfAborted();
            return await actual.listCanonicalSourceManifest(vaultRoot, options);
          },
        };
      },
    );
    const {
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const publishRef = vi.fn();
    const write = vi.fn();

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const expectedSource = await writeBrowserVaultStageSource(vaultRoot);
      const resultPromise = refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: {
            publishRef,
            write,
          },
        }),
        timeoutMs: 1_000,
        vaultRoot,
        workspace: createWorkspaceState(),
      });
      await secondHashStarted;
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(resultPromise).resolves.toEqual({
        attempt: "initial",
        configuredTimeoutMs: 1_000,
        currentStepElapsedMs: 1_000,
        refreshElapsedMs: 1_000,
        refreshStage: "second_source_hash",
        refreshStep: "second_source_hash",
        source: expectedSource,
        status: "deferred_timeout",
      });
      expect(secondHashStopped).toBe(true);
      expect(write).not.toHaveBeenCalled();
      expect(publishRef).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("@murphai/query/browser-replica-server");
      vi.useRealTimers();
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("records the ref-publication stage before invoking the injected publication", async () => {
    mockImmediateBrowserVaultReplicaBuild();
    const {
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    let signalWasAbortedBeforeTimeout: boolean | null = null;
    let signalWasAbortedAfterTimeout: boolean | null = null;
    const publishRef = vi.fn((input: { signal?: AbortSignal | null }) => {
      signalWasAbortedBeforeTimeout = input.signal?.aborted ?? null;
      vi.advanceTimersByTime(1_000);
      signalWasAbortedAfterTimeout = input.signal?.aborted ?? null;
      return new Promise<never>(() => undefined);
    });
    const write = vi.fn(async (input: { replica: unknown }) =>
      createReplicaRefFromReplica(input.replica)
    );

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const expectedSource = await writeBrowserVaultStageSource(vaultRoot);
      const result = await refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: {
            publishRef,
            write,
          },
        }),
        timeoutMs: 1_000,
        vaultRoot,
        workspace: createWorkspaceState(),
      });

      expect(result).toEqual({
        attempt: "initial",
        configuredTimeoutMs: 1_000,
        currentStepElapsedMs: 1_000,
        refreshElapsedMs: 1_000,
        refreshStage: "ref_publication",
        refreshStep: "ref_publication",
        source: expectedSource,
        status: "deferred_timeout",
      });
      expect(signalWasAbortedBeforeTimeout).toBe(false);
      expect(signalWasAbortedAfterTimeout).toBe(true);
      expect(write).toHaveBeenCalledOnce();
      expect(publishRef).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("@murphai/query/browser-replica-server");
      vi.useRealTimers();
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("does not start local query work after its owner is already aborted", async () => {
    const hashCanonicalQuerySources = vi.fn(async () => ({
      fileCount: 0,
      hash: "empty",
      totalBytes: 0,
    }));
    vi.doMock(
      "@murphai/query/browser-replica-server",
      async (importOriginal) => {
        const actual = await importOriginal<
          typeof import("@murphai/query/browser-replica-server")
        >();
        return {
          ...actual,
          hashCanonicalQuerySources,
        };
      },
    );
    const {
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const controller = new AbortController();
    controller.abort(new DOMException("Foreground work took priority.", "AbortError"));

    try {
      const result = await refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        platform: createPlatform({
          browserVaultReplicaPort: {
            publishRef: vi.fn(),
            write: vi.fn(),
          },
        }),
        signal: controller.signal,
        vaultRoot,
        workspace: createWorkspaceState(),
      });

      expect(result).toMatchObject({ status: "deferred_aborted" });
      expect(hashCanonicalQuerySources).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("@murphai/query/browser-replica-server");
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("caps the refresh timeout at an earlier caller deadline", async () => {
    mockImmediateBrowserVaultReplicaBuild();
    const {
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const publishRef = vi.fn();
    let resolveWriteStarted: (() => void) | null = null;
    const writeStarted = new Promise<void>((resolve) => {
      resolveWriteStarted = resolve;
    });
    const write = vi.fn(async () => {
      resolveWriteStarted?.();
      return await new Promise<HostedBrowserVaultReplicaRef>(() => {});
    });

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const nowMs = Date.parse("2026-05-10T00:01:00.000Z");
      vi.setSystemTime(new Date(nowMs));
      const resultPromise = refreshHostedBrowserVaultReplicaFromRuntime({
        deadlineMs: nowMs + 1_000,
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: {
            publishRef,
            write,
          },
        }),
        timeoutMs: 60_000,
        vaultRoot,
        workspace: createWorkspaceState(),
      });
      await writeStarted;
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await resultPromise;

      expect(result).toMatchObject({
        attempt: "initial",
        configuredTimeoutMs: 60_000,
        currentStepElapsedMs: 1_000,
        refreshElapsedMs: 1_000,
        refreshStage: "replica_write",
        refreshStep: "replica_write",
        status: "deferred_timeout",
      });
      expect(write).toHaveBeenCalledOnce();
      expect(publishRef).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("@murphai/query/browser-replica-server");
      vi.useRealTimers();
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("does not publish when a runtime wake arrives during refresh", async () => {
    const { VAULT_LAYOUT } = await import("@murphai/contracts");
    const {
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const {
      createCoalescingRuntimeWakeSignal,
    } = await import("../src/hosted-runtime/runtime-wake.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
    const workspace = createWorkspaceState({
      browserVaultReplicaRef: null,
      checkpointedAt: "2026-05-10T00:00:00.000Z",
    });
    const publishRef = vi.fn(async (input: { replicaRef: HostedBrowserVaultReplicaRef }) => ({
      published: true,
      workspace: {
        ...workspace,
        browserVaultReplicaRef: input.replicaRef,
      },
    }));
    const write = vi.fn(async (input: { replica: unknown }) => {
      runtimeWakeSignal.notify();
      await new Promise((resolve) => setTimeout(resolve, 10));
      return createReplicaRefFromReplica(input.replica);
    });

    try {
      await writeVaultFile(
        vaultRoot,
        path.posix.join(VAULT_LAYOUT.experimentsDirectory, "trial.md"),
        "---\nexperimentId: exp_trial\nslug: trial\nstatus: active\n---\n# Trial\n",
      );
      const result = await refreshHostedBrowserVaultReplicaFromRuntime({
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: {
            publishRef,
            write,
          },
        }),
        runtimeWakeSignal,
        vaultRoot,
        workspace,
      });

      expect(result).toEqual({
        source: {
          fileCount: 0,
          totalBytes: 0,
        },
        status: "deferred_runtime_wake",
      });
      expect(write).toHaveBeenCalledOnce();
      expect(publishRef).not.toHaveBeenCalled();
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("retains the zero source summary when externally aborted after source hashing", async () => {
    const {
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const controller = new AbortController();
    const workspace = createWorkspaceState({
      browserVaultReplicaRef: null,
      checkpointedAt: "2026-05-10T00:00:00.000Z",
    });
    const publishRef = vi.fn(async (input: { replicaRef: HostedBrowserVaultReplicaRef }) => ({
      published: true,
      workspace: {
        ...workspace,
        browserVaultReplicaRef: input.replicaRef,
      },
    }));
    const write = vi.fn(async (input: { replica: unknown }) => {
      controller.abort(new DOMException("Foreground work took priority.", "AbortError"));
      return createReplicaRefFromReplica(input.replica);
    });

    try {
      await writeBrowserVaultStageSource(vaultRoot);
      const result = await refreshHostedBrowserVaultReplicaFromRuntime({
        force: true,
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: {
            publishRef,
            write,
          },
        }),
        signal: controller.signal,
        vaultRoot,
        workspace,
      });

      expect(result).toEqual({
        source: {
          fileCount: 0,
          totalBytes: 0,
        },
        status: "deferred_aborted",
      });
      expect(write).toHaveBeenCalledOnce();
      expect(publishRef).not.toHaveBeenCalled();
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });

  it("aborts publish when a runtime wake arrives during publish", async () => {
    const { VAULT_LAYOUT } = await import("@murphai/contracts");
    const {
      refreshHostedBrowserVaultReplicaFromRuntime,
    } = await import("../src/hosted-runtime/browser-vault-replica.ts");
    const {
      createCoalescingRuntimeWakeSignal,
    } = await import("../src/hosted-runtime/runtime-wake.ts");
    const vaultRoot = await mkdtemp(path.join(os.tmpdir(), "murph-browser-vault-refresh-"));
    const runtimeWakeSignal = createCoalescingRuntimeWakeSignal();
    const workspace = createWorkspaceState({
      browserVaultReplicaRef: null,
      checkpointedAt: "2026-05-10T00:00:00.000Z",
    });
    const publishCommitted = vi.fn();
    const publishRef = vi.fn(async (input: {
      replicaRef: HostedBrowserVaultReplicaRef;
      signal?: AbortSignal | null;
    }) => {
      runtimeWakeSignal.notify();
      await new Promise<void>((resolve) => {
        if (input.signal?.aborted) {
          resolve();
          return;
        }
        input.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      if (!input.signal?.aborted) {
        publishCommitted();
      }
      return {
        published: true,
        workspace: {
          ...workspace,
          browserVaultReplicaRef: input.replicaRef,
        },
      };
    });
    const write = vi.fn(async (input: { replica: unknown }) =>
      createReplicaRefFromReplica(input.replica)
    );

    try {
      await writeVaultFile(
        vaultRoot,
        path.posix.join(VAULT_LAYOUT.experimentsDirectory, "trial.md"),
        "---\nexperimentId: exp_trial\nslug: trial\nstatus: active\n---\n# Trial\n",
      );
      const result = await refreshHostedBrowserVaultReplicaFromRuntime({
        generatedAt: "2026-05-10T00:01:00.000Z",
        platform: createPlatform({
          browserVaultReplicaPort: {
            publishRef,
            write,
          },
        }),
        runtimeWakeSignal,
        vaultRoot,
        workspace,
      });

      expect(result).toEqual({
        source: {
          fileCount: 0,
          totalBytes: 0,
        },
        status: "deferred_runtime_wake",
      });
      expect(write).toHaveBeenCalledOnce();
      expect(publishRef).toHaveBeenCalledOnce();
      expect(publishCommitted).not.toHaveBeenCalled();
    } finally {
      await rm(vaultRoot, { force: true, recursive: true });
    }
  });
});

function createBrowserVaultVocabularyDocument(): string {
  return [
    "---",
    "title: Journal and Pattern vocabulary",
    "slug: journal-pattern-vocabulary",
    "pageType: ledger",
    "status: active",
    "---",
    "",
    "# Journal and Pattern vocabulary",
    "",
    JSON.stringify({
      concepts: [
        {
          aliases: ["dancing"],
          icon: "dance",
          id: "dance",
          label: "Dance",
        },
      ],
      version: 1,
    }),
  ].join("\n");
}

function createCanonicalOutcome(input: {
  experimentId: string;
  outcomeId?: string;
  slug?: string;
}) {
  const slug = input.slug ?? "private-trial";

  return {
    adherenceSummary: {
      completedSessions: 5,
      minimumUsefulSessions: 4,
      status: "met_target" as const,
      targetSessions: 5,
    },
    asOf: "2026-05-14",
    commonsProtocolRef: null,
    conclusion: {
      caveats: ["Travel overlapped one intervention day."],
      headline: "The exact saved headline",
      plainLanguage: "This is the exact saved plain-language conclusion.",
    },
    confidence: {
      level: "medium" as const,
      reasons: ["The saved analysis accounted for travel."],
    },
    confounders: ["Travel"],
    effectiveProtocolSnapshot: null,
    experiment: {
      id: input.experimentId,
      slug,
      status: "completed" as const,
      title: slug,
    },
    generatedAt: "2026-05-15T12:00:00.000Z",
    metricResults: [],
    outcomeId: input.outcomeId ?? "outcome_private-trial",
    protocolRef: null,
    schemaVersion: "murph.experiment-outcome.v1" as const,
    windows: {
      baselineEnd: "2026-05-03",
      baselineStart: "2026-05-01",
      interventionEnd: "2026-05-14",
      interventionStart: "2026-05-04",
    },
  };
}

function createExperimentDocument(input: {
  experimentId: string;
  outcomeGeneratedAt?: string;
  outcomeId?: string;
  outcomePath?: string;
  slug: string;
  status: "active" | "completed";
}): string {
  const outcomeRef = input.outcomePath && input.outcomeId
    ? [
        "outcomeRef:",
        `  outcomeId: ${input.outcomeId}`,
        ...(input.outcomeGeneratedAt
          ? [`  generatedAt: ${input.outcomeGeneratedAt}`]
          : []),
        `  relativePath: ${input.outcomePath}`,
      ]
    : [];

  return [
    "---",
    "schemaVersion: murph.frontmatter.experiment.v1",
    "docType: experiment",
    `experimentId: ${input.experimentId}`,
    `slug: ${input.slug}`,
    `title: ${input.slug}`,
    `status: ${input.status}`,
    "startedOn: 2026-05-01",
    ...(input.status === "completed" ? ["endedOn: 2026-05-14"] : []),
    "runPlan:",
    "  baselineStart: 2026-05-01",
    "  baselineEnd: 2026-05-03",
    "  interventionStart: 2026-05-04",
    "  interventionEnd: 2026-05-14",
    ...outcomeRef,
    "---",
    `# ${input.slug}`,
    "",
  ].join("\n");
}

function createBrowserVaultCancellationLedger(recordCount: number): string {
  return `${Array.from({ length: recordCount }, (_entry, index) =>
    JSON.stringify({
      dayKey: "2026-05-02",
      id: `evt_browser_vault_cancel_${String(index).padStart(4, "0")}`,
      kind: "test",
      occurredAt: "2026-05-02T08:00:00.000Z",
      recordedAt: "2026-05-02T18:00:00.000Z",
      results: [{
        analyte: "Apolipoprotein B",
        biomarkerSlug: "apob",
        unit: "mg/dL",
        value: 80 + (index % 20),
      }],
      schemaVersion: "murph.event.v1",
      source: "manual",
      title: "Synthetic cancellation panel",
    })
  ).join("\n")}\n`;
}

const BROWSER_VAULT_STAGE_SOURCE_DOCUMENT = createExperimentDocument({
  experimentId: "exp_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  slug: "timeout-stage",
  status: "active",
});

async function writeBrowserVaultStageSource(vaultRoot: string): Promise<{
  fileCount: number;
  totalBytes: number;
}> {
  await writeVaultFile(
    vaultRoot,
    "bank/experiments/timeout-stage.md",
    BROWSER_VAULT_STAGE_SOURCE_DOCUMENT,
  );
  return {
    fileCount: 1,
    totalBytes: new TextEncoder().encode(BROWSER_VAULT_STAGE_SOURCE_DOCUMENT).byteLength,
  };
}

async function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

async function writeVaultFile(
  vaultRoot: string,
  relativePath: string,
  contents: string,
): Promise<void> {
  const filePath = path.join(vaultRoot, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents, "utf8");
}

function createPlatform(
  overrides: Partial<HostedRuntimePlatform> = {},
): HostedRuntimePlatform {
  return {
    artifactStore: {
      async get() {
        return null;
      },
      async put() {},
    },
    effectsPort: {
      async readRawEmailMessage() {
        return null;
      },
      async sendEmail() {},
    },
    workspacePort: {
      async checkpoint() {
        throw new Error("Browser-vault refresh preparation must not checkpoint.");
      },
    },
    ...overrides,
  };
}

function createWorkspaceState(
  overrides: Partial<HostedWorkspaceState> = {},
): HostedWorkspaceState {
  return {
    checkpointedAt: "2026-05-10T00:00:00.000Z",
    createdAt: "2026-05-10T00:00:00.000Z",
    nextWakeAt: null,
    nextWakeReason: null,
    redactedStatus: null,
    snapshotRef: null,
    updatedAt: "2026-05-10T00:00:00.000Z",
    userId: "member_123",
    version: "1",
    ...overrides,
  };
}

function createReplicaRefFromReplica(replica: unknown): HostedBrowserVaultReplicaRef {
  const record = requireRecord(replica, "replica");
  const source = requireRecord(record.source, "replica.source");
  const sourceBundleHash = requireString(source.sourceBundleHash, "replica.source.sourceBundleHash");
  const dataVersion = requireString(source.dataVersion, "replica.source.dataVersion");
  const generatedAt = requireString(record.generatedAt, "replica.generatedAt");
  const generation = requireNumber(record.generation, "replica.generation");
  const byteLength = new TextEncoder().encode(JSON.stringify(replica)).byteLength;

  return {
    byteLength,
    dataVersion,
    generatedAt,
    generation,
    keyId: `browser-vault-replica:${dataVersion.slice(0, 12)}`,
    objectKey: `users/browser-vault-replicas/member_123/${dataVersion}.json`,
    replicaSchema: "murph.browser-vault-replica",
    runtimeRootKeyId: "udrk:runtime:test-root",
    schema: "murph.hosted-browser-vault-replica-ref.v1",
    sourceBundleHash,
  };
}

function mockImmediateBrowserVaultReplicaBuild(): void {
  vi.doMock(
    "@murphai/query/browser-replica-server",
    async (importOriginal) => {
      const actual = await importOriginal<
        typeof import("@murphai/query/browser-replica-server")
      >();
      return {
        ...actual,
        async createBrowserVaultReplica(
          input: Parameters<typeof actual.createBrowserVaultReplica>[0],
        ) {
          const { signal: _signal, ...uncancelledInput } = input;
          return await actual.createBrowserVaultReplica(uncancelledInput);
        },
      };
    },
  );
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  return value;
}

function requireNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number.`);
  }
  return value;
}

it("reports the ledger family and line of an unreadable refresh without publishing", async () => {
  const { refreshHostedBrowserVaultReplicaFromRuntime } = await import("../src/hosted-runtime/browser-vault-replica.ts");
  const root = await mkdtemp(path.join(os.tmpdir(), "ledger-refresh-"));
  try {
    await writeVaultFile(root, "ledger/events/2026/2026-05.jsonl", "\n{");
    const publishRef = vi.fn(), write = vi.fn();
    const refresh = await refreshHostedBrowserVaultReplicaFromRuntime({
      vaultRoot: root, workspace: createWorkspaceState(),
      platform: createPlatform({ browserVaultReplicaPort: { publishRef, write } }),
    });
    expect(refresh).toEqual({ status: "refresh_failed", ledgerFamily: "events", lineNumber: 2 });
    expect(write).not.toHaveBeenCalled();
    expect(publishRef).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

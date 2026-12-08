import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeVault, readIntegrationIngestEntries } from "@murphai/core";
import { ContractValidationError } from "@murphai/contracts/validation-error";
import { ZodError } from "@murphai/contracts/zod-runtime";
import { describe, expect, it } from "vitest";

import {
  createImporters,
  OURA_DEVICE_PROVIDER_DESCRIPTOR,
  WHOOP_DEVICE_PROVIDER_DESCRIPTOR,
  prepareDeviceProviderSnapshotImport,
} from "@murphai/importers";

describe("prepareDeviceProviderSnapshotImport", () => {
  it.for([
    { provider: "whoop", accountId: 421, sleeps: [], workouts: [], recoveries: [] },
    { provider: "oura", accountId: "sensor-fixture", workouts: [] },
  ])("the default importer records an empty $provider snapshot without optional ingest metadata", async (fixture, { onTestFinished }) => {
    const vaultRoot = await mkdtemp(join(tmpdir(), "murph-device-import-"));
    onTestFinished(() => rm(vaultRoot, { recursive: true, force: true }));
    await initializeVault({ vaultRoot });

    const { provider, ...snapshot } = fixture;
    await createImporters().importDeviceProviderSnapshot({
      provider,
      vaultRoot,
      snapshot: { ...snapshot, importedAt: "2025-11-02T11:00:00Z" },
    });
    const entries = await readIntegrationIngestEntries(vaultRoot);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.record).toMatchObject({
      provider, accountId: String(snapshot.accountId), source: "device", counts: { eventCount: 0, sampleCount: 0 },
    });
  });

  it("preserves schema issue details as the cause when top-level input validation fails", async () => {
    try {
      await prepareDeviceProviderSnapshotImport({
        snapshot: {},
      });
      expect.unreachable("expected validation to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ContractValidationError);
      expect((error as Error).message).toBe("provider must be a string");
      expect((error as Error).cause).toBeInstanceOf(ZodError);
      expect(((error as Error).cause as ZodError).issues[0]).toMatchObject({
        message: "provider must be a string",
        path: ["provider"],
      });
    }
  });

  it("rejects malformed complete source-day authority", async () => {
    const snapshot = {
      accountId: "whoop-user",
      importedAt: "2026-04-08T00:00:00.000Z",
      recoveries: [],
      sleeps: [],
      workouts: [],
    };

    await expect(prepareDeviceProviderSnapshotImport({
      completeSourceDay: {
        connectionId: "connection-test",
        dayKey: "2026-02-30",
        resources: ["stress_level"],
        revisionAt: "2026-04-08T00:00:00.000Z",
        timeZone: "UTC",
      },
      provider: "whoop",
      snapshot,
    })).rejects.toBeInstanceOf(ContractValidationError);
    await expect(prepareDeviceProviderSnapshotImport({
      completeSourceDay: {
        connectionId: "connection-test",
        dayKey: "2026-04-08",
        resources: ["stress_level"],
        revisionAt: "2026-04-08T00:00:00",
        timeZone: "UTC",
      },
      provider: "whoop",
      snapshot,
    })).rejects.toBeInstanceOf(ContractValidationError);
  });

  it("rejects malformed Oura collection fields instead of silently dropping them", async () => {
    await expect(
      prepareDeviceProviderSnapshotImport({
        provider: "oura",
        snapshot: {
          accountId: "oura-user",
          importedAt: "2026-04-08T00:00:00.000Z",
          workouts: {
            id: "workout-1",
          },
        },
      }),
    ).rejects.toBeInstanceOf(ZodError);
  });

  it("rejects malformed WHOOP collection fields instead of silently dropping them", async () => {
    await expect(
      prepareDeviceProviderSnapshotImport({
        provider: "whoop",
        snapshot: {
          accountId: "whoop-user",
          importedAt: "2026-04-08T00:00:00.000Z",
          sleeps: {
            id: "sleep-1",
          },
        },
      }),
    ).rejects.toBeInstanceOf(ZodError);
  });

  it("marks Oura and WHOOP snapshot parsers as schema-validated", () => {
    expect(OURA_DEVICE_PROVIDER_DESCRIPTOR.normalization.snapshotParser).toBe("schema");
    expect(WHOOP_DEVICE_PROVIDER_DESCRIPTOR.normalization.snapshotParser).toBe("schema");
  });
});

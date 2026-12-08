import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as corePort from "@murphai/core"
import { initializeVault } from "@murphai/core"
import { importDeviceProviderSnapshot } from "@murphai/importers"
import { readVault } from "@murphai/query"
import { createBrowserVaultReplica } from "@murphai/query/browser"
import { readBrowserVaultReplicaSource } from "@murphai/query/browser-replica-server"
import { expect, test } from "vitest"

import { editWorkoutRecord, importWorkoutCsv } from "../src/workouts.js"

// The browser replica's strength sessions feed Murph Age. These cases write through the real import and
// edit paths so a session's date, provider and type are the ones a member's vault would hold.

test("publishes Strong and Hevy CSV sessions on their workout dates", async () => {
  const root = await mkdtemp(join(tmpdir(), "strength-csv-"));
  const vaultRoot = join(root, "vault");
  try {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    for (const [provider, date] of [["strong", "2026-11-12"], ["hevy", "2026-11-14"]] as const) {
      const file = join(root, provider + ".csv");
      await writeFile(file, "Workout Name,Date,Exercise Name,Duration,Set Order,Reps\n" +
        `Session,${date} 14:30:00,Row,0:37:00,1,8\n`);
      const result = await importWorkoutCsv({ vault: vaultRoot, file, source: provider });
      expect(result.createdCount).toBe(1);
    }
    const publication = await createBrowserVaultReplica({
      ...await readBrowserVaultReplicaSource(vaultRoot), generatedAt: "2026-11-20T12:00:00Z",
      sourceBundleHash: "d".repeat(64),
    });
    expect(publication.strengthSessions?.map(({ date, provider, minutes }) => [date, provider, minutes]))
      .toEqual([["2026-11-12", "strong", 37], ["2026-11-14", "hevy", 37]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("honors the canonical Junction workout type across imports, note edits and type edits", async () => {
  const vaultRoot = await mkdtemp(join(tmpdir(), "strength-sports-"));
  try {
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const workouts = [
      { provider: "strava", sport_name: "Cardio", name: "WeightTraining" },
      { provider: "apple_health_kit", sport_name: "Other", name: "Traditional Strength Training" },
      { provider: "strava", sport_name: "WeightTraining", name: "Afternoon session" },
      { provider: "apple_health_kit", sport_name: "Functional Strength Training", name: "Morning session" },
      { provider: "strava", activity_type: "strength_training", name: "Studio class" },
      { provider: "strava", sport_name: "Other", name: "Strength training" },
      { provider: "strava", sport_name: "Cycling", name: "Easy ride" },
    ];
    await importDeviceProviderSnapshot({ provider: "junction", vaultRoot, snapshot: {
      importedAt: "2026-11-19T12:00:00Z", summaries: { workouts: workouts.map(({ provider, ...fields }, i) => ({
        ...fields, id: "sport-" + i, source: { provider, type: "wearable" },
        start: `2026-11-${10+i}T14:00:00Z`, end: `2026-11-${10+i}T14:35:00Z`,
      })) },
    } }, { corePort });
    const creditedDates = async () => (await createBrowserVaultReplica({
      ...await readBrowserVaultReplicaSource(vaultRoot), generatedAt: "2026-11-20T12:00:00Z",
      sourceBundleHash: "b".repeat(64),
    })).strengthSessions?.map(row => row.date);
    // Junction files a generic sport under its title, so all six strength records count; the ride does not.
    const expected = ["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14", "2026-11-15"];
    expect(await creditedDates()).toEqual(expected);
    const { events } = await readVault(vaultRoot);
    const edit = (date: string, field: string) => editWorkoutRecord({
      vault: vaultRoot, lookup: events.find(e => e.date === date && e.kind === "activity_session")!.entityId,
      set: [field],
    });
    await edit("2026-11-12", "workout.sessionNote=Adjusted rest breaks");
    expect(await creditedDates()).toEqual(expected);
    await edit("2026-11-12", "activityType=running");
    await edit("2026-11-16", "activityType=strength-training");
    await edit("2026-11-15", "activityType=other"); // The member's correction wins over the lifting title.
    expect(await creditedDates()).toEqual(["2026-11-10", "2026-11-11", "2026-11-13", "2026-11-14", "2026-11-16"]);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

import { brotliCompressSync } from "node:zlib";
import { execFile } from "node:child_process";
import { createCipheriv, createHash } from "node:crypto";
import { access, chmod, link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

import { describe, expect, it, vi } from "vitest";
import { CURRENT_VAULT_FORMAT_VERSION } from "@murphai/contracts";
import {
  archiveClosedEventLedgerShards,
  importEventBatch,
  buildIntegrationEvidencePart,
  buildIntegrationIngestRecord,
  readIntegrationIngestEntries,
  withIntegrationIngestMaterializer,
  initializeVault,
  readEvent,
  upsertEvent,
} from "@murphai/core";

import {
  buildHostedWorkspaceSnapshotV2Aad,
  decodeHostedWorkspaceSnapshotV2DataKey,
  encodeHostedWorkspaceSnapshotV2DataKey,
  HOSTED_WORKSPACE_SNAPSHOT_COMPRESSION,
  HOSTED_WORKSPACE_SNAPSHOT_ENCRYPTION_SCHEME,
  HOSTED_WORKSPACE_SNAPSHOT_MAX_SINGLE_PART_BYTES,
  HOSTED_WORKSPACE_SNAPSHOT_MAX_TOTAL_PLAIN_BYTES,
  HOSTED_WORKSPACE_SNAPSHOT_REF_SCHEMA,
  HOSTED_WORKSPACE_SNAPSHOT_UPLOAD_KIND,
  serializeHostedWorkspaceSnapshotV2Aad,
  type HostedWorkspaceSnapshotV2Aad,
  type HostedWorkspaceSnapshotV2Ref,
} from "@murphai/hosted-execution/workspace-snapshot-v2";
import {
  getQueryProjectionStatus,
  listBloodTests,
  listMetricPoints,
  searchVaultRuntime,
  summarizeWearableSourceHealthRuntime,
  rebuildQueryProjection,
} from "@murphai/query";
import {
  collectHostedWorkspaceSnapshotArchivePlan,
  QUERY_PROJECTION_SECTION_RELATIVE_PATHS,
  resolveHostedMediaReferenceCataloguePath,
  HOSTED_MEDIA_REFS_SCHEMA,
} from "@murphai/runtime-state/node";
import {
  buildHostedWorkspaceSnapshotZstdArgs,
  createEncryptedWorkspaceSnapshotFile,
  type EncryptedWorkspaceSnapshotFile,
  restoreEncryptedWorkspaceSnapshot,
  restoreEncryptedWorkspaceSnapshotFromEncryptedStream,
  type WorkspaceSnapshotArchiveEntryInput,
} from "../src/workspace-snapshot-local.js";
import { readHostedWorkspaceSnapshotProcessFailureDiagnostics } from "../src/workspace-snapshot-process-diagnostics.ts";

const execFileAsync = promisify(execFile);

describe("workspace snapshot process pipes", () => {
  it("uses zstd level 3 for ordinary snapshots and falls back to level 9 near the encrypted cap", () => {
    const cap = HOSTED_WORKSPACE_SNAPSHOT_MAX_SINGLE_PART_BYTES;
    expect(buildHostedWorkspaceSnapshotZstdArgs({
      maxEncryptedBytes: cap,
      totalPlainBytes: 64 * 1024 * 1024,
    })).toEqual(["-3", "--long=27", "--no-progress", "-T2"]);
    expect(buildHostedWorkspaceSnapshotZstdArgs({
      maxEncryptedBytes: cap,
      totalPlainBytes: Math.floor(cap * 0.5) - 1,
    })).toEqual(["-3", "--long=27", "--no-progress", "-T2"]);
    expect(buildHostedWorkspaceSnapshotZstdArgs({
      maxEncryptedBytes: cap,
      totalPlainBytes: Math.floor(cap * 0.5),
    })).toEqual(["-9", "--long=27", "--no-progress", "-T2"]);
    expect(buildHostedWorkspaceSnapshotZstdArgs({
      maxEncryptedBytes: cap,
      totalPlainBytes: cap - 1024,
    })).toEqual(["-9", "--long=27", "--no-progress", "-T2"]);
  });
});

describe("workspace snapshot local restore", () => {
  it.each([
    {
      label: "stale",
      contents: JSON.stringify({
        schema: "murph.hosted-workspace-skipped-inline-files.v1",
        files: [{ path: "missing.md", root: "vault", sha256: "0".repeat(64), size: 1 }],
      }),
    },
    { label: "malformed", contents: "{invalid-json" },
  ])("ignores $label skipped-inline cache manifests during archive planning", async ({ contents }) => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "hosted-workspace-skipped-inline-cache-"));
    const durableRoot = path.join(tempRoot, "durable");
    const vaultRoot = path.join(durableRoot, "vault");
    const manifestRelativePath = ".runtime/cache/hosted-skipped-inline-files.json";
    const manifestPath = path.join(vaultRoot, manifestRelativePath);

    try {
      await mkdir(path.dirname(manifestPath), { recursive: true });
      await writeFile(manifestPath, contents, "utf8");
      await writeFile(path.join(vaultRoot, "note.md"), "keep me\n", "utf8");

      const archivePlan = await collectHostedWorkspaceSnapshotArchivePlan({ durableRoot, vaultRoot });

      expect(archivePlan.entries.some((entry) =>
        entry.root === "vault" && entry.relativePath === manifestRelativePath
      )).toBe(false);
      expect(archivePlan.entries.some((entry) =>
        entry.root === "vault" && entry.relativePath === "note.md"
      )).toBe(true);
      expect(await readFile(manifestPath, "utf8")).toBe(contents);
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("omits explicitly excluded vault paths from encrypted archive planning", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "hosted-workspace-excluded-path-"));
    const durableRoot = path.join(tempRoot, "durable");
    const vaultRoot = path.join(durableRoot, "vault");
    const videoRelativePath =
      "raw/inbox/linq/synthetic/attachments/01__clip.mp4";

    try {
      await mkdir(path.dirname(path.join(vaultRoot, videoRelativePath)), {
        recursive: true,
      });
      await writeFile(
        path.join(vaultRoot, videoRelativePath),
        "synthetic-video-bytes",
        "utf8",
      );
      await writeFile(path.join(vaultRoot, "note.md"), "keep me\n", "utf8");

      const archivePlan = await collectHostedWorkspaceSnapshotArchivePlan({
        durableRoot,
        excludedVaultPaths: [videoRelativePath],
        vaultRoot,
      });

      expect(archivePlan.entries.some((entry) =>
        entry.root === "vault" && entry.relativePath === videoRelativePath
      )).toBe(false);
      expect(archivePlan.entries.some((entry) =>
        entry.root === "vault" && entry.relativePath === "note.md"
      )).toBe(true);
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("restores archived closed events with reduced uncompressed snapshot size", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-event-archive-"));
    const sourceDurableRoot = path.join(tempRoot, "source", "durable");
    const sourceVaultRoot = path.join(sourceDurableRoot, "vault");
    const restoredDurableRoot = path.join(tempRoot, "restored", "durable");
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const encodedDataKey = encodeHostedWorkspaceSnapshotV2DataKey(dataKey);

    try {
      await initializeVault({
        createdAt: "2026-01-01T00:00:00.000Z",
        vaultRoot: sourceVaultRoot,
      });
      const historicalEvents = [];
      for (let index = 0; index < 24; index += 1) {
        historicalEvents.push(await upsertEvent({
          payload: {
            kind: "note",
            note: `closed event history ${index} `.repeat(100),
            occurredAt: `2026-01-12T09:${String(index).padStart(2, "0")}:00.000Z`,
            title: `Historical event ${index}`,
          },
          vaultRoot: sourceVaultRoot,
        }));
      }

      const receiptIdentity = { runId: "synthetic-restore", connectionId: "synthetic-source", inputDigest: "a".repeat(64),
        unit: { kind: "retrieval" as const, batch: 0, generation: 1 } };
      const clinical = await importEventBatch({ vaultRoot: sourceVaultRoot, apply: true, receiptIdentity,
        decisions: [{ action: "upsert", payload: { kind: "note", occurredAt: "2026-01-12T10:00:00Z", title: "Synthetic record",
          note: "Synthetic evidence.", externalRef: { system: "synthetic", resourceType: "observation", resourceId: "fixture" } } }] });
      expect(clinical.receipt?.changes).toHaveLength(1);

      const baselineSnapshotId = "snapshot_event_archive_before";
      const baselineObjectKey =
        `users/member_test/workspace-snapshots/${baselineSnapshotId}.snapshot.enc`;
      const baselineAad = buildHostedWorkspaceSnapshotV2Aad({
        objectKey: baselineObjectKey,
        snapshotId: baselineSnapshotId,
        userId: "member_test",
      });
      const baselinePlan = await collectHostedWorkspaceSnapshotArchivePlan({
        durableRoot: sourceDurableRoot,
        vaultRoot: sourceVaultRoot,
      });
      const baseline = await createEncryptedWorkspaceSnapshotFile({
        aad: baselineAad,
        archiveEntries: baselinePlan.entries,
        dataKey: encodedDataKey,
        durableRoot: sourceDurableRoot,
        ivBase64: Buffer.from(
          Uint8Array.from({ length: 12 }, (_, index) => index + 10),
        ).toString("base64url"),
        maxEncryptedBytes: 16 * 1024 * 1024,
        outputDir: path.join(tempRoot, "baseline-scratch"),
      });

      await expect(archiveClosedEventLedgerShards({
        now: new Date("2026-02-01T00:00:00.000Z"),
        vaultRoot: sourceVaultRoot,
      })).resolves.toMatchObject({ archivedShardCount: 1, blockedShardCount: 0 });

      const archivedSnapshotId = "snapshot_event_archive_after_";
      const archivedObjectKey =
        `users/member_test/workspace-snapshots/${archivedSnapshotId}.snapshot.enc`;
      const archivedAad = buildHostedWorkspaceSnapshotV2Aad({
        objectKey: archivedObjectKey,
        snapshotId: archivedSnapshotId,
        userId: "member_test",
      });
      const archivedPlan = await collectHostedWorkspaceSnapshotArchivePlan({
        durableRoot: sourceDurableRoot,
        vaultRoot: sourceVaultRoot,
      });
      const archived = await createEncryptedWorkspaceSnapshotFile({
        aad: archivedAad,
        archiveEntries: archivedPlan.entries,
        dataKey: encodedDataKey,
        durableRoot: sourceDurableRoot,
        ivBase64: Buffer.from(
          Uint8Array.from({ length: 12 }, (_, index) => index + 30),
        ).toString("base64url"),
        maxEncryptedBytes: 16 * 1024 * 1024,
        outputDir: path.join(tempRoot, "archived-scratch"),
      });

      expect(archived.totalPlainBytes).toBeLessThan(baseline.totalPlainBytes);
      // Per-shard compression reduces extraction bytes, but can prevent zstd
      // from sharing matches across shards. Encrypted size is not monotonic.

      await restoreEncryptedWorkspaceSnapshot({
        dataKey: encodedDataKey,
        durableRoot: restoredDurableRoot,
        encryptedFilePath: archived.encryptedFilePath,
        ref: createHostedWorkspaceSnapshotTestRef({
          aad: archivedAad,
          encrypted: archived,
          objectKey: archivedObjectKey,
          snapshotId: archivedSnapshotId,
          userId: "member_test",
        }),
      });
      const replay = await importEventBatch({ vaultRoot: path.join(restoredDurableRoot, "vault"),
        apply: true, receiptIdentity, decisions: [] });
      expect(replay.receipt).toEqual(clinical.receipt);
      for (const [index, historicalEvent] of historicalEvents.entries()) {
        await expect(readEvent({
          eventId: historicalEvent.eventId,
          vaultRoot: path.join(restoredDurableRoot, "vault"),
        })).resolves.toMatchObject({
          event: {
            title: `Historical event ${index}`,
            note: `closed event history ${index} `.repeat(100).trim(),
          },
        });
      }
    } finally {
      dataKey.fill(0);
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("round-trips selected portable workspace state and Codex continuity", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-local-test-"));
    const sourceDurableRoot = path.join(tempRoot, "source", "durable");
    const sourceVaultRoot = path.join(sourceDurableRoot, "vault");
    const sourceOperatorHomeRoot = path.join(sourceDurableRoot, "home");
    const restoredDurableRoot = path.join(tempRoot, "restored", "durable");
    const providerSessionId = "00000000-0000-4000-8000-000000000071";
    const rolloutRelativePath =
      `sessions/2026/05/20/rollout-2026-05-20T01-02-03-${providerSessionId}.jsonl`;
    const snapshotId = "snapshot_round_trip";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_round_trip.snapshot.enc";
    const userId = "member_123";
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const retainedDeviceSyncWakeState = {
      schema: "murph.hosted-system-mailbox-state.v1",
      schemaVersion: 1,
      value: {
        pending: [{
          attemptCount: 1,
          itemId: "mailbox_item_device_sync_exact_retry",
          lastAttemptAt: "2026-05-20T01:02:03.000Z",
          lastErrorCode: null,
          lastErrorMessage: null,
          mailboxDedupeKey: "device-sync.wake:exact-retry",
          mailboxLaneSeq: "7",
          nextAttemptAt: "2026-05-20T01:02:18.000Z",
          occurredAt: "2026-05-20T01:02:03.000Z",
          postCheckpointRecord: null,
          requestId: null,
          routeAction: "run-device-sync-wake",
          status: "pending",
          wake: {
            connectionId: "dsc_exact_retry",
            eventId: "device-sync.wake:exact-retry",
            expectedConnectedAt: "2026-05-20T01:02:03.000Z",
            hint: {
              jobs: [{
                dedupeKey: "initial-history",
                kind: "resource",
                maxAttempts: 5,
                payload: {
                  windowEnd: "2026-05-20T01:02:03.000Z",
                  windowStart: "2025-11-21T01:02:03.000Z",
                },
              }],
            },
            kind: "device-sync.wake",
            occurredAt: "2026-05-20T01:02:03.000Z",
            provider: "oura",
            reason: "connected",
            userId,
          },
        }],
      },
    };

    try {
      await mkdir(path.join(sourceVaultRoot, ".runtime", "operations", "assistant", "sessions"), {
        recursive: true,
      });
      await mkdir(path.join(sourceVaultRoot, ".runtime", "operations", "assistant", "state"), {
        recursive: true,
      });
      await mkdir(path.join(sourceVaultRoot, ".runtime", "operations", "device-sync"), {
        recursive: true,
      });
      await mkdir(path.join(sourceVaultRoot, ".runtime", "projections"), { recursive: true });
      await mkdir(path.join(sourceVaultRoot, ".runtime", "cache"), { recursive: true });
      await mkdir(path.join(sourceVaultRoot, ".git"), { recursive: true });
      await mkdir(path.join(sourceVaultRoot, "derived", "vault-share"), { recursive: true });
      await mkdir(path.join(sourceVaultRoot, "derived", "vault-share-notes"), { recursive: true });
      await mkdir(path.join(sourceVaultRoot, "vault-share"), { recursive: true });
      await mkdir(path.join(sourceOperatorHomeRoot, ".codex-hosted", path.dirname(rolloutRelativePath)), {
        recursive: true,
      });
      await mkdir(path.join(sourceOperatorHomeRoot, ".codex-hosted", "cache"), { recursive: true });
      await writeFile(path.join(sourceVaultRoot, "note.md"), "selected workspace\n", "utf8");
      await writeFile(
        path.join(sourceVaultRoot, ".runtime", "operations", "assistant", "sessions", "session.json"),
        JSON.stringify({
          resumeState: {
            codexRolloutRelativePath: rolloutRelativePath,
            providerSessionId,
            resumeRouteId: "route-ready",
          },
        }) + "\n",
        "utf8",
      );
      await writeFile(
        path.join(
          sourceVaultRoot,
          ".runtime",
          "operations",
          "assistant",
          "state",
          "group-participant-display-names.json",
        ),
        "portable participant display-name cache\n",
        "utf8",
      );
      await writeFile(
        path.join(
          sourceVaultRoot,
          ".runtime",
          "operations",
          "assistant",
          "hosted-system-mailbox.json",
        ),
        `${JSON.stringify(retainedDeviceSyncWakeState)}\n`,
        "utf8",
      );
      await writeFile(
        path.join(sourceVaultRoot, ".runtime", "operations", "device-sync", "state.sqlite"),
        "machine-local device sync execution cache\n",
        "utf8",
      );
      await writeFile(path.join(sourceVaultRoot, ".runtime", "projections", "query-entities.sqlite"), "projection\n", "utf8");
      await writeFile(path.join(sourceVaultRoot, ".runtime", "projections", "query-metrics.sqlite"), "projection-metrics\n", "utf8");
      await writeFile(path.join(sourceVaultRoot, ".runtime", "projections", "query-wearables.sqlite"), "projection-wearables\n", "utf8");
      await writeFile(path.join(sourceVaultRoot, ".runtime", "projections", "query.sqlite"), "projection-wearables\n", "utf8");
      await writeFile(path.join(sourceVaultRoot, ".runtime", "projections", "query.sqlite-wal"), "projection-wearables\n", "utf8");
      await writeFile(path.join(sourceVaultRoot, ".runtime", "projections", "query.sqlite-shm"), "projection-wearables\n", "utf8");
      await writeFile(path.join(sourceVaultRoot, ".runtime", "projections", "query-entities.sqlite.tmp"), "projection-wearables\n", "utf8");
      await writeFile(path.join(sourceVaultRoot, ".runtime", "projections", "query-metrics.sqlite.tmp"), "projection-wearables\n", "utf8");
      await writeFile(path.join(sourceVaultRoot, ".runtime", "projections", "query-wearables.sqlite.tmp"), "projection-wearables\n", "utf8");
      await writeFile(path.join(sourceVaultRoot, ".runtime", "projections", "inboxd.sqlite"), "other-projection\n", "utf8");
      await writeFile(path.join(sourceVaultRoot, ".runtime", "cache", "cache.txt"), "cache\n", "utf8");
      await writeFile(path.join(sourceVaultRoot, ".git", "config"), "git config\n", "utf8");
      await writeFile(
        path.join(sourceVaultRoot, "derived", "vault-share", "projections.json"),
        "legacy derived share\n",
        "utf8",
      );
      await writeFile(
        path.join(sourceVaultRoot, "vault-share", "projections.json"),
        "abandoned direct-child share\n",
        "utf8",
      );
      await writeFile(
        path.join(sourceVaultRoot, "derived", "vault-share-notes", "keep.md"),
        "unrelated sibling\n",
        "utf8",
      );
      await writeFile(
        path.join(sourceOperatorHomeRoot, ".codex-hosted", rolloutRelativePath),
        "{\"type\":\"rollout\"}\n",
        "utf8",
      );
      await writeFile(
        path.join(sourceOperatorHomeRoot, ".codex-hosted", "cache", "runtime-cache.txt"),
        "runtime cache\n",
        "utf8",
      );

      const aad = buildHostedWorkspaceSnapshotV2Aad({
        objectKey,
        snapshotId,
        userId,
      });
      const archivePlan = await collectHostedWorkspaceSnapshotArchivePlan({
        durableRoot: sourceDurableRoot,
        operatorHomeRoot: sourceOperatorHomeRoot,
        vaultRoot: sourceVaultRoot,
      });
      expect(archivePlan.entries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          archivePath: "vault/.runtime/operations/assistant/hosted-system-mailbox.json",
          kind: "file",
        }),
        expect.objectContaining({
          archivePath:
            "vault/.runtime/operations/assistant/state/group-participant-display-names.json",
          kind: "file",
        }),
        expect.objectContaining({
          archivePath: "vault/derived/vault-share/projections.json",
          kind: "file",
        }),
        expect.objectContaining({
          archivePath: "vault/vault-share/projections.json",
          kind: "file",
        }),
      ]));
      expect(archivePlan.entries).not.toEqual(expect.arrayContaining([
        expect.objectContaining({
          archivePath: "vault/.runtime/operations/device-sync/state.sqlite",
        }),
      ]));
      const encrypted = await createEncryptedWorkspaceSnapshotFile({
        aad,
        archiveEntries: archivePlan.entries,
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot: sourceDurableRoot,
        ivBase64: Buffer.from(Uint8Array.from({ length: 12 }, (_, index) => index + 10))
          .toString("base64url"),
        maxEncryptedBytes: 16 * 1024 * 1024,
        outputDir: path.join(tempRoot, "scratch"),
      });
      const ref = createHostedWorkspaceSnapshotTestRef({
        aad,
        encrypted,
        objectKey,
        snapshotId,
        userId,
      });

      const restoreTimings = await restoreEncryptedWorkspaceSnapshot({
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot: restoredDurableRoot,
        encryptedFilePath: encrypted.encryptedFilePath,
        ref,
      });

      for (const key of [
        "decryptMs",
        "archiveExtractMs",
        "durableRootReplaceMs",
        "cleanupMs",
        "extractMs",
      ] as const) {
        expect(typeof restoreTimings[key]).toBe("number");
        expect(Number.isFinite(restoreTimings[key])).toBe(true);
        expect(restoreTimings[key]).toBeGreaterThanOrEqual(0);
      }

      const restoredVaultRoot = path.join(restoredDurableRoot, "vault");
      const restoredOperatorHomeRoot = path.join(restoredDurableRoot, "home");
      await expect(readFile(path.join(restoredVaultRoot, "note.md"), "utf8"))
        .resolves.toBe("selected workspace\n");
      await expect(readFile(
        path.join(
          restoredVaultRoot,
          ".runtime",
          "operations",
          "assistant",
          "hosted-system-mailbox.json",
        ),
        "utf8",
      )).resolves.toBe(`${JSON.stringify(retainedDeviceSyncWakeState)}\n`);
      await expect(readFile(
        path.join(
          restoredVaultRoot,
          ".runtime",
          "operations",
          "assistant",
          "state",
          "group-participant-display-names.json",
        ),
        "utf8",
      )).resolves.toBe("portable participant display-name cache\n");
      await expect(access(
        path.join(restoredVaultRoot, ".runtime", "operations", "device-sync", "state.sqlite"),
      )).rejects.toThrow();
      await expect(readFile(
        path.join(restoredVaultRoot, "derived", "vault-share-notes", "keep.md"),
        "utf8",
      )).resolves.toBe("unrelated sibling\n");
      await expect(readFile(path.join(restoredOperatorHomeRoot, ".codex-hosted", rolloutRelativePath), "utf8"))
        .resolves.toBe("{\"type\":\"rollout\"}\n");
      await expect(access(path.join(restoredVaultRoot, "derived", "vault-share")))
        .rejects.toThrow();
      await expect(access(path.join(restoredVaultRoot, "vault-share")))
        .rejects.toThrow();
      await expect(readFile(path.join(restoredVaultRoot, ".runtime", "projections", "query-entities.sqlite"), "utf8"))
        .resolves.toBe("projection\n");
      await expect(readFile(path.join(restoredVaultRoot, ".runtime", "projections", "query-metrics.sqlite"), "utf8"))
        .resolves.toBe("projection-metrics\n");
      await expect(readFile(path.join(restoredVaultRoot, ".runtime", "projections", "query-wearables.sqlite"), "utf8"))
        .resolves.toBe("projection-wearables\n");
      for (const filename of ["query.sqlite", "query.sqlite-wal", "query.sqlite-shm", "query-entities.sqlite.tmp", "query-metrics.sqlite.tmp", "query-wearables.sqlite.tmp"]) {
        await expect(access(path.join(restoredVaultRoot, ".runtime/projections", filename))).rejects.toThrow();
      }
      await expect(access(path.join(restoredVaultRoot, ".runtime", "projections", "inboxd.sqlite")))
        .rejects.toThrow();
      await expect(access(path.join(restoredVaultRoot, ".runtime", "cache", "cache.txt")))
        .rejects.toThrow();
      await expect(access(path.join(restoredVaultRoot, ".git", "config"))).rejects.toThrow();
      await expect(access(path.join(restoredOperatorHomeRoot, ".codex-hosted", "cache", "runtime-cache.txt")))
        .rejects.toThrow();
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });

  it.each(["sections", "legacy"] as const)("restores fractional-mtime query evidence from %s files", async (layout) => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-query-projection-"));
    const sourceDurableRoot = path.join(tempRoot, "source", "durable");
    const sourceVaultRoot = path.join(sourceDurableRoot, "vault");
    const sourceOperatorHomeRoot = path.join(sourceDurableRoot, "home");
    const restoredDurableRoot = path.join(tempRoot, "restored", "durable");
    const vaultManifestPath = path.join(sourceVaultRoot, "vault.json");
    const eventPath = path.join(sourceVaultRoot, "ledger", "events", "2026", "2026-04.jsonl");
    const snapshotId = "snapshot_query_projection_fresh";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_query_projection_fresh.snapshot.enc";
    const userId = "member_123";
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 41);

    try {
      await mkdir(path.dirname(eventPath), { recursive: true });
      await mkdir(sourceOperatorHomeRoot, { recursive: true });
      await writeFile(
        vaultManifestPath,
        `${JSON.stringify({
          formatVersion: CURRENT_VAULT_FORMAT_VERSION,
          vaultId: "vault_01K72NVW6Z4QK8VYAVX7GT7S4B",
          createdAt: "2026-04-07T00:00:00.000Z",
          title: "Query projection restore fixture",
          timezone: "UTC",
        })}\n`,
        "utf8",
      );
      await writeFile(
        eventPath,
        `${JSON.stringify({
          schemaVersion: "murph.event.v1",
          id: "evt_01K72NW6HB9Y8M6W6VNZG4TF4M",
          kind: "test",
          occurredAt: "2026-04-07T08:15:00.000Z",
          recordedAt: "2026-04-07T08:15:00.000Z",
          dayKey: "2026-04-07",
          source: "import",
          title: "Cardiometabolic panel",
          testCategory: "blood",
          testName: "cardiometabolic_panel",
          resultStatus: "normal",
          results: [{
            analyte: "Apolipoprotein B",
            biomarkerSlug: "apob",
            value: 87,
            unit: "mg/dL",
            flag: "normal",
          }],
        })}\n`,
        "utf8",
      );

      const fractionalMtimeSeconds = 1_777_000_000.123;
      await utimes(vaultManifestPath, fractionalMtimeSeconds, fractionalMtimeSeconds);
      await utimes(eventPath, fractionalMtimeSeconds + 0.25, fractionalMtimeSeconds + 0.25);
      expect((await stat(eventPath)).mtimeMs % 1_000).not.toBe(0);

      await rebuildQueryProjection(sourceVaultRoot);
      const sectionPaths = Object.values(QUERY_PROJECTION_SECTION_RELATIVE_PATHS);
      const sourceStatus = await getQueryProjectionStatus(sourceVaultRoot);
      expect(sourceStatus.fresh).toBe(true);
      const beforeWearables = await Promise.all(sectionPaths.slice(0, 2).map(file => readFile(path.join(sourceVaultRoot, file))));
      // Republish only wearables with the same canonical evidence.
      await rm(path.join(sourceVaultRoot, QUERY_PROJECTION_SECTION_RELATIVE_PATHS.wearables));
      await summarizeWearableSourceHealthRuntime(sourceVaultRoot);
      expect(await Promise.all(sectionPaths.slice(0, 2).map(file => readFile(path.join(sourceVaultRoot, file))))).toEqual(beforeWearables);
      const sectionBytes = await Promise.all(sectionPaths.map(file => readFile(path.join(sourceVaultRoot, file))));
      const legacyPath = path.join(sourceVaultRoot, ".runtime/projections/query.sqlite");
      const legacy = new DatabaseSync(legacyPath);
      try { legacy.exec("CREATE TABLE legacy (value TEXT); INSERT INTO legacy VALUES ('synthetic old cache'); PRAGMA user_version = 38"); }
      finally { legacy.close(); }
      const legacyBytes = await readFile(legacyPath);
      for (const file of sectionPaths) await writeFile(path.join(sourceVaultRoot, file + ".tmp"), "unfinished build");
      for (const suffix of ["-wal", "-shm"]) await writeFile(legacyPath + suffix, "obsolete sidecar");
      const aad = buildHostedWorkspaceSnapshotV2Aad({ objectKey, snapshotId, userId });
      const archivePlan = await collectHostedWorkspaceSnapshotArchivePlan({
        durableRoot: sourceDurableRoot,
        operatorHomeRoot: sourceOperatorHomeRoot,
        vaultRoot: sourceVaultRoot,
      });
      const expectedQueryEntries = sectionPaths.map(file => `vault/${file}`).sort();
      expect(archivePlan.entries.filter(entry => entry.archivePath.startsWith("vault/.runtime/projections/query"))
        .map(entry => entry.archivePath).sort()).toEqual(expectedQueryEntries);
      // Model the old producer's explicit allowlist; restore admission must still
      // accept that authenticated archive even though new snapshots omit it.
      const archiveEntries = layout === "sections" ? archivePlan.entries : [
        ...archivePlan.entries.filter(entry => !expectedQueryEntries.includes(entry.archivePath)),
        ...await withPlannedStats([
          { absolutePath: legacyPath, archivePath: "vault/.runtime/projections/query.sqlite", kind: "file" },
        ]),
      ];
      const encrypted = await createEncryptedWorkspaceSnapshotFile({
        aad,
        archiveEntries,
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot: sourceDurableRoot,
        ivBase64: Buffer.from(Uint8Array.from({ length: 12 }, (_, index) => index + 30))
          .toString("base64url"),
        maxEncryptedBytes: 16 * 1024 * 1024,
        outputDir: path.join(tempRoot, "scratch"),
      });
      const ref = createHostedWorkspaceSnapshotTestRef({
        aad,
        encrypted,
        objectKey,
        snapshotId,
        userId,
      });

      await restoreEncryptedWorkspaceSnapshot({
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot: restoredDurableRoot,
        encryptedFilePath: encrypted.encryptedFilePath,
        ref,
      });

      const restoredVaultRoot = path.join(restoredDurableRoot, "vault");
      const restoredStatus = await getQueryProjectionStatus(restoredVaultRoot);
      if (layout === "sections") {
        expect(restoredStatus).toEqual(sourceStatus);
        expect(await Promise.all(sectionPaths.map(file => readFile(path.join(restoredVaultRoot, file))))).toEqual(sectionBytes);
        await expect(access(path.join(restoredVaultRoot, ".runtime/projections/query.sqlite"))).rejects.toThrow();
      } else {
        expect(restoredStatus.exists).toBe(false);
        expect(restoredStatus.fresh).toBe(false);
        for (const file of sectionPaths) await expect(access(path.join(restoredVaultRoot, file))).rejects.toThrow();
      }
      const projectionMtimesBefore = layout === "sections"
        ? await Promise.all(sectionPaths.map(async file => (await stat(path.join(restoredVaultRoot, file))).mtimeMs)) : [];
      await searchVaultRuntime(restoredVaultRoot, "Apolipoprotein");
      await listMetricPoints(restoredVaultRoot, { limit: 1 });
      await summarizeWearableSourceHealthRuntime(restoredVaultRoot);
      expect((await getQueryProjectionStatus(restoredVaultRoot)).fresh).toBe(true);
      const records = await listBloodTests(restoredVaultRoot, {
        limit: 1,
        text: "Apolipoprotein B",
      });
      expect(records).toHaveLength(1);
      expect(records[0]?.data.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ analyte: "Apolipoprotein B", value: 87 }),
      ]));
      if (layout === "sections") {
        expect(await Promise.all(sectionPaths.map(async file => (await stat(path.join(restoredVaultRoot, file))).mtimeMs))).toEqual(projectionMtimesBefore);
        expect(await Promise.all(sectionPaths.map(file => readFile(path.join(restoredVaultRoot, file))))).toEqual(sectionBytes);
      } else {
        expect(await readFile(path.join(restoredVaultRoot, ".runtime/projections/query.sqlite"))).toEqual(legacyBytes);
      }
      expect((await readdir(path.join(restoredVaultRoot, ".runtime/projections"))).sort()).toEqual([
        ...sectionPaths.map(file => path.basename(file)), ...(layout === "legacy" ? ["query.sqlite"] : []),
      ].sort());
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });

  it("keeps restore compatible with older ustar workspace archives", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-legacy-ustar-"));
    const sourceDurableRoot = path.join(tempRoot, "source", "durable");
    const restoredDurableRoot = path.join(tempRoot, "restored", "durable");
    const notePath = path.join(sourceDurableRoot, "vault", "note.md");
    const snapshotId = "snapshot_legacy_ustar";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_legacy_ustar.snapshot.enc";
    const userId = "member_123";
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 61);

    try {
      await mkdir(path.dirname(notePath), { recursive: true });
      await writeFile(notePath, "legacy workspace archive\n", "utf8");
      const aad = buildHostedWorkspaceSnapshotV2Aad({ objectKey, snapshotId, userId });
      const encrypted = await createLegacyUstarEncryptedSnapshot({
        aad,
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot: sourceDurableRoot,
        ivBase64: Buffer.from(Uint8Array.from({ length: 12 }, (_, index) => index + 50))
          .toString("base64url"),
        notePath,
        outputDir: path.join(tempRoot, "scratch"),
      });
      const ref = createHostedWorkspaceSnapshotTestRef({
        aad,
        encrypted,
        objectKey,
        snapshotId,
        userId,
      });

      await restoreEncryptedWorkspaceSnapshot({
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot: restoredDurableRoot,
        encryptedFilePath: encrypted.encryptedFilePath,
        ref,
      });

      await expect(readFile(path.join(restoredDurableRoot, "vault", "note.md"), "utf8"))
        .resolves.toBe("legacy workspace archive\n");
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });

  it("round-trips ordinary planned paths with spaces and long names", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-local-test-"));
    const sourceDurableRoot = path.join(tempRoot, "source", "durable");
    const sourceVaultRoot = path.join(sourceDurableRoot, "vault");
    const sourceOperatorHomeRoot = path.join(sourceDurableRoot, "home");
    const restoredDurableRoot = path.join(tempRoot, "restored", "durable");
    const longFileName =
      "2026-06-21 path with spaces and enough length to exercise tar list handling.md";
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 21);
    const snapshotId = "snapshot_ordinary_paths";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_ordinary_paths.snapshot.enc";
    const userId = "member_123";

    try {
      await mkdir(path.join(sourceVaultRoot, "journal", "2026"), { recursive: true });
      await mkdir(sourceOperatorHomeRoot, { recursive: true });
      await writeFile(
        path.join(sourceVaultRoot, "journal", "2026", longFileName),
        "ordinary planned path\n",
        "utf8",
      );
      const aad = buildHostedWorkspaceSnapshotV2Aad({
        objectKey,
        snapshotId,
        userId,
      });
      const archivePlan = await collectHostedWorkspaceSnapshotArchivePlan({
        durableRoot: sourceDurableRoot,
        operatorHomeRoot: sourceOperatorHomeRoot,
        vaultRoot: sourceVaultRoot,
      });
      const encrypted = await createEncryptedWorkspaceSnapshotFile({
        aad,
        archiveEntries: archivePlan.entries,
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot: sourceDurableRoot,
        ivBase64: Buffer.from(Uint8Array.from({ length: 12 }, (_, index) => index + 30))
          .toString("base64url"),
        maxEncryptedBytes: 16 * 1024 * 1024,
        outputDir: path.join(tempRoot, "scratch"),
      });
      const ref = createHostedWorkspaceSnapshotTestRef({
        aad,
        encrypted,
        objectKey,
        snapshotId,
        userId,
      });

      await restoreEncryptedWorkspaceSnapshot({
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot: restoredDurableRoot,
        encryptedFilePath: encrypted.encryptedFilePath,
        ref,
      });

      await expect(readFile(
        path.join(restoredDurableRoot, "vault", "journal", "2026", longFileName),
        "utf8",
      )).resolves.toBe("ordinary planned path\n");
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });

  it("rejects snapshots at the encrypted size limit before preparing restore roots", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-local-limit-test-"));
    const durableRoot = path.join(tempRoot, "restored", "durable");
    const encryptedFilePath = path.join(tempRoot, "snapshot.enc");
    const snapshotId = "snapshot_size_limit";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_size_limit.snapshot.enc";
    const userId = "member_123";
    const aad = buildHostedWorkspaceSnapshotV2Aad({
      objectKey,
      snapshotId,
      userId,
    });
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);

    try {
      await writeFile(encryptedFilePath, "");
      await truncate(encryptedFilePath, HOSTED_WORKSPACE_SNAPSHOT_MAX_SINGLE_PART_BYTES);

      const ref: HostedWorkspaceSnapshotV2Ref = {
        archive: {
          compression: "zstd",
          encryptedByteSize: HOSTED_WORKSPACE_SNAPSHOT_MAX_SINGLE_PART_BYTES,
          encryptedObjectSha256: "0".repeat(64),
          fileCount: 0,
          format: "tar",
          plaintextArchiveSha256: "0".repeat(64),
          totalPlainBytes: 0,
        },
        createdAt: "2026-05-20T00:00:00.000Z",
        encryption: {
          aad,
          ivBase64: Buffer.from(Uint8Array.from({ length: 12 }, (_, index) => index + 10))
            .toString("base64url"),
          rootKeyId: "root_key_test",
          scheme: HOSTED_WORKSPACE_SNAPSHOT_ENCRYPTION_SCHEME,
          wrappedDataKey: "wrapped_data_key_test",
        },
        objectKey,
        schema: HOSTED_WORKSPACE_SNAPSHOT_REF_SCHEMA,
        snapshotId,
        upload: HOSTED_WORKSPACE_SNAPSHOT_UPLOAD_KIND,
        userId,
      };

      await expect(restoreEncryptedWorkspaceSnapshot({
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot,
        encryptedFilePath,
        ref,
      })).rejects.toThrow("Hosted workspace snapshot exceeds the single-part size limit.");
      await expect(access(durableRoot)).rejects.toThrow();
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });

  it("rejects snapshots at the total plain size limit before preparing restore roots", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-local-plain-limit-test-"));
    const durableRoot = path.join(tempRoot, "restored", "durable");
    const encryptedFilePath = path.join(tempRoot, "snapshot.enc");
    const snapshotId = "snapshot_plain_size_limit";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_plain_size_limit.snapshot.enc";
    const userId = "member_123";
    const aad = buildHostedWorkspaceSnapshotV2Aad({
      objectKey,
      snapshotId,
      userId,
    });
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);

    try {
      await writeFile(encryptedFilePath, Buffer.alloc(17));

      const ref: HostedWorkspaceSnapshotV2Ref = {
        archive: {
          compression: "zstd",
          encryptedByteSize: 17,
          encryptedObjectSha256: "0".repeat(64),
          fileCount: 1,
          format: "tar",
          plaintextArchiveSha256: "0".repeat(64),
          totalPlainBytes: HOSTED_WORKSPACE_SNAPSHOT_MAX_TOTAL_PLAIN_BYTES,
        },
        createdAt: "2026-05-20T00:00:00.000Z",
        encryption: {
          aad,
          ivBase64: Buffer.from(Uint8Array.from({ length: 12 }, (_, index) => index + 10))
            .toString("base64url"),
          rootKeyId: "root_key_test",
          scheme: HOSTED_WORKSPACE_SNAPSHOT_ENCRYPTION_SCHEME,
          wrappedDataKey: "wrapped_data_key_test",
        },
        objectKey,
        schema: HOSTED_WORKSPACE_SNAPSHOT_REF_SCHEMA,
        snapshotId,
        upload: HOSTED_WORKSPACE_SNAPSHOT_UPLOAD_KIND,
        userId,
      };

      await expect(restoreEncryptedWorkspaceSnapshot({
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot,
        encryptedFilePath,
        ref,
      })).rejects.toThrow("Hosted workspace snapshot exceeds the total plain size limit.");
      await expect(access(durableRoot)).rejects.toThrow();
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });

  it("rejects snapshot creation at the total plain size limit before archiving", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-local-create-plain-limit-test-"));
    const durableRoot = path.join(tempRoot, "source", "durable");
    const vaultRoot = path.join(durableRoot, "vault");
    const largeFilePath = path.join(vaultRoot, "large.bin");
    const outputDir = path.join(tempRoot, "scratch");
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const snapshotId = "snapshot_create_plain_size_limit";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_create_plain_size_limit.snapshot.enc";
    const aad = buildHostedWorkspaceSnapshotV2Aad({
      objectKey,
      snapshotId,
      userId: "member_123",
    });

    try {
      await mkdir(vaultRoot, { mode: 0o700, recursive: true });
      await writeFile(largeFilePath, "");
      await truncate(largeFilePath, HOSTED_WORKSPACE_SNAPSHOT_MAX_TOTAL_PLAIN_BYTES);

      await expect(createEncryptedWorkspaceSnapshotFile({
        aad,
        archiveEntries: await withPlannedStats([{
          absolutePath: largeFilePath,
          archivePath: "vault/large.bin",
          kind: "file",
        }]),
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot,
        ivBase64: Buffer.from(Uint8Array.from({ length: 12 }, (_, index) => index + 10))
          .toString("base64url"),
        maxEncryptedBytes: HOSTED_WORKSPACE_SNAPSHOT_MAX_SINGLE_PART_BYTES,
        outputDir,
      })).rejects.toThrow("Hosted workspace snapshot exceeds the total plain size limit.");
      await expect(readdir(outputDir)).resolves.toEqual([]);
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });

  it("preserves snapshot construction cancellation and removes temporary output", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-local-abort-test-"));
    const durableRoot = path.join(tempRoot, "source", "durable");
    const outputDir = path.join(tempRoot, "scratch");
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const snapshotId = "snapshot_construction_abort";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_construction_abort.snapshot.enc";
    const abortController = new AbortController();
    const abortReason = new Error("foreground wake interrupted snapshot construction");

    try {
      const construction = createEncryptedWorkspaceSnapshotFile({
        aad: buildHostedWorkspaceSnapshotV2Aad({
          objectKey,
          snapshotId,
          userId: "member_123",
        }),
        archiveEntries: [],
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot,
        ivBase64: Buffer.from(Uint8Array.from({ length: 12 }, (_, index) => index + 10))
          .toString("base64url"),
        maxEncryptedBytes: HOSTED_WORKSPACE_SNAPSHOT_MAX_SINGLE_PART_BYTES,
        outputDir,
        signal: abortController.signal,
      });

      abortController.abort(abortReason);

      await expect(construction).rejects.toBe(abortReason);
      await expect(readdir(outputDir)).resolves.toEqual([]);
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });

  it.each([
    ["tar", "missing"], ["zstd", "missing"],
    ["tar", "early-exit"], ["zstd", "early-exit"],
  ] as const)("cleans up snapshot creation when %s has a %s failure", async (label, failure) => {
    const root = await mkdtemp(path.join(tmpdir(), "snapshot-create-process-failure-"));
    const durableRoot = path.join(root, "source");
    const outputDir = path.join(root, "scratch");
    const bin = path.join(root, "bin");
    const originalPath = process.env.PATH;
    const peer = label === "tar" ? "zstd" : "tar";
    const peerPath = (await execFileAsync("which", [peer])).stdout.trim();
    try {
      await mkdir(durableRoot);
      await mkdir(bin);
      const notePath = path.join(durableRoot, "note.bin");
      // More than pipe capacity, so an early compressor exit also exercises
      // the producer's blocked write and closure of every parent descriptor.
      await writeFile(notePath, Buffer.alloc(4 * 1024 * 1024, 7));
      if (failure === "missing") {
        await symlink(peerPath, path.join(bin, peer));
        process.env.PATH = bin;
      } else {
        await writeFile(path.join(bin, label), "#!/bin/sh\nprintf 'synthetic process failure\\n' >&2\nexit 17\n", { mode: 0o700 });
        process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
      }
      const error = await createEncryptedWorkspaceSnapshotFile({
        aad: buildHostedWorkspaceSnapshotV2Aad({
          objectKey: "users/hsn_test/workspace-snapshots/snapshot_create_failure.snapshot.enc",
          snapshotId: "snapshot_create_failure", userId: "member_synthetic",
        }),
        archiveEntries: await withPlannedStats([{ absolutePath: notePath, archivePath: "note.bin", kind: "file" }]),
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(Buffer.alloc(32, 7)),
        durableRoot, outputDir, ivBase64: "AQIDBAUGBwgJCgsM",
        maxEncryptedBytes: 8 * 1024 * 1024,
        signal: AbortSignal.timeout(5_000),
      }).catch((cause: unknown) => cause);
      // A broken pipe or cleanup signal may make the peer fail too. Retain
      // useful process diagnostics instead of masking failure with a timeout.
      expect(readHostedWorkspaceSnapshotProcessFailureDiagnostics(error)).not.toBeNull();
      await expect(readdir(outputDir)).resolves.toEqual([]);
    } finally {
      process.env.PATH = originalPath;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("awaits both active archive children when snapshot creation is cancelled", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "snapshot-create-active-abort-"));
    const durableRoot = path.join(root, "source");
    const outputDir = path.join(root, "scratch");
    const bin = path.join(root, "bin");
    const originalPath = process.env.PATH;
    const controller = new AbortController();
    const reason = new Error("foreground wake interrupted active archive processes");
    let construction: Promise<EncryptedWorkspaceSnapshotFile> | undefined;
    try {
      await mkdir(durableRoot);
      await mkdir(bin);
      const notePath = path.join(durableRoot, "note.md");
      await writeFile(notePath, "synthetic note\n");
      for (const label of ["tar", "zstd"]) {
        await writeFile(path.join(bin, label), `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
process.on("SIGTERM", () => {
  writeFileSync(__filename + ".stopped", "stopped");
  process.exit(0);
});
writeFileSync(__filename + ".ready", "ready");
setTimeout(() => process.exit(19), 10_000);
`, { mode: 0o700 });
      }
      process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
      construction = createEncryptedWorkspaceSnapshotFile({
        aad: buildHostedWorkspaceSnapshotV2Aad({
          objectKey: "users/hsn_test/workspace-snapshots/snapshot_active_abort.snapshot.enc",
          snapshotId: "snapshot_active_abort", userId: "member_synthetic",
        }),
        archiveEntries: await withPlannedStats([{ absolutePath: notePath, archivePath: "note.md", kind: "file" }]),
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(Buffer.alloc(32, 7)),
        durableRoot, outputDir, ivBase64: "AQIDBAUGBwgJCgsM",
        maxEncryptedBytes: 1024 * 1024, signal: controller.signal,
      });
      construction.catch(() => undefined);
      await vi.waitFor(async () => {
        await access(path.join(bin, "tar.ready"));
        await access(path.join(bin, "zstd.ready"));
      }, { timeout: 5_000 });
      controller.abort(reason);
      await expect(construction).rejects.toBe(reason);
      await expect(access(path.join(bin, "tar.stopped"))).resolves.toBeUndefined();
      await expect(access(path.join(bin, "zstd.stopped"))).resolves.toBeUndefined();
      await expect(readdir(outputDir)).resolves.toEqual([]);
    } finally {
      controller.abort(reason);
      await construction?.catch(() => undefined);
      process.env.PATH = originalPath;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves a child-process failure when a wake arrives during process cleanup", async () => {
    const tempRoot = await mkdtemp(path.join(
      tmpdir(),
      "workspace-snapshot-local-process-race-test-",
    ));
    const durableRoot = path.join(tempRoot, "source", "durable");
    const vaultRoot = path.join(durableRoot, "vault");
    const notePath = path.join(vaultRoot, "note.md");
    const outputDir = path.join(tempRoot, "scratch");
    const wrapperDir = path.join(tempRoot, "bin");
    const zstdReadyPath = path.join(tempRoot, "zstd-ready");
    const cleanupMarkerPath = path.join(tempRoot, "zstd-cleanup-started");
    const cleanupReleasePath = path.join(tempRoot, "zstd-cleanup-release");
    const originalPath = process.env.PATH;
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const snapshotId = "snapshot_process_failure_wake_race";
    const objectKey =
      "users/hsn_test/workspace-snapshots/snapshot_process_failure_wake_race.snapshot.enc";
    const abortController = new AbortController();
    const wakeError = new Error("runtime wake arrived during process cleanup");

    try {
      await mkdir(vaultRoot, { recursive: true });
      await mkdir(wrapperDir, { recursive: true });
      await writeFile(notePath, "note\n", "utf8");
      await writeFile(path.join(wrapperDir, "tar"), `#!/bin/sh
while [ ! -e "\${MURPH_TEST_ZSTD_READY:?}" ]; do sleep 0.01; done
printf '%s\\n' 'intentional tar failure' >&2
exit 17
`, { mode: 0o700 });
      await writeFile(path.join(wrapperDir, "zstd"), `#!/bin/sh
trap 'touch "\${MURPH_TEST_ZSTD_CLEANUP_MARKER:?}"; while [ ! -e "\${MURPH_TEST_ZSTD_CLEANUP_RELEASE:?}" ]; do sleep 0.01; done; exit 143' TERM
touch "\${MURPH_TEST_ZSTD_READY:?}"
while :; do sleep 0.01; done
`, { mode: 0o700 });
      process.env.MURPH_TEST_ZSTD_READY = zstdReadyPath;
      process.env.MURPH_TEST_ZSTD_CLEANUP_MARKER = cleanupMarkerPath;
      process.env.MURPH_TEST_ZSTD_CLEANUP_RELEASE = cleanupReleasePath;
      process.env.PATH = `${wrapperDir}${path.delimiter}${originalPath ?? ""}`;

      const construction = createEncryptedWorkspaceSnapshotFile({
        aad: buildHostedWorkspaceSnapshotV2Aad({
          objectKey,
          snapshotId,
          userId: "member_123",
        }),
        archiveEntries: await withPlannedStats([{
          absolutePath: notePath,
          archivePath: "vault/note.md",
          kind: "file",
        }]),
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot,
        ivBase64: Buffer.from(Uint8Array.from({ length: 12 }, (_, index) => index + 10))
          .toString("base64url"),
        maxEncryptedBytes: HOSTED_WORKSPACE_SNAPSHOT_MAX_SINGLE_PART_BYTES,
        outputDir,
        signal: abortController.signal,
      });
      construction.catch(() => undefined);
      await vi.waitFor(async () => {
        await expect(access(cleanupMarkerPath)).resolves.toBeUndefined();
      }, { timeout: 5_000 });

      abortController.abort(wakeError);
      await writeFile(cleanupReleasePath, "release\n", "utf8");

      try {
        await construction;
        throw new Error("Snapshot construction unexpectedly succeeded.");
      } catch (error) {
        expect(error).not.toBe(wakeError);
        expect(readHostedWorkspaceSnapshotProcessFailureDiagnostics(error)).toMatchObject({
          exitCode: 17,
          label: "tar",
        });
      }
      await expect(readdir(outputDir)).resolves.toEqual([]);
    } finally {
      process.env.PATH = originalPath;
      delete process.env.MURPH_TEST_ZSTD_READY;
      delete process.env.MURPH_TEST_ZSTD_CLEANUP_MARKER;
      delete process.env.MURPH_TEST_ZSTD_CLEANUP_RELEASE;
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });

  it.each(["split-tag", "single-chunk", "reused-views", "single-bytes"] as const)(
    "restores encrypted snapshots from an encrypted byte stream (%s)", async (chunkMode) => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-local-stream-test-"));
    const sourceDurableRoot = path.join(tempRoot, "source", "durable");
    const sourceVaultRoot = path.join(sourceDurableRoot, "vault");
    const sourceOperatorHomeRoot = path.join(sourceDurableRoot, "home");
    const restoredDurableRoot = path.join(tempRoot, "restored", "durable");
    const snapshotId = "snapshot_stream_restore";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_stream_restore.snapshot.enc";
    const userId = "member_123";
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);

    try {
      await mkdir(sourceVaultRoot, { recursive: true });
      await mkdir(sourceOperatorHomeRoot, { recursive: true });
      await writeFile(path.join(sourceVaultRoot, "note.md"), "stream restored\n", "utf8");

      const aad = buildHostedWorkspaceSnapshotV2Aad({
        objectKey,
        snapshotId,
        userId,
      });
      const archivePlan = await collectHostedWorkspaceSnapshotArchivePlan({
        durableRoot: sourceDurableRoot,
        operatorHomeRoot: sourceOperatorHomeRoot,
        vaultRoot: sourceVaultRoot,
      });
      const encrypted = await createEncryptedWorkspaceSnapshotFile({
        aad,
        archiveEntries: archivePlan.entries,
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot: sourceDurableRoot,
        ivBase64: Buffer.from(Uint8Array.from({ length: 12 }, (_, index) => index + 10))
          .toString("base64url"),
        maxEncryptedBytes: 16 * 1024 * 1024,
        outputDir: path.join(tempRoot, "scratch"),
      });
      const encryptedBytes = await readFile(encrypted.encryptedFilePath);
      expect(encrypted.encryptedMd5).toBe(createHash("md5").update(encryptedBytes).digest("hex"));
      const ref = createHostedWorkspaceSnapshotTestRef({
        aad,
        encrypted,
        objectKey,
        snapshotId,
        userId,
      });

      const restoreTimings = await restoreEncryptedWorkspaceSnapshotFromEncryptedStream({
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot: restoredDurableRoot,
        encryptedStream: chunkMode === "reused-views" || chunkMode === "single-bytes"
          ? streamReusedEncryptedViews(encryptedBytes, chunkMode === "single-bytes" ? 1 : 17)
          : streamEncryptedChunks(chunkMode === "single-chunk"
            ? [encryptedBytes]
            : splitEncryptedSnapshotAcrossAuthTagBoundary(encryptedBytes)),
        ref,
      });

      expect(typeof restoreTimings.decryptMs).toBe("number");
      expect(Number.isFinite(restoreTimings.decryptMs)).toBe(true);
      await expect(readFile(path.join(restoredDurableRoot, "vault", "note.md"), "utf8"))
        .resolves.toBe("stream restored\n");
      await expect(readdir(path.dirname(restoredDurableRoot))).resolves.toEqual(["durable"]);
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });

  it.each(["tar", "zstd"] as const)("preserves durable state when restore %s exits early", async (label) => {
    const root = await mkdtemp(path.join(tmpdir(), "snapshot-restore-process-failure-"));
    const source = path.join(root, "source");
    const durableRoot = path.join(root, "restored", "durable");
    const dataKey = encodeHostedWorkspaceSnapshotV2DataKey(Buffer.alloc(32, 7));
    const originalPath = process.env.PATH;
    try {
      await mkdir(source, { recursive: true });
      await mkdir(durableRoot, { recursive: true });
      await writeFile(path.join(source, "note.md"), "synthetic replacement\n");
      await writeFile(path.join(durableRoot, "existing.md"), "preserve this workspace\n");
      const snapshotId = "snapshot_process_failure";
      const objectKey = "users/hsn_test/workspace-snapshots/snapshot_process_failure.snapshot.enc";
      const userId = "member_synthetic";
      const aad = buildHostedWorkspaceSnapshotV2Aad({ objectKey, snapshotId, userId });
      const encrypted = await createEncryptedWorkspaceSnapshotFile({
        aad, dataKey, durableRoot: source,
        archiveEntries: await withPlannedStats([{ absolutePath: path.join(source, "note.md"), archivePath: "note.md", kind: "file" }]),
        ivBase64: "AQIDBAUGBwgJCgsM", maxEncryptedBytes: 1024 * 1024,
        outputDir: path.join(root, "archive"),
      });
      const bin = path.join(root, "bin");
      await mkdir(bin);
      await writeFile(path.join(bin, label), "#!/bin/sh\nprintf 'synthetic process failure\\n' >&2\nexit 17\n", { mode: 0o700 });
      process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
      const error = await restoreEncryptedWorkspaceSnapshot({
        dataKey, durableRoot, encryptedFilePath: encrypted.encryptedFilePath,
        ref: createHostedWorkspaceSnapshotTestRef({ aad, encrypted, objectKey, snapshotId, userId }),
      }).catch((failure: unknown) => failure);
      // The peer can also fail with a broken pipe; either process diagnostic
      // must accompany failure without replacing the durable workspace.
      expect(readHostedWorkspaceSnapshotProcessFailureDiagnostics(error)).not.toBeNull();
      await expect(readFile(path.join(durableRoot, "existing.md"), "utf8")).resolves.toBe("preserve this workspace\n");
      await expect(access(path.join(durableRoot, "note.md"))).rejects.toThrow();
      await expect(readdir(path.dirname(durableRoot))).resolves.toEqual(["durable"]);
    } finally {
      process.env.PATH = originalPath;
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["auth-tag", "truncated", "oversized", "ciphertext"] as const)(
    "rejects invalid encrypted streams without replacing durable state (%s)", async (failure) => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-local-stream-auth-test-"));
    const sourceDurableRoot = path.join(tempRoot, "source", "durable");
    const sourceVaultRoot = path.join(sourceDurableRoot, "vault");
    const sourceOperatorHomeRoot = path.join(sourceDurableRoot, "home");
    const durableRoot = path.join(tempRoot, "durable");
    const existingDurableFile = path.join(durableRoot, "existing.txt");
    const snapshotId = "snapshot_stream_auth_fail";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_stream_auth_fail.snapshot.enc";
    const userId = "member_123";
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);

    try {
      await mkdir(sourceVaultRoot, { recursive: true });
      await mkdir(sourceOperatorHomeRoot, { recursive: true });
      await writeFile(path.join(sourceVaultRoot, "note.md"), "should not restore\n", "utf8");
      await mkdir(durableRoot, { mode: 0o700, recursive: true });
      await writeFile(existingDurableFile, "existing durable root\n", { mode: 0o600 });

      const aad = buildHostedWorkspaceSnapshotV2Aad({
        objectKey,
        snapshotId,
        userId,
      });
      const archivePlan = await collectHostedWorkspaceSnapshotArchivePlan({
        durableRoot: sourceDurableRoot,
        operatorHomeRoot: sourceOperatorHomeRoot,
        vaultRoot: sourceVaultRoot,
      });
      const encrypted = await createEncryptedWorkspaceSnapshotFile({
        aad,
        archiveEntries: archivePlan.entries,
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot: sourceDurableRoot,
        ivBase64: Buffer.from(Uint8Array.from({ length: 12 }, (_, index) => index + 10))
          .toString("base64url"),
        maxEncryptedBytes: 16 * 1024 * 1024,
        outputDir: path.join(tempRoot, "scratch"),
      });
      const encryptedBytes = await readFile(encrypted.encryptedFilePath);
      const tamperedEncryptedBytes = failure === "truncated"
        ? encryptedBytes.subarray(0, encryptedBytes.byteLength - 1)
        : failure === "oversized"
          ? Buffer.concat([encryptedBytes, Buffer.from([0])])
          : Buffer.from(encryptedBytes);
      if (failure === "auth-tag" || failure === "ciphertext") {
        tamperedEncryptedBytes[failure === "auth-tag" ? tamperedEncryptedBytes.byteLength - 1 : 0] ^= 0xff;
      }
      const ref = createHostedWorkspaceSnapshotTestRef({
        aad,
        encrypted,
        objectKey,
        snapshotId,
        userId,
      });

      await expect(restoreEncryptedWorkspaceSnapshotFromEncryptedStream({
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot,
        encryptedStream: streamEncryptedChunks([
          tamperedEncryptedBytes.subarray(0, tamperedEncryptedBytes.byteLength - 2),
          tamperedEncryptedBytes.subarray(tamperedEncryptedBytes.byteLength - 2),
        ]),
        ref,
      })).rejects.toThrow();

      await expect(readFile(existingDurableFile, "utf8")).resolves.toBe("existing durable root\n");
      await expect(access(path.join(durableRoot, "vault", "note.md"))).rejects.toThrow();
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });

  it.each([0, 127, 4095])(
    "keeps received plaintext in a private temp file and removes it after an early stream failure (%i bytes)", async (receivedBytes) => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "snapshot-restore-partial-clear-"));
    const durableRoot = path.join(tempRoot, "durable");
    const archiveBytes = 65_537;
    const dataKey = Buffer.alloc(32, 7);
    const ivBase64 = "AQIDBAUGBwgJCgsM";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_partial.snapshot.enc";
    const snapshotId = "snapshot_partial";
    const userId = "member_synthetic";
    const aad = buildHostedWorkspaceSnapshotV2Aad({ objectKey, snapshotId, userId });
    const ref = createHostedWorkspaceSnapshotTestRef({
      aad, objectKey, snapshotId, userId,
      encrypted: {
        compression: HOSTED_WORKSPACE_SNAPSHOT_COMPRESSION,
        encryptedByteSize: archiveBytes + 16, encryptedFilePath: "unused.snapshot.enc", encryptedMd5: "0".repeat(32),
        encryptedObjectSha256: "0".repeat(64), fileCount: 1, ivBase64,
        plaintextArchiveSha256: "0".repeat(64), temporaryDirectoryPath: "unused",
        totalPlainBytes: archiveBytes,
      },
    });
    const cipher = createCipheriv("aes-256-gcm", dataKey, Buffer.from(ivBase64, "base64url"));
    cipher.setAAD(Buffer.from(serializeHostedWorkspaceSnapshotV2Aad(aad)));
    const plaintext = Buffer.alloc(receivedBytes, 0x3a);
    const ciphertext = cipher.update(plaintext);
    const streamFailure = new Error("synthetic object download interrupted");
    async function* interruptedStream() {
      yield ciphertext;
      // Unauthenticated plaintext is never retained in memory; it waits in a
      // 0600 file inside the private restore directory.
      const [restoreDir] = (await readdir(tempRoot)).filter((name) => name.startsWith(".workspace-snapshot-restore-"));
      const archivePath = path.join(tempRoot, restoreDir ?? "missing", "workspace.tar.zst");
      await vi.waitFor(async () => {
        expect((await stat(archivePath)).size).toBe(receivedBytes);
      });
      expect((await stat(archivePath)).mode & 0o777).toBe(0o600);
      expect((await stat(path.dirname(archivePath))).mode & 0o777).toBe(0o700);
      throw streamFailure;
    }
    try {
      await mkdir(durableRoot);
      await writeFile(path.join(durableRoot, "existing.txt"), "existing workspace");
      await expect(restoreEncryptedWorkspaceSnapshotFromEncryptedStream({
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey), durableRoot,
        encryptedStream: interruptedStream(), ref,
      })).rejects.toBe(streamFailure);
      await expect(readFile(path.join(durableRoot, "existing.txt"), "utf8"))
        .resolves.toBe("existing workspace");
      await expect(readdir(tempRoot)).resolves.toEqual(["durable"]);
    } finally {
      dataKey.fill(0);
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("extracts only the requested archive members and rejects unsafe member paths", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-extract-paths-"));
    const sourceDurableRoot = path.join(tempRoot, "source", "durable");
    const sourceVaultRoot = path.join(sourceDurableRoot, "vault");
    const sourceOperatorHomeRoot = path.join(sourceDurableRoot, "home");
    const restoredDurableRoot = path.join(tempRoot, "restored", "durable");
    const snapshotId = "snapshot_extract_paths";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_extract_paths.snapshot.enc";
    const userId = "member_123";
    const dataKey = encodeHostedWorkspaceSnapshotV2DataKey(Buffer.alloc(32, 11));
    try {
      await mkdir(path.join(sourceVaultRoot, "bank"), { recursive: true });
      await mkdir(path.join(sourceOperatorHomeRoot, ".codex", "memories"), { recursive: true });
      await writeFile(path.join(sourceVaultRoot, "bank", "note.md"), "vault only\n");
      await writeFile(path.join(sourceOperatorHomeRoot, ".codex", "memories", "MEMORY.md"), "operator\n");
      const aad = buildHostedWorkspaceSnapshotV2Aad({ objectKey, snapshotId, userId });
      const archivePlan = await collectHostedWorkspaceSnapshotArchivePlan({
        durableRoot: sourceDurableRoot,
        operatorHomeRoot: sourceOperatorHomeRoot,
        vaultRoot: sourceVaultRoot,
      });
      expect(archivePlan.entries.some((entry) => entry.root === "operator-home")).toBe(true);
      const encrypted = await createEncryptedWorkspaceSnapshotFile({
        aad,
        archiveEntries: archivePlan.entries,
        dataKey,
        durableRoot: sourceDurableRoot,
        ivBase64: Buffer.alloc(12, 4).toString("base64url"),
        maxEncryptedBytes: 16 * 1024 * 1024,
        outputDir: path.join(tempRoot, "scratch"),
      });
      const ref = createHostedWorkspaceSnapshotTestRef({ aad, encrypted, objectKey, snapshotId, userId });

      for (const extractPaths of [[], ["../vault"], ["/vault"], ["vault/"], ["vault/./bank"]]) {
        await expect(restoreEncryptedWorkspaceSnapshot({
          dataKey, durableRoot: restoredDurableRoot, encryptedFilePath: encrypted.encryptedFilePath,
          extractPaths, ref,
        })).rejects.toThrow(/extract path|extractPaths|path is unsafe/u);
      }
      // Validation runs before any restore directory exists.
      await expect(access(path.dirname(restoredDurableRoot))).rejects.toThrow();

      await restoreEncryptedWorkspaceSnapshot({
        dataKey, durableRoot: restoredDurableRoot, encryptedFilePath: encrypted.encryptedFilePath,
        extractPaths: ["./vault"], ref,
      });
      await expect(readFile(path.join(restoredDurableRoot, "vault", "bank", "note.md"), "utf8"))
        .resolves.toBe("vault only\n");
      await expect(readdir(restoredDurableRoot)).resolves.toEqual(["vault"]);
      await expect(readdir(path.dirname(restoredDurableRoot))).resolves.toEqual(["durable"]);
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("rejects an input that changed between the plan walk and the post-archive check", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-plan-window-"));
    const durableRoot = path.join(tempRoot, "durable");
    const vaultRoot = path.join(durableRoot, "vault");
    const outputDir = path.join(tempRoot, "scratch");
    try {
      await mkdir(vaultRoot, { recursive: true });
      await writeFile(path.join(vaultRoot, "note.md"), "planned\n");
      const archivePlan = await collectHostedWorkspaceSnapshotArchivePlan({ durableRoot, vaultRoot });
      // Same size, later mtime: only the carried plan-time stats can see it.
      await writeFile(path.join(vaultRoot, "note.md"), "changed\n");
      await utimes(path.join(vaultRoot, "note.md"), new Date(), new Date(Date.now() + 60_000));
      await expect(createEncryptedWorkspaceSnapshotFile({
        aad: buildHostedWorkspaceSnapshotV2Aad({
          objectKey: "users/hsn_test/workspace-snapshots/snapshot_plan_window.snapshot.enc",
          snapshotId: "snapshot_plan_window",
          userId: "member_123",
        }),
        archiveEntries: archivePlan.entries,
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(Buffer.alloc(32, 5)),
        durableRoot,
        ivBase64: Buffer.alloc(12, 6).toString("base64url"),
        maxEncryptedBytes: 16 * 1024 * 1024,
        outputDir,
      })).rejects.toThrow("Hosted workspace snapshot durable root changed while archiving.");
      await expect(readdir(outputDir)).resolves.toEqual([]);

      const [file] = archivePlan.entries.filter((entry) => entry.kind === "file");
      await expect(createEncryptedWorkspaceSnapshotFile({
        aad: buildHostedWorkspaceSnapshotV2Aad({
          objectKey: "users/hsn_test/workspace-snapshots/snapshot_plan_window.snapshot.enc",
          snapshotId: "snapshot_plan_window",
          userId: "member_123",
        }),
        archiveEntries: file ? [{ ...file, mtimeMs: null }] : [],
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(Buffer.alloc(32, 5)),
        durableRoot,
        ivBase64: Buffer.alloc(12, 6).toString("base64url"),
        maxEncryptedBytes: 16 * 1024 * 1024,
        outputDir,
      })).rejects.toThrow("Hosted workspace snapshot archive file entry is missing plan-time stats.");
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("rejects selected archive entries that traverse symlink parents or path aliases", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-local-test-"));
    const durableRoot = path.join(tempRoot, "durable");
    const outputDir = path.join(tempRoot, "scratch");
    const externalRoot = path.join(tempRoot, "external");
    const snapshotId = "snapshot_selected_entry_reject";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_selected_entry_reject.snapshot.enc";
    const aad = buildHostedWorkspaceSnapshotV2Aad({
      objectKey,
      snapshotId,
      userId: "member_123",
    });
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);

    try {
      await mkdir(path.join(durableRoot, "vault"), { recursive: true });
      await mkdir(externalRoot, { recursive: true });
      await writeFile(path.join(durableRoot, "vault", "note.md"), "note\n", "utf8");
      await writeFile(path.join(durableRoot, "vault", ".env"), "placeholder=true\n", "utf8");
      await writeFile(path.join(externalRoot, "file.txt"), "external\n", "utf8");
      await symlink(externalRoot, path.join(durableRoot, "vault", "link"));

      const baseInput = {
        aad,
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot,
        ivBase64: Buffer.from(Uint8Array.from({ length: 12 }, (_, index) => index + 10))
          .toString("base64url"),
        maxEncryptedBytes: 16 * 1024 * 1024,
        outputDir,
      };
      await expect(createEncryptedWorkspaceSnapshotFile({
        ...baseInput,
        archiveEntries: await withPlannedStats([{
          absolutePath: path.join(durableRoot, "vault", "link", "file.txt"),
          archivePath: "vault/link/file.txt",
          kind: "file",
        }]),
      })).rejects.toThrow("Hosted workspace snapshot durable root contains symlinks.");
      await expect(createEncryptedWorkspaceSnapshotFile({
        ...baseInput,
        archiveEntries: await withPlannedStats([{
          absolutePath: path.join(durableRoot, "vault", "note.md"),
          archivePath: "vault/./note.md",
          kind: "file",
        }]),
      })).rejects.toThrow("Hosted workspace snapshot path is unsafe.");

      await expect(createEncryptedWorkspaceSnapshotFile({
        ...baseInput,
        archiveEntries: await withPlannedStats([
          {
            absolutePath: path.join(durableRoot, "vault", "note.md"),
            archivePath: "vault/note.md",
            kind: "file",
          },
          {
            absolutePath: path.join(durableRoot, "vault", "note.md"),
            archivePath: "./vault//note.md",
            kind: "file",
          },
        ]),
      })).rejects.toThrow("Hosted workspace snapshot archive contains duplicate entries.");
      await expect(createEncryptedWorkspaceSnapshotFile({
        ...baseInput,
        archiveEntries: await withPlannedStats([{
          absolutePath: path.join(durableRoot, "vault", ".env"),
          archivePath: "vault/.env",
          kind: "file",
        }]),
      })).rejects.toThrow("Hosted workspace snapshot durable root contains environment files.");

      const hardlinkPath = path.join(durableRoot, "vault", "note-hardlink.md");
      await link(path.join(durableRoot, "vault", "note.md"), hardlinkPath);
      await expect(createEncryptedWorkspaceSnapshotFile({
        ...baseInput,
        archiveEntries: await withPlannedStats([{
          absolutePath: hardlinkPath,
          archivePath: "vault/note-hardlink.md",
          kind: "file",
        }]),
      })).rejects.toThrow("Hosted workspace snapshot durable root contains hardlinks.");

      const fifoPath = path.join(durableRoot, "vault", "snapshot.fifo");
      await execFileAsync("mkfifo", [fifoPath]);
      await expect(createEncryptedWorkspaceSnapshotFile({
        ...baseInput,
        archiveEntries: await withPlannedStats([{
          absolutePath: fifoPath,
          archivePath: "vault/snapshot.fifo",
          kind: "file",
        }]),
      })).rejects.toThrow("Hosted workspace snapshot durable root contains unsupported special files.");
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });

  it("compresses distant duplicate payloads and restores every file with the existing decoder", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-distance-test-"));
    const durableRoot = path.join(tempRoot, "source");
    const restoredRoot = path.join(tempRoot, "restored");
    const dataKey = encodeHostedWorkspaceSnapshotV2DataKey(new Uint8Array(32).fill(7));
    const objectKey = "users/synthetic/workspace-snapshots/distant.snapshot.enc";
    const snapshotId = "distant";
    const userId = "synthetic";
    const aad = buildHostedWorkspaceSnapshotV2Aad({ objectKey, snapshotId, userId });
    const entropy = createCipheriv("aes-256-ctr", Buffer.alloc(32, 3), Buffer.alloc(16, 5));
    // Each copy is larger than level 9's default history. Only distant matching
    // can share these bytes; local repetition alone cannot satisfy the bound.
    const payload = entropy.update(Buffer.alloc(8 * 1024 * 1024));
    entropy.final();
    const archivePaths = ["canonical.bin", "query-cache.bin", "search-cache.bin"];
    try {
      await mkdir(durableRoot);
      for (const archivePath of archivePaths) {
        await writeFile(path.join(durableRoot, archivePath), payload);
      }
      const encrypted = await createEncryptedWorkspaceSnapshotFile({
        aad,
        archiveEntries: await withPlannedStats(archivePaths.map((archivePath) => ({
          absolutePath: path.join(durableRoot, archivePath), archivePath, kind: "file" as const,
        }))),
        dataKey, durableRoot,
        ivBase64: Buffer.alloc(12, 9).toString("base64url"),
        maxEncryptedBytes: 32 * 1024 * 1024,
        outputDir: path.join(tempRoot, "scratch"),
      });
      expect(encrypted.fileCount).toBe(3);
      expect(encrypted.totalPlainBytes).toBe(3 * payload.length);
      expect(encrypted.encryptedByteSize).toBeLessThan(1.5 * payload.length);
      await restoreEncryptedWorkspaceSnapshot({
        dataKey, durableRoot: restoredRoot, encryptedFilePath: encrypted.encryptedFilePath,
        ref: createHostedWorkspaceSnapshotTestRef({ aad, encrypted, objectKey, snapshotId, userId }),
      });
      const digest = createHash("sha256").update(payload).digest("hex");
      for (const archivePath of archivePaths) {
        expect(createHash("sha256").update(await readFile(path.join(restoredRoot, archivePath))).digest("hex"))
          .toBe(digest);
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("creates and restores with only the archive and compression processes", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-local-test-"));
    const durableRoot = path.join(tempRoot, "durable");
    const vaultRoot = path.join(durableRoot, "vault");
    const notePath = path.join(vaultRoot, "note.md");
    const wrapperDir = path.join(tempRoot, "bin");
    const processMarkerPath = path.join(tempRoot, "snapshot-processes");
    const zstdArgumentsMarkerPath = path.join(tempRoot, "snapshot-zstd-arguments");
    const originalPath = process.env.PATH;
    const realTarPath = (await execFileAsync("which", ["tar"])).stdout.trim();
    const realZstdPath = (await execFileAsync("which", ["zstd"])).stdout.trim();
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_processes.snapshot.enc";
    const snapshotId = "snapshot_processes";
    const userId = "member_123";

    try {
      await mkdir(vaultRoot, { recursive: true });
      await mkdir(wrapperDir, { recursive: true });
      await writeFile(notePath, "note\n", "utf8");
      await writeFile(
        path.join(wrapperDir, "tar"),
        `#!/bin/sh
case " $* " in
  *" -xf "*) operation=tar-extract ;;
  *) operation=tar-create ;;
esac
printf '%s\\n' "$operation" >> "\${MURPH_TEST_SNAPSHOT_PROCESS_MARKER:?}"
exec "\${MURPH_TEST_REAL_TAR:?}" "$@"
`,
        { mode: 0o700 },
      );
      await writeFile(
        path.join(wrapperDir, "zstd"),
        `#!/bin/sh
case "\${1:-}" in
  --version) operation=zstd-version ;;
  -d) operation=zstd-decompress ;;
  *) operation=zstd-compress ;;
esac
printf '%s\\n' "$operation" >> "\${MURPH_TEST_SNAPSHOT_PROCESS_MARKER:?}"
printf '%s\\n' "$*" >> "\${MURPH_TEST_SNAPSHOT_ZSTD_ARGUMENTS_MARKER:?}"
exec "\${MURPH_TEST_REAL_ZSTD:?}" "$@"
`,
        { mode: 0o700 },
      );

      process.env.MURPH_TEST_REAL_TAR = realTarPath;
      process.env.MURPH_TEST_REAL_ZSTD = realZstdPath;
      process.env.MURPH_TEST_SNAPSHOT_PROCESS_MARKER = processMarkerPath;
      process.env.MURPH_TEST_SNAPSHOT_ZSTD_ARGUMENTS_MARKER = zstdArgumentsMarkerPath;
      process.env.PATH = `${wrapperDir}${path.delimiter}${originalPath ?? ""}`;

      const aad = buildHostedWorkspaceSnapshotV2Aad({ objectKey, snapshotId, userId });
      const encrypted = await createEncryptedWorkspaceSnapshotFile({
        aad,
        archiveEntries: await withPlannedStats([
          {
            absolutePath: vaultRoot,
            archivePath: "vault",
            kind: "directory",
          },
          {
            absolutePath: notePath,
            archivePath: "vault/note.md",
            kind: "file",
          },
        ]),
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot,
        ivBase64: Buffer.alloc(12, 9).toString("base64url"),
        maxEncryptedBytes: 16 * 1024 * 1024,
        outputDir: path.join(tempRoot, "scratch"),
      });
      await restoreEncryptedWorkspaceSnapshot({
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot: path.join(tempRoot, "restored", "durable"),
        encryptedFilePath: encrypted.encryptedFilePath,
        ref: createHostedWorkspaceSnapshotTestRef({
          aad,
          encrypted,
          objectKey,
          snapshotId,
          userId,
        }),
      });

      const operations = (await readFile(processMarkerPath, "utf8"))
        .trim()
        .split("\n")
        .sort();
      expect(operations).toEqual([
        "tar-create",
        "tar-extract",
        "zstd-compress",
        "zstd-decompress",
      ]);
      const [compressArguments, decompressArguments] = (await readFile(
        zstdArgumentsMarkerPath,
        "utf8",
      )).trim().split("\n");
      expect(compressArguments?.split(" ")).toContain("-3");
      expect(compressArguments?.split(" ")).toContain("--long=27");
      expect(compressArguments?.split(" ")).not.toContain("-9");
      expect(compressArguments?.split(" ")).not.toContain("-1");
      expect(decompressArguments?.split(" ")).toContain("-d");
    } finally {
      process.env.PATH = originalPath;
      delete process.env.MURPH_TEST_REAL_TAR;
      delete process.env.MURPH_TEST_REAL_ZSTD;
      delete process.env.MURPH_TEST_SNAPSHOT_PROCESS_MARKER;
      delete process.env.MURPH_TEST_SNAPSHOT_ZSTD_ARGUMENTS_MARKER;
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });

  it("rejects emitted tar members that differ from the planned entry state", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-local-test-"));
    const durableRoot = path.join(tempRoot, "durable");
    const notePath = path.join(durableRoot, "vault", "note.md");
    const wrapperDir = path.join(tempRoot, "bin");
    const tarWrapperPath = path.join(wrapperDir, "tar");
    const tarMarkerPath = path.join(tempRoot, "tar-wrapper-used");
    const originalPath = process.env.PATH;
    const realTarPath = (await execFileAsync("which", ["tar"])).stdout.trim();
    const snapshotId = "snapshot_tar_race";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_tar_race.snapshot.enc";
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);

    try {
      await mkdir(path.dirname(notePath), { recursive: true });
      await mkdir(wrapperDir, { recursive: true });
      await writeFile(notePath, "note\n", "utf8");
      await writeFile(
        tarWrapperPath,
        `#!/bin/sh
REAL_TAR="\${MURPH_TEST_REAL_TAR:?}"
ROOT="\${MURPH_TEST_DURABLE_ROOT:?}"
MARKER="\${MURPH_TEST_TAR_MARKER:?}"
NOTE="$ROOT/vault/note.md"
BACKUP="$ROOT/vault/note.md.before-tar"
if [ ! -e "$MARKER" ]; then
  : > "$MARKER" || exit 1
  mv "$NOTE" "$BACKUP" || exit 1
  ln -s /tmp "$NOTE" || { mv "$BACKUP" "$NOTE"; exit 1; }
  "$REAL_TAR" "$@"
  status=$?
  rm -f "$NOTE"
  mv "$BACKUP" "$NOTE"
  exit "$status"
fi
exec "$REAL_TAR" "$@"
`,
        { mode: 0o700 },
      );
      await chmod(tarWrapperPath, 0o700);

      process.env.MURPH_TEST_DURABLE_ROOT = durableRoot;
      process.env.MURPH_TEST_REAL_TAR = realTarPath;
      process.env.MURPH_TEST_TAR_MARKER = tarMarkerPath;
      process.env.PATH = `${wrapperDir}${path.delimiter}${originalPath ?? ""}`;

      await expect(createEncryptedWorkspaceSnapshotFile({
        aad: buildHostedWorkspaceSnapshotV2Aad({
          objectKey,
          snapshotId,
          userId: "member_123",
        }),
        archiveEntries: await withPlannedStats([{
          absolutePath: notePath,
          archivePath: "vault/note.md",
          kind: "file",
        }]),
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot,
        ivBase64: Buffer.from(Uint8Array.from({ length: 12 }, (_, index) => index + 10))
          .toString("base64url"),
        maxEncryptedBytes: 16 * 1024 * 1024,
        outputDir: path.join(tempRoot, "scratch"),
      })).rejects.toThrow("Hosted workspace snapshot tar entry type is unsafe.");
      await expect(readFile(notePath, "utf8")).resolves.toBe("note\n");
    } finally {
      process.env.PATH = originalPath;
      delete process.env.MURPH_TEST_DURABLE_ROOT;
      delete process.env.MURPH_TEST_REAL_TAR;
      delete process.env.MURPH_TEST_TAR_MARKER;
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });

  it.each([
    {
      archivePatch: { encryptedObjectSha256: "0".repeat(64) },
      expectedError: "Hosted workspace snapshot encrypted digest does not match its ref.",
      name: "encrypted object digest",
    },
    {
      archivePatch: { plaintextArchiveSha256: "0".repeat(64) },
      expectedError: "Hosted workspace snapshot plaintext archive digest does not match its ref.",
      name: "plaintext archive digest",
    },
  ])("rejects $name mismatches without replacing the durable root", async ({
    archivePatch,
    expectedError,
  }) => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "workspace-snapshot-local-test-"));
    const sourceDurableRoot = path.join(tempRoot, "source", "durable");
    const sourceVaultRoot = path.join(sourceDurableRoot, "vault");
    const sourceOperatorHomeRoot = path.join(sourceDurableRoot, "home");
    const restoredDurableRoot = path.join(tempRoot, "restored", "durable");
    const dataKey = Uint8Array.from({ length: 32 }, (_, index) => index + 41);
    const snapshotId = "snapshot_digest_mismatch";
    const objectKey = "users/hsn_test/workspace-snapshots/snapshot_digest_mismatch.snapshot.enc";
    const userId = "member_123";

    try {
      await mkdir(sourceVaultRoot, { recursive: true });
      await mkdir(sourceOperatorHomeRoot, { recursive: true });
      await mkdir(restoredDurableRoot, { recursive: true });
      await writeFile(path.join(sourceVaultRoot, "note.md"), "new workspace\n", "utf8");
      await writeFile(path.join(restoredDurableRoot, "existing.txt"), "existing durable root\n", "utf8");
      const aad = buildHostedWorkspaceSnapshotV2Aad({
        objectKey,
        snapshotId,
        userId,
      });
      const archivePlan = await collectHostedWorkspaceSnapshotArchivePlan({
        durableRoot: sourceDurableRoot,
        operatorHomeRoot: sourceOperatorHomeRoot,
        vaultRoot: sourceVaultRoot,
      });
      const encrypted = await createEncryptedWorkspaceSnapshotFile({
        aad,
        archiveEntries: archivePlan.entries,
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot: sourceDurableRoot,
        ivBase64: Buffer.from(Uint8Array.from({ length: 12 }, (_, index) => index + 50))
          .toString("base64url"),
        maxEncryptedBytes: 16 * 1024 * 1024,
        outputDir: path.join(tempRoot, "scratch"),
      });
      const ref = createHostedWorkspaceSnapshotTestRef({
        aad,
        encrypted,
        objectKey,
        snapshotId,
        userId,
      });

      await expect(restoreEncryptedWorkspaceSnapshot({
        dataKey: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
        durableRoot: restoredDurableRoot,
        encryptedFilePath: encrypted.encryptedFilePath,
        ref: {
          ...ref,
          archive: {
            ...ref.archive,
            ...archivePatch,
          },
        },
      })).rejects.toThrow(expectedError);

      await expect(readFile(path.join(restoredDurableRoot, "existing.txt"), "utf8"))
        .resolves.toBe("existing durable root\n");
      await expect(access(path.join(restoredDurableRoot, "vault", "note.md")))
        .rejects.toThrow();
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
      dataKey.fill(0);
    }
  });
});

function createHostedWorkspaceSnapshotTestRef(input: {
  aad: HostedWorkspaceSnapshotV2Aad;
  encrypted: EncryptedWorkspaceSnapshotFile;
  objectKey: string;
  snapshotId: string;
  userId: string;
}): HostedWorkspaceSnapshotV2Ref {
  return {
    archive: {
      compression: input.encrypted.compression,
      encryptedByteSize: input.encrypted.encryptedByteSize,
      encryptedObjectSha256: input.encrypted.encryptedObjectSha256,
      fileCount: input.encrypted.fileCount,
      format: "tar",
      plaintextArchiveSha256: input.encrypted.plaintextArchiveSha256,
      totalPlainBytes: input.encrypted.totalPlainBytes,
    },
    createdAt: "2026-05-20T00:00:00.000Z",
    encryption: {
      aad: input.aad,
      ivBase64: input.encrypted.ivBase64,
      rootKeyId: "root_key_test",
      scheme: HOSTED_WORKSPACE_SNAPSHOT_ENCRYPTION_SCHEME,
      wrappedDataKey: "wrapped_data_key_test",
    },
    objectKey: input.objectKey,
    schema: HOSTED_WORKSPACE_SNAPSHOT_REF_SCHEMA,
    snapshotId: input.snapshotId,
    upload: HOSTED_WORKSPACE_SNAPSHOT_UPLOAD_KIND,
    userId: input.userId,
  };
}

async function createLegacyUstarEncryptedSnapshot(input: {
  aad: HostedWorkspaceSnapshotV2Aad;
  dataKey: string;
  durableRoot: string;
  ivBase64: string;
  notePath: string;
  outputDir: string;
}): Promise<EncryptedWorkspaceSnapshotFile> {
  await mkdir(input.outputDir, { mode: 0o700, recursive: true });
  const temporaryDirectoryPath = await mkdtemp(path.join(input.outputDir, "legacy-ustar-"));
  const tarPath = path.join(temporaryDirectoryPath, "workspace.tar");
  const compressedPath = path.join(temporaryDirectoryPath, "workspace.tar.zst");
  const encryptedFilePath = path.join(temporaryDirectoryPath, "workspace.snapshot.enc");
  const key = decodeHostedWorkspaceSnapshotV2DataKey(input.dataKey);

  try {
    await execFileAsync("tar", [
      "-C",
      input.durableRoot,
      "--format=ustar",
      "-cf",
      tarPath,
      "./vault/note.md",
    ]);
    await execFileAsync("zstd", [
      "-1",
      "--no-progress",
      "-T2",
      "-f",
      tarPath,
      "-o",
      compressedPath,
    ]);
    const compressedArchive = await readFile(compressedPath);
    const cipher = createCipheriv(
      "aes-256-gcm",
      Buffer.from(key),
      Buffer.from(input.ivBase64, "base64url"),
    );
    cipher.setAAD(Buffer.from(serializeHostedWorkspaceSnapshotV2Aad(input.aad)));
    const encryptedBytes = Buffer.concat([
      cipher.update(compressedArchive),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    await writeFile(encryptedFilePath, encryptedBytes, { mode: 0o600 });

    return {
      compression: HOSTED_WORKSPACE_SNAPSHOT_COMPRESSION,
      encryptedByteSize: encryptedBytes.byteLength,
      encryptedFilePath,
      encryptedMd5: createHash("md5").update(encryptedBytes).digest("hex"),
      encryptedObjectSha256: createHash("sha256").update(encryptedBytes).digest("hex"),
      fileCount: 1,
      ivBase64: input.ivBase64,
      plaintextArchiveSha256: createHash("sha256").update(compressedArchive).digest("hex"),
      temporaryDirectoryPath,
      totalPlainBytes: (await stat(input.notePath)).size,
    };
  } finally {
    key.fill(0);
  }
}

async function* streamEncryptedChunks(chunks: readonly Uint8Array[]): AsyncIterable<Uint8Array> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

async function* streamReusedEncryptedViews(bytes: Uint8Array, chunkSize: number): AsyncIterable<Uint8Array> {
  const storage = new Uint8Array(chunkSize + 6);
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    storage.fill(0xff);
    const chunk = bytes.subarray(offset, offset + chunkSize);
    storage.set(chunk, 3);
    yield storage.subarray(3, 3 + chunk.byteLength);
    yield new Uint8Array(0);
  }
  storage.fill(0xff);
}

const TEST_HOSTED_WORKSPACE_SNAPSHOT_AUTH_TAG_BYTES = 16;

function splitEncryptedSnapshotAcrossAuthTagBoundary(encryptedBytes: Buffer): Uint8Array[] {
  const ciphertextEnd =
    encryptedBytes.byteLength - TEST_HOSTED_WORKSPACE_SNAPSHOT_AUTH_TAG_BYTES;
  const nearAuthTag = Math.max(1, ciphertextEnd - 3);
  return [
    encryptedBytes.subarray(0, 1),
    encryptedBytes.subarray(1, nearAuthTag),
    encryptedBytes.subarray(nearAuthTag, ciphertextEnd + 1),
    encryptedBytes.subarray(ciphertextEnd + 1, ciphertextEnd + 8),
    encryptedBytes.subarray(ciphertextEnd + 8),
  ].filter((chunk) => chunk.byteLength > 0);
}


it("restores a sparse encrypted checkpoint without cold bytes, then verifies a lazy history read", async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "cold-snapshot-roundtrip-"));
  const source = path.join(tempRoot, "source");
  const vaultRoot = path.join(source, "vault");
  const restored = path.join(tempRoot, "restored");
  const relativePath = "ledger/integration-ingests/2020/2020-01.jsonl.br";
  try {
    await initializeVault({ vaultRoot });
    const record = buildIntegrationIngestRecord({ id: "xfm_cold", provider: "synthetic", source: "device",
      importedAt: "2020-01-01T00:00:00.000Z",
      parts: [buildIntegrationEvidencePart({ role: "payload", fileName: "payload.json", mediaType: "application/json", content: '{"synthetic":true}' })],
      eventOutputs: [], eventIdsComplete: true, sampleIds: [], sampleIdsComplete: true, eventCount: 0, sampleCount: 0 });
    const coldBytes = brotliCompressSync(Buffer.from(`${JSON.stringify(record)}\n`));
    await mkdir(path.dirname(path.join(vaultRoot, relativePath)), { recursive: true });
    await writeFile(path.join(vaultRoot, relativePath), coldBytes);
    const catalogue = resolveHostedMediaReferenceCataloguePath(vaultRoot);
    await mkdir(path.dirname(catalogue), { recursive: true });
    await writeFile(catalogue, JSON.stringify({ schema: HOSTED_MEDIA_REFS_SCHEMA, entries: [{
      relativePath, byteSize: coldBytes.length, sha256: createHash("sha256").update(coldBytes).digest("hex"),
      mediaId: "a".repeat(64), mediaKind: "integration-ingest", expiresAt: null,
    }] }));
    const plan = await collectHostedWorkspaceSnapshotArchivePlan({ durableRoot: source, vaultRoot, excludedVaultPaths: [relativePath] });
    const userId = "synthetic_cold_member";
    const snapshotId = "synthetic_cold_snapshot";
    const objectKey = "synthetic/cold-snapshot.enc";
    const aad = buildHostedWorkspaceSnapshotV2Aad({ userId, snapshotId, objectKey });
    const dataKey = encodeHostedWorkspaceSnapshotV2DataKey(new Uint8Array(32).fill(9));
    const encrypted = await createEncryptedWorkspaceSnapshotFile({ aad, archiveEntries: plan.entries,
      dataKey, durableRoot: source, ivBase64: Buffer.alloc(12, 3).toString("base64url"),
      maxEncryptedBytes: 16 * 1024 * 1024, outputDir: path.join(tempRoot, "scratch") });
    await restoreEncryptedWorkspaceSnapshot({ dataKey, durableRoot: restored,
      encryptedFilePath: encrypted.encryptedFilePath,
      ref: createHostedWorkspaceSnapshotTestRef({ aad, encrypted, objectKey, snapshotId, userId }) });
    const restoredVault = path.join(restored, "vault");
    await expect(readFile(path.join(restoredVault, relativePath))).rejects.toMatchObject({ code: "ENOENT" });
    const materialize = vi.fn(async (paths: readonly string[]) => {
      expect(paths).toEqual([relativePath]);
      await mkdir(path.dirname(path.join(restoredVault, relativePath)), { recursive: true });
      await writeFile(path.join(restoredVault, relativePath), coldBytes);
    });
    expect(materialize).not.toHaveBeenCalled();
    const entries = await withIntegrationIngestMaterializer(restoredVault, materialize, () => readIntegrationIngestEntries(restoredVault));
    expect(entries[0]?.record).toEqual(record);
    expect(materialize).toHaveBeenCalledOnce();
  } finally { await rm(tempRoot, { recursive: true, force: true }); }
});

// Hand-built archive entries carry the same plan-time stats the plan walk records.
async function withPlannedStats(
  entries: readonly Omit<WorkspaceSnapshotArchiveEntryInput, "mtimeMs" | "size">[],
): Promise<WorkspaceSnapshotArchiveEntryInput[]> {
  return await Promise.all(entries.map(async (entry) => {
    if (entry.kind === "directory") {
      return { ...entry, mtimeMs: null, size: null };
    }
    const stats = await stat(entry.absolutePath);
    return { ...entry, mtimeMs: stats.mtimeMs, size: stats.size };
  }));
}

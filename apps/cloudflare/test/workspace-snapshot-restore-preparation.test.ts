import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  HostedWorkspaceState,
} from "@murphai/hosted-execution/runtime-control";
import {
  buildHostedWorkspaceSnapshotV2FingerprintSha256,
  buildHostedWorkspaceSnapshotV2Aad,
  decodeHostedWorkspaceSnapshotV2DataKey,
  encodeHostedWorkspaceSnapshotV2DataKey,
  HOSTED_WORKSPACE_SNAPSHOT_COMPRESSION,
  HOSTED_WORKSPACE_SNAPSHOT_UPLOAD_KIND,
  HOSTED_WORKSPACE_SNAPSHOT_V2_ENCRYPTION_SCHEME,
  HOSTED_WORKSPACE_SNAPSHOT_V2_REF_SCHEMA,
  wrapHostedWorkspaceSnapshotV2DataKey,
  type HostedWorkspaceSnapshotV2Ref,
} from "@murphai/hosted-execution/workspace-snapshot-v2";

import type {
  HostedUserCryptoContext,
} from "../src/hosted-crypto/runtime-user-crypto-context.ts";
import {
  parseHostedExecutionRunnerJobInput,
} from "../src/runner-job-transport.ts";
import {
  createCloudflareWorkspaceSnapshotPort,
} from "../src/runtime-platform/workspace-snapshot-port.ts";
import {
  hostedWorkspaceSnapshotObjectKey,
} from "../src/storage-paths.ts";
import {
  createRuntimeProcessingCommandBudget,
  RUNTIME_PROCESSING_COMMAND_BUDGET_TIMEOUT_MESSAGE,
} from "../src/user-runner/runtime-command-budget.ts";
import {
  runHostedWorkspaceSnapshotRestorePreparationWithinBudget,
} from "../src/runtime-invocation-preparation.ts";
import {
  prepareHostedWorkspaceSnapshotRestore,
  type HostedWorkspaceSnapshotPreparedRestore,
} from "../src/workspace-snapshot-restore-preparation.ts";
import {
  createEncryptedWorkspaceSnapshotFile,
  type EncryptedWorkspaceSnapshotFile,
} from "../src/workspace-snapshot-local.ts";

const TEST_USER_ID = "member_snapshot_restore_prepare";
const TEST_ROOT_KEY_ID = "root_key_snapshot_restore_prepare";

interface SnapshotFixture {
  cryptoContext: HostedUserCryptoContext;
  dataKey: Uint8Array;
  dataKeyBase64: string;
  ref: HostedWorkspaceSnapshotV2Ref;
  rootKey: Uint8Array;
  workspace: HostedWorkspaceState;
}

describe("workspace snapshot restore preparation", () => {
  it("unwraps the data key and presigns the selected snapshot before runner dispatch", async () => {
    const fixture = await createSnapshotFixture();
    try {
      const prepared = await prepareHostedWorkspaceSnapshotRestore({
        configSource: createPresignConfig(),
        crypto: fixture.cryptoContext,
        userId: TEST_USER_ID,
        workspace: fixture.workspace,
      });

      expect(prepared).not.toBeNull();
      expect(prepared?.snapshotFingerprint).toBe(
        buildHostedWorkspaceSnapshotV2FingerprintSha256(fixture.ref),
      );
      const getUrl = new URL(prepared?.getUrl ?? "");
      expect(getUrl.hostname).toBe("account123.r2.cloudflarestorage.com");
      expect(getUrl.pathname).toContain("/murph-test/");
      expect(getUrl.searchParams.get("X-Amz-Date")).toMatch(/^\d{8}T\d{6}Z$/u);
      expect(getUrl.searchParams.get("X-Amz-Expires")).toBe("3600");

      const decoded = decodeHostedWorkspaceSnapshotV2DataKey(
        prepared?.dataKey ?? "",
      );
      try {
        expect(decoded).toEqual(fixture.dataKey);
      } finally {
        decoded.fill(0);
      }
    } finally {
      fixture.dataKey.fill(0);
      fixture.rootKey.fill(0);
    }
  });

  it("carries prepared restore data through the existing runner job transport", async () => {
    const fixture = await createSnapshotFixture();
    try {
      const prepared = await prepareHostedWorkspaceSnapshotRestore({
        configSource: createPresignConfig(),
        crypto: fixture.cryptoContext,
        userId: TEST_USER_ID,
        workspace: fixture.workspace,
      });
      if (!prepared) {
        throw new Error("Expected a prepared snapshot restore fixture.");
      }

      const parsed = parseHostedExecutionRunnerJobInput({
        kind: "workspace-invocation",
        preparedSnapshotRestore: prepared,
        request: {
          attemptId: "attempt_snapshot_restore_prepare",
          leaseGeneration: "7",
          userId: TEST_USER_ID,
          workspace: fixture.workspace,
          workspaceVersion: fixture.workspace.version,
        },
      });

      expect(parsed.preparedSnapshotRestore).toEqual(prepared);
      expect(() => parseHostedExecutionRunnerJobInput({
        kind: "workspace-invocation",
        preparedSnapshotRestore: {
          ...prepared,
          snapshotFingerprint: "not-a-sha256",
        },
        request: {
          attemptId: "attempt_snapshot_restore_prepare",
          leaseGeneration: "7",
          userId: TEST_USER_ID,
          workspace: fixture.workspace,
          workspaceVersion: fixture.workspace.version,
        },
      })).toThrow(/snapshotFingerprint/u);
      expect(() => parseHostedExecutionRunnerJobInput({
        kind: "workspace-invocation",
        preparedSnapshotRestore: {
          ...prepared,
          getUrl: "not a url",
        },
        request: {
          attemptId: "attempt_snapshot_restore_prepare",
          leaseGeneration: "7",
          userId: TEST_USER_ID,
          workspace: fixture.workspace,
          workspaceVersion: fixture.workspace.version,
        },
      })).toThrow(
        "Hosted execution runner job input.preparedSnapshotRestore.getUrl must be a valid URL.",
      );
    } finally {
      fixture.dataKey.fill(0);
      fixture.rootKey.fill(0);
    }
  });

  it("keeps ref-binding validation fatal while treating control-plane reads as best effort", async () => {
    const fixture = await createSnapshotFixture();
    try {
      const onPresignUnavailable = vi.fn();
      await expect(prepareHostedWorkspaceSnapshotRestore({
        configSource: {},
        crypto: fixture.cryptoContext,
        onPreparationUnavailable: onPresignUnavailable,
        userId: TEST_USER_ID,
        workspace: fixture.workspace,
      })).resolves.toBeNull();
      expect(onPresignUnavailable).toHaveBeenCalledOnce();

      // A snapshot wrapped under a now-rotated root must not clear the runner
      // write fence: a matching warm-clean marker can warm-restore without ever
      // resolving the historical key. The fenced cold path still fails closed
      // because it re-attempts the same control-plane reads under the fence.
      const onMissingRootUnavailable = vi.fn();
      await expect(prepareHostedWorkspaceSnapshotRestore({
        configSource: createPresignConfig(),
        crypto: {
          ...fixture.cryptoContext,
          async resolveKeyById() {
            return null;
          },
          rootKeyId: "root_key_missing_from_runtime_context",
        },
        onPreparationUnavailable: onMissingRootUnavailable,
        userId: TEST_USER_ID,
        workspace: fixture.workspace,
      })).resolves.toBeNull();
      expect(onMissingRootUnavailable).toHaveBeenCalledOnce();
      expect(onMissingRootUnavailable.mock.calls[0]?.[0]).toMatchObject({
        message: "Hosted workspace snapshot root key is unavailable.",
      });

      const onResolveFailureUnavailable = vi.fn();
      const resolveFailure = new Error("Hosted historical root lookup transient failure.");
      await expect(prepareHostedWorkspaceSnapshotRestore({
        configSource: createPresignConfig(),
        crypto: {
          ...fixture.cryptoContext,
          async resolveKeyById() {
            throw resolveFailure;
          },
          rootKeyId: "root_key_missing_from_runtime_context",
        },
        onPreparationUnavailable: onResolveFailureUnavailable,
        userId: TEST_USER_ID,
        workspace: fixture.workspace,
      })).resolves.toBeNull();
      expect(onResolveFailureUnavailable).toHaveBeenCalledOnce();
      expect(onResolveFailureUnavailable.mock.calls[0]?.[0]).toBe(resolveFailure);

      const onFatalUnavailable = vi.fn();
      await expect(prepareHostedWorkspaceSnapshotRestore({
        configSource: createPresignConfig(),
        crypto: fixture.cryptoContext,
        onPreparationUnavailable: onFatalUnavailable,
        userId: TEST_USER_ID,
        workspace: {
          ...fixture.workspace,
          snapshotRef: {
            ...fixture.ref,
            encryption: {
              ...fixture.ref.encryption,
              rootKeyId: "root_key_mismatch",
            },
          },
        },
      })).rejects.toThrow(
        "Hosted workspace snapshot wrapped data key root did not match its ref.",
      );
      expect(onFatalUnavailable).not.toHaveBeenCalled();
    } finally {
      fixture.dataKey.fill(0);
      fixture.rootKey.fill(0);
    }
  });

  it("uses prepared restore data without calling unwrap or presign control routes", async () => {
    const fixture = await createSnapshotFixture();
    const getUrl = createPreparedGetUrl("prepared-snapshot.enc");
    const fetchMock = vi.fn(async () => new Response("unavailable", { status: 500 }));
    const port = createCloudflareWorkspaceSnapshotPort({
      boundUserId: TEST_USER_ID,
      fetchImpl: fetchMock as typeof fetch,
      preparedSnapshotRestore: createPreparedRestore(fixture, getUrl),
      timeoutMs: 5_000,
      workspaceCheckpointBridge: createWorkspaceCheckpointBridge(),
    });

    try {
      await expect(port.restoreWorkspaceSnapshot({
        durableRoot: "/tmp/unused-prepared-snapshot-restore",
        ref: fixture.ref,
      })).rejects.toThrow(/Hosted workspace snapshot fetch failed with HTTP 500/u);

      expect(fetchMock).toHaveBeenCalled();
      for (const call of fetchMock.mock.calls) {
        expect(readRequestUrl(call)).toBe(getUrl);
      }
    } finally {
      fixture.dataKey.fill(0);
      fixture.rootKey.fill(0);
    }
  });

  it("fails closed before fetch when prepared data targets another snapshot", async () => {
    const fixture = await createSnapshotFixture();
    const fetchMock = vi.fn(async () => new Response("unexpected", { status: 500 }));
    const port = createCloudflareWorkspaceSnapshotPort({
      boundUserId: TEST_USER_ID,
      fetchImpl: fetchMock as typeof fetch,
      preparedSnapshotRestore: {
        ...createPreparedRestore(fixture, createPreparedGetUrl("mismatch.enc")),
        snapshotFingerprint: "f".repeat(64),
      },
      timeoutMs: 5_000,
      workspaceCheckpointBridge: createWorkspaceCheckpointBridge(),
    });

    try {
      await expect(port.restoreWorkspaceSnapshot({
        durableRoot: "/tmp/unused-mismatched-snapshot-restore",
        ref: fixture.ref,
      })).rejects.toThrow(
        "Hosted workspace snapshot prepared restore did not match the selected snapshot.",
      );
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fixture.dataKey.fill(0);
      fixture.rootKey.fill(0);
    }
  });

  it("fails closed before fetch when prepared data is expired", async () => {
    const fixture = await createSnapshotFixture();
    const fetchMock = vi.fn(async () => new Response("unexpected", { status: 500 }));
    const port = createCloudflareWorkspaceSnapshotPort({
      boundUserId: TEST_USER_ID,
      fetchImpl: fetchMock as typeof fetch,
      preparedSnapshotRestore: createPreparedRestore(
        fixture,
        createPreparedGetUrl("expired.enc", 1, Date.now() - 60_000),
      ),
      timeoutMs: 5_000,
      workspaceCheckpointBridge: createWorkspaceCheckpointBridge(),
    });

    try {
      await expect(port.restoreWorkspaceSnapshot({
        durableRoot: "/tmp/unused-expired-snapshot-restore",
        ref: fixture.ref,
      })).rejects.toThrow(
        "Hosted workspace snapshot prepared restore URL is expired or too close to expiry.",
      );
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fixture.dataKey.fill(0);
      fixture.rootKey.fill(0);
    }
  });

  it.each([false, true])("starts fresh unwrap and presign reads in parallel with prepared bypass=%s", async (bypassPrepared) => {
    const fixture = await createSnapshotFixture();
    const getUrl = "https://r2.example.test/fallback-snapshot.enc";
    const unwrapStarted = createDeferred<void>();
    const presignStarted = createDeferred<void>();
    const events: string[] = [];
    const fetchMock = vi.fn(async (...args: Parameters<typeof fetch>) => {
      const url = readRequestUrl(args);
      if (url.endsWith(`/workspace-snapshots/${fixture.ref.snapshotId}/data-key/unwrap`)) {
        events.push("unwrap:start");
        unwrapStarted.resolve();
        await withBarrierTimeout(presignStarted.promise);
        events.push("unwrap:end");
        return jsonResponse({ dataKey: fixture.dataKeyBase64 });
      }
      if (url.endsWith(`/workspace-snapshots/${fixture.ref.snapshotId}/presign-get`)) {
        events.push("presign:start");
        presignStarted.resolve();
        await withBarrierTimeout(unwrapStarted.promise);
        events.push("presign:end");
        return jsonResponse({
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          getUrl,
        });
      }
      if (url === getUrl) {
        return new Response("unavailable", { status: 500 });
      }
      return new Response("unexpected", { status: 500 });
    });
    const port = createCloudflareWorkspaceSnapshotPort({
      boundUserId: TEST_USER_ID,
      ...(bypassPrepared ? { preparedSnapshotRestore: {
        ...createPreparedRestore(fixture, createPreparedGetUrl("unused.enc")),
        snapshotFingerprint: "f".repeat(64),
      } } : {}),
      fetchImpl: fetchMock as typeof fetch,
      timeoutMs: 5_000,
      workspaceCheckpointBridge: createWorkspaceCheckpointBridge(),
    });

    try {
      await expect(port.restoreWorkspaceSnapshot({
        durableRoot: "/tmp/unused-fallback-snapshot-restore",
        ref: fixture.ref,
        ...(bypassPrepared ? { usePreparedRestore: false } : {}),
      })).rejects.toThrow(/Hosted workspace snapshot fetch failed with HTTP 500/u);
      expect(events.slice(0, 2).sort()).toEqual([
        "presign:start",
        "unwrap:start",
      ]);
    } finally {
      fixture.dataKey.fill(0);
      fixture.rootKey.fill(0);
    }
  });
});

describe("committed checkpoint archive reuse", () => {
  it("restores the retained archive for the exact ref without unwrap, presign, or R2 reads", async () => {
    const fixture = await createSnapshotFixture();
    const root = await mkdtemp(path.join(tmpdir(), "snapshot-committed-archive-"));
    const fetchMock = vi.fn(async () => new Response("unavailable", { status: 500 }));
    try {
      const { encrypted, ref } = await createCommittedArchive(fixture, root);
      const port = createLocalArchivePort(fetchMock);
      await port.retainCommittedSnapshotArchive?.({
        dataKey: fixture.dataKeyBase64,
        encryptedFilePath: encrypted.encryptedFilePath,
        ref,
        temporaryDirectoryPath: encrypted.temporaryDirectoryPath,
      });
      const vaultOnlyRoot = path.join(root, "vault-only", "durable");

      const timing = await port.restoreWorkspaceSnapshot({
        durableRoot: vaultOnlyRoot,
        extractPaths: ["./vault"],
        ref,
        usePreparedRestore: false,
      });

      expect(timing?.localCheckpointArchive).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      await expect(readdir(vaultOnlyRoot)).resolves.toEqual(["vault"]);
      await expect(readFile(path.join(vaultOnlyRoot, "vault", "note.md"), "utf8"))
        .resolves.toBe("committed vault note\n");
      // The retained bytes stay valid for the next exact-ref reader.
      await expect(access(encrypted.encryptedFilePath)).resolves.toBeUndefined();

      // Startup restores keep the prepared/R2 path even for the same ref.
      await expect(port.restoreWorkspaceSnapshot({
        durableRoot: path.join(root, "startup", "durable"),
        ref,
      })).rejects.toThrow();
      expect(fetchMock).toHaveBeenCalled();

      await port.releaseCommittedSnapshotArchive?.();
      await expect(access(encrypted.temporaryDirectoryPath)).rejects.toThrow();
      fetchMock.mockClear();
      await expect(port.restoreWorkspaceSnapshot({
        durableRoot: path.join(root, "released", "durable"),
        ref,
        usePreparedRestore: false,
      })).rejects.toThrow();
      expect(fetchMock).toHaveBeenCalled();
    } finally {
      fixture.dataKey.fill(0);
      fixture.rootKey.fill(0);
      await rm(root, { force: true, recursive: true });
    }
  });

  it("reads R2 for another ref and keeps the retained archive", async () => {
    const fixture = await createSnapshotFixture();
    const root = await mkdtemp(path.join(tmpdir(), "snapshot-committed-other-ref-"));
    const fetchMock = vi.fn(async () => new Response("unavailable", { status: 500 }));
    try {
      const { encrypted, ref } = await createCommittedArchive(fixture, root);
      const port = createLocalArchivePort(fetchMock);
      await port.retainCommittedSnapshotArchive?.({
        dataKey: fixture.dataKeyBase64,
        encryptedFilePath: encrypted.encryptedFilePath,
        ref,
        temporaryDirectoryPath: encrypted.temporaryDirectoryPath,
      });

      await expect(port.restoreWorkspaceSnapshot({
        durableRoot: path.join(root, "other", "durable"),
        ref: { ...ref, createdAt: "2026-06-24T00:00:00.000Z" },
        usePreparedRestore: false,
      })).rejects.toThrow(/Hosted workspace snapshot/u);

      expect(fetchMock).toHaveBeenCalled();
      await expect(access(encrypted.encryptedFilePath)).resolves.toBeUndefined();
    } finally {
      fixture.dataKey.fill(0);
      fixture.rootKey.fill(0);
      await rm(root, { force: true, recursive: true });
    }
  });

  it("falls back to R2 and drops a retained archive that fails verification", async () => {
    const fixture = await createSnapshotFixture();
    const root = await mkdtemp(path.join(tmpdir(), "snapshot-committed-tampered-"));
    const fetchMock = vi.fn(async () => new Response("unavailable", { status: 500 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { encrypted, ref } = await createCommittedArchive(fixture, root);
      const bytes = await readFile(encrypted.encryptedFilePath);
      bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
      await writeFile(encrypted.encryptedFilePath, bytes);
      const port = createLocalArchivePort(fetchMock);
      await port.retainCommittedSnapshotArchive?.({
        dataKey: fixture.dataKeyBase64,
        encryptedFilePath: encrypted.encryptedFilePath,
        ref,
        temporaryDirectoryPath: encrypted.temporaryDirectoryPath,
      });
      const durableRoot = path.join(root, "tampered", "durable");
      await mkdir(durableRoot, { recursive: true });
      await writeFile(path.join(durableRoot, "existing.md"), "keep\n");

      await expect(port.restoreWorkspaceSnapshot({
        durableRoot,
        extractPaths: ["./vault"],
        ref,
        usePreparedRestore: false,
      })).rejects.toThrow(/Hosted workspace snapshot/u);

      expect(fetchMock).toHaveBeenCalled();
      await expect(access(encrypted.temporaryDirectoryPath)).rejects.toThrow();
      await expect(readdir(durableRoot)).resolves.toEqual(["existing.md"]);
    } finally {
      warn.mockRestore();
      fixture.dataKey.fill(0);
      fixture.rootKey.fill(0);
      await rm(root, { force: true, recursive: true });
    }
  });

  it("deletes the replaced archive when a newer checkpoint is retained", async () => {
    const fixture = await createSnapshotFixture();
    const root = await mkdtemp(path.join(tmpdir(), "snapshot-committed-replaced-"));
    const fetchMock = vi.fn(async () => new Response("unavailable", { status: 500 }));
    try {
      const first = await createCommittedArchive(fixture, root);
      const second = await createCommittedArchive(fixture, root);
      const port = createLocalArchivePort(fetchMock);
      for (const { encrypted, ref } of [first, second]) {
        await port.retainCommittedSnapshotArchive?.({
          dataKey: fixture.dataKeyBase64,
          encryptedFilePath: encrypted.encryptedFilePath,
          ref,
          temporaryDirectoryPath: encrypted.temporaryDirectoryPath,
        });
      }

      await expect(access(first.encrypted.temporaryDirectoryPath)).rejects.toThrow();
      await expect(access(second.encrypted.encryptedFilePath)).resolves.toBeUndefined();
      await port.releaseCommittedSnapshotArchive?.();
      await expect(access(second.encrypted.temporaryDirectoryPath)).rejects.toThrow();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fixture.dataKey.fill(0);
      fixture.rootKey.fill(0);
      await rm(root, { force: true, recursive: true });
    }
  });

  it("falls back cleanly to R2 without an uncaught stream error when a newer checkpoint replaces the retained archive mid-restore", async () => {
    const fixture = await createSnapshotFixture();
    const root = await mkdtemp(path.join(tmpdir(), "snapshot-committed-race-"));
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => {
      uncaught.push(error);
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    process.on("uncaughtException", onUncaught);
    try {
      const first = await createCommittedArchive(fixture, root);
      const second = await createCommittedArchive(fixture, root);
      const firstEncryptedBytes = await readFile(first.encrypted.encryptedFilePath);
      const fetchMock = vi.fn(async (...args: unknown[]) => {
        const url = readRequestUrl(args);
        if (url.endsWith(`/workspace-snapshots/${first.ref.snapshotId}/data-key/unwrap`)) {
          return jsonResponse({ dataKey: fixture.dataKeyBase64 });
        }
        if (url.endsWith(`/workspace-snapshots/${first.ref.snapshotId}/presign-get`)) {
          return jsonResponse({
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            getUrl: createPreparedGetUrl("first.snapshot.enc"),
          });
        }
        if (url.startsWith("https://r2.example.test/first.snapshot.enc")) {
          return new Response(new Uint8Array(firstEncryptedBytes), { status: 200 });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      });
      const port = createLocalArchivePort(fetchMock);
      await port.retainCommittedSnapshotArchive?.({
        dataKey: fixture.dataKeyBase64,
        encryptedFilePath: first.encrypted.encryptedFilePath,
        ref: first.ref,
        temporaryDirectoryPath: first.encrypted.temporaryDirectoryPath,
      });

      const durableRoot = path.join(root, "raced", "durable");
      const restorePromise = port.restoreWorkspaceSnapshot({
        durableRoot,
        extractPaths: ["./vault"],
        ref: first.ref,
        usePreparedRestore: false,
      });
      // Replace the retained archive immediately after restore starts so an
      // intervening unlink races stat/mkdir before stream consumption.
      await stat(first.encrypted.encryptedFilePath).catch(() => undefined);
      await port.retainCommittedSnapshotArchive?.({
        dataKey: fixture.dataKeyBase64,
        encryptedFilePath: second.encrypted.encryptedFilePath,
        ref: second.ref,
        temporaryDirectoryPath: second.encrypted.temporaryDirectoryPath,
      });

      const timing = await restorePromise;
      expect(uncaught).toEqual([]);
      expect(await readFile(path.join(durableRoot, "vault", "note.md"), "utf8")).toBe(
        "committed vault note\n",
      );
      await expect(access(second.encrypted.encryptedFilePath)).resolves.toBeUndefined();
      // Either the local read won before replacement or it fell back cleanly to R2.
      if (!timing || timing.localCheckpointArchive !== true) {
        expect(fetchMock).toHaveBeenCalled();
      }
    } finally {
      process.off("uncaughtException", onUncaught);
      warn.mockRestore();
      fixture.dataKey.fill(0);
      fixture.rootKey.fill(0);
      await rm(root, { force: true, recursive: true });
    }
  });
});

describe("runHostedWorkspaceSnapshotRestorePreparationWithinBudget", () => {
  it("runs the operation directly when no budget is configured", async () => {
    const onBudgetTimeout = vi.fn();
    const expected: HostedWorkspaceSnapshotPreparedRestore = {
      dataKey: "00".repeat(32),
      getUrl: "https://r2.example.test/object.enc?X-Amz-Date=20260623T000000Z&X-Amz-Expires=60",
      snapshotFingerprint: "a".repeat(64),
    };

    await expect(runHostedWorkspaceSnapshotRestorePreparationWithinBudget({
      budget: null,
      onBudgetTimeout,
      operation: async () => expected,
      stepTimeoutMs: 60_000,
    })).resolves.toBe(expected);
    expect(onBudgetTimeout).not.toHaveBeenCalled();
  });

  it("treats a budget step timeout as preparation unavailable instead of clearing the fence", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-06-24T00:00:00.000Z"));
      const onBudgetTimeout = vi.fn();
      const budget = createRuntimeProcessingCommandBudget({
        commandTimeoutMs: 1_002,
        startedAtMs: Date.now(),
        // Margin is 1000ms, so an effective deadline of +2ms keeps the step's
        // setTimeout small enough to fire deterministically under fake timers.
      });

      const promise = runHostedWorkspaceSnapshotRestorePreparationWithinBudget({
        budget,
        onBudgetTimeout,
        operation: () => new Promise<HostedWorkspaceSnapshotPreparedRestore>(() => {}),
        stepTimeoutMs: 60_000,
      });

      await vi.advanceTimersByTimeAsync(50);

      await expect(promise).resolves.toBeNull();
      expect(onBudgetTimeout).toHaveBeenCalledOnce();
      expect(onBudgetTimeout.mock.calls[0]?.[0]).toMatchObject({
        message: RUNTIME_PROCESSING_COMMAND_BUDGET_TIMEOUT_MESSAGE,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("propagates non-budget errors from the operation", async () => {
    const onBudgetTimeout = vi.fn();
    const innerError = new Error("inner-prep-failure");
    const budget = createRuntimeProcessingCommandBudget({
      commandTimeoutMs: null,
      startedAtMs: Date.now(),
    });

    await expect(runHostedWorkspaceSnapshotRestorePreparationWithinBudget({
      budget,
      onBudgetTimeout,
      operation: async () => {
        throw innerError;
      },
      stepTimeoutMs: 60_000,
    })).rejects.toBe(innerError);
    expect(onBudgetTimeout).not.toHaveBeenCalled();
  });
});

async function createSnapshotFixture(): Promise<SnapshotFixture> {
  const snapshotId = "snapshot_restore_prepare_test";
  const objectKey = await hostedWorkspaceSnapshotObjectKey({
    snapshotId,
    userId: TEST_USER_ID,
  });
  const aad = buildHostedWorkspaceSnapshotV2Aad({
    objectKey,
    snapshotId,
    userId: TEST_USER_ID,
  });
  const rootKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
  const dataKey = Uint8Array.from({ length: 32 }, (_, index) => 255 - index);
  const wrappedDataKey = await wrapHostedWorkspaceSnapshotV2DataKey({
    aad,
    dataKey,
    rootKey,
    rootKeyId: TEST_ROOT_KEY_ID,
  });
  const ref: HostedWorkspaceSnapshotV2Ref = {
    archive: {
      compression: HOSTED_WORKSPACE_SNAPSHOT_COMPRESSION,
      encryptedByteSize: 128,
      encryptedObjectSha256: "a".repeat(64),
      fileCount: 1,
      format: "tar",
      plaintextArchiveSha256: "b".repeat(64),
      totalPlainBytes: 64,
    },
    createdAt: "2026-06-23T00:00:00.000Z",
    encryption: {
      aad,
      ivBase64: "AQIDBAUGBwgJCgsM",
      rootKeyId: TEST_ROOT_KEY_ID,
      scheme: HOSTED_WORKSPACE_SNAPSHOT_V2_ENCRYPTION_SCHEME,
      wrappedDataKey,
    },
    objectKey,
    schema: HOSTED_WORKSPACE_SNAPSHOT_V2_REF_SCHEMA,
    snapshotId,
    upload: HOSTED_WORKSPACE_SNAPSHOT_UPLOAD_KIND,
    userId: TEST_USER_ID,
  };
  const workspace: HostedWorkspaceState = {
    checkpointedAt: "2026-06-23T00:00:00.000Z",
    createdAt: "2026-06-23T00:00:00.000Z",
    snapshotRef: ref,
    updatedAt: "2026-06-23T00:00:00.000Z",
    userId: TEST_USER_ID,
    version: "7",
  };
  const cryptoContext = {
    cacheMaxAgeMs: 60_000,
    cryptoContextVersion: "1",
    domain: "runtime",
    envelope: {} as HostedUserCryptoContext["envelope"],
    fetchedAtMs: Date.now(),
    keysById: {
      [TEST_ROOT_KEY_ID]: rootKey,
    },
    async resolveKeyById(rootKeyId: string) {
      return rootKeyId === TEST_ROOT_KEY_ID ? rootKey : null;
    },
    rootKey,
    rootKeyId: TEST_ROOT_KEY_ID,
  } satisfies HostedUserCryptoContext;

  return {
    cryptoContext,
    dataKey,
    dataKeyBase64: encodeHostedWorkspaceSnapshotV2DataKey(dataKey),
    ref,
    rootKey,
    workspace,
  };
}

// Builds a real encrypted archive bound to the fixture's AAD and data key, as
// an idle checkpoint would before Web commits it.
async function createCommittedArchive(
  fixture: SnapshotFixture,
  root: string,
): Promise<{ encrypted: EncryptedWorkspaceSnapshotFile; ref: HostedWorkspaceSnapshotV2Ref }> {
  const source = path.join(root, "source", "durable");
  const files = [
    { archivePath: "vault/note.md", content: "committed vault note\n" },
    { archivePath: "home/settings.toml", content: "synthetic = true\n" },
  ];
  const archiveEntries = [];
  for (const file of files) {
    const absolutePath = path.join(source, file.archivePath);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, file.content);
    const { mtimeMs, size } = await stat(absolutePath);
    archiveEntries.push({ absolutePath, archivePath: file.archivePath, kind: "file" as const, mtimeMs, size });
  }
  const encrypted = await createEncryptedWorkspaceSnapshotFile({
    aad: fixture.ref.encryption.aad,
    archiveEntries,
    dataKey: fixture.dataKeyBase64,
    durableRoot: source,
    ivBase64: fixture.ref.encryption.ivBase64,
    maxEncryptedBytes: 1024 * 1024,
    outputDir: path.join(root, "archives"),
  });
  return {
    encrypted,
    ref: {
      ...fixture.ref,
      archive: {
        ...fixture.ref.archive,
        encryptedByteSize: encrypted.encryptedByteSize,
        encryptedObjectSha256: encrypted.encryptedObjectSha256,
        fileCount: encrypted.fileCount,
        plaintextArchiveSha256: encrypted.plaintextArchiveSha256,
        totalPlainBytes: encrypted.totalPlainBytes,
      },
    },
  };
}

function createLocalArchivePort(fetchMock: ReturnType<typeof vi.fn>) {
  return createCloudflareWorkspaceSnapshotPort({
    boundUserId: TEST_USER_ID,
    fetchImpl: fetchMock as typeof fetch,
    timeoutMs: 5_000,
    workspaceCheckpointBridge: createWorkspaceCheckpointBridge(),
  });
}

function createPresignConfig(): Record<string, string> {
  return {
    HOSTED_R2_PRESIGN_ACCESS_KEY_ID: "test-access-key",
    HOSTED_R2_PRESIGN_ACCOUNT_ID: "account123",
    HOSTED_R2_PRESIGN_BUCKET_NAME: "murph-test",
    HOSTED_R2_PRESIGN_SECRET_ACCESS_KEY: "test-secret-key",
  };
}

function createPreparedRestore(
  fixture: SnapshotFixture,
  getUrl: string,
): HostedWorkspaceSnapshotPreparedRestore {
  return {
    dataKey: fixture.dataKeyBase64,
    getUrl,
    snapshotFingerprint: buildHostedWorkspaceSnapshotV2FingerprintSha256(fixture.ref),
  };
}

function createPreparedGetUrl(
  pathname: string,
  expiresSeconds = 60,
  issuedAtMs = Date.now(),
): string {
  const issuedAt = new Date(issuedAtMs).toISOString()
    .replace(/[:-]/gu, "")
    .replace(/\.\d{3}Z$/u, "Z");
  return `https://r2.example.test/${pathname}?X-Amz-Date=${issuedAt}&X-Amz-Expires=${expiresSeconds}&X-Amz-Signature=test`;
}

function createWorkspaceCheckpointBridge() {
  return {
    readCurrentLease: () => ({
      attemptId: "attempt_snapshot_restore_prepare",
      leaseGeneration: "7",
      userId: TEST_USER_ID,
      workspaceVersion: "7",
    }),
  };
}

function readRequestUrl(args: readonly unknown[]): string {
  const [input, init] = args;
  if (input instanceof Request) {
    return input.url;
  }
  if (input instanceof URL || typeof input === "string") {
    return new Request(input, init as RequestInit | undefined).url;
  }
  throw new TypeError("Expected fetch-compatible request input.");
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: {
      "content-type": "application/json; charset=utf-8",
    },
    status: 200,
  });
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

async function withBarrierTimeout(promise: Promise<void>): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error("Expected unwrap and presign restore reads to overlap."));
        }, 250);
      }),
    ]);
  } finally {
    if (timeout !== null) {
      clearTimeout(timeout);
    }
  }
}

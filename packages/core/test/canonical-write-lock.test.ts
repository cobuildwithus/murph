import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";

import { afterEach, test, vi } from "vitest";
import { normalizeCliTiming, type CliTiming } from "@murphai/runtime-state/cli-timing";

const tempRoots: string[] = [];

async function loadCoreIndex() {
  return await import("../src/index.ts");
}

async function loadCanonicalWriteLockModule() {
  return await import("../src/operations/canonical-write-lock.ts");
}

async function makeScratchRoot(prefix = "murph-core-lock-"): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

async function makeVaultRoot(): Promise<string> {
  const vaultRoot = await makeScratchRoot();
  const { initializeVault } = await loadCoreIndex();
  await initializeVault({ vaultRoot });
  return vaultRoot;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.doUnmock("@murphai/runtime-state/node");
  vi.resetModules();

  await Promise.all(
    tempRoots.splice(0).map((vaultRoot) =>
      fs.rm(vaultRoot, {
        recursive: true,
        force: true,
      }),
    ),
  );
});

test("canonical write lock reports active, stale, missing, malformed, and unlocked states from on-disk metadata", async () => {
  const vaultRoot = await makeVaultRoot();
  const { acquireCanonicalWriteLock, inspectCanonicalWriteLock, CANONICAL_WRITE_LOCK_DIRECTORY, CANONICAL_WRITE_LOCK_METADATA_PATH } =
    await loadCanonicalWriteLockModule();

  const lock = await acquireCanonicalWriteLock(vaultRoot);

  try {
    const active = await inspectCanonicalWriteLock(vaultRoot);
    assert.equal(active.state, "active");
    assert.equal(active.relativePath, CANONICAL_WRITE_LOCK_DIRECTORY);
    assert.equal(active.metadata.pid, process.pid);
    assert.equal(typeof active.metadata.command, "string");
    assert.equal(active.metadata.command.length > 0, true);
    assert.equal(typeof active.metadata.host, "string");
    assert.equal(active.metadata.host.length > 0, true);
  } finally {
    await lock.release();
  }

  const unlocked = await inspectCanonicalWriteLock(vaultRoot);
  assert.deepEqual(unlocked, {
    state: "unlocked",
    relativePath: CANONICAL_WRITE_LOCK_DIRECTORY,
  });

  await fs.mkdir(path.join(vaultRoot, CANONICAL_WRITE_LOCK_DIRECTORY), { recursive: true });
  const missingMetadata = await inspectCanonicalWriteLock(vaultRoot);
  assert.equal(missingMetadata.state, "stale");
  assert.equal(missingMetadata.metadata, null);
  assert.match(missingMetadata.reason, /Missing owner\.json metadata\./u);

  await fs.writeFile(
    path.join(vaultRoot, CANONICAL_WRITE_LOCK_METADATA_PATH),
    "{ not json }\n",
    "utf8",
  );
  const malformedMetadata = await inspectCanonicalWriteLock(vaultRoot);
  assert.equal(malformedMetadata.state, "stale");
  assert.equal(malformedMetadata.metadata, null);
  assert.match(malformedMetadata.reason, /Canonical write lock metadata is malformed\./u);
});

test("canonical write lock treats dead local pids as stale and foreign hosts as active", async () => {
  const vaultRoot = await makeVaultRoot();
  const { acquireCanonicalWriteLock, inspectCanonicalWriteLock, CANONICAL_WRITE_LOCK_DIRECTORY, CANONICAL_WRITE_LOCK_METADATA_PATH } =
    await loadCanonicalWriteLockModule();
  const firstLock = await acquireCanonicalWriteLock(vaultRoot);
  let localHost = "";

  try {
    const metadataText = await fs.readFile(path.join(vaultRoot, CANONICAL_WRITE_LOCK_METADATA_PATH), "utf8");
    const metadata = JSON.parse(metadataText) as {
      host: string;
    };
    localHost = metadata.host;
  } finally {
    await firstLock.release();
  }

  await fs.mkdir(path.join(vaultRoot, CANONICAL_WRITE_LOCK_DIRECTORY), { recursive: true });
  await fs.writeFile(
    path.join(vaultRoot, CANONICAL_WRITE_LOCK_METADATA_PATH),
    `${JSON.stringify(
      {
        pid: 999_999,
        command: "test-lock-holder",
        startedAt: "2026-04-08T00:00:00.000Z",
        host: localHost,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const stale = await inspectCanonicalWriteLock(vaultRoot);
  assert.equal(stale.state, "stale");
  assert.equal(stale.metadata?.pid, 999_999);
  assert.match(stale.reason, /no longer running/u);

  await fs.writeFile(
    path.join(vaultRoot, CANONICAL_WRITE_LOCK_METADATA_PATH),
    `${JSON.stringify(
      {
        pid: 999_999,
        command: "foreign-lock-holder",
        startedAt: "2026-04-08T00:00:00.000Z",
        host: "foreign-host",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const active = await inspectCanonicalWriteLock(vaultRoot);
  assert.equal(active.state, "active");
  assert.equal(active.metadata.pid, 999_999);
  assert.equal(active.metadata.host, "foreign-host");
});

test("canonical write lock rejects concurrent acquisition with an active VaultError", async () => {
  const vaultRoot = await makeVaultRoot();
  const { acquireCanonicalWriteLock, CANONICAL_WRITE_LOCK_DIRECTORY, CANONICAL_WRITE_LOCK_METADATA_PATH } =
    await loadCanonicalWriteLockModule();

  await fs.mkdir(path.join(vaultRoot, CANONICAL_WRITE_LOCK_DIRECTORY), { recursive: true });
  await fs.writeFile(
    path.join(vaultRoot, CANONICAL_WRITE_LOCK_METADATA_PATH),
    `${JSON.stringify(
      {
        pid: 4242,
        command: "foreign-lock-holder",
        startedAt: "2026-04-08T04:00:00.000Z",
        host: "foreign-host",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  await assert.rejects(
    () => acquireCanonicalWriteLock(vaultRoot, { timeoutMs: 0 }),
    (error: unknown) => {
      assert.equal((error as { name?: string }).name, "VaultError");
      const lockError = error as {
        code?: string;
        details: {
          lockState?: unknown;
          metadata?: {
            command?: string;
            host?: string;
            pid?: number;
            startedAt?: string;
          } | null;
          relativePath?: string;
        };
        message: string;
      };
      assert.equal(lockError.code, "CANONICAL_WRITE_LOCKED");
      assert.equal(lockError.details.lockState, "active");
      assert.match(lockError.message, /already in progress/u);
      assert.equal(lockError.details.relativePath, CANONICAL_WRITE_LOCK_DIRECTORY);
      assert.equal(lockError.details.metadata?.pid, 4242);
      assert.equal(lockError.details.metadata?.command, "foreign-lock-holder");
      assert.equal(lockError.details.metadata?.startedAt, "2026-04-08T04:00:00.000Z");
      assert.equal(lockError.details.metadata?.host, "foreign-host");
      return true;
    },
  );
});

test("canonical write lock queues same-process callers and re-enters within a scope", async () => {
  const vaultRoot = await makeVaultRoot();
  const { acquireCanonicalWriteLock, withCanonicalWriteLockScope } = await loadCanonicalWriteLockModule();

  const firstLock = await acquireCanonicalWriteLock(vaultRoot);
  let secondResolved = false;
  const secondLockPromise = acquireCanonicalWriteLock(vaultRoot).then((handle) => {
    secondResolved = true;
    return handle;
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(secondResolved, false);

  await firstLock.release();
  const secondLock = await secondLockPromise;
  await secondLock.release();
  assert.equal(secondResolved, true);

  let nestedAcquired = false;
  await withCanonicalWriteLockScope(vaultRoot, async () => {
    const outerLock = await acquireCanonicalWriteLock(vaultRoot);

    try {
      const innerLock = await acquireCanonicalWriteLock(vaultRoot);
      nestedAcquired = true;
      await innerLock.release();
    } finally {
      await outerLock.release();
    }
  });

  assert.equal(nestedAcquired, true);
});

test("withCanonicalWriteLock serializes concurrent same-process scopes in FIFO order while allowing re-entry", async () => {
  const vaultRoot = await makeVaultRoot();
  const { withCanonicalWriteLock } = await loadCanonicalWriteLockModule();

  const order: string[] = [];
  let releaseFirst!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    void withCanonicalWriteLock(vaultRoot, async () => {
      order.push("first:start");
      await withCanonicalWriteLock(vaultRoot, async () => {
        order.push("first:nested");
      });
      resolve();
      await new Promise<void>((done) => {
        releaseFirst = done;
      });
      order.push("first:end");
    });
  });

  await firstEntered;

  const second = withCanonicalWriteLock(vaultRoot, async () => {
    order.push("second");
  });
  const third = withCanonicalWriteLock(vaultRoot, async () => {
    order.push("third");
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(order, ["first:start", "first:nested"]);

  releaseFirst();
  await Promise.all([second, third]);

  assert.deepEqual(order, ["first:start", "first:nested", "first:end", "second", "third"]);
});

test("canonical write lock releases its queue slot after a failed acquisition", async () => {
  const actualRuntimeState = await vi.importActual<typeof import("@murphai/runtime-state/node")>(
    "@murphai/runtime-state/node",
  );
  let allowSuccess = false;
  const acquireDirectoryLock = vi.fn(async () => {
    if (!allowSuccess) {
      throw new actualRuntimeState.DirectoryLockHeldError({
        lockPath: "/tmp/mock-vault/.runtime/locks/canonical-write",
        metadataPath: "/tmp/mock-vault/.runtime/locks/canonical-write/owner.json",
        metadata: {
          pid: 1234,
          command: "stale-lock-holder",
          startedAt: "2026-04-08T00:00:00.000Z",
          host: "stale-host",
        },
        state: "active",
      });
    }

    return {
      metadata: {
        pid: process.pid,
        command: "vitest",
        startedAt: "2026-04-10T00:00:00.000Z",
        host: "test-host",
      },
      release: async () => {},
    };
  });

  vi.doMock("@murphai/runtime-state/node", async () => ({
    ...actualRuntimeState,
    acquireDirectoryLock,
  }));

  const { acquireCanonicalWriteLock } = await loadCanonicalWriteLockModule();
  const vaultRoot = await makeScratchRoot("murph-core-lock-queue-failure-");

  await assert.rejects(
    () => acquireCanonicalWriteLock(vaultRoot, { timeoutMs: 0 }),
    (error: unknown) => {
      assert.equal((error as { name?: string }).name, "VaultError");
      const lockError = error as { code?: string };
      assert.equal(lockError.code, "CANONICAL_WRITE_LOCKED");
      return true;
    },
  );

  allowSuccess = true;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const secondLock = await Promise.race([
      acquireCanonicalWriteLock(vaultRoot),
      new Promise<Awaited<ReturnType<typeof acquireCanonicalWriteLock>>>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error("second canonical write lock acquisition did not resolve"));
        }, 250);
      }),
    ]);

    assert.equal(acquireDirectoryLock.mock.calls.length, 2);
    await secondLock.release();
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
});

test("canonical write lock waits for a concurrent stale cleanup claim to clear", async () => {
  const { acquireCanonicalWriteLock, inspectCanonicalWriteLock, CANONICAL_WRITE_LOCK_DIRECTORY } =
    await loadCanonicalWriteLockModule();
  const vaultRoot = await makeScratchRoot();
  const lockPath = path.join(vaultRoot, CANONICAL_WRITE_LOCK_DIRECTORY);
  const claimPath = path.join(lockPath, ".cleanup-claim");
  await fs.mkdir(lockPath, { recursive: true });
  await fs.writeFile(claimPath, "concurrent-cleaner");

  const acquisition = acquireCanonicalWriteLock(vaultRoot, { timeoutMs: 1_000 }).then(
    (handle) => ({ ok: true as const, handle }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await fs.readFile(claimPath, "utf8"), "concurrent-cleaner");
  await fs.rm(claimPath);
  const result = await acquisition;
  if (!result.ok) throw result.error;
  await result.handle.release();
  assert.equal((await inspectCanonicalWriteLock(vaultRoot)).state, "unlocked");
});

test("canonical write lock rejects stale held locks with a rich VaultError", async () => {
  const actualRuntimeState = await vi.importActual<typeof import("@murphai/runtime-state/node")>(
    "@murphai/runtime-state/node",
  );
  const acquireDirectoryLock = vi.fn(async () => {
    throw new actualRuntimeState.DirectoryLockHeldError({
      lockPath: "/tmp/mock-vault/.runtime/locks/canonical-write",
      metadataPath: "/tmp/mock-vault/.runtime/locks/canonical-write/owner.json",
      metadata: {
        pid: 1234,
        command: "stale-lock-holder",
        startedAt: "2026-04-08T00:00:00.000Z",
        host: "stale-host",
      },
      reason: "Process 1234 is no longer running.",
      state: "stale",
    });
  });

  vi.doMock("@murphai/runtime-state/node", async () => ({
    ...actualRuntimeState,
    acquireDirectoryLock,
  }));

  const { acquireCanonicalWriteLock, CANONICAL_WRITE_LOCK_DIRECTORY } = await loadCanonicalWriteLockModule();
  const vaultRoot = await makeScratchRoot("murph-core-lock-stale-held-");

  await assert.rejects(
    () => acquireCanonicalWriteLock(vaultRoot, { timeoutMs: 0 }),
    (error: unknown) => {
      assert.equal((error as { name?: string }).name, "VaultError");
      const lockError = error as {
        code?: string;
        details: {
          lockState?: unknown;
          metadata?: {
            command?: string;
            host?: string;
            pid?: number;
            startedAt?: string;
          } | null;
          relativePath?: string;
        };
        message: string;
      };
      assert.equal(lockError.code, "CANONICAL_WRITE_LOCKED");
      assert.equal(lockError.details.lockState, "stale");
      assert.match(lockError.message, /blocked by a stale lock/u);
      assert.match(lockError.message, /Process 1234 is no longer running\./u);
      assert.match(lockError.message, /stale-lock-holder/u);
      assert.equal(lockError.details.relativePath, CANONICAL_WRITE_LOCK_DIRECTORY);
      assert.equal(lockError.details.metadata?.pid, 1234);
      assert.equal(lockError.details.metadata?.command, "stale-lock-holder");
      assert.equal(lockError.details.metadata?.startedAt, "2026-04-08T00:00:00.000Z");
      assert.equal(lockError.details.metadata?.host, "stale-host");
      return true;
    },
  );

  assert.equal(acquireDirectoryLock.mock.calls.length, 1);
});

test("canonical write lock re-inspects EEXIST failures and either rethrows or reports stale locks", async () => {
  const actualRuntimeState = await vi.importActual<typeof import("@murphai/runtime-state/node")>(
    "@murphai/runtime-state/node",
  );
  const acquireDirectoryLock = vi.fn(async () => {
    const error = new Error("lock already exists");
    Object.assign(error, { code: "EEXIST" });
    throw error;
  });

  vi.doMock("@murphai/runtime-state/node", async () => ({
    ...actualRuntimeState,
    acquireDirectoryLock,
  }));

  const {
    acquireCanonicalWriteLock,
    CANONICAL_WRITE_LOCK_DIRECTORY,
    CANONICAL_WRITE_LOCK_METADATA_PATH,
  } = await loadCanonicalWriteLockModule();

  const staleVaultRoot = await makeScratchRoot("murph-core-lock-eexist-stale-");
  await fs.mkdir(path.join(staleVaultRoot, CANONICAL_WRITE_LOCK_DIRECTORY), { recursive: true });
  await fs.writeFile(
    path.join(staleVaultRoot, CANONICAL_WRITE_LOCK_METADATA_PATH),
    `${JSON.stringify(
      {
        pid: 999_999,
        command: "stale-eexist-holder",
        startedAt: "2026-04-08T04:00:00.000Z",
        host: actualRuntimeState.fingerprintHost(),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  await assert.rejects(
    () => acquireCanonicalWriteLock(staleVaultRoot, { timeoutMs: 0 }),
    (error: unknown) => {
      assert.equal((error as { name?: string }).name, "VaultError");
      const lockError = error as {
        code?: string;
        details: {
          lockState?: unknown;
          metadata?: {
            command?: string;
            host?: string;
            pid?: number;
            startedAt?: string;
          } | null;
          relativePath?: string;
        };
        message: string;
      };
      assert.equal(lockError.code, "CANONICAL_WRITE_LOCKED");
      assert.equal(lockError.details.lockState, "stale");
      assert.match(lockError.message, /blocked by a stale lock/u);
      assert.match(lockError.message, /stale-eexist-holder/u);
      assert.equal(lockError.details.relativePath, CANONICAL_WRITE_LOCK_DIRECTORY);
      assert.equal(lockError.details.metadata?.pid, 999_999);
      assert.equal(lockError.details.metadata?.command, "stale-eexist-holder");
      assert.equal(lockError.details.metadata?.startedAt, "2026-04-08T04:00:00.000Z");
      assert.equal(lockError.details.metadata?.host, actualRuntimeState.fingerprintHost());
      return true;
    },
  );

  assert.equal(acquireDirectoryLock.mock.calls.length, 1);

  const unlockedVaultRoot = await makeScratchRoot("murph-core-lock-eexist-unlocked-");
  await assert.rejects(
    () => acquireCanonicalWriteLock(unlockedVaultRoot, { timeoutMs: 0 }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "EEXIST");
      assert.equal((error as { message?: string }).message, "lock already exists");
      return true;
    },
  );
});

test("canonical write lock exports active contention classification for a real independent owner", async () => {
  const vaultRoot = await makeVaultRoot();
  const {
    acquireCanonicalWriteLock,
    inspectCanonicalWriteLock,
    isActiveCanonicalWriteLockError,
    VaultError,
    withCanonicalWriteLockScope,
  } = await loadCoreIndex();
  const owner = await acquireCanonicalWriteLock(vaultRoot);
  try {
    await assert.rejects(
      () => withCanonicalWriteLockScope(vaultRoot, async () => {
        const unexpected = await acquireCanonicalWriteLock(vaultRoot, { timeoutMs: 0 });
        await unexpected.release();
      }),
      (error: unknown) => {
        assert.ok(error instanceof VaultError);
        assert.equal(error.code, "CANONICAL_WRITE_LOCKED");
        assert.equal(error.details.lockState, "active");
        assert.equal(isActiveCanonicalWriteLockError(error), true);
        return true;
      },
    );
    assert.equal((await inspectCanonicalWriteLock(vaultRoot)).state, "active");
  } finally {
    await owner.release();
  }
  assert.equal((await inspectCanonicalWriteLock(vaultRoot)).state, "unlocked");
});

test("canonical write lock classification rejects unknown states, prose, pids and non-VaultError lookalikes", async () => {
  const { isActiveCanonicalWriteLockError, VaultError } = await loadCoreIndex();
  for (const lockState of [undefined, null, "stale", "unknown", "ACTIVE", true, ["active"], { active: true }]) {
    const error = new VaultError("CANONICAL_WRITE_LOCKED", "Canonical vault writes are already in progress.", {
      metadata: { pid: process.pid },
    });
    if (lockState !== undefined) error.details.lockState = lockState;
    assert.equal(isActiveCanonicalWriteLockError(error), false);
  }
  assert.equal(isActiveCanonicalWriteLockError(
    new VaultError("CANONICAL_WRITE_LOCK_REQUIRED", "Synthetic failure.", { lockState: "active" }),
  ), false);
  const lookalike = { code: "CANONICAL_WRITE_LOCKED", details: { lockState: "active" } };
  for (const error of [null, undefined, "CANONICAL_WRITE_LOCKED", lookalike, Object.assign(new Error("Synthetic lock."), lookalike)]) {
    assert.equal(isActiveCanonicalWriteLockError(error), false);
  }
});

async function withSyntheticClock(run: (advanceMs: (ms: number) => void) => Promise<void>): Promise<void> {
  const original = process.hrtime.bigint;
  let clock = 0n;
  process.hrtime.bigint = () => clock;
  try {
    await run((ms) => { clock += BigInt(ms) * 1_000_000n; });
  } finally {
    process.hrtime.bigint = original;
  }
}

function lockTiming(report: CliTiming | undefined) {
  assert.ok(report);
  assert.deepEqual(normalizeCliTiming(report), report);
  return Object.fromEntries(report.commands[0]!.phases
    .filter((phase) => phase.phase === "canonical-write-wait" || phase.phase === "dispatch")
    .map((phase) => [phase.phase, [phase.count, phase.sumUs]]));
}

test("canonical-write-wait spans queued and cross-owner acquisition, never the hold", async () => {
  const vaultRoot = await makeVaultRoot();
  const { acquireCanonicalWriteLock, withCanonicalWriteLockScope } = await loadCanonicalWriteLockModule();
  // Same post-reset module instance (and AsyncLocalStorage) as the lock owner.
  const { timeCliDispatch, withCliTiming } = await import("@murphai/runtime-state/node/cli-timing");

  for (const waiter of ["in-process queue", "independent owner"] as const) {
    // Acquired outside any CLI scope, so the holder contributes no sample.
    let holder: Awaited<ReturnType<typeof acquireCanonicalWriteLock>> | null = await acquireCanonicalWriteLock(vaultRoot);
    let report: CliTiming | undefined;
    try {
      await withSyntheticClock(async (advanceMs) => {
        const acquire = () => acquireCanonicalWriteLock(vaultRoot);
        const run = withCliTiming(() => timeCliDispatch("meal add", async () => {
          // The queue waiter shares this process's slot; the scoped owner skips
          // the queue and polls the held directory lock like another process.
          const lock = waiter === "independent owner"
            ? await withCanonicalWriteLockScope(vaultRoot, acquire)
            : await acquire();
          advanceMs(3_000); // Hold time belongs to dispatch, not the wait.
          await lock.release();
        }), (value) => { report = value; });
        await new Promise((resolve) => setTimeout(resolve, 30));
        advanceMs(7_000);
        const releasing = holder!;
        holder = null;
        await releasing.release();
        await run;
      });
    } finally {
      await holder?.release();
    }
    assert.deepEqual(lockTiming(report), {
      "canonical-write-wait": [1, 7_000_000],
      dispatch: [1, 10_000_000],
    }, waiter);
  }
});

test("canonical-write-wait keeps timeout errors and counts each re-entrant acquisition call", async () => {
  const vaultRoot = await makeVaultRoot();
  const { acquireCanonicalWriteLock, inspectCanonicalWriteLock, withCanonicalWriteLockScope } =
    await loadCanonicalWriteLockModule();
  const { timeCliDispatch, withCliTiming } = await import("@murphai/runtime-state/node/cli-timing");

  const holder = await acquireCanonicalWriteLock(vaultRoot);
  let thrown: unknown;
  let failed: CliTiming | undefined;
  try {
    await withSyntheticClock(async () => {
      await assert.rejects(
        withCliTiming(() => timeCliDispatch("meal add", () => withCanonicalWriteLockScope(vaultRoot, async () => {
          try {
            await acquireCanonicalWriteLock(vaultRoot, { timeoutMs: 0 });
          } catch (error) {
            thrown = error;
            throw error;
          }
        })), (value) => { failed = value; }),
        (error: unknown) => error === thrown,
      );
    });
  } finally {
    await holder.release();
  }
  assert.equal((thrown as { code?: string }).code, "CANONICAL_WRITE_LOCKED");
  assert.equal(failed?.commands[0]?.outcome, "error");
  // A failed acquisition is still one measured wait (zero on this clock).
  assert.deepEqual(lockTiming(failed), { "canonical-write-wait": [1, 0], dispatch: [1, 0] });

  let reentrant: CliTiming | undefined;
  await withSyntheticClock(async () => {
    await withCliTiming(() => timeCliDispatch("meal add", () => withCanonicalWriteLockScope(vaultRoot, async () => {
      const outer = await acquireCanonicalWriteLock(vaultRoot);
      try {
        await (await acquireCanonicalWriteLock(vaultRoot)).release();
      } finally {
        await outer.release();
      }
    })), (value) => { reentrant = value; });
  });
  // Count is acquisition calls, including same-owner re-entry, not distinct holds.
  assert.deepEqual(lockTiming(reentrant), { "canonical-write-wait": [2, 0], dispatch: [1, 0] });
  assert.equal((await inspectCanonicalWriteLock(vaultRoot)).state, "unlocked");
});

test("canonical write lock state stays shared across reloaded module instances", async () => {
  const vaultRoot = await makeVaultRoot();
  const firstLockMod = await loadCanonicalWriteLockModule();

  // Simulate a second module instance in the same Node process (such as a
  // bundled entrypoint and an unbundled dynamic import of @murphai/core).
  vi.resetModules();
  const secondLockMod = await loadCanonicalWriteLockModule();

  assert.notEqual(firstLockMod, secondLockMod);

  const order: string[] = [];
  let releaseOuter!: () => void;
  const outerEntered = new Promise<void>((resolve) => {
    void firstLockMod.withCanonicalWriteLock(vaultRoot, async () => {
      order.push("first:start");
      await secondLockMod.withCanonicalWriteLock(
        vaultRoot,
        async () => {
          order.push("second:reentered");
        },
        { timeoutMs: 0 },
      );
      resolve();
      await new Promise<void>((done) => {
        releaseOuter = done;
      });
      order.push("first:end");
    });
  });

  await outerEntered;

  // A foreign waiter on the second copy still fails fast for timeoutMs: 0 and
  // serializes behind the first copy's lock.
  await assert.rejects(
    () => secondLockMod.withCanonicalWriteLock(vaultRoot, async () => undefined, { timeoutMs: 0 }),
    (error: unknown) => (error as { code?: string }).code === "CANONICAL_WRITE_LOCKED",
  );

  const externalWaiter = secondLockMod.withCanonicalWriteLock(vaultRoot, async () => {
    order.push("second:external");
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(order, ["first:start", "second:reentered"]);

  releaseOuter();
  await externalWaiter;

  assert.deepEqual(order, [
    "first:start",
    "second:reentered",
    "first:end",
    "second:external",
  ]);
  assert.equal((await secondLockMod.inspectCanonicalWriteLock(vaultRoot)).state, "unlocked");
});

test("canonical write lock clamps invalid non-finite or negative timeoutMs to the default wait budget", async () => {
  const vaultRoot = await makeVaultRoot();
  const { withCanonicalWriteLock } = await loadCanonicalWriteLockModule();

  let releaseFirst!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    void withCanonicalWriteLock(vaultRoot, async () => {
      resolve();
      await new Promise<void>((done) => {
        releaseFirst = done;
      });
    });
  });
  await firstEntered;

  const acquired: string[] = [];
  const invalidTimeoutWaiters = [
    withCanonicalWriteLock(vaultRoot, async () => { acquired.push("nan"); }, { timeoutMs: Number.NaN }),
    withCanonicalWriteLock(vaultRoot, async () => { acquired.push("neg"); }, { timeoutMs: -5 }),
    withCanonicalWriteLock(vaultRoot, async () => { acquired.push("inf"); }, { timeoutMs: Number.POSITIVE_INFINITY }),
  ];

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(acquired, []);
  releaseFirst();
  await Promise.all(invalidTimeoutWaiters);
  assert.deepEqual(acquired, ["nan", "neg", "inf"]);
});

test("WriteBatch.commit opens a canonical write lock scope so nested persistence callbacks re-enter without deadlocking", async () => {
  const vaultRoot = await makeVaultRoot();
  const { withCanonicalWriteLock, inspectCanonicalWriteLock } = await loadCanonicalWriteLockModule();
  const { addMeal, withHostedCanonicalWritePort } = await loadCoreIndex();

  const events: string[] = [];
  let releasePersist!: () => void;
  const persistEntered = new Promise<void>((resolve) => {
    void withHostedCanonicalWritePort(
      {
        async persistCanonicalWrite() {
          events.push("persist:start");
          await withCanonicalWriteLock(
            vaultRoot,
            async () => {
              events.push("persist:nested-lock");
            },
            { timeoutMs: 0 },
          );
          resolve();
          await new Promise<void>((done) => {
            releasePersist = done;
          });
          events.push("persist:end");
        },
      },
      async () => {
        await addMeal({
          vaultRoot,
          occurredAt: "2026-09-01T12:00:00.000Z",
          note: "Append-style write reentrancy proof",
        });
      },
    );
  });

  await persistEntered;

  // A foreign owner with timeoutMs: 0 fails fast while WriteBatch.commit holds the lock.
  await assert.rejects(
    () => withCanonicalWriteLock(vaultRoot, async () => undefined, { timeoutMs: 0 }),
    (error: unknown) => (error as { code?: string }).code === "CANONICAL_WRITE_LOCKED",
  );

  // A blocking foreign waiter serializes behind WriteBatch.commit.
  const externalWaiter = withCanonicalWriteLock(vaultRoot, async () => {
    events.push("external:acquired");
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(events, ["persist:start", "persist:nested-lock"]);

  releasePersist();
  await externalWaiter;

  assert.deepEqual(events, [
    "persist:start",
    "persist:nested-lock",
    "persist:end",
    "external:acquired",
  ]);
  assert.equal((await inspectCanonicalWriteLock(vaultRoot)).state, "unlocked");
});

test("canonical write lock keeps the FIFO queue slot until out-of-order reentrant handles all release", async () => {
  const vaultRoot = await makeVaultRoot();
  const { acquireCanonicalWriteLock, withCanonicalWriteLock, withCanonicalWriteLockScope } =
    await loadCanonicalWriteLockModule();

  let handedOffLock: Awaited<ReturnType<typeof acquireCanonicalWriteLock>> | null = null;
  const order: string[] = [];

  await withCanonicalWriteLockScope(vaultRoot, async () => {
    const outer = await acquireCanonicalWriteLock(vaultRoot);
    try {
      order.push("outer:acquired");
      handedOffLock = await acquireCanonicalWriteLock(vaultRoot);
      order.push("handoff:acquired");
    } finally {
      await outer.release();
      order.push("outer:released");
    }
  });

  const externalWaiter = withCanonicalWriteLock(vaultRoot, async () => {
    order.push("external:acquired");
  });

  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.deepEqual(order, ["outer:acquired", "handoff:acquired", "outer:released"]);

  await handedOffLock!.release();
  order.push("handoff:released");
  await externalWaiter;

  assert.deepEqual(order, [
    "outer:acquired",
    "handoff:acquired",
    "outer:released",
    "handoff:released",
    "external:acquired",
  ]);
});

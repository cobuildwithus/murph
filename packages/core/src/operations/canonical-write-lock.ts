import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  acquireDirectoryLock,
  buildProcessCommand,
  DirectoryLockHeldError,
  fingerprintHost,
  inspectDirectoryLock,
  isProcessRunning,
} from "@murphai/runtime-state/node";
import { timeCliPhase } from "@murphai/runtime-state/node/cli-timing";

import { VaultError, type CanonicalWriteLockErrorDetails } from "../errors.ts";
import { normalizeVaultRoot, resolveVaultPath } from "../path-safety.ts";
import { toIsoTimestamp } from "../time.ts";
import { isErrnoException, isPlainRecord } from "../types.ts";

export const CANONICAL_WRITE_LOCK_DIRECTORY = ".runtime/locks/canonical-write";
export const CANONICAL_WRITE_LOCK_METADATA_PATH = `${CANONICAL_WRITE_LOCK_DIRECTORY}/owner.json`;

export interface CanonicalWriteLockMetadata {
  pid: number;
  command: string;
  startedAt: string;
  host: string;
}

export interface CanonicalWriteLockHandle {
  readonly metadata: CanonicalWriteLockMetadata;
  readonly relativePath: typeof CANONICAL_WRITE_LOCK_DIRECTORY;
  release(): Promise<void>;
}

interface CanonicalWriteLockContext {
  ownerToken: string;
  vaultRoot: string;
}

export type CanonicalWriteLockInspection =
  | {
      state: "unlocked";
      relativePath: typeof CANONICAL_WRITE_LOCK_DIRECTORY;
    }
  | {
      state: "active";
      relativePath: typeof CANONICAL_WRITE_LOCK_DIRECTORY;
      metadata: CanonicalWriteLockMetadata;
    }
  | {
      state: "stale";
      relativePath: typeof CANONICAL_WRITE_LOCK_DIRECTORY;
      metadata: CanonicalWriteLockMetadata | null;
      reason: string;
    };

interface CanonicalWriteLockOwnerHold {
  count: number;
  releaseQueues: Array<() => void>;
}

interface ProcessCanonicalWriteLockState {
  contextStorage: AsyncLocalStorage<CanonicalWriteLockContext>;
  queues: Map<string, Promise<void>>;
  ownerHolds: Map<string, CanonicalWriteLockOwnerHold>;
}

const PROCESS_CANONICAL_WRITE_LOCK_STATE_KEY = Symbol.for(
  "murph.core.canonicalWriteLockState.v1",
);

interface GlobalCanonicalWriteLockStateHolder {
  [PROCESS_CANONICAL_WRITE_LOCK_STATE_KEY]?: ProcessCanonicalWriteLockState;
}

const processCanonicalWriteLockState: ProcessCanonicalWriteLockState =
  ((globalThis as GlobalCanonicalWriteLockStateHolder)[PROCESS_CANONICAL_WRITE_LOCK_STATE_KEY] ??= {
    contextStorage: new AsyncLocalStorage<CanonicalWriteLockContext>(),
    queues: new Map<string, Promise<void>>(),
    ownerHolds: new Map<string, CanonicalWriteLockOwnerHold>(),
  });

const canonicalWriteLockContextStorage = processCanonicalWriteLockState.contextStorage;
const processCanonicalWriteQueues = processCanonicalWriteLockState.queues;
const activeCanonicalWriteOwnerHolds = processCanonicalWriteLockState.ownerHolds;
const DEFAULT_CANONICAL_WRITE_LOCK_TIMEOUT_MS = 30_000;
const MAX_CANONICAL_WRITE_LOCK_WAIT_MS = 250;

function buildMetadata(): CanonicalWriteLockMetadata {
  return {
    pid: process.pid,
    command: buildProcessCommand(),
    startedAt: toIsoTimestamp(new Date(), "startedAt"),
    host: fingerprintHost(),
  };
}

function toLockFailureMessage(inspection: Exclude<CanonicalWriteLockInspection, { state: "unlocked" }>): string {
  if (inspection.state === "stale") {
    const details = inspection.metadata
      ? ` pid=${inspection.metadata.pid} startedAt=${inspection.metadata.startedAt} command=${inspection.metadata.command}.`
      : "";
    return `Canonical vault writes are blocked by a stale lock at "${inspection.relativePath}" (${inspection.reason}).${details}`;
  }

  const { metadata } = inspection;
  return `Canonical vault writes are already in progress (pid=${metadata.pid}, startedAt=${metadata.startedAt}, command=${metadata.command}).`;
}

function buildCanonicalWriteLockedError(
  inspection: Exclude<CanonicalWriteLockInspection, { state: "unlocked" }>,
): VaultError {
  return new VaultError("CANONICAL_WRITE_LOCKED", toLockFailureMessage(inspection), {
    lockState: inspection.state,
    relativePath: inspection.relativePath,
    metadata: inspection.metadata
      ? {
          pid: inspection.metadata.pid,
          command: inspection.metadata.command,
          startedAt: inspection.metadata.startedAt,
          host: inspection.metadata.host,
        }
      : null,
  } satisfies CanonicalWriteLockErrorDetails);
}

function isCanonicalWriteLockMetadata(value: unknown): value is CanonicalWriteLockMetadata {
  return (
    isPlainRecord(value) &&
    typeof value.pid === "number" &&
    Number.isInteger(value.pid) &&
    value.pid > 0 &&
    typeof value.command === "string" &&
    value.command.trim().length > 0 &&
    typeof value.startedAt === "string" &&
    value.startedAt.trim().length > 0 &&
    typeof value.host === "string" &&
    value.host.trim().length > 0
  );
}

function mapDirectoryLockInspection(
  inspection:
    | {
        state: "active";
        metadata: CanonicalWriteLockMetadata;
      }
    | {
        state: "stale";
        metadata: CanonicalWriteLockMetadata | null;
        reason: string;
      },
): Exclude<CanonicalWriteLockInspection, { state: "unlocked" }> {
  if (inspection.state === "active") {
    return {
      state: "active",
      relativePath: CANONICAL_WRITE_LOCK_DIRECTORY,
      metadata: inspection.metadata,
    };
  }

  return {
    state: "stale",
    relativePath: CANONICAL_WRITE_LOCK_DIRECTORY,
    metadata: inspection.metadata,
    reason: inspection.reason,
  };
}

export async function inspectCanonicalWriteLock(vaultRoot: string): Promise<CanonicalWriteLockInspection> {
  const absoluteRoot = normalizeVaultRoot(vaultRoot);
  const lockPath = resolveVaultPath(absoluteRoot, CANONICAL_WRITE_LOCK_DIRECTORY);
  const metadataPath = resolveVaultPath(absoluteRoot, CANONICAL_WRITE_LOCK_METADATA_PATH);
  const inspection = await inspectDirectoryLock({
    lockPath: lockPath.absolutePath,
    metadataPath: metadataPath.absolutePath,
    parseMetadata(value) {
      return isCanonicalWriteLockMetadata(value) ? value : null;
    },
    invalidMetadataReason: "Canonical write lock metadata is malformed.",
    missingMetadataReason: `Missing ${path.posix.basename(CANONICAL_WRITE_LOCK_METADATA_PATH)} metadata.`,
    inspectStale(metadata) {
      if (metadata.host === fingerprintHost() && !isProcessRunning(metadata.pid)) {
        return `Process ${metadata.pid} is no longer running.`;
      }

      return null;
    },
  });

  if (inspection.state === "unlocked") {
    return {
      state: "unlocked",
      relativePath: CANONICAL_WRITE_LOCK_DIRECTORY,
    };
  }

  if (inspection.state === "stale") {
    return {
      state: "stale",
      relativePath: CANONICAL_WRITE_LOCK_DIRECTORY,
      metadata: inspection.metadata,
      reason: inspection.reason,
    };
  }

  return {
    state: "active",
    relativePath: CANONICAL_WRITE_LOCK_DIRECTORY,
    metadata: inspection.metadata,
  };
}

export async function withCanonicalWriteLockScope<TResult>(
  vaultRoot: string,
  run: () => Promise<TResult>,
): Promise<TResult> {
  const absoluteRoot = normalizeVaultRoot(vaultRoot);
  const parentContext = canonicalWriteLockContextStorage.getStore();

  if (parentContext?.vaultRoot === absoluteRoot) {
    return await run();
  }

  return await canonicalWriteLockContextStorage.run(
    {
      ownerToken: randomUUID().replace(/-/g, ""),
      vaultRoot: absoluteRoot,
    },
    run,
  );
}

export async function withCanonicalWriteLock<TResult>(
  vaultRoot: string | undefined,
  run: () => Promise<TResult>,
  options?: {
    timeoutMs?: number;
  },
): Promise<TResult> {
  const normalizedVaultRoot = vaultRoot ?? process.cwd();
  return withCanonicalWriteLockScope(normalizedVaultRoot, async () => {
    const lock = await acquireCanonicalWriteLock(normalizedVaultRoot, options);
    try {
      return await run();
    } finally {
      await lock.release();
    }
  });
}

export function assertCanonicalWriteLockScope(vaultRoot: string): void {
  const absoluteRoot = normalizeVaultRoot(vaultRoot);
  const context = canonicalWriteLockContextStorage.getStore();

  if (context?.vaultRoot === absoluteRoot) {
    return;
  }

  throw new VaultError(
    "CANONICAL_WRITE_LOCK_REQUIRED",
    "Canonical write planning requires the canonical write lock scope.",
    {
      relativePath: CANONICAL_WRITE_LOCK_DIRECTORY,
    },
  );
}

export async function acquireCanonicalWriteLock(
  vaultRoot: string,
  options: {
    timeoutMs?: number;
  } = {},
): Promise<CanonicalWriteLockHandle> {
  // Diagnostic span: queue slot, cross-owner polling and timeout until the
  // handle returns or acquisition throws. Hold and release stay outside it;
  // outside a CLI timing scope this is a no-op.
  return await timeCliPhase("canonical-write-wait", () => acquireCanonicalWriteLockUntimed(vaultRoot, options));
}

function normalizeCanonicalWriteLockTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    return DEFAULT_CANONICAL_WRITE_LOCK_TIMEOUT_MS;
  }
  return timeoutMs;
}

function recordCanonicalWriteOwnerHold(
  ownerKey: string,
  releaseQueue: (() => void) | null,
): void {
  const existingHold = activeCanonicalWriteOwnerHolds.get(ownerKey);
  if (existingHold) {
    existingHold.count += 1;
    if (releaseQueue) {
      existingHold.releaseQueues.push(releaseQueue);
    }
    return;
  }
  activeCanonicalWriteOwnerHolds.set(ownerKey, {
    count: 1,
    releaseQueues: releaseQueue ? [releaseQueue] : [],
  });
}

function releaseCanonicalWriteOwnerHold(ownerKey: string): void {
  const currentHold = activeCanonicalWriteOwnerHolds.get(ownerKey);
  if (!currentHold) {
    return;
  }
  currentHold.count -= 1;
  if (currentHold.count > 0) {
    return;
  }
  activeCanonicalWriteOwnerHolds.delete(ownerKey);
  for (const releaseSlot of currentHold.releaseQueues.splice(0)) {
    releaseSlot();
  }
}

async function acquireCanonicalWriteLockUntimed(
  vaultRoot: string,
  options: {
    timeoutMs?: number;
  },
): Promise<CanonicalWriteLockHandle> {
  const absoluteRoot = normalizeVaultRoot(vaultRoot);
  const context = canonicalWriteLockContextStorage.getStore();
  const ownerToken =
    context?.vaultRoot === absoluteRoot
      ? context.ownerToken
      : randomUUID().replace(/-/g, "");
  const ownerKey = `canonical-write:${absoluteRoot}:${ownerToken}`;
  // Only skip the in-process FIFO queue when this scope's owner already holds
  // the lock. `withCanonicalWriteLock` opens a scope before acquiring, so a
  // fresh scope must still serialize through `processCanonicalWriteQueues`.
  const isReentrantOwner =
    context?.vaultRoot === absoluteRoot
    && (activeCanonicalWriteOwnerHolds.get(ownerKey)?.count ?? 0) > 0;
  const timeoutMs = normalizeCanonicalWriteLockTimeoutMs(options.timeoutMs);
  const startedAt = Date.now();
  const releaseQueue = isReentrantOwner
    ? null
    : await acquireCanonicalWriteQueueSlot(absoluteRoot, timeoutMs);
  const lockPath = resolveVaultPath(absoluteRoot, CANONICAL_WRITE_LOCK_DIRECTORY);
  const metadataPath = resolveVaultPath(absoluteRoot, CANONICAL_WRITE_LOCK_METADATA_PATH);
  let attempt = 0;

  try {
    while (true) {
      try {
        const handle = await acquireDirectoryLock({
          ownerKey,
          lockPath: lockPath.absolutePath,
          metadataPath: metadataPath.absolutePath,
          metadata: buildMetadata(),
          parseMetadata(value) {
            return isCanonicalWriteLockMetadata(value) ? value : null;
          },
          invalidMetadataReason: "Canonical write lock metadata is malformed.",
          missingMetadataReason: `Missing ${path.posix.basename(CANONICAL_WRITE_LOCK_METADATA_PATH)} metadata.`,
          inspectStale(metadata) {
            if (metadata.host === fingerprintHost() && !isProcessRunning(metadata.pid)) {
              return `Process ${metadata.pid} is no longer running.`;
            }

            return null;
          },
        });

        recordCanonicalWriteOwnerHold(ownerKey, releaseQueue);
        let released = false;

        return {
          metadata: handle.metadata,
          relativePath: CANONICAL_WRITE_LOCK_DIRECTORY,
          async release() {
            if (released) {
              return;
            }
            released = true;
            try {
              await handle.release();
            } finally {
              releaseCanonicalWriteOwnerHold(ownerKey);
            }
          },
        };
      } catch (error) {
        let inspection: Exclude<CanonicalWriteLockInspection, { state: "unlocked" }> | null = null;

        if (error instanceof DirectoryLockHeldError) {
          inspection = mapDirectoryLockInspection(
            error.inspection.state === "active"
              ? {
                  state: "active",
                  metadata: error.inspection.metadata as CanonicalWriteLockMetadata,
                }
              : {
                  state: "stale",
                  metadata: error.inspection.metadata as CanonicalWriteLockMetadata | null,
                  reason: error.inspection.reason,
                },
          );
        } else if (isErrnoException(error) && error.code === "EEXIST") {
          const currentInspection = await inspectCanonicalWriteLock(absoluteRoot);
          if (currentInspection.state === "unlocked") {
            throw error;
          }

          inspection = currentInspection;
        } else {
          throw error;
        }

        if (!inspection) {
          continue;
        }

        if (Date.now() - startedAt >= timeoutMs) {
          throw buildCanonicalWriteLockedError(inspection);
        }

        const waitMs = Math.min(MAX_CANONICAL_WRITE_LOCK_WAIT_MS, 25 * 2 ** Math.min(attempt, 3));
        attempt += 1;
        await sleep(waitMs);
      }
    }
  } catch (error) {
    releaseQueue?.();
    throw error;
  }
}

async function acquireCanonicalWriteQueueSlot(
  vaultRoot: string,
  timeoutMs: number,
): Promise<(() => void) | null> {
  const queueKey = `canonical-write:${vaultRoot}`;
  const prior = processCanonicalWriteQueues.get(queueKey);
  if (prior && timeoutMs <= 0) {
    return null;
  }
  const waitFor = prior ?? Promise.resolve();
  let releaseQueue!: () => void;
  const queued = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const tail = waitFor.then(
    () => queued,
    () => queued,
  );
  processCanonicalWriteQueues.set(queueKey, tail);

  const release = () => {
    releaseQueue();
    if (processCanonicalWriteQueues.get(queueKey) === tail) {
      processCanonicalWriteQueues.delete(queueKey);
    }
  };

  if (!prior) {
    await waitFor.catch(() => undefined);
    return release;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      waitFor.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }

  if (timedOut) {
    release();
    return null;
  }

  return release;
}

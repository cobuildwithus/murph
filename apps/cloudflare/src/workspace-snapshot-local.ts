import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, type DecipherGCM, type Hash } from "node:crypto";
import { createReadStream, createWriteStream, type Stats } from "node:fs";
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  annotateHostedWorkspaceSnapshotProcessFailure,
  captureHostedWorkspaceSnapshotProcessStderr,
  readHostedWorkspaceSnapshotProcessFailureDiagnostics,
  type HostedWorkspaceSnapshotProcessLabel,
} from "./workspace-snapshot-process-diagnostics.ts";

import {
  decodeHostedWorkspaceSnapshotV2DataKey,
  HOSTED_WORKSPACE_SNAPSHOT_COMPRESSION,
  HOSTED_WORKSPACE_SNAPSHOT_MAX_SINGLE_PART_BYTES,
  HOSTED_WORKSPACE_SNAPSHOT_MAX_TOTAL_PLAIN_BYTES,
  serializeHostedWorkspaceSnapshotV2Aad,
  type HostedWorkspaceSnapshotV2Aad,
  type HostedWorkspaceSnapshotV2Ref,
} from "@murphai/hosted-execution/workspace-snapshot-v2";

const HOSTED_WORKSPACE_SNAPSHOT_AUTH_TAG_BYTES = 16;
// Use level 3 for ordinary checkpoints to cut CPU/wall-time while keeping
// `--long=27` for distant cache/ledger deduplication. Fall back to level 9
// once unpacked input reaches half the encrypted cap so near-limit workspaces
// stay checkpointable without changing the archive or ref format.
const HOSTED_WORKSPACE_SNAPSHOT_HIGH_COMPRESSION_RATIO = 0.5;

export function buildHostedWorkspaceSnapshotZstdArgs(input: {
  maxEncryptedBytes: number;
  totalPlainBytes: number;
}): readonly string[] {
  const level = input.totalPlainBytes >= Math.floor(
    input.maxEncryptedBytes * HOSTED_WORKSPACE_SNAPSHOT_HIGH_COMPRESSION_RATIO,
  )
    ? "-9"
    : "-3";
  return [level, "--long=27", "--no-progress", "-T2"];
}
const HOSTED_WORKSPACE_SNAPSHOT_MAX_TAR_ENTRIES = 20_000;
// Direct Web reads supersede these cross-member copies. Drop legacy bytes while
// extracting instead of scanning or deleting the foreground workspace later.
const HOSTED_WORKSPACE_SNAPSHOT_LEGACY_SHARED_PROJECTION_ARCHIVE_PATHS = [
  "./vault/derived/vault-share",
  "./vault/vault-share",
] as const;

export interface EncryptedWorkspaceSnapshotFile {
  compression: typeof HOSTED_WORKSPACE_SNAPSHOT_COMPRESSION;
  encryptedByteSize: number;
  encryptedFilePath: string;
  encryptedMd5: string;
  encryptedObjectSha256: string;
  fileCount: number;
  ivBase64: string;
  plaintextArchiveSha256: string;
  temporaryDirectoryPath: string;
  totalPlainBytes: number;
}

export interface WorkspaceSnapshotArchiveEntryInput {
  absolutePath: string;
  archivePath: string;
  kind: "directory" | "file";
  /** Plan-time stats: required for files and proved unchanged after archiving. */
  mtimeMs: number | null;
  size: number | null;
}

export async function createEncryptedWorkspaceSnapshotFile(input: {
  aad: HostedWorkspaceSnapshotV2Aad;
  archiveEntries: readonly WorkspaceSnapshotArchiveEntryInput[];
  dataKey: string;
  durableRoot: string;
  ivBase64: string;
  maxEncryptedBytes: number;
  outputDir: string;
  signal?: AbortSignal | null;
}): Promise<EncryptedWorkspaceSnapshotFile> {
  assertHostedWorkspaceSnapshotConstructionLive(input.signal);
  const durableRoot = path.resolve(input.durableRoot);
  const outputDir = path.resolve(input.outputDir);
  if (isSameOrDescendantPath(outputDir, durableRoot)) {
    throw new Error("Hosted workspace snapshot outputDir must be outside durableRoot.");
  }
  await mkdir(outputDir, { mode: 0o700, recursive: true });
  await assertHostedWorkspaceSnapshotPathOutsideRoot({
    candidate: outputDir,
    message: "Hosted workspace snapshot outputDir must be outside durableRoot.",
    root: durableRoot,
  });
  const tempDir = await mkdtemp(path.join(outputDir, "workspace-snapshot-"));
  const encryptedFilePath = path.join(tempDir, "workspace.snapshot.enc");
  let dataKey: Uint8Array | null = null;
  let completed = false;

  try {
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    const plan = readHostedWorkspaceSnapshotPlannedEntryState({
      archiveEntries: input.archiveEntries,
      durableRoot,
    });
    if (plan.totalPlainBytes >= HOSTED_WORKSPACE_SNAPSHOT_MAX_TOTAL_PLAIN_BYTES) {
      throw new RangeError("Hosted workspace snapshot exceeds the total plain size limit.");
    }
    const tarListPath = path.join(tempDir, "workspace-snapshot-tar-list.txt");
    await writeFile(
      tarListPath,
      Buffer.from(plan.tarEntryPaths.map((entryPath) => `./${entryPath}\0`).join("")),
      { mode: 0o600 },
    );
    const iv = decodeHostedWorkspaceSnapshotIv(input.ivBase64);
    dataKey = decodeHostedWorkspaceSnapshotV2DataKey(input.dataKey);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(dataKey), iv);
    cipher.setAAD(Buffer.from(serializeHostedWorkspaceSnapshotV2Aad(input.aad)));
    const plaintextArchiveHash = createHash("sha256");
    const encryptedObjectHash = createHash("sha256");
    const encryptedMd5 = createHash("md5");
    const encryptedCounter = createBoundedHashTransform({
      authTagBytes: HOSTED_WORKSPACE_SNAPSHOT_AUTH_TAG_BYTES,
      sha256: encryptedObjectHash,
      md5: encryptedMd5,
      maxBytes: input.maxEncryptedBytes,
    });
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    const tar = spawn("tar", [
      "-C",
      durableRoot,
      "--format=pax",
      "--numeric-owner",
      "--no-recursion",
      "--null",
      "-T",
      tarListPath,
      "-cvvf",
      "-",
    ], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Let zstd read the archive pipe directly instead of copying the expanded
    // archive through Node. The child duplicates the descriptor during spawn.
    const zstdArgs = buildHostedWorkspaceSnapshotZstdArgs({
      maxEncryptedBytes: input.maxEncryptedBytes,
      totalPlainBytes: plan.totalPlainBytes,
    });
    const zstd = spawn("zstd", [...zstdArgs], {
      stdio: [tar.stdout, "pipe", "pipe"],
    });
    tar.stdout?.destroy();
    const emittedTarEntries = collectHostedWorkspaceSnapshotVerboseTarEntries(
      tar.stderr,
      input.signal,
    );
    const tarExit = waitForHostedWorkspaceSnapshotProcess(tar, "tar");
    const zstdExit = waitForHostedWorkspaceSnapshotProcess(zstd, "zstd");
    const pipelineOptions = input.signal ? { signal: input.signal } : {};

    let tarEntries: string[];
    try {
      if (!zstd.stdout) {
        throw new Error("Hosted workspace snapshot zstd stdout is unavailable.");
      }
      [, , , tarEntries] = await Promise.all([
        pipeline(
          zstd.stdout,
          createHashTransform(plaintextArchiveHash),
          cipher,
          encryptedCounter,
          createWriteStream(encryptedFilePath, { mode: 0o600 }),
          pipelineOptions,
        ),
        tarExit,
        zstdExit,
        emittedTarEntries,
      ]);
    } catch (error) {
      const constructionInterruption =
        readHostedWorkspaceSnapshotConstructionInterruption(error, input.signal);
      tar.kill("SIGTERM");
      zstd.kill("SIGTERM");
      const processFailure = await readHostedWorkspaceSnapshotProcessFailure([
        tarExit,
        zstdExit,
      ]);
      if (constructionInterruption) {
        throw constructionInterruption;
      }
      if (
        processFailure
        && shouldPreferHostedWorkspaceSnapshotProcessFailure(error)
      ) {
        throw processFailure;
      }
      throw error;
    }

    // One post-archive walk proves every input kept its plan-time stats, so
    // the archive covers the whole plan-to-archive window.
    await assertHostedWorkspaceSnapshotEntriesUnchanged({
      durableRoot,
      plan,
      signal: input.signal,
    });
    assertHostedWorkspaceSnapshotArchiveMatchesState({
      entries: tarEntries,
      expected: plan,
      signal: input.signal,
    });
    const authTag = cipher.getAuthTag();
    await appendFile(encryptedFilePath, authTag);
    encryptedObjectHash.update(authTag);
    encryptedMd5.update(authTag);

    const encryptedByteSize = encryptedCounter.byteCount + authTag.byteLength;
    if (encryptedByteSize >= input.maxEncryptedBytes) {
      throw new RangeError("Hosted workspace snapshot exceeds the configured size limit.");
    }
    const encryptedStat = await stat(encryptedFilePath);
    if (encryptedStat.size !== encryptedByteSize) {
      throw new Error("Hosted workspace snapshot encrypted size accounting failed.");
    }
    const encryptedObjectSha256 = encryptedObjectHash.digest("hex");
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);

    completed = true;
    return {
      compression: HOSTED_WORKSPACE_SNAPSHOT_COMPRESSION,
      encryptedByteSize,
      encryptedFilePath,
      encryptedMd5: encryptedMd5.digest("hex"),
      encryptedObjectSha256,
      fileCount: plan.files.size,
      ivBase64: input.ivBase64,
      plaintextArchiveSha256: plaintextArchiveHash.digest("hex"),
      temporaryDirectoryPath: tempDir,
      totalPlainBytes: plan.totalPlainBytes,
    };
  } finally {
    dataKey?.fill(0);
    if (!completed) {
      await rm(tempDir, { force: true, recursive: true });
    }
  }
}

function assertHostedWorkspaceSnapshotConstructionLive(
  signal: AbortSignal | null | undefined,
): void {
  if (!signal?.aborted) {
    return;
  }
  throw signal.reason instanceof Error
    ? signal.reason
    : new Error("Hosted workspace snapshot construction was interrupted.");
}

function readHostedWorkspaceSnapshotConstructionInterruption(
  error: unknown,
  signal: AbortSignal | null | undefined,
): Error | null {
  if (!signal?.aborted || !isHostedWorkspaceSnapshotAbortFailure(error, signal.reason)) {
    return null;
  }
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Hosted workspace snapshot construction was interrupted.");
}

export function isHostedWorkspaceSnapshotAbortFailure(
  error: unknown,
  abortReason: unknown,
): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    if (Object.is(current, abortReason)) {
      return true;
    }
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (
      isHostedWorkspaceSnapshotHttpStatus(record.status)
      || isHostedWorkspaceSnapshotHttpStatus(record.statusCode)
    ) {
      return false;
    }
    if (current instanceof Error && current.name === "AbortError") {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function isHostedWorkspaceSnapshotHttpStatus(value: unknown): boolean {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= 100
    && value <= 599;
}

function isSameOrDescendantPath(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function assertHostedWorkspaceSnapshotPathOutsideRoot(input: {
  candidate: string;
  message: string;
  root: string;
}): Promise<void> {
  const [candidateRealPath, rootRealPath] = await Promise.all([
    realpathIfExists(input.candidate),
    realpathIfExists(input.root),
  ]);
  if (isSameOrDescendantPath(candidateRealPath, rootRealPath)) {
    throw new Error(input.message);
  }
}

async function realpathIfExists(inputPath: string): Promise<string> {
  try {
    return await realpath(inputPath);
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && (error as { code?: unknown }).code === "ENOENT"
    ) {
      return path.resolve(inputPath);
    }
    throw error;
  }
}

export interface RestoreEncryptedWorkspaceSnapshotTimings {
  decryptMs: number;
  archiveExtractMs: number;
  durableRootReplaceMs: number;
  cleanupMs: number;
  extractMs: number;
}

export async function restoreEncryptedWorkspaceSnapshot(input: {
  dataKey: string;
  durableRoot: string;
  encryptedFilePath: string;
  extractPaths?: readonly string[];
  ref: HostedWorkspaceSnapshotV2Ref;
  signal?: AbortSignal | null;
}): Promise<RestoreEncryptedWorkspaceSnapshotTimings> {
  const { encryptedFilePath, ...restore } = input;
  const resolvedEncryptedFilePath = path.resolve(encryptedFilePath);
  const encryptedStat = await stat(resolvedEncryptedFilePath);
  if (encryptedStat.size !== input.ref.archive.encryptedByteSize) {
    throw new Error("Hosted workspace snapshot encrypted size does not match its ref.");
  }

  return await restoreEncryptedWorkspaceSnapshotFromEncryptedStream({
    ...restore,
    encryptedStream: readEncryptedWorkspaceSnapshotFile(resolvedEncryptedFilePath),
  });
}

// Open the file lazily inside the consumer pipeline so an intervening unlink
// rejects through the restore promise instead of emitting an uncaught stream error.
async function* readEncryptedWorkspaceSnapshotFile(
  filePath: string,
): AsyncIterable<Uint8Array> {
  const stream = createReadStream(filePath);
  for await (const chunk of stream) {
    yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  }
}

export async function restoreEncryptedWorkspaceSnapshotFromEncryptedStream(input: {
  dataKey: string;
  durableRoot: string;
  encryptedStream: AsyncIterable<Uint8Array>;
  /** Archive members to extract, for example `./vault`; omitted extracts everything. */
  extractPaths?: readonly string[];
  ref: HostedWorkspaceSnapshotV2Ref;
  signal?: AbortSignal | null;
}): Promise<RestoreEncryptedWorkspaceSnapshotTimings> {
  assertHostedWorkspaceSnapshotRestoreLive(input.signal);
  if (input.ref.archive.compression !== HOSTED_WORKSPACE_SNAPSHOT_COMPRESSION) {
    throw new Error("Hosted workspace snapshot restore only supports zstd archives.");
  }
  const expectedEncryptedByteSize = input.ref.archive.encryptedByteSize;
  if (expectedEncryptedByteSize <= HOSTED_WORKSPACE_SNAPSHOT_AUTH_TAG_BYTES) {
    throw new Error("Hosted workspace snapshot encrypted object is too small.");
  }
  if (expectedEncryptedByteSize >= HOSTED_WORKSPACE_SNAPSHOT_MAX_SINGLE_PART_BYTES) {
    throw new RangeError("Hosted workspace snapshot exceeds the single-part size limit.");
  }
  if (input.ref.archive.totalPlainBytes >= HOSTED_WORKSPACE_SNAPSHOT_MAX_TOTAL_PLAIN_BYTES) {
    throw new RangeError("Hosted workspace snapshot exceeds the total plain size limit.");
  }
  const extractArchivePaths = normalizeHostedWorkspaceSnapshotExtractPaths(input.extractPaths);

  const durableRoot = path.resolve(input.durableRoot);
  const durableParent = path.dirname(durableRoot);
  await mkdir(durableParent, { mode: 0o700, recursive: true });
  const restoreTempDir = await mkdtemp(path.join(durableParent, ".workspace-snapshot-restore-"));
  const restoreRoot = path.join(restoreTempDir, "durable-root");
  const backupRoot = path.join(restoreTempDir, "previous-durable-root");
  const plaintextArchivePath = path.join(restoreTempDir, "workspace.tar.zst");
  let dataKey: Uint8Array | null = null;
  let decryptMs = 0;
  let archiveExtractMs = 0;
  let durableRootReplaceMs = 0;
  let cleanupMs = 0;
  let extractMs = 0;

  try {
    assertHostedWorkspaceSnapshotRestoreLive(input.signal);
    const decryptStartedAt = Date.now();
    await mkdir(restoreRoot, { mode: 0o700, recursive: true });
    dataKey = decodeHostedWorkspaceSnapshotV2DataKey(input.dataKey);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      Buffer.from(dataKey),
      Buffer.from(input.ref.encryption.ivBase64, "base64url"),
    );
    decipher.setAAD(Buffer.from(serializeHostedWorkspaceSnapshotV2Aad(input.ref.encryption.aad)));

    const encryptedObjectHash = createHash("sha256");
    const plaintextArchiveHash = createHash("sha256");
    // Unauthenticated plaintext only reaches this private file; nothing reads
    // it until the size, GCM tag, and both digests verify below.
    await pipeline(
      decryptHostedWorkspaceSnapshotEncryptedStream({
        decipher,
        encryptedObjectHash,
        encryptedStream: input.encryptedStream,
        expectedEncryptedByteSize,
        plaintextArchiveHash,
      }),
      createWriteStream(plaintextArchivePath, { flags: "wx", mode: 0o600 }),
    );

    const encryptedObjectSha256 = encryptedObjectHash.digest("hex");
    if (encryptedObjectSha256 !== input.ref.archive.encryptedObjectSha256) {
      throw new Error("Hosted workspace snapshot encrypted digest does not match its ref.");
    }
    const plaintextArchiveSha256 = plaintextArchiveHash.digest("hex");
    if (plaintextArchiveSha256 !== input.ref.archive.plaintextArchiveSha256) {
      throw new Error("Hosted workspace snapshot plaintext archive digest does not match its ref.");
    }
    assertHostedWorkspaceSnapshotRestoreLive(input.signal);
    decryptMs = Date.now() - decryptStartedAt;

    const extractStartedAt = Date.now();
    await extractHostedWorkspaceSnapshotArchive({
      extractArchivePaths,
      plaintextArchivePath,
      restoreRoot,
    });
    archiveExtractMs = Date.now() - extractStartedAt;
    assertHostedWorkspaceSnapshotRestoreLive(input.signal);

    const durableRootReplaceStartedAt = Date.now();
    await replaceHostedWorkspaceSnapshotDurableRoot({
      backupRoot,
      durableRoot,
      restoreRoot,
    });
    durableRootReplaceMs = Date.now() - durableRootReplaceStartedAt;
    extractMs = Date.now() - extractStartedAt;
  } finally {
    dataKey?.fill(0);
    const cleanupStartedAt = Date.now();
    try {
      // Also removes the decrypted archive, authenticated or not.
      await rm(restoreTempDir, { force: true, recursive: true });
    } finally {
      cleanupMs = Date.now() - cleanupStartedAt;
    }
  }

  return {
    decryptMs,
    archiveExtractMs,
    durableRootReplaceMs,
    cleanupMs,
    extractMs,
  };
}

function normalizeHostedWorkspaceSnapshotExtractPaths(
  extractPaths: readonly string[] | undefined,
): string[] {
  if (extractPaths === undefined) {
    return [];
  }
  if (extractPaths.length === 0) {
    throw new Error("Hosted workspace snapshot extractPaths must name at least one archive path.");
  }
  // Members are passed to tar as `./<path>`, so none can read as an option.
  return [...new Set(extractPaths.map((extractPath) => {
    const archivePath = normalizeHostedWorkspaceSnapshotArchivePath(extractPath);
    if (extractPath !== archivePath && extractPath !== `./${archivePath}`) {
      throw new Error("Hosted workspace snapshot extract path is unsafe.");
    }
    return `./${archivePath}`;
  }))];
}

async function extractHostedWorkspaceSnapshotArchive(input: {
  extractArchivePaths: readonly string[];
  plaintextArchivePath: string;
  restoreRoot: string;
}): Promise<void> {
  const tar = spawn("tar", [
    "-C",
    input.restoreRoot,
    "--no-same-owner",
    "--no-same-permissions",
    ...HOSTED_WORKSPACE_SNAPSHOT_LEGACY_SHARED_PROJECTION_ARCHIVE_PATHS.map(
      (archivePath) => `--exclude=${archivePath}`,
    ),
    "-xf",
    "-",
    ...input.extractArchivePaths,
  ], {
    stdio: ["pipe", "ignore", "pipe"],
  });
  const tarExit = waitForHostedWorkspaceSnapshotProcess(tar, "tar");
  // zstd reads the verified file and writes straight into tar's pipe; no
  // archive bytes pass through Node.
  const zstd = spawn("zstd", [
    "-d",
    "--stdout",
    "--",
    input.plaintextArchivePath,
  ], {
    stdio: ["ignore", tar.stdin, "pipe"],
  });
  const zstdExit = waitForHostedWorkspaceSnapshotProcess(zstd, "zstd");
  // The child owns its duplicated descriptor. Close the parent's copy so tar
  // receives EOF when zstd closes stdout, including on decoder failure.
  tar.stdin?.destroy();
  try {
    await Promise.all([zstdExit, tarExit]);
  } catch (error) {
    zstd.kill("SIGTERM");
    tar.kill("SIGTERM");
    throw await readHostedWorkspaceSnapshotProcessFailure([zstdExit, tarExit]) ?? error;
  }
}

async function* decryptHostedWorkspaceSnapshotEncryptedStream(input: {
  decipher: DecipherGCM;
  encryptedObjectHash: Hash;
  encryptedStream: AsyncIterable<Uint8Array>;
  expectedEncryptedByteSize: number;
  plaintextArchiveHash: Hash;
}): AsyncGenerator<Buffer> {
  let encryptedByteCount = 0;
  const ciphertextByteSize = input.expectedEncryptedByteSize - HOSTED_WORKSPACE_SNAPSHOT_AUTH_TAG_BYTES;
  const authTag = Buffer.alloc(HOSTED_WORKSPACE_SNAPSHOT_AUTH_TAG_BYTES);
  let authTagByteCount = 0;
  const decrypt = (ciphertext: Buffer): Buffer => {
    const plaintext = input.decipher.update(ciphertext);
    input.plaintextArchiveHash.update(plaintext);
    return plaintext;
  };
  try {
    for await (const rawChunk of input.encryptedStream) {
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength);
      if (chunk.byteLength === 0) {
        continue;
      }
      const ciphertextBytes = Math.min(chunk.byteLength, Math.max(0, ciphertextByteSize - encryptedByteCount));
      encryptedByteCount += chunk.byteLength;
      if (encryptedByteCount > input.expectedEncryptedByteSize) {
        throw new Error("Hosted workspace snapshot encrypted stream exceeded its ref byte count.");
      }
      input.encryptedObjectHash.update(chunk);

      // The ref fixes the ciphertext/tag boundary independently of stream
      // chunks. Finish with the caller's buffer before yielding so a producer
      // that reuses it cannot change hashed, decrypted, or tag bytes.
      const plaintext = ciphertextBytes > 0 ? decrypt(chunk.subarray(0, ciphertextBytes)) : null;
      authTagByteCount += chunk.copy(authTag, authTagByteCount, ciphertextBytes);
      if (plaintext) {
        yield plaintext;
      }
    }

    if (encryptedByteCount !== input.expectedEncryptedByteSize) {
      throw new Error("Hosted workspace snapshot encrypted stream byte count does not match its ref.");
    }
    if (authTagByteCount !== HOSTED_WORKSPACE_SNAPSHOT_AUTH_TAG_BYTES) {
      throw new Error("Hosted workspace snapshot auth tag is incomplete.");
    }

    input.decipher.setAuthTag(authTag);
    const finalPlaintext = input.decipher.final();
    input.plaintextArchiveHash.update(finalPlaintext);
    if (finalPlaintext.byteLength > 0) {
      yield finalPlaintext;
    }
  } finally {
    authTag.fill(0);
  }
}

function assertHostedWorkspaceSnapshotRestoreLive(
  signal: AbortSignal | null | undefined,
): void {
  if (!signal?.aborted) {
    return;
  }
  throw signal.reason instanceof Error
    ? signal.reason
    : new Error("Hosted workspace snapshot restore was aborted.");
}

interface HostedWorkspaceSnapshotDurableRootState {
  entries: Map<string, "directory" | "file">;
  files: Map<string, HostedWorkspaceSnapshotDurableRootFileState>;
  tarEntryPaths: string[];
  totalPlainBytes: number;
}

interface HostedWorkspaceSnapshotDurableRootFileState {
  mtimeMs: number;
  size: number;
}

// Validates the plan without touching the filesystem; the plan walk already
// produced each file's stats, and the post-archive walk proves them.
function readHostedWorkspaceSnapshotPlannedEntryState(input: {
  archiveEntries: readonly WorkspaceSnapshotArchiveEntryInput[];
  durableRoot: string;
}): HostedWorkspaceSnapshotDurableRootState {
  if (input.archiveEntries.length > HOSTED_WORKSPACE_SNAPSHOT_MAX_TAR_ENTRIES) {
    throw new Error("Hosted workspace snapshot durable root contains too many entries.");
  }
  const entries = new Map<string, "directory" | "file">();
  const files = new Map<string, HostedWorkspaceSnapshotDurableRootFileState>();
  const tarEntryPaths: string[] = [];
  let totalPlainBytes = 0;

  for (const entry of input.archiveEntries) {
    const archivePath = normalizeHostedWorkspaceSnapshotArchivePath(entry.archivePath);
    if (entries.has(archivePath)) {
      throw new Error("Hosted workspace snapshot archive contains duplicate entries.");
    }
    if (path.resolve(entry.absolutePath) !== path.resolve(input.durableRoot, archivePath)) {
      throw new Error("Hosted workspace snapshot archive entry path escaped durableRoot.");
    }
    if (isHostedWorkspaceSnapshotEnvPath(archivePath)) {
      throw new Error("Hosted workspace snapshot durable root contains environment files.");
    }
    entries.set(archivePath, entry.kind);
    tarEntryPaths.push(archivePath);
    if (entry.kind === "file") {
      const file = readHostedWorkspaceSnapshotPlannedFileState(entry);
      files.set(archivePath, file);
      totalPlainBytes += file.size;
    }
  }

  return { entries, files, tarEntryPaths, totalPlainBytes };
}

function readHostedWorkspaceSnapshotPlannedFileState(
  entry: WorkspaceSnapshotArchiveEntryInput,
): HostedWorkspaceSnapshotDurableRootFileState {
  const { mtimeMs, size } = entry;
  if (
    typeof size !== "number" || !Number.isSafeInteger(size) || size < 0
    || typeof mtimeMs !== "number" || !Number.isFinite(mtimeMs)
  ) {
    throw new Error("Hosted workspace snapshot archive file entry is missing plan-time stats.");
  }
  return { mtimeMs, size };
}

async function assertHostedWorkspaceSnapshotEntriesUnchanged(input: {
  durableRoot: string;
  plan: HostedWorkspaceSnapshotDurableRootState;
  signal?: AbortSignal | null;
}): Promise<void> {
  const statsByPath = new Map<string, Stats>();
  for (const [archivePath, kind] of input.plan.entries) {
    const stats = await readHostedWorkspaceSnapshotSelectedEntryStats({
      archivePath,
      root: input.durableRoot,
      signal: input.signal,
      statsByPath,
    });
    if (kind === "directory") {
      if (!stats.isDirectory()) {
        throw new Error("Hosted workspace snapshot archive entry is not a directory.");
      }
      continue;
    }
    if (!stats.isFile()) {
      throw new Error("Hosted workspace snapshot archive entry is not a regular file.");
    }
    if (stats.nlink > 1) {
      throw new Error("Hosted workspace snapshot durable root contains hardlinks.");
    }
    const planned = input.plan.files.get(archivePath);
    if (!planned || planned.size !== stats.size || planned.mtimeMs !== stats.mtimeMs) {
      throw new Error("Hosted workspace snapshot durable root changed while archiving.");
    }
  }
}

async function readHostedWorkspaceSnapshotSelectedEntryStats(input: {
  archivePath: string;
  root: string;
  signal?: AbortSignal | null;
  statsByPath: Map<string, Stats>;
}): Promise<Stats> {
  assertHostedWorkspaceSnapshotConstructionLive(input.signal);
  const segments = input.archivePath.split("/");
  let currentPath = input.root;
  let stats: Awaited<ReturnType<typeof lstat>> | null = null;
  for (const [index, segment] of segments.entries()) {
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    currentPath = path.join(currentPath, segment);
    stats = input.statsByPath.get(currentPath) ?? null;
    if (!stats) {
      try {
        stats = await lstat(currentPath);
      } catch (error) {
        assertHostedWorkspaceSnapshotConstructionLive(input.signal);
        throw error;
      }
      input.statsByPath.set(currentPath, stats);
    }
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    if (stats.isSymbolicLink()) {
      throw new Error("Hosted workspace snapshot durable root contains symlinks.");
    }
    if (stats.isSocket() || stats.isFIFO() || stats.isBlockDevice() || stats.isCharacterDevice()) {
      throw new Error("Hosted workspace snapshot durable root contains unsupported special files.");
    }
    if (index < segments.length - 1 && !stats.isDirectory()) {
      throw new Error("Hosted workspace snapshot durable root contains unsupported entries.");
    }
  }
  if (!stats) {
    throw new Error("Hosted workspace snapshot path is unsafe.");
  }
  return stats;
}

function assertHostedWorkspaceSnapshotArchiveMatchesState(input: {
  entries: readonly string[];
  expected: HostedWorkspaceSnapshotDurableRootState;
  signal?: AbortSignal | null;
}): void {
  assertHostedWorkspaceSnapshotConstructionLive(input.signal);
  const expected = input.expected;
  const remaining = new Map(expected.entries);
  const seenPaths = new Set<string>();
  let fileCount = 0;
  let totalPlainBytes = 0;

  for (const entry of input.entries) {
    assertHostedWorkspaceSnapshotConstructionLive(input.signal);
    const parsed = parseHostedWorkspaceSnapshotVerboseTarEntry(entry);
    const parsedArchivePath = normalizeHostedWorkspaceSnapshotTarEntryPath(parsed.path);
    assertHostedWorkspaceSnapshotRelativePathSafe(
      parsedArchivePath,
      "Hosted workspace snapshot tar entry path is unsafe.",
    );
    if (isHostedWorkspaceSnapshotEnvPath(parsedArchivePath)) {
      throw new Error("Hosted workspace snapshot durable root contains environment files.");
    }
    if (seenPaths.has(parsedArchivePath)) {
      throw new Error("Hosted workspace snapshot tar archive contains duplicate entries.");
    }
    seenPaths.add(parsedArchivePath);

    const expectedType = expected.entries.get(parsedArchivePath);
    if (!expectedType || expectedType !== parsed.type) {
      throw new Error("Hosted workspace snapshot archive does not match its plan.");
    }
    remaining.delete(parsedArchivePath);

    if (parsed.type === "file") {
      const expectedFile = expected.files.get(parsedArchivePath);
      if (!expectedFile || expectedFile.size !== parsed.size) {
        throw new Error("Hosted workspace snapshot archive manifest does not match its plan.");
      }
      fileCount += 1;
      totalPlainBytes += parsed.size;
      if (
        fileCount > expected.files.size
        || !Number.isSafeInteger(totalPlainBytes)
        || totalPlainBytes > expected.totalPlainBytes
      ) {
        throw new Error("Hosted workspace snapshot archive manifest does not match its plan.");
      }
    }
  }

  if (
    remaining.size > 0
    || seenPaths.size !== expected.entries.size
    || fileCount !== expected.files.size
    || totalPlainBytes !== expected.totalPlainBytes
  ) {
    throw new Error("Hosted workspace snapshot archive manifest does not match its plan.");
  }
}

async function collectHostedWorkspaceSnapshotVerboseTarEntries(
  stream: Readable | null,
  signal: AbortSignal | null | undefined,
): Promise<string[]> {
  if (!stream) {
    throw new Error("Hosted workspace snapshot tar stderr is unavailable.");
  }
  const lines = createInterface({
    crlfDelay: Number.POSITIVE_INFINITY,
    input: stream,
  });
  const entries: string[] = [];
  for await (const line of lines) {
    assertHostedWorkspaceSnapshotConstructionLive(signal);
    if (line.trim().length === 0) {
      continue;
    }
    entries.push(line);
    if (entries.length > HOSTED_WORKSPACE_SNAPSHOT_MAX_TAR_ENTRIES) {
      throw new Error("Hosted workspace snapshot tar entry count is unsafe.");
    }
  }
  assertHostedWorkspaceSnapshotConstructionLive(signal);
  return entries;
}

function parseHostedWorkspaceSnapshotVerboseTarEntry(entry: string): {
  path: string;
  size: number;
  type: "directory" | "file";
} {
  const normalizedEntry = entry.startsWith("a ") ? entry.slice(2) : entry;
  const type = normalizedEntry[0];
  if (type !== "-" && type !== "d") {
    throw new Error("Hosted workspace snapshot tar entry type is unsafe.");
  }
  const parsed = parseHostedWorkspaceSnapshotVerboseTarEntryFields(normalizedEntry);
  if (!parsed) {
    throw new Error("Hosted workspace snapshot tar entry format is unsupported.");
  }
  return {
    path: parsed.path,
    size: parsed.size,
    type: type === "d" ? "directory" : "file",
  };
}

function parseHostedWorkspaceSnapshotVerboseTarEntryFields(
  entry: string,
): { path: string; size: number } | null {
  const gnu = /^[^\s]+\s+\S+\s+(?<size>[0-9]+)\s+[0-9]{4}-[0-9]{2}-[0-9]{2}\s+[0-9]{2}:[0-9]{2}(?::[0-9]{2})?\s+(?<path>.*)$/u.exec(entry);
  const bsd = /^[^\s]+\s+[0-9]+\s+\S+\s+\S+\s+(?<size>[0-9]+)\s+\S+\s+[0-9]{1,2}\s+(?:[0-9]{2}:[0-9]{2}|[0-9]{4})\s+(?<path>.*)$/u.exec(entry);
  const groups = gnu?.groups ?? bsd?.groups;
  if (!groups) {
    return null;
  }
  const sizeText = groups.size ?? "";
  const size = Number(sizeText);
  if (!Number.isSafeInteger(size) || size < 0 || String(size) !== sizeText) {
    throw new Error("Hosted workspace snapshot tar entry size is unsafe.");
  }
  return {
    path: groups.path ?? "",
    size,
  };
}

function normalizeHostedWorkspaceSnapshotTarEntryPath(archivePath: string): string {
  return archivePath
    .replace(/\/+/gu, "/")
    .replace(/^\.\/+/u, "")
    .replace(/\/+$/u, "");
}

function isHostedWorkspaceSnapshotEnvPath(relativePath: string): boolean {
  return relativePath
    .split("/")
    .some((segment) => segment === ".env" || segment.startsWith(".env."));
}

function normalizeHostedWorkspaceSnapshotArchivePath(archivePath: string): string {
  const normalized = archivePath
    .replace(/\\/gu, "/")
    .replace(/\/+/gu, "/")
    .replace(/^\.\/+/u, "")
    .replace(/^\/+|\/+$/gu, "");
  assertHostedWorkspaceSnapshotRelativePathSafe(normalized);
  return normalized;
}

function assertHostedWorkspaceSnapshotRelativePathSafe(
  relativePath: string,
  message = "Hosted workspace snapshot path is unsafe.",
): void {
  if (
    relativePath.length === 0
    || relativePath.includes("\u0000")
    || /[\u0001-\u001f\u007f]/u.test(relativePath)
    || path.posix.isAbsolute(relativePath)
    || relativePath === "."
    || relativePath === ".."
    || relativePath.split("/").some((segment) => segment === ".")
    || relativePath.startsWith("../")
    || relativePath.includes("/../")
    || relativePath.endsWith("/..")
  ) {
    throw new Error(message);
  }
}

function decodeHostedWorkspaceSnapshotIv(value: string): Buffer {
  const iv = Buffer.from(value, "base64url");
  if (iv.byteLength !== 12) {
    throw new TypeError("Hosted workspace snapshot ivBase64 must decode to 12 bytes.");
  }
  return iv;
}

function createHashTransform(hash: Hash): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
}

async function replaceHostedWorkspaceSnapshotDurableRoot(input: {
  backupRoot: string;
  durableRoot: string;
  restoreRoot: string;
}): Promise<void> {
  let backedUp = false;
  try {
    await rename(input.durableRoot, input.backupRoot);
    backedUp = true;
  } catch (error) {
    if (!isNodeErrorCode(error, "ENOENT")) {
      throw error;
    }
  }

  try {
    await rename(input.restoreRoot, input.durableRoot);
  } catch (error) {
    if (backedUp) {
      await rename(input.backupRoot, input.durableRoot).catch(() => {});
    }
    throw error;
  }
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error
    && "code" in error
    && (error as { code?: unknown }).code === code;
}

function createBoundedHashTransform(input: {
  authTagBytes: number;
  sha256: ReturnType<typeof createHash>;
  md5: ReturnType<typeof createHash>;
  maxBytes: number;
}): Transform & { byteCount: number } {
  let byteCount = 0;
  const transform = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      byteCount += chunk.byteLength;
      if (byteCount + input.authTagBytes >= input.maxBytes) {
        callback(new RangeError("Hosted workspace snapshot exceeds the configured size limit."));
        return;
      }
      input.sha256.update(chunk);
      input.md5.update(chunk);
      callback(null, chunk);
    },
  }) as Transform & { byteCount: number };
  Object.defineProperty(transform, "byteCount", {
    get: () => byteCount,
  });
  return transform;
}

function waitForHostedWorkspaceSnapshotProcess(
  process: ReturnType<typeof spawn>,
  label: HostedWorkspaceSnapshotProcessLabel,
): Promise<void> {
  const stderr = captureHostedWorkspaceSnapshotProcessStderr(process.stderr);
  const exit = new Promise<void>((resolve, reject) => {
    process.once("error", (cause) => {
      const error = new Error(
        `Hosted workspace snapshot ${label} command failed with start error.`,
        { cause },
      );
      annotateHostedWorkspaceSnapshotProcessFailure(error, {
        ...stderr.read(),
        exitCode: null,
        label,
        signal: null,
      });
      reject(error);
    });
    process.once("close", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const status = signal ?? `exit code ${code ?? "unknown"}`;
      const error = new Error(`Hosted workspace snapshot ${label} command failed with ${status}.`);
      annotateHostedWorkspaceSnapshotProcessFailure(error, {
        ...stderr.read(),
        exitCode: Number.isInteger(code) ? code : null,
        label,
        signal: typeof signal === "string" && signal.length > 0 ? signal : null,
      });
      reject(error);
    });
  });
  exit.catch(() => undefined);
  return exit;
}

async function readHostedWorkspaceSnapshotProcessFailure(
  promises: readonly Promise<void>[],
): Promise<unknown | null> {
  const results = await Promise.allSettled(promises);
  const processFailure = results.find((result) =>
    result.status === "rejected"
    && readHostedWorkspaceSnapshotProcessFailureDiagnostics(result.reason)
  );
  if (processFailure?.status === "rejected") {
    return processFailure.reason;
  }
  const firstFailure = results.find((result) => result.status === "rejected");
  return firstFailure?.status === "rejected" ? firstFailure.reason : null;
}

function shouldPreferHostedWorkspaceSnapshotProcessFailure(error: unknown): boolean {
  if (readHostedWorkspaceSnapshotProcessFailureDiagnostics(error)) {
    return true;
  }
  return isHostedWorkspaceSnapshotPipeCloseError(error);
}

function isHostedWorkspaceSnapshotPipeCloseError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  if (
    isNodeErrorCode(error, "ERR_STREAM_PREMATURE_CLOSE")
    || isNodeErrorCode(error, "EPIPE")
  ) {
    return true;
  }
  return /(?:premature close|\bEPIPE\b|write after end|stream closed|aborted)/iu
    .test(error.message);
}

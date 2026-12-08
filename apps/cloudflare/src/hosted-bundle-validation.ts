import {
  HOSTED_BUNDLE_SCHEMA,
  listHostedBundleArtifacts as listHostedBundleArtifactsNode,
  type HostedBundleArtifactLocation,
  type HostedExecutionBundleKind,
} from "@murphai/runtime-state/node/hosted-bundle-codec";

const MAX_HOSTED_BUNDLE_ARCHIVE_COMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_HOSTED_BUNDLE_ARCHIVE_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;
const MAX_HOSTED_BUNDLE_ARCHIVE_FILE_COUNT = 50_000;
const MAX_HOSTED_BUNDLE_PATH_LENGTH = 4_096;
const MAX_HOSTED_BUNDLE_ROOT_LENGTH = 256;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/;
const hostedBundleTextDecoder = new TextDecoder();
const INVALID_BUNDLE_MESSAGES = new Set([
  "Hosted bundle payload must be valid base64.",
  "Hosted bundle archive is invalid.",
  "Hosted bundle archive kind is invalid.",
  "Hosted bundle path is invalid.",
  "Hosted bundle root is invalid.",
]);

export async function listHostedBundleArtifactsAsync(input: {
  bytes: Uint8Array | ArrayBuffer | null;
  expectedKind: HostedExecutionBundleKind;
}): Promise<HostedBundleArtifactLocation[]> {
  if (!input.bytes) {
    return [];
  }

  return parseHostedBundleArchiveForValidation(input.bytes, input.expectedKind);
}

export function isHostedBundleArchiveValidationFailure(error: unknown): boolean {
  if (error && typeof error === "object") {
    const tagged = error as { code?: unknown; context?: unknown; details?: unknown; errorCode?: unknown };
    if ((tagged.code ?? tagged.errorCode) === "bundle_archive_validation_error") {
      const details = readHostedBundleValidationRecord(tagged.details)
        ?? readHostedBundleValidationRecord(tagged.context);
      const operation = details?.bundleArchiveOperation ?? details?.operation;
      if (operation === "cleanup-authoritative-next" || operation === "runner-input" || operation === "runner-output") {
        return true;
      }
    }
  }

  const message = error instanceof Error ? error.message : "";

  return INVALID_BUNDLE_MESSAGES.has(message)
    || message.startsWith("Hosted bundle archive contains ")
    || message.startsWith("Hosted bundle archive exceeds ")
    || message.startsWith("Hosted bundle artifact ")
    || message.startsWith("Hosted bundle kind mismatch:")
    || /^Hosted bundle .+ (?:hash|size) mismatch:/u.test(message);
}

function readHostedBundleValidationRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

async function parseHostedBundleArchiveForValidation(
  bytes: Uint8Array | ArrayBuffer,
  expectedKind: HostedExecutionBundleKind,
): Promise<HostedBundleArtifactLocation[]> {
  const compressed = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;

  if (compressed.byteLength > MAX_HOSTED_BUNDLE_ARCHIVE_COMPRESSED_BYTES) {
    throw new Error(
      `Hosted bundle archive exceeds the ${MAX_HOSTED_BUNDLE_ARCHIVE_COMPRESSED_BYTES} byte compressed size limit.`,
    );
  }

  if (typeof DecompressionStream !== "function") {
    return listHostedBundleArtifactsNode({
      bytes: compressed,
      expectedKind,
    });
  }

  const uncompressed = await gunzipHostedBundleArchive(compressed);
  let parsed: Record<string, unknown>;

  try {
    parsed = JSON.parse(hostedBundleTextDecoder.decode(uncompressed)) as Record<string, unknown>;
  } catch {
    throw new Error("Hosted bundle archive is invalid.");
  }

  if (parsed.schema !== HOSTED_BUNDLE_SCHEMA || !Array.isArray(parsed.files)) {
    throw new Error("Hosted bundle archive is invalid.");
  }

  if (!isHostedExecutionBundleKind(parsed.kind)) {
    throw new Error("Hosted bundle archive kind is invalid.");
  }

  if (parsed.kind !== expectedKind) {
    throw new Error(`Hosted bundle kind mismatch: expected ${expectedKind}, got ${parsed.kind}.`);
  }

  if (parsed.files.length > MAX_HOSTED_BUNDLE_ARCHIVE_FILE_COUNT) {
    throw new Error(
      `Hosted bundle archive exceeds the ${MAX_HOSTED_BUNDLE_ARCHIVE_FILE_COUNT} file entry limit.`,
    );
  }

  const seen = new Set<string>();
  const artifacts: HostedBundleArtifactLocation[] = [];
  for (const file of parsed.files) {
    const parsedFile = parseHostedBundleArchiveFileForValidation(file);
    const key = `${parsedFile.root}:${parsedFile.path}`;
    if (seen.has(key)) {
      throw new Error("Hosted bundle archive contains duplicate file entries.");
    }
    seen.add(key);
    if (parsedFile.artifact) {
      artifacts.push({
        path: parsedFile.path,
        ref: parsedFile.artifact,
        root: parsedFile.root,
      });
    }
  }

  return artifacts;
}

async function gunzipHostedBundleArchive(bytes: Uint8Array): Promise<Uint8Array> {
  let response: Response;
  try {
    const compressedBuffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    response = new Response(
      new Blob([compressedBuffer]).stream().pipeThrough(new DecompressionStream("gzip")),
    );
  } catch {
    throw new Error("Hosted bundle archive is invalid.");
  }

  let uncompressed: Uint8Array;
  try {
    uncompressed = new Uint8Array(await response.arrayBuffer());
  } catch {
    throw new Error("Hosted bundle archive is invalid.");
  }

  if (uncompressed.byteLength > MAX_HOSTED_BUNDLE_ARCHIVE_UNCOMPRESSED_BYTES) {
    throw new Error(
      `Hosted bundle archive exceeds the ${MAX_HOSTED_BUNDLE_ARCHIVE_UNCOMPRESSED_BYTES} byte uncompressed size limit.`,
    );
  }

  return uncompressed;
}

function parseHostedBundleArchiveFileForValidation(file: unknown): {
  artifact?: HostedBundleArtifactLocation["ref"];
  path: string;
  root: string;
} {
  if (!file || typeof file !== "object" || Array.isArray(file)) {
    throw new Error("Hosted bundle archive contains an invalid file entry.");
  }

  const record = file as Record<string, unknown>;
  if (typeof record.path !== "string" || typeof record.root !== "string") {
    throw new Error("Hosted bundle archive contains an invalid file entry.");
  }

  const parsed = {
    path: normalizeHostedBundlePathForValidation(record.path),
    root: normalizeHostedBundleRootForValidation(record.root),
  };

  if (typeof record.contentsBase64 === "string") {
    assertCanonicalBase64ForValidation(
      record.contentsBase64,
      "Hosted bundle archive contains invalid inline file contents.",
    );
    return parsed;
  }

  if (record.artifact !== undefined) {
    return {
      ...parsed,
      artifact: parseHostedBundleArtifactRefForValidation(record.artifact),
    };
  }

  throw new Error("Hosted bundle archive contains an invalid file entry.");
}

function normalizeHostedBundlePathForValidation(value: string): string {
  const candidate = value.replace(/\\/g, "/");

  if (
    !candidate
    || candidate.includes("\u0000")
    || WINDOWS_DRIVE_PREFIX_PATTERN.test(candidate)
    || candidate.startsWith("/")
  ) {
    throw new Error("Hosted bundle path is invalid.");
  }

  const parts: string[] = [];
  for (const part of candidate.split("/")) {
    if (part.length === 0 || part === ".") {
      continue;
    }
    if (part === "..") {
      if (parts.length === 0) {
        throw new Error("Hosted bundle path is invalid.");
      }
      parts.pop();
      continue;
    }
    parts.push(part);
  }

  const normalized = parts.join("/");
  if (!normalized || normalized.length > MAX_HOSTED_BUNDLE_PATH_LENGTH) {
    throw new Error("Hosted bundle path is invalid.");
  }

  return normalized;
}

function normalizeHostedBundleRootForValidation(value: string): string {
  const normalized = value.trim();

  if (
    normalized.length === 0
    || normalized.length > MAX_HOSTED_BUNDLE_ROOT_LENGTH
    || normalized.includes("\u0000")
  ) {
    throw new Error("Hosted bundle root is invalid.");
  }

  return normalized;
}

function parseHostedBundleArtifactRefForValidation(
  value: unknown,
): HostedBundleArtifactLocation["ref"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Hosted bundle archive contains invalid artifact metadata.");
  }

  const record = value as Record<string, unknown>;
  const byteSize = record.byteSize;
  const sha256 = record.sha256;
  if (
    typeof byteSize !== "number"
    || !Number.isSafeInteger(byteSize)
    || byteSize < 0
    || typeof sha256 !== "string"
    || !SHA256_HEX_PATTERN.test(sha256)
  ) {
    throw new Error("Hosted bundle archive contains invalid artifact metadata.");
  }

  return {
    byteSize,
    sha256,
  };
}

function assertCanonicalBase64ForValidation(
  value: string,
  errorMessage: string,
): void {
  if (value.length === 0) {
    return;
  }

  if (value.length % 4 !== 0 || !isCanonicalBase64TextForValidation(value)) {
    throw new Error(errorMessage);
  }

  let decoded: string;
  try {
    decoded = atob(value);
  } catch {
    throw new Error(errorMessage);
  }

  let encoded = "";
  const chunkSize = 12_288;
  for (let offset = 0; offset < decoded.length; offset += chunkSize) {
    encoded += btoa(decoded.slice(offset, offset + chunkSize));
  }

  if (encoded !== value) {
    throw new Error(errorMessage);
  }
}

function isCanonicalBase64TextForValidation(value: string): boolean {
  let paddingStart = value.length;

  if (value.endsWith("==")) {
    paddingStart = value.length - 2;
  } else if (value.endsWith("=")) {
    paddingStart = value.length - 1;
  }

  for (let index = 0; index < paddingStart; index += 1) {
    if (!isBase64DataCharacterForValidation(value.charCodeAt(index))) {
      return false;
    }
  }

  for (let index = paddingStart; index < value.length; index += 1) {
    if (value[index] !== "=") {
      return false;
    }
  }

  return true;
}

function isBase64DataCharacterForValidation(charCode: number): boolean {
  return (
    (charCode >= 65 && charCode <= 90)
    || (charCode >= 97 && charCode <= 122)
    || (charCode >= 48 && charCode <= 57)
    || charCode === 43
    || charCode === 47
  );
}

function isHostedExecutionBundleKind(value: unknown): value is HostedExecutionBundleKind {
  return value === "vault";
}

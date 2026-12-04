import { rm } from "node:fs/promises";
import path from "node:path";

import { HOSTED_BROWSER_VAULT_REPLICA_MAX_BYTES } from "@murphai/hosted-execution";
import {
  readVersionedJsonStateFile,
  writeAssistantStateVersionedJson,
} from "@murphai/runtime-state/node";

/**
 * Remembers that the replica for one exact source state was over the size cap,
 * so an unchanged vault does not rebuild and discard the same replica on every
 * wake. Losing the file only costs one rebuild.
 */
const HOSTED_BROWSER_VAULT_REPLICA_OVERSIZE_SCHEMA =
  "murph.hosted-browser-vault-replica-oversize.v1";
const HOSTED_BROWSER_VAULT_REPLICA_OVERSIZE_SCHEMA_VERSION = 1;

export const HOSTED_BROWSER_VAULT_REPLICA_OVERSIZE_RELATIVE_PATH =
  ".runtime/operations/assistant/hosted-browser-vault-replica-oversize.json";

interface HostedBrowserVaultReplicaOversize {
  byteLength: number;
  sourceStateHash: string;
}

/** The recorded byte length if this exact source is still over the cap. */
export async function readHostedBrowserVaultReplicaOversize(input: {
  sourceStateHash: string;
  vaultRoot: string;
}): Promise<number | null> {
  try {
    const { value } = await readVersionedJsonStateFile({
      currentPath: resolveHostedBrowserVaultReplicaOversizePath(input.vaultRoot),
      label: "Hosted browser-vault replica oversize state",
      parseValue: parseHostedBrowserVaultReplicaOversize,
      schema: HOSTED_BROWSER_VAULT_REPLICA_OVERSIZE_SCHEMA,
      schemaVersion: HOSTED_BROWSER_VAULT_REPLICA_OVERSIZE_SCHEMA_VERSION,
    });
    return value.sourceStateHash === input.sourceStateHash
      && value.byteLength > HOSTED_BROWSER_VAULT_REPLICA_MAX_BYTES
      ? value.byteLength
      : null;
  } catch {
    return null;
  }
}

export async function writeHostedBrowserVaultReplicaOversize(
  input: HostedBrowserVaultReplicaOversize & { vaultRoot: string },
): Promise<void> {
  await writeAssistantStateVersionedJson({
    filePath: resolveHostedBrowserVaultReplicaOversizePath(input.vaultRoot),
    schema: HOSTED_BROWSER_VAULT_REPLICA_OVERSIZE_SCHEMA,
    schemaVersion: HOSTED_BROWSER_VAULT_REPLICA_OVERSIZE_SCHEMA_VERSION,
    value: {
      byteLength: input.byteLength,
      sourceStateHash: input.sourceStateHash,
    } satisfies HostedBrowserVaultReplicaOversize,
  }).catch(() => undefined);
}

export async function clearHostedBrowserVaultReplicaOversize(
  vaultRoot: string,
): Promise<void> {
  await rm(resolveHostedBrowserVaultReplicaOversizePath(vaultRoot), {
    force: true,
  }).catch(() => undefined);
}

function resolveHostedBrowserVaultReplicaOversizePath(vaultRoot: string): string {
  return path.join(path.resolve(vaultRoot), HOSTED_BROWSER_VAULT_REPLICA_OVERSIZE_RELATIVE_PATH);
}

function parseHostedBrowserVaultReplicaOversize(
  value: unknown,
): HostedBrowserVaultReplicaOversize {
  if (
    typeof value !== "object"
    || value === null
    || !("byteLength" in value)
    || !("sourceStateHash" in value)
    || typeof value.byteLength !== "number"
    || !Number.isSafeInteger(value.byteLength)
    || typeof value.sourceStateHash !== "string"
  ) {
    throw new TypeError("Hosted browser-vault replica oversize state is invalid.");
  }
  return {
    byteLength: value.byteLength,
    sourceStateHash: value.sourceStateHash,
  };
}

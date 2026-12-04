import { createLegacyHostedBundleFixtureStore } from "./legacy-bundle-fixtures.js";
import { gzipSync } from "node:zlib";

import { describe, expect, it, vi } from "vitest";

import {
  sha256HostedBundleHex,
  writeHostedBundleTextFile,
} from "@murphai/runtime-state/node/hosted-bundle-codec";

import {
  createHostedArtifactStore,
} from "../src/bundle-store.js";
import {
  buildHostedStorageAad,
} from "../src/crypto-context.js";
import { encryptHostedStorageEnvelope } from "../src/crypto.js";
import { hostedArtifactObjectKey } from "../src/storage-paths.js";
import { deleteLegacyHostedBundle } from "../src/bundle-gc.js";
import { MemoryEncryptedR2Bucket } from "./test-helpers.js";

describe("hosted bundle reads", () => {
  const bundleKey = Uint8Array.from({ length: 32 }, () => 9);

  it("fails closed when stored bundle bytes no longer match the recorded ref size", async () => {
    const bucket = createBucketStore();
    const bundleStore = createLegacyHostedBundleFixtureStore({
      bucket: bucket.api,
      key: bundleKey,
      keyId: "v1",
    });
    const ref = await bundleStore.writeBundle("vault", Uint8Array.from(Buffer.from("vault")));
    const corruptedEnvelope = await encryptHostedStorageEnvelope({
      aad: buildHostedStorageAad({
        hash: ref.hash,
        key: ref.key,
        kind: "vault",
        purpose: "bundle",
        size: ref.size,
      }),
      key: bundleKey,
      keyId: "v1",
      plaintext: Uint8Array.from(Buffer.from("vault-corrupted")),
      scope: "bundle",
    });

    await bucket.api.put(ref.key, JSON.stringify(corruptedEnvelope));

    await expect(bundleStore.readBundle(ref)).rejects.toThrow(
      `Hosted bundle ${ref.key} size mismatch: expected ${ref.size}, got ${"vault-corrupted".length}.`,
    );
  });

  it("fails closed when artifact ciphertext is rebound with mismatched AAD", async () => {
    const bucket = createBucketStore();
    const artifactStore = createHostedArtifactStore({
      bucket: bucket.api,
      key: bundleKey,
      keyId: "v1",
      userId: "member_123",
    });
    const artifactBytes = Uint8Array.from(Buffer.from("artifact"));
    const artifactSha = "c7c5c1d70c5dec4416ab6158afd0b223ef40c29b1dc1f97ed9428b94d4cadb1c";

    await artifactStore.writeArtifact(artifactSha, artifactBytes);
    const objectKey = await artifactObjectKeyForTest(bundleKey, "member_123", artifactSha);
    const corruptedEnvelope = await encryptHostedStorageEnvelope({
      aad: buildHostedStorageAad({
        key: objectKey,
        purpose: "artifact",
        sha256: "0".repeat(64),
        userId: "member_123",
      }),
      key: bundleKey,
      keyId: "v1",
      plaintext: Uint8Array.from(Buffer.from("artifact-corrupted")),
      scope: "artifact",
    });

    await bucket.api.put(
      objectKey,
      JSON.stringify(corruptedEnvelope),
    );

    await expect(artifactStore.readArtifact(artifactSha)).rejects.toThrow();
  });
});

describe("deleteLegacyHostedBundle", () => {
  const bundleKey = Uint8Array.from({ length: 32 }, () => 7);

  it("resolves a demoted root to delete its retired bundle and artifacts while preserving another bundle", async () => {
    const bucket = new MemoryEncryptedR2Bucket();
    const artifactStore = createHostedArtifactStore({
      bucket,
      key: bundleKey,
      keyId: "v1",
      userId: "member_123",
    });
    const bundleStore = createLegacyHostedBundleFixtureStore({
      bucket,
      key: bundleKey,
      keyId: "v1",
      userId: "member_123",
    });
    const previousArtifactBytes = Uint8Array.from(Buffer.from("old-artifact"));
    const previousArtifactSha = sha256HostedBundleHex(previousArtifactBytes);

    await artifactStore.writeArtifact(previousArtifactSha, previousArtifactBytes);
    const previousBundleRef = await bundleStore.writeBundle(
      "vault",
      createArtifactOnlyBundle(previousArtifactSha, previousArtifactBytes.byteLength),
    );
    const nextBundleRef = await bundleStore.writeBundle(
      "vault",
      createArtifactOnlyBundle("", 0),
    );
    const previousArtifactKey = await artifactObjectKeyForTest(
      bundleKey,
      "member_123",
      previousArtifactSha,
    );

    const resolveKeyById = vi.fn(async (id: string) => id === "v1" ? bundleKey : null);
    await deleteLegacyHostedBundle({
      bucket,
      key: new Uint8Array(32).fill(8),
      keyId: "v2",
      resolveKeyById,
      ref: previousBundleRef,
      userId: "member_123",
    });

    expect(resolveKeyById).toHaveBeenCalledWith("v1");
    expect(bucket.deleted).toEqual(expect.arrayContaining([
      previousArtifactKey,
      previousBundleRef.key,
    ]));
    expect(bucket.deleted).toHaveLength(2);
    expect(bucket.objects.has(previousArtifactKey)).toBe(false);
    expect(bucket.objects.has(previousBundleRef.key)).toBe(false);
    expect(bucket.objects.has(nextBundleRef.key)).toBe(true);
  });

  it("keeps another user's identical bundle bytes alive after one user cleans up a superseded ref", async () => {
    const bucket = new MemoryEncryptedR2Bucket();
    const firstUserStore = createLegacyHostedBundleFixtureStore({
      bucket,
      key: bundleKey,
      keyId: "v1",
      userId: "member_a",
    });
    const secondUserStore = createLegacyHostedBundleFixtureStore({
      bucket,
      key: bundleKey,
      keyId: "v1",
      userId: "member_b",
    });
    const sharedBytes = createTextOnlyBundle("notes/shared.txt", "same bytes");
    const firstUserPreviousRef = await firstUserStore.writeBundle("vault", sharedBytes);
    const secondUserRef = await secondUserStore.writeBundle("vault", sharedBytes);
    const firstUserNextRef = await firstUserStore.writeBundle(
      "vault",
      createTextOnlyBundle("notes/next.txt", "next bytes"),
    );

    expect(firstUserPreviousRef.hash).toBe(secondUserRef.hash);
    expect(firstUserPreviousRef.key).not.toBe(secondUserRef.key);

    await deleteLegacyHostedBundle({
      bucket,
      key: bundleKey,
      keyId: "v1",
      keysById: { v1: bundleKey },
      ref: firstUserPreviousRef,
      userId: "member_a",
    });

    expect(bucket.objects.has(firstUserPreviousRef.key)).toBe(false);
    expect(bucket.objects.has(firstUserNextRef.key)).toBe(true);
    expect(bucket.objects.has(secondUserRef.key)).toBe(true);
    await expect(secondUserStore.readBundle(secondUserRef)).resolves.toEqual(sharedBytes);
  });

  it("refuses bundle cleanup when the ref belongs to another user's namespace", async () => {
    const bucket = new MemoryEncryptedR2Bucket();
    const firstUserStore = createLegacyHostedBundleFixtureStore({
      bucket,
      key: bundleKey,
      keyId: "v1",
      userId: "member_a",
    });
    const secondUserStore = createLegacyHostedBundleFixtureStore({
      bucket,
      key: bundleKey,
      keyId: "v1",
      userId: "member_b",
    });
    const foreignRef = await secondUserStore.writeBundle(
      "vault",
      createArtifactOnlyBundle("a".repeat(64), 1),
    );
    const replacementRef = await firstUserStore.writeBundle(
      "vault",
      createArtifactOnlyBundle("", 0),
    );

    await expect(
      deleteLegacyHostedBundle({
        bucket,
        key: bundleKey,
        keyId: "v1",
        keysById: { v1: bundleKey },
        ref: foreignRef,
        userId: "member_a",
      }),
    ).rejects.toThrow(`Hosted bundle ${foreignRef.key} is outside the bound user bundle namespace.`);

    expect(bucket.objects.has(foreignRef.key)).toBe(true);
    expect(bucket.objects.has(replacementRef.key)).toBe(true);
    expect(bucket.deleted).toEqual([]);
  });

  it("deletes unreadable retired bundles without guessing their artifacts", async () => {
    const bucket = createBucketStore();
    const artifactStore = createHostedArtifactStore({
      bucket: bucket.api,
      key: bundleKey,
      keyId: "v1",
      userId: "member_123",
    });
    const bundleStore = createLegacyHostedBundleFixtureStore({
      bucket: bucket.api,
      key: bundleKey,
      keyId: "v1",
      userId: "member_123",
    });
    const previousArtifactBytes = Uint8Array.from(Buffer.from("old-artifact"));
    const previousArtifactSha = sha256HostedBundleHex(previousArtifactBytes);

    await artifactStore.writeArtifact(previousArtifactSha, previousArtifactBytes);
    const previousBundleRef = await bundleStore.writeBundle(
      "vault",
      createArtifactOnlyBundle(previousArtifactSha, previousArtifactBytes.byteLength),
    );
    const nextBundleRef = await bundleStore.writeBundle(
      "vault",
      createArtifactOnlyBundle("", 0),
    );
    const previousArtifactKey = await artifactObjectKeyForTest(
      bundleKey,
      "member_123",
      previousArtifactSha,
    );
    const corruptedEnvelope = await encryptHostedStorageEnvelope({
      aad: buildHostedStorageAad({
        hash: previousBundleRef.hash,
        key: previousBundleRef.key,
        kind: "vault",
        purpose: "bundle",
        size: previousBundleRef.size,
      }),
      key: Uint8Array.from({ length: 32 }, () => 1),
      keyId: "v1",
      plaintext: createArtifactOnlyBundle(previousArtifactSha, previousArtifactBytes.byteLength),
      scope: "bundle",
    });

    await bucket.api.put(previousBundleRef.key, JSON.stringify(corruptedEnvelope));

    await expect(
      deleteLegacyHostedBundle({
        bucket: bucket.api,
        key: bundleKey,
        keyId: "v1",
        keysById: { v1: bundleKey },
        ref: previousBundleRef,
        userId: "member_123",
      }),
    ).resolves.toBeUndefined();

    expect(bucket.deleted).toEqual([previousBundleRef.key]);
    expect(bucket.values.has(previousArtifactKey)).toBe(true);
    expect(bucket.values.has(previousBundleRef.key)).toBe(false);
    expect(bucket.values.has(nextBundleRef.key)).toBe(true);
  });
});

function createArtifactOnlyBundle(sha256: string, byteSize: number): Uint8Array {
  return Uint8Array.from(
    gzipSync(
      Buffer.from(JSON.stringify({
        files: sha256.length === 0
          ? []
          : [
              {
                artifact: {
                  byteSize,
                  sha256,
                },
                path: "artifacts/report.pdf",
                root: "vault",
              },
            ],
        kind: "vault",
        schema: "murph.hosted-bundle.v1",
      })),
    ),
  );
}

function createTextOnlyBundle(path: string, text: string): Uint8Array {
  return writeHostedBundleTextFile({
    bytes: null,
    kind: "vault",
    path,
    root: "vault",
    text,
  });
}

function createBucketStore() {
  const values = new Map<string, string>();
  const deleted: string[] = [];

  return {
    deleted,
    api: {
      async delete(key: string) {
        deleted.push(key);
        values.delete(key);
      },
      async get(key: string) {
        const value = values.get(key);

        if (!value) {
          return null;
        }

        const bytes = Buffer.from(value, "utf8");

        return {
          async arrayBuffer() {
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
          },
        };
      },
      async put(key: string, value: string) {
        values.set(key, value);
      },
    },
    values,
  };
}

async function artifactObjectKeyForTest(_rootKey: Uint8Array, userId: string, sha256: string): Promise<string> {
  void _rootKey;
  return hostedArtifactObjectKey({ sha256, userId });
}

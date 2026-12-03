// Both runtimes run these operations with their own native SubtleCrypto.
// Only ephemeral test vectors cross the Vitest service binding.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import type { webcrypto } from "node:crypto";

type Subtle = webcrypto.SubtleCrypto;
type Algorithm = "ML-KEM-768" | "ML-DSA-65";

interface AkpJsonWebKey extends webcrypto.JsonWebKey {
  pub?: string;
  priv?: string;
}

interface ExportedKeyPair {
  seed: string;
  publicKey: string;
  spki: string;
  pkcs8: string;
  publicJwk: AkpJsonWebKey;
  privateJwk: AkpJsonWebKey;
}

export type PqcVector = ExportedKeyPair & (
  | { algorithm: "ML-KEM-768"; ciphertext: string; sharedKey: string }
  | { algorithm: "ML-DSA-65"; signature: string }
);

const message = new TextEncoder().encode("PQC interoperability test");

function encode(bytes: ArrayBuffer): string {
  return Buffer.from(bytes).toString("base64url");
}

function decode(encoded: string) {
  return Buffer.from(encoded, "base64url");
}

export async function makeVector(subtle: Subtle, algorithm: Algorithm): Promise<PqcVector> {
  const kem = algorithm === "ML-KEM-768";
  const keys = await subtle.generateKey(
    algorithm, true, kem ? ["encapsulateBits", "decapsulateBits"] : ["sign", "verify"],
  );
  assert.ok("privateKey" in keys, "generateKey did not return a CryptoKeyPair");
  const seed = await subtle.exportKey("raw-seed", keys.privateKey);
  const publicKey = await subtle.exportKey("raw-public", keys.publicKey);
  assert.equal(seed.byteLength, kem ? 64 : 32);
  assert.equal(publicKey.byteLength, kem ? 1184 : 1952);
  const exported: ExportedKeyPair = {
    seed: encode(seed),
    publicKey: encode(publicKey),
    spki: encode(await subtle.exportKey("spki", keys.publicKey)),
    pkcs8: encode(await subtle.exportKey("pkcs8", keys.privateKey)),
    publicJwk: await subtle.exportKey("jwk", keys.publicKey),
    privateJwk: await subtle.exportKey("jwk", keys.privateKey),
  };
  assert.equal(exported.publicJwk.kty, "AKP");
  assert.equal(exported.privateJwk.kty, "AKP");
  assert.ok(typeof exported.publicJwk.pub === "string" && exported.publicJwk.pub.length > 0, "public JWK missing pub");
  assert.equal(exported.publicJwk.priv, undefined, "public JWK must not include priv");
  assert.ok(typeof exported.privateJwk.priv === "string" && exported.privateJwk.priv.length > 0, "private JWK missing priv");

  if (algorithm === "ML-DSA-65") {
    const signature = await subtle.sign(algorithm, keys.privateKey, message);
    return { algorithm, ...exported, signature: encode(signature) };
  }
  const { ciphertext, sharedKey } = await subtle.encapsulateBits(algorithm, keys.publicKey);
  assert.equal(sharedKey.byteLength, 32);
  return { algorithm, ...exported, ciphertext: encode(ciphertext), sharedKey: encode(sharedKey) };
}

export async function checkVector(subtle: Subtle, vector: PqcVector): Promise<void> {
  const { algorithm } = vector;
  const publicUsage: webcrypto.KeyUsage = algorithm === "ML-KEM-768" ? "encapsulateBits" : "verify";
  const privateUsage: webcrypto.KeyUsage = algorithm === "ML-KEM-768" ? "decapsulateBits" : "sign";
  const pairs = [
    [
      await subtle.importKey("raw-public", decode(vector.publicKey), algorithm, false, [publicUsage]),
      await subtle.importKey("raw-seed", decode(vector.seed), algorithm, false, [privateUsage]),
    ],
    [
      await subtle.importKey("spki", decode(vector.spki), algorithm, false, [publicUsage]),
      await subtle.importKey("pkcs8", decode(vector.pkcs8), algorithm, false, [privateUsage]),
    ],
    [
      await subtle.importKey("jwk", vector.publicJwk, algorithm, false, [publicUsage]),
      await subtle.importKey("jwk", vector.privateJwk, algorithm, false, [privateUsage]),
    ],
  ] as const;
  for (const [publicKey, privateKey] of pairs) {
    if (algorithm === "ML-DSA-65") {
      const signature = decode(vector.signature);
      assert.ok(await subtle.verify(algorithm, publicKey, signature, message), "peer signature mismatch");
      signature[0] ^= 1;
      assert.equal(await subtle.verify(algorithm, publicKey, signature, message), false);
      const restoredSignature = await subtle.sign(algorithm, privateKey, message);
      assert.ok(await subtle.verify(algorithm, publicKey, restoredSignature, message));
    } else {
      const ciphertext = decode(vector.ciphertext);
      const secret = await subtle.decapsulateBits(algorithm, privateKey, ciphertext);
      assert.equal(secret.byteLength, 32);
      assert.ok(decode(vector.sharedKey).equals(Buffer.from(secret)), "peer shared secret mismatch");
      const fresh = await subtle.encapsulateBits(algorithm, publicKey);
      const restored = await subtle.decapsulateBits(algorithm, privateKey, fresh.ciphertext);
      assert.ok(Buffer.from(restored).equals(Buffer.from(fresh.sharedKey)), "imported public key mismatch");
      ciphertext[0] ^= 1;
      const rejected = await subtle.decapsulateBits(algorithm, privateKey, ciphertext);
      assert.equal(rejected.byteLength, 32);
      assert.ok(!Buffer.from(secret).equals(Buffer.from(rejected)), "tampering preserved the shared secret");
    }
  }
}

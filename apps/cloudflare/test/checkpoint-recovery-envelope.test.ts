import {
  createCipheriv, createHash, createPrivateKey, createPublicKey, decapsulate,
  generateKeyPairSync, hkdfSync, randomBytes,
} from "node:crypto";
import { expect, it } from "vitest";
import {
  MAX_RECOVERY_ENVELOPE_CHARS, openRecoveryAssessmentRequest, recoveryPublicKey,
  sealRecoveryAssessmentRequest, type RecoveryAssessmentRequest,
} from "../scripts/checkpoint-recovery-envelope.ts";
import { TEST_AUTOMATION_RECIPIENT_PRIVATE_JWK } from "./hosted-execution-fixtures.ts";
import { recoveryPrivateKeyPem, recoveryRecipient } from "./fixtures/checkpoint-recovery-key.ts";

const now = Date.parse("2030-02-01T12:00:00.000Z");
const assessment: RecoveryAssessmentRequest = {
  schema: "murph.checkpoint-recovery-assessment.v1", userId: "synthetic-case",
  expectedWorkspaceVersion: "9".repeat(20), before: new Date(now - 1).toISOString(),
  expiresAt: new Date(now + 3_600_000).toISOString(),
};

function inspection(userId: string): RecoveryAssessmentRequest {
  return {
    ...assessment, schema: "murph.checkpoint-mailbox-inspection.v1", userId,
    mailboxInspection: {
      snapshotFingerprint: "a".repeat(64),
      items: Array.from({ length: 12 }, (_, index) => ({
        mailboxItemId: String(index).padStart(192, "M"),
        laneSeq: String(index).padStart(20, "9"),
        inputId: "ain_" + String(index).padStart(32, "0"),
      })),
    },
  };
}

it("returns a usable public SPKI, suite and fingerprint for the seed-based PKCS#8 key", () => {
  const seed = createPrivateKey(recoveryPrivateKeyPem).export({ format: "raw-seed" });
  try {
    expect(seed).toHaveLength(64);
    const restored = createPrivateKey({ key: seed, format: "raw-seed", asymmetricKeyType: "ml-kem-768" });
    expect(recoveryPublicKey(restored.export({ type: "pkcs8", format: "pem" }))).toEqual(recoveryRecipient);
  } finally {
    seed.fill(0);
  }
  const spki = Buffer.from(recoveryRecipient.publicKeySpki, "base64url");
  expect(createPublicKey({ key: spki, format: "der", type: "spki" }).asymmetricKeyType).toBe("ml-kem-768");
  expect(recoveryRecipient).toEqual({
    schema: "murph.recovery-public-key.v2", suite: "ml-kem-768-hkdf-sha256-aes-256-gcm",
    publicKeySpki: spki.toString("base64url"), recipientKeyId: createHash("sha256").update(spki).digest("base64url"),
  });
  const sealed = sealRecoveryAssessmentRequest(assessment, recoveryRecipient);
  expect(sealed).toMatch(/^v2\.[\w-]+$/);
  expect(Buffer.from(sealed.slice(3), "base64url").includes(Buffer.from(assessment.userId))).toBe(false);
  expect(openRecoveryAssessmentRequest(sealed, recoveryPrivateKeyPem, now)).toEqual(assessment);
});

it.each([
  ["printable ASCII", "A".repeat(256), 7009],
  ["three-byte UTF-8", "界".repeat(256), 7691],
  ["JSON-escaped controls", "\u0001".repeat(256), 8715],
  ["unpaired surrogates", "\ud800".repeat(256), 8715],
] as const)("round-trips twelve maximum-width selectors with %s userId", (_name, userId, chars) => {
  const request = inspection(userId);
  const sealed = sealRecoveryAssessmentRequest(request, recoveryRecipient);
  expect(sealed.length).toBe(chars);
  expect(sealed.length).toBeLessThan(MAX_RECOVERY_ENVELOPE_CHARS);
  expect(openRecoveryAssessmentRequest(sealed, recoveryPrivateKeyPem, now)).toEqual(request);
});

// Independent Node writer for the v2 wire contract. Reuse the KEM header of
// the synthetic request and generate a fresh GCM nonce for each new payload.
function replacePayload(sealed: string, payload: RecoveryAssessmentRequest): string {
  const frame = Buffer.from(sealed.slice(3), "base64url");
  const header = frame.subarray(0, 1 + 32 + 1088);
  const privateKey = createPrivateKey(recoveryPrivateKeyPem);
  const domain = Buffer.from("murph.checkpoint-recovery-envelope.v2/ml-kem-768-hkdf-sha256-aes-256-gcm");
  const aad = Buffer.concat([domain, Buffer.from(`\0${assessment.schema}\0`), header]);
  const shared = decapsulate(privateKey, header.subarray(33));
  let key: Buffer | undefined;
  try {
    key = Buffer.from(hkdfSync("sha256", shared, domain, createHash("sha256").update(aad).digest(), 32));
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    return "v2." + Buffer.concat([header, iv, cipher.update(JSON.stringify(payload)), cipher.final(), cipher.getAuthTag()]).toString("base64url");
  } finally {
    shared.fill(0);
    key?.fill(0);
  }
}

it("enforces the same wire limit on both sides, including authenticated oversized input", () => {
  const sealed = sealRecoveryAssessmentRequest(assessment, recoveryRecipient);
  // Extra fractional seconds keep the timestamp valid while growing the payload one byte at a time.
  const room = Math.floor((MAX_RECOVERY_ENVELOPE_CHARS - 3) * 3 / 4) - Buffer.from(sealed.slice(3), "base64url").length;
  const nearLimit = { ...assessment, before: assessment.before.replace("Z", "0".repeat(room) + "Z") };
  const fits = sealRecoveryAssessmentRequest(nearLimit, recoveryRecipient);
  expect(fits.length).toBe(MAX_RECOVERY_ENVELOPE_CHARS - 1);
  expect(openRecoveryAssessmentRequest(fits, recoveryPrivateKeyPem, now)).toEqual(nearLimit);
  expect(openRecoveryAssessmentRequest(replacePayload(sealed, nearLimit), recoveryPrivateKeyPem, now)).toEqual(nearLimit);

  const tooLarge = { ...nearLimit, before: nearLimit.before.replace("Z", "0Z") };
  expect(Date.parse(tooLarge.before)).toBe(Date.parse(assessment.before));
  expect(() => sealRecoveryAssessmentRequest(tooLarge, recoveryRecipient)).toThrow("invalid_recovery_request");
  const oversized = replacePayload(sealed, tooLarge);
  expect(oversized.length).toBe(MAX_RECOVERY_ENVELOPE_CHARS + 1);
  expect(() => openRecoveryAssessmentRequest(oversized, recoveryPrivateKeyPem, now)).toThrow("invalid_recovery_request");
});

it.each([
  ["schema", 0], ["recipientKeyId", 1], ["kemCiphertext", 33],
  ["iv", 1121], ["ciphertext", 1133], ["tag", -1],
] as const)("rejects a modified %s", (_field, offset) => {
  const sealed = sealRecoveryAssessmentRequest(assessment, recoveryRecipient);
  const frame = Buffer.from(sealed.slice(3), "base64url");
  const index = offset < 0 ? frame.length + offset : offset;
  frame[index] = frame.readUInt8(index) ^ 1;
  expect(() => openRecoveryAssessmentRequest("v2." + frame.toString("base64url"), recoveryPrivateKeyPem, now)).toThrow("invalid_recovery_request");
});

it("rejects an authenticated mailbox payload under an assessment header", () => {
  const sealed = sealRecoveryAssessmentRequest(assessment, recoveryRecipient);
  const swapped = replacePayload(sealed, inspection("synthetic-mailbox"));
  expect(() => openRecoveryAssessmentRequest(swapped, recoveryPrivateKeyPem, now)).toThrow("invalid_recovery_request");
});

it("fails closed on malformed frames and unknown versions", () => {
  const sealed = sealRecoveryAssessmentRequest(assessment, recoveryRecipient);
  for (const malformed of [sealed + "=", sealed.replace("v2.", "v3."), sealed.slice(3), "v2.AQ"]) {
    expect(() => openRecoveryAssessmentRequest(malformed, recoveryPrivateKeyPem, now)).toThrow("invalid_recovery_request");
  }
});

it("rejects expired or excessively long-lived requests", () => {
  const sealed = sealRecoveryAssessmentRequest(assessment, recoveryRecipient);
  for (const at of [now - 1, now + 3_600_000]) {
    expect(() => openRecoveryAssessmentRequest(sealed, recoveryPrivateKeyPem, at)).toThrow("invalid_recovery_request");
  }
});

it.each([
  { userId: "" }, { userId: "x".repeat(257) },
  { expectedWorkspaceVersion: "1".repeat(21) },
  { before: "invalid" }, { before: new Date(now + 1).toISOString() },
  { expiresAt: "invalid" },
])("validates decrypted selectors, versions and timestamps", (invalid) => {
  const sealed = sealRecoveryAssessmentRequest({ ...assessment, ...invalid }, recoveryRecipient);
  expect(() => openRecoveryAssessmentRequest(sealed, recoveryPrivateKeyPem, now)).toThrow("invalid_recovery_request");
});

it("rejects a P-256 v1 envelope even with its original recipient key", () => {
  // The v1 writer sealed this synthetic request for the test automation key. It is valid at `now`.
  const sealed = Buffer.from(JSON.stringify({
    schema: assessment.schema,
    ephemeral: { kty: "EC", crv: "P-256", x: "SkVUYyjCf88sqtIdXGqg_GtNAbXj172gq7xbwx7oHjY", y: "0w2pwFxXa1n8eaYqlCfMAKuy5F9Fpeue7G_b5nsnGEA" },
    iv: "dnNzwgSnUBl3dRLK",
    ciphertext: "il3n8gMX37WMjZ36o01wLEk-7cvqzyNxR5jcQYjwxGPQFYFNwck8XpE8bsRI9hLRXBKNIP--7SPBSl5k6cnKKAgChLVWWrZd651wQTgFu-tUHC7DXOavyu5LWqwAVx5mJ79zq_7YNgq-ppmn-X-Ooxv510lWHDiKPN1WUgyFsqctqO6Drd00Bx1VrwpRzaydBcI6if9ZlNVV-8OyPfM_nMOqHfddSEMuVRuVOQwzWPZmZeIf9cOBFXPO",
  })).toString("base64url");
  for (const key of [recoveryPrivateKeyPem, JSON.stringify(TEST_AUTOMATION_RECIPIENT_PRIVATE_JWK)]) {
    expect(() => openRecoveryAssessmentRequest(sealed, key, now)).toThrow("invalid_recovery_request");
  }
});

it("rejects mismatched public descriptors, unrelated private keys and algorithm substitution", () => {
  const sealed = sealRecoveryAssessmentRequest(assessment, recoveryRecipient);
  const other = generateKeyPairSync("ml-kem-768").privateKey.export({ format: "pem", type: "pkcs8" });
  const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const ecPem = ec.privateKey.export({ format: "pem", type: "pkcs8" });
  const ecSpki = ec.publicKey.export({ type: "spki", format: "der" });
  expect(() => recoveryPublicKey(ecPem)).toThrow("invalid_recovery_key");
  expect(() => sealRecoveryAssessmentRequest(assessment, { ...recoveryRecipient, recipientKeyId: recoveryPublicKey(other).recipientKeyId }))
    .toThrow("invalid_recovery_key");
  expect(() => sealRecoveryAssessmentRequest(assessment, { ...recoveryRecipient, publicKeySpki: ecSpki.toString("base64url"),
    recipientKeyId: createHash("sha256").update(ecSpki).digest("base64url") })).toThrow("invalid_recovery_key");
  const extendedSpki = Buffer.concat([Buffer.from(recoveryRecipient.publicKeySpki, "base64url"), Buffer.of(0)]);
  expect(() => sealRecoveryAssessmentRequest(assessment, { ...recoveryRecipient, publicKeySpki: extendedSpki.toString("base64url"),
    recipientKeyId: createHash("sha256").update(extendedSpki).digest("base64url") })).toThrow("invalid_recovery_key");
  for (const privateKey of [undefined, ecPem, JSON.stringify(TEST_AUTOMATION_RECIPIENT_PRIVATE_JWK), other]) {
    expect(() => openRecoveryAssessmentRequest(sealed, privateKey, now))
      .toThrow("invalid_recovery_request");
  }
});

import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";

import { createCloudflareHostedControlClient } from "@murphai/cloudflare-hosted-control/client";
import {
  parseRuntimeRootRewrapRequest, RUNTIME_ROOT_REWRAP_PATH, RUNTIME_ROOT_REWRAP_SCHEMA, runtimeRootRewrapReceiptPayload, hostedCryptoSha256,
} from "@murphai/cloudflare-hosted-control/runtime-root-rewrap";
import {
  buildHostedDomainRootEnvelopeSigningPayload, generateHostedUserRecipientKeyPair, wrapHostedDomainRootKeyForRecipient, getHostedDomainRootEnvelopeBody,
  hostedRecipientPublicMaterial, parseHostedDomainRootKeyEnvelope, parseHostedRecipientPrivateJwk, unwrapHostedDomainRootKeyForRecipient,
} from "@murphai/runtime-state";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import pg from "pg";
import { afterEach, expect, test, vi } from "vitest";

import {
  provisionActiveHostedDomainRootEnvelopeForUserOnly as provision,
  rewrapKmsReadableHostedDomainRootsToActiveRecipientsBatch as rewrap,
  unwrapHostedDomainRootForWeb,
} from "../src/lib/hosted-crypto/domain-root-store";
import { GET } from "../app/api/ops/hosted-crypto-migration/route";
import * as control from "../src/lib/hosted-execution/control";
import * as db from "../src/lib/prisma";
import * as cryptoEnv from "../src/lib/hosted-crypto/env";
import { readHostedCryptoMigrationStatus as status, runHostedCryptoMigrationOperation as run } from "../src/lib/hosted-ops/hosted-crypto-migration";
import { localCryptoEnv } from "./support/local-crypto-env";

vi.mock("../src/lib/hosted-onboarding/app-session", () => ({
  requireActiveHostedAppSessionFromRequest: async () => ({ member: { id: userId } }),
}));

const postgres = test.skipIf(process.env.MURPH_TEST_POSTGRES_CONCURRENCY !== "1");
const userId = "synthetic-pqc-fixture";
const kemKind = "ml-kem-768-hkdf-sha256-aes-256-gcm";
const healthy = { activeConfigReady: true, readableMissingRequiredWrapCount: 0, readableMalformedEnvelopeCount: 0 };
afterEach(() => vi.unstubAllEnvs());

async function withFixture(check: (fixture: {
  prisma: PrismaClient; pool: pg.Pool; initialEnv: ReturnType<typeof localCryptoEnv>; statements: string[];
}) => Promise<void>) {
  const url = new URL(process.env.DATABASE_URL!);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !/^\/murph_test(?:_\w+)?$/u.test(url.pathname)) {
    throw new Error("Migration proof requires a local test database.");
  }
  const pool = new pg.Pool({ connectionString: url.href, max: 1 });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool), log: [{ level: "query", emit: "event" }] });
  const statements: string[] = [];
  prisma.$on("query", e => statements.push(e.query));
  try {
    await pool.query(`CREATE TEMP TABLE hosted_member (id text PRIMARY KEY);
      CREATE TEMP TABLE hosted_user_crypto_envelope (LIKE public.hosted_user_crypto_envelope INCLUDING ALL);
      CREATE TEMP TABLE hosted_user_crypto_audit (LIKE public.hosted_user_crypto_audit INCLUDING ALL);
      ALTER TABLE hosted_user_crypto_envelope ADD FOREIGN KEY (user_id) REFERENCES hosted_member(id);
      ALTER TABLE hosted_user_crypto_audit ADD FOREIGN KEY (user_id) REFERENCES hosted_member(id)`);
    await pool.query("INSERT INTO hosted_member VALUES ($1)", [userId]);
    const initialEnv = localCryptoEnv();
    for (const [key, value] of Object.entries(initialEnv)) vi.stubEnv(key, value);
    await check({ pool, prisma, initialEnv, statements });
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

function activateKem(slot: "CLOUDFLARE_AUTOMATION" | "TEE_RUNTIME" | "RECOVERY", version: "v1" | "v2" = "v2") {
  const pair = generateKeyPairSync("ml-kem-768");
  vi.stubEnv(`HOSTED_CRYPTO_${slot}_KEY_ID`, `${slot}-${version}`);
  vi.stubEnv(`HOSTED_CRYPTO_${slot}_PUBLIC_JWK`, JSON.stringify(pair.publicKey.export({ format: "jwk" })));
  return pair.privateKey.export({ format: "jwk" });
}

function activateSigner(initialEnv: ReturnType<typeof localCryptoEnv>) {
  const signing = generateKeyPairSync("ml-dsa-65");
  vi.stubEnv("HOSTED_CRYPTO_AUTHORITY_VERIFY_KEYRING_JSON", JSON.stringify({
    [initialEnv.HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION]: { status: "verify_only", publicKeyPem: initialEnv.HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_PUBLIC_KEY_PEM },
  }));
  vi.stubEnv("HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION", initialEnv.HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION.replace(/1$/u, "2"));
  vi.stubEnv("HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_PUBLIC_KEY_PEM", signing.publicKey.export({ type: "spki", format: "pem" }).toString());
  vi.stubEnv("HOSTED_CRYPTO_LOCAL_AUTHORITY_SIGN_PRIVATE_KEY_PEM", signing.privateKey.export({ type: "pkcs8", format: "pem" }).toString());
}

postgres("SQL readiness and cryptographic continuity across authority, rotation and KMS rewrap sweeps", async () => {
  await withFixture(async ({ prisma, pool, initialEnv, statements }) => {
    activateKem("TEE_RUNTIME", "v1");
    vi.stubEnv("HOSTED_CRYPTO_TEE_RUNTIME_POLICY_ID", "test-policy");
    activateKem("RECOVERY", "v1");
    for (const domain of ["control", "device"] as const) await provision({ domain, userId, prisma });
    const old = await provision({ domain: "ingress", userId, prisma });
    const { rootKey } = await unwrapHostedDomainRootForWeb({ userId, prisma, domain: "ingress" });
    try {
      activateSigner(initialEnv);
      const activeKeys = {
        "cloudflare-automation-secret": activateKem("CLOUDFLARE_AUTOMATION"),
        "tee-runtime-attested": activateKem("TEE_RUNTIME"), "recovery-offline": activateKem("RECOVERY"),
      };
      const initial = await status({ prisma });
      expect(initial.readiness).toEqual({ ...healthy, readableNonMlDsaAuthorityCount: 0, readableNonMlKemRecipientWrapCount: 0,
        activeStaleAutomationWrapCount: 1, decryptOnlyRuntimeLegacyWrapCount: 0, readyForHardCut: true });
      expect(initial.authority.alg).toBe("GCP-KMS-ML-DSA-65");
      expect(initial.authorityCounts).toEqual(["control", "device", "ingress"].map(domain => ({
        domain, alg: "GCP-KMS-ML-DSA-65", status: "active", count: 1,
      })));
      expect(initial.recipientWrapCounts).toContainEqual({ domain: "control", status: "active", recipient: "web-control-kms",
        kind: "gcp-kms", recipientKeyId: null, count: 1 });
      expect(initial.recipientWrapCounts).toContainEqual({ domain: "ingress", status: "active", recipient: "recovery-offline",
        kind: kemKind, recipientKeyId: "RECOVERY-v1", count: 1 });
      expect(JSON.stringify(initial)).not.toContain(userId);
      expect(JSON.stringify(initial)).not.toContain(old.rootKeyId);

      expect(await run({ operation: "resign-authority-batch", prisma })).toMatchObject({ resigned: 3, conflicts: 0 });
      expect(await run({ operation: "rotate-active-recipient-batch", prisma })).toMatchObject({ rotated: 1, conflicts: 0 });
      expect((await status({ prisma })).readiness).toMatchObject({
        readableNonMlDsaAuthorityCount: 0, activeStaleAutomationWrapCount: 0, readyForHardCut: true,
      });
      statements.length = 0;
      expect(await run({ operation: "rewrap-kms-readable-batch", prisma })).toMatchObject({ scanned: 3, rewrapped: 3, skipped: 0, conflicts: 0 });
      const locks = statements.filter(sql => /FOR KEY SHARE|pg_advisory_xact_lock|UPDATE hosted_user_crypto_envelope|INSERT INTO hosted_user_crypto_audit/u.test(sql));
      expect(locks).toHaveLength(12);
      for (let i = 0; i < locks.length; i += 4) {
        expect(locks.slice(i, i + 4)).toEqual(["FOR KEY SHARE", "pg_advisory_xact_lock", "UPDATE hosted_user_crypto_envelope",
          "INSERT INTO hosted_user_crypto_audit"].map(s => expect.stringContaining(s)));
      }

      const { rows: [stored] } = await pool.query("SELECT status, signed_envelope_json FROM hosted_user_crypto_envelope WHERE root_key_id = $1", [old.rootKeyId]);
      const updated = parseHostedDomainRootKeyEnvelope(stored.signed_envelope_json);
      expect(stored.status).toBe("decrypt_only");
      expect(new Date(updated.authoritySignature.signedAt).toISOString()).toBe(updated.authoritySignature.signedAt);
      expect(updated.authoritySignature.keyVersionName).toBe(initial.authority.keyVersionName);
      expect(updated).toMatchObject({ rootKeyId: old.rootKeyId, userId, generation: old.generation, createdAt: old.createdAt });
      expect(updated.wraps.find(w => w.kind === "gcp-kms")).toEqual(old.wraps.find(w => w.kind === "gcp-kms"));
      for (const wrap of updated.wraps) {
        if (wrap.kind === "gcp-kms") continue;
        expect(wrap.kind).toBe(kemKind);
        const opened = await unwrapHostedDomainRootKeyForRecipient({ privateJwk: activeKeys[wrap.recipient], wrap });
        try { expect(opened).toEqual(rootKey); } finally { opened.fill(0); }
      }
      const complete = await status({ prisma });
      expect(complete.readiness).toEqual({ ...healthy, readableNonMlDsaAuthorityCount: 0, readableNonMlKemRecipientWrapCount: 0,
        activeStaleAutomationWrapCount: 0, decryptOnlyRuntimeLegacyWrapCount: 0, readyForHardCut: true });
      expect(complete.recipientWrapCounts).toContainEqual({ domain: "ingress", status: "decrypt_only", recipient: "tee-runtime-attested",
        kind: kemKind, recipientKeyId: "TEE_RUNTIME-v2", count: 1 });
      expect(await rewrap({ prisma })).toMatchObject({ scanned: 3, skipped: 3, rewrapped: 0, conflicts: 0 });
      vi.stubEnv("HOSTED_CRYPTO_ENV", "other-test-env");
      await expect(rewrap({ prisma })).rejects.toThrow(/AAD mismatch|context mismatch/u);
    } finally { rootKey.fill(0); }
  });
});

postgres("concurrent status and signed-envelope changes each lose the CAS without auditing or retaining plaintext", async () => {
  await withFixture(async ({ prisma, pool, statements }) => {
    const old = await provision({ domain: "ingress", userId, prisma });
    await pool.query("UPDATE hosted_user_crypto_envelope SET status = 'decrypt_only'");
    activateKem("CLOUDFLARE_AUTOMATION");
    const config = cryptoEnv.getHostedWebCryptoConfig();
    vi.spyOn(cryptoEnv, "getHostedWebCryptoConfig").mockReturnValue(config);
    const decrypt = config.gcpKms.decrypt.bind(config.gcpKms);
    const changes = [
      "UPDATE hosted_user_crypto_envelope SET status = 'active'",
      "UPDATE hosted_user_crypto_envelope SET signed_envelope_json = jsonb_set(signed_envelope_json, '{authoritySignature,signedAt}', to_jsonb('2026-01-02'::text))",
    ];
    const plaintexts: Uint8Array[] = [];
    vi.spyOn(config.gcpKms, "decrypt").mockImplementation(async input => {
      const result = await decrypt(input);
      plaintexts.push(result.plaintext);
      // The pool has one connection. This independent writer must be able to
      // commit after the page scan and before the rewrap transaction starts.
      expect(statements.some(sql => sql === "BEGIN")).toBe(false);
      await pool.query(changes.shift()!);
      return result;
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await pool.query("UPDATE hosted_user_crypto_envelope SET status = 'decrypt_only'");
      statements.length = 0;
      expect(await rewrap({ prisma, limit: 1 })).toMatchObject({ scanned: 1, rewrapped: 0, skipped: 0, conflicts: 1 });
      expect(plaintexts.at(-1)).toEqual(new Uint8Array(32));
    }
    const { rows: [audit] } = await pool.query("SELECT count(*)::int AS n FROM hosted_user_crypto_audit WHERE action = 'rewrap'");
    expect(audit.n).toBe(0);
    const { rows: [stored] } = await pool.query("SELECT signed_envelope_json FROM hosted_user_crypto_envelope");
    expect(stored.signed_envelope_json.wraps).toEqual(old.wraps);
  });
});

postgres("current automation still picks up optional key and TEE policy changes without rotating", async () => {
  await withFixture(async ({ prisma, pool }) => {
    activateKem("CLOUDFLARE_AUTOMATION");
    const original = await provision({ domain: "ingress", userId, prisma });
    await pool.query("UPDATE hosted_user_crypto_envelope SET status = 'decrypt_only'");
    expect(await rewrap({ prisma })).toMatchObject({ skipped: 1 });

    // Keep the verified KMS binding intact. A signed recipient from another
    // environment still needs replacement even with the current kind and ID.
    const body = getHostedDomainRootEnvelopeBody(original);
    body.wraps = body.wraps.map(wrap => wrap.kind === "gcp-kms" ? wrap : {
      ...wrap, encryptionContext: { ...wrap.encryptionContext, env: "previous-test-env" },
    });
    const config = cryptoEnv.getHostedWebCryptoConfig();
    const signature = await config.gcpKms.asymmetricSign({
      keyVersionName: config.authoritySignKeyVersionName, message: buildHostedDomainRootEnvelopeSigningPayload(body), mode: "raw-data",
    });
    await pool.query("UPDATE hosted_user_crypto_envelope SET signed_envelope_json = $1::jsonb", [{
      ...body, authoritySignature: { ...original.authoritySignature, ...signature },
    }]);
    expect(await rewrap({ prisma })).toMatchObject({ rewrapped: 1 });
    expect(await rewrap({ prisma })).toMatchObject({ skipped: 1 });

    activateKem("RECOVERY");
    activateKem("TEE_RUNTIME");
    vi.stubEnv("HOSTED_CRYPTO_TEE_RUNTIME_POLICY_ID", "policy-a");
    expect(await rewrap({ prisma })).toMatchObject({ rewrapped: 1 });
    vi.stubEnv("HOSTED_CRYPTO_RECOVERY_KEY_ID", "next-recovery");
    vi.stubEnv("HOSTED_CRYPTO_TEE_RUNTIME_POLICY_ID", "policy-b");
    const changed = await rewrap({ prisma, limit: 1 });
    expect(changed).toMatchObject({ scanned: 1, rewrapped: 1 });
    expect(await rewrap({ prisma, afterId: changed.nextAfterId! })).toEqual({
      scanned: 0, rewrapped: 0, skipped: 0, conflicts: 0, nextAfterId: null,
    });
    const { rows: [row] } = await pool.query("SELECT signed_envelope_json FROM hosted_user_crypto_envelope");
    expect(row.signed_envelope_json).toMatchObject({
      rootKeyId: original.rootKeyId, generation: original.generation, wraps: expect.arrayContaining([
        expect.objectContaining({ recipient: "tee-runtime-attested", teePolicyId: "policy-b", kind: kemKind }),
        expect.objectContaining({ recipient: "recovery-offline", recipientKeyId: "next-recovery", kind: kemKind }),
      ]),
    });
    expect(await rewrap({ prisma })).toMatchObject({ skipped: 1 });
  });
});

postgres("rejects an untrusted prior or replacement signature before committing, wiping a failed rewrap", async () => {
  await withFixture(async ({ prisma, pool, initialEnv, statements }) => {
    const old = await provision({ domain: "ingress", userId, prisma });
    await pool.query("UPDATE hosted_user_crypto_envelope SET status = 'decrypt_only'");
    expect(await rewrap({ prisma })).toMatchObject({ skipped: 1, rewrapped: 0 });
    activateKem("CLOUDFLARE_AUTOMATION");
    const config = cryptoEnv.getHostedWebCryptoConfig();
    vi.spyOn(cryptoEnv, "getHostedWebCryptoConfig").mockReturnValue(config);
    const decrypt = vi.spyOn(config.gcpKms, "decrypt");
    const sign = vi.spyOn(config.gcpKms, "asymmetricSign").mockResolvedValue({
      keyVersionName: initialEnv.HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION,
      signature: Buffer.alloc(64).toString("base64"),
    });
    await pool.query("UPDATE hosted_user_crypto_envelope SET signed_envelope_json = jsonb_set(signed_envelope_json, '{generation}', '8')");
    statements.length = 0;
    await expect(rewrap({ prisma })).rejects.toThrow(/signature verification/u);
    expect(decrypt).not.toHaveBeenCalled();
    await pool.query("UPDATE hosted_user_crypto_envelope SET signed_envelope_json = $1::jsonb", [old]);
    await expect(rewrap({ prisma })).rejects.toThrow(/signature verification/u);
    expect(sign).toHaveBeenCalledOnce();
    expect((await decrypt.mock.results[0].value).plaintext).toEqual(new Uint8Array(32));
    expect(statements.some(sql => /FOR KEY SHARE|pg_advisory_xact_lock|UPDATE hosted_user_crypto_envelope/u.test(sql))).toBe(false);
  });
});

postgres("readiness counts missing automation and legacy runtime rows once, excluding retired roots from blockers", async () => {
  await withFixture(async ({ prisma, pool }) => {
    const old = await provision({ domain: "runtime", userId, prisma });
    await pool.query("UPDATE hosted_user_crypto_envelope SET status = 'decrypt_only'");
    await provision({ domain: "runtime", userId, prisma });
    // Model pre-cutover rows on the temporary table. Strict writers reject this metadata.
    await pool.query("ALTER TABLE pg_temp.hosted_user_crypto_envelope DROP CONSTRAINT IF EXISTS hosted_user_crypto_envelope_readable_authority_alg");
    await pool.query("UPDATE hosted_user_crypto_envelope SET signed_envelope_json = jsonb_set(signed_envelope_json, '{authoritySignature,alg}', to_jsonb($1::text))",
      ["GCP-KMS-EC-P256-SHA256"]);
    const wraps = [{ recipient: "recovery-offline", kind: "p256-ecdh-aesgcm" }, { recipient: "tee-runtime-attested", kind: null }];
    await pool.query("UPDATE hosted_user_crypto_envelope SET signed_envelope_json = jsonb_set(signed_envelope_json, '{wraps}', $1::jsonb)", [JSON.stringify(wraps)]);
    expect((await status({ prisma })).readiness).toMatchObject({
      readableNonMlDsaAuthorityCount: 2, readableNonMlKemRecipientWrapCount: 4, activeStaleAutomationWrapCount: 1,
      decryptOnlyRuntimeLegacyWrapCount: 1, readyForHardCut: false,
    });
    await pool.query("UPDATE hosted_user_crypto_envelope SET status = 'retired' WHERE root_key_id = $1", [old.rootKeyId]);
    const report = await status({ prisma });
    expect(report.readiness).toMatchObject({ readableNonMlDsaAuthorityCount: 1, readableNonMlKemRecipientWrapCount: 2, decryptOnlyRuntimeLegacyWrapCount: 0 });
    expect(report.recipientWrapCounts).toContainEqual({ domain: "runtime", status: "retired", recipient: "tee-runtime-attested", kind: null, recipientKeyId: null, count: 1 });
    expect(await rewrap({ prisma })).toEqual({ scanned: 0, rewrapped: 0, skipped: 0, conflicts: 0, nextAfterId: null });
  });
});

postgres("rewrap migrates both readable control/device generations and only historical ingress", async () => {
  await withFixture(async ({ prisma, pool }) => {
    activateKem("RECOVERY", "v1");
    for (const domain of ["control", "device", "ingress", "runtime"] as const) await provision({ domain, userId, prisma });
    await pool.query("UPDATE hosted_user_crypto_envelope SET status = 'decrypt_only'");
    for (const domain of ["control", "device", "ingress", "runtime"] as const) await provision({ domain, userId, prisma });
    activateKem("CLOUDFLARE_AUTOMATION");
    activateKem("RECOVERY");

    const rows = async () => (await pool.query(`SELECT domain, status, signed_envelope_json AS envelope
      FROM hosted_user_crypto_envelope ORDER BY domain, status`)).rows;
    const before = await rows();
    expect(await rewrap({ prisma })).toMatchObject({ scanned: 5, rewrapped: 5, skipped: 0, conflicts: 0 });
    const after = await rows();
    expect(after).toHaveLength(before.length);
    after.forEach(({ domain, status, envelope }, i) => {
      if (domain === "runtime" || (domain === "ingress" && status === "active")) {
        expect(envelope).toEqual(before[i].envelope);
      } else {
        expect(envelope).toMatchObject({ rootKeyId: before[i].envelope.rootKeyId, generation: before[i].envelope.generation,
          wraps: expect.arrayContaining([expect.objectContaining({ recipient: "recovery-offline", kind: kemKind })]) });
      }
    });
  });
});

postgres("current automation with stale optional keys rotates to fresh ML-KEM root material", async () => {
  await withFixture(async ({ prisma, pool }) => {
    const automation = activateKem("CLOUDFLARE_AUTOMATION");
    activateKem("TEE_RUNTIME", "v1");
    vi.stubEnv("HOSTED_CRYPTO_TEE_RUNTIME_POLICY_ID", "test-policy");
    activateKem("RECOVERY", "v1");
    const prior = await provision({ domain: "runtime", userId, prisma });
    const rotate = () => run({ operation: "rotate-active-recipient-batch", prisma });
    expect(await rotate()).toMatchObject({ rotated: 0 });
    const tee = activateKem("TEE_RUNTIME");
    const recovery = activateKem("RECOVERY");

    expect(await rotate()).toMatchObject({ rotated: 1, conflicts: 0 });
    expect(await rotate()).toMatchObject({ rotated: 0, conflicts: 0 });
    const { rows: [current, old] } = await pool.query("SELECT status, signed_envelope_json FROM hosted_user_crypto_envelope ORDER BY status");
    expect(old).toMatchObject({ status: "decrypt_only", signed_envelope_json: prior });
    const fresh = parseHostedDomainRootKeyEnvelope(current.signed_envelope_json);
    expect(fresh.generation).toBe(prior.generation + 1);
    expect(fresh.rootKeyId).not.toBe(prior.rootKeyId);
    const oldWrap = prior.wraps.find(w => w.recipient === "cloudflare-automation-secret");
    if (oldWrap?.kind !== kemKind) throw new Error("Expected current automation wrap");
    const oldBytes = await unwrapHostedDomainRootKeyForRecipient({ privateJwk: automation, wrap: oldWrap });
    const keys = { "cloudflare-automation-secret": automation, "tee-runtime-attested": tee, "recovery-offline": recovery };
    try {
      expect(fresh.wraps).toHaveLength(3);
      for (const wrap of fresh.wraps) {
        if (wrap.kind !== kemKind) throw new Error("Expected ML-KEM wrap");
        const bytes = await unwrapHostedDomainRootKeyForRecipient({ privateJwk: keys[wrap.recipient], wrap });
        try {
          expect(bytes).toHaveLength(32);
          expect(bytes).not.toEqual(oldBytes);
        } finally { bytes.fill(0); }
      }
    } finally { oldBytes.fill(0); }

    vi.stubEnv("HOSTED_CRYPTO_TEE_RUNTIME_POLICY_ID", "next-policy");
    expect(await rotate()).toMatchObject({ rotated: 1 });
    vi.stubEnv("HOSTED_CRYPTO_RECOVERY_KEY_ID", "next-recovery");
    expect(await rotate()).toMatchObject({ rotated: 1 });
  });
});

postgres("an empty database requires a PQ signer and every configured recipient to be PQ", async () => {
  await withFixture(async ({ prisma, initialEnv }) => {
    const ecKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey;
    vi.stubEnv("HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_PUBLIC_KEY_PEM", ecKey.export({ format: "pem", type: "spki" }).toString());
    await expect(status({ prisma })).rejects.toThrow(/ML-DSA-65/u);
    vi.stubEnv("HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_PUBLIC_KEY_PEM", initialEnv.HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_PUBLIC_KEY_PEM);
    vi.stubEnv("HOSTED_CRYPTO_TEE_RUNTIME_POLICY_ID", "test-policy");
    for (const slot of ["TEE_RUNTIME", "CLOUDFLARE_AUTOMATION", "RECOVERY"] as const) {
      vi.stubEnv(`HOSTED_CRYPTO_${slot}_KEY_ID`, `${slot}-invalid`);
      vi.stubEnv(`HOSTED_CRYPTO_${slot}_PUBLIC_JWK`, JSON.stringify(ecKey.export({ format: "jwk" })));
      await expect(status({ prisma })).rejects.toThrow(/ML-KEM-768/u);
      await expect(run({ operation: "rotate-active-recipient-batch", prisma })).rejects.toThrow(/ML-KEM-768/u);
      activateKem(slot);
      expect((await status({ prisma })).readiness).toMatchObject({ ...healthy, readyForHardCut: true });
    }
  });
});

postgres("PQ recovery alone cannot satisfy a domain's required KMS or automation wrap", async () => {
  await withFixture(async ({ prisma, pool }) => {
    activateKem("RECOVERY");
    for (const domain of ["runtime", "ingress", "control", "device"] as const) {
      const row = await provision({ domain, userId, prisma });
      const wraps = row.wraps.filter(w => w.recipient === "recovery-offline");
      await pool.query("UPDATE hosted_user_crypto_envelope SET signed_envelope_json = $1 WHERE root_key_id = $2",
        [{ ...row, wraps }, row.rootKeyId]);
      expect((await status({ prisma })).readiness).toMatchObject({ ...healthy, readableMissingRequiredWrapCount: 1,
        readableNonMlKemRecipientWrapCount: 0, readableNonMlDsaAuthorityCount: 0, readyForHardCut: false });
      await pool.query("UPDATE hosted_user_crypto_envelope SET status = 'retired' WHERE root_key_id = $1", [row.rootKeyId]);
    }
  });
});

postgres("malformed readable wraps block cutover and retired malformed wraps remain reportable by GET", async () => {
  await withFixture(async ({ prisma, pool }) => {
    const row = await provision({ domain: "runtime", userId, prisma });
    // Model pre-constraint rows only in this connection's temporary fixture.
    await pool.query("ALTER TABLE pg_temp.hosted_user_crypto_envelope DROP CONSTRAINT hosted_user_crypto_envelope_wraps_array_nonempty");
    for (const wraps of [undefined, {}, null, [], [null], [...row.wraps, { kind: kemKind }], [...row.wraps, { recipient: "recovery-offline" }]]) {
      await pool.query("UPDATE hosted_user_crypto_envelope SET signed_envelope_json = $1", [{ ...row, wraps }]);
      expect((await status({ prisma })).readiness).toMatchObject({ activeConfigReady: true, readableMalformedEnvelopeCount: 1, readyForHardCut: false });
    }
    const wraps = [{ kind: kemKind }, { kind: kemKind, recipient: {} }];
    await pool.query("UPDATE hosted_user_crypto_envelope SET status = 'retired', signed_envelope_json = $1", [{ ...row, wraps }]);
    await provision({ domain: "runtime", userId, prisma });
    vi.spyOn(db, "getPrisma").mockReturnValue(prisma);
    vi.stubEnv("HOSTED_OPS_MEMBER_IDS", userId);
    const response = await GET(new Request("https://www.withmurph.ai/api/ops/hosted-crypto-migration"));
    expect(response.status).toBe(200);
    const report = await response.json();
    expect(report.readiness).toMatchObject({ ...healthy, readyForHardCut: true });
    expect(report.recipientWrapCounts).toContainEqual({ domain: "runtime", status: "retired", recipient: "unknown",
      kind: kemKind, recipientKeyId: null, count: 2 });
  });
});

postgres("runtime migration verifies the receipt before KMS, fences concurrent writes, and audits one replacement", async () => {
  await withFixture(async ({ prisma, pool, legacy, statements }) => {
    const sourceKey = await generateHostedUserRecipientKeyPair();
    vi.stubEnv("HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_JWK", JSON.stringify(sourceKey.publicKeyJwk));
    const source = await provision({ domain: "runtime", prisma, userId });
    const oldWrap = source.wraps[0];
    assert.ok(oldWrap?.kind === "p256-ecdh-aesgcm");
    await pool.query("UPDATE hosted_user_crypto_envelope SET status = 'decrypt_only'");
    const migrate = () => run({ operation: "rewrap-decrypt-only-runtime-batch", limit: 1, prisma });

    statements.length = 0;
    await expect(migrate()).rejects.toThrow(/ML-DSA/u);
    activateSigner(legacy);
    await expect(migrate()).rejects.toThrow(/ML-KEM/u);
    const target = parseHostedRecipientPrivateJwk(activateKem("CLOUDFLARE_AUTOMATION"));
    vi.stubEnv("HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_JWK", JSON.stringify({
      ...hostedRecipientPublicMaterial(target), ext: true, key_ops: ["encapsulateBits"],
    }));
    configureClassical("RECOVERY", legacy);
    await expect(migrate()).rejects.toThrow(/sole/u);
    expect(statements).toEqual([]);
    vi.stubEnv("HOSTED_CRYPTO_RECOVERY_KEY_ID", undefined);
    vi.stubEnv("HOSTED_CRYPTO_RECOVERY_PUBLIC_JWK", undefined);
    expect(await migrate()).toMatchObject({ scanned: 1, skipped: 1, rewrapped: 0 });
    await run({ operation: "resign-authority-batch", prisma });

    const { rows: [snapshot] } = await pool.query("SELECT id, signed_envelope_json FROM hosted_user_crypto_envelope");
    const config = cryptoEnv.getHostedWebCryptoConfig();
    vi.spyOn(cryptoEnv, "getHostedWebCryptoConfig").mockReturnValue(config);
    const kmsSign = vi.spyOn(config.gcpKms, "asymmetricSign");
    const callback = generateKeyPairSync("ml-dsa-65");
    vi.stubEnv("HOSTED_WEB_CALLBACK_SIGNING_KEY_ID", "web-current");
    vi.stubEnv("HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_JWK", JSON.stringify(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "jwk" })));
    vi.stubEnv("HOSTED_WEB_CALLBACK_SIGNING_PUBLIC_KEYRING_JSON", JSON.stringify({ worker: callback.publicKey.export({ format: "jwk" }) }));

    const rootKey = await unwrapHostedDomainRootKeyForRecipient({ privateJwk: sourceKey.privateKeyJwk, wrap: oldWrap });
    const wrap = await wrapHostedDomainRootKeyForRecipient({
      rootKey, recipientPublicJwk: config.cloudflareAutomationPublicJwk, recipient: "cloudflare-automation-secret",
      encryptionContext: oldWrap.encryptionContext, recipientKeyId: config.cloudflareAutomationRecipientKeyId,
    });
    let scenario = "valid";
    const nonces = new Set<string>();
    const workerFetch = vi.fn<typeof fetch>(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe(RUNTIME_ROOT_REWRAP_PATH);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-token");
      const { capability, envelope } = parseRuntimeRootRewrapRequest(JSON.parse(String(init?.body)));
      expect(envelope).toEqual(snapshot.signed_envelope_json);
      expect(capability.targetPublicKeySha256).toBe(hostedCryptoSha256(hostedRecipientPublicMaterial(target)));
      expect(capability.nonce).toMatch(/^[a-f0-9]{64}$/u);
      expect(nonces.has(capability.nonce)).toBe(false);
      nonces.add(capability.nonce);
      expect(statements).not.toContain("BEGIN");
      const signedWrap = scenario === "wrong target" ? { ...wrap, recipientKeyId: "unbound-key" }
        : scenario === "wrong context" ? { ...wrap, encryptionContext: { ...wrap.encryptionContext, env: "unbound-env" } } : wrap;
      const signedCapability = scenario === "wrong nonce" ? { ...capability, nonce: "0".repeat(64) } : capability;
      const signedPayload = runtimeRootRewrapReceiptPayload(signedCapability, signedWrap);
      const signature = sign(null, Buffer.from(signedPayload), callback.privateKey);
      if (scenario === "bad receipt") signature[0] ^= 1;
      if (scenario === "status conflict") await pool.query("UPDATE hosted_user_crypto_envelope SET status = 'retired'");
      if (scenario === "generation precision conflict") await pool.query(
        "UPDATE hosted_user_crypto_envelope SET signed_envelope_json = jsonb_set(signed_envelope_json, '{generation}', to_jsonb((signed_envelope_json->>'generation')::numeric(20,2)))",
      );
      if (scenario === "envelope conflict") await pool.query(
        "UPDATE hosted_user_crypto_envelope SET signed_envelope_json = jsonb_set(signed_envelope_json, '{authoritySignature,signedAt}', '\"changed\"')",
      );
      return Response.json({
        schema: RUNTIME_ROOT_REWRAP_SCHEMA,
        wrap: scenario === "bad wrap" ? { ...wrap, iv: Buffer.alloc(12, 9).toString("base64") } : signedWrap,
        receipt: { alg: "ML-DSA-65", signingKeyId: "worker", signature: signature.toString("base64url") },
      });
    });
    vi.spyOn(control, "readHostedExecutionControlClientIfConfigured").mockReturnValue(createCloudflareHostedControlClient({
      baseUrl: "https://worker.invalid", getBearerToken: async () => "fixture-token", fetchImpl: workerFetch,
    }));
    try {
      for (scenario of ["bad receipt", "bad wrap", "wrong nonce", "wrong target", "wrong context"]) {
        statements.length = 0;
        await expect(migrate()).rejects.toThrow(/receipt|target|context/u);
        expect(kmsSign).not.toHaveBeenCalled();
        expect(statements).not.toContain("BEGIN");
      }
      for (scenario of ["status conflict", "envelope conflict", "generation precision conflict"]) {
        statements.length = 0;
        expect(await migrate()).toMatchObject({ scanned: 1, skipped: 0, rewrapped: 0, conflicts: 1 });
        await pool.query("UPDATE hosted_user_crypto_envelope SET status='decrypt_only', signed_envelope_json=$1", [snapshot.signed_envelope_json]);
      }
      scenario = "valid";
      kmsSign.mockResolvedValueOnce({ signature: "invalid", keyVersionName: config.authoritySignKeyVersionName });
      statements.length = 0;
      await expect(migrate()).rejects.toThrow(/signature/u);
      expect(statements).not.toContain("BEGIN");
      statements.length = 0;
      expect(await migrate()).toMatchObject({ scanned: 1, skipped: 0, rewrapped: 1, conflicts: 0, nextAfterId: snapshot.id });
      const memberLock = statements.findIndex(sql => sql.includes("FOR KEY SHARE"));
      expect(memberLock).toBeGreaterThan(-1);
      expect(statements.findIndex(sql => sql.includes("pg_advisory_xact_lock"))).toBeGreaterThan(memberLock);
      const { rows: [stored] } = await pool.query("SELECT status, signed_envelope_json FROM hosted_user_crypto_envelope");
      expect(stored.status).toBe("decrypt_only");
      const replacement = parseHostedDomainRootKeyEnvelope(stored.signed_envelope_json);
      expect(replacement).toMatchObject({ userId, rootKeyId: source.rootKeyId, generation: source.generation, createdAt: source.createdAt, wraps: [wrap] });
      expect(await unwrapHostedDomainRootKeyForRecipient({ privateJwk: target, wrap })).toEqual(rootKey);
      const { rows } = await pool.query("SELECT reason, recipient_kinds_json FROM hosted_user_crypto_audit WHERE action='rewrap'");
      expect(rows).toEqual([{ reason: "Decrypt-only runtime recipient migration", recipient_kinds_json: ["cloudflare-automation-secret"] }]);
      workerFetch.mockClear();
      expect(await migrate()).toMatchObject({ scanned: 1, skipped: 1, conflicts: 0, rewrapped: 0 });
      expect(await run({ operation: "rewrap-decrypt-only-runtime-batch", afterId: snapshot.id, prisma })).toMatchObject({ scanned: 0, nextAfterId: null });
      expect(workerFetch).not.toHaveBeenCalled();
    } finally { rootKey.fill(0); }
  });
});

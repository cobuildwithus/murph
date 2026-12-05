import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import pg from "pg";
import { expect, test, vi } from "vitest";

import { provisionActiveHostedDomainRootEnvelopeForUserOnly, resignHostedDomainRootEnvelopesBatch, rotateHostedDomainRootsToActiveRecipientBatch } from "../src/lib/hosted-crypto/domain-root-store";
import { localCryptoEnv } from "./support/local-crypto-env";

const postgresTest = test.skipIf(process.env.MURPH_TEST_POSTGRES_CONCURRENCY !== "1");

function testDatabaseUrl() {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !/^\/murph_test(?:_\w+)?$/u.test(url.pathname)) {
    throw new Error("Domain-root migration proof requires a local test database.");
  }
  return url.href;
}

postgresTest(
  "domain-root authority CHECK requires ML-DSA-65 for readable rows and preserves retired signatures",
  async () => {
    const client = new pg.Client({ connectionString: testDatabaseUrl() });
    await client.connect();
    try {
      await client.query(`CREATE TEMP TABLE hosted_user_crypto_envelope (
        status text NOT NULL, signed_envelope_json jsonb NOT NULL,
        CONSTRAINT hosted_user_crypto_envelope_authority_signature_shape CHECK (true)
      )`);
      await client.query(await readFile(new URL(
        "../prisma/migrations/20261203220000_hosted_domain_root_authority_ml_dsa_65/migration.sql", import.meta.url,
      ), "utf8"));
      const insert = (status: string, alg?: string | null) => client.query(
        "INSERT INTO hosted_user_crypto_envelope (status, signed_envelope_json) VALUES ($1, $2::jsonb)",
        [status, { authoritySignature: { alg, keyVersionName: "test-version", signature: "test-signature", signedAt: "2026-01-01" } }],
      );
      await insert("retired", "GCP-KMS-EC-P256-SHA256");
      const migration = await readFile(new URL(
        "../prisma/migrations/20261204000000_hosted_domain_root_authority_ml_dsa_65_only/migration.sql", import.meta.url,
      ), "utf8");
      // Simulate a validation failure after the metadata transaction has committed.
      await insert("active", "GCP-KMS-EC-P256-SHA256");
      await expect(client.query(migration)).rejects.toMatchObject({ code: "23514" });
      await client.query("ROLLBACK");
      for (const status of ["active", "decrypt_only"]) {
        await expect(insert(status, "GCP-KMS-EC-P256-SHA256")).rejects.toMatchObject({ code: "23514" });
      }
      await client.query(`UPDATE hosted_user_crypto_envelope SET signed_envelope_json =
        jsonb_set(signed_envelope_json, '{authoritySignature,alg}', '"GCP-KMS-ML-DSA-65"') WHERE status = 'active'`);
      await client.query(migration);
      await insert("retired", "GCP-KMS-EC-P256-SHA256");
      for (const status of ["active", "decrypt_only"]) {
        await insert(status, "GCP-KMS-ML-DSA-65");
        for (const alg of ["GCP-KMS-EC-P256-SHA256", undefined, null]) {
          await expect(insert(status, alg)).rejects.toMatchObject({ code: "23514" });
        }
      }
    } finally {
      await client.end();
    }
  },
);

postgresTest("backfill advances past current rows and excludes retired and disabled signers", async () => {
  const pool = new pg.Pool({ connectionString: testDatabaseUrl(), max: 1 });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const env = localCryptoEnv();
  try {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    await pool.query(`CREATE TEMP TABLE hosted_user_crypto_envelope (
      id text PRIMARY KEY, user_id text, domain text, root_key_id text, status text,
      updated_at timestamp DEFAULT CURRENT_TIMESTAMP, signed_envelope_json jsonb
    )`);
    await pool.query(`INSERT INTO hosted_user_crypto_envelope (id, status, signed_envelope_json)
      SELECT id, status, jsonb_build_object('authoritySignature', jsonb_build_object(
        'alg', 'GCP-KMS-ML-DSA-65', 'keyVersionName', version))
      FROM (VALUES ('01', 'disabled', 'obsolete'), ('02', 'active', $1::text),
                   ('03', 'retired', 'obsolete'), ('04', 'decrypt_only', $1)) AS roots(id, status, version)`,
      [env.HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION]);
    const page = (afterId?: string) => resignHostedDomainRootEnvelopesBatch({ afterId, limit: 1, prisma });
    await expect(page()).resolves.toEqual({ nextCursor: "02", conflicts: 0, resigned: 0 });
    await expect(page("02")).resolves.toEqual({ nextCursor: "04", conflicts: 0, resigned: 0 });
    await expect(page("04")).resolves.toEqual({ nextCursor: null, conflicts: 0, resigned: 0 });
  } finally {
    vi.unstubAllEnvs();
    await prisma.$disconnect();
    await pool.end();
  }
});

// The unit-test setup uses port 1 when no database was supplied.
test.skipIf(new URL(process.env.DATABASE_URL!).port === "1")(
  "rotation takes the member FK lock before the ingress advisory lock and successor insert",
  async () => {
    const pool = new pg.Pool({ connectionString: testDatabaseUrl(), max: 1 });
    const prisma = new PrismaClient({ adapter: new PrismaPg(pool), log: [{ emit: "event", level: "query" }] });
    const statements: string[] = [];
    prisma.$on("query", event => statements.push(event.query));
    try {
      // Keep the batch scan and all writes on one connection's temporary tables.
      await pool.query(`CREATE TEMP TABLE hosted_member (id text PRIMARY KEY);
        CREATE TEMP TABLE hosted_user_crypto_envelope (LIKE public.hosted_user_crypto_envelope INCLUDING ALL);
        CREATE TEMP TABLE hosted_user_crypto_audit (LIKE public.hosted_user_crypto_audit INCLUDING ALL);
        ALTER TABLE hosted_user_crypto_envelope ADD FOREIGN KEY (user_id) REFERENCES hosted_member(id);
        INSERT INTO hosted_member VALUES ('rotation-fixture')`);
      for (const [name, value] of Object.entries(localCryptoEnv())) vi.stubEnv(name, value);
      await provisionActiveHostedDomainRootEnvelopeForUserOnly({ domain: "ingress", userId: "rotation-fixture", prisma });
      const publicJwk = generateKeyPairSync("ml-kem-768").publicKey.export({ format: "jwk" });
      vi.stubEnv("HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_PUBLIC_JWK", JSON.stringify(publicJwk));
      vi.stubEnv("HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID", "automation-kem");
      statements.length = 0;
      await expect(rotateHostedDomainRootsToActiveRecipientBatch({ prisma, limit: 1 })).resolves.toMatchObject({ rotated: 1, conflicts: 0 });
      const memberLock = statements.findIndex(sql => sql.includes("FOR KEY SHARE"));
      const advisoryLock = statements.findIndex(sql => sql.includes("pg_advisory_xact_lock"));
      const insert = statements.findIndex(sql => sql.includes("INSERT INTO hosted_user_crypto_envelope"));
      expect(memberLock).toBeGreaterThanOrEqual(0);
      expect(advisoryLock).toBeGreaterThan(memberLock);
      expect(insert).toBeGreaterThan(advisoryLock);
    } finally {
      vi.unstubAllEnvs();
      await prisma.$disconnect();
      await pool.end();
    }
  },
);

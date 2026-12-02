import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import pg from "pg";
import { describe, expect, it } from "vitest";
import {
  deleteStaleCmsDoctors,
  isCmsSnapshotUnchanged,
  upsertCmsDoctorBatch,
  type CmsDoctorSqlExecutor,
} from "../scripts/import-cms-clinical-doctors";

const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (enabled) {
  const url = new URL(databaseUrl);
  if (!["postgres:", "postgresql:"].includes(url.protocol)
    || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || !/^\/murph_test(?:_[a-z0-9_]+)?$/u.test(url.pathname)
    || url.search || url.hash) {
    throw new Error("Clinical doctor migration proof requires a loopback murph_test database.");
  }
}

describe.skipIf(!enabled)("clinical doctor directory and office request migration (PostgreSQL)", () => {
  it("applies migration cleanly, enforces bounds/uniqueness/cascade, and serves prefix queries", async () => {
    const client = new pg.Client({ connectionString: databaseUrl });
    const schema = `"clinical_doctor_${randomUUID()}"`;
    await client.connect();
    try {
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET search_path TO ${schema}`);
      await client.query(`CREATE TABLE hosted_member (id TEXT PRIMARY KEY);`);
      await client.query(`INSERT INTO hosted_member VALUES ('mem_a'), ('mem_b');`);
      await client.query(await readFile(new URL(
        "../prisma/migrations/20261201120000_clinical_doctor_directory/migration.sql", import.meta.url,
      ), "utf8"));

      // Insert a valid doctor row and verify prefix search works
      await client.query(`
        INSERT INTO clinical_doctor_directory (
          id, npi, normalized_name, normalized_last_name, display_name, credentials,
          primary_specialty, practice_name, street, city, normalized_city, state,
          postal_code, latitude, longitude, portal_candidates, source_version, updated_at
        ) VALUES (
          'cms-1000000001-0', '1000000001', 'marin vale', 'vale', 'Dr. Marin Vale', 'MD',
          'Internal Medicine', 'Harborview Care', ARRAY['100 Beacon St'], 'Sampleton', 'sampleton', 'MA',
          '02108', 42.36, -71.06,
          '[{"providerDirectoryEntryId":"epic-sample","matchBasis":"cms_address","confidence":"high"}]'::jsonb,
          'cms-2026-12', NOW()
        );
      `);
      const prefixHits = await client.query(`
        SELECT id FROM clinical_doctor_directory WHERE normalized_name LIKE 'marin%'
      `);
      expect(prefixHits.rows).toEqual([{ id: "cms-1000000001-0" }]);

      // Enforce portal_candidates array bound (max 8)
      const nineCandidates = JSON.stringify(Array.from({ length: 9 }, (_, i) => ({
        providerDirectoryEntryId: `epic-${i}`, matchBasis: "cms_org_name", confidence: "medium",
      })));
      await expect(client.query(`
        INSERT INTO clinical_doctor_directory (
          id, npi, normalized_name, normalized_last_name, display_name, street,
          normalized_city, portal_candidates, source_version, updated_at
        ) VALUES ('bad', '1000000002', 'a b', 'b', 'A B', ARRAY[]::text[], '', $1::jsonb, 'v1', NOW())
      `, [nineCandidates])).rejects.toThrow(/clinical_doctor_candidates_bound/u);

      // Enforce lookup cache status enum
      await expect(client.query(`
        INSERT INTO clinical_doctor_lookup_cache (query_hash, status, result, expires_at, updated_at)
        VALUES ('h1', 'invalid_status', '{}'::jsonb, NOW() + INTERVAL '1 day', NOW())
      `)).rejects.toThrow(/status/u);

      // Enforce unique (member_id, office_key) and ON DELETE CASCADE on hosted_member
      await client.query(`
        INSERT INTO clinical_doctor_office_request (
          id, member_id, office_key, doctor_display_name, practice_name, match_source
        ) VALUES ('cor_1', 'mem_a', 'key_1', 'Dr. Marin Vale', 'Cedar Creek', 'cms');
      `);
      await expect(client.query(`
        INSERT INTO clinical_doctor_office_request (
          id, member_id, office_key, doctor_display_name, practice_name, match_source
        ) VALUES ('cor_2', 'mem_a', 'key_1', 'Dr. Marin Vale', 'Cedar Creek', 'cms');
      `)).rejects.toThrow(/unique|duplicate/iu);

      // Another member can request the same office
      await client.query(`
        INSERT INTO clinical_doctor_office_request (
          id, member_id, office_key, doctor_display_name, practice_name, match_source
        ) VALUES ('cor_3', 'mem_b', 'key_1', 'Dr. Marin Vale', 'Cedar Creek', 'cms');
      `);

      // Deleting mem_a cascades only mem_a's office request
      await client.query(`DELETE FROM hosted_member WHERE id = 'mem_a'`);
      const remaining = await client.query(`SELECT id, member_id FROM clinical_doctor_office_request`);
      expect(remaining.rows).toEqual([{ id: "cor_3", member_id: "mem_b" }]);

      // Exercise bulk jsonb_to_recordset upsert, unchanged check, and stale cleanup
      const executor: CmsDoctorSqlExecutor = {
        async $executeRaw(query) {
          const result = await client.query(query.text, [...query.values]);
          return result.rowCount ?? 0;
        },
        async $queryRaw<T>(query: { text: string; values: readonly unknown[] }) {
          const result = await client.query(query.text, [...query.values]);
          return result.rows as T;
        },
      };

      const v2 = "cms-v2-test";
      await upsertCmsDoctorBatch(executor, [
        {
          id: "cms-bulk-1", npi: "1000000010", normalizedName: "elara ma", normalizedLastName: "ma",
          displayName: "Dr. Elara Ma, MD", credentials: "MD", primarySpecialty: "Family Medicine",
          practiceName: "Cedar Birch Care", street: ['100 Main St, Ste "A"', "Floor 2"],
          city: "Sampleton", normalizedCity: "sampleton", state: "MA", postalCode: "02108",
          latitude: 42.36, longitude: -71.06,
          portalCandidates: [{ providerDirectoryEntryId: "epic-sample", matchBasis: "cms_address", confidence: "high" }],
          sourceVersion: v2,
        },
        {
          id: "cms-bulk-1", npi: "1000000010", normalizedName: "elara ma", normalizedLastName: "ma",
          displayName: "Dr. Elara Ma, MD", credentials: "MD", primarySpecialty: "Internal Medicine",
          practiceName: "Cedar Birch Care", street: ['100 Main St, Ste "A"', "Floor 2"],
          city: "Sampleton", normalizedCity: "sampleton", state: "MA", postalCode: "02108",
          latitude: 42.36, longitude: -71.06,
          portalCandidates: [{ providerDirectoryEntryId: "epic-sample", matchBasis: "cms_address", confidence: "high" }],
          sourceVersion: v2,
        },
        {
          id: "cms-bulk-2", npi: "1000000011", normalizedName: "rowan cole", normalizedLastName: "cole",
          displayName: "Dr. Rowan Cole, DO", credentials: "DO", primarySpecialty: null,
          practiceName: null, street: [], city: null, normalizedCity: "", state: "TX", postalCode: null,
          latitude: null, longitude: null, portalCandidates: [], sourceVersion: v2,
        },
      ]);

      // Old v1 row still exists -> snapshot is not yet unchanged
      expect(await isCmsSnapshotUnchanged(executor, v2, 2)).toEqual({ unchanged: false, existingCount: 2 });

      // Deleting stale rows removes cms-1000000001-0 ('cms-2026-12') while keeping v2 rows
      expect(await deleteStaleCmsDoctors(executor, v2)).toBe(1);
      expect(await isCmsSnapshotUnchanged(executor, v2, 2)).toEqual({ unchanged: true, existingCount: 2 });
      expect(await isCmsSnapshotUnchanged(executor, v2, 3)).toEqual({ unchanged: false, existingCount: 2 });

      const bulkRows = await client.query(`
        SELECT id, primary_specialty, street, portal_candidates
        FROM clinical_doctor_directory ORDER BY id
      `);
      expect(bulkRows.rows).toEqual([
        {
          id: "cms-bulk-1",
          primary_specialty: "Internal Medicine",
          street: ['100 Main St, Ste "A"', "Floor 2"],
          portal_candidates: [{ providerDirectoryEntryId: "epic-sample", matchBasis: "cms_address", confidence: "high" }],
        },
        {
          id: "cms-bulk-2",
          primary_specialty: null,
          street: [],
          portal_candidates: [],
        },
      ]);
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await client.end();
    }
  });
});

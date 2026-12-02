import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  createDoctorPortalMatcher,
  ensureDoctorDirectory,
  importCmsDoctors,
  insertCmsDoctorBatch,
  isCmsSnapshotUnchanged,
  prepareNextDoctorTable,
  publishNextDoctorTable,
  type CmsDoctorRow,
} from "../scripts/import-cms-clinical-doctors";
import { doctorDirectoryQuery, doctorNameCandidatesQuery, doctorRowsQuery, type DoctorDirectoryRow, type DoctorNameCandidate } from "../src/lib/clinical-records/doctor-directory";
import { syntheticEpic } from "./clinical-doctor-fixtures";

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

function doctor(id: string, name: string, lastName: string, sourceVersion: string, overrides: Partial<CmsDoctorRow> = {}): CmsDoctorRow {
  return {
    id, npi: "1000000010", normalizedName: name, normalizedLastName: lastName, displayName: `Dr. ${name}`,
    credentials: "MD", primarySpecialty: "Family Medicine", practiceName: "Cedar Birch Care",
    street: ['100 Main St, Ste "A"', "Floor 2"], city: "Sampleton", normalizedCity: "sampleton", state: "MA",
    postalCode: "02108", latitude: 42.36, longitude: -71.06,
    portalCandidates: [{ providerDirectoryEntryId: "epic-sample", matchBasis: "cms_address", confidence: "high" }],
    portalSystems: 1, sourceVersion, ...overrides,
  };
}

describe.skipIf(!enabled)("clinical doctor tables (PostgreSQL)", () => {
  it("keeps office requests and the lookup cache on the primary and drops the moved directory after drain", async () => {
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

      await expect(client.query(`
        INSERT INTO clinical_doctor_lookup_cache (query_hash, status, result, expires_at, updated_at)
        VALUES ('h1', 'invalid_status', '{}'::jsonb, NOW() + INTERVAL '1 day', NOW())
      `)).rejects.toThrow(/status/u);

      const officeRequest = (id: string, member: string) => client.query(`
        INSERT INTO clinical_doctor_office_request (id, member_id, office_key, doctor_display_name, practice_name, match_source)
        VALUES ($1, $2, 'key_1', 'Dr. Marin Vale', 'Cedar Creek', 'cms')
      `, [id, member]);
      await officeRequest("cor_1", "mem_a");
      await expect(officeRequest("cor_2", "mem_a")).rejects.toThrow(/unique|duplicate/iu);
      await officeRequest("cor_3", "mem_b");
      await client.query(`DELETE FROM hosted_member WHERE id = 'mem_a'`);
      expect((await client.query(`SELECT id, member_id FROM clinical_doctor_office_request`)).rows)
        .toEqual([{ id: "cor_3", member_id: "mem_b" }]);

      const contract = await readFile(new URL(
        "../prisma/contract-migrations/20261202040000_drop_clinical_doctor_directory_after_move/migration.sql", import.meta.url,
      ), "utf8");
      await client.query(contract);
      await client.query(contract);
      const tables = await client.query<{ name: string | null }>(`
        SELECT to_regclass('clinical_doctor_directory')::text AS name
        UNION ALL SELECT to_regclass('clinical_doctor_office_request')::text
        UNION ALL SELECT to_regclass('clinical_doctor_lookup_cache')::text
      `);
      expect(tables.rows.map(row => row.name)).toEqual([null, "clinical_doctor_office_request", "clinical_doctor_lookup_cache"]);
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await client.end();
    }
  });

  it("swaps whole snapshots in, keeps retries idempotent, and serves exact names past a full prefix window", async () => {
    const schemaName = `doctor_directory_${randomUUID().replaceAll("-", "")}`;
    const db = new pg.Pool({ connectionString: databaseUrl, max: 1, options: `-c search_path=${schemaName}` });
    await db.query(`CREATE SCHEMA ${schemaName}`);
    try {
      await ensureDoctorDirectory(db);
      await ensureDoctorDirectory(db);
      expect(await isCmsSnapshotUnchanged(db, "v1", 1)).toEqual({ unchanged: false, existingCount: 0 });

      await prepareNextDoctorTable(db);
      const brians = Array.from({ length: 120 }, (_, i) => doctor(`cms-brian-${String(i).padStart(3, "0")}`, "brian vale", "vale", "v1"));
      expect(await insertCmsDoctorBatch(db, brians)).toBe(120);
      const ian = doctor("cms-ian", "ian vale", "vale", "v1", { primarySpecialty: "Internal Medicine" });
      // A retried batch whose first attempt committed, and a repeated id, insert nothing new.
      expect(await insertCmsDoctorBatch(db, [ian, { ...ian, primarySpecialty: "Cardiology" }])).toBe(1);
      expect(await insertCmsDoctorBatch(db, [ian])).toBe(0);
      const tooMany = Array.from({ length: 9 }, (_, i) => ({ providerDirectoryEntryId: `epic-${i}`, matchBasis: "cms_org_name", confidence: "medium" }));
      await expect(insertCmsDoctorBatch(db, [doctor("cms-bad", "a b", "b", "v1", { portalCandidates: tooMany as CmsDoctorRow["portalCandidates"] })]))
        .rejects.toThrow(/clinical_doctor_candidates_bound/u);
      // Nothing is live until the snapshot is published.
      expect(await isCmsSnapshotUnchanged(db, "v1", 1)).toEqual({ unchanged: false, existingCount: 0 });
      await publishNextDoctorTable(db);
      expect(await isCmsSnapshotUnchanged(db, "v1", 121)).toEqual({ unchanged: true, existingCount: 121 });
      expect(await isCmsSnapshotUnchanged(db, "v1", 122)).toEqual({ unchanged: false, existingCount: 121 });

      // Both reads: the windows' index columns, then every row they found.
      const search = async (filter: Parameters<typeof doctorDirectoryQuery>[0]) => {
        const { text, values } = doctorDirectoryQuery(filter);
        const ids = [...new Set((await db.query<{ id: string }>(text, values)).rows.map(row => row.id))];
        const rows = doctorRowsQuery(ids);
        return (await db.query<DoctorDirectoryRow>(rows.text, rows.values)).rows;
      };
      const ianRows = await search({ name: "ian vale", lastName: "vale", state: "", city: "", box: null });
      expect(ianRows.find(row => row.id === "cms-ian")).toEqual({
        id: "cms-ian", npi: "1000000010", normalizedName: "ian vale", normalizedLastName: "vale", displayName: "Dr. ian vale",
        credentials: "MD", primarySpecialty: "Internal Medicine", practiceName: "Cedar Birch Care",
        street: ['100 Main St, Ste "A"', "Floor 2"], city: "Sampleton", normalizedCity: "sampleton", state: "MA", postalCode: "02108",
        latitude: 42.36, longitude: -71.06,
        portalCandidates: [{ providerDirectoryEntryId: "epic-sample", matchBasis: "cms_address", confidence: "high" }],
      });
      // The first-and-last window is capped at 100 and sorts every "brian vale" first; the
      // full-name prefix window still brings the exact name, and each row comes back once.
      expect(ianRows.filter(row => row.id === "cms-ian")).toHaveLength(1);
      expect(ianRows).toHaveLength(1 + 100);
      expect(await search({ name: "vale", lastName: "vale", state: "TX", city: "", box: null })).toHaveLength(100);

      // Every window is an index-only walk in index order: no sort, and no heap read before the final 100-row fetch.
      const planner = await db.connect();
      try {
        await planner.query("SET enable_seqscan = off; SET enable_bitmapscan = off; SET enable_sort = off");
        const { text, values } = doctorDirectoryQuery({ name: "ian vale", lastName: "vale", state: "MA", city: "sampleton",
          box: { minLat: 40, maxLat: 44, minLon: -75, maxLon: -67 } });
        const plan = (await planner.query<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF) ${text}`, values)).rows.map(row => row["QUERY PLAN"]).join("\n");
        expect(plan.match(/Index Only Scan using clinical_doctor_directory_(?:last_)?name_prefix_idx/gu)).toHaveLength(6);
        expect(plan).not.toMatch(/Sort/u);
      } finally {
        planner.release(true);
      }

      // The next snapshot replaces the old one whole, under the same index names.
      await prepareNextDoctorTable(db);
      await insertCmsDoctorBatch(db, [doctor("cms-cruz", "elena de la cruz", "de la cruz", "v2"),
        doctor("cms-marlow", "jonathan q marlow", "marlow", "v2")]);
      await publishNextDoctorTable(db);
      expect(await isCmsSnapshotUnchanged(db, "v2", 2)).toEqual({ unchanged: true, existingCount: 2 });
      expect((await search({ name: "de la cruz", lastName: "cruz", state: "", city: "", box: null })).map(row => row.id)).toContain("cms-cruz");
      // A short first name with a surname still being typed.
      expect((await search({ name: "jon marl", lastName: "marl", state: "", city: "", box: null })).map(row => row.id)).toEqual(["cms-marlow"]);
      // The surname table swapped in with the directory: a misspelled surname finds the names a picker can choose from.
      const candidates = async (name: string, state = "") => {
        const { text, values } = doctorNameCandidatesQuery({ name, lastName: name.split(" ").at(-1)!, state });
        return (await db.query<DoctorNameCandidate>(text, values)).rows;
      };
      expect(await candidates("jonathan marlwo")).toEqual([{ normalizedName: "jonathan q marlow", normalizedLastName: "marlow", displayName: "Dr. jonathan q marlow",
        primarySpecialty: "Family Medicine", city: "Sampleton", state: "MA" }]);
      // Swapped letters that trigrams rank too far off are one edit away.
      expect((await candidates("jonathan mralow")).map(row => row.normalizedName)).toEqual(["jonathan q marlow"]);
      expect(await candidates("jonathan marlwo", "OR")).toEqual([]);
      expect(await candidates("elena zzyzx")).toEqual([]);
      expect((await db.query<{ last_name: string; doctors: number }>("SELECT last_name, doctors FROM clinical_doctor_last_name ORDER BY 1")).rows)
        .toEqual([{ last_name: "de la cruz", doctors: 1 }, { last_name: "marlow", doctors: 1 }]);
      const objects = await db.query<{ relname: string }>(`
        SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 ORDER BY c.relname
      `, [schemaName]);
      expect(objects.rows.map(row => row.relname)).toEqual([
        "clinical_doctor_directory", "clinical_doctor_directory_last_name_prefix_idx",
        "clinical_doctor_directory_name_prefix_idx", "clinical_doctor_directory_pkey",
        "clinical_doctor_last_name", "clinical_doctor_last_name_pkey", "clinical_doctor_last_name_trgm_idx",
      ]);
      // Both search indexes carry everything ranking reads, so it can rank before reading rows.
      const included = await db.query<{ name: string; def: string }>(`
        SELECT c.relname AS name, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname LIKE '%prefix_idx' ORDER BY 1
      `, [schemaName]);
      expect(included.rows.map(row => [row.name, row.def.replace(/^.*INCLUDE /u, "").replace(/ WITH .*$/u, "")])).toEqual([
        ["clinical_doctor_directory_last_name_prefix_idx", "(state, normalized_city, latitude, longitude, portal_systems)"],
        ["clinical_doctor_directory_name_prefix_idx", "(normalized_last_name, state, normalized_city, latitude, longitude, portal_systems)"],
      ]);
      expect((await db.query<{ portal_systems: number }>("SELECT portal_systems FROM clinical_doctor_directory WHERE id = 'cms-marlow'")).rows)
        .toEqual([{ portal_systems: 1 }]);
    } finally {
      await db.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
      await db.end();
    }
  });
  it("refreshes a directory published before the ranking columns existed", async () => {
    const schemaName = `doctor_upgrade_${randomUUID().replaceAll("-", "")}`;
    const db = new pg.Pool({ connectionString: databaseUrl, max: 1, options: `-c search_path=${schemaName}` });
    await db.query(`CREATE SCHEMA ${schemaName}`);
    try {
      // The live table as an earlier importer left it: no portal_systems, narrower indexes.
      await db.query(`CREATE TABLE clinical_doctor_directory (id TEXT PRIMARY KEY, normalized_name TEXT NOT NULL,
        normalized_last_name TEXT NOT NULL, state TEXT, normalized_city TEXT NOT NULL, latitude DOUBLE PRECISION, longitude DOUBLE PRECISION)`);
      await db.query(`CREATE INDEX clinical_doctor_directory_name_prefix_idx ON clinical_doctor_directory (normalized_name text_pattern_ops, id)
        INCLUDE (state, normalized_city, latitude, longitude)`);
      await db.query("INSERT INTO clinical_doctor_directory VALUES ('cms-old', 'marin vale', 'vale', 'MA', 'sampleton', 42.36, -71.06)");
      await ensureDoctorDirectory(db);
      await prepareNextDoctorTable(db);
      expect(await insertCmsDoctorBatch(db, [doctor("cms-marlow", "jonathan q marlow", "marlow", "v2")])).toBe(1);
      // The old snapshot serves until the new one is published.
      expect((await db.query("SELECT id FROM clinical_doctor_directory")).rows).toEqual([{ id: "cms-old" }]);
      await publishNextDoctorTable(db);
      expect((await db.query("SELECT id, portal_systems FROM clinical_doctor_directory")).rows).toEqual([{ id: "cms-marlow", portal_systems: 1 }]);
      const definition = await db.query<{ def: string }>("SELECT pg_get_indexdef('clinical_doctor_directory_name_prefix_idx'::regclass) AS def");
      expect(definition.rows[0]!.def).toContain("INCLUDE (normalized_last_name, state, normalized_city, latitude, longitude, portal_systems)");
    } finally {
      await db.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
      await db.end();
    }
  });

  it("publishes through the real entry point and discards a failed load instead of keeping a second copy", async () => {
    const schemaName = `doctor_import_${randomUUID().replaceAll("-", "")}`;
    const scoped = new URL(databaseUrl);
    scoped.searchParams.set("options", `-c search_path=${schemaName}`);
    const db = new pg.Pool({ connectionString: scoped.toString(), max: 1 });
    const dir = await mkdtemp(path.join(os.tmpdir(), "cms-doc-pg-"));
    await db.query(`CREATE SCHEMA ${schemaName}`);
    vi.stubEnv("MURPH_DOCTOR_DIRECTORY_DB_URL", scoped.toString());
    try {
      const file = path.join(dir, "clinicians.csv");
      await writeFile(file, "NPI,Provider First Name,Provider Last Name,Cred,Pri_spec,Facility Name,adr_ln_1,City/Town,State,ZIP Code\n"
        + "0000000001,MARIN,VALE,MD,INTERNAL MEDICINE,COPPER BIRCH HEALTH,47 CEDAR ROAD,SAMPLETON,MA,02108\n", "utf8");
      const match = createDoctorPortalMatcher([syntheticEpic]);
      expect(await importCmsDoctors(["--clinicians", file, "--min-rows", "1"], { match })).toMatchObject({ imported: 1, skippedUnchanged: false });
      expect(await importCmsDoctors(["--clinicians", file, "--min-rows", "1", "--skip-if-unchanged"], { match }))
        .toMatchObject({ skippedUnchanged: true, existingCount: 1 });
      await expect(importCmsDoctors(["--clinicians", file, "--min-rows", "2"], { match })).rejects.toThrow(/keeping the live snapshot/u);
      const tables = await db.query<{ live: string | null; next: string | null; rows: string; surnames: string | null; nextSurnames: string | null }>(`
        SELECT to_regclass('clinical_doctor_directory')::text AS live, to_regclass('clinical_doctor_directory_next')::text AS next,
          (SELECT count(*) FROM clinical_doctor_directory)::text AS rows,
          to_regclass('clinical_doctor_last_name')::text AS surnames, to_regclass('clinical_doctor_last_name_next')::text AS "nextSurnames"
      `);
      expect(tables.rows[0]).toEqual({ live: "clinical_doctor_directory", next: null, rows: "1", surnames: "clinical_doctor_last_name", nextSurnames: null });
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
      await db.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
      await db.end();
    }
  });
});

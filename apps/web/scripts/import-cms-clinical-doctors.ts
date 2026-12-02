// Offline public-data import. No downloads or external calls (the NPPES archive is read with the
// local unzip); dry runs never open Postgres.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import pg from "pg";
import { cleanPlaceText, cleanProviderName, cleanStreetLines, addressKey } from "../src/lib/clinical-records/provider-display";
import { normalizeDoctorText } from "../src/lib/clinical-records/doctor-query";
import { createDoctorPortalMatcher, type DoctorAffiliation, type DoctorPortalCandidate } from "../src/lib/clinical-records/doctor-matching";
import { postalCentroid } from "../src/lib/clinical-records/postal-centroids";
import { athenaDirectoryVersion, readAthenaDirectoryEntries } from "../src/lib/clinical-records/athena-directory";
import { parseClinicalProviderDirectory } from "../src/lib/clinical-records/provider-directory";
import directoryArtifact from "../src/lib/clinical-records/provider-directory.v2.json";
import { DOCTOR_DIRECTORY_DATABASE_ENV, DOCTOR_DIRECTORY_TABLE, DOCTOR_LAST_NAME_TABLE } from "../src/lib/clinical-records/doctor-directory";
import { normalizeProductLabelsConnectionString } from "../src/lib/product-labels-connection";

export { createDoctorPortalMatcher } from "../src/lib/clinical-records/doctor-matching";
export type CmsRow = Record<string, string>;

/** Incremental RFC 4180 parser: quoted commas/newlines, escaped quotes, BOM and CRLF. */
export function createCmsCsvParser() {
  let field = "", row: string[] = [], quoted = false, closed = false, first = true, bytes = 0;
  let headers: string[] | undefined;
  const finish = (output: CmsRow[]) => {
    row.push(field); field = "";
    if (row.some(value => value.trim())) {
      if (!headers) {
        headers = row.map(value => value.trim());
        if (new Set(headers).size !== headers.length) throw new Error("Duplicate CMS CSV header.");
      } else {
        if (row.length !== headers.length) throw new Error("Invalid CMS CSV column count.");
        output.push(Object.fromEntries(headers.map((header, index) => [header, row[index]!.trim()])));
      }
    }
    row = []; bytes = 0; closed = false;
  };
  const consume = (character: string, output: CmsRow[]) => {
    if (quoted) {
      if (character === '"') { quoted = false; closed = true; } else field += character;
    } else if (closed && character === '"') {
      field += '"'; quoted = true; closed = false;
    } else if (character === ",") {
      row.push(field); field = ""; closed = false;
    } else if (character === "\n") finish(output);
    else if (character === "\r") return;
    else if (character === '"' && !field && !closed) quoted = true;
    else if (closed || character === '"') throw new Error("Invalid CMS CSV quoting.");
    else field += character;
  };
  return (chunk: string, final = false): CmsRow[] => {
    const output: CmsRow[] = [];
    for (const character of chunk) {
      if (first) { first = false; if (character === "\uFEFF") continue; }
      if (++bytes > 65_536) throw new Error("CMS CSV record exceeds limit.");
      consume(character, output);
    }
    if (final) {
      if (quoted) throw new Error("Unclosed CMS CSV quote.");
      if (field || row.length || closed) finish(output);
    }
    return output;
  };
}

export function parseCmsCsv(text: string): CmsRow[] { return createCmsCsvParser()(text, true); }

export async function* readCmsCsv(file: string): AsyncGenerator<CmsRow> {
  const parse = createCmsCsvParser();
  for await (const chunk of createReadStream(file, { encoding: "utf8", highWaterMark: 64 * 1024 })) yield* parse(chunk);
  yield* parse("", true);
}

function cell(row: CmsRow, ...keys: string[]): string {
  for (const key of keys) {
    const value = row[key]?.replace(/\u0000/gu, "").trim();
    if (value) return value;
  }
  return "";
}
const optional = (text: string, max: number) => text.trim().slice(0, max) || null;

export type NppesName = { first: string; middle: string; last: string; credential: string };

/**
 * CMS often keeps only a middle initial ("Quinn A Marlow"); NPPES has the full middle name, which
 * is what people who go by it type. Taken only when NPPES names the same first and last name.
 */
function fullerMiddleName(cms: string, first: string, last: string, nppes: NppesName | undefined): string {
  if (!nppes?.middle || normalizeDoctorText(nppes.first) !== normalizeDoctorText(first)
    || normalizeDoctorText(nppes.last) !== normalizeDoctorText(last)) return cms;
  const initial = normalizeDoctorText(cms);
  return !initial || (initial.length === 1 && normalizeDoctorText(nppes.middle).startsWith(initial)) ? nppes.middle : cms;
}
/** "M.D., Ph.D." and "M. D." read as CMS writes credentials: "MD, PHD" and "MD". */
export const nppesCredential = (text: string) => text.replace(/\./gu, "").replace(/\b([A-Za-z])\s+(?=[A-Za-z]\b)/gu, "$1")
  .replace(/\s*,\s*/gu, ", ").replace(/\s+/gu, " ").replace(/^[,\s]+|[,\s]+$/gu, "").toUpperCase();

export function parseCmsClinician(row: CmsRow, sourceVersion: string, names?: ReadonlyMap<string, NppesName>) {
  const npi = cell(row, "NPI");
  const first = cell(row, "Provider First Name", "frst_nm");
  const last = cell(row, "Provider Last Name", "lst_nm");
  if (!/^\d{10}$/u.test(npi) || !first || !last) return null;
  const nppes = names?.get(npi);
  const middle = fullerMiddleName(cell(row, "Provider Middle Name", "mid_nm"), first, last, nppes);
  const name = cleanProviderName([first, middle, last, cell(row, "suff")].filter(Boolean).join(" "));
  const credentials = optional(cell(row, "Cred", "cred") || nppesCredential(nppes?.credential ?? ""), 60);
  const practiceName = optional(cleanProviderName(cell(row, "Facility Name", "org_nm")), 160);
  const street = cleanStreetLines([cell(row, "adr_ln_1"), cell(row, "adr_ln_2")]).slice(0, 4).map(line => line.slice(0, 180));
  const city = cleanPlaceText(cell(row, "City/Town", "City", "cty"));
  const state = optional(cell(row, "State", "st").toUpperCase(), 2);
  const postalCode = /^\d{5}/u.exec(cell(row, "ZIP Code", "zip"))?.[0] ?? null;
  const point = postalCentroid(postalCode);
  // Keep offices apart; duplicate enrollment rows for the same practice collapse deterministically.
  const key = [npi, normalizeDoctorText(practiceName), addressKey(street, city, state, postalCode)].join("|");
  const doctor = /^(MD|DO|DPM|DDS|DMD)\b/iu.test(credentials ?? "");
  return {
    id: `cms-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`, npi,
    normalizedName: normalizeDoctorText([first, middle, last].filter(Boolean).join(" ")),
    normalizedLastName: normalizeDoctorText(last), displayName: `${doctor ? "Dr. " : ""}${name}${credentials ? `, ${credentials}` : ""}`.slice(0, 160),
    credentials, primarySpecialty: optional(cleanProviderName(cell(row, "Pri_spec", "pri_spec")), 120),
    practiceName, street, city, normalizedCity: normalizeDoctorText(city), state, postalCode,
    latitude: point?.[0] ?? null, longitude: point?.[1] ?? null, sourceVersion,
  };
}

/** Current CMS affiliations carry CCNs, not facility names. Join a public facility catalog offline. */
export function parseCmsAffiliation(row: CmsRow, facilities: ReadonlyMap<string, DoctorAffiliation> = new Map()) {
  const npi = cell(row, "NPI");
  if (!/^\d{10}$/u.test(npi)) return null;
  const named = cell(row, "Facility Name", "Hospital Name");
  const state = cell(row, "State", "st").toUpperCase();
  const affiliation = named && state ? { name: cleanProviderName(named), state }
    : facilities.get(cell(row, "Facility Type Certification Number"))
      ?? facilities.get(cell(row, "Facility Affiliations Certification Number"));
  return affiliation ? { npi, ...affiliation } : null;
}

async function fileDigest(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function readAffiliations(affiliationFile?: string, facilityFile?: string) {
  const facilities = new Map<string, DoctorAffiliation>();
  if (facilityFile) for await (const row of readCmsCsv(facilityFile)) {
    const id = cell(row, "Facility ID", "Provider ID", "Facility Certification Number");
    const name = cell(row, "Facility Name", "Hospital Name"), state = cell(row, "State");
    if (id && name && state) facilities.set(id, { name: cleanProviderName(name), state: state.toUpperCase() });
  }
  const affiliations = new Map<string, DoctorAffiliation[]>();
  let unresolvedAffiliations = 0;
  if (affiliationFile) for await (const row of readCmsCsv(affiliationFile)) {
    const affiliation = parseCmsAffiliation(row, facilities);
    if (!affiliation) { unresolvedAffiliations++; continue; }
    const list = affiliations.get(affiliation.npi) ?? [];
    if (list.length < 20 && !list.some(item => item.name === affiliation.name && item.state === affiliation.state)) list.push(affiliation);
    affiliations.set(affiliation.npi, list);
  }
  return { affiliations, unresolvedAffiliations };
}

const CLINICIAN_IDENTITY_HEADERS = ["NPI"];
const CLINICIAN_NAME_HEADERS = [["Provider First Name", "frst_nm"], ["Provider Last Name", "lst_nm"]];
const CLINICIAN_PRACTICE_HEADERS = [
  "Pri_spec", "pri_spec", "Facility Name", "org_nm", "adr_ln_1", "City/Town", "City", "cty", "ZIP Code", "zip",
];

export function assertCmsClinicianHeaders(row: CmsRow): void {
  const keys = new Set(Object.keys(row));
  const hasIdentity = CLINICIAN_IDENTITY_HEADERS.every(header => keys.has(header));
  const hasNames = CLINICIAN_NAME_HEADERS.every(group => group.some(header => keys.has(header)));
  const hasClinicianColumns = CLINICIAN_PRACTICE_HEADERS.some(header => keys.has(header));
  if (!hasIdentity || !hasNames || !hasClinicianColumns) {
    throw new Error("CSV headers do not match the CMS Doctors & Clinicians National Downloadable File.");
  }
}

const INSERT_BATCH_SIZE = 500;
const PROGRESS_LOG_INTERVAL = 100_000;
const DB_RETRY_DELAYS_MS = [1_000, 3_000, 8_000] as const;
const RETRYABLE_PG_CODES = new Set(["08000", "08001", "08003", "08006", "40001", "40P01", "55P03", "57014", "57P01", "57P02", "57P03"]);
const RETRYABLE_NET_CODES = new Set(["ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT"]);
const RETRYABLE_MESSAGE_RE = /connection terminated|socket hang up|econnreset|etimedout|timeout|closed the connection/iu;
const SAFE_CODE_RE = /^[A-Za-z0-9_.-]{1,64}$/u;
const PROVIDER_DIRECTORY_FILE = fileURLToPath(
  new URL("../src/lib/clinical-records/provider-directory.v2.json", import.meta.url),
);
const LIVE_TABLE = DOCTOR_DIRECTORY_TABLE;
const NEXT_TABLE = `${DOCTOR_DIRECTORY_TABLE}_next`;
const INDEX_SUFFIXES = ["pkey", "name_prefix_idx", "last_name_prefix_idx"] as const;
const NEXT_LAST_NAME_TABLE = `${DOCTOR_LAST_NAME_TABLE}_next`;
const LAST_NAME_INDEX_SUFFIXES = ["pkey", "trgm_idx"] as const;

function readErrorCodes(error: unknown): { name: string; code: string | null } {
  if (!error || typeof error !== "object") return { name: "Error", code: null };
  const record = error as { name?: unknown; code?: unknown };
  const name = typeof record.name === "string" && SAFE_CODE_RE.test(record.name) ? record.name : "Error";
  const code = typeof record.code === "string" && SAFE_CODE_RE.test(record.code) ? record.code : null;
  return { name, code };
}

export function isRetryableCmsDbError(error: unknown): boolean {
  const { code } = readErrorCodes(error);
  if (code && (RETRYABLE_PG_CODES.has(code) || RETRYABLE_NET_CODES.has(code))) return true;
  return error instanceof Error && RETRYABLE_MESSAGE_RE.test(error.message);
}

export async function withCmsDbRetry<T>(
  operation: () => Promise<T>,
  delaysMs: readonly number[] = DB_RETRY_DELAYS_MS,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= delaysMs.length || !isRetryableCmsDbError(error)) throw error;
      const delayMs = delaysMs[attempt++]!;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
}

export function formatCmsImportError(error: unknown, context: { stage: string; imported: number; deduped: number }): string {
  if (
    error instanceof Error
    && /^(Expected |Invalid |CSV headers|No valid CMS|CMS clinician count|Duplicate CMS|Unclosed CMS|CMS CSV|MURPH_DOCTOR_DIRECTORY_DB_URL)/u.test(error.message)
  ) {
    return error.message;
  }
  const codes = readErrorCodes(error);
  return `CMS import failed (${JSON.stringify({ ...context, ...codes })}).`;
}

export interface CmsDoctorRow {
  readonly id: string;
  readonly npi: string;
  readonly normalizedName: string;
  readonly normalizedLastName: string;
  readonly displayName: string;
  readonly credentials: string | null;
  readonly primarySpecialty: string | null;
  readonly practiceName: string | null;
  readonly street: readonly string[];
  readonly city: string | null;
  readonly normalizedCity: string;
  readonly state: string | null;
  readonly postalCode: string | null;
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly portalCandidates: readonly DoctorPortalCandidate[];
  /** DOCTOR_PORTAL_SYSTEM_BITS of the candidates' systems. */
  readonly portalSystems: number;
  readonly sourceVersion: string;
}

/** A pg.Pool: plain queries take any connection, so a dropped connection is replaced on retry. */
export type CmsDoctorDatabase = Pick<pg.Pool, "query" | "connect">;

export function parseMinRowsArg(raw: string | undefined): number {
  if (raw === undefined) return 0;
  if (!/^\d+$/u.test(raw)) throw new Error("Invalid --min-rows value; expected a non-negative integer.");
  return Number.parseInt(raw, 10);
}

/** What ranking reads besides the name: place, coordinates and portal systems. */
const SEARCH_RANK_COLUMNS = "state, normalized_city, latitude, longitude, portal_systems";

function doctorTableSql(table: string, ifNotExists: boolean): string[] {
  return [`
    CREATE TABLE ${ifNotExists ? "IF NOT EXISTS " : ""}${table} (
      id TEXT NOT NULL CONSTRAINT ${table}_pkey PRIMARY KEY,
      npi TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      normalized_last_name TEXT NOT NULL,
      display_name TEXT NOT NULL,
      credentials TEXT,
      primary_specialty TEXT,
      practice_name TEXT,
      street TEXT[] NOT NULL,
      city TEXT,
      normalized_city TEXT NOT NULL,
      state TEXT,
      postal_code TEXT,
      latitude DOUBLE PRECISION,
      longitude DOUBLE PRECISION,
      portal_candidates JSONB NOT NULL,
      portal_systems SMALLINT NOT NULL DEFAULT 0,
      source_version TEXT NOT NULL,
      CONSTRAINT clinical_doctor_candidates_bound CHECK (
        jsonb_typeof(portal_candidates) = 'array' AND jsonb_array_length(portal_candidates) <= 8
        AND octet_length(portal_candidates::text) <= 8192
      )
    )`,
  // Search only filters on name and surname (equality and prefix). The pattern operator
  // class keeps both indexable under the database's en_US collation.
  // Search walks these in key order and stops at its LIMIT; the columns ranking needs ride along
  // so filtering and ranking never touch the 2+ GB heap, and only the rows shown are read (see
  // doctorDirectoryQuery). The table is read-only once published, so pages are packed full.
  `CREATE INDEX IF NOT EXISTS ${table}_name_prefix_idx ON ${table} (normalized_name text_pattern_ops, id)
    INCLUDE (normalized_last_name, ${SEARCH_RANK_COLUMNS}) WITH (fillfactor = 100)`,
  `CREATE INDEX IF NOT EXISTS ${table}_last_name_prefix_idx ON ${table} (normalized_last_name text_pattern_ops, normalized_name text_pattern_ops, id)
    INCLUDE (${SEARCH_RANK_COLUMNS}) WITH (fillfactor = 100)`];
}

export async function ensureDoctorDirectory(db: CmsDoctorDatabase): Promise<void> {
  // Trigram similarity finds the surname someone meant when they misspell it. It lives in public and
  // every use names that schema, so it works whatever the session's search_path is.
  await withCmsDbRetry(() => db.query("CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public"));
  // Only the empty table: the search indexes are built on each loaded copy at publish. Creating
  // them here would fail on a live table published before a column they include existed, since
  // CREATE INDEX IF NOT EXISTS checks its columns before the name.
  const [table] = doctorTableSql(LIVE_TABLE, true);
  await withCmsDbRetry(() => db.query(table!));
}

/** One row per surname in the loaded copy: about 340k rows and 35 MB, built in seconds. */
function lastNameTableSql(): string[] {
  return [
    `DROP TABLE IF EXISTS ${NEXT_LAST_NAME_TABLE}`,
    `CREATE TABLE ${NEXT_LAST_NAME_TABLE} AS
      SELECT normalized_last_name AS last_name, count(*)::int AS doctors FROM ${NEXT_TABLE} GROUP BY normalized_last_name`,
    `ALTER TABLE ${NEXT_LAST_NAME_TABLE} ADD CONSTRAINT ${NEXT_LAST_NAME_TABLE}_pkey PRIMARY KEY (last_name)`,
    `CREATE INDEX ${NEXT_LAST_NAME_TABLE}_trgm_idx ON ${NEXT_LAST_NAME_TABLE} USING gin (last_name public.gin_trgm_ops)`,
    `ANALYZE ${NEXT_LAST_NAME_TABLE}`,
  ];
}

/** Loads go into an unindexed copy; an interrupted run leaves the live snapshot untouched. */
export async function prepareNextDoctorTable(db: CmsDoctorDatabase): Promise<void> {
  const [table] = doctorTableSql(NEXT_TABLE, false);
  await withCmsDbRetry(() => db.query(`DROP TABLE IF EXISTS ${NEXT_TABLE}`));
  await withCmsDbRetry(() => db.query(table!));
}

export async function insertCmsDoctorBatch(db: CmsDoctorDatabase, rows: readonly CmsDoctorRow[]): Promise<number> {
  if (!rows.length) return 0;
  // DO NOTHING keeps a retried batch idempotent when its first attempt committed.
  const result = await withCmsDbRetry(() => db.query(`
    INSERT INTO ${NEXT_TABLE} (
      id, npi, normalized_name, normalized_last_name, display_name, credentials, primary_specialty,
      practice_name, street, city, normalized_city, state, postal_code, latitude, longitude,
      portal_candidates, portal_systems, source_version
    )
    SELECT
      r."id", r."npi", r."normalizedName", r."normalizedLastName", r."displayName", r."credentials",
      r."primarySpecialty", r."practiceName",
      COALESCE(ARRAY(SELECT jsonb_array_elements_text(r."street")), ARRAY[]::text[]),
      r."city", r."normalizedCity", r."state", r."postalCode", r."latitude", r."longitude",
      COALESCE(r."portalCandidates", '[]'::jsonb), COALESCE(r."portalSystems", 0), r."sourceVersion"
    FROM jsonb_to_recordset($1::jsonb) AS r(
      "id" text, "npi" text, "normalizedName" text, "normalizedLastName" text, "displayName" text,
      "credentials" text, "primarySpecialty" text, "practiceName" text, "street" jsonb, "city" text,
      "normalizedCity" text, "state" text, "postalCode" text, "latitude" double precision,
      "longitude" double precision, "portalCandidates" jsonb, "portalSystems" smallint, "sourceVersion" text
    )
    ON CONFLICT (id) DO NOTHING
  `, [JSON.stringify(rows)]));
  return result.rowCount ?? 0;
}

/** Index and analyze the loaded copy, then replace the live table in one short transaction. */
export async function publishNextDoctorTable(db: CmsDoctorDatabase): Promise<void> {
  // VACUUM sets the visibility map, which lets search answer from the indexes alone.
  await withCmsDbRetry(() => db.query(`VACUUM (ANALYZE) ${NEXT_TABLE}`));
  for (const statement of doctorTableSql(NEXT_TABLE, false).slice(1)) await withCmsDbRetry(() => db.query(statement));
  for (const statement of lastNameTableSql()) await withCmsDbRetry(() => db.query(statement));
  // Searches queue behind the DROP's lock, so wait briefly and retry rather than stall them.
  // Both tables swap together, so surnames always describe the directory being searched.
  await withCmsDbRetry(async () => {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '2s'");
      await client.query(`DROP TABLE IF EXISTS ${LIVE_TABLE}`);
      await client.query(`ALTER TABLE ${NEXT_TABLE} RENAME TO ${LIVE_TABLE}`);
      for (const suffix of INDEX_SUFFIXES) await client.query(`ALTER INDEX ${NEXT_TABLE}_${suffix} RENAME TO ${LIVE_TABLE}_${suffix}`);
      await client.query(`DROP TABLE IF EXISTS ${DOCTOR_LAST_NAME_TABLE}`);
      await client.query(`ALTER TABLE ${NEXT_LAST_NAME_TABLE} RENAME TO ${DOCTOR_LAST_NAME_TABLE}`);
      for (const suffix of LAST_NAME_INDEX_SUFFIXES) {
        await client.query(`ALTER INDEX ${NEXT_LAST_NAME_TABLE}_${suffix} RENAME TO ${DOCTOR_LAST_NAME_TABLE}_${suffix}`);
      }
      await client.query("COMMIT");
      client.release();
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release(true);
      throw error;
    }
  });
}

/** A failed load must not hold a second full copy on disk until next week's run. */
export async function discardNextDoctorTable(db: CmsDoctorDatabase): Promise<void> {
  await db.query(`DROP TABLE IF EXISTS ${NEXT_TABLE}, ${NEXT_LAST_NAME_TABLE}`).catch(() => undefined);
}

export async function isCmsSnapshotUnchanged(
  db: CmsDoctorDatabase,
  sourceVersion: string,
  minRows: number,
): Promise<{ unchanged: boolean; existingCount: number }> {
  const { rows } = await withCmsDbRetry(() => db.query<{ matching: string; stale: string }>(`
    SELECT
      COUNT(*) FILTER (WHERE source_version = $1) AS matching,
      COUNT(*) FILTER (WHERE source_version <> $1) AS stale
    FROM ${LIVE_TABLE}
  `, [sourceVersion]));
  const matching = Number(rows[0]?.matching ?? 0);
  const stale = Number(rows[0]?.stale ?? 0);
  return { unchanged: stale === 0 && matching >= Math.max(1, minRows), existingCount: matching };
}

function openDoctorDirectoryDatabase(): pg.Pool {
  const url = process.env[DOCTOR_DIRECTORY_DATABASE_ENV]?.trim();
  if (!url) throw new Error(`${DOCTOR_DIRECTORY_DATABASE_ENV} is required unless --dry-run is set.`);
  const pool = new pg.Pool({ connectionString: normalizeProductLabelsConnectionString(url), connectionTimeoutMillis: 10_000, max: 1 });
  // A dropped idle or checked-out connection surfaces through the failing query, not as a crash.
  pool.on("error", () => undefined);
  pool.on("connect", client => client.on("error", () => undefined));
  return pool;
}

async function computeCmsSourceVersion(files: readonly string[]): Promise<string> {
  const [fileHashes, providerDirHash] = await Promise.all([
    Promise.all(files.map(fileDigest)),
    fileDigest(PROVIDER_DIRECTORY_FILE),
  ]);
  const parts = [...fileHashes, providerDirHash, athenaDirectoryVersion()];
  return `cms-${createHash("sha256").update(parts.join(":")).digest("hex")}`;
}

interface CmsImportProgress {
  stage: string;
  imported: number;
  deduped: number;
}

const NPPES_HEADER = ["NPI", "Entity Type Code", "Replacement NPI", "Employer Identification Number (EIN)",
  "Provider Organization Name (Legal Business Name)", "Provider Last Name (Legal Name)", "Provider First Name",
  "Provider Middle Name", "Provider Name Prefix Text", "Provider Name Suffix Text", "Provider Credential Text",
].map(column => `"${column}"`).join(",");
const NPPES_FIELD = String.raw`"((?:[^"]|"")*)"`;
/** The leading columns of one individual's record. Every NPPES field is quoted, so the other 319 are never parsed. */
const NPPES_PREFIX = new RegExp(`^"(\\d{10})","1",${Array.from({ length: 9 }, () => NPPES_FIELD).join(",")}`, "u");
/** NPPES lists nearly every CMS clinician; far fewer means a wrong or broken archive, not a snapshot to publish. */
const NPPES_MIN_COVERAGE = 0.9;
/**
 * One field as its own string. V8 keeps a long regex capture as a slice of the whole decoded
 * chunk, so 1.6M kept names would otherwise pin gigabytes of NPPES text.
 */
const field = (text: string | undefined, max: number) => {
  const value = (text ?? "").replaceAll('""', '"').trim().slice(0, max);
  return value && Buffer.from(value, "utf8").toString("utf8");
};

export async function readCmsNpis(cliniciansFile: string): Promise<Set<string>> {
  const npis = new Set<string>();
  for await (const row of readCmsCsv(cliniciansFile)) {
    const npi = cell(row, "NPI");
    if (/^\d{10}$/u.test(npi)) npis.add(npi);
  }
  return npis;
}

/**
 * Full names and credentials from the NPPES monthly archive, for the given NPIs only. The archive
 * itself is the input (hashed into the source version); unzip must exit cleanly and the header
 * must be NPPES's before any name is used.
 */
export async function readNppesNames(archive: string, npis: ReadonlySet<string>): Promise<{ names: Map<string, NppesName>; found: number }> {
  const listing = (await promisify(execFile)("unzip", ["-Z1", archive], { maxBuffer: 1024 * 1024 })).stdout;
  const members = listing.split("\n").map(line => line.trim()).filter(name => /^npidata_pfile_[^/]*\.csv$/u.test(name) && !/fileheader/iu.test(name));
  if (members.length !== 1) throw new Error("NPPES archive must hold exactly one npidata_pfile CSV.");
  const child = spawn("unzip", ["-p", archive, members[0]!], { stdio: ["ignore", "pipe", "ignore"] });
  const exited = new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
  exited.catch(() => undefined); // awaited below; a read error thrown first must not leave it unhandled
  const names = new Map<string, NppesName>();
  let header = false, found = 0, finished = false;
  try {
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (!header) {
        if (!line.replace(/^\uFEFF/u, "").startsWith(NPPES_HEADER)) throw new Error("NPPES CSV header is not the expected layout.");
        header = true;
        continue;
      }
      const match = NPPES_PREFIX.exec(line);
      if (!match || !npis.has(match[1]!)) continue;
      found++;
      // Only a middle name or a credential can add anything to the CMS row.
      if (!match[7] && !match[10]) continue;
      names.set(field(match[1], 10), {
        last: field(match[5], 80), first: field(match[6], 80), middle: field(match[7], 80), credential: field(match[10], 60),
      });
    }
    finished = true;
  } finally {
    // Stop unzip only when reading stopped early; at the end of its output it exits on its own.
    if (!finished) child.kill();
  }
  const code = await exited;
  if (code !== 0) throw new Error(`NPPES archive did not unzip cleanly (exit ${String(code)}).`);
  if (!header) throw new Error("NPPES CSV is empty.");
  return { names, found };
}

/** NPPES names for the CMS file's clinicians (none without an archive), or an error when the archive lists too few of them. */
async function readNppesForClinicians(cliniciansFile: string, archive: string | undefined) {
  if (!archive) return { names: undefined, found: null, kept: null };
  const npis = await readCmsNpis(cliniciansFile);
  const nppes = await readNppesNames(archive, npis);
  if (nppes.found < npis.size * NPPES_MIN_COVERAGE) {
    throw new Error(`NPPES listed ${nppes.found} of ${npis.size} CMS clinicians; keeping the live snapshot.`);
  }
  return { names: nppes.names, found: nppes.found, kept: nppes.names.size };
}

async function streamCliniciansIntoDb({
  cliniciansFile,
  sourceVersion,
  names,
  affiliations,
  match,
  database,
  progress,
  startedAt,
}: {
  cliniciansFile: string;
  sourceVersion: string;
  names: ReadonlyMap<string, NppesName> | undefined;
  affiliations: ReadonlyMap<string, DoctorAffiliation[]>;
  match: ReturnType<typeof createDoctorPortalMatcher>;
  database: CmsDoctorDatabase | null;
  progress: CmsImportProgress;
  startedAt: number;
}): Promise<{ unsupported: number; skipped: number }> {
  let unsupported = 0, skipped = 0;
  let validatedHeaders = false;
  const seenIds = new Set<string>();
  let batch: CmsDoctorRow[] = [];
  const flush = async () => {
    if (database && batch.length) await insertCmsDoctorBatch(database, batch);
    batch = [];
  };
  for await (const row of readCmsCsv(cliniciansFile)) {
    if (!validatedHeaders) {
      assertCmsClinicianHeaders(row);
      validatedHeaders = true;
    }
    const doctor = parseCmsClinician(row, sourceVersion, names);
    if (!doctor) { skipped++; continue; }
    if (seenIds.has(doctor.id)) { progress.deduped++; continue; }
    seenIds.add(doctor.id);
    const portalCandidates = match(doctor, affiliations.get(doctor.npi));
    if (!portalCandidates.length) unsupported++;
    batch.push({ ...doctor, portalCandidates, portalSystems: match.portalSystems(portalCandidates) });
    progress.imported++;
    if (batch.length >= INSERT_BATCH_SIZE) await flush();
    if (progress.imported % PROGRESS_LOG_INTERVAL === 0) {
      console.error(JSON.stringify({
        stage: progress.stage, imported: progress.imported, deduped: progress.deduped,
        elapsedSec: Math.round((Date.now() - startedAt) / 1000),
      }));
    }
  }
  await flush();
  return { unsupported, skipped };
}

export async function importCmsDoctors(
  args: string[],
  deps?: { match?: ReturnType<typeof createDoctorPortalMatcher>; progress?: CmsImportProgress },
) {
  const progress = deps?.progress ?? { stage: "parse_args", imported: 0, deduped: 0 };
  const startedAt = Date.now();
  const { values } = parseArgs({ args, options: {
    clinicians: { type: "string" },
    affiliations: { type: "string" },
    facilities: { type: "string" },
    nppes: { type: "string" },
    "min-rows": { type: "string" },
    "skip-if-unchanged": { type: "boolean" },
    "dry-run": { type: "boolean" },
  }, strict: true });
  if (!values.clinicians) {
    throw new Error("Expected --clinicians CSV [--affiliations CSV] [--facilities CSV] [--nppes ZIP] [--min-rows N] [--skip-if-unchanged] [--dry-run].");
  }
  const minRows = parseMinRowsArg(values["min-rows"]);
  const dryRun = Boolean(values["dry-run"]);
  const inputFiles = [values.clinicians, values.affiliations, values.facilities, values.nppes].filter((file): file is string => Boolean(file));
  const database = dryRun ? null : openDoctorDirectoryDatabase();
  try {
    progress.stage = "digest";
    const sourceVersion = await computeCmsSourceVersion(inputFiles);
    if (database) {
      progress.stage = "schema";
      await ensureDoctorDirectory(database);
    }
    if (database && values["skip-if-unchanged"]) {
      progress.stage = "unchanged_check";
      const check = await isCmsSnapshotUnchanged(database, sourceVersion, minRows);
      if (check.unchanged) {
        return {
          imported: 0, deduped: 0, unsupported: 0, skipped: 0, unresolvedAffiliations: 0,
          existingCount: check.existingCount, skippedUnchanged: true, dryRun, sourceVersion,
        };
      }
    }
    progress.stage = "affiliations";
    const { affiliations, unresolvedAffiliations } = await readAffiliations(values.affiliations, values.facilities);
    // The sync always passes NPPES; without it (local runs) names stay exactly as CMS gives them.
    progress.stage = "nppes";
    const nppes = await readNppesForClinicians(values.clinicians, values.nppes);
    const names = nppes.names;
    progress.stage = "matcher_index";
    const match = deps?.match
      ?? createDoctorPortalMatcher([...parseClinicalProviderDirectory(directoryArtifact).entries, ...readAthenaDirectoryEntries()]);
    progress.stage = "load";
    if (database) await prepareNextDoctorTable(database);
    const { unsupported, skipped } = await streamCliniciansIntoDb({
      cliniciansFile: values.clinicians, sourceVersion, names, affiliations, match, database, progress, startedAt,
    });
    if (!progress.imported) throw new Error("No valid CMS clinicians found; check CSV headers.");
    if (progress.imported < minRows) {
      throw new Error(`CMS clinician count (${progress.imported}) is below --min-rows (${minRows}); keeping the live snapshot.`);
    }
    if (database) {
      progress.stage = "publish";
      await publishNextDoctorTable(database);
    }
    return {
      imported: progress.imported, deduped: progress.deduped, unsupported, skipped, unresolvedAffiliations,
      nppesFound: nppes.found, nppesNames: nppes.kept, skippedUnchanged: false, dryRun, sourceVersion,
    };
  } catch (error) {
    if (database) await discardNextDoctorTable(database);
    throw error;
  } finally { await database?.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const progress: CmsImportProgress = { stage: "init", imported: 0, deduped: 0 };
  importCmsDoctors(process.argv.slice(2), { progress })
    .then(summary => console.log(JSON.stringify(summary)))
    .catch(error => {
      console.error(formatCmsImportError(error, progress));
      process.exitCode = 1;
    });
}

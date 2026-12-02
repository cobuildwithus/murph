// Offline public-data import. No downloads or external calls; dry runs never open Postgres.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Prisma } from "@prisma/client";
import { cleanPlaceText, cleanProviderName, cleanStreetLines, addressKey } from "../src/lib/clinical-records/provider-display";
import { normalizeDoctorText } from "../src/lib/clinical-records/doctor-query";
import { createDoctorPortalMatcher, type DoctorAffiliation, type DoctorPortalCandidate } from "../src/lib/clinical-records/doctor-matching";
import { postalCentroid } from "../src/lib/clinical-records/postal-centroids";
import { athenaDirectoryVersion, readAthenaDirectoryEntries } from "../src/lib/clinical-records/athena-directory";
import { parseClinicalProviderDirectory } from "../src/lib/clinical-records/provider-directory";
import directoryArtifact from "../src/lib/clinical-records/provider-directory.v2.json";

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

export function parseCmsClinician(row: CmsRow, sourceVersion: string) {
  const npi = cell(row, "NPI");
  const first = cell(row, "Provider First Name", "frst_nm");
  const last = cell(row, "Provider Last Name", "lst_nm");
  if (!/^\d{10}$/u.test(npi) || !first || !last) return null;
  const name = cleanProviderName([first, cell(row, "Provider Middle Name", "mid_nm"), last, cell(row, "suff")].filter(Boolean).join(" "));
  const credentials = optional(cell(row, "Cred", "cred"), 60);
  const practiceName = optional(cleanProviderName(cell(row, "Facility Name", "org_nm")), 160);
  const street = cleanStreetLines([cell(row, "adr_ln_1"), cell(row, "adr_ln_2")]).slice(0, 4).map(line => line.slice(0, 180));
  const city = cleanPlaceText(cell(row, "City/Town", "City", "cty"));
  const state = optional(cell(row, "State", "st").toUpperCase(), 2);
  const postalCode = /^\d{5}/u.exec(cell(row, "ZIP Code", "zip"))?.[0] ?? null;
  const point = postalCentroid(postalCode);
  // Keep offices apart; duplicate enrollment rows for the same practice collapse deterministically.
  const key = [npi, normalizeDoctorText(practiceName), addressKey(street, city, state, postalCode)].join("|");
  const doctor = /^(MD|DO|DPM|DDS|DMD)$/iu.test(credentials ?? "");
  return {
    id: `cms-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`, npi,
    normalizedName: normalizeDoctorText([first, cell(row, "Provider Middle Name", "mid_nm"), last].filter(Boolean).join(" ")),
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

const UPSERT_BATCH_SIZE = 500;
const STALE_DELETE_BATCH_SIZE = 5_000;
const PROGRESS_LOG_INTERVAL = 100_000;
const DB_RETRY_DELAYS_MS = [1_000, 3_000, 8_000] as const;
const RETRYABLE_PRISMA_CODES = new Set(["P1001", "P1002", "P1008", "P1011", "P1017", "P2024", "P2037"]);
const RETRYABLE_PG_CODES = new Set(["08000", "08001", "08003", "08006", "40001", "40P01", "57014", "57P01", "57P02", "57P03"]);
const RETRYABLE_NET_CODES = new Set(["ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT"]);
const RETRYABLE_MESSAGE_RE = /connection terminated|socket hang up|econnreset|etimedout|timeout|closed the connection/iu;
const SAFE_CODE_RE = /^[A-Za-z0-9_.-]{1,64}$/u;
const PROVIDER_DIRECTORY_FILE = fileURLToPath(
  new URL("../src/lib/clinical-records/provider-directory.v2.json", import.meta.url),
);

function readErrorCodes(error: unknown): { name: string; code: string | null; pgCode: string | null } {
  if (!error || typeof error !== "object") return { name: "Error", code: null, pgCode: null };
  const record = error as { name?: unknown; code?: unknown; meta?: { code?: unknown }; cause?: { code?: unknown } };
  const name = typeof record.name === "string" && SAFE_CODE_RE.test(record.name) ? record.name : "Error";
  const code = typeof record.code === "string" && SAFE_CODE_RE.test(record.code) ? record.code : null;
  const rawPgCode = record.meta?.code ?? record.cause?.code;
  const pgCode = typeof rawPgCode === "string" && SAFE_CODE_RE.test(rawPgCode) ? rawPgCode : null;
  return { name, code, pgCode };
}

export function isRetryableCmsDbError(error: unknown): boolean {
  const { code, pgCode } = readErrorCodes(error);
  if (code && (RETRYABLE_PRISMA_CODES.has(code) || RETRYABLE_PG_CODES.has(code) || RETRYABLE_NET_CODES.has(code))) {
    return true;
  }
  if (pgCode && RETRYABLE_PG_CODES.has(pgCode)) return true;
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
    && /^(Expected |Invalid |CSV headers|No valid CMS|CMS clinician count|Duplicate CMS|Unclosed CMS|CMS CSV)/u.test(error.message)
  ) {
    return error.message;
  }
  const codes = readErrorCodes(error);
  return `CMS import failed (${JSON.stringify({ ...context, ...codes })}).`;
}

export interface CmsDoctorUpsertRow {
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
  readonly sourceVersion: string;
}

export interface CmsDoctorSqlExecutor {
  $executeRaw(query: Prisma.Sql): Promise<number>;
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

export function parseMinRowsArg(raw: string | undefined): number {
  if (raw === undefined) return 0;
  if (!/^\d+$/u.test(raw)) throw new Error("Invalid --min-rows value; expected a non-negative integer.");
  return Number.parseInt(raw, 10);
}

export async function upsertCmsDoctorBatch(
  db: CmsDoctorSqlExecutor,
  rows: readonly CmsDoctorUpsertRow[],
): Promise<number> {
  if (!rows.length) return 0;
  const deduped = [...new Map(rows.map(row => [row.id, row])).values()];
  const payload = JSON.stringify(deduped);
  return withCmsDbRetry(() => db.$executeRaw(Prisma.sql`
    INSERT INTO "clinical_doctor_directory" (
      "id", "npi", "normalized_name", "normalized_last_name", "display_name",
      "credentials", "primary_specialty", "practice_name", "street",
      "city", "normalized_city", "state", "postal_code",
      "latitude", "longitude", "portal_candidates", "source_version",
      "created_at", "updated_at"
    )
    SELECT
      r."id", r."npi", r."normalizedName", r."normalizedLastName", r."displayName",
      r."credentials", r."primarySpecialty", r."practiceName",
      COALESCE(ARRAY(SELECT jsonb_array_elements_text(r."street")), ARRAY[]::text[]),
      r."city", r."normalizedCity", r."state", r."postalCode",
      r."latitude", r."longitude", COALESCE(r."portalCandidates", '[]'::jsonb), r."sourceVersion",
      NOW(), NOW()
    FROM jsonb_to_recordset(${payload}::jsonb) AS r(
      "id" text,
      "npi" text,
      "normalizedName" text,
      "normalizedLastName" text,
      "displayName" text,
      "credentials" text,
      "primarySpecialty" text,
      "practiceName" text,
      "street" jsonb,
      "city" text,
      "normalizedCity" text,
      "state" text,
      "postalCode" text,
      "latitude" double precision,
      "longitude" double precision,
      "portalCandidates" jsonb,
      "sourceVersion" text
    )
    ON CONFLICT ("id") DO UPDATE SET
      "npi" = EXCLUDED."npi",
      "normalized_name" = EXCLUDED."normalized_name",
      "normalized_last_name" = EXCLUDED."normalized_last_name",
      "display_name" = EXCLUDED."display_name",
      "credentials" = EXCLUDED."credentials",
      "primary_specialty" = EXCLUDED."primary_specialty",
      "practice_name" = EXCLUDED."practice_name",
      "street" = EXCLUDED."street",
      "city" = EXCLUDED."city",
      "normalized_city" = EXCLUDED."normalized_city",
      "state" = EXCLUDED."state",
      "postal_code" = EXCLUDED."postal_code",
      "latitude" = EXCLUDED."latitude",
      "longitude" = EXCLUDED."longitude",
      "portal_candidates" = EXCLUDED."portal_candidates",
      "source_version" = EXCLUDED."source_version",
      "updated_at" = NOW()
  `));
}

export async function isCmsSnapshotUnchanged(
  db: CmsDoctorSqlExecutor,
  sourceVersion: string,
  minRows: number,
): Promise<{ unchanged: boolean; existingCount: number }> {
  const rows = await withCmsDbRetry(() => db.$queryRaw<Array<{ matching: bigint | number; stale: bigint | number }>>(Prisma.sql`
    SELECT
      COUNT(*) FILTER (WHERE "source_version" = ${sourceVersion}) AS matching,
      COUNT(*) FILTER (WHERE "source_version" <> ${sourceVersion}) AS stale
    FROM "clinical_doctor_directory"
  `));
  const matching = Number(rows[0]?.matching ?? 0);
  const stale = Number(rows[0]?.stale ?? 0);
  return { unchanged: stale === 0 && matching >= Math.max(1, minRows), existingCount: matching };
}

export async function deleteStaleCmsDoctors(
  db: CmsDoctorSqlExecutor,
  sourceVersion: string,
): Promise<number> {
  let deletedTotal = 0;
  for (;;) {
    const deleted = await withCmsDbRetry(() => db.$executeRaw(Prisma.sql`
      DELETE FROM "clinical_doctor_directory"
      WHERE "id" IN (
        SELECT "id"
        FROM "clinical_doctor_directory"
        WHERE "source_version" <> ${sourceVersion}
        LIMIT ${STALE_DELETE_BATCH_SIZE}
      )
    `));
    deletedTotal += deleted;
    if (deleted < STALE_DELETE_BATCH_SIZE) break;
  }
  return deletedTotal;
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

async function streamCliniciansIntoDb({
  cliniciansFile,
  sourceVersion,
  affiliations,
  match,
  prisma,
  progress,
  startedAt,
}: {
  cliniciansFile: string;
  sourceVersion: string;
  affiliations: ReadonlyMap<string, DoctorAffiliation[]>;
  match: ReturnType<typeof createDoctorPortalMatcher>;
  prisma: CmsDoctorSqlExecutor | null;
  progress: CmsImportProgress;
  startedAt: number;
}): Promise<{ unsupported: number; skipped: number }> {
  let unsupported = 0, skipped = 0;
  let validatedHeaders = false;
  const seenIds = new Set<string>();
  let batch: CmsDoctorUpsertRow[] = [];
  const flush = async () => {
    if (prisma && batch.length) await upsertCmsDoctorBatch(prisma, batch);
    batch = [];
  };
  for await (const row of readCmsCsv(cliniciansFile)) {
    if (!validatedHeaders) {
      assertCmsClinicianHeaders(row);
      validatedHeaders = true;
    }
    const doctor = parseCmsClinician(row, sourceVersion);
    if (!doctor) { skipped++; continue; }
    if (seenIds.has(doctor.id)) { progress.deduped++; continue; }
    seenIds.add(doctor.id);
    const portalCandidates = match(doctor, affiliations.get(doctor.npi));
    if (!portalCandidates.length) unsupported++;
    batch.push({ ...doctor, portalCandidates });
    progress.imported++;
    if (batch.length >= UPSERT_BATCH_SIZE) await flush();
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
    "min-rows": { type: "string" },
    "skip-if-unchanged": { type: "boolean" },
    "dry-run": { type: "boolean" },
  }, strict: true });
  if (!values.clinicians) {
    throw new Error("Expected --clinicians CSV [--affiliations CSV] [--facilities CSV] [--min-rows N] [--skip-if-unchanged] [--dry-run].");
  }
  const minRows = parseMinRowsArg(values["min-rows"]);
  const dryRun = Boolean(values["dry-run"]);
  const inputFiles = [values.clinicians, values.affiliations, values.facilities].filter((file): file is string => Boolean(file));
  progress.stage = "digest";
  const sourceVersion = await computeCmsSourceVersion(inputFiles);
  const prisma = dryRun ? null : (await import("../src/lib/prisma")).getPrisma();
  try {
    if (prisma && values["skip-if-unchanged"]) {
      progress.stage = "unchanged_check";
      const check = await isCmsSnapshotUnchanged(prisma, sourceVersion, minRows);
      if (check.unchanged) {
        return {
          imported: 0, deduped: 0, unsupported: 0, skipped: 0, unresolvedAffiliations: 0, deletedStale: 0,
          existingCount: check.existingCount, skippedUnchanged: true, dryRun, sourceVersion,
        };
      }
    }
    progress.stage = "affiliations";
    const { affiliations, unresolvedAffiliations } = await readAffiliations(values.affiliations, values.facilities);
    progress.stage = "matcher_index";
    const match = deps?.match
      ?? createDoctorPortalMatcher([...parseClinicalProviderDirectory(directoryArtifact).entries, ...readAthenaDirectoryEntries()]);
    progress.stage = "upsert";
    const { unsupported, skipped } = await streamCliniciansIntoDb({
      cliniciansFile: values.clinicians, sourceVersion, affiliations, match, prisma, progress, startedAt,
    });
    if (!progress.imported) throw new Error("No valid CMS clinicians found; check CSV headers.");
    if (progress.imported < minRows) {
      throw new Error(`CMS clinician count (${progress.imported}) is below --min-rows (${minRows}); skipping stale row cleanup.`);
    }
    progress.stage = "stale_delete";
    // A successful full snapshot replaces old locations; an interrupted or truncated run leaves old rows usable.
    const deletedStale = prisma ? await deleteStaleCmsDoctors(prisma, sourceVersion) : 0;
    return {
      imported: progress.imported, deduped: progress.deduped, unsupported, skipped, unresolvedAffiliations,
      deletedStale, skippedUnchanged: false, dryRun, sourceVersion,
    };
  } finally { await prisma?.$disconnect(); }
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

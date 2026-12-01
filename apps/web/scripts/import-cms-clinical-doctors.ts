// Offline public-data import. No downloads or external calls; dry runs never open Postgres.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Prisma } from "@prisma/client";
import { cleanPlaceText, cleanProviderName, cleanStreetLines, addressKey } from "../src/lib/clinical-records/provider-display";
import { normalizeDoctorText } from "../src/lib/clinical-records/doctor-query";
import { createDoctorPortalMatcher, type DoctorAffiliation } from "../src/lib/clinical-records/doctor-matching";
import { postalCentroid } from "../src/lib/clinical-records/postal-centroids";
import { readAthenaDirectoryEntries } from "../src/lib/clinical-records/athena-directory";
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
  for (const key of keys) if (row[key]?.trim()) return row[key]!.trim();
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

export async function importCmsDoctors(args: string[]) {
  const { values } = parseArgs({ args, options: {
    clinicians: { type: "string" }, affiliations: { type: "string" }, facilities: { type: "string" }, "dry-run": { type: "boolean" },
  }, strict: true });
  if (!values.clinicians) throw new Error("Expected --clinicians CSV [--affiliations CSV] [--facilities CSV] [--dry-run].");
  const { affiliations, unresolvedAffiliations } = await readAffiliations(values.affiliations, values.facilities);
  const sourceParts = await Promise.all([values.clinicians, values.affiliations, values.facilities].filter((file): file is string => Boolean(file)).map(fileDigest));
  const sourceVersion = `cms-${createHash("sha256").update(sourceParts.join(":" )).digest("hex")}`;
  const match = createDoctorPortalMatcher([...parseClinicalProviderDirectory(directoryArtifact).entries, ...readAthenaDirectoryEntries()]);
  const prisma = values["dry-run"] ? null : (await import("../src/lib/prisma")).getPrisma();
  let imported = 0, unsupported = 0, skipped = 0;
  let validatedHeaders = false;
  let batch: Prisma.ClinicalDoctorDirectoryCreateManyInput[] = [];
  const flush = async () => {
    if (prisma && batch.length) {
      const data = [...new Map(batch.map(row => [row.id, row])).values()];
      // Preparation and all file IO precede this short, database-only transaction.
      await prisma.$transaction(data.map(row => prisma.clinicalDoctorDirectory.upsert({
        where: { id: row.id }, create: row, update: row,
      })), { timeout: 10_000 });
    }
    batch = [];
  };
  try {
    for await (const row of readCmsCsv(values.clinicians)) {
      if (!validatedHeaders) {
        assertCmsClinicianHeaders(row);
        validatedHeaders = true;
      }
      const doctor = parseCmsClinician(row, sourceVersion);
      if (!doctor) { skipped++; continue; }
      const portalCandidates = match(doctor, affiliations.get(doctor.npi));
      if (!portalCandidates.length) unsupported++;
      batch.push({ ...doctor, portalCandidates }); imported++;
      if (batch.length >= 100) await flush();
    }
    await flush();
    if (!imported) throw new Error("No valid CMS clinicians found; check CSV headers.");
    // A successful full snapshot replaces old locations; an interrupted run leaves old rows usable.
    if (prisma) for (;;) {
      const stale = await prisma.clinicalDoctorDirectory.findMany({ where: { sourceVersion: { not: sourceVersion } }, select: { id: true }, take: 500 });
      if (!stale.length) break;
      await prisma.clinicalDoctorDirectory.deleteMany({ where: { id: { in: stale.map(row => row.id) }, sourceVersion: { not: sourceVersion } } });
    }
    return { imported, unsupported, skipped, unresolvedAffiliations, dryRun: Boolean(values["dry-run"]), sourceVersion };
  } finally { await prisma?.$disconnect(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  importCmsDoctors(process.argv.slice(2)).then(summary => console.log(JSON.stringify(summary))).catch(() => {
    console.error("CMS import failed. Check arguments, CSV format, and database availability."); process.exitCode = 1;
  });
}

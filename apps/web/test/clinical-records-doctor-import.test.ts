import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import {
  assertCmsDownloadUrl,
  CMS_DATASET_SPECS,
  resolveCmsDatasetDownload,
  resolveNppesMonthlyUrl,
} from "../scripts/fetch-cms-clinical-doctors";
import { DOCTOR_PORTAL_SYSTEM_BITS } from "../src/lib/clinical-records/doctor-matching";
import {
  assertCmsClinicianHeaders,
  createCmsCsvParser,
  createDoctorPortalMatcher,
  formatCmsImportError,
  importCmsDoctors,
  isRetryableCmsDbError,
  nppesCredential,
  parseCmsAffiliation,
  parseCmsClinician,
  parseCmsCsv,
  parseMinRowsArg,
  readNppesNames,
  withCmsDbRetry,
} from "../scripts/import-cms-clinical-doctors";
import { buildingKey, withoutEntitySuffix } from "../src/lib/clinical-records/provider-display";
import { normalizeDoctorText, parseDoctorQuery } from "../src/lib/clinical-records/doctor-query";
import { syntheticEpic, syntheticAthena } from "./clinical-doctor-fixtures";

const csv = '\uFEFFNPI,Provider First Name,Provider Last Name,Cred,Pri_spec,Facility Name,adr_ln_1,adr_ln_2,City/Town,State,ZIP Code\r\n'
  + '0000000001,MARIN,VALE,MD,INTERNAL MEDICINE,"COPPER BIRCH HEALTH",47 CEDAR ROAD,,SAMPLETON,MA,021080001\r\n';

const NPPES_COLUMNS = ["NPI", "Entity Type Code", "Replacement NPI", "Employer Identification Number (EIN)",
  "Provider Organization Name (Legal Business Name)", "Provider Last Name (Legal Name)", "Provider First Name",
  "Provider Middle Name", "Provider Name Prefix Text", "Provider Name Suffix Text", "Provider Credential Text",
  "Provider Other Organization Name"];
const nppesLine = (cells: string[]) => cells.map(value => `"${value.replaceAll('"', '""')}"`).join(",");
const nppesCsv = [
  nppesLine(NPPES_COLUMNS),
  nppesLine(["0000000001", "1", "", "", "", "VALE", "MARIN", "JUNIPER", "DR.", "", "M. D.", ""]),
  nppesLine(["0000000002", "2", "", "", "COPPER BIRCH HEALTH", "", "", "", "", "", "", ""]),
  nppesLine(["0000000003", "1", "", "", "", "WREN", "ELLIS", "", "", "", "DO", ""]),
].join("\r\n") + "\r\n";

/** A stored (uncompressed) zip, which the system unzip reads like the NPPES archive. */
function storedZip(files: Record<string, string>, options: { badCrc?: boolean } = {}): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text), fileName = Buffer.from(name), crc = (crc32(data) ^ (options.badCrc ? 1 : 0)) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(33, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(fileName.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(33, 14);
    entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(fileName.length, 28); entry.writeUInt32LE(offset, 42);
    parts.push(local, fileName, data); central.push(entry, fileName);
    offset += local.length + fileName.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22), count = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

describe("public CMS clinician import", () => {
  it("parses current CMS headers, leading zero ZIPs, and stable office identities", () => {
    const row = parseCmsCsv(csv)[0]!;
    const clinician = parseCmsClinician(row, "test-source")!;
    expect(clinician).toMatchObject({ npi: "0000000001", normalizedName: "marin vale", normalizedLastName: "vale",
      displayName: "Dr. Marin Vale, MD", practiceName: "Copper Birch Health", street: ["47 Cedar Road"], postalCode: "02108", state: "MA" });
    expect(clinician.latitude).toBeTypeOf("number");
    expect(parseCmsClinician({ ...row, adr_ln_1: "47 Cedar Rd", "Facility Name": "Copper Birch Health" }, "new-source")?.id).toBe(clinician.id);
    expect(parseCmsClinician({ ...row, adr_ln_1: "83 Pine Ave" }, "test-source")?.id).not.toBe(clinician.id);
    expect(parseCmsClinician({ ...row, NPI: "invalid" }, "test-source")).toBeNull();
  });

  it("streams escaped quotes and embedded newlines across arbitrary chunk boundaries", () => {
    const source = 'name,note\r\n"Synthetic, Clinic","line one\nline ""two"""\r\n';
    const parse = createCmsCsvParser();
    const rows = [...source].flatMap(character => parse(character));
    rows.push(...parse("", true));
    expect(rows).toEqual([{ name: "Synthetic, Clinic", note: 'line one\nline "two"' }]);
    expect(() => parseCmsCsv('a,b\n"bad')).toThrow();
    expect(() => parseCmsCsv('a,a\nx,y')).toThrow();
    expect(() => parseCmsCsv('a,b\nx')).toThrow();
    expect(() => parseCmsCsv(`a\n${"x".repeat(65_537)}`)).toThrow();
  });

  it("pre-matches exact normalized addresses and organization/location pairs for both vendors", () => {
    const match = createDoctorPortalMatcher([syntheticEpic, syntheticAthena]);
    const doctor = parseCmsClinician(parseCmsCsv(csv)[0]!, "test")!;
    expect(match({ ...doctor, street: ["47 Cedar Rd"], practiceName: null })[0]).toMatchObject({ providerDirectoryEntryId: syntheticEpic.id, matchBasis: "cms_address", confidence: "high" });
    expect(match({ ...doctor, street: [], practiceName: "Copper Birch Physicians" })[0]).toMatchObject({ matchBasis: "cms_org_name", confidence: "high" });
    expect(match({ ...doctor, street: [], city: null })[0]).toMatchObject({ matchBasis: "cms_org_name", confidence: "medium" });
    expect(match({ ...doctor, street: ["83 Pine Ave"], practiceName: null })[0]).toMatchObject({ providerDirectoryEntryId: syntheticAthena.id, matchBasis: "cms_address" });
    expect(match({ ...doctor, street: [], practiceName: "Silver Meadow Medicine" })[0]).toMatchObject({ providerDirectoryEntryId: syntheticAthena.id, matchBasis: "cms_org_name" });
    expect(match({ ...doctor, street: [], state: "OR" })).toEqual([]);
  });

  it("matches a building with the suite left out as medium, and practice names without legal suffixes", () => {
    expect(buildingKey(["3200 Example Rd NW", "Suite 150"], null, "GA", "30301")).toBe(buildingKey(["3200 Example Road NW"], null, "GA", "30301-4111"));
    expect(buildingKey(["10 Main St Unit B"], null, "MA", "02108")).toBe(buildingKey(["Ste 200", "10 Main Street, #4"], null, "MA", "02108"));
    expect(buildingKey(["10 Main St"], null, "MA", "02108")).not.toBe(buildingKey(["12 Main St"], null, "MA", "02108"));
    expect(buildingKey(["Suite 150"], null, "MA", "02108")).toBe("");
    for (const name of ["Lark Family Care, P.C.", "Lark Family Care PLLC", "Lark Family Care, Inc.", "Lark Family Care, S.C."]) {
      expect(withoutEntitySuffix(name)).toBe("Lark Family Care");
    }

    const match = createDoctorPortalMatcher([syntheticEpic, syntheticAthena]);
    const doctor = parseCmsClinician(parseCmsCsv(csv)[0]!, "test")!;
    const suite = { ...doctor, street: ["47 Cedar Rd", "Suite 150"], practiceName: null };
    // Another tenant of the same building is only a guess.
    expect(match(suite)).toEqual([{ providerDirectoryEntryId: syntheticEpic.id, matchBasis: "cms_address", confidence: "medium" }]);
    // The practice's own name, legal suffix and all, in the same city makes it certain.
    expect(match({ ...suite, practiceName: "Copper Birch Physicians, P.C." })[0])
      .toMatchObject({ providerDirectoryEntryId: syntheticEpic.id, confidence: "high" });
    expect(match({ ...doctor, street: [], practiceName: "Silver Meadow Medicine, PLLC" })[0])
      .toMatchObject({ providerDirectoryEntryId: syntheticAthena.id, matchBasis: "cms_org_name", confidence: "high" });
    expect(match({ ...suite, street: ["47 Cedar Rd", "Suite 150"], postalCode: "02109", city: "Hillstead" })).toEqual([]);
  });

  it("records which portal systems a doctor's candidates use, for ranking from the indexes", () => {
    const match = createDoctorPortalMatcher([syntheticEpic, syntheticAthena]);
    const doctor = parseCmsClinician(parseCmsCsv(csv)[0]!, "test")!;
    const epic = match({ ...doctor, street: ["47 Cedar Rd"], practiceName: null });
    const athena = match({ ...doctor, street: ["83 Pine Ave"], practiceName: null });
    expect(match.portalSystems(epic)).toBe(DOCTOR_PORTAL_SYSTEM_BITS["epic-fhir"]);
    expect(match.portalSystems(athena)).toBe(DOCTOR_PORTAL_SYSTEM_BITS["athena-fhir"]);
    expect(match.portalSystems([...epic, ...athena])).toBe(DOCTOR_PORTAL_SYSTEM_BITS["epic-fhir"] | DOCTOR_PORTAL_SYSTEM_BITS["athena-fhir"]);
    expect(match.portalSystems([])).toBe(0);
    expect(match.portalSystems([{ providerDirectoryEntryId: "epic-removed", matchBasis: "cms_address", confidence: "high" }])).toBe(0);
  });

  it("puts direct medium evidence ahead of hospital-affiliation guesses", () => {
    const match = createDoctorPortalMatcher([syntheticEpic, syntheticAthena]);
    const doctor = { ...parseCmsClinician(parseCmsCsv(csv)[0]!, "test")!, street: ["47 Cedar Rd", "Ste 9"], practiceName: null };
    const affiliation = parseCmsAffiliation({ NPI: doctor.npi, "Facility Affiliations Certification Number": "000123" },
      new Map([["000123", { name: syntheticAthena.brandName, state: "MA" }]]))!;
    expect(match(doctor, [affiliation]).map(candidate => candidate.matchBasis)).toEqual(["cms_address", "cms_facility_affiliation"]);
  });

  it("resolves CMS CCNs offline and retains unsupported offices with medium-only hospital evidence", () => {
    const match = createDoctorPortalMatcher([syntheticEpic]);
    const doctor = { ...parseCmsClinician(parseCmsCsv(csv)[0]!, "test")!, practiceName: "Independent Quartz Practice", street: ["99 Pebble Lane"] };
    expect(match(doctor)).toEqual([]);
    const row = { NPI: doctor.npi, "Facility Affiliations Certification Number": "000123" };
    expect(parseCmsAffiliation(row)).toBeNull();
    const affiliation = parseCmsAffiliation(row, new Map([["000123", { name: syntheticEpic.brandName, state: "MA" }]]))!;
    expect(match(doctor, [affiliation])).toEqual([{ providerDirectoryEntryId: syntheticEpic.id, matchBasis: "cms_facility_affiliation", confidence: "medium" }]);
    expect(match(doctor, [{ ...affiliation, state: "OR" }])).toEqual([]);
  });
  it("rejects affiliation-shaped CSV headers before importing or deleting clinicians", () => {
    expect(() => assertCmsClinicianHeaders({
      NPI: "0000000001", "Provider First Name": "MARIN", "Provider Last Name": "VALE",
      "Facility Affiliations Certification Number": "000123",
    })).toThrow(/CMS Doctors/u);
    expect(() => assertCmsClinicianHeaders(parseCmsCsv(csv)[0]!)).not.toThrow();
  });

  it("fills an initial or blank middle name and a blank credential from NPPES, never a different person", () => {
    const row = { ...parseCmsCsv(csv)[0]!, Cred: "", "Provider Middle Name": "J" };
    const names = new Map([["0000000001", { first: "MARIN", middle: "JUNIPER", last: "VALE", credential: nppesCredential("M. D.") }]]);
    const plain = parseCmsClinician(row, "test")!;
    const full = parseCmsClinician(row, "test", names)!;
    expect(plain).toMatchObject({ normalizedName: "marin j vale", displayName: "Marin J Vale", credentials: null });
    expect(full).toMatchObject({ normalizedName: "marin juniper vale", displayName: "Dr. Marin Juniper Vale, MD", credentials: "MD" });
    expect(full.id).toBe(plain.id);
    expect(parseCmsClinician({ ...row, "Provider Middle Name": "" }, "test", names)?.normalizedName).toBe("marin juniper vale");
    // CMS keeps a credential it has, and a middle name or initial that NPPES does not agree with.
    expect(parseCmsClinician({ ...row, Cred: "DO", "Provider Middle Name": "K" }, "test", names))
      .toMatchObject({ normalizedName: "marin k vale", credentials: "DO" });
    expect(parseCmsClinician(row, "test", new Map([["0000000001", { ...names.get("0000000001")!, first: "ELLIS" }]]))?.normalizedName)
      .toBe("marin j vale");
    expect(["M.D., Ph.D.", " m.d ", "D. O."].map(nppesCredential)).toEqual(["MD, PHD", "MD", "DO"]);
  });

  it("reads NPPES names for the requested NPIs only and fails closed on a bad archive", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "nppes-test-"));
    const zip = async (name: string, files: Record<string, string>, options?: { badCrc?: boolean }) => {
      const file = path.join(dir, name);
      await writeFile(file, storedZip(files, options));
      return file;
    };
    const member = "npidata_pfile_20050523-20261109.csv";
    try {
      const good = await zip("good.zip", { [member]: nppesCsv, "npidata_pfile_20050523-20261109_fileheader.csv": nppesLine(NPPES_COLUMNS) });
      expect(await readNppesNames(good, new Set(["0000000001", "0000000002", "0000000003"]))).toEqual({
        names: new Map([
          ["0000000001", { first: "MARIN", middle: "JUNIPER", last: "VALE", credential: "M. D." }],
          ["0000000003", { first: "ELLIS", middle: "", last: "WREN", credential: "DO" }],
        ]),
        found: 2,
      });
      // A listed clinician with neither a middle name nor a credential adds nothing, but still counts as listed.
      const bare = await zip("bare.zip", { [member]: [nppesLine(NPPES_COLUMNS), nppesLine(["0000000001", "1", "", "", "", "VALE", "MARIN", "", "", "", "", ""])].join("\n") });
      expect(await readNppesNames(bare, new Set(["0000000001"]))).toEqual({ names: new Map(), found: 1 });
      await expect(readNppesNames(await zip("header.zip", { [member]: nppesCsv.replace('"NPI"', '"ID"') }), new Set()))
        .rejects.toThrow(/header/u);
      await expect(readNppesNames(await zip("two.zip", { [member]: nppesCsv, "npidata_pfile_20261123-20261129.csv": nppesCsv }), new Set()))
        .rejects.toThrow(/exactly one/u);
      await expect(readNppesNames(await zip("crc.zip", { [member]: nppesCsv }, { badCrc: true }), new Set(["0000000001"])))
        .rejects.toThrow(/unzip cleanly/u);

      const clinicians = path.join(dir, "clinicians.csv");
      await writeFile(clinicians, csv, "utf8");
      const match = createDoctorPortalMatcher([syntheticEpic]);
      const run = (archive: string) => importCmsDoctors(["--clinicians", clinicians, "--nppes", archive, "--dry-run", "--min-rows", "1"], { match });
      expect(await run(good)).toMatchObject({ imported: 1, nppesFound: 1, nppesNames: 1 });
      expect(await run(bare)).toMatchObject({ imported: 1, nppesFound: 1, nppesNames: 0 });
      // An archive that names too few CMS clinicians is the wrong file, not a snapshot to publish.
      const other = await zip("other.zip", { [member]: [nppesLine(NPPES_COLUMNS), nppesLine(["0000000003", "1", "", "", "", "WREN", "ELLIS", "", "", "", "DO", ""])].join("\n") });
      await expect(run(other)).rejects.toThrow(/NPPES listed 0 of 1/u);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates --min-rows and enforces the minimum clinician floor on dry runs", async () => {
    expect(parseMinRowsArg(undefined)).toBe(0);
    expect(parseMinRowsArg("500000")).toBe(500_000);
    expect(() => parseMinRowsArg("-1")).toThrow(/min-rows/u);
    expect(() => parseMinRowsArg("abc")).toThrow(/min-rows/u);

    const dir = await mkdtemp(path.join(os.tmpdir(), "cms-doc-test-"));
    try {
      const file = path.join(dir, "clinicians.csv");
      await writeFile(file, csv, "utf8");
      const match = createDoctorPortalMatcher([syntheticEpic]);
      const ok = await importCmsDoctors(["--clinicians", file, "--dry-run", "--min-rows", "1"], { match });
      expect(ok).toMatchObject({ imported: 1, skipped: 0, dryRun: true, skippedUnchanged: false });
      await expect(importCmsDoctors(["--clinicians", file, "--dry-run", "--min-rows", "5"], { match }))
        .rejects.toThrow(/below --min-rows/u);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("finds the one monthly NPPES archive on the files page", () => {
    const page = (links: string[]) => links.map(link => `<a href='${link}'>file</a>`).join("\n");
    const monthly = "./NPPES_Data_Dissemination_November_2026_V2.zip";
    const others = ["./NPPES_Deactivated_NPI_Report_110926_V2.zip", "./NPPES_Data_Dissemination_112326_112926_Weekly_V2.zip"];
    expect(resolveNppesMonthlyUrl(page([monthly, ...others]))).toBe("https://download.cms.gov/nppes/NPPES_Data_Dissemination_November_2026_V2.zip");
    expect(resolveNppesMonthlyUrl(`<a href="${monthly}">a</a><a href="${monthly}">b</a>`)).toMatch(/November_2026_V2\.zip$/u);
    expect(() => resolveNppesMonthlyUrl(page(others))).toThrow(/found 0/u);
    expect(() => resolveNppesMonthlyUrl(page([monthly, "./NPPES_Data_Dissemination_December_2026_V2.zip"]))).toThrow(/found 2/u);
    expect(() => resolveNppesMonthlyUrl(page(["https://example.test/NPPES_Data_Dissemination_November_2026_V2.zip"]))).toThrow(/non-CMS/u);
  });

  it("allows only official HTTPS *.cms.gov download URLs from CMS metastore payloads", () => {
    const spec = CMS_DATASET_SPECS[0]!;
    expect(assertCmsDownloadUrl("https://data.cms.gov/provider-data/file.csv").hostname).toBe("data.cms.gov");
    expect(() => assertCmsDownloadUrl("http://data.cms.gov/provider-data/file.csv")).toThrow(/Refusing/u);
    expect(() => assertCmsDownloadUrl("https://data.cms.gov.example.test/file.csv")).toThrow(/Refusing/u);
    expect(() => assertCmsDownloadUrl("https://user:pass@data.cms.gov/file.csv")).toThrow(/Refusing/u);
    expect(() => assertCmsDownloadUrl("https://data.cms.gov:8443/file.csv")).toThrow(/Refusing/u);

    const resolved = resolveCmsDatasetDownload(spec, {
      modified: "2026-10-30",
      distribution: [{ downloadURL: "https://data.cms.gov/provider-data/DAC.csv", mediaType: "text/csv" }],
    });
    expect(resolved).toMatchObject({ key: "clinicians", datasetId: "mj5m-pzi6", modified: "2026-10-30" });
    expect(() => resolveCmsDatasetDownload(spec, { distribution: [] })).toThrow(/no downloadable CSV/u);
  });

  it("strips NUL bytes, deduplicates repeated enrollment rows, retries transient DB errors, and redacts raw errors", async () => {
    const nulRow = parseCmsClinician({ ...parseCmsCsv(csv)[0]!, "Facility Name": "COPPER\u0000 BIRCH HEALTH" }, "test");
    expect(nulRow?.practiceName).toBe("Copper Birch Health");

    const dir = await mkdtemp(path.join(os.tmpdir(), "cms-doc-dedupe-"));
    try {
      const file = path.join(dir, "clinicians.csv");
      await writeFile(file, `${csv}0000000001,MARIN,VALE,MD,INTERNAL MEDICINE,"COPPER BIRCH HEALTH",47 CEDAR ROAD,,SAMPLETON,MA,021080001\r\n`, "utf8");
      const summary = await importCmsDoctors(["--clinicians", file, "--dry-run"], { match: createDoctorPortalMatcher([syntheticEpic]) });
      expect(summary).toMatchObject({ imported: 1, deduped: 1, skipped: 0 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    let attempts = 0;
    const recovered = await withCmsDbRetry(async () => {
      attempts++;
      if (attempts < 3) throw Object.assign(new Error("Connection terminated unexpectedly"), { code: "57P01" });
      return "ok";
    }, [1, 1, 1]);
    expect(recovered).toBe("ok");
    expect(attempts).toBe(3);

    expect(isRetryableCmsDbError(Object.assign(new Error("constraint"), { code: "23514" }))).toBe(false);
    expect(isRetryableCmsDbError(Object.assign(new Error("raw"), { code: "57014" }))).toBe(true);
    expect(isRetryableCmsDbError(Object.assign(new Error("raw"), { code: "ECONNRESET" }))).toBe(true);

    const formatted = formatCmsImportError(
      Object.assign(new Error("postgres://secret:pass@host/db failed"), { name: "DatabaseError", code: "57014" }),
      { stage: "load", imported: 250_000, deduped: 120_000 },
    );
    expect(formatted).not.toContain("secret");
    expect(formatted).toContain('"stage":"load"');
    expect(formatted).toContain('"code":"57014"');

    vi.stubEnv("MURPH_DOCTOR_DIRECTORY_DB_URL", "");
    await expect(importCmsDoctors(["--clinicians", "unused.csv"])).rejects.toThrow(/MURPH_DOCTOR_DIRECTORY_DB_URL is required/u);
    vi.unstubAllEnvs();
  });
});

describe("doctor query normalization", () => {
  it.each(["Dr. Marin Vale", "marin vale md", "Vale, Marin", "Marín Vale, M.D."])("normalizes %s", query => {
    expect(parseDoctorQuery({ query })).toMatchObject({ name: "marin vale", lastName: "vale", externalSafe: true });
  });
  it("preserves valid two-letter surnames like Ma and Do", () => {
    expect(parseDoctorQuery({ query: "Dr. Elara Ma" })).toMatchObject({ name: "elara ma", lastName: "ma", state: "", externalSafe: true });
    expect(parseDoctorQuery({ query: "Elara Do" })).toMatchObject({ name: "elara do", lastName: "do", state: "", externalSafe: true });
    expect(parseDoctorQuery({ query: "Elara Do, DO" })).toMatchObject({ name: "elara do", lastName: "do", state: "", externalSafe: true });
  });
  it("separates trailing places/ZIPs without sending precise location", () => {
    expect(parseDoctorQuery({ query: "Marin Vale, Sampleton, MA 02108" })).toMatchObject({ name: "marin vale", city: "sampleton", state: "MA", postalCode: "02108" });
    expect(parseDoctorQuery({ query: "Marin Vale Sampleton MA" })).toMatchObject({ name: "marin vale", city: "sampleton", state: "MA" });
    expect(parseDoctorQuery({ query: "Marin Vale, Sampleton, md" })).toMatchObject({ name: "marin vale", city: "sampleton", state: "MD" });
    expect(parseDoctorQuery({ query: "Marin Vale, Sampleton" })).toMatchObject({ name: "marin vale", city: "sampleton" });
    expect(parseDoctorQuery({ query: "Marin Eliot Vale MD" })).toMatchObject({ name: "marin eliot vale", lastName: "vale", state: "" });
    expect(normalizeDoctorText("  MARÍN   VALE ")).toBe("marin vale");
  });
  it.each(["Marin Vale email person@example.test", "Marin Vale 555 0100", "my cancer doctor", "https://example.test/fhir", "Marin Vale my symptoms"])("rejects unsafe external query %s", query => {
    expect(parseDoctorQuery({ query }).externalSafe).toBe(false);
  });
});

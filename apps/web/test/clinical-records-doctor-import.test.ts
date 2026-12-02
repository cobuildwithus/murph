import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  assertCmsDownloadUrl,
  CMS_DATASET_SPECS,
  resolveCmsDatasetDownload,
} from "../scripts/fetch-cms-clinical-doctors";
import {
  assertCmsClinicianHeaders,
  createCmsCsvParser,
  createDoctorPortalMatcher,
  formatCmsImportError,
  importCmsDoctors,
  isRetryableCmsDbError,
  parseCmsAffiliation,
  parseCmsClinician,
  parseCmsCsv,
  parseMinRowsArg,
  withCmsDbRetry,
} from "../scripts/import-cms-clinical-doctors";
import { normalizeDoctorText, parseDoctorQuery } from "../src/lib/clinical-records/doctor-query";
import { syntheticEpic, syntheticAthena } from "./clinical-doctor-fixtures";

const csv = '\uFEFFNPI,Provider First Name,Provider Last Name,Cred,Pri_spec,Facility Name,adr_ln_1,adr_ln_2,City/Town,State,ZIP Code\r\n'
  + '0000000001,MARIN,VALE,MD,INTERNAL MEDICINE,"COPPER BIRCH HEALTH",47 CEDAR ROAD,,SAMPLETON,MA,021080001\r\n';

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

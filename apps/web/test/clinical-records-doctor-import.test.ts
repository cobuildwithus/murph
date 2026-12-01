import { describe, expect, it } from "vitest";
import { assertCmsClinicianHeaders, createCmsCsvParser, parseCmsCsv, parseCmsClinician, parseCmsAffiliation, createDoctorPortalMatcher } from "../scripts/import-cms-clinical-doctors";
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

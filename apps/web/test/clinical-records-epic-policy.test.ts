import registrationEvidence from "@/src/lib/clinical-records/epic-registration.v1.json";
import { describe, expect, it } from "vitest";
import { clinicalFhirRetrievalSliceSchema } from "@murphai/clinical-records";
import baseline from "./fixtures/clinical-records-query-baseline.json";

import {
  EPIC_ACQUISITION_POLICY,
  EPIC_AUTOMATIC_REGISTRATION_APIS,
  EPIC_AUTOMATIC_QUERIES,
  EPIC_AUTOMATIC_RESOURCE_TYPES,
  EPIC_BETA_RESOURCE_TYPES,
  buildEpicBetaInitialFhirPageUrl,
  buildEpicBetaRetrievalPlan,
  buildEpicDailyRetrievalPlan,
  buildEpicBetaRetrievalQueryFingerprintInput,
  buildEpicBetaSmartResourceScope,
  buildEpicBinarySmartResourceScope,
  buildEpicMediaSmartResourceScope,
  epicBinaryReadIsGranted,
  epicMediaReadIsGranted,
} from "@/src/lib/clinical-records/epic-policy";

const EXACT_EPIC_REGISTRATION_API_NAMES = [
  "AllergyIntolerance.Search (Patient Chart) (R4)",
  "Binary.Read (Clinical Notes) (R4)",
  "CarePlan.Search (Longitudinal) (R4)",
  "CareTeam.Search (Longitudinal CareTeam) (R4)",
  "Condition.Search (Encounter Diagnosis) (R4)",
  "Condition.Search (Problems) (R4)",
  "Device.Search (Implants) (R4)",
  "DiagnosticReport.Search (Results) (R4)",
  "DocumentReference.Search (Clinical Notes) (R4)",
  "Encounter.Read (Patient Chart) (R4)",
  "Encounter.Search (Patient Chart) (R4)",
  "FamilyMemberHistory.Search (R4)",
  "Goal.Search (Patient) (R4)",
  "Immunization.Search (Patient Chart) (R4)",
  "Location.Read (Organizational Directory) (R4)",
  "MedicationDispense.Search (Fill Status) (R4)",
  "Medication.Read (Organization Med List) (R4)",
  "MedicationRequest.Read (Signed Medication Order) (R4)",
  "MedicationRequest.Search (Signed Medication Order) (R4)",
  "Observation.Read (Assessments) (R4)",
  "Observation.Read (Labs) (R4)",
  "Observation.Search (Assessments) (R4)",
  "Observation.Search (Labs) (R4)",
  "Observation.Search (SDOH Assessments) (R4)",
  "Observation.Search (Social History) (R4)",
  "Observation.Search (Vital Signs) (R4)",
  "Organization.Read (Organizational Directory) (R4)",
  "Patient.Read (Demographics) (R4)",
  "Practitioner.Read (Organizational Directory) (R4)",
  "PractitionerRole.Read (Organizational Directory) (R4)",
  "Procedure.Search (Orders) (R4)",
  "Procedure.Search (Surgeries) (R4)",
  "Procedure.Search (Patient-Reported Surgical History) (R4)",
  "Provenance.Read (R4)",
  "ServiceRequest.Read (Orders) (R4)",
  "ServiceRequest.Search (Orders) (R4)",
  "Specimen.Read (Patient Chart) (R4)",
  "DocumentReference.Search (Radiology Results) (R4)",
  "DocumentReference.Search (External CCDA) (R4)",
  "DocumentReference.Search (Outside Record - Clinical Notes) (R4)",
  "Observation.Search (Outside Record Vital Signs) (R4)",
  "Binary.Read (External CCDA) (R4)",
  "Binary.Read (Outside Record - Clinical Notes) (R4)",
  "Binary.Read (Radiology Results) (R4)",
  "Binary.Read (Labs) (R4)",
  "Binary.Read (Generated CDAs) (R4)",
  "Binary.Read (Patient-Entered Questionnaires) (R4)",
  "Binary.Read (Correspondences) (R4)",
  "Binary.Read (Handoff) (R4)",
  "Binary.Read (Minimum Data Set) (R4)",
  "DocumentReference.Search (Labs) (R4)",
  "DocumentReference.Search (Generated CDAs) (R4)",
  "DocumentReference.Search (Patient-Entered Questionnaires) (R4)",
  "DocumentReference.Search (Correspondences) (R4)",
  "DocumentReference.Search (Handoff) (R4)",
  "DocumentReference.Search (Minimum Data Set) (R4)",
  "Binary.Read (Document Information) (R4)",
  "DocumentReference.Search (Document Information) (R4)",
  "Binary.Read (Clinical References) (R4)",
  "DocumentReference.Search (Clinical References) (R4)",
  "Binary.Read (HIS) (R4)",
  "DocumentReference.Search (HIS) (R4)",
  "Binary.Read (OASIS) (R4)",
  "DocumentReference.Search (OASIS) (R4)",
  "Binary.Read (IRF-PAI) (R4)",
  "DocumentReference.Search (IRF-PAI) (R4)",
  "Binary.Read (Advance Directive) (R4)",
  "DocumentReference.Search (Advance Directive) (R4)",
  "Media.Read (Study) (R4)",
  "Binary.Read (Study) (R4)",
] as const;

describe("Epic Clinical Records acquisition policy", () => {
  it("defaults to reviewed automatically distributed queries while keeping labs and supported history", () => {
    const plan = buildEpicBetaRetrievalPlan({ frozenAt: new Date("2026-09-15T12:00:00Z"),
      pageCount: "100", resourceTypes: EPIC_BETA_RESOURCE_TYPES });
    const ids = plan.slices.map((slice) => slice.queryScopeId);
    expect(ids).toHaveLength(25);
    expect(EPIC_AUTOMATIC_QUERIES.filter(query => query.operation === "search")).toHaveLength(24);
    expect(ids).toContain("laboratory-observations");
    expect(ids).toContain("diagnostic-reports");
    expect(ids).toContain("document-references-notes");
    expect(ids).toContain("document-references-summaries");
    expect(ids).toContain("medication-requests");
    expect(ids).toContain("condition-problem-list");
    expect(ids).toContain("procedure-surgeries");
    expect(ids).not.toContain("procedure-surgical-history");
    expect(ids).not.toContain("family-member-history");
    expect(ids).not.toContain("document-references-imaging");
    expect(ids).toContain("document-references-outside-notes");
    expect(ids).not.toContain("document-references-advance-directive");
    expect(EPIC_AUTOMATIC_RESOURCE_TYPES).not.toContain("FamilyMemberHistory");
    expect(plan.slices.every((slice) => slice.coverage === "whole-family")).toBe(true);
  });

  it("accounts for the full registration catalog and requires explicit Epic USCDI-v3 registration eligibility", () => {
    expect(registrationEvidence.apis.map(({ key, name }) => ({ key, name })))
      .toEqual(EPIC_ACQUISITION_POLICY.registrationApis.map(({ key, epicCatalogName }) => ({ key, name: epicCatalogName })));
    expect(new Set(registrationEvidence.apis.map((api) => api.apiId)).size).toBe(registrationEvidence.apis.length);
    for (const api of registrationEvidence.apis) {
      expect(api.automaticDistribution).toBe(api.registrationAutoDownloadTypes.includes("USCDIv3") && api.appendixName !== null);
    }
    expect(EPIC_AUTOMATIC_REGISTRATION_APIS).toHaveLength(44);
    const eligibleKeys = new Set(EPIC_AUTOMATIC_REGISTRATION_APIS.map((api) => api.key));
    expect(EPIC_AUTOMATIC_QUERIES.every((query) => query.registrationApiKeys.every((key) => eligibleKeys.has(key)))).toBe(true);
    for (const key of ["binary-read-labs", "binary-read-clinical-notes", "binary-read-generated-cdas", "binary-read-outside-clinical-notes", "binary-read-study", "media-read-study"]) {
      expect(eligibleKeys.has(key)).toBe(true);
    }
    for (const key of ["binary-read-radiology-results", "binary-read-advance-directive"]) {
      expect(eligibleKeys.has(key)).toBe(false);
    }
  });

  it.each([
    ["document-references-imaging", "DocumentReference", "imaging-result"],
    ["document-references-external-ccda", "DocumentReference", "external-ccda"],
    ["document-references-outside-notes", "DocumentReference", "external-clinical-note"],
    ["outside-vital-sign-observations", "Observation", "external-vital-signs"],
    ["document-references-summaries", "DocumentReference", "summary-document"],
    ["document-references-questionnaires", "DocumentReference", "questionnaire-response"],
    ["document-references-correspondence", "DocumentReference", "correspondence"],
    ["document-references-handoff", "DocumentReference", "handoff"],
    ["document-references-assessments", "DocumentReference", "MDS"],
    ["document-references-document-information", "DocumentReference", "document-information"],
    ["document-references-clinical-references", "DocumentReference", "clinical-reference"],
    ["document-references-his", "DocumentReference", "HIS"],
    ["document-references-oasis", "DocumentReference", "OASIS"],
    ["document-references-irf-pai", "DocumentReference", "IRFPAI"],
    ["document-references-advance-directive", "DocumentReference", "42348-3"],
    ["document-references-irf-pai-hyphenated", "DocumentReference", "IRF-PAI"],

  ])("requests the patient-bound lifetime %s variant", (queryScopeId, resourceType, category) => {
    const plan = buildEpicBetaRetrievalPlan({ hospitalApprovedImports: true,
      frozenAt: new Date("2026-09-10T12:00:00Z"), pageCount: "100", resourceTypes: [resourceType],
    });
    const slice = requireSlice(plan, queryScopeId);
    expect(slice.coverage).toBe("whole-family");
    expect(buildEpicBetaInitialFhirPageUrl({
      fhirBaseUrl: "https://fhir.example.test/FHIR/R4",
      pageCount: "100", patientId: "patient-1", retrievalSlice: slice,
    }).href).toBe(`https://fhir.example.test/FHIR/R4/${resourceType}?patient=patient-1&category=${category}&_count=100`);
    expect(buildEpicBetaSmartResourceScope({
      resourceType, permissionVersion: "v2",
    })).toBe(`patient/${resourceType}.s`);
  });

  it("includes lab documents sharing the clinical-note query and MDS assessments", () => {
    expect(EPIC_ACQUISITION_POLICY.queries.find((query) => query.queryScopeId === "document-references-notes")?.registrationApiKeys)
      .toContain("document-reference-search-labs");
    const plan = buildEpicBetaRetrievalPlan({ hospitalApprovedImports: true, frozenAt: new Date("2026-09-10T12:00:00Z"), pageCount: "100", resourceTypes: ["DocumentReference"] });
    expect(buildEpicBetaInitialFhirPageUrl({
      fhirBaseUrl: "https://fhir.example.test/FHIR/R4", pageCount: "100", patientId: "patient-1",
      retrievalSlice: requireSlice(plan, "document-references-assessments"),
    }).href).toBe("https://fhir.example.test/FHIR/R4/DocumentReference?patient=patient-1&category=MDS&_count=100");
  });

  it("requires an explicit patient Media read grant for supporting diagnostic images", () => {
    expect(buildEpicMediaSmartResourceScope({ permissionVersion: "v1" })).toBe("patient/Media.read");
    expect(buildEpicMediaSmartResourceScope({ permissionVersion: "v2" })).toBe("patient/Media.r");
    for (const scope of ["patient/Media.read", "patient/Media.r", "patient/Media.rs", "patient/*.read", "patient/*.r"]) {
      expect(epicMediaReadIsGranted([scope])).toBe(true);
    }
    for (const scope of ["patient/DiagnosticReport.rs", "patient/Binary.r", "patient/Media.s", "user/Media.read", "system/*.read"]) {
      expect(epicMediaReadIsGranted([scope])).toBe(false);
    }
    expect(epicMediaReadIsGranted([])).toBe(false);
    expect(EPIC_BETA_RESOURCE_TYPES).not.toContain("Media");
  });

  it("keeps document body read permission separate from primary resource coverage", () => {
    expect(buildEpicBinarySmartResourceScope({ permissionVersion: "v1" })).toBe("patient/Binary.read");
    expect(buildEpicBinarySmartResourceScope({ permissionVersion: "v2" })).toBe("patient/Binary.r");
    for (const scope of ["patient/Binary.read", "patient/Binary.r", "patient/Binary.rs", "patient/*.read", "patient/*.r"]) {
      expect(epicBinaryReadIsGranted([scope])).toBe(true);
    }
    for (const scope of ["patient/DocumentReference.rs", "patient/Binary.s", "user/Binary.read", "system/*.read", "patient/Binary.horse"]) {
      expect(epicBinaryReadIsGranted([scope])).toBe(false);
    }
    expect(epicBinaryReadIsGranted([])).toBe(false);
    expect(EPIC_BETA_RESOURCE_TYPES).not.toContain("Binary");
  });

  it("activates every primary longitudinal query in a stable execution order", () => {
    const active = EPIC_ACQUISITION_POLICY.queries;

    expect(EPIC_ACQUISITION_POLICY.requestedBaseScopes).toEqual([
      "fhirUser",
      "launch/patient",
      "openid",
    ]);
    expect(EPIC_ACQUISITION_POLICY.queries).toHaveLength(40);
    expect(active.map((query) => query.queryScopeId)).toEqual([
      "patient-demographics",
      "laboratory-observations",
      "diagnostic-reports",
      "allergies",
      "care-plans",
      "care-teams",
      "condition-encounter-diagnoses",
      "condition-problem-list",
      "device-implants",
      "document-references-notes",
      "encounters",
      "family-member-history",
      "immunizations",
      "medication-dispenses",
      "medication-requests",
      "observation-assessments",
      "observation-sdoh-assessments",
      "observation-social-history",
      "procedure-orders",
      "procedure-surgeries",
      "procedure-surgical-history",
      "provider-goals",
      "service-requests",
      "vital-sign-observations",
      "document-references-imaging",
      "document-references-external-ccda",
      "document-references-outside-notes",
      "outside-vital-sign-observations",
      "document-references-summaries",
      "document-references-questionnaires",
      "document-references-correspondence",
      "document-references-handoff",
      "document-references-assessments",
      "document-references-document-information",
      "document-references-clinical-references",
      "document-references-his",
      "document-references-oasis",
      "document-references-irf-pai",
      "document-references-advance-directive",
      "document-references-irf-pai-hyphenated",

    ]);
    expect(new Set(active.map((query) => query.resourceType))).toEqual(
      new Set(EPIC_BETA_RESOURCE_TYPES),
    );

  });

  it("deduplicates SMART permissions while preserving all query variants", () => {
    expect(EPIC_BETA_RESOURCE_TYPES).toEqual([
      "Patient",
      "Observation",
      "DiagnosticReport",
      "AllergyIntolerance",
      "CarePlan",
      "CareTeam",
      "Condition",
      "Device",
      "DocumentReference",
      "Encounter",
      "FamilyMemberHistory",
      "Immunization",
      "MedicationDispense",
      "MedicationRequest",
      "Procedure",
      "Goal",
      "ServiceRequest",
    ]);
    expect(EPIC_BETA_RESOURCE_TYPES.map((resourceType) =>
      buildEpicBetaSmartResourceScope({ permissionVersion: "v2", resourceType })
    )).toEqual([
      "patient/Patient.r",
      "patient/Observation.s",
      "patient/DiagnosticReport.s",
      "patient/AllergyIntolerance.s",
      "patient/CarePlan.s",
      "patient/CareTeam.s",
      "patient/Condition.s",
      "patient/Device.s",
      "patient/DocumentReference.s",
      "patient/Encounter.s",
      "patient/FamilyMemberHistory.s",
      "patient/Immunization.s",
      "patient/MedicationDispense.s",
      "patient/MedicationRequest.s",
      "patient/Procedure.s",
      "patient/Goal.s",
      "patient/ServiceRequest.s",
    ]);
    const plan = buildEpicBetaRetrievalPlan({ hospitalApprovedImports: true,
      frozenAt: new Date("2026-07-21T12:00:00.000Z"),
      pageCount: "100",
      resourceTypes: EPIC_BETA_RESOURCE_TYPES,
    });
    expect(plan.slices).toHaveLength(40);
    expect(plan.slices.filter((slice) => slice.coverage === "whole-family"))
      .toHaveLength(40);
    expect(plan.slices.filter((slice) => slice.coverage === "bounded-window"))
      .toHaveLength(0);
    expect(plan.slices.map((slice) =>
      [slice.queryScopeId, slice.resourceType, slice.coverage, slice.sliceId].join(":")
    )).toEqual([
      "patient-demographics:Patient:whole-family:whole",
      "laboratory-observations:Observation:whole-family:whole",
      "diagnostic-reports:DiagnosticReport:whole-family:whole",
      "allergies:AllergyIntolerance:whole-family:whole",
      "care-plans:CarePlan:whole-family:whole",
      "care-teams:CareTeam:whole-family:whole",
      "condition-encounter-diagnoses:Condition:whole-family:whole",
      "condition-problem-list:Condition:whole-family:whole",
      "device-implants:Device:whole-family:whole",
      "document-references-notes:DocumentReference:whole-family:whole",
      "encounters:Encounter:whole-family:whole",
      "family-member-history:FamilyMemberHistory:whole-family:whole",
      "immunizations:Immunization:whole-family:whole",
      "medication-dispenses:MedicationDispense:whole-family:whole",
      "medication-requests:MedicationRequest:whole-family:whole",
      "observation-assessments:Observation:whole-family:whole",
      "observation-sdoh-assessments:Observation:whole-family:whole",
      "observation-social-history:Observation:whole-family:whole",
      "procedure-orders:Procedure:whole-family:whole",
      "procedure-surgeries:Procedure:whole-family:whole",
      "procedure-surgical-history:Procedure:whole-family:whole",
      "provider-goals:Goal:whole-family:whole",
      "service-requests:ServiceRequest:whole-family:whole",
      "vital-sign-observations:Observation:whole-family:whole",
      "document-references-imaging:DocumentReference:whole-family:whole",
      "document-references-external-ccda:DocumentReference:whole-family:whole",
      "document-references-outside-notes:DocumentReference:whole-family:whole",
      "outside-vital-sign-observations:Observation:whole-family:whole",
      "document-references-summaries:DocumentReference:whole-family:whole",
      "document-references-questionnaires:DocumentReference:whole-family:whole",
      "document-references-correspondence:DocumentReference:whole-family:whole",
      "document-references-handoff:DocumentReference:whole-family:whole",
      "document-references-assessments:DocumentReference:whole-family:whole",
      "document-references-document-information:DocumentReference:whole-family:whole",
      "document-references-clinical-references:DocumentReference:whole-family:whole",
      "document-references-his:DocumentReference:whole-family:whole",
      "document-references-oasis:DocumentReference:whole-family:whole",
      "document-references-irf-pai:DocumentReference:whole-family:whole",
      "document-references-advance-directive:DocumentReference:whole-family:whole",
      "document-references-irf-pai-hyphenated:DocumentReference:whole-family:whole",

    ]);
    const urls = plan.slices.map((retrievalSlice) => buildEpicBetaInitialFhirPageUrl({
      fhirBaseUrl: "https://fhir.example.test/FHIR/R4",
      pageCount: "100",
      patientId: "patient-1",
      retrievalSlice,
    }).toString());
    // The two surgical variants share Epic's category and now have identical lifetime queries.
    expect(new Set(urls).size).toBe(39);

    const patientSlice = requireSlice(plan, "patient-demographics");
    expect(buildEpicBetaInitialFhirPageUrl({
      fhirBaseUrl: "https://fhir.example.test/FHIR/R4",
      pageCount: "100",
      patientId: "patient/with spaces",
      retrievalSlice: patientSlice,
    }).toString()).toBe(
      "https://fhir.example.test/FHIR/R4/Patient/patient%2Fwith%20spaces",
    );
    const laboratorySlice = requireSlice(plan, "laboratory-observations");
    expect(buildEpicBetaInitialFhirPageUrl({
      fhirBaseUrl: "https://fhir.example.test/FHIR/R4",
      pageCount: "100",
      patientId: "patient-1",
      retrievalSlice: laboratorySlice,
    }).toString()).toBe(
      "https://fhir.example.test/FHIR/R4/Observation?patient=patient-1&category=laboratory&_count=100",
    );
    expect(buildEpicBetaRetrievalQueryFingerprintInput({
      pageCount: "100",
      queryScopeId: "diagnostic-reports",
    })).toBe("epic-fhir-r4:DiagnosticReport:search:patient:_count=100:v1");
  });

  it("requests available lifetime history without a lower or upper date cutoff", () => {
    for (const frozenAt of [new Date("2026-07-21T12:00:00Z"), new Date("2030-01-01T00:00:00Z")]) {
      const plan = buildEpicBetaRetrievalPlan({ hospitalApprovedImports: true, frozenAt, pageCount: "100", resourceTypes: EPIC_BETA_RESOURCE_TYPES });
      for (const retrievalSlice of plan.slices) {
        expect(retrievalSlice.coverage).toBe("whole-family");
        const url = buildEpicBetaInitialFhirPageUrl({
          fhirBaseUrl: "https://fhir.example.test/FHIR/R4", pageCount: "100", patientId: "patient-1", retrievalSlice,
        });
        for (const parameter of ["period", "date", "issued"]) expect(url.searchParams.has(parameter)).toBe(false);
      }
    }
  });

  it("resumes already-frozen bounded runs without changing their search identity", () => {
    const bounded = baseline.filter((row) => row.slice.coverage === "bounded-window");
    expect(bounded).toHaveLength(9);
    for (const row of bounded) {
      const retrievalSlice = clinicalFhirRetrievalSliceSchema.parse(row.slice);
      expect(buildEpicBetaInitialFhirPageUrl({
        fhirBaseUrl: "https://fhir.example.test/FHIR/R4", pageCount: "100", patientId: "patient-1", retrievalSlice,
      }).href).toBe(row.url);
    }
  });

  it("pins the exact current Epic portal registration names", () => {
    expect(
      EPIC_ACQUISITION_POLICY.registrationApis.map((api) => api.epicCatalogName),
    ).toEqual(EXACT_EPIC_REGISTRATION_API_NAMES);
  });

  it("preserves query fingerprints and scopes while expanding date coverage across grants", () => {
    for (const resourceTypes of [EPIC_BETA_RESOURCE_TYPES, ["Patient", "Observation", "Condition"]]) {
      const plan = buildEpicBetaRetrievalPlan({ hospitalApprovedImports: true,
        frozenAt: new Date("2026-07-21T12:00:00.000Z"), pageCount: "100", resourceTypes,
      });
      expect(plan.slices.filter((slice) => baseline.some((row) => row.slice.queryScopeId === slice.queryScopeId && row.slice.queryScopeId !== "care-plans")).map((slice) => ({
        slice,
        url: buildEpicBetaInitialFhirPageUrl({
          fhirBaseUrl: "https://fhir.example.test/FHIR/R4", pageCount: "100", patientId: "patient-1", retrievalSlice: slice,
        }).href,
        scope: buildEpicBetaSmartResourceScope({ resourceType: slice.resourceType, permissionVersion: "v2" }),
      }))).toEqual(baseline.filter((row) => row.slice.queryScopeId !== "care-plans" && resourceTypes.some((type) => type === row.slice.resourceType)).map((row) => {
        const url = new URL(row.url);
        for (const parameter of ["period", "date", "issued"]) url.searchParams.delete(parameter);
        const { from: _from, to: _to, ...slice } = row.slice;
        return { ...row, slice: { ...slice, coverage: "whole-family", sliceId: "whole" }, url: url.href };
      }));
    }
  });
});

function requireSlice(
  plan: ReturnType<typeof buildEpicBetaRetrievalPlan>,
  queryScopeId: string,
) {
  const slice = plan.slices.find((candidate) => candidate.queryScopeId === queryScopeId);
  if (!slice) throw new TypeError(`Missing test retrieval slice ${queryScopeId}.`);
  return slice;
}


it("asks for the whole history on every daily check, since Epic ignores date windows", () => {
  const now = new Date("2026-09-17T12:00:00.000Z");
  const previous = buildEpicBetaRetrievalPlan({ frozenAt: now, pageCount: "100", resourceTypes: ["Patient", "Observation", "DocumentReference"] });
  const daily = buildEpicDailyRetrievalPlan(previous)!;
  expect(daily.slices.map((slice) => slice.queryScopeId)).toEqual(previous.slices.map((slice) => slice.queryScopeId));
  // A stable slice identity lets an unchanged page match yesterday's.
  expect(daily.slices.every((slice) => slice.coverage === "whole-family" && slice.sliceId === "whole")).toBe(true);
  expect(buildEpicDailyRetrievalPlan(daily)).toEqual(daily);
  for (const retrievalSlice of daily.slices) {
    const url = buildEpicBetaInitialFhirPageUrl({ fhirBaseUrl: "https://fhir.example.test/FHIR/R4", pageCount: "100", patientId: "patient-1", retrievalSlice });
    for (const parameter of ["period", "date", "issued"]) expect(url.searchParams.has(parameter)).toBe(false);
  }
});


it("includes Epic's required longitudinal care-plan category", () => {
  const plan = buildEpicBetaRetrievalPlan({ frozenAt: new Date("2026-09-17T12:00:00Z"), pageCount: "100", resourceTypes: ["CarePlan"] });
  const url = buildEpicBetaInitialFhirPageUrl({ fhirBaseUrl: "https://fhir.example.test/FHIR/R4", pageCount: "100", patientId: "patient-1", retrievalSlice: requireSlice(plan, "care-plans") });
  expect(url.searchParams.get("category")).toBe("38717003");
  expect(buildEpicBetaRetrievalQueryFingerprintInput({ pageCount: "100", queryScopeId: "care-plans" })).toContain("category=38717003");
});

it("preserves the request identity of care-plan runs frozen before the category fix", () => {
  const original = baseline.find((row) => row.slice.queryScopeId === "care-plans")!;
  expect(buildEpicBetaInitialFhirPageUrl({ fhirBaseUrl: "https://fhir.example.test/FHIR/R4", pageCount: "100", patientId: "patient-1", retrievalSlice: clinicalFhirRetrievalSliceSchema.parse(original.slice) }).href).toBe(original.url);
});

it("upgrades legacy care-plan queries for new daily runs without rewriting the frozen run", () => {
  const legacy = clinicalFhirRetrievalSliceSchema.parse(
    baseline.find((row) => row.slice.queryScopeId === "care-plans")!.slice,
  );
  let previous = {
    schemaVersion: "murph.clinical-retrieval-plan.v1" as const,
    slices: [legacy],
  };
  for (let check = 0; check < 3; check++) {
    previous = buildEpicDailyRetrievalPlan(previous)!;
    expect(previous.slices).toHaveLength(1);
    expect(previous.slices[0]?.queryScopeId).toBe(legacy.queryScopeId);
    const request = buildEpicBetaInitialFhirPageUrl({
      fhirBaseUrl: "https://fhir.example.test/FHIR/R4",
      pageCount: "100",
      patientId: "synthetic-patient",
      retrievalSlice: previous.slices[0]!,
    });
    expect(request.searchParams.get("category")).toBe("38717003");
    expect(previous.slices[0]?.queryFingerprint).not.toBe(legacy.queryFingerprint);
  }
  const frozenRequest = buildEpicBetaInitialFhirPageUrl({
    fhirBaseUrl: "https://fhir.example.test/FHIR/R4",
    pageCount: "100",
    patientId: "synthetic-patient",
    retrievalSlice: legacy,
  });
  expect(frozenRequest.searchParams.has("category")).toBe(false);
});

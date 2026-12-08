import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { APPLE_HEALTH_CLINICAL_BODY_BYTES } from "@murphai/clinical-records/apple-health";
import { hashClinicalFhirBaseUrl, hashClinicalFhirPatientId } from "@murphai/clinical-records";
import { initializeVault } from "@murphai/core";
import { importAppleHealthClinicalBatch, importClinicalFhirSnapshot } from "@murphai/vault-usecases/clinical-records";

const mocks = vi.hoisted(() => ({
  requireActiveHostedMemberAuthFromBearerToken: vi.fn(),
  requireHostedMemberAuthFromBearerToken: vi.fn(),
  assertHostedNativeMemberAuthCurrentTx: vi.fn(),
  assertHostedLaunchRequiredConsentGranted: vi.fn(),
  assertClinicalProcessorAdmission: vi.fn(),
  hasClinicalProcessorApprovals: vi.fn(),
  lockHostedMemberRow: vi.fn(),
  readActiveHostedDomainRootEnvelopeOrThrow: vi.fn(),
  unwrapHostedDomainRootForWebByRootKeyId: vi.fn(),
  readHostedExecutionControlClientIfConfigured: vi.fn(),
  appendHostedMailboxEnvelopeWithPreparedCryptoTx: vi.fn(),
  runWithPreparedHostedMailboxItemAppendCrypto: vi.fn(),
  signalHostedMailboxAppendRuntime: vi.fn(),
  requireHostedRuntimeCallbackTx: vi.fn(),
  lockHostedRuntimeOwnerRowTx: vi.fn(),
  retireHostedRuntimeTx: vi.fn(),
  requireHostedCloudflareCallbackRequest: vi.fn(),
  requireClinicalRecordsRuntimeWriteFence: vi.fn(),
  readHostedRuntimeCallbackAuthority: vi.fn(),
  prisma: {} as Record<string, unknown>,
}));

vi.mock("@/src/lib/hosted-onboarding/request-auth", () => ({
  requireActiveHostedMemberAuthFromBearerToken: mocks.requireActiveHostedMemberAuthFromBearerToken,
  requireHostedMemberAuthFromBearerToken: mocks.requireHostedMemberAuthFromBearerToken,
}));
vi.mock("@/src/lib/better-auth/native-auth", () => ({
  assertHostedNativeMemberAuthCurrentTx: mocks.assertHostedNativeMemberAuthCurrentTx,
}));
vi.mock("@/src/lib/legal/consent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/src/lib/legal/consent")>();
  return {
    ...actual,
    assertHostedLaunchRequiredConsentGranted: mocks.assertHostedLaunchRequiredConsentGranted,
  };
});
vi.mock("@/src/lib/clinical-records/processor-registry", () => ({
  assertClinicalProcessorAdmission: mocks.assertClinicalProcessorAdmission,
  hasClinicalProcessorApprovals: mocks.hasClinicalProcessorApprovals,
}));
vi.mock("@/src/lib/hosted-onboarding/shared", () => ({
  HOSTED_ONBOARDING_TRANSACTION_OPTIONS: {},
  lockHostedMemberRow: mocks.lockHostedMemberRow,
}));
vi.mock("@/src/lib/hosted-crypto/domain-root-store", () => ({
  readActiveHostedDomainRootEnvelopeOrThrow: mocks.readActiveHostedDomainRootEnvelopeOrThrow,
  unwrapHostedDomainRootForWebByRootKeyId: mocks.unwrapHostedDomainRootForWebByRootKeyId,
}));
vi.mock("@/src/lib/hosted-execution/control", () => ({
  readHostedExecutionControlClientIfConfigured: mocks.readHostedExecutionControlClientIfConfigured,
}));
vi.mock("@/src/lib/hosted-mailbox/store", () => ({
  appendHostedMailboxEnvelopeWithPreparedCryptoTx: mocks.appendHostedMailboxEnvelopeWithPreparedCryptoTx,
  runWithPreparedHostedMailboxItemAppendCrypto: mocks.runWithPreparedHostedMailboxItemAppendCrypto,
}));
vi.mock("@/src/lib/hosted-orchestration/signal-runtime", () => ({
  signalHostedMailboxAppendRuntime: mocks.signalHostedMailboxAppendRuntime,
}));
vi.mock("@/src/lib/hosted-execution/runtime-owner", () => ({
  requireHostedRuntimeCallbackTx: mocks.requireHostedRuntimeCallbackTx,
  lockHostedRuntimeOwnerRowTx: mocks.lockHostedRuntimeOwnerRowTx,
  retireHostedRuntimeTx: mocks.retireHostedRuntimeTx,
}));
vi.mock("@/src/lib/hosted-execution/runtime-owner-tx", () => ({
  lockHostedRuntimeOwnerRowTx: mocks.lockHostedRuntimeOwnerRowTx,
  retireHostedRuntimeTx: mocks.retireHostedRuntimeTx,
}));
vi.mock("@/src/lib/hosted-execution/cloudflare-callback-auth", () => ({
  requireHostedCloudflareCallbackRequest: mocks.requireHostedCloudflareCallbackRequest,
}));
vi.mock("@/src/lib/clinical-records/runtime-write-fence", () => ({
  requireClinicalRecordsRuntimeWriteFence: mocks.requireClinicalRecordsRuntimeWriteFence,
}));
vi.mock("@/src/lib/hosted-execution/runtime-write-fence", () => ({
  readHostedRuntimeCallbackAuthority: mocks.readHostedRuntimeCallbackAuthority,
}));
vi.mock("@/src/lib/prisma", () => ({
  getPrisma: () => mocks.prisma,
}));

import { POST as enrollPost } from "@/app/api/device-sync/companion/clinical-records/enrollment/route";
import { DELETE as enrollmentDelete } from "@/app/api/device-sync/companion/clinical-records/enrollment/[enrollmentId]/route";
import { POST as uploadPost } from "@/app/api/device-sync/companion/clinical-records/route";
import { GET as batchGet } from "@/app/api/device-sync/companion/clinical-records/batches/[batchId]/route";
import { POST as runtimeReadPost } from "@/app/api/internal/clinical-records/runtime/apple-batches/read/route";
import { POST as runtimeAckPost } from "@/app/api/internal/clinical-records/runtime/apple-batches/ack/route";
import { readCompanionSources } from "@/src/lib/clinical-records/companion-sources";

const MEMBER_ID = "member_apple_1";
const ROOT_KEY = randomBytes(32);
const SOURCE_BUNDLE_HASH = createHash("sha256").update("com.apple.Health").digest("hex");
const PATIENT_ID_HASH = hashClinicalFhirPatientId("patient-1");

function makeAuth(memberId = MEMBER_ID) {
  return { member: { id: memberId }, sessionId: "sess_1" };
}

function makeBatchPayload(enrollmentId: string, batchId: string, value = 98, fhirBaseUrlHash?: string) {
  return JSON.stringify({
    schemaVersion: 1,
    enrollmentId,
    batchId,
    clinicalType: "labResultRecord",
    chart: { sourceBundleHash: SOURCE_BUNDLE_HASH, patientIdHash: PATIENT_ID_HASH, fhirBaseUrlHash },
    records: [{
      release: "R4",
      resourceJson: JSON.stringify({
        resourceType: "Observation",
        id: "obs-1",
        status: "final",
        meta: { lastUpdated: "2026-11-01T10:00:00Z" },
        subject: { reference: "Patient/patient-1" },
        category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "laboratory" }] }],
        code: { text: "Glucose" },
        effectiveDateTime: "2026-11-01T09:00:00Z",
        valueQuantity: { value, unit: "mg/dL" },
      }),
    }],
  });
}

describe("Apple Health clinical records companion intake and runtime handoff", () => {
  let enrollmentRow: Record<string, unknown> | null;
  let batchRow: Record<string, unknown> | null;
  let charts: Set<string>;
  let stagedBlobs: Map<string, Uint8Array>;
  let workspaceVersion: bigint;
  let storageClient: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("MURPH_APPLE_CLINICAL_UPLOAD_ENABLED", "1");
    enrollmentRow = null;
    batchRow = null;
    charts = new Set();
    stagedBlobs = new Map();
    workspaceVersion = 5n;

    storageClient = {
      beginClinicalBatch: vi.fn(async (_uid: string, stageId: string) => `upload_${stageId}`),
      stageClinicalBatch: vi.fn(async (_uid: string, stageId: string, _uploadId: string, bytes: Uint8Array) => {
        stagedBlobs.set(stageId, new Uint8Array(bytes));
      }),
      readClinicalBatch: vi.fn(async (_uid: string, stageId: string) => {
        const bytes = stagedBlobs.get(stageId);
        return bytes ? Buffer.from(bytes).toString("base64") : null;
      }),
      deleteClinicalBatch: vi.fn(async (_uid: string, stageId: string) => {
        stagedBlobs.delete(stageId);
      }),
      purgeRuntimeResource: vi.fn(async () => undefined),
    };

    mocks.requireActiveHostedMemberAuthFromBearerToken.mockResolvedValue(makeAuth());
    mocks.requireHostedMemberAuthFromBearerToken.mockResolvedValue(makeAuth());
    mocks.assertHostedNativeMemberAuthCurrentTx.mockResolvedValue(undefined);
    mocks.assertHostedLaunchRequiredConsentGranted.mockResolvedValue(undefined);
    mocks.assertClinicalProcessorAdmission.mockResolvedValue(undefined);
    mocks.hasClinicalProcessorApprovals.mockResolvedValue(true);
    mocks.lockHostedMemberRow.mockResolvedValue(undefined);
    mocks.readActiveHostedDomainRootEnvelopeOrThrow.mockResolvedValue({ rootKeyId: "rk_1" });
    mocks.unwrapHostedDomainRootForWebByRootKeyId.mockResolvedValue({ rootKey: ROOT_KEY });
    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue(storageClient);
    mocks.appendHostedMailboxEnvelopeWithPreparedCryptoTx.mockResolvedValue(undefined);
    mocks.runWithPreparedHostedMailboxItemAppendCrypto.mockImplementation(async ({ append }: { append: (p: unknown) => Promise<unknown> }) => append({}));
    mocks.signalHostedMailboxAppendRuntime.mockResolvedValue(undefined);
    mocks.requireHostedRuntimeCallbackTx.mockResolvedValue({ appleClinicalEnrollmentId: null, attemptId: "att_1", generation: 1n });
    mocks.lockHostedRuntimeOwnerRowTx.mockResolvedValue(null);
    mocks.retireHostedRuntimeTx.mockResolvedValue(undefined);
    mocks.requireHostedCloudflareCallbackRequest.mockResolvedValue(MEMBER_ID);
    mocks.requireClinicalRecordsRuntimeWriteFence.mockImplementation(() => ({ workspaceVersion: workspaceVersion.toString() }));
    mocks.readHostedRuntimeCallbackAuthority.mockReturnValue({ attemptId: "att_1", generation: "1" });

    const tx = {
      hostedMember: {
        findFirst: vi.fn(async () => ({ id: MEMBER_ID })),
        findUniqueOrThrow: vi.fn(async () => ({ clinicalRecordMessageMode: "normal" })),
      },
      hostedWorkspace: {
        findUnique: vi.fn(async () => ({ version: workspaceVersion })),
      },
      hostedRuntimeOwner: {
        update: vi.fn(async () => undefined),
      },
      hostedRuntimePutDrain: {
        count: vi.fn(async () => 0),
        create: vi.fn(async () => undefined),
        deleteMany: vi.fn(async () => ({ count: 1 })),
      },
      hostedMailboxItem: {
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      clinicalRecordConnection: {
        findMany: vi.fn(async () => []),
      },
      appleClinicalEnrollment: {
        findUnique: vi.fn(async () => enrollmentRow ? { ...enrollmentRow, _count: { charts: charts.size } } : null),
        upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => {
          if (!enrollmentRow) {
            enrollmentRow = {
              ...create,
              connectedAt: new Date("2026-12-01T10:00:00Z"),
              lastCheckedAt: null,
              lastActivityAt: null,
              lastState: "ready",
              lastAddedCount: null,
            };
          }
          return { enrollmentId: enrollmentRow.enrollmentId };
        }),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          enrollmentRow = { ...enrollmentRow, ...data };
          return enrollmentRow;
        }),
        delete: vi.fn(async () => {
          enrollmentRow = null;
          charts.clear();
        }),
      },
      appleClinicalChart: {
        upsert: vi.fn(async ({ create }: { create: { chartKey: string } }) => {
          charts.add(create.chartKey);
        }),
      },
      appleClinicalBatch: {
        findUnique: vi.fn(async ({ where }: { where: { memberId_batchId: { memberId: string; batchId: string } } }) => {
          if (batchRow && batchRow.memberId === where.memberId_batchId.memberId && batchRow.batchId === where.memberId_batchId.batchId) {
            return batchRow;
          }
          return null;
        }),
        findFirst: vi.fn(async ({ where }: { where: { status?: string; enrollmentId?: string } }) => {
          if (batchRow && batchRow.status === where.status && batchRow.enrollmentId === where.enrollmentId) {
            return { batchId: batchRow.batchId };
          }
          return null;
        }),
        findMany: vi.fn(async () => (batchRow && batchRow.status === "revoked" && batchRow.stageId ? [batchRow] : [])),
        count: vi.fn(async () => (batchRow && batchRow.status === "queued" ? 1 : 0)),
        aggregate: vi.fn(async () => ({
          _count: batchRow && batchRow.status === "queued" ? 1 : 0,
          _sum: { byteLength: batchRow && batchRow.status === "queued" ? (batchRow.byteLength as number) : 0 },
        })),
        upsert: vi.fn(async ({ create, update }: { create: Record<string, unknown>; update: Record<string, unknown> }) => {
          batchRow = batchRow ? { ...batchRow, ...update } : { ...create };
          return batchRow;
        }),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          batchRow = { ...batchRow, ...data };
          return batchRow;
        }),
        updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          if (batchRow) batchRow = { ...batchRow, ...data };
          return { count: batchRow ? 1 : 0 };
        }),
      },
    };
    Object.assign(mocks.prisma, {
      ...tx,
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("gates enrollment behind the rollout flag and creates/reuses one enrollment per member", async () => {
    vi.stubEnv("MURPH_APPLE_CLINICAL_UPLOAD_ENABLED", "0");
    const gated = await enrollPost(new Request("https://app.example.test/api/device-sync/companion/clinical-records/enrollment", {
      method: "POST", body: "{}", headers: { "content-type": "application/json" },
    }));
    expect(gated.status).toBe(503);

    vi.stubEnv("MURPH_APPLE_CLINICAL_UPLOAD_ENABLED", "1");
    const invalid = await enrollPost(new Request("https://app.example.test/api/device-sync/companion/clinical-records/enrollment", {
      method: "POST", body: JSON.stringify({ extra: true }), headers: { "content-type": "application/json" },
    }));
    expect(invalid.status).toBe(400);

    const first = await enrollPost(new Request("https://app.example.test/api/device-sync/companion/clinical-records/enrollment", {
      method: "POST", body: "{}", headers: { "content-type": "application/json" },
    }));
    expect(first.status).toBe(200);
    const { enrollmentId } = await first.json();
    expect(enrollmentId).toMatch(/^[0-9a-f-]{36}$/u);

    const second = await enrollPost(new Request("https://app.example.test/api/device-sync/companion/clinical-records/enrollment", {
      method: "POST", body: "{}", headers: { "content-type": "application/json" },
    }));
    expect(await second.json()).toEqual({ enrollmentId });
  });

  it.each([0, 1])("projects the frozen addition count %i through checkpoint, batch receipt and companion source", async created => {
    const enrollRes = await enrollPost(new Request("https://app.example.test/api/device-sync/companion/clinical-records/enrollment", {
      method: "POST", body: "{}", headers: { "content-type": "application/json" },
    }));
    const { enrollmentId } = await enrollRes.json();
    const batchId = randomUUID();
    const fhirBaseUrlHash = hashClinicalFhirBaseUrl("https://slateharbor.example/r4");
    const payload = makeBatchPayload(enrollmentId, batchId, 98, fhirBaseUrlHash);
    const fact = JSON.parse(JSON.parse(payload).records[0].resourceJson);

    const badCt = await uploadPost(new Request("https://app.example.test/api/device-sync/companion/clinical-records", {
      method: "POST", body: payload, headers: { "content-type": "text/plain" },
    }));
    expect(badCt.status).toBe(400);

    const huge = await uploadPost(new Request("https://app.example.test/api/device-sync/companion/clinical-records", {
      method: "POST", body: "x".repeat(APPLE_HEALTH_CLINICAL_BODY_BYTES + 1), headers: { "content-type": "application/json" },
    }));
    expect(huge.status).toBe(413);

    const queued = await uploadPost(new Request("https://app.example.test/api/device-sync/companion/clinical-records", {
      method: "POST", body: payload, headers: { "content-type": "application/json" },
    }));
    expect(queued.status).toBe(202);
    expect(await queued.json()).toEqual({ batchId, status: "queued" });
    expect(storageClient.stageClinicalBatch).toHaveBeenCalledTimes(1);

    const replay = await uploadPost(new Request("https://app.example.test/api/device-sync/companion/clinical-records", {
      method: "POST", body: payload, headers: { "content-type": "application/json" },
    }));
    expect(replay.status).toBe(202);
    expect(storageClient.stageClinicalBatch).toHaveBeenCalledTimes(1);

    const conflict = await uploadPost(new Request("https://app.example.test/api/device-sync/companion/clinical-records", {
      method: "POST", body: makeBatchPayload(enrollmentId, batchId, 110, fhirBaseUrlHash), headers: { "content-type": "application/json" },
    }));
    expect(conflict.status).toBe(409);

    const sourcesWhileQueued = await readCompanionSources(makeAuth() as never);
    expect(sourcesWhileQueued.sources).toMatchObject([{
      id: enrollmentId, name: "Apple Health", kind: "apple_health", state: "getting_records", chartCount: 0, subtitle: "0 charts",
    }]);

    const eventId = batchRow!.mailboxItemId as string;
    const readRes = await runtimeReadPost(new Request("https://app.example.test/api/internal/clinical-records/runtime/apple-batches/read", {
      method: "POST",
      body: JSON.stringify({ batchId, enrollmentId, eventId, includeBody: true }),
      headers: { "content-type": "application/json" },
    }));
    expect(readRes.status).toBe(200);
    const readJson = await readRes.json();
    expect(readJson.state).toBe("staged");
    const bytes = Buffer.from(readJson.body, "base64");
    expect(bytes.toString("utf8") === payload).toBe(true);

    const vaultRoot = await mkdtemp(path.join(tmpdir(), "clinical-web-pair-"));
    onTestFinished(() => rm(vaultRoot, { recursive: true, force: true }));
    await initializeVault({ vaultRoot, timezone: "UTC" });
    const runId = randomUUID();
    const slice = { coverage: "whole-family" as const, queryFingerprint: "c".repeat(64), resourceType: "Observation" as const,
      queryScopeId: "labs", sliceId: "whole" };
    const direct = () => importClinicalFhirSnapshot({
      vaultRoot, connectionId: "synthetic-direct", retrievalJobId: runId + "-batch-0", batch: { runId, index: 0 }, generation: 1,
      assertCurrent: async () => {}, evidenceRepresentation: "original-json-v1", fetchedAt: readJson.acceptedAt,
      fhirBaseUrlHash, patientIdHash: PATIENT_ID_HASH, sourceSystem: "epic-fhir", retrievalProtocol: "query-slices-v2",
      requestedScopes: [], grantedScopes: [], retrievalSlices: [slice], completedRetrievalSlices: [],
      pages: [{ ...slice, content: JSON.stringify({ resourceType: "Bundle", entry: [{ resource: fact }] }) }],
    });
    if (created === 0) expect((await direct()).canonical.createdCount).toBe(1);
    const { snapshot, skipped, r4 } = await importAppleHealthClinicalBatch({
      vaultRoot, acceptedAt: readJson.acceptedAt, expectedBatchId: batchId, body: bytes, assertCurrent: async () => {},
    });
    expect(snapshot?.canonical.createdCount).toBe(created);
    const paired = created === 1 ? await direct() : snapshot!;
    expect(paired.canonical.createdCount).toBe(0);
    expect(paired.receipt.witnesses?.length).toBe(1);

    // Ack before workspace checkpoint version advances must fail with 409 CLINICAL_CHECKPOINT_REQUIRED.
    const { createdCount, supersededCount, retractedCount } = snapshot!.canonical;
    const outcome = { status: "complete" as const, ...skipped, r4, reviewed: snapshot!.reviewDecisionCount,
      created: createdCount, superseded: supersededCount, retracted: retractedCount };
    const prematureAck = await runtimeAckPost(new Request("https://app.example.test/api/internal/clinical-records/runtime/apple-batches/ack", {
      method: "POST",
      body: JSON.stringify({ batchId, enrollmentId, eventId, outcome }),
      headers: { "content-type": "application/json" },
    }));
    expect(prematureAck.status).toBe(409);

    workspaceVersion = 6n;
    const ackRes = await runtimeAckPost(new Request("https://app.example.test/api/internal/clinical-records/runtime/apple-batches/ack", {
      method: "POST",
      body: JSON.stringify({ batchId, enrollmentId, eventId, outcome }),
      headers: { "content-type": "application/json" },
    }));
    expect(ackRes.status).toBe(200);
    expect(storageClient.deleteClinicalBatch).toHaveBeenCalledTimes(1);

    const receiptRes = await batchGet(new Request(`https://app.example.test/api/device-sync/companion/clinical-records/batches/${batchId}`), {
      params: Promise.resolve({ batchId }),
    });
    expect(receiptRes.status).toBe(200);
    expect(await receiptRes.json()).toEqual({ batchId, ...outcome });

    const sourcesAfterAck = await readCompanionSources(makeAuth() as never);
    expect(sourcesAfterAck.sources).toMatchObject([{
      id: enrollmentId, name: "Apple Health", kind: "apple_health", state: created ? "ready" : "nothing_new", chartCount: 1, subtitle: "1 chart",
      lastImport: { addedCount: created, labResultCount: null },
    }]);
  });

  it("rejects non-UUID receipt lookup with 404 and disables active enrollment cleanly", async () => {
    const badId = await batchGet(new Request("https://app.example.test/api/device-sync/companion/clinical-records/batches/not-a-uuid"), {
      params: Promise.resolve({ batchId: "not-a-uuid" }),
    });
    expect(badId.status).toBe(404);

    const enrollRes = await enrollPost(new Request("https://app.example.test/api/device-sync/companion/clinical-records/enrollment", {
      method: "POST", body: "{}", headers: { "content-type": "application/json" },
    }));
    const { enrollmentId } = await enrollRes.json();

    const wrongId = await enrollmentDelete(new Request("https://app.example.test/api/device-sync/companion/clinical-records/enrollment/00000000-0000-4000-8000-000000000000", {
      method: "DELETE",
    }), { params: Promise.resolve({ enrollmentId: "00000000-0000-4000-8000-000000000000" }) });
    expect(wrongId.status).toBe(409);

    const okDelete = await enrollmentDelete(new Request(`https://app.example.test/api/device-sync/companion/clinical-records/enrollment/${enrollmentId}`, {
      method: "DELETE",
    }), { params: Promise.resolve({ enrollmentId }) });
    expect(okDelete.status).toBe(204);
    expect(enrollmentRow).toBeNull();
  });
});

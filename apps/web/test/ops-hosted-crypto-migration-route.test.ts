import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET, POST } from "../app/api/ops/hosted-crypto-migration/route";
import { hostedOnboardingError } from "../src/lib/hosted-onboarding/errors";
import { localCryptoEnv } from "./support/local-crypto-env";

const origin = "https://www.withmurph.ai";
const endpoint = origin + "/api/ops/hosted-crypto-migration";
const mocks = vi.hoisted(() => ({
  session: vi.fn(), query: vi.fn(), transaction: vi.fn(), resign: vi.fn(), rotate: vi.fn(), rewrap: vi.fn(), runtimeRewrap: vi.fn(),
}));
vi.mock("../src/lib/hosted-onboarding/app-session", () => ({ requireActiveHostedAppSessionFromRequest: mocks.session }));
vi.mock("../src/lib/hosted-onboarding/runtime", () => ({ getHostedOnboardingEnvironment: () => ({ publicBaseUrl: origin }) }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({ $queryRaw: mocks.query, $transaction: mocks.transaction }) }));
vi.mock("../src/lib/hosted-crypto/domain-root-store", async (load) => ({
  ...await load<typeof import("../src/lib/hosted-crypto/domain-root-store")>(),
  resignHostedDomainRootEnvelopesBatch: mocks.resign, rotateHostedDomainRootsToActiveRecipientBatch: mocks.rotate,
  rewrapKmsReadableHostedDomainRootsToActiveRecipientsBatch: mocks.rewrap,
  rewrapDecryptOnlyRuntimeHostedDomainRootsBatch: mocks.runtimeRewrap,
}));

const post = (body: unknown, source: string | null = origin) => POST(new Request(endpoint, {
  method: "POST", headers: source ? { Origin: source } : {}, body: JSON.stringify(body),
}));
const operation = "resign-authority-batch";

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("HOSTED_OPS_MEMBER_IDS", "synthetic-operator");
  mocks.session.mockResolvedValue({ member: { id: "synthetic-operator" } });
});
afterEach(() => vi.unstubAllEnvs());

describe("hosted crypto migration route", () => {
  it.each([401, 404])("gates reads and mutations before accessing crypto or the database (%i)", async (status) => {
    if (status === 401) mocks.session.mockRejectedValue(hostedOnboardingError({ code: "AUTH_REQUIRED", httpStatus: 401, message: "Sign in." }));
    else mocks.session.mockResolvedValue({ member: { id: "synthetic-viewer" } });
    for (const res of [await GET(new Request(endpoint)), await post({ operation })]) {
      expect(res.status).toBe(status);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.resign).not.toHaveBeenCalled();
  });

  it.each([null, "https://other.invalid"])("rejects missing and foreign origins", async (source) => {
    expect((await post({ operation }, source)).status).toBe(403);
    expect(mocks.resign).not.toHaveBeenCalled();
  });

  it.each([
    null, [], {}, { operation: "noop" }, { operation, prisma: {} }, { operation, userId: "private" },
    { operation, limit: 0 }, { operation, limit: 51 }, { operation, limit: 1.5 }, { operation, limit: "1" },
    { operation, limit: null }, { operation, afterId: "" }, { operation, afterId: null }, { operation, afterId: "a".repeat(129) },
  ])("rejects invalid command bodies", async body => {
    expect((await post(body)).status).toBe(400);
    expect(mocks.resign).not.toHaveBeenCalled();
  });

  it("limits the input stream to 4096 bytes", async () => {
    expect((await post({ operation, afterId: "x".repeat(4096) })).status).toBe(413);
    expect(mocks.resign).not.toHaveBeenCalled();
  });

  it("returns only public config metadata and database aggregates", async () => {
    const config = localCryptoEnv();
    for (const [key, value] of Object.entries(config)) vi.stubEnv(key, value);
    // A readiness read only needs the public configuration.
    vi.stubEnv("HOSTED_CRYPTO_LOCAL_AUTHORITY_SIGN_PRIVATE_KEY_PEM", undefined);
    vi.stubEnv("HOSTED_CRYPTO_LOCAL_KMS_WRAP_KEY", undefined);
    const counts = { readableMissingRequiredWrapCount: 0, readableMalformedEnvelopeCount: 0, readableNonMlDsaAuthorityCount: 2, readableNonMlKemRecipientWrapCount: 1,
      activeStaleAutomationWrapCount: 1, decryptOnlyRuntimeLegacyWrapCount: 0 };
    mocks.transaction.mockResolvedValue([[], [], [counts]]);
    const response = await GET(new Request(endpoint));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      env: "test", authority: { keyVersionName: config.HOSTED_CRYPTO_GCP_AUTHORITY_SIGN_KEY_VERSION, alg: "GCP-KMS-ML-DSA-65" },
      recipients: { cloudflareAutomation: { keyId: config.HOSTED_CRYPTO_CLOUDFLARE_AUTOMATION_KEY_ID, alg: "ML-KEM-768" }, teeRuntime: null, recovery: null },
      authorityCounts: [], recipientWrapCounts: [], readiness: { ...counts, activeConfigReady: true, readyForHardCut: false },
    });
  });

  it.each([
    ["resign-authority-batch", mocks.resign, { resigned: 1, conflicts: 0, nextCursor: "c1" }, { resigned: 1, conflicts: 0, nextAfterId: "c1" }],
    ["rotate-active-recipient-batch", mocks.rotate, { rotated: 1, conflicts: 1, nextCursor: "c2" }, { rotated: 1, conflicts: 1, nextAfterId: "c2" }],
    ["rewrap-decrypt-only-runtime-batch", mocks.runtimeRewrap, { scanned: 1, rewrapped: 1, skipped: 0, conflicts: 0, nextAfterId: "c4" },
      { scanned: 1, rewrapped: 1, skipped: 0, conflicts: 0, nextAfterId: "c4" }],
    ["rewrap-kms-readable-batch", mocks.rewrap, { scanned: 2, rewrapped: 1, skipped: 1, conflicts: 0, nextAfterId: "c3" },
      { scanned: 2, rewrapped: 1, skipped: 1, conflicts: 0, nextAfterId: "c3" }],
  ] as const)("dispatches %s and returns only its page", async (op, batch, result, expected) => {
    batch.mockResolvedValue({ ...result, memberId: "synthetic-internal-id" });
    const response = await post({ operation: op, afterId: "c0", limit: 2 });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ operation: op, ...expected });
    expect(batch).toHaveBeenCalledWith(expect.objectContaining({ afterId: "c0", limit: 2 }));
  });

  it("contains provider and database errors at the operational boundary", async () => {
    mocks.resign.mockRejectedValue(hostedOnboardingError({ code: "PRIVATE", message: "synthetic provider diagnostic", httpStatus: 500 }));
    const res = await post({ operation });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: { code: "INTERNAL_ERROR", message: "Internal error." } });
    expect(mocks.resign).toHaveBeenCalledWith(expect.objectContaining({ limit: 25 }));
  });
});

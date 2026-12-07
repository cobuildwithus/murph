import { createHash } from "node:crypto";

import { COMPANION_FILE_MAX_BYTES, type HostedExecutionWake } from "@murphai/hosted-execution/contracts";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  appendHostedStagedUploadMailboxEnvelopeTx: vi.fn(),
  assertCurrentCompanionUploadAuthorityTx: vi.fn(),
  assertHostedHistoricalLaunchConsentGranted: vi.fn(),
  assertPreparedHostedMemberDirectRouteTx: vi.fn(),
  countRecentHostedMailboxItems: vi.fn(),
  deleteMealPhoto: vi.fn(),
  getPrisma: vi.fn(),
  prepareCurrentHostedMemberDirectRoute: vi.fn(),
  readHostedAiUsageGate: vi.fn(),
  readHostedExecutionControlClientIfConfigured: vi.fn(),
  readHostedMailboxWakeAfterDedupeLockTx: vi.fn(),
  readHostedMailboxWakeByDedupeKey: vi.fn(),
  requireActiveHostedMemberAuthFromBearerToken: vi.fn(),
  runWithFreshHostedDomainRootUnwrapCache: vi.fn(),
  runWithHostedDomainRootProviderCallsDisabled: vi.fn(),
  runWithPreparedHostedMailboxItemAppendCrypto: vi.fn(),
  signalHostedMailboxAppendRuntime: vi.fn(),
  stageMealPhoto: vi.fn(),
}));

vi.mock("@/src/lib/device-sync/companion-upload-request", async (original) => ({
  ...await original<typeof import("@/src/lib/device-sync/companion-upload-request")>(),
  assertCurrentCompanionUploadAuthorityTx: mocks.assertCurrentCompanionUploadAuthorityTx,
}));
vi.mock("@/src/lib/hosted-onboarding/request-auth", () => ({
  requireActiveHostedMemberAuthFromBearerToken: mocks.requireActiveHostedMemberAuthFromBearerToken,
}));
vi.mock("@/src/lib/legal/consent", async (original) => ({
  ...await original<typeof import("@/src/lib/legal/consent")>(),
  assertHostedHistoricalLaunchConsentGranted: mocks.assertHostedHistoricalLaunchConsentGranted,
}));
vi.mock("@/src/lib/hosted-routing/member-direct-route", () => ({
  assertPreparedHostedMemberDirectRouteTx: mocks.assertPreparedHostedMemberDirectRouteTx,
  prepareCurrentHostedMemberDirectRoute: mocks.prepareCurrentHostedMemberDirectRoute,
}));
vi.mock("@/src/lib/hosted-execution/usage-allowance", () => ({
  readHostedAiUsageGate: mocks.readHostedAiUsageGate,
}));
vi.mock("@/src/lib/hosted-execution/control", () => ({
  readHostedExecutionControlClientIfConfigured: mocks.readHostedExecutionControlClientIfConfigured,
}));
vi.mock("@/src/lib/hosted-crypto/domain-root-unwrap-cache", () => ({
  runWithFreshHostedDomainRootUnwrapCache: mocks.runWithFreshHostedDomainRootUnwrapCache,
  runWithHostedDomainRootProviderCallsDisabled: mocks.runWithHostedDomainRootProviderCallsDisabled,
}));
vi.mock("@/src/lib/hosted-mailbox/store", () => ({
  appendHostedStagedUploadMailboxEnvelopeTx: mocks.appendHostedStagedUploadMailboxEnvelopeTx,
  countRecentHostedMailboxItems: mocks.countRecentHostedMailboxItems,
  readHostedMailboxWakeAfterDedupeLockTx: mocks.readHostedMailboxWakeAfterDedupeLockTx,
  readHostedMailboxWakeByDedupeKey: mocks.readHostedMailboxWakeByDedupeKey,
  runWithPreparedHostedMailboxItemAppendCrypto: mocks.runWithPreparedHostedMailboxItemAppendCrypto,
}));
vi.mock("@/src/lib/hosted-orchestration/signal-runtime", () => ({
  signalHostedMailboxAppendRuntime: mocks.signalHostedMailboxAppendRuntime,
}));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: mocks.getPrisma }));

const MEMBER_ID = "member_synthetic_lab";
const KEY = "5b0c1f3e-8d2a-4c7b-9e61-2f4a8b7c6d10";
const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n%%EOF\n");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);
const DIRECT_ROUTE = { channel: "telegram", threadId: "tg_thread_synthetic" } as const;

let route: typeof import("../app/api/clinical-records/companion/lab-results/route");
let mailbox: Map<string, HostedExecutionWake>;
let stagedCount: number;

describe("POST /api/clinical-records/companion/lab-results", () => {
  beforeAll(async () => {
    route = await import("../app/api/clinical-records/companion/lab-results/route");
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mailbox = new Map();
    stagedCount = 0;
    const transaction = vi.fn(async (operation: (tx: object) => unknown) => operation({}));
    mocks.getPrisma.mockReturnValue({ $transaction: transaction });
    mocks.requireActiveHostedMemberAuthFromBearerToken.mockResolvedValue({ member: { id: MEMBER_ID } });
    mocks.assertHostedHistoricalLaunchConsentGranted.mockResolvedValue(undefined);
    mocks.assertCurrentCompanionUploadAuthorityTx.mockResolvedValue(undefined);
    mocks.countRecentHostedMailboxItems.mockResolvedValue(0);
    mocks.readHostedAiUsageGate.mockResolvedValue({ allowed: true });
    mocks.prepareCurrentHostedMemberDirectRoute.mockResolvedValue({
      contactLookupKey: null, directRoute: DIRECT_ROUTE, memberId: MEMBER_ID,
    });
    mocks.assertPreparedHostedMemberDirectRouteTx.mockResolvedValue(undefined);
    mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue({
      deleteMealPhoto: mocks.deleteMealPhoto,
      stageMealPhoto: mocks.stageMealPhoto,
    });
    mocks.stageMealPhoto.mockImplementation(async (input: { bytes: Uint8Array; sha256: string }) => ({
      byteLength: input.bytes.byteLength,
      mealPhotoKey: String(++stagedCount).repeat(40),
      sha256: input.sha256,
    }));
    mocks.deleteMealPhoto.mockResolvedValue(undefined);
    mocks.runWithPreparedHostedMailboxItemAppendCrypto.mockImplementation(
      async (input: { append: (prepared: object) => unknown; prepareExisting?: () => unknown }) => {
        await input.prepareExisting?.();
        return input.append({});
      },
    );
    mocks.runWithHostedDomainRootProviderCallsDisabled.mockImplementation(async (operation: () => unknown) => operation());
    mocks.runWithFreshHostedDomainRootUnwrapCache.mockImplementation(async (operation: () => unknown) => operation());
    mocks.readHostedMailboxWakeByDedupeKey.mockResolvedValue(null);
    mocks.readHostedMailboxWakeAfterDedupeLockTx.mockImplementation(
      async (input: { dedupeKey: string }) => mailbox.get(input.dedupeKey) ?? null,
    );
    // The store keeps the first wake per dedupe key; a retry of the same file is a duplicate.
    mocks.appendHostedStagedUploadMailboxEnvelopeTx.mockImplementation(async (input: {
      envelope: HostedExecutionWake;
      sameUpload: (existing: HostedExecutionWake) => boolean;
    }) => {
      const existing = mailbox.get(input.envelope.eventId) ?? null;
      const accepted = existing && input.sameUpload(existing) ? existing : input.envelope;
      if (!existing) mailbox.set(input.envelope.eventId, input.envelope);
      return {
        accepted,
        dedupeConflict: existing !== null && accepted !== existing,
        duplicate: existing !== null && accepted === existing,
        existing,
        item: { id: "mailbox_item_lab_1" },
      };
    });
    mocks.signalHostedMailboxAppendRuntime.mockResolvedValue(undefined);
  });

  it("sends the file to Murph on the member's direct route as their own message", async () => {
    const response = await route.POST(upload(PDF));

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true, duplicate: false });
    expect(mocks.stageMealPhoto).toHaveBeenCalledWith(expect.objectContaining({
      contentType: "application/pdf",
      sha256: sha256(PDF),
      userId: MEMBER_ID,
    }));
    const [wake] = mailbox.values();
    expect(wake).toEqual({
      eventId: expect.stringMatching(/^companion-file:lab:[a-f0-9]{64}$/u),
      kind: "conversation.message",
      message: {
        channel: "companion",
        directRoute: DIRECT_ROUTE,
        file: {
          byteLength: PDF.byteLength,
          contentType: "application/pdf",
          sha256: sha256(PDF),
          stagingKey: "1".repeat(40),
        },
        text: "Here are my lab results.",
      },
      occurredAt: expect.any(String),
      userId: MEMBER_ID,
    });
    expect(mocks.signalHostedMailboxAppendRuntime).toHaveBeenCalledWith({
      expectedUserId: MEMBER_ID,
      mailboxItemId: "mailbox_item_lab_1",
    });
    expect(mocks.deleteMealPhoto).not.toHaveBeenCalled();
  });

  it("keys a Linq upload by the member's contact, as their texts are keyed", async () => {
    const linqRoute = { channel: "linq", threadId: "chat_synthetic_lab" } as const;
    mocks.prepareCurrentHostedMemberDirectRoute.mockResolvedValue({
      contactLookupKey: "contact_lookup_synthetic", directRoute: linqRoute, memberId: MEMBER_ID,
    });

    const response = await route.POST(upload(PDF));

    expect(response.status).toBe(202);
    expect([...mailbox.values()][0]).toMatchObject({
      message: { channel: "companion", contactLookupKey: "contact_lookup_synthetic", directRoute: linqRoute },
    });
  });

  it("types a photo by its bytes, whatever the app declared", async () => {
    const response = await route.POST(upload(JPEG, { "content-type": "application/pdf" }));

    expect(response.status).toBe(202);
    expect([...mailbox.values()][0]).toMatchObject({ message: { file: { contentType: "image/jpeg" } } });
  });

  it("sends a retry once and clears the retry's extra staged copy", async () => {
    await route.POST(upload(PDF));
    const retry = await route.POST(upload(PDF));

    expect(retry.status).toBe(202);
    expect(await retry.json()).toEqual({ accepted: true, duplicate: true });
    expect(mailbox.size).toBe(1);
    expect(mocks.deleteMealPhoto).toHaveBeenCalledExactlyOnceWith({ mealPhotoKey: "2".repeat(40), userId: MEMBER_ID });
    expect(mocks.signalHostedMailboxAppendRuntime).toHaveBeenCalledTimes(2);
  });

  it("rejects a different file under a used Idempotency-Key", async () => {
    await route.POST(upload(PDF));
    const reused = await route.POST(upload(JPEG));

    expect(reused.status).toBe(422);
    expect(await reused.json()).toMatchObject({ error: { code: "LAB_FILE_DEDUPE_CONFLICT" } });
    expect(mocks.deleteMealPhoto).toHaveBeenCalledExactlyOnceWith({ mealPhotoKey: "2".repeat(40), userId: MEMBER_ID });
  });

  it.each([
    ["no key", {}],
    ["a key that is not a UUID", { "idempotency-key": "retry-1" }],
  ])("asks for a UUID Idempotency-Key when there is %s", async (_label, headers) => {
    const response = await route.POST(new Request("https://example.test/lab-results", {
      body: PDF, headers, method: "POST",
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "LAB_FILE_UPLOAD_INVALID" } });
    expect(mocks.stageMealPhoto).not.toHaveBeenCalled();
  });

  it.each([
    ["text", Buffer.from("Glucose 92 mg/dL")],
    ["an empty body", Buffer.alloc(0)],
    ["an HEIC photo", Buffer.from("\0\0\0\x18ftypheic\0\0\0\0mif1heic", "latin1")],
  ])("rejects %s as an unsupported file", async (_label, bytes) => {
    const response = await route.POST(upload(bytes, { "content-type": "application/pdf" }));

    expect(response.status).toBe(415);
    expect(await response.json()).toMatchObject({
      error: { code: "LAB_FILE_TYPE_UNSUPPORTED", message: "Send a PDF or a photo of your results." },
    });
    expect(mocks.stageMealPhoto).not.toHaveBeenCalled();
  });

  it("rejects a file over the 4 MiB cap and points to texting it", async () => {
    const oversized = Buffer.concat([PDF, Buffer.alloc(COMPANION_FILE_MAX_BYTES)]);
    const response = await route.POST(upload(oversized));

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      error: { code: "LAB_FILE_TOO_LARGE", message: "This file is over 4 MB. Text it to Murph instead." },
    });
    expect(mocks.stageMealPhoto).not.toHaveBeenCalled();
  });

  it("requires a signed-in member", async () => {
    mocks.requireActiveHostedMemberAuthFromBearerToken.mockRejectedValue(hostedOnboardingError({
      code: "AUTH_REQUIRED", httpStatus: 401, message: "Sign in to continue.",
    }));

    const response = await route.POST(upload(PDF));

    expect(response.status).toBe(401);
    expect(mocks.stageMealPhoto).not.toHaveBeenCalled();
  });

  it("requires launch consent before reading the file", async () => {
    mocks.assertHostedHistoricalLaunchConsentGranted.mockRejectedValue(hostedOnboardingError({
      code: "LEGAL_CONSENT_REQUIRED", httpStatus: 403, message: "Accept the terms first.",
    }));

    const response = await route.POST(upload(PDF));

    expect(response.status).toBe(403);
    expect(mocks.countRecentHostedMailboxItems).not.toHaveBeenCalled();
    expect(mocks.stageMealPhoto).not.toHaveBeenCalled();
  });

  it("asks the member to connect a channel when Murph has nowhere to reply", async () => {
    mocks.prepareCurrentHostedMemberDirectRoute.mockResolvedValue(null);

    const response = await route.POST(upload(PDF));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: {
        code: "LAB_FILE_DIRECT_ROUTE_REQUIRED",
        message: "Connect iMessage, Telegram, or email first so Murph can text you back.",
      },
    });
    expect(mocks.stageMealPhoto).not.toHaveBeenCalled();
  });

  it("cleans up staging when the route changes before the file is sent", async () => {
    mocks.assertPreparedHostedMemberDirectRouteTx.mockRejectedValue(hostedOnboardingError({
      code: "LAB_FILE_DIRECT_ROUTE_REQUIRED", httpStatus: 409, message: "Connect first.",
    }));

    const response = await route.POST(upload(PDF));

    expect(response.status).toBe(409);
    expect(mailbox.size).toBe(0);
    expect(mocks.deleteMealPhoto).toHaveBeenCalledExactlyOnceWith({ mealPhotoKey: "1".repeat(40), userId: MEMBER_ID });
  });

  it("counts the hourly limit under the member lock, without the retry itself", async () => {
    mocks.countRecentHostedMailboxItems.mockResolvedValue(20);

    const response = await route.POST(upload(PDF));

    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: { code: "LAB_FILE_RATE_LIMITED", retryable: true } });
    expect(mocks.countRecentHostedMailboxItems).toHaveBeenCalledWith(expect.objectContaining({
      dedupeKeyPrefix: "companion-file:lab:",
      excludeDedupeKey: expect.stringMatching(/^companion-file:lab:[a-f0-9]{64}$/u),
      kind: "conversation.message",
      prisma: {},
      userId: MEMBER_ID,
    }));
    expect(mocks.assertCurrentCompanionUploadAuthorityTx.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.countRecentHostedMailboxItems.mock.invocationCallOrder[0]!);
    expect(mailbox.size).toBe(0);
    expect(mocks.deleteMealPhoto).toHaveBeenCalledExactlyOnceWith({ mealPhotoKey: "1".repeat(40), userId: MEMBER_ID });
  });

  it("tells the app when the member is over their usage limit, before reading or staging the file", async () => {
    mocks.readHostedAiUsageGate.mockResolvedValue({ allowed: false, reason: "ai_usage_limit_exceeded" });

    const response = await route.POST(upload(PDF));

    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({ error: { code: "LAB_FILE_USAGE_LIMIT", retryable: true } });
    expect(mocks.readHostedAiUsageGate).toHaveBeenCalledWith(expect.objectContaining({ memberId: MEMBER_ID }));
    expect(mocks.stageMealPhoto).not.toHaveBeenCalled();
    expect(mailbox.size).toBe(0);
  });

  it("leaves other usage denials to the member's access check", async () => {
    mocks.readHostedAiUsageGate.mockResolvedValue({ allowed: false, reason: "hosted_access_inactive" });

    const response = await route.POST(upload(PDF));

    expect(response.status).toBe(202);
    expect(mocks.assertCurrentCompanionUploadAuthorityTx).toHaveBeenCalled();
  });

  it.each([
    ["storage is not set up", () => mocks.readHostedExecutionControlClientIfConfigured.mockReturnValue(null)],
    ["staging fails", () => mocks.stageMealPhoto.mockRejectedValue(new Error("synthetic staging outage"))],
  ])("asks the app to retry when %s", async (_label, arrange) => {
    arrange();

    const response = await route.POST(upload(PDF));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { code: "LAB_FILE_STORAGE_UNAVAILABLE", retryable: true },
    });
    expect(mailbox.size).toBe(0);
  });
});

function upload(body: Buffer, headers: Record<string, string> = {}): Request {
  return new Request("https://example.test/api/clinical-records/companion/lab-results", {
    body: Uint8Array.from(body),
    headers: { authorization: "Bearer synthetic", "idempotency-key": KEY, ...headers },
    method: "POST",
  });
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

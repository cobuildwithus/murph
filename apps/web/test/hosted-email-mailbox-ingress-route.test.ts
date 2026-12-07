import { beforeEach, describe, expect, it, vi } from "vitest";
import { serializeHostedEmailThreadTarget } from "@murphai/runtime-state";

const mocks = vi.hoisted(() => ({
  appendHostedMailboxEnvelopeTx: vi.fn(),
  getPrisma: vi.fn(),
  prepare: vi.fn(),
  requireHostedCloudflareCallbackRequest: vi.fn(),
  signalHostedMailboxAppendRuntime: vi.fn(),
}));

vi.mock("@/src/lib/hosted-execution/cloudflare-callback-auth", () => ({
  requireHostedCloudflareCallbackRequest:
    mocks.requireHostedCloudflareCallbackRequest,
}));

vi.mock("@/src/lib/prisma", () => ({
  getPrisma: mocks.getPrisma,
}));

vi.mock("@/src/lib/hosted-mailbox/store", () => ({
  appendHostedMailboxEnvelopeWithPreparedCryptoTx: mocks.appendHostedMailboxEnvelopeTx,
  runWithPreparedHostedMailboxItemAppendCrypto: mocks.prepare,
}));

vi.mock("@/src/lib/hosted-orchestration/signal-runtime", () => ({
  signalHostedMailboxAppendRuntime: mocks.signalHostedMailboxAppendRuntime,
}));

describe("hosted email mailbox ingress route", () => {
  it.each([{ eventId: "evt_synthetic", identityId: "" }, { eventId: " ", identityId: null }])("rejects blank mailbox identity material: %j", async fields => {
    const body = { ...fields, occurredAt: "2026-11-14T12:00:00.000Z", rawMessageKey: "raw_synthetic" };
    const { POST } = await import("../app/api/internal/hosted-mailbox/email-ingress/route");
    const response = await POST(new Request("https://example.test", { method: "POST", body: JSON.stringify(body) }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "INVALID_REQUEST", message: "Invalid request." } });
    expect(mocks.appendHostedMailboxEnvelopeTx).not.toHaveBeenCalled();
  });

  it("rejects a group email whose resolved identity is blank before appending", async () => {
    const body = {
      eventId: "event_synthetic", occurredAt: "2026-11-14T00:00:00.000Z", identityId: null, rawMessageKey: " ",
      threadTarget: serializeHostedEmailThreadTarget({ targetKind: "group", groupId: "group_synthetic", references: [] }),
    };
    const { POST } = await import("../app/api/internal/hosted-mailbox/email-ingress/route");
    const response = await POST(new Request("https://example.test", { method: "POST", body: JSON.stringify(body) }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "INVALID_REQUEST", message: "Invalid request." } });
    expect(mocks.appendHostedMailboxEnvelopeTx).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prepare.mockImplementation(({ append }) => append("prepared-root"));
    mocks.requireHostedCloudflareCallbackRequest.mockResolvedValue("member_123");
    mocks.getPrisma.mockReturnValue({
      $transaction: vi.fn(async (callback: (tx: { label: string }) => Promise<unknown>) =>
        callback({ label: "mailbox-route-tx" })),
    });
    mocks.appendHostedMailboxEnvelopeTx.mockResolvedValue({
      dedupeConflict: false,
      duplicate: false,
      inserted: true,
      item: {
        createdAt: "2026-04-17T00:00:00.000Z",
        dedupeKey: "email:raw_123",
        expiresAt: null,
        id: "mailbox_item_24",
        kind: "conversation.message",
        lane: "conversation",
        laneSeq: "24",
        occurredAt: "2026-04-17T00:00:00.000Z",
        payloadBytes: 128,
        payloadInlineCiphertext: "ciphertext_inline_123",
        payloadRef: null,
        payloadSchema: "murph.hosted-mailbox-item.v1",
        updatedAt: "2026-04-17T00:00:00.000Z",
        userId: "member_123",
      },
    });
    mocks.signalHostedMailboxAppendRuntime.mockResolvedValue({
      signalAccepted: true,
      workflowId: "hosted-user-runtime:member_123",
    });
  });

  it("appends hosted email conversation messages and signals the runtime", async () => {
    const body = {
      attachmentSummaries: [
        {
          contentType: "text/plain",
          fileName: "notes.txt",
          sizeBytes: 42,
        },
      ],
      cc: ["helper@example.test"],
      eventId: "evt_email",
      from: "Sender <sender@example.test>",
      identityId: "assistant@example.test",
      messageId: "<message-123@example.test>",
      occurredAt: "2026-04-17T00:00:00.000Z",
      rawMessageKey: "raw_123",
      selfAddress: "reply@example.test",
      subject: "Hosted email",
      textPreview: "Please look at this update.",
      threadIsDirect: false,
      threadKey: "<thread-root@example.test>",
      threadTarget: "hostedmail:opaque-thread-target",
      to: ["reply@example.test"],
    };

    const { POST } = await import("../app/api/internal/hosted-mailbox/email-ingress/route");
    const response = await POST(new Request("https://example.test", { method: "POST", body: JSON.stringify(body) }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      dedupeConflict: false,
      duplicate: false,
      inserted: true,
      item: expect.objectContaining({
        id: "mailbox_item_24",
        lane: "conversation",
        laneSeq: "24",
      }),
    });
    expect(mocks.appendHostedMailboxEnvelopeTx).toHaveBeenCalledWith({
      envelope: {
        eventId: "evt_email",
        kind: "conversation.message",
        message: {
          attachmentSummaries: [
            {
              contentType: "text/plain",
              fileName: "notes.txt",
              sizeBytes: 42,
            },
          ],
          channel: "email",
          cc: ["helper@example.test"],
          from: "Sender <sender@example.test>",
          identityId: "assistant@example.test",
          messageId: "<message-123@example.test>",
          rawMessageKey: "raw_123",
          selfAddress: "reply@example.test",
          subject: "Hosted email",
          textPreview: "Please look at this update.",
          threadIsDirect: false,
          threadKey: "<thread-root@example.test>",
          threadTarget: "hostedmail:opaque-thread-target",
          to: ["reply@example.test"],
        },
        occurredAt: "2026-04-17T00:00:00.000Z",
        userId: "member_123",
      },
      prepared: "prepared-root",
      tx: expect.objectContaining({
        label: "mailbox-route-tx",
      }),
    });
    expect(mocks.signalHostedMailboxAppendRuntime).toHaveBeenCalledWith({
      expectedUserId: "member_123",
      mailboxItemId: "mailbox_item_24",
      knownCheckpoint: { lane: "conversation", laneSeq: "24", userId: "member_123", ensureWorkspace: true },
    });
  });

  it("rejects oversized callback bodies before signature verification", async () => {
    const { POST } = await import("../app/api/internal/hosted-mailbox/email-ingress/route");
    const response = await POST(new Request("https://example.test", {
      body: "x".repeat(64 * 1024 + 1),
      method: "POST",
    }));

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: expect.objectContaining({
        code: "HOSTED_EMAIL_INGRESS_CALLBACK_BODY_TOO_LARGE",
      }),
    });
    expect(mocks.requireHostedCloudflareCallbackRequest).not.toHaveBeenCalled();
    expect(mocks.appendHostedMailboxEnvelopeTx).not.toHaveBeenCalled();
    expect(mocks.signalHostedMailboxAppendRuntime).not.toHaveBeenCalled();
  });

  it("accepts long bounded hosted email reply envelopes", async () => {
    const threadTarget = serializeHostedEmailThreadTarget({
      cc: Array.from(
        { length: 8 },
        (_, index) => `cc-${index}-${"c".repeat(140)}@example.test`,
      ),
      lastMessageId: `<${"m".repeat(238)}@example.test>`,
      references: Array.from(
        { length: 12 },
        (_, index) => `<${"r".repeat(236)}-${index}@example.test>`,
      ),
      subject: "S".repeat(256),
      to: Array.from(
        { length: 8 },
        (_, index) => `to-${index}-${"t".repeat(140)}@example.test`,
      ),
    });
    const body = JSON.stringify({
      attachmentSummaries: Array.from({ length: 12 }, (_, index) => ({
        contentType: `application/${"x".repeat(108)}`,
        fileName: `${String(index).padStart(2, "0")}-${"f".repeat(157)}`,
        sizeBytes: 123_456,
      })),
      cc: Array.from(
        { length: 8 },
        (_, index) => `cc-${index}-${"c".repeat(140)}@example.test`,
      ),
      eventId: "evt_email_long",
      from: "f".repeat(160),
      identityId: "assistant@example.test",
      messageId: "m".repeat(512),
      occurredAt: "2026-04-17T00:00:00.000Z",
      rawMessageKey: `raw_long_${"r".repeat(256)}`,
      selfAddress: "s".repeat(320),
      subject: "S".repeat(240),
      textPreview: "t".repeat(4_000),
      threadKey: "k".repeat(512),
      threadTarget,
      to: Array.from(
        { length: 8 },
        (_, index) => `to-${index}-${"t".repeat(140)}@example.test`,
      ),
    });
    expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(16 * 1024);
    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(64 * 1024);
    mocks.requireHostedCloudflareCallbackRequest.mockImplementation(
      async (request: Request, options: { maxBodyBytes: number; payloadText: string }) => {
        expect(options.maxBodyBytes).toBe(64 * 1024);
        expect(request.bodyUsed).toBe(true);
        expect(options.payloadText).toBe(body);
        return "member_123";
      },
    );

    const { POST } = await import("../app/api/internal/hosted-mailbox/email-ingress/route");
    const response = await POST(new Request("https://example.test", {
      body,
      method: "POST",
    }));

    expect(response.status).toBe(200);
    expect(mocks.appendHostedMailboxEnvelopeTx).toHaveBeenCalledWith({
      envelope: expect.objectContaining({
        eventId: "evt_email_long",
        kind: "conversation.message",
        message: expect.objectContaining({
          textPreview: "t".repeat(4_000),
          threadTarget,
        }),
        userId: "member_123",
      }),
      prepared: "prepared-root",
      tx: expect.objectContaining({
        label: "mailbox-route-tx",
      }),
    });
  });

  it("fails the request after canonical append when the Temporal signal fails", async () => {
    const body = {
      eventId: "evt_email",
      identityId: "assistant@example.test",
      occurredAt: "2026-04-17T00:00:00.000Z",
      rawMessageKey: "raw_123",
      selfAddress: "reply@example.test",
    };
    mocks.signalHostedMailboxAppendRuntime.mockRejectedValueOnce(
      new Error("Temporal unavailable"),
    );

    const { POST } = await import("../app/api/internal/hosted-mailbox/email-ingress/route");
    const response = await POST(new Request("https://example.test", { method: "POST", body: JSON.stringify(body) }));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: expect.objectContaining({
        code: "INTERNAL_ERROR",
      }),
    });
    expect(mocks.appendHostedMailboxEnvelopeTx).toHaveBeenCalledWith({
      envelope: expect.objectContaining({
        eventId: "evt_email",
        kind: "conversation.message",
        userId: "member_123",
      }),
      prepared: "prepared-root",
      tx: expect.objectContaining({
        label: "mailbox-route-tx",
      }),
    });
    expect(mocks.signalHostedMailboxAppendRuntime).toHaveBeenCalledWith({
      expectedUserId: "member_123",
      mailboxItemId: "mailbox_item_24",
      knownCheckpoint: { lane: "conversation", laneSeq: "24", userId: "member_123", ensureWorkspace: true },
    });
  });
});

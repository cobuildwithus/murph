import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { importDocument as importCoreDocument, initializeVault } from "@murphai/core";
import {
  buildHostedExecutionConversationMessageWake,
  buildHostedExecutionLinqConversationMessageWake,
  type HostedExecutionConversationMessageWake,
} from "@murphai/hosted-execution";
import { createIntegratedInboxServices } from "@murphai/inbox-services";
import { openInboxRuntime } from "@murphai/inboxd";
import { createParserRegistry } from "@murphai/parsers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createHostedRuntimeEffectsPortStub } from "./hosted-runtime-test-helpers.ts";

const mocks = vi.hoisted(() => ({
  createConfiguredParserRegistry: vi.fn(),
  createHostedLinqAttachmentDownloadDriver: vi.fn(),
}));

vi.mock("@murphai/parsers", async (importOriginal) => ({
  ...await importOriginal<typeof import("@murphai/parsers")>(),
  createConfiguredParserRegistry: mocks.createConfiguredParserRegistry,
}));

vi.mock("../src/hosted-runtime/events/linq.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/hosted-runtime/events/linq.ts")>(),
  createHostedLinqAttachmentDownloadDriver: mocks.createHostedLinqAttachmentDownloadDriver,
}));

vi.mock("@murphai/operator-config/linq-runtime", () => ({
  markLinqChatRead: vi.fn(async () => undefined),
}));

import { importHostedConversationMessageWakeIntoLocalInbox } from "../src/hosted-runtime/events/conversation.ts";

const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
const OCCURRED_AT = "2026-12-06T09:30:00.000Z";
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("a lab file sent from the app", () => {
  it("lands in the inbox exactly like the same PDF texted to Murph", async () => {
    mocks.createConfiguredParserRegistry.mockResolvedValue({
      ffmpeg: undefined,
      registry: createParserRegistry([]),
    });
    mocks.createHostedLinqAttachmentDownloadDriver.mockReturnValue({
      downloadPart: vi.fn(async () => PDF),
      downloadUrl: vi.fn(async () => PDF),
    });

    const texted = await projectIntoFreshVault(buildHostedExecutionLinqConversationMessageWake({
      eventId: "evt_texted_lab_pdf",
      linqMessage: {
        chatId: "chat_synthetic_direct",
        from: "+15550100123",
        isFromMe: false,
        messageId: "msg_texted_lab_pdf",
        parts: [{
          attachmentId: "att_texted_lab_pdf",
          fileName: "results.pdf",
          mimeType: "application/pdf",
          size: PDF.byteLength,
          type: "media",
          url: "https://cdn.example.test/attachments/results.pdf",
        }],
        service: "iMessage",
      },
      occurredAt: OCCURRED_AT,
      phoneLookupKey: "15550100123",
      userId: "member_synthetic_lab",
    }), null);
    const fromApp = await projectIntoFreshVault(companionWake(), PDF);

    for (const projected of [texted, fromApp]) {
      expect(projected.capture).toMatchObject({ source: "linq", thread: { id: "chat_synthetic_direct", isDirect: true } });
      expect(projected.capture.attachments).toHaveLength(1);
      expect(projected.capture.attachments[0]).toMatchObject({ kind: "document", mime: "application/pdf" });
      expect(projected.capture.attachments[0]?.parseState ?? null).toBeNull();
      expect(projected.parseJobs).toBe(0);
      expect(projected.storedBytes).toEqual(Buffer.from(PDF));
      expect(projected.preserved).toMatchObject({ createdCount: 1, preservedCount: 1 });
    }
    expect(fromApp.capture.text).toBe("Here are my lab results.");
    expect(fromApp.capture.attachments[0]?.fileName).toBe("upload.pdf");
  });

  it("leaves the attachment unavailable when staging holds different bytes", async () => {
    mocks.createConfiguredParserRegistry.mockResolvedValue({
      ffmpeg: undefined,
      registry: createParserRegistry([]),
    });
    const tampered = new TextEncoder().encode("%PDF-1.7\nsomething else\n%%EOF\n");

    const projected = await projectIntoFreshVault(companionWake(), tampered);

    expect(projected.capture.text).toBe("Here are my lab results.");
    expect(projected.capture.attachments[0]?.storedPath ?? null).toBeNull();
    expect(projected.storedBytes).toBeNull();
  });
});

function companionWake(): HostedExecutionConversationMessageWake {
  return buildHostedExecutionConversationMessageWake({
    eventId: `companion-file:lab:${"c".repeat(64)}`,
    message: {
      channel: "companion",
      directRoute: { channel: "linq", threadId: "chat_synthetic_direct" },
      file: {
        byteLength: PDF.byteLength,
        contentType: "application/pdf",
        sha256: createHash("sha256").update(PDF).digest("hex"),
        stagingKey: "b".repeat(40),
      },
      text: "Here are my lab results.",
    },
    occurredAt: OCCURRED_AT,
    userId: "member_synthetic_lab",
  });
}

async function projectIntoFreshVault(
  wake: HostedExecutionConversationMessageWake,
  staged: Uint8Array | null,
) {
  const root = await mkdtemp(path.join(tmpdir(), "murph-companion-file-"));
  roots.push(root);
  const vaultRoot = path.join(root, "vault");
  await initializeVault({ vaultRoot, createdAt: OCCURRED_AT });
  const readMealPhoto = vi.fn(async (key: string) => (key === "b".repeat(40) ? staged : null));

  const result = await importHostedConversationMessageWakeIntoLocalInbox({
    runtime: {
      forwardedEnv: {},
      platform: {
        artifactStore: { async get() { return null; }, async put() {} },
        deviceSyncPort: null,
        effectsPort: createHostedRuntimeEffectsPortStub({ readMealPhoto }),
        usageRecordPort: null,
      },
      platformEnv: {},
      userEnv: {},
    },
    vaultRoot,
    wake,
  });
  const captureId = result.capture?.captureId;
  if (!captureId) throw new Error("Expected a persisted capture.");

  const inbox = await openInboxRuntime({ vaultRoot });
  let capture;
  let parseJobs: number;
  try {
    capture = inbox.getCapture(captureId);
    parseJobs = inbox.listAttachmentParseJobs({ captureId }).length;
  } finally {
    inbox.close();
  }
  if (!capture) throw new Error("Expected the capture in the inbox.");
  const storedPath = capture.attachments[0]?.storedPath ?? null;
  const services = createIntegratedInboxServices({
    loadImportersModule: async () => ({
      createImporters: () => ({
        importDocument: async (input: { filePath: string; vaultRoot: string }) =>
          await importCoreDocument({ sourcePath: input.filePath, vaultRoot: input.vaultRoot }),
      }),
    }),
  });
  return {
    capture,
    parseJobs,
    preserved: storedPath
      ? await services.preserveDocumentAttachments({ captureId, requestId: "req_preserve", vault: vaultRoot })
      : null,
    storedBytes: storedPath ? await readFile(path.join(vaultRoot, storedPath)) : null,
  };
}

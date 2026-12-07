import { describe, expect, it } from "vitest";

import { buildHostedExecutionConversationMessageWake } from "../src/builders.ts";
import {
  COMPANION_FILE_MAX_BYTES,
  companionFileName,
  sniffCompanionFileType,
} from "../src/companion-file.ts";
import {
  readHostedConversationMessageReplyChannel,
  readHostedExecutionConversationMessageText,
  type HostedExecutionCompanionConversationMessagePayload,
} from "../src/contracts.ts";
import { parseHostedExecutionWake } from "../src/parsers.ts";

const ascii = (value: string) => Uint8Array.from(value, (char) => char.charCodeAt(0));

function ftyp(...brands: string[]): Uint8Array {
  const size = 8 + brands.length * 4;
  return Uint8Array.from([0, 0, 0, size, ...ascii(`ftyp${brands.join("")}`), 0, 0]);
}

/** Bytes some generators write before the PDF header. */
const preamble = (size: number) => new Uint8Array(size).fill(0x20);

const PDF = ascii("%PDF-1.7\n1 0 obj\n%%EOF\n");
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);
const PNG = Uint8Array.from([...ascii("\x89PNG\r\n\x1a\n"), 0, 0, 0, 13, ...ascii("IHDR"), 0, 0]);

describe("companion file sniffing", () => {
  it.each([
    ["application/pdf", PDF],
    ["image/jpeg", JPEG],
    ["image/png", PNG],
    ["application/pdf", Uint8Array.from([...preamble(1023), ...PDF])],
    ["image/jpeg", Uint8Array.from([...JPEG, 0x00, 0x01])],
  ] as const)("reads %s from the bytes", (type, bytes) => {
    expect(sniffCompanionFileType(bytes)).toBe(type);
  });

  it.each([
    ["empty", new Uint8Array()],
    ["plain text named like a PDF", ascii("Results: all normal")],
    ["a PDF header after the first 1024 bytes", Uint8Array.from([...preamble(1024), ...PDF])],
    ["a PNG without its header chunk", PNG.subarray(0, 12)],
    ["an HEIC photo", ftyp("heic", "\0\0\0\0", "mif1", "heic")],
  ])("rejects %s", (_label, bytes) => {
    expect(sniffCompanionFileType(bytes)).toBeNull();
  });

  it("names uploads by type, never by anything the app sent", () => {
    expect(companionFileName("application/pdf")).toBe("upload.pdf");
    expect(companionFileName("image/jpeg")).toBe("upload.jpg");
  });
});

describe("companion conversation.message wake", () => {
  const message: HostedExecutionCompanionConversationMessagePayload = {
    channel: "companion",
    directRoute: { channel: "telegram", threadId: "tg_thread_synthetic" },
    file: {
      byteLength: PDF.byteLength,
      contentType: "application/pdf",
      sha256: "a".repeat(64),
      stagingKey: "b".repeat(40),
    },
    text: "Here are my lab results.",
  };
  const wake = buildHostedExecutionConversationMessageWake({
    eventId: "companion-file:lab:" + "c".repeat(64),
    message,
    occurredAt: "2026-12-06T10:00:00.000Z",
    userId: "member_synthetic_001",
  });

  it("round-trips and replies on the member's direct route", () => {
    expect(parseHostedExecutionWake(wake)).toEqual(wake);
    expect(readHostedConversationMessageReplyChannel(wake.message)).toBe("telegram");
    expect(readHostedExecutionConversationMessageText(wake.message)).toBe("Here are my lab results.");
  });

  it("keeps a Linq route's contact lookup key, which keys the texted conversation", () => {
    const linq = buildHostedExecutionConversationMessageWake({
      ...wake,
      message: {
        ...message,
        contactLookupKey: "contact_lookup_synthetic",
        directRoute: { channel: "linq", threadId: "chat_synthetic" },
      },
    });
    expect(parseHostedExecutionWake(linq)).toEqual(linq);
  });

  it.each([
    ["an extra field", { ...message, fileName: "results.pdf" }],
    ["a contact lookup key off a Linq route", { ...message, contactLookupKey: "contact_lookup_synthetic" }],
    ["an empty contact lookup key", {
      ...message,
      contactLookupKey: "",
      directRoute: { channel: "linq", threadId: "chat_synthetic" },
    }],
    ["an unsupported type", { ...message, file: { ...message.file, contentType: "text/plain" } }],
    ["an oversized file", { ...message, file: { ...message.file, byteLength: COMPANION_FILE_MAX_BYTES + 1 } }],
    ["a malformed hash", { ...message, file: { ...message.file, sha256: "abc" } }],
    ["an extra file field", { ...message, file: { ...message.file, url: "https://example.test" } }],
    ["no direct route", { ...message, directRoute: null }],
  ])("rejects %s", (_label, invalid) => {
    expect(() => parseHostedExecutionWake({ ...wake, message: invalid })).toThrow();
  });
});

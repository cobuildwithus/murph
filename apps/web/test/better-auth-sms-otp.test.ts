import type { PrismaClient } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthRecord } from "../src/lib/better-auth/record";
import { hostedAuthSmsVerification, type HostedAuthSmsVerification } from "../src/lib/better-auth/twilio-verify";

const m = vi.hoisted(() => ({ findOne: vi.fn(), update: vi.fn(), consume: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("../src/lib/better-auth/adapter", () => ({ hostedAuthTransactionAdapter: () => ({ findOne: m.findOne, update: m.update }) }));
vi.mock("../src/lib/better-auth/otp-store", () => ({ lockHostedAuthOtpTx: async () => undefined }));

vi.mock("../src/lib/better-auth/rate-limit", () => ({ hostedAuthRateLimitStorage: () => ({ consume: m.consume }) }));

import { prepareHostedAuthSmsOtp, sendHostedAuthSmsOtp } from "../src/lib/better-auth/sms-otp";

const phoneNumber = "+12025550149";
const prisma = { $transaction: async (run: (tx: object) => Promise<unknown>) => run({}) } as unknown as PrismaClient;
const verification = { assertSendConfigured: vi.fn(), send: vi.fn<HostedAuthSmsVerification["send"]>(), check: vi.fn<HostedAuthSmsVerification["check"]>() };
const prepare = () => prepareHostedAuthSmsOtp({ prisma, phoneNumber, code: "123456", verification });

function stored(value: string): AuthRecord {
  const now = new Date();
  return { id: "verification_synthetic", identifier: phoneNumber, value, createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 60_000) };
}
function challenge(state: { verificationSid: string | null; attempts: number }) {
  return stored(JSON.stringify({ version: "twilio-verify-v1", approvedCode: null, ...state }));
}

describe("hosted SMS challenge reads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("HOSTED_AUTH_STORAGE_KEY", Buffer.alloc(32, 17).toString("base64url"));
  });

  // An unreadable stored challenge is answered like a missing one on purpose:
  // the member's way out is to request a new code, which replaces it.
  it("answers a missing, unsent, exhausted or unreadable challenge as the caller's invalid code", async () => {
    for (const record of [null, challenge({ verificationSid: null, attempts: 0 }), challenge({ verificationSid: `VE${"0".repeat(32)}`, attempts: 3 }),
      stored("{"), challenge({ verificationSid: null, attempts: 9 })]) {
      m.findOne.mockResolvedValueOnce(record);
      await expect(prepare()).rejects.toMatchObject({ code: "AUTH_CODE_INVALID", httpStatus: 400 });
    }
    expect(verification.check).not.toHaveBeenCalled();
    expect(m.update).not.toHaveBeenCalled();
  });
});

describe("shared SMS send limits", () => {
  it("preserves all send capacity when the provider is unconfigured", async () => {
    m.consume.mockReset().mockResolvedValue({ allowed: true });
    vi.stubEnv("HOSTED_AUTH_TWILIO_VERIFY_SERVICE_SID", "");
    try {
      await expect(sendHostedAuthSmsOtp({
        prisma, phoneNumber, verification: hostedAuthSmsVerification(), source: "native",
      })).rejects.toMatchObject({ code: "AUTH_DELIVERY_UNAVAILABLE", httpStatus: 503 });
      expect(m.consume).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["browser", "native"] as const)("stops a %s burst before the shared daily limit", async (source) => {
    m.consume.mockReset().mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce({ allowed: false });
    await expect(sendHostedAuthSmsOtp({ prisma, phoneNumber, verification, source })).rejects.toMatchObject({
      code: "AUTH_RATE_LIMITED", httpStatus: 429,
    });
    expect(m.consume.mock.calls).toEqual([
      [`sms:send:${source}:minute`, { max: 6, window: 60 }],
      [`sms:send:${source}:day`, { max: 30, window: 86_400 }],
    ]);
    expect(verification.send).not.toHaveBeenCalled();
  });

  it.each([1, 2])("stops at exhausted budget %i before replacing a challenge or contacting Verify", async (blockedAt) => {
    m.consume.mockReset();
    if (blockedAt === 2) m.consume.mockResolvedValueOnce({ allowed: true });
    m.consume.mockResolvedValueOnce({ allowed: false });
    await expect(sendHostedAuthSmsOtp({ prisma, phoneNumber, verification, source: "credential" })).rejects.toMatchObject({
      code: "AUTH_RATE_LIMITED", httpStatus: 429,
    });
    expect(m.consume.mock.calls).toEqual([
      ["sms:send:global:minute", { max: 12, window: 60 }],
      ["sms:send:global:day", { max: 60, window: 86_400 }],
    ].slice(0, blockedAt));
    expect(verification.send).not.toHaveBeenCalled();
  });
});

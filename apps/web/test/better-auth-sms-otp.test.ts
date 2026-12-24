import type { PrismaClient } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthRecord } from "../src/lib/better-auth/record";
import { hostedAuthSmsVerification, type HostedAuthSmsVerification } from "../src/lib/better-auth/twilio-verify";

const m = vi.hoisted(() => ({ findOne: vi.fn(), update: vi.fn(), reserve: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("../src/lib/better-auth/adapter", () => ({ hostedAuthTransactionAdapter: () => ({ findOne: m.findOne, update: m.update }) }));
vi.mock("../src/lib/better-auth/otp-store", () => ({ lockHostedAuthOtpTx: async () => undefined }));

vi.mock("../src/lib/better-auth/sms-send-budget", () => ({ reserveHostedAuthSmsTx: m.reserve }));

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
  beforeEach(() => { m.reserve.mockReset(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("preserves all send capacity when the provider is unconfigured", async () => {
    vi.stubEnv("HOSTED_AUTH_TWILIO_VERIFY_SERVICE_SID", "");
    await expect(sendHostedAuthSmsOtp({
      prisma, phoneNumber, verification: hostedAuthSmsVerification(), source: "native",
    })).rejects.toMatchObject({ code: "AUTH_DELIVERY_UNAVAILABLE", httpStatus: 503 });
    expect(m.reserve).not.toHaveBeenCalled();
  });

  it.each(["+44, +1", "+44,", "invalid"])("rejects blocked destinations and malformed policies before reserving", async (policy) => {
    vi.stubEnv("HOSTED_AUTH_SMS_BLOCKED_CALLING_CODES", policy);
    await expect(sendHostedAuthSmsOtp({ prisma, phoneNumber, verification, source: "credential" }))
      .rejects.toMatchObject({ code: "AUTH_DELIVERY_UNAVAILABLE", httpStatus: 503 });
    expect(m.reserve).not.toHaveBeenCalled();
    expect(verification.send).not.toHaveBeenCalled();
  });

  it.each(["browser", "native", "credential"] as const)("stops %s before delivery if admission fails", async (source) => {
    vi.stubEnv("HOSTED_AUTH_SMS_BLOCKED_CALLING_CODES", "+44");
    m.reserve.mockRejectedValueOnce(new Error("Budget unavailable"));
    await expect(sendHostedAuthSmsOtp({ prisma, phoneNumber, verification, source })).rejects.toThrow("Budget unavailable");
    expect(m.reserve).toHaveBeenCalledWith({}, expect.objectContaining({ source, phoneNumber }));
    expect(verification.send).not.toHaveBeenCalled();
  });
});

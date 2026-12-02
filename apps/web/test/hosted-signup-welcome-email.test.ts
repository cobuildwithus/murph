import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  sendHostedSignupWelcomeEmailForMemberBestEffort,
} from "@/src/lib/hosted-onboarding/signup-welcome-email";

const mocks = vi.hoisted(() => ({
  getPrisma: vi.fn(),
  prisma: {
    hostedMember: {
      updateMany: vi.fn(),
    },
    readonly: true,
  },
  readHostedMemberCoreState: vi.fn(),
  readHostedMemberEmailAuthorization: vi.fn(),
  readHostedMemberRoutingState: vi.fn(),
}));

vi.mock("@/src/lib/prisma", async () => {
  const actual = await vi.importActual<typeof import("@/src/lib/prisma")>(
    "@/src/lib/prisma",
  );

  return {
    ...actual,
    getPrisma: mocks.getPrisma,
  };
});

vi.mock("@/src/lib/hosted-onboarding/hosted-member-store", async () => {
  const actual = await vi.importActual<
    typeof import("@/src/lib/hosted-onboarding/hosted-member-store")
  >("@/src/lib/hosted-onboarding/hosted-member-store");

  return {
    ...actual,
    readHostedMemberCoreState: mocks.readHostedMemberCoreState,
    readHostedMemberEmailAuthorization: mocks.readHostedMemberEmailAuthorization,
  };
});

vi.mock("@/src/lib/hosted-onboarding/hosted-member-routing-store", async () => {
  const actual = await vi.importActual<
    typeof import("@/src/lib/hosted-onboarding/hosted-member-routing-store")
  >("@/src/lib/hosted-onboarding/hosted-member-routing-store");

  return {
    ...actual,
    readHostedMemberRoutingState: mocks.readHostedMemberRoutingState,
  };
});

describe("hosted signup welcome email", () => {
  const emailEnv = {
    HOSTED_SIGNUP_WELCOME_EMAIL_FOUNDER_NAME: "Murph founder",
    HOSTED_SIGNUP_WELCOME_EMAIL_FROM: "Murph founder <founder@example.com>",
    RESEND_API_KEY: "re_test",
  };
  const fetchMock = vi.fn<typeof fetch>();

  function send(env: Record<string, string | undefined> = emailEnv) {
    return sendHostedSignupWelcomeEmailForMemberBestEffort({
      env,
      fetchImpl: fetchMock,
      memberId: "member_123",
    });
  }

  function sentPayload() {
    expect(fetchMock).toHaveBeenCalledTimes(1);
    return JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: "resend_email_123" })));
    mocks.getPrisma.mockReturnValue(mocks.prisma);
    mocks.prisma.hostedMember.updateMany.mockResolvedValue({ count: 1 });
    mocks.readHostedMemberCoreState.mockResolvedValue({ billingStatus: "active", suspendedAt: null });
    mocks.readHostedMemberEmailAuthorization.mockResolvedValue({
      verifiedEmail: { address: "member@example.com" },
    });
    mocks.readHostedMemberRoutingState.mockResolvedValue(null);
  });

  afterEach(() => {
    const warn = vi.mocked(console.warn);
    try {
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("claims the member welcome before sending the plain-text message with their assigned text route", async () => {
    mocks.readHostedMemberRoutingState.mockResolvedValue({ linqRecipientPhone: "+15550100099" });
    await send();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [input, init] = fetchMock.mock.calls[0]!;
    expect(input).toBe("https://api.resend.com/emails");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({
      Authorization: expect.stringMatching(/^Bearer\s+\S+$/u),
      "Content-Type": "application/json",
      "Idempotency-Key": "hosted-signup-welcome/member_123",
    });

    const payload = JSON.parse(String(init?.body));
    expect(payload).toEqual({
      from: "Murph founder <founder@example.com>",
      subject: "Welcome to Murph",
      text: expect.stringContaining("I'm Murph founder, the founder."),
      to: ["member@example.com"],
    });
    expect(payload).not.toHaveProperty("html");
    expect(payload.text).toContain("- Murph founder");
    expect(payload.text).toContain("Hit reply if anything's confusing or broken.");
    expect(payload.text).not.toContain("<");
    expect(payload.text).not.toContain("style=");

    expect(payload.text).toContain(
      "Best next step: bring Murph one real health question, task, data point, decision, or goal.",
    );
    expect(payload.text).toContain(
      "Text Murph at (+1) 555-010-0099 with whatever is on your mind about your health.",
    );
    expect(payload.text).not.toContain(
      "connect your wearable",
    );

    expect(mocks.readHostedMemberRoutingState).toHaveBeenCalledWith({
      memberId: "member_123",
      prisma: mocks.prisma,
    });
    expect(mocks.prisma.hostedMember.updateMany).toHaveBeenCalledWith({
      data: {
        signupWelcomeEmailAttemptedAt: expect.any(Date),
      },
      where: {
        billingStatus: "active",
        id: "member_123",
        signupWelcomeEmailAttemptedAt: null,
        suspendedAt: null,
      },
    });
    expect(
      mocks.prisma.hostedMember.updateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(fetchMock.mock.invocationCallOrder[0]);
  });

  it.each([
    { override: undefined, expected: "@route_test_bot" },
    { override: "@route_override_bot", expected: "@route_override_bot" },
    { override: "not valid", expected: "@route_test_bot" },
  ])("selects the Telegram route $expected with override $override", async ({ override, expected }) => {
    mocks.readHostedMemberRoutingState.mockResolvedValue({ telegramUserId: "telegram_user_123" });
    await send({ ...emailEnv, TELEGRAM_BOT_USERNAME: "route_test_bot", MURPH_TELEGRAM_USERNAME_OVERRIDE: override });
    expect(sentPayload().text).toContain(`Message Murph on Telegram at ${expected} with`);
  });

  it("includes the direct email route only for a verified recipient", async () => {
    await send();
    expect(sentPayload().text).toContain("Email Murph at mail@mail.withmurph.ai");
  });

  it("sends to the checkout email without granting it a direct reply route", async () => {
    mocks.readHostedMemberEmailAuthorization.mockResolvedValue({
      stripeCheckoutEmail: { address: "payer@example.com" },
      verifiedEmail: null,
    });
    await send();
    const payload = sentPayload();
    expect(payload.to).toEqual(["payer@example.com"]);
    expect(payload.text).toContain("connect any data you want Murph to use");
    expect(payload.text).not.toContain("mail@mail.withmurph.ai");
  });

  it.each([
    null,
    { billingStatus: "not_started", suspendedAt: null },
    { billingStatus: "active", suspendedAt: new Date("2026-03-01") },
  ])("skips ineligible members before reading their email", async (member) => {
    mocks.readHostedMemberCoreState.mockResolvedValue(member);
    await send();
    expect(mocks.readHostedMemberEmailAuthorization).not.toHaveBeenCalled();
    expect(mocks.prisma.hostedMember.updateMany).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips sending and claiming when no recipient is available", async () => {
    mocks.readHostedMemberEmailAuthorization.mockResolvedValue(null);
    await send();
    expect(mocks.readHostedMemberRoutingState).not.toHaveBeenCalled();
    expect(mocks.prisma.hostedMember.updateMany).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips sending and claiming when sender configuration is incomplete", async () => {
    await send({ ...emailEnv, HOSTED_SIGNUP_WELCOME_EMAIL_FOUNDER_NAME: undefined });
    expect(mocks.readHostedMemberRoutingState).not.toHaveBeenCalled();
    expect(mocks.prisma.hostedMember.updateMany).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("honors an existing durable attempt", async () => {
    mocks.prisma.hostedMember.updateMany.mockResolvedValueOnce({ count: 0 });
    await send();
    expect(mocks.prisma.hostedMember.updateMany).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("logs only status metadata when the provider rejects a claimed send", async () => {
    fetchMock.mockResolvedValueOnce(new Response("synthetic provider error", { status: 401 }));
    await expect(send()).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith("Hosted signup welcome email send failed.", {
      errorCode: "RESEND_SEND_FAILED",
      providerStatus: 401,
    });
    vi.mocked(console.warn).mockClear();
  });
});

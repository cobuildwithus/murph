import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  assertHostedNativeMemberAuthCurrentForRead: vi.fn(),
  assertHostedHistoricalLaunchConsentGranted: vi.fn(),
  createHostedDeviceSyncPublicIngressService: vi.fn(),
  createSdkSignInSession: vi.fn(),
  getPrisma: vi.fn(),
  readOptionalJsonObject: vi.fn(),
  requireHostedCompanionMemberAuthFromRequest: vi.fn(),
  validateCompanionSignInRequestBody: vi.fn(),
}));

vi.mock("@/src/lib/better-auth/native-auth", () => ({
  assertHostedNativeMemberAuthCurrentForRead: mocks.assertHostedNativeMemberAuthCurrentForRead,
}));
vi.mock("@/src/lib/legal/consent", () => ({
  assertHostedHistoricalLaunchConsentGranted: mocks.assertHostedHistoricalLaunchConsentGranted,
}));

vi.mock("@/src/lib/device-sync/companion", () => ({
  COMPANION_DEVICE_SYNC_PROVIDER: "junction",
  validateCompanionSignInRequestBody:
    mocks.validateCompanionSignInRequestBody,
}));

vi.mock("@/src/lib/device-sync/public-ingress-service", () => ({
  createHostedDeviceSyncPublicIngressService:
    mocks.createHostedDeviceSyncPublicIngressService,
}));

vi.mock("@/src/lib/http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/http")>()),
  readOptionalJsonObject: mocks.readOptionalJsonObject,
}));

vi.mock("@/src/lib/hosted-onboarding/companion-member-access", () => ({
  requireHostedCompanionMemberAuthFromRequest:
    mocks.requireHostedCompanionMemberAuthFromRequest,
}));

vi.mock("@/src/lib/prisma", () => ({
  getPrisma: mocks.getPrisma,
}));

type RouteModule = typeof import(
  "../app/api/device-sync/companion/sign-in-token/route"
);

let route: RouteModule;
const admittedAuth = { member: { id: "member_native" }, sessionId: "admitted-session" };

function request(body?: unknown): Request {
  return new Request(
    "https://app.example.test/api/device-sync/companion/sign-in-token",
    body === undefined
      ? { method: "POST" }
      : {
          body: JSON.stringify(body),
          headers: {
            "content-type": "application/json",
          },
          method: "POST",
        },
  );
}

describe("native companion signup token route", () => {
  beforeAll(async () => {
    route = await import(
      "../app/api/device-sync/companion/sign-in-token/route"
    );
  });

  beforeEach(() => {
    vi.clearAllMocks();
    const prisma = { label: "test-prisma" };
    mocks.getPrisma.mockReturnValue(prisma);
    mocks.readOptionalJsonObject.mockResolvedValue({
      connectionIntent: "connect",
      platform: "ios",
      timeZone: "America/Denver",
    });
    mocks.validateCompanionSignInRequestBody.mockReturnValue({
      connectionIntent: "connect",
      sourceProviderSlug: "apple_health_kit",
    });
    mocks.requireHostedCompanionMemberAuthFromRequest.mockResolvedValue(admittedAuth);
    mocks.createSdkSignInSession.mockResolvedValue({
      environment: "sandbox",
      signInToken: "junction-token-do-not-log",
    });
    mocks.createHostedDeviceSyncPublicIngressService.mockReturnValue({
      createSdkSignInSession: mocks.createSdkSignInSession,
    });
  });

  it("validates the public request before allowing account mutation", async () => {
    const incoming = request({ platform: "ios" });
    const response = await route.POST(incoming);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      environment: "sandbox",
      signInToken: "junction-token-do-not-log",
    });
    expect(
      mocks.validateCompanionSignInRequestBody.mock.invocationCallOrder[0],
    ).toBeLessThan(
      mocks.requireHostedCompanionMemberAuthFromRequest.mock
        .invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(
      mocks.requireHostedCompanionMemberAuthFromRequest,
    ).toHaveBeenCalledWith({
      prisma: { label: "test-prisma" },
      request: incoming,
      timeZone: "America/Denver",
    });
    expect(mocks.assertHostedNativeMemberAuthCurrentForRead).toHaveBeenCalledWith(admittedAuth, { label: "test-prisma" });
    expect(mocks.createSdkSignInSession).toHaveBeenCalledWith(
      "member_native",
      "junction",
      "connect",
      "apple_health_kit",
    );
  });

  it("does not create a member when request validation fails", async () => {
    mocks.validateCompanionSignInRequestBody.mockImplementationOnce(() => {
      throw hostedOnboardingError({
        code: "COMPANION_REQUEST_INVALID",
        httpStatus: 400,
        message: "Companion sign-in request is invalid.",
      });
    });

    const response = await route.POST(request({ platform: "web" }));

    expect(response.status).toBe(400);
    expect(
      mocks.requireHostedCompanionMemberAuthFromRequest,
    ).not.toHaveBeenCalled();
    expect(mocks.createSdkSignInSession).not.toHaveBeenCalled();
  });

  it("never reaches Junction when hosted signup or consent is incomplete", async () => {
    mocks.requireHostedCompanionMemberAuthFromRequest.mockRejectedValueOnce(
      hostedOnboardingError({
        code: "HOSTED_CONSENT_REQUIRED",
        httpStatus: 403,
        message: "Accept the Murph legal consent before continuing.",
      }),
    );

    const response = await route.POST(request());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "HOSTED_CONSENT_REQUIRED",
      },
    });
    expect(mocks.createSdkSignInSession).not.toHaveBeenCalled();
  });
});

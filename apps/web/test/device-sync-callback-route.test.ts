import { parseHostedRuntimeLogRequest } from "@murphai/hosted-execution/parsers";
import { deviceSyncError } from "@murphai/device-syncd/public-ingress";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { buildHostedDeviceSyncCallbackProof } from "@/src/lib/device-sync/browser-callback-proof";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";

import { createRouteContext } from "./route-test-helpers";

vi.mock("server-only", () => ({}));

const CALLBACK_STATE = "callback_state_1234567890";
const CALLBACK_URL =
  `https://control.example.test/api/device-sync/connect/junction/callback`
  + `?murph_state=${CALLBACK_STATE}&result=success`;

const mocks = vi.hoisted(() => ({
  tasks: [] as Array<() => Promise<void>>,
  writeLogs: vi.fn(),
  sendEmail: vi.fn(),
  createHostedDeviceSyncPublicIngressService: vi.fn(),
  discardConnectionCallback: vi.fn(),
  handleConnectionCallback: vi.fn(),
  requireActiveHostedAppSessionFromRequest: vi.fn(),
}));

vi.mock("next/server", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/server")>(),
  after: (task: () => Promise<void>) => mocks.tasks.push(task),
}));
vi.mock("@/src/lib/hosted-runtime-log/write", () => ({ writeHostedRuntimeLogs: mocks.writeLogs }));
vi.mock("@/src/lib/hosted-onboarding/resend-plain-text-email", () => ({ sendHostedResendPlainTextEmail: mocks.sendEmail }));

vi.mock("@/src/lib/device-sync/public-ingress-service", () => ({
  createHostedDeviceSyncPublicIngressService: mocks.createHostedDeviceSyncPublicIngressService,
}));

vi.mock("@/src/lib/hosted-onboarding/app-session", () => ({
  requireActiveHostedAppSessionFromRequest: mocks.requireActiveHostedAppSessionFromRequest,
}));

// The real error module stays unmocked so the route's isHostedOnboardingError
// check recognizes the instances the mocked session read rejects with.

type CallbackRouteModule =
  typeof import("../app/api/device-sync/connect/[provider]/callback/route");

let callbackRoute: CallbackRouteModule;

describe("hosted device-sync callback boundary", () => {
  beforeAll(async () => {
    callbackRoute = await import("../app/api/device-sync/connect/[provider]/callback/route");
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tasks.length = 0;
    mocks.writeLogs.mockResolvedValue(1);
    mocks.sendEmail.mockResolvedValue({ providerMessageId: "email_synthetic" });
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.stubEnv("HOSTED_LINQ_ALERT_EMAIL_FROM", "Alerts <alerts@example.test>");
    vi.stubEnv("HOSTED_PRODUCT_FEEDBACK_DIGEST_EMAILS", "ops@example.test");
    vi.stubEnv("RESEND_API_KEY", "re_synthetic");
    mocks.createHostedDeviceSyncPublicIngressService.mockReturnValue({
      discardConnectionCallback: mocks.discardConnectionCallback,
      handleConnectionCallback: mocks.handleConnectionCallback,
    });
    mocks.discardConnectionCallback.mockResolvedValue(undefined);
    mocks.handleConnectionCallback.mockResolvedValue({
      account: {
        id: "dsc_junction",
        provider: "junction",
      },
      connectSourceId: "garmin",
      connectTarget: "garmin",
      returnTo:
        "https://control.example.test/device-sync/connect/complete"
        + "?source=connect&connectSource=garmin&connectTarget=garmin",
    });
    mocks.requireActiveHostedAppSessionFromRequest.mockResolvedValue({
      member: { id: "member_a" },
      sessionId: "session_a",
    });
  });

  afterEach(async () => {
    await Promise.all(mocks.tasks.splice(0).map((task) => task()));
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("completes the connection and redirects when the initiating browser returns", async () => {
    const request = buildCallbackRequest();

    const response = await callbackRoute.GET(
      request,
      createRouteContext({ provider: "junction" }),
    );

    expect(response.status).toBe(302);
    expect(mocks.handleConnectionCallback).toHaveBeenCalledWith("junction", {
      expectedOwnerId: "member_a",
    });
    expect(mocks.discardConnectionCallback).not.toHaveBeenCalled();
    const destination = new URL(response.headers.get("location")!);
    expect(destination.pathname).toBe("/device-sync/connect/complete");
    expect(destination.searchParams.get("deviceSyncStatus")).toBe("connected");
    expect(destination.searchParams.get("deviceSyncProvider")).toBe("junction");
    // A newer concurrent start may own the provider proof slot by the time
    // this response applies, so no callback response may touch the cookie.
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("burns the callback state and returns to Connect for review when the URL arrives without its proof", async () => {
    const request = new Request(CALLBACK_URL);

    const response = await callbackRoute.GET(
      request,
      createRouteContext({ provider: "junction" }),
    );

    expect(response.status).toBe(302);
    const destination = new URL(response.headers.get("location")!);
    expect(destination.pathname).toBe("/connect");
    expect(destination.searchParams.get("deviceSyncStatus")).toBe("error");
    expect(destination.searchParams.get("deviceSyncError")).toBe("CALLBACK_PROOF_INVALID");
    expect(destination.searchParams.get("deviceSyncProvider")).toBe("junction");
    expect(mocks.discardConnectionCallback).toHaveBeenCalledWith("junction", {
      expectedOwnerId: "member_a",
    });
    expect(mocks.handleConnectionCallback).not.toHaveBeenCalled();
    // The single provider-wide proof slot may belong to a newer concurrent
    // flow, so an unmatched callback must not clear it.
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("keeps an expired revisit after success out of failure emails and records a bounded diagnostic", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T10:00:00Z"));
    const first = await callbackRoute.GET(buildCallbackRequest(), createRouteContext({ provider: "junction" }));
    expect(new URL(first.headers.get("location")!).searchParams.get("deviceSyncStatus")).toBe("connected");
    vi.setSystemTime(new Date("2026-01-01T13:00:00Z"));
    const revisit = await callbackRoute.GET(new Request(CALLBACK_URL), createRouteContext({ provider: "junction" }));
    expect(new URL(revisit.headers.get("location")!).pathname).toBe("/connect");
    expect(revisit.headers.get("set-cookie")).toBeNull();
    expect(mocks.handleConnectionCallback).toHaveBeenCalledTimes(1);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    await mocks.tasks.shift()!();
    expect(mocks.writeLogs).toHaveBeenCalledWith({
      userId: "member_a",
      entries: [{ at: "2026-01-01T13:00:00.000Z", component: "device-sync", phase: "invoke",
        eventCode: "device-sync.callback_rejected", errorCode: "CALLBACK_PROOF_MISSING",
        level: "info", redactedJson: { provider: "junction" } }],
    });
    const { entries } = mocks.writeLogs.mock.calls[0]![0];
    expect(parseHostedRuntimeLogRequest({ entries }).entries).toHaveLength(1);
    expect(JSON.stringify(entries)).not.toContain(CALLBACK_STATE);
  });

  it("keeps a proof-valid return after finalized admission neutral without claiming success", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const request = buildCallbackRequest();
    const first = await callbackRoute.GET(request.clone(), createRouteContext({ provider: "junction" }));
    expect(new URL(first.headers.get("location")!).searchParams.get("deviceSyncStatus")).toBe("connected");
    mocks.handleConnectionCallback.mockRejectedValueOnce(deviceSyncError({
      code: "OAUTH_STATE_INVALID", httpStatus: 400,
      message: "OAuth state is invalid or expired.", retryable: false,
    }));

    const revisit = await callbackRoute.GET(request.clone(), createRouteContext({ provider: "junction" }));
    const destination = new URL(revisit.headers.get("location")!);
    expect(destination.pathname).toBe("/connect");
    expect(destination.searchParams.get("deviceSyncError")).toBe("OAUTH_STATE_INVALID");
    expect(destination.searchParams.get("deviceSyncStatus")).not.toBe("connected");
    expect(revisit.headers.get("set-cookie")).toBeNull();
    expect(mocks.discardConnectionCallback).not.toHaveBeenCalled();
    expect(mocks.handleConnectionCallback).toHaveBeenLastCalledWith("junction", { expectedOwnerId: "member_a" });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    await mocks.tasks.shift()!();
    const { entries } = mocks.writeLogs.mock.calls[0]![0];
    expect(entries[0]).toMatchObject({ eventCode: "device-sync.callback_rejected", errorCode: "OAUTH_STATE_INVALID", level: "info", redactedJson: { provider: "junction" } });
    expect(parseHostedRuntimeLogRequest({ entries }).entries).toHaveLength(1);
    expect(JSON.stringify(entries)).not.toContain(CALLBACK_STATE);
  });

  it("does not claim success for unavailable state without a known earlier completion", async () => {
    mocks.handleConnectionCallback.mockRejectedValueOnce(deviceSyncError({
      code: "OAUTH_STATE_INVALID", httpStatus: 400,
      message: "OAuth state is invalid or expired.", retryable: false,
    }));
    const response = await callbackRoute.GET(buildCallbackRequest(), createRouteContext({ provider: "junction" }));
    const destination = new URL(response.headers.get("location")!);
    expect(destination.pathname).toBe("/connect");
    expect(destination.searchParams.get("deviceSyncStatus")).not.toBe("connected");
    expect(destination.searchParams.get("deviceSyncError")).toBe("OAUTH_STATE_INVALID");
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.discardConnectionCallback).not.toHaveBeenCalled();
  });

  it.each(["OAUTH_STATE_OWNER_MISMATCH", "OAUTH_PROVIDER_MISMATCH", "OAUTH_CALLBACK_REJECTED"])("preserves failure handling for %s", async (code) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.handleConnectionCallback.mockRejectedValueOnce(deviceSyncError({
      code, httpStatus: 403, message: "Synthetic callback rejection.", retryable: false,
    }));
    const response = await callbackRoute.GET(buildCallbackRequest(), createRouteContext({ provider: "junction" }));
    expect(new URL(response.headers.get("location")!).searchParams.get("deviceSyncError")).toBe(code);
    expect(mocks.sendEmail).toHaveBeenCalledOnce();
    expect(mocks.tasks).toHaveLength(0);
  });

  it("omits unrecognized provider path text from diagnostics", async () => {
    await callbackRoute.GET(new Request(CALLBACK_URL), createRouteContext({ provider: "private-provider-value" }));
    await mocks.tasks.shift()!();
    const payload = mocks.writeLogs.mock.calls[0]![0];
    expect(payload.entries[0].redactedJson).toEqual({ provider: "unknown" });
    expect(JSON.stringify(payload)).not.toContain("private-provider-value");
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain("private-provider-value");
  });

  it("recovers even when the diagnostic database fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.writeLogs.mockRejectedValueOnce(new Error("synthetic storage failure"));
    const response = await callbackRoute.GET(new Request(CALLBACK_URL), createRouteContext({ provider: "junction" }));
    expect(new URL(response.headers.get("location")!).pathname).toBe("/connect");
    await expect(mocks.tasks.shift()!()).resolves.toBeUndefined();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("rejects the initiating browser proof when the active member changes", async () => {
    mocks.requireActiveHostedAppSessionFromRequest.mockResolvedValueOnce({
      member: { id: "member_b" },
      sessionId: "session_b",
    });

    const response = await callbackRoute.GET(
      buildCallbackRequest(),
      createRouteContext({ provider: "junction" }),
    );

    expect(response.status).toBe(302);
    const destination = new URL(response.headers.get("location")!);
    expect(destination.pathname).toBe("/connect");
    expect(destination.searchParams.get("deviceSyncStatus")).toBe("error");
    expect(mocks.discardConnectionCallback).toHaveBeenCalledWith("junction", {
      expectedOwnerId: "member_b",
    });
    expect(mocks.handleConnectionCallback).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("routes a signed-out callback to Connect recovery without touching state or proof", async () => {
    mocks.requireActiveHostedAppSessionFromRequest.mockRejectedValueOnce(hostedOnboardingError({
      code: "APP_SESSION_REQUIRED",
      httpStatus: 401,
      message: "An active app session is required.",
      retryable: false,
    }));

    const response = await callbackRoute.GET(
      buildCallbackRequest(),
      createRouteContext({ provider: "junction" }),
    );

    expect(response.status).toBe(302);
    const destination = new URL(response.headers.get("location")!);
    expect(destination.pathname).toBe("/connect");
    expect(destination.searchParams.get("deviceSyncStatus")).toBe("error");
    expect(destination.searchParams.get("deviceSyncError")).toBe("CALLBACK_SESSION_REQUIRED");
    expect(mocks.discardConnectionCallback).not.toHaveBeenCalled();
    expect(mocks.handleConnectionCallback).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("preserves source intent on provider callback error redirects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.handleConnectionCallback.mockRejectedValueOnce(deviceSyncError({
      code: "OAUTH_CALLBACK_REJECTED",
      details: {
        connectSourceId: "garmin",
        connectTarget: "garmin",
        provider: "junction",
        returnTo: "https://control.example.test/connect",
      },
      httpStatus: 400,
      message: "synthetic private provider detail",
      retryable: false,
    }));

    const response = await callbackRoute.GET(
      buildCallbackRequest(),
      createRouteContext({ provider: "junction" }),
    );

    expect(response.status).toBe(302);
    const location = response.headers.get("location")!;
    expect(location).toContain("deviceSyncStatus=error");
    expect(location).toContain("deviceSyncError=OAUTH_CALLBACK_REJECTED");
    expect(location).toContain("connectSource=garmin");
    expect(location).toContain("connectTarget=garmin");
    expect(warn).toHaveBeenCalledWith("Hosted device-sync connection callback failed.", {
      errorCode: "OAUTH_CALLBACK_REJECTED",
      httpStatus: 400,
      provider: "junction",
    });
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("sends replayed callbacks back without asserting a second outcome", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.handleConnectionCallback.mockRejectedValueOnce(deviceSyncError({
      code: "OAUTH_STATE_REPLAYED",
      details: {
        provider: "junction",
        returnTo:
          "https://control.example.test/device-sync/connect/complete"
          + "?source=assistant&deviceSyncStatus=connected",
      },
      httpStatus: 409,
      message: "OAuth callback state was already handled by an earlier delivery.",
      retryable: false,
    }));

    const response = await callbackRoute.GET(
      buildCallbackRequest(),
      createRouteContext({ provider: "junction" }),
    );

    expect(response.status).toBe(302);
    const destination = new URL(response.headers.get("location")!);
    expect(destination.searchParams.get("source")).toBe("assistant");
    expect(destination.searchParams.get("deviceSyncStatus")).toBeNull();
    expect(destination.searchParams.get("deviceSyncError")).toBeNull();
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("routes unexpected completion failures to the Connect error notice", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.handleConnectionCallback.mockRejectedValueOnce(new Error("boom"));

    const response = await callbackRoute.GET(
      buildCallbackRequest(),
      createRouteContext({ provider: "junction" }),
    );

    expect(response.status).toBe(302);
    const destination = new URL(response.headers.get("location")!);
    expect(destination.pathname).toBe("/connect");
    expect(destination.searchParams.get("deviceSyncStatus")).toBe("error");
    expect(destination.searchParams.get("deviceSyncError")).toBe("CALLBACK_FAILED");
    expect(destination.searchParams.get("deviceSyncProvider")).toBe("junction");
    expect(errorSpy).toHaveBeenCalledWith(
      "Hosted device-sync connection callback failed unexpectedly.",
      expect.objectContaining({
        errorType: "Error",
        provider: "junction",
      }),
    );
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("routes an undecodable provider callback to the Connect error notice", async () => {
    const response = await callbackRoute.GET(
      buildCallbackRequest(),
      createRouteContext({ provider: "%E0%A4%A" }),
    );

    expect(response.status).toBe(302);
    const destination = new URL(response.headers.get("location")!);
    expect(destination.pathname).toBe("/connect");
    expect(destination.searchParams.get("deviceSyncStatus")).toBe("error");
    expect(destination.searchParams.get("deviceSyncError")).toBe("CALLBACK_FAILED");
    expect(mocks.createHostedDeviceSyncPublicIngressService).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("falls back to a Connect completion redirect when the stored returnTo is missing", async () => {
    mocks.handleConnectionCallback.mockResolvedValueOnce({
      account: {
        id: "dsc_junction",
        provider: "junction",
      },
      connectSourceId: null,
      connectTarget: null,
      returnTo: null,
    });

    const response = await callbackRoute.GET(
      buildCallbackRequest(),
      createRouteContext({ provider: "junction" }),
    );

    expect(response.status).toBe(302);
    const destination = new URL(response.headers.get("location")!);
    expect(destination.pathname).toBe("/connect");
    expect(destination.searchParams.get("deviceSyncStatus")).toBe("connected");
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});

function buildProofCookie(): string {
  const { cookie } = buildHostedDeviceSyncCallbackProof({
    memberId: "member_a",
    provider: "junction",
    sessionId: "session_a",
    state: CALLBACK_STATE,
  });
  return cookie.split(";", 1)[0] ?? "";
}

function buildCallbackRequest(): Request {
  return new Request(CALLBACK_URL, {
    headers: {
      cookie: buildProofCookie(),
    },
  });
}

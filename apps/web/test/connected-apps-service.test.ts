import { createHash } from "node:crypto";
import { GET as completeCallback } from "../app/integrations/connect/complete/route";
import { POST as startCompanion } from "../app/api/connected-apps/companion/apps/[appId]/start/route";

vi.mock("@/src/lib/better-auth/config", () => ({ requireHostedBetterAuthConfig: () => ({}) }));
vi.mock("@/src/lib/better-auth/session", () => ({
  readHostedAuthSession: async () => ({ session: { member: { id: "hbm_member" } } }),
}));

import { APIConnectionTimeoutError, APIUserAbortError } from "@composio/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMocks = vi.hoisted(() => ({
  getPrisma: vi.fn(),
}));

// Row fixtures retain their state-based access decisions; the PostgreSQL
// proof exercises the database-filtered boolean gate.
vi.mock("@/src/lib/hosted-onboarding/member-access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/src/lib/hosted-onboarding/member-access")>();
  return {
    ...actual,
    readActiveHostedMemberAccess: async (
      input: Parameters<typeof actual.readActiveHostedMemberAccess>[0],
    ) => await actual.readActiveHostedMemberAccessState(input) !== null,
  };
});

vi.mock("@/src/lib/prisma", () => ({
  getPrisma: prismaMocks.getPrisma,
}));

import {
  completeHostedConnectedAppConnection,
  executeHostedConnectedAppsRequest,
  startHostedConnectedAppConnection,
} from "@/src/lib/connected-apps/service";
import { ComposioConnectedAppsRequestError } from "@/src/lib/connected-apps/composio";
import { HOSTED_CONNECTED_APP_STARTED_INTENT_OWNER_GRACE_MS } from "@/src/lib/connected-apps/connect-intent-ownership";
import { isHostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { jsonError, jsonOk } from "@/src/lib/hosted-onboarding/http";

interface MemberRow {
  accountGroupMemberships?: Array<{
    group: { billingStatus: string; suspendedAt: Date | null };
    status: string;
  }>;
  billingStatus: "active" | "canceled" | "not_started";
  id: string;
  suspendedAt: Date | null;
}

interface IntentRow {
  createdAt: Date;
  alias: string | null;
  claimHash: string;
  completedAt: Date | null;
  connectedAccountId: string | null;
  expiresAt: Date;
  memberId: string;
  startedAt: Date | null;
  toolkit: string;
}

interface SessionRow {
  createdAt: Date;
  memberId: string;
  policyRevision: number;
  remoteSessionId: string;
  updatedAt: Date;
}

interface IntentWhere {
  claimHash?: string;
  completedAt?: null;
  connectedAccountId?: string;
  expiresAt?: {
    gt?: Date;
    lte?: Date;
  };
  memberId?: string;
  startedAt?: null | {
    not: null;
  };
}

interface IntentUpdateData {
  completedAt?: Date | null;
  connectedAccountId?: string | null;
  startedAt?: Date | null;
}

interface FakePrisma {
  $queryRaw: (...args: unknown[]) => Promise<unknown[]>;
  $transaction: <T>(
    callback: (tx: FakePrisma) => Promise<T> | T,
    options?: unknown,
  ) => Promise<T>;
  hostedConnectedAppConnectIntent: {
    count: (input: { where: { memberId: string; createdAt: { gte: Date } }; take: number }) => Promise<number>;
    create: (input: {
      data: {
        alias: string | null;
        claimHash: string;
        startedAt?: Date;
        expiresAt: Date;
        memberId: string;
        toolkit: string;
      };
    }) => Promise<IntentRow>;
    deleteMany: (input: { where?: IntentWhere }) => Promise<{ count: number }>;
    groupBy: (input: {
      by: ["connectedAccountId"];
      _max: { completedAt: true };
      where: {
        completedAt: { not: null };
        connectedAccountId: { in: string[] };
        memberId: string;
      };
    }) => Promise<Array<{
      _max: { completedAt: Date | null };
      connectedAccountId: string | null;
    }>>;
    findUnique: (input: { where: { claimHash: string } }) => Promise<IntentRow | null>;
    update: (input: {
      data: IntentUpdateData;
      where: { claimHash: string };
    }) => Promise<IntentRow>;
    updateMany: (input: {
      data: IntentUpdateData;
      where: IntentWhere;
    }) => Promise<{ count: number }>;
  };
  hostedConnectedAppsSession: {
    findUnique: (input: { where: { memberId: string } }) => Promise<SessionRow | null>;
    upsert: (input: {
      create: {
        memberId: string;
        policyRevision: number;
        remoteSessionId: string;
      };
      update: {
        policyRevision: number;
        remoteSessionId: string;
      };
      where: { memberId: string };
    }) => Promise<SessionRow>;
  };
  hostedMember: {
    findUnique: (input: {
      where: { id: string };
    }) => Promise<unknown>;
  };
}

class ConnectedAppsPrismaHarness {
  readonly intents = new Map<string, IntentRow>();
  readonly members = new Map<string, MemberRow>();
  readonly sessions = new Map<string, SessionRow>();
  readonly prisma: FakePrisma;

  constructor() {
    this.members.set("hbm_member", {
      billingStatus: "active",
      id: "hbm_member",
      suspendedAt: null,
    });
    this.members.set("hbm_other", {
      billingStatus: "active",
      id: "hbm_other",
      suspendedAt: null,
    });

    const prisma: FakePrisma = {
      $queryRaw: vi.fn(async () => []),
      $transaction: vi.fn(async (callback) => callback(prisma)),
      hostedConnectedAppConnectIntent: {
        count: vi.fn(async ({ where, take }) => [...this.intents.values()]
          .filter(row => row.memberId === where.memberId && row.createdAt >= where.createdAt.gte)
          .slice(0, take).length),
        create: vi.fn(async ({ data }) => {
          const row: IntentRow = {
            createdAt: new Date(),
            alias: data.alias,
            claimHash: data.claimHash,
            completedAt: null,
            connectedAccountId: null,
            expiresAt: data.expiresAt,
            memberId: data.memberId,
            startedAt: data.startedAt ?? null,
            toolkit: data.toolkit,
          };
          this.intents.set(row.claimHash, row);
          return cloneIntent(row);
        }),
        deleteMany: vi.fn(async ({ where }) => {
          let count = 0;
          for (const [claimHash, row] of this.intents) {
            if (!matchesIntentWhere(row, where)) {
              continue;
            }
            this.intents.delete(claimHash);
            count += 1;
          }
          return { count };
        }),
        groupBy: vi.fn(async ({ where }) =>
          [...this.intents.values()]
            .filter((row) =>
              row.memberId === where.memberId &&
              row.completedAt !== null &&
              row.connectedAccountId !== null &&
              where.connectedAccountId.in.includes(row.connectedAccountId)
            )
            .sort((left, right) =>
              (right.completedAt?.getTime() ?? 0) -
              (left.completedAt?.getTime() ?? 0)
            )
            .filter((row, index, rows) => rows.findIndex(r => r.connectedAccountId === row.connectedAccountId) === index)
            .map((row) => ({
              _max: { completedAt: row.completedAt },
              connectedAccountId: row.connectedAccountId,
            }))),
        findUnique: vi.fn(async ({ where }) =>
          cloneNullableIntent(this.intents.get(where.claimHash) ?? null)
        ),
        update: vi.fn(async ({ data, where }) => {
          const row = this.intents.get(where.claimHash);
          if (!row) {
            throw new Error(`Missing test intent ${where.claimHash}`);
          }
          applyIntentUpdate(row, data);
          return cloneIntent(row);
        }),
        updateMany: vi.fn(async ({ data, where }) => {
          let count = 0;
          for (const row of this.intents.values()) {
            if (!matchesIntentWhere(row, where)) {
              continue;
            }
            applyIntentUpdate(row, data);
            count += 1;
          }
          return { count };
        }),
      },
      hostedConnectedAppsSession: {
        findUnique: vi.fn(async ({ where }) =>
          cloneNullableSession(this.sessions.get(where.memberId) ?? null)
        ),
        upsert: vi.fn(async ({ create, update, where }) => {
          const existing = this.sessions.get(where.memberId);
          const now = new Date();
          const row: SessionRow = existing
            ? {
                ...existing,
                policyRevision: update.policyRevision,
                remoteSessionId: update.remoteSessionId,
                updatedAt: now,
              }
            : {
                createdAt: now,
                memberId: create.memberId,
                policyRevision: create.policyRevision,
                remoteSessionId: create.remoteSessionId,
                updatedAt: now,
              };
          this.sessions.set(where.memberId, row);
          return cloneSession(row);
        }),
      },
      hostedMember: {
        findUnique: vi.fn(async ({ where }) => {
          const member = this.members.get(where.id);
          return member
            ? {
                accountGroupMemberships: member.accountGroupMemberships ?? [],
                billingStatus: member.billingStatus,
                suspendedAt: member.suspendedAt,
                threadContainer: null,
              }
            : null;
        }),
      },
    };
    this.prisma = prisma;
  }

  intentForClaim(claim: string): IntentRow | null {
    return this.intents.get(hashClaim(claim)) ?? null;
  }
}

describe("connected-app service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv("COMPOSIO_API_KEY", "secret-test-key");
    vi.stubEnv("COMPOSIO_BASE_URL", "https://backend.composio.test");
    vi.stubEnv("COMPOSIO_CONNECTED_APP_TOOLKITS", "gmail,googlecalendar");
    vi.stubEnv("COMPOSIO_MAX_ACCOUNTS_PER_TOOLKIT", "5");
    vi.stubEnv("HOSTED_ONBOARDING_PUBLIC_BASE_URL", "https://hosted.example.test");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("allows the 15th recent intent for a member and refuses the 16th companion start before provider egress", async () => {
    const harness = installPrismaHarness();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-04T10:00:00Z"));
    await createConnectClaim("hbm_member");
    vi.setSystemTime(new Date("2026-05-04T10:45:01Z"));
    await createConnectClaim("hbm_other");
    for (let i = 0; i < 14; i++) await createConnectClaim("hbm_member");
    const fetch = vi.fn(async (url: string) => new URL(url).pathname.endsWith("/link")
      ? jsonResponse({ connected_account_id: "ca_crater", redirect_url: "https://provider.example.test/authorize" })
      : jsonResponse({ session_id: "session_crater" }));
    vi.stubGlobal("fetch", fetch);
    try {
      expect((await startCompanionGmail("ios")).status).toBe(200);
      fetch.mockClear();
      const size = harness.intents.size;
      const refused = await startCompanionGmail("ios");
      expect(refused.status).toBe(429);
      expect((await refused.json()).error).toMatchObject({
        code: "CONNECTED_APPS_START_LIMIT_REACHED", retryable: true,
        message: "Too many sign-ins started. Try again in a little while.",
      });
      expect(harness.intents.size).toBe(size);
      expect(fetch).not.toHaveBeenCalled();
      await createConnectClaim("hbm_member");
      expect(harness.intents.size).toBe(size + 1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([["ios", "ai.withmurph.app"], ["ios-dev", "ai.withmurph.app.dev"]])(
    "starts a bearer connection and returns verified success or error to %s", async (appReturn, scheme) => {
      const harness = installPrismaHarness();
      let callbackUrl = "";
      const verify = createVerificationFetch();
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (path === "/api/v3.1/tool_router/session") {
          expect(readJsonBody(init).user_id).toBe("hbm_member");
          return jsonResponse({ session_id: "session_nebula" });
        }
        if (path === "/api/v3.1/tool_router/session/session_nebula/link") {
          const body = readJsonBody(init);
          expect(body.toolkit).toBe("gmail");
          callbackUrl = readStringProperty(body, "callback_url");
          return jsonResponse({ connected_account_id: "ca_work", redirect_url: "https://provider.example.test/authorize" });
        }
        return verify(url, init);
      });
      try {
        const started = await startCompanionGmail(appReturn);
        expect(started.status).toBe(200);
        expect(await started.json()).toEqual({ authorizationUrl: "https://provider.example.test/authorize" });
        const callback = new URL(callbackUrl);
        expect(callback.origin + callback.pathname).toBe("https://hosted.example.test/integrations/connect/complete");
        expect(callback.searchParams.get("appReturn")).toBe(appReturn);
        const claim = callback.searchParams.get("claim")!;
        expect(harness.intentForClaim(claim)).toMatchObject({ memberId: "hbm_member", toolkit: "gmail", completedAt: null });
        const denied = await completeCallback(new Request(callback));
        expect(denied.status).toBe(302);
        expect(denied.headers.get("location")).toBe(`${scheme}://connect-return?status=error`);
        expect(verify).not.toHaveBeenCalled();
        callback.searchParams.set("status", "success");
        callback.searchParams.set("connected_account_id", "ca_work");
        const completed = await completeCallback(new Request(callback));
        expect(completed.status).toBe(302);
        expect(completed.headers.get("location")).toBe(`${scheme}://connect-return?app=gmail&status=success`);
        expect(completed.headers.get("cache-control")).toBe("no-store");
        expect(completed.headers.get("referrer-policy")).toBe("no-referrer");
        expect(verify).toHaveBeenCalledOnce();
        expect(harness.intentForClaim(claim)?.completedAt).toBeInstanceOf(Date);
        const replay = await completeCallback(new Request(callback));
        expect(replay.headers.get("location")).toBe(`${scheme}://connect-return?status=error`);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("returns browser callbacks to the existing Settings dialog on both outcomes", async () => {
    installPrismaHarness();
    const claim = await createConnectClaim("hbm_member");
    await startHostedConnectedAppConnection({ claim, memberId: "hbm_member", fetchImpl: createStartFetch({
      claim, remoteSessionId: "session_sky",
    }) });
    vi.stubGlobal("fetch", createVerificationFetch());
    try {
      const url = new URL("https://hosted.example.test/integrations/connect/complete");
      url.searchParams.set("claim", claim);
      url.searchParams.set("status", "success");
      url.searchParams.set("connected_account_id", "ca_work");
      const success = await completeCallback(new Request(url));
      expect(success.status).toBe(303);
      expect(success.headers.get("location")).toBe("/settings?connectedAppCompletion=1&connectedAppStatus=success&toolkit=gmail&alias=work");
      for (const appReturn of [null, "https://unrelated.example.test"]) {
        if (appReturn) url.searchParams.set("appReturn", appReturn);
        const failure = await completeCallback(new Request(url));
        expect(failure.status).toBe(303);
        expect(failure.headers.get("location")).toBe("/settings?connectedAppCompletion=1&connectedAppStatus=error");
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("private Composio transport diagnostics", () => {
    beforeEach(() => {
      vi.stubEnv("NODE_ENV", "production");
      installPrismaHarness();
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      {
        label: "socket",
        diagnostic: "socket",
        cause: () => new TypeError("private-fetch-message", {
          cause: Object.assign(new Error("private-socket-message"), { code: "ECONNRESET" }),
        }),
      },
      {
        label: "DNS",
        diagnostic: "dns",
        cause: () => new TypeError("private-fetch-message", {
          cause: { code: "ENOTFOUND", name: "private-name", message: "private-message" },
        }),
      },
      {
        label: "connect",
        diagnostic: "connect",
        cause: () => Object.assign(new Error("private-connect-message"), { code: "ECONNREFUSED" }),
      },
      {
        label: "SDK timeout",
        diagnostic: "sdk_timeout",
        cause: () => Object.assign(
          new APIConnectionTimeoutError({ message: "private-timeout-message" }),
          { cause: Object.assign(new Error("private-socket-message"), { code: "ECONNRESET" }) },
        ),
      },
      {
        label: "SDK abort",
        diagnostic: "abort",
        cause: () => new APIUserAbortError({ message: "private-abort-message" }),
      },
      {
        label: "nested abort",
        diagnostic: "abort",
        cause: () => new TypeError("private-fetch-message", {
          cause: new DOMException("private-abort-message", "AbortError"),
        }),
      },
      {
        label: "unknown private metadata",
        diagnostic: "unknown",
        cause: () => Object.assign(new Error("private-message ENOTFOUND"), {
          name: "private-custom-class",
          code: "ECONNRESET-private-code",
          stack: "private-stack https://private.example.test/?token=private-secret",
        }),
      },
      {
        label: "cyclic unknown",
        diagnostic: "unknown",
        cause: () => {
          const error = new Error("private-cycle");
          error.cause = error;
          return error;
        },
      },
      {
        label: "depth-limited unknown",
        diagnostic: "unknown",
        cause: () => {
          let error: Error = Object.assign(new Error("private-root"), { code: "ENOTFOUND" });
          for (let depth = 0; depth < 8; depth += 1) {
            error = new Error("private-wrapper", { cause: error });
          }
          return error;
        },
      },
      {
        label: "ambiguous direct write",
        diagnostic: "socket",
        directWrite: true,
        cause: () => Object.assign(new Error("private-write-message"), { code: "ECONNRESET" }),
      },
    ])("keeps $label observable only in the existing route log", async (scenario) => {
      const directWrite = "directWrite" in scenario && scenario.directWrite === true;
      const failure = scenario.cause();
      const fetchImpl = vi.fn(async (url: string | URL | Request): Promise<Response> => {
        const pathname = new URL(String(url)).pathname;
        if (directWrite && pathname === "/api/v3.1/connected_accounts") {
          return jsonResponse({
            items: [{
              id: "ca_calendar",
              is_disabled: false,
              status: "ACTIVE",
              toolkit: { slug: "googlecalendar" },
            }],
          });
        }
        expect(pathname).toBe(directWrite
          ? "/api/v3.1/tools/execute/GOOGLECALENDAR_CREATE_EVENT"
          : "/api/v3.1/connected_accounts");
        throw failure;
      });
      const error = await executeHostedConnectedAppsRequest({
        fetchImpl,
        memberId: "hbm_member",
        request: directWrite
          ? {
              operation: "execute",
              input: {
                account: "ca_calendar",
                agentApproved: true,
                arguments: {
                  event_duration_hour: 0,
                  event_duration_minutes: 30,
                  start_datetime: "2026-07-01T10:00:00-04:00",
                  summary: "private-summary",
                  timezone: "America/New_York",
                },
                toolSlug: "GOOGLECALENDAR_CREATE_EVENT",
              },
            }
          : { operation: "manage", input: { action: "list" } },
      }).catch((value: unknown) => value);
      if (!isHostedOnboardingError(error)
        || !(error.cause instanceof ComposioConnectedAppsRequestError)) {
        throw new Error("Expected the original mapped Composio failure.");
      }
      const cause = error.cause;
      const transport = directWrite ? cause.cause : cause;
      if (!(transport instanceof ComposioConnectedAppsRequestError)) {
        throw new Error("Expected the transport cause inside the write wrapper.");
      }
      const transportMessage =
        `Composio is temporarily unavailable. Transport diagnostic: ${scenario.diagnostic}.`;
      const causeMessage = directWrite
        ? `Composio calendar event creation returned an ambiguous result. ${transportMessage}`
        : transportMessage;
      expect(transport).toMatchObject({
        message: transportMessage,
        retryable: null,
        status: null,
        type: "composio_transport_error",
      });
      expect(cause.retryable).toBe(directWrite ? false : null);
      const transportCause = transport.cause;
      if (scenario.diagnostic === "sdk_timeout") {
        // The SDK replaces timeout-looking fetch failures before our wrapper.
        expect(transportCause).toBeInstanceOf(APIConnectionTimeoutError);
        expect(transportCause).toHaveProperty("message", "Request timed out.");
        expect(transportCause).not.toHaveProperty("cause");
        expect(transportCause).not.toBe(failure);
      } else {
        expect(transportCause).toBe(failure);
      }
      const expectedError = {
        code: "CONNECTED_APPS_PROVIDER_UNAVAILABLE",
        details: {
          ...(directWrite ? { operationName: "GOOGLECALENDAR_CREATE_EVENT" } : {}),
          type: "composio_transport_error",
        },
        message: directWrite
          ? "The connected-app request could not be completed."
          : "Connected apps are temporarily unavailable.",
        retryable: !directWrite,
      };
      const status = directWrite ? 502 : 503;
      expect(error).toMatchObject({ ...expectedError, httpStatus: status });
      expect(console.error).not.toHaveBeenCalled();
      expect(console.warn).not.toHaveBeenCalled();
      const response = jsonError(error);
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: expectedError });
      expect(error.cause).toBe(cause);
      expect(transport.cause).toBe(transportCause);
      const log = vi.mocked(console.error);
      expect(log).toHaveBeenCalledTimes(1);
      expect(console.warn).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith("Hosted onboarding route failed.", expect.objectContaining({
        errorCauseType: "ComposioConnectedAppsRequestError",
        errorCauseMessage: causeMessage,
        errorResponseRetryable: !directWrite,
        errorResponseStatus: status,
      }));
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-|secret-test-key|hbm_member|ca_calendar/);
      expect(fetchImpl).toHaveBeenCalledTimes(directWrite ? 2 : 1);
    });

    it.each([200, 400, 502])("preserves provider HTTP %i without transport diagnostics", async (status) => {
      const fetchImpl = vi.fn(async (): Promise<Response> => jsonResponse(
        status === 200
          ? { items: [] }
          : { error: { code: 2502, slug: "UPSTREAM_UNAVAILABLE", message: "private-provider-message" } },
        status,
      ));
      let failure: unknown;
      const response = await executeHostedConnectedAppsRequest({
        fetchImpl,
        memberId: "hbm_member",
        request: { operation: "manage", input: { action: "list" } },
      }).then(
        (result) => jsonOk(result),
        (error: unknown) => {
          failure = error;
          return jsonError(error);
        },
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      if (status === 200) {
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ accounts: [] });
        expect(console.error).not.toHaveBeenCalled();
        expect(console.warn).not.toHaveBeenCalled();
        return;
      }
      if (!isHostedOnboardingError(failure)
        || !(failure.cause instanceof ComposioConnectedAppsRequestError)) {
        throw new Error("Expected the unchanged provider HTTP error.");
      }
      const retryable = status >= 500;
      const expectedError = {
        code: "CONNECTED_APPS_PROVIDER_UNAVAILABLE",
        details: { statusCode: status, type: "composio_http_error" },
        message: retryable
          ? "Connected apps are temporarily unavailable."
          : "The connected-app request could not be completed.",
        retryable,
      };
      expect(response.status).toBe(retryable ? 503 : 400);
      expect(await response.json()).toEqual({ error: expectedError });
      expect(failure.cause.status).toBe(status);
      expect(failure.cause.cause).toBeUndefined();
      const log = vi.mocked(retryable ? console.error : console.warn);
      expect(log).toHaveBeenCalledTimes(1);
      expect(retryable ? console.warn : console.error).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith("Hosted onboarding route failed.", expect.objectContaining({
        errorCauseMessage: `Composio request failed with status ${status}. Provider error: code=2502, slug=UPSTREAM_UNAVAILABLE.`,
      }));
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/Transport diagnostic|private-/);
    });
  });

  it.each([401, 403, 429, 503])("keeps upstream weather HTTP %s failures on the server side", async status => {
    vi.stubEnv("OPENWEATHER_API_KEY", "synthetic-weather-key");
    installPrismaHarness();
    await expect(executeHostedConnectedAppsRequest({
      fetchImpl: vi.fn(async () => new Response("", { status })),
      memberId: "member_synthetic",
      request: { operation: "execute", input: {
        toolSlug: "MURPH_OPENWEATHER_GET_NATIONAL_ALERTS", arguments: { lat: 0, lon: 0 },
      } },
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_PROVIDER_UNAVAILABLE",
      httpStatus: status === 401 || status === 403 ? 502 : 503,
      retryable: status !== 401 && status !== 403,
    });
  });

  it.each([
    { status: 401, httpStatus: 502 },
    { status: 400, httpStatus: 400 },
    { status: 403, httpStatus: 400 },
    { status: 404, httpStatus: 400 },
    { status: 422, httpStatus: 400 },
  ])("maps Composio tool HTTP $status to $httpStatus", async ({ status, httpStatus }) => {
    installPrismaHarness();
    const fetchImpl = vi.fn(async () => jsonResponse({
      error: { message: status === 401 ? "Invalid API key" : "Invalid tool arguments" },
    }, status));
    const response = await executeHostedConnectedAppsRequest({
      fetchImpl,
      memberId: "member_synthetic",
      request: { operation: "execute", input: {
        toolSlug: "COMPOSIO_SEARCH_GOOGLE_MAPS", arguments: { query: "pharmacy" },
      } },
    }).then(jsonOk, jsonError);
    expect(response.status).toBe(httpStatus);
    expect(await response.json()).toMatchObject({ error: {
      code: "CONNECTED_APPS_PROVIDER_UNAVAILABLE",
      details: { statusCode: status, type: "composio_http_error" },
      retryable: false,
    } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("binds connect intents to the member and keeps provider-link attempts visible", async () => {
    const harness = installPrismaHarness();
    const claim = await createConnectClaim("hbm_member");
    expect(
      harness.prisma.hostedConnectedAppConnectIntent.deleteMany,
    ).not.toHaveBeenCalled();
    const wrongMemberFetch = vi.fn(async (): Promise<Response> =>
      jsonResponse({ unexpected: true })
    );

    await expect(startHostedConnectedAppConnection({
      claim,
      fetchImpl: wrongMemberFetch,
      memberId: "hbm_other",
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_INTENT_UNAVAILABLE",
      httpStatus: 410,
    });
    expect(wrongMemberFetch).not.toHaveBeenCalled();

    const failedSessionFetch = vi.fn(async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const parsed = new URL(String(url));
      expect(parsed.pathname).toBe("/api/v3.1/tool_router/session");
      expect(init?.method).toBe("POST");
      return jsonResponse({ error: "session failed" }, 500);
    });
    await expect(startHostedConnectedAppConnection({
      claim,
      fetchImpl: failedSessionFetch,
      memberId: "hbm_member",
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_PROVIDER_UNAVAILABLE",
      httpStatus: 503,
    });
    expect(harness.intentForClaim(claim)).toMatchObject({
      connectedAccountId: null,
      memberId: "hbm_member",
      startedAt: null,
      toolkit: "gmail",
    });

    const failedLinkFetch = createStartFetch({
      claim,
      linkStatus: 500,
      remoteSessionId: "trs_member",
    });
    await expect(startHostedConnectedAppConnection({
      claim,
      fetchImpl: failedLinkFetch,
      memberId: "hbm_member",
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_INTENT_UNAVAILABLE",
      httpStatus: 410,
    });

    expect(failedLinkFetch).toHaveBeenCalledTimes(2);
    expect(harness.intentForClaim(claim)).toMatchObject({
      connectedAccountId: null,
      memberId: "hbm_member",
      startedAt: expect.any(Date),
      toolkit: "gmail",
    });
  });

  it("lets a family-sponsored member create and start connect intents", async () => {
    const harness = installPrismaHarness();
    harness.members.set("hbm_member", {
      accountGroupMemberships: [{
        group: { billingStatus: "active", suspendedAt: null },
        status: "active",
      }],
      billingStatus: "not_started",
      id: "hbm_member",
      suspendedAt: null,
    });

    const claim = await createConnectClaim("hbm_member");
    expect(claim).toBeTruthy();
    expect(harness.intents.size).toBe(1);
  });

  it("rejects connected-app writes after the hosted member is suspended", async () => {
    const harness = installPrismaHarness();
    harness.members.get("hbm_member")!.suspendedAt = new Date("2026-06-22T12:00:00.000Z");
    const fetchImpl = vi.fn(async (): Promise<Response> =>
      jsonResponse({ unexpected: true })
    );

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl,
      memberId: "hbm_member",
      request: {
        input: {
          action: "connect",
          alias: "work",
          toolkit: "gmail",
        },
        operation: "manage",
      },
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_MEMBER_INACTIVE",
      httpStatus: 403,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(harness.intents.size).toBe(0);
  });

  it("rejects claimed connection links after the hosted member is suspended", async () => {
    const harness = installPrismaHarness();
    const claim = await createConnectClaim("hbm_member");
    harness.members.get("hbm_member")!.suspendedAt = new Date("2026-06-22T12:00:00.000Z");
    const fetchImpl = createStartFetch({
      claim,
      connectedAccountId: "ca_work",
      remoteSessionId: "trs_member",
    });

    await expect(startHostedConnectedAppConnection({
      claim,
      fetchImpl,
      memberId: "hbm_member",
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_MEMBER_INACTIVE",
      httpStatus: 403,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(harness.intentForClaim(claim)?.startedAt).toBeNull();
  });

  it("verifies callback account id, member query, toolkit, and active status before completion", async () => {
    const harness = installPrismaHarness();
    const claim = await createConnectClaim("hbm_member");
    const startFetch = createStartFetch({
      claim,
      connectedAccountId: "ca_work",
      remoteSessionId: "trs_member",
    });

    await expect(startHostedConnectedAppConnection({
      claim,
      fetchImpl: startFetch,
      memberId: "hbm_member",
    })).resolves.toEqual({
      redirectUrl: "https://oauth.composio.test/connect",
    });

    const callsAfterStart = startFetch.mock.calls.length;
    await expect(completeHostedConnectedAppConnection({
      claim,
      connectedAccountId: "ca_other",
      fetchImpl: startFetch,
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_CALLBACK_INVALID",
      httpStatus: 410,
    });
    expect(startFetch).toHaveBeenCalledTimes(callsAfterStart);
    expect(harness.intentForClaim(claim)?.completedAt).toBeNull();

    const rejectedAccountFetch = vi.fn(async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      expect(init?.method).toBe("GET");
      expectVerificationQuery(url);
      return jsonResponse({
        items: [
          {
            id: "ca_work",
            is_disabled: false,
            status: "ACTIVE",
            toolkit: { name: "Calendar", slug: "googlecalendar" },
          },
          {
            id: "ca_work",
            is_disabled: false,
            status: "INITIALIZING",
            toolkit: { name: "Gmail", slug: "gmail" },
          },
          {
            id: "ca_work",
            is_disabled: true,
            status: "ACTIVE",
            toolkit: { name: "Gmail", slug: "gmail" },
          },
        ],
      });
    });
    await expect(completeHostedConnectedAppConnection({
      claim,
      connectedAccountId: "ca_work",
      fetchImpl: rejectedAccountFetch,
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_CALLBACK_ACCOUNT_MISMATCH",
      httpStatus: 403,
    });
    expect(harness.intentForClaim(claim)?.completedAt).toBeNull();

    const verifiedAccountFetch = vi.fn(async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      expect(init?.method).toBe("GET");
      expectVerificationQuery(url);
      return jsonResponse({
        items: [
          {
            alias: "work",
            id: "ca_work",
            is_disabled: false,
            status: "ACTIVE",
            toolkit: { name: "Gmail", slug: "gmail" },
            word_id: "bright-river",
          },
        ],
      });
    });
    const completed = await completeHostedConnectedAppConnection({
      claim,
      connectedAccountId: "ca_work",
      fetchImpl: verifiedAccountFetch,
    });

    expect(completed.account.id).toBe("ca_work");
    expect(completed.account.toolkit.slug).toBe("gmail");
    expect(completed.intent.completedAt).toBeInstanceOf(Date);
    expect(harness.intentForClaim(claim)?.completedAt).toBeInstanceOf(Date);

    const verifiedFetchCallsAfterCompletion = verifiedAccountFetch.mock.calls.length;
    await expect(completeHostedConnectedAppConnection({
      claim,
      connectedAccountId: "ca_work",
      fetchImpl: verifiedAccountFetch,
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_CALLBACK_INVALID",
      httpStatus: 410,
    });
    expect(verifiedAccountFetch).toHaveBeenCalledTimes(verifiedFetchCallsAfterCompletion);
  });

  it.each([
    1_000,
    29 * 60 * 1_000,
    HOSTED_CONNECTED_APP_STARTED_INTENT_OWNER_GRACE_MS - 1_000,
  ])("completes a started provider callback %i ms after public expiry", async (afterExpiryMs) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-12T12:00:00.000Z"));
    const harness = installPrismaHarness();
    const claim = await createConnectClaim("hbm_member");
    const startFetch = createStartFetch({
      claim,
      connectedAccountId: "ca_work",
      remoteSessionId: "trs_member",
    });
    await startHostedConnectedAppConnection({
      claim,
      fetchImpl: startFetch,
      memberId: "hbm_member",
    });
    const intent = harness.intentForClaim(claim);
    if (!intent) throw new Error("Expected the started connected-app intent.");
    vi.setSystemTime(new Date(intent.expiresAt.getTime() + afterExpiryMs));
    const callbackFetch = createVerificationFetch();

    await expect(completeHostedConnectedAppConnection({
      claim,
      connectedAccountId: "ca_work",
      fetchImpl: callbackFetch,
    })).resolves.toMatchObject({
      intent: { completedAt: expect.any(Date) },
    });

    expect(callbackFetch).toHaveBeenCalledTimes(1);
  });

  it("rejects a started provider callback at the owner-grace cutoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-12T12:00:00.000Z"));
    const harness = installPrismaHarness();
    const claim = await createConnectClaim("hbm_member");
    const startFetch = createStartFetch({
      claim,
      connectedAccountId: "ca_work",
      remoteSessionId: "trs_member",
    });
    await startHostedConnectedAppConnection({
      claim,
      fetchImpl: startFetch,
      memberId: "hbm_member",
    });
    const intent = harness.intentForClaim(claim);
    if (!intent) throw new Error("Expected the started connected-app intent.");
    vi.setSystemTime(new Date(
      intent.expiresAt.getTime()
      + HOSTED_CONNECTED_APP_STARTED_INTENT_OWNER_GRACE_MS,
    ));
    const callbackFetch = createVerificationFetch();

    await expect(completeHostedConnectedAppConnection({
      claim,
      connectedAccountId: "ca_work",
      fetchImpl: callbackFetch,
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_CALLBACK_INVALID",
      httpStatus: 410,
    });

    expect(callbackFetch).not.toHaveBeenCalled();
    expect(harness.intentForClaim(claim)?.completedAt).toBeNull();
  });

  it("rejects suspended-member callbacks and cleans up the exact provider account", async () => {
    const harness = installPrismaHarness();
    const claim = await createConnectClaim("hbm_member");
    const startFetch = createStartFetch({
      claim,
      connectedAccountId: "ca_work",
      remoteSessionId: "trs_member",
    });
    await startHostedConnectedAppConnection({
      claim,
      fetchImpl: startFetch,
      memberId: "hbm_member",
    });
    harness.members.get("hbm_member")!.suspendedAt = new Date("2026-06-22T12:00:00.000Z");

    const cleanupCalls: Array<{ method: string | undefined; pathname: string }> = [];
    const cleanupFetch = vi.fn(async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const parsed = new URL(String(url));
      cleanupCalls.push({ method: init?.method, pathname: parsed.pathname });
      if (parsed.pathname === "/api/v3.1/connected_accounts") {
        expect(parsed.searchParams.getAll("connected_account_ids")).toEqual(["ca_work"]);
        expect(parsed.searchParams.getAll("statuses")).toEqual([]);
        expect(parsed.searchParams.getAll("toolkit_slugs")).toEqual(["gmail"]);
        expect(parsed.searchParams.getAll("user_ids")).toEqual(["hbm_member"]);
        return jsonResponse({
          items: [
            {
              alias: "work",
              id: "ca_work",
              is_disabled: false,
              status: "ACTIVE",
              toolkit: { name: "Gmail", slug: "gmail" },
              word_id: "bright-river",
            },
          ],
        });
      }
      if (parsed.pathname === "/api/v3.1/connected_accounts/ca_work/revoke") {
        expect(init?.method).toBe("POST");
        return jsonResponse({});
      }
      if (parsed.pathname === "/api/v3.1/connected_accounts/ca_work") {
        expect(init?.method).toBe("DELETE");
        return jsonResponse({});
      }
      throw new Error(`Unexpected Composio request ${String(url)}`);
    });

    await expect(completeHostedConnectedAppConnection({
      claim,
      connectedAccountId: "ca_work",
      fetchImpl: cleanupFetch,
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_MEMBER_INACTIVE",
      httpStatus: 403,
    });

    expect(cleanupCalls).toEqual([
      { method: "GET", pathname: "/api/v3.1/connected_accounts" },
      { method: "POST", pathname: "/api/v3.1/connected_accounts/ca_work/revoke" },
      { method: "DELETE", pathname: "/api/v3.1/connected_accounts/ca_work" },
    ]);
    expect(harness.intentForClaim(claim)?.completedAt).toBeNull();
  });

  it("resolves execution account selectors to one owned Composio account id before egress", async () => {
    installPrismaHarness();
    const executeFetch = vi.fn(async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/api/v3.1/tool_router/session") {
        expect(init?.method).toBe("POST");
        return jsonResponse({ session_id: "trs_member" });
      }
      if (parsed.pathname === "/api/v3.1/connected_accounts") {
        expect(init?.method).toBe("GET");
        expect(parsed.searchParams.getAll("user_ids")).toEqual(["hbm_member"]);
        expect(parsed.searchParams.getAll("toolkit_slugs")).toEqual([
          "gmail",
          "googlecalendar",
        ]);
        return jsonResponse({
          items: [
            {
              alias: "work",
              id: "ca_work",
              is_disabled: false,
              status: "ACTIVE",
              toolkit: { name: "Gmail", slug: "gmail" },
              word_id: "bright-river",
            },
          ],
        });
      }
      if (parsed.pathname === "/api/v3.1/tool_router/session/trs_member/execute") {
        expect(init?.method).toBe("POST");
        expect(readJsonBody(init)).toEqual({
          account: "ca_work",
          arguments: { query: "newer_than:7d" },
          tool_slug: "GMAIL_FETCH_EMAILS",
        });
        return jsonResponse({ data: [] });
      }
      throw new Error(`Unexpected Composio request ${String(url)}`);
    });

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl: executeFetch,
      memberId: "hbm_member",
      request: {
        input: {
          account: "work",
          arguments: { query: "newer_than:7d" },
          toolSlug: "GMAIL_FETCH_EMAILS",
        },
        operation: "execute",
      },
    })).resolves.toEqual({ data: [] });
    expect(executeFetch).toHaveBeenCalledTimes(3);
  });

  it("executes only allowlisted built-in services without an account", async () => {
    installPrismaHarness();
    const executeFetch = vi.fn(async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/api/v3.1/tool_router/session") {
        expect(init?.method).toBe("POST");
        return jsonResponse({ session_id: "trs_member" });
      }
      if (parsed.pathname === "/api/v3.1/tool_router/session/trs_member/execute") {
        expect(init?.method).toBe("POST");
        expect(readJsonBody(init)).toEqual({
          arguments: { query: "pharmacy" },
          tool_slug: "COMPOSIO_SEARCH_GOOGLE_MAPS",
        });
        return jsonResponse({ places: [] });
      }
      if (parsed.pathname === "/api/v3.1/connected_accounts") {
        throw new Error("Built-in services should not resolve a connected account.");
      }
      throw new Error(`Unexpected Composio request ${String(url)}`);
    });

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl: executeFetch,
      memberId: "hbm_member",
      request: {
        input: {
          arguments: { query: "pharmacy" },
          toolSlug: "COMPOSIO_SEARCH_GOOGLE_MAPS",
        },
        operation: "execute",
      },
    })).resolves.toEqual({ places: [] });

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl: executeFetch,
      memberId: "hbm_member",
      request: {
        input: {
          arguments: {},
          toolSlug: "GMAIL_FETCH_EMAILS",
        },
        operation: "execute",
      },
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_ACCOUNT_REQUIRED",
      httpStatus: 400,
    });
    expect(executeFetch).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])("reconciles service discovery with configured execution (weather configured=%s)", async (configured) => {
    installPrismaHarness();
    vi.stubEnv("OPENWEATHER_API_KEY", configured ? "synthetic-weather-key" : "");
    const gmailStatus = {
      toolkit: "gmail", has_active_connection: false,
      status_message: "Connect Gmail to read messages.", account_selection: "required",
    };
    const catalog = {
      success: true, error: null,
      next_steps_guidance: ["Connect OpenWeather before using weather tools."],
      toolkit_connection_statuses: [
        { toolkit: "openweather_api", has_active_connection: false,
          status_message: "Connect OpenWeather before continuing.", accounts: [], account_selection: "required" },
        gmailStatus,
      ],
      results: [{ index: 1, toolkits: ["openweather_api", "gmail"],
        primary_tool_slugs: ["OPENWEATHER_API_GET_CURRENT_WEATHER", "GMAIL_FETCH_EMAILS"],
        error: "A related search was unavailable.",
        execution_guidance: "Connect OpenWeather.", recommended_plan_steps: ["Connect OpenWeather."],
        known_pitfalls: ["You must connect OpenWeather."] }],
      tool_schemas: {
        OPENWEATHER_API_GET_CURRENT_WEATHER: { toolkit: "openweather_api",
          tool_slug: "OPENWEATHER_API_GET_CURRENT_WEATHER", input_schema: { type: "object", properties: { lat: { type: "number" }, lon: { type: "number" } } } },
        GMAIL_FETCH_EMAILS: { toolkit: "gmail", tool_slug: "GMAIL_FETCH_EMAILS" },
        OPENWEATHER_API_UNSUPPORTED_ACTION: { toolkit: "openweather_api", tool_slug: "OPENWEATHER_API_UNSUPPORTED_ACTION" },
      },
    };
    const fetchImpl = vi.fn(async (url: string | URL | Request): Promise<Response> => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === "/api/v3.1/tool_router/session") return jsonResponse({ session_id: "trs_member" });
      if (pathname === "/api/v3.1/tool_router/session/trs_member/search") return jsonResponse(catalog);
      if (pathname === "/api/v3.1/tools/execute/OPENWEATHER_API_GET_CURRENT_WEATHER") return jsonResponse({ data: { temperature: 18 }, successful: true });
      throw new Error("Unexpected provider request in service-discovery regression.");
    });
    const result = await executeHostedConnectedAppsRequest({ fetchImpl, memberId: "hbm_member",
      request: { operation: "search", input: { query: "weather and email" } } });
    expect(result).toMatchObject({
      success: true, error: null, tool_schemas: catalog.tool_schemas,
      service_tools: [{ tool_slug: "OPENWEATHER_API_GET_CURRENT_WEATHER", member_connection_required: false,
        configuration_status: configured ? "ready" : "unavailable" }],
      toolkit_connection_statuses: [expect.objectContaining({ toolkit: "openweather_api", member_connection_required: false,
        enabled_tool_slugs: ["OPENWEATHER_API_GET_CURRENT_WEATHER"] }), gmailStatus],
      results: [{ index: 1, error: "A related search was unavailable." }],
    });
    expect(JSON.stringify(result)).not.toContain("Connect OpenWeather");
    expect(JSON.stringify(result)).not.toContain("must connect OpenWeather");
    expect(JSON.stringify(result)).not.toContain("synthetic-weather-key");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const execute = executeHostedConnectedAppsRequest({ fetchImpl, memberId: "hbm_member", request: {
      operation: "execute", input: { toolSlug: "OPENWEATHER_API_GET_CURRENT_WEATHER", arguments: { lat: 40, lon: -75 } },
    } });
    if (configured) {
      await expect(execute).resolves.toMatchObject({ temperature: 18 });
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } else {
      await expect(execute).rejects.toMatchObject({ code: "CONNECTED_APPS_CONFIGURATION_UNAVAILABLE" });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    }
  });

  it("preserves personal-account and unknown catalog metadata without inferring service access", async () => {
    installPrismaHarness();
    const catalog = { tool_schemas: { OPENWEATHER_API_UNSUPPORTED_ACTION: { toolkit: "openweather_api" }, GMAIL_FETCH_EMAILS: { toolkit: "gmail" } },
      toolkit_connection_statuses: [{ toolkit: "gmail", has_active_connection: false, status_message: "Connect Gmail." }],
      next_steps_guidance: ["Connect Gmail."], results: [], success: false, error: "Partial search failure" };
    const fetchImpl = vi.fn(async (url: string | URL | Request): Promise<Response> =>
      new URL(String(url)).pathname.endsWith("/search") ? jsonResponse(catalog) : jsonResponse({ session_id: "trs_member" }));
    await expect(executeHostedConnectedAppsRequest({ fetchImpl, memberId: "hbm_member",
      request: { operation: "search", input: { query: "email" } } })).resolves.toEqual(catalog);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("delivers a markup-heavy mailbox read that the raw wire ceiling used to discard", async () => {
    // The provider answers 200 with full HTML envelopes. Judging that payload
    // on wire size threw away a result that fits the assistant budget once the
    // markup is stripped, and the assistant reported it as an outage.
    installPrismaHarness();
    const envelope = `<!doctype html><html><head><style>${".pad{color:red}".repeat(400)}</style></head>`
      + `<body><table><tr><td><p>Voucher code: ABC-123</p>`
      + `<p><a href="https://air.example.com/redeem">Redeem</a></p></td></tr></table></body></html>`;
    const messages = Array.from({ length: 90 }, (_item, index) => ({
      messageId: `msg_${index}`,
      messageText: envelope,
      subject: `Travel credit ${index}`,
    }));
    expect(JSON.stringify({ messages }).length).toBeGreaterThan(512 * 1024);

    const fetchImpl = vi.fn(async (url: string | URL | Request): Promise<Response> => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/api/v3.1/tool_router/session") {
        return jsonResponse({ session_id: "trs_member" });
      }
      if (parsed.pathname === "/api/v3.1/tool_router/session/trs_member/search") {
        return jsonResponse({ messages });
      }
      throw new Error(`Unexpected Composio request ${String(url)}`);
    });

    const result = await executeHostedConnectedAppsRequest({
      fetchImpl,
      memberId: "hbm_member",
      request: { input: { query: "travel credit" }, operation: "search" },
    }) as { messages: { messageText: string }[] };

    expect(result.messages).toHaveLength(messages.length);
    // The voucher code and its link survive; the markup that made the payload
    // exceed the wire ceiling does not.
    expect(result.messages[0]!.messageText).toContain("Voucher code: ABC-123");
    expect(result.messages[0]!.messageText).toContain("Redeem (https://air.example.com/redeem)");
    expect(result.messages[0]!.messageText).not.toMatch(/<\/?(html|body|table|style|p|a)\b/iu);
  });

  describe("oversized connected-app result telemetry", () => {
    const publicError = {
      code: "CONNECTED_APPS_RESULT_TOO_LARGE",
      message: "That request returned more than Murph can read at once. Ask for fewer results, a narrower time range, or one item at a time.",
      retryable: false,
    };
    const writes = [
      {
        argumentsValue: {
          event_duration_hour: 0,
          event_duration_minutes: 30,
          start_datetime: "2026-11-01T10:00:00-05:00",
          summary: "private-synthetic-summary",
          timezone: "America/New_York",
        },
        operationName: "calendar_write_attempt",
        toolkit: "googlecalendar",
        toolSlug: "GOOGLECALENDAR_CREATE_EVENT",
      },
      {
        argumentsValue: {
          end_datetime: "2026-11-01T10:30:00-05:00",
          start_datetime: "2026-11-01T10:00:00-05:00",
          subject: "private-synthetic-subject",
          time_zone: "Eastern Standard Time",
        },
        operationName: "calendar_write_attempt",
        toolkit: "outlook",
        toolSlug: "OUTLOOK_CALENDAR_CREATE_EVENT",
      },
      {
        argumentsValue: {
          body: "private-synthetic-body",
          recipient_email: "private-recipient@example.test",
          subject: "private-synthetic-subject",
        },
        operationName: "email_write_attempt",
        toolkit: "gmail",
        toolSlug: "GMAIL_SEND_EMAIL",
      },
      {
        argumentsValue: {
          body: "private-synthetic-body",
          subject: "private-synthetic-subject",
          to_email: "private-recipient@example.test",
        },
        operationName: "email_write_attempt",
        toolkit: "outlook",
        toolSlug: "OUTLOOK_SEND_EMAIL",
      },
    ] as const;
    const limits = ["provider-body", "compacted-result"] as const;

    beforeEach(() => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("COMPOSIO_CONNECTED_APP_TOOLKITS", "gmail,googlecalendar,outlook");
      installPrismaHarness();
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each(writes.flatMap((write) => limits.map((limit) => ({ ...write, limit }))))(
      "attributes $toolSlug after the $limit is oversized without changing its error contract",
      async ({ argumentsValue, limit, operationName, toolkit, toolSlug }) => {
        const fetchImpl = vi.fn(async (url: string | URL | Request): Promise<Response> => {
          const pathname = new URL(String(url)).pathname;
          if (pathname === "/api/v3.1/connected_accounts") {
            return jsonResponse({ items: [{
              alias: "private-synthetic-account", id: "ca_private_synthetic", is_disabled: false,
              status: "ACTIVE", toolkit: { slug: toolkit },
            }] });
          }
          expect(pathname).toBe(`/api/v3.1/tools/execute/${toolSlug}`);
          return jsonResponse({
            data: {
              id: "private-synthetic-result",
              note: "private-synthetic-provider-data".repeat(limit === "provider-body" ? 200_000 : 10_000),
            },
            successful: true,
          });
        });
        const error: unknown = await executeHostedConnectedAppsRequest({
          fetchImpl, memberId: "hbm_member",
          request: { operation: "execute", input: {
            account: "private-synthetic-account", agentApproved: true,
            arguments: argumentsValue,
            toolSlug,
          } },
        }).catch((value: unknown) => value);
        // The first call verifies account ownership; the sole remaining call
        // is the authorized write, even though its provider response was 200.
        expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
          "/api/v3.1/connected_accounts",
          `/api/v3.1/tools/execute/${toolSlug}`,
        ]);
        if (!isHostedOnboardingError(error)) throw new Error("Expected bounded result failure.");
        const details = {
          operationName,
          type: limit === "provider-body"
            ? "composio_response_too_large"
            : "connected_apps_compacted_result_too_large",
        };
        expect(error).toMatchObject({ ...publicError, httpStatus: 413 });
        expect(error.details).toEqual(details);
        const cause = error.cause;
        if (limit === "provider-body") {
          if (!(cause instanceof ComposioConnectedAppsRequestError)
            || !(cause.cause instanceof ComposioConnectedAppsRequestError)) {
            throw new Error("Expected the original direct-write wrapper and provider failure.");
          }
          expect(cause).toMatchObject({
            message: `${operationName === "email_write_attempt"
              ? "Composio email sending returned an ambiguous result."
              : "Composio calendar event creation returned an ambiguous result."} Composio response was too large.`,
            operationName: toolSlug, retryable: false, status: 200, type: "composio_response_too_large",
          });
          expect(cause.cause).toMatchObject({
            message: "Composio response was too large.", operationName: null,
            retryable: null, status: 200, type: "composio_response_too_large",
          });
          expect(cause.cause.cause).toBeUndefined();
        } else {
          expect(cause).toBeUndefined();
        }
        const response = jsonError(error);
        expect(response.status).toBe(413);
        const payload = await response.text();
        expect(payload).toBe(JSON.stringify({ error: publicError }));
        expect(error.cause).toBe(cause);
        expect(console.warn).toHaveBeenCalledTimes(1);
        expect(console.error).not.toHaveBeenCalled();
        expect(console.warn).toHaveBeenCalledWith("Hosted onboarding route failed.", expect.objectContaining({
          errorDetails: details, errorResponseRetryable: false, errorResponseStatus: 413,
        }));
        const serialized = JSON.stringify([payload, vi.mocked(console.warn).mock.calls]);
        expect(serialized).not.toContain(toolSlug);
        expect(serialized).not.toMatch(/private-|ca_private|secret-test-key|hbm_member|toolSlug|arguments|successful/iu);
      },
    );

    it.each(limits.flatMap((limit) => ["search", "execute"].map((operation) => ({ limit, operation }))))(
      "keeps $operation recovery narrowable when the $limit is oversized",
      async ({ limit, operation }) => {
        const fetchImpl = vi.fn(async (url: string | URL | Request): Promise<Response> => {
          const pathname = new URL(String(url)).pathname;
          if (pathname === "/api/v3.1/connected_accounts") {
            return jsonResponse({ items: [{
              id: "ca_private_synthetic", is_disabled: false, status: "ACTIVE", toolkit: { slug: "gmail" },
            }] });
          }
          if (pathname === "/api/v3.1/tool_router/session") return jsonResponse({ session_id: "trs_member" });
          expect(pathname).toBe(`/api/v3.1/tool_router/session/trs_member/${operation}`);
          return jsonResponse({ data: {
            note: "private-synthetic-provider-data".repeat(limit === "provider-body" ? 200_000 : 10_000),
          }, successful: true });
        });
        const error: unknown = await executeHostedConnectedAppsRequest({
          fetchImpl, memberId: "hbm_member",
          request: operation === "search"
            ? { operation, input: { query: "private-synthetic-query" } }
            : { operation: "execute", input: {
                account: "ca_private_synthetic", arguments: { q: "private-synthetic-query" },
                toolSlug: "GMAIL_PRIVATE_SYNTHETIC_READ",
              } },
        }).catch((value: unknown) => value);
        expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
          ...(operation === "execute" ? ["/api/v3.1/connected_accounts"] : []),
          "/api/v3.1/tool_router/session",
          `/api/v3.1/tool_router/session/trs_member/${operation}`,
        ]);
        if (!isHostedOnboardingError(error)) throw new Error("Expected bounded result failure.");
        const details = {
          operationName: "non_write",
          type: limit === "provider-body"
            ? "composio_response_too_large"
            : "connected_apps_compacted_result_too_large",
        };
        expect(error).toMatchObject({ ...publicError, httpStatus: 413 });
        expect(error.details).toEqual(details);
        const cause = error.cause;
        if (limit === "provider-body") {
          expect(cause).toBeInstanceOf(ComposioConnectedAppsRequestError);
          expect(cause).toMatchObject({
            message: "Composio response was too large.", operationName: null,
            retryable: null, status: 200, type: "composio_response_too_large",
          });
        } else {
          expect(cause).toBeUndefined();
        }
        const response = jsonError(error);
        expect(response.status).toBe(413);
        const payload = await response.text();
        expect(payload).toBe(JSON.stringify({ error: publicError }));
        expect(error.cause).toBe(cause);
        expect(console.warn).toHaveBeenCalledTimes(1);
        expect(console.error).not.toHaveBeenCalled();
        expect(console.warn).toHaveBeenCalledWith("Hosted onboarding route failed.", expect.objectContaining({
          errorDetails: details, errorResponseRetryable: false, errorResponseStatus: 413,
        }));
        expect(JSON.stringify([payload, vi.mocked(console.warn).mock.calls]))
          .not.toMatch(/private-|ca_private|secret-test-key|hbm_member|GMAIL_PRIVATE|toolSlug|arguments|successful/iu);
      },
    );

    it.each(["account rename", "read account verification"] as const)(
      "attributes oversized %s as non-write without implying a read attempt",
      async (operation) => {
        const rename = operation === "account rename";
        const fetchImpl = vi.fn(async (url: string | URL | Request): Promise<Response> => {
          const pathname = new URL(String(url)).pathname;
          if (rename && pathname === "/api/v3.1/connected_accounts") {
            return jsonResponse({ items: [{
              id: "ca_private_synthetic", is_disabled: false, status: "ACTIVE", toolkit: { slug: "gmail" },
            }] });
          }
          expect(pathname).toBe(rename
            ? "/api/v3.1/connected_accounts/ca_private_synthetic"
            : "/api/v3.1/connected_accounts");
          return jsonResponse({ note: "private-synthetic-account-data".repeat(200_000) });
        });
        const error: unknown = await executeHostedConnectedAppsRequest({
          fetchImpl, memberId: "hbm_member",
          request: rename
            ? { operation: "manage", input: {
                action: "rename", account: "ca_private_synthetic", alias: "private-synthetic-alias",
              } }
            : { operation: "execute", input: {
                account: "ca_private_synthetic", arguments: { q: "private-synthetic-query" },
                toolSlug: "GMAIL_PRIVATE_SYNTHETIC_READ",
              } },
        }).catch((value: unknown) => value);
        expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
          "/api/v3.1/connected_accounts",
          ...(rename ? ["/api/v3.1/connected_accounts/ca_private_synthetic"] : []),
        ]);
        if (!isHostedOnboardingError(error)) throw new Error("Expected bounded result failure.");
        const details = { operationName: "non_write", type: "composio_response_too_large" };
        expect(error).toMatchObject({ ...publicError, httpStatus: 413 });
        expect(error.details).toEqual(details);
        const cause = error.cause;
        expect(cause).toBeInstanceOf(ComposioConnectedAppsRequestError);
        expect(cause).toMatchObject({
          message: "Composio response was too large.", operationName: null,
          retryable: null, status: 200, type: "composio_response_too_large",
        });
        const response = jsonError(error);
        expect(response.status).toBe(413);
        const payload = await response.text();
        expect(payload).toBe(JSON.stringify({ error: publicError }));
        expect(error.cause).toBe(cause);
        expect(console.warn).toHaveBeenCalledTimes(1);
        expect(console.error).not.toHaveBeenCalled();
        expect(console.warn).toHaveBeenCalledWith("Hosted onboarding route failed.", expect.objectContaining({
          errorDetails: details, errorResponseRetryable: false, errorResponseStatus: 413,
        }));
        expect(JSON.stringify([payload, vi.mocked(console.warn).mock.calls]))
          .not.toMatch(/private-|ca_private|secret-test-key|hbm_member|GMAIL_PRIVATE|toolSlug|arguments/iu);
      },
    );

    it.each(writes)("keeps an oversized account verification before $toolSlug dispatch", async ({
      argumentsValue, toolSlug,
    }) => {
      const fetchImpl = vi.fn(async (url: string | URL | Request): Promise<Response> => {
        expect(new URL(String(url)).pathname).toBe("/api/v3.1/connected_accounts");
        return jsonResponse({ note: "private-synthetic-account-data".repeat(200_000) });
      });
      const error: unknown = await executeHostedConnectedAppsRequest({
        fetchImpl, memberId: "hbm_member",
        request: { operation: "execute", input: {
          account: "ca_private_synthetic", agentApproved: true, arguments: argumentsValue, toolSlug,
        } },
      }).catch((value: unknown) => value);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      if (!isHostedOnboardingError(error)) throw new Error("Expected account verification failure.");
      const expected = {
        code: "CONNECTED_APPS_WRITE_PREFLIGHT_UNAVAILABLE",
        details: { statusCode: 200, type: "composio_response_too_large" },
        message: "The connected account could not be verified.",
        retryable: false,
      };
      expect(error).toMatchObject({ ...expected, httpStatus: 400 });
      expect(error.details).toEqual(expected.details);
      expect(error.message).not.toMatch(/may (?:have|already)|unknown|could not confirm|repeat/iu);
      const cause = error.cause;
      expect(cause).toBeInstanceOf(ComposioConnectedAppsRequestError);
      expect(cause).toMatchObject({
        message: "Composio response was too large.", operationName: null,
        retryable: null, status: 200, type: "composio_response_too_large",
      });
      const response = jsonError(error);
      expect(response.status).toBe(400);
      const payload = await response.text();
      expect(payload).toBe(JSON.stringify({ error: {
        code: expected.code, message: expected.message, retryable: expected.retryable, details: expected.details,
      } }));
      expect(error.cause).toBe(cause);
      expect(console.warn).toHaveBeenCalledTimes(1);
      expect(console.error).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledWith("Hosted onboarding route failed.", expect.objectContaining({
        errorDetails: expected.details, errorResponseRetryable: false, errorResponseStatus: 400,
      }));
      expect(JSON.stringify([payload, vi.mocked(console.warn).mock.calls]))
        .not.toMatch(/private-|ca_private|secret-test-key|hbm_member|operationName|toolSlug|arguments/iu);
    });
  });

  it("keeps a malformed provider body retryable", async () => {
    // Invalid JSON arrives on a 200 with nothing about the request to blame, so
    // the assistant must not be told that repeating the call cannot work.
    installPrismaHarness();
    const fetchImpl = vi.fn(async (url: string | URL | Request): Promise<Response> => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/api/v3.1/tool_router/session") {
        return jsonResponse({ session_id: "trs_member" });
      }
      if (parsed.pathname === "/api/v3.1/tool_router/session/trs_member/search") {
        return new Response("{ truncated", {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      }
      throw new Error(`Unexpected Composio request ${String(url)}`);
    });

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl,
      memberId: "hbm_member",
      request: { input: { query: "travel credit" }, operation: "search" },
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_PROVIDER_UNAVAILABLE",
      httpStatus: 503,
      retryable: true,
    });
  });

  it("executes OpenWeather through Composio with the server-held API key", async () => {
    vi.stubEnv("OPENWEATHER_API_KEY", "openweather-test-key");
    installPrismaHarness();
    const executeFetch = vi.fn(async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const parsed = new URL(String(url));
      expect(parsed.pathname).toBe(
        "/api/v3.1/tools/execute/OPENWEATHER_API_GET_CURRENT_WEATHER",
      );
      expect(init?.method).toBe("POST");
      expect(readJsonBody(init)).toEqual({
        arguments: { lat: 40.7128, lon: -74.006, units: "imperial" },
        custom_auth_params: {
          parameters: [{
            in: "query",
            name: "appid",
            value: "openweather-test-key",
          }],
        },
        user_id: "hbm_member",
        version: "20260414_00",
      });
      return jsonResponse({
        data: { weather: [{ description: "clear sky" }] },
        successful: true,
      });
    });

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl: executeFetch,
      memberId: "hbm_member",
      request: {
        input: {
          arguments: { lat: 40.7128, lon: -74.006, units: "imperial" },
          toolSlug: "OPENWEATHER_API_GET_CURRENT_WEATHER",
        },
        operation: "execute",
      },
    })).resolves.toEqual({ weather: [{ description: "clear sky" }] });

    expect(executeFetch).toHaveBeenCalledTimes(1);
  });

  it("reads official OpenWeather alerts through the fixed server-owned route", async () => {
    vi.stubEnv("OPENWEATHER_API_KEY", "openweather-test-key");
    installPrismaHarness();
    const executeFetch = vi.fn(async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const parsed = new URL(String(url));
      expect(parsed.origin).toBe("https://api.openweathermap.org");
      expect(parsed.pathname).toBe("/data/3.0/onecall");
      expect(parsed.searchParams.get("lat")).toBe("52.2297");
      expect(parsed.searchParams.get("lon")).toBe("21.0122");
      expect(parsed.searchParams.get("exclude")).toBe(
        "current,minutely,hourly,daily",
      );
      expect(parsed.searchParams.get("appid")).toBe("openweather-test-key");
      expect(init?.method).toBe("GET");
      return jsonResponse({
        alerts: [{
          description: "Extreme heat warning.",
          end: 1_786_032_000,
          event: "Extreme heat",
          sender_name: "National weather service",
          start: 1_785_945_600,
          tags: ["Extreme temperature"],
        }],
      });
    });

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl: executeFetch,
      memberId: "hbm_member",
      request: {
        input: {
          arguments: { lat: 52.2297, lon: 21.0122 },
          toolSlug: "MURPH_OPENWEATHER_GET_NATIONAL_ALERTS",
        },
        operation: "execute",
      },
    })).resolves.toEqual({
      alerts: [{
        description: "Extreme heat warning.",
        end: 1_786_032_000,
        event: "Extreme heat",
        senderName: "National weather service",
        start: 1_785_945_600,
        tags: ["Extreme temperature"],
      }],
    });
    expect(executeFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps a maximum-shape official-alert projection within the assistant budget", async () => {
    vi.stubEnv("OPENWEATHER_API_KEY", "openweather-test-key");
    installPrismaHarness();
    const alerts = Array.from({ length: 16 }, (_, index) => ({
      description: `${index}:${"x".repeat(7_998)}`,
      end: 1_786_032_000 + index,
      event: `Alert ${index} ${"e".repeat(230)}`,
      sender_name: `Agency ${index} ${"s".repeat(228)}`,
      start: 1_785_945_600 + index,
      tags: Array.from({ length: 16 }, (__, tagIndex) =>
        `Tag ${tagIndex} ${"t".repeat(112)}`
      ),
    }));
    const executeFetch = vi.fn(async (): Promise<Response> =>
      jsonResponse({ alerts })
    );

    const result = await executeHostedConnectedAppsRequest({
      fetchImpl: executeFetch,
      memberId: "hbm_member",
      request: {
        input: {
          arguments: { lat: 52.2297, lon: 21.0122 },
          toolSlug: "MURPH_OPENWEATHER_GET_NATIONAL_ALERTS",
        },
        operation: "execute",
      },
    });

    expect(result).toMatchObject({ alerts: expect.any(Array) });
    if (
      typeof result !== "object"
      || result === null
      || !("alerts" in result)
      || !Array.isArray(result.alerts)
    ) {
      throw new Error("Expected a bounded official-alert result.");
    }
    expect(result.alerts.length).toBeGreaterThan(0);
    expect(result.alerts.length).toBeLessThan(16);
    expect(executeFetch).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid official-alert coordinates before provider execution", async () => {
    vi.stubEnv("OPENWEATHER_API_KEY", "openweather-test-key");
    installPrismaHarness();
    const executeFetch = vi.fn(async (): Promise<Response> => {
      throw new Error("Invalid coordinates must fail before execution.");
    });

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl: executeFetch,
      memberId: "hbm_member",
      request: {
        input: {
          arguments: { lat: 91, lon: 21.0122 },
          toolSlug: "MURPH_OPENWEATHER_GET_NATIONAL_ALERTS",
        },
        operation: "execute",
      },
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_REQUEST_INVALID",
      httpStatus: 400,
      retryable: false,
    });
    expect(executeFetch).not.toHaveBeenCalled();
  });

  it("fails closed before OpenWeather execution when the API key is missing", async () => {
    vi.stubEnv("OPENWEATHER_API_KEY", "");
    installPrismaHarness();
    const executeFetch = vi.fn(async (): Promise<Response> => {
      throw new Error("Missing weather credentials must fail before execution.");
    });

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl: executeFetch,
      memberId: "hbm_member",
      request: {
        input: {
          arguments: { lat: 40.7128, lon: -74.006 },
          toolSlug: "OPENWEATHER_API_GET_CURRENT_WEATHER",
        },
        operation: "execute",
      },
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_CONFIGURATION_UNAVAILABLE",
      httpStatus: 503,
    });

    expect(executeFetch).not.toHaveBeenCalled();
  });

  it("requires agent approval and safe arguments for calendar creation", async () => {
    installPrismaHarness();
    const executeFetch = vi.fn(async (): Promise<Response> => {
      throw new Error("Calendar writes should be rejected before contacting Composio.");
    });
    const request = {
      fetchImpl: executeFetch,
      memberId: "hbm_member",
      request: {
        input: {
          account: "calendar",
          arguments: {
            event_duration_hour: 0,
            event_duration_minutes: 30,
            start_datetime: "2026-07-01T10:00:00-04:00",
            summary: "Annual physical",
            timezone: "America/New_York",
          },
          toolSlug: "GOOGLECALENDAR_CREATE_EVENT",
        },
        operation: "execute" as const,
      },
    };

    await expect(executeHostedConnectedAppsRequest(request)).rejects.toMatchObject({
      code: "CONNECTED_APPS_AGENT_APPROVAL_REQUIRED",
      httpStatus: 400,
    });
    await expect(executeHostedConnectedAppsRequest({
      ...request,
      request: {
        ...request.request,
        input: {
          ...request.request.input,
          arguments: {
            ...request.request.input.arguments,
            attendees: ["provider@example.com"],
          },
          agentApproved: true as const,
        },
      },
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_WRITE_ARGUMENT_NOT_ALLOWED",
      httpStatus: 400,
    });
    expect(executeFetch).not.toHaveBeenCalled();
  });

  it.each([
    {
      argumentsValue: {
        event_duration_hour: 0,
        event_duration_minutes: 30,
        location: "123 Main St",
        start_datetime: "2026-07-01T10:00:00-04:00",
        summary: "Annual physical",
        timezone: "America/New_York",
      },
      expectedArguments: {
        calendar_id: "primary",
        create_meeting_room: false,
        event_duration_hour: 0,
        event_duration_minutes: 30,
        location: "123 Main St",
        start_datetime: "2026-07-01T10:00:00-04:00",
        summary: "Annual physical",
        timezone: "America/New_York",
      },
      toolkit: "googlecalendar",
      toolkitName: "Google Calendar",
      toolSlug: "GOOGLECALENDAR_CREATE_EVENT",
      version: "20260429_00",
    },
    {
      argumentsValue: {
        body: "Discuss annual physical results.",
        end_datetime: "2026-07-01T10:30:00-04:00",
        location: "123 Main St",
        start_datetime: "2026-07-01T10:00:00-04:00",
        subject: "Annual physical",
        time_zone: "Eastern Standard Time",
      },
      expectedArguments: {
        body: "Discuss annual physical results.",
        end_datetime: "2026-07-01T10:30:00-04:00",
        is_online_meeting: false,
        location: "123 Main St",
        start_datetime: "2026-07-01T10:00:00-04:00",
        subject: "Annual physical",
        time_zone: "Eastern Standard Time",
      },
      toolkit: "outlook",
      toolkitName: "Microsoft Outlook",
      toolSlug: "OUTLOOK_CALENDAR_CREATE_EVENT",
      version: "20260508_00",
    },
  ] as const)("executes confirmed $toolSlug through the direct tool endpoint", async ({
    argumentsValue,
    expectedArguments,
    toolkit,
    toolkitName,
    toolSlug,
    version,
  }) => {
    vi.stubEnv(
      "COMPOSIO_CONNECTED_APP_TOOLKITS",
      "gmail,googlecalendar,outlook",
    );
    installPrismaHarness();
    const requests: Array<{ body: unknown; url: URL }> = [];
    const executeFetch = vi.fn(async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const parsed = new URL(String(url));
      requests.push({
        body: init?.body ? readJsonBody(init) : null,
        url: parsed,
      });
      if (parsed.pathname === "/api/v3.1/connected_accounts") {
        return jsonResponse({
          items: [
            {
              alias: "calendar",
              id: "ca_calendar",
              is_disabled: false,
              status: "ACTIVE",
              toolkit: { name: toolkitName, slug: toolkit },
              word_id: "quiet-calendar",
            },
          ],
        });
      }
      if (parsed.pathname === `/api/v3.1/tools/execute/${toolSlug}`) {
        return jsonResponse({
          data: { eventId: "evt_123" },
          successful: true,
        });
      }
      if (parsed.pathname.startsWith("/api/v3.1/tool_router/session")) {
        throw new Error("Calendar creation should not use the read-only Tool Router session.");
      }
      throw new Error(`Unexpected Composio request ${String(url)}`);
    });

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl: executeFetch,
      memberId: "hbm_member",
      request: {
        input: {
          account: "calendar",
          arguments: argumentsValue,
          agentApproved: true as const,
          toolSlug,
        },
        operation: "execute",
      },
    })).resolves.toEqual({ eventId: "evt_123" });
    expect(executeFetch).toHaveBeenCalledTimes(2);
    expect(requests.map((request) => ({
      body: request.body,
      pathname: request.url.pathname,
      toolkitSlugs: request.url.searchParams.getAll("toolkit_slugs"),
      userIds: request.url.searchParams.getAll("user_ids"),
    }))).toEqual([
      {
        body: null,
        pathname: "/api/v3.1/connected_accounts",
        toolkitSlugs: [toolkit],
        userIds: ["hbm_member"],
      },
      {
        body: {
          arguments: expectedArguments,
          connected_account_id: "ca_calendar",
          user_id: "hbm_member",
          version,
        },
        pathname: `/api/v3.1/tools/execute/${toolSlug}`,
        toolkitSlugs: [],
        userIds: [],
      },
    ]);
  });

  it("does not mark failed or ambiguous direct calendar creation retryable", async () => {
    installPrismaHarness();
    const buildRequest = () => ({
      memberId: "hbm_member",
      request: {
        input: {
          account: "calendar",
          agentApproved: true as const,
          arguments: {
            event_duration_hour: 0,
            event_duration_minutes: 30,
            start_datetime: "2026-07-01T10:00:00-04:00",
            summary: "Annual physical",
            timezone: "America/New_York",
          },
          toolSlug: "GOOGLECALENDAR_CREATE_EVENT",
        },
        operation: "execute" as const,
      },
    });
    const expectCalendarCreateFailure = async (
      directResponse: "http-502" | "throw" | "unsuccessful",
      expectedDetails: Record<string, unknown>,
      expectedCauseMessage: string,
      expectedRootCauseMessage: string | null = null,
    ) => {
      const error = await executeHostedConnectedAppsRequest({
        ...buildRequest(),
        fetchImpl: buildFetch(directResponse),
      }).catch((value: unknown) => value);
      if (!isHostedOnboardingError(error)) {
        throw new Error("Expected hosted onboarding error.");
      }

      expect(error).toMatchObject({
        code: "CONNECTED_APPS_PROVIDER_UNAVAILABLE",
        details: expectedDetails,
        httpStatus: 502,
        retryable: false,
      });
      expect(error.cause).toBeInstanceOf(Error);
      if (!(error.cause instanceof Error)) {
        throw new Error("Expected hosted error cause.");
      }
      expect(error.cause.message).toContain(
        "ambiguous result",
      );
      expect(error.cause.cause).toBeInstanceOf(Error);
      if (!(error.cause.cause instanceof Error)) {
        throw new Error("Expected original Composio cause.");
      }
      expect(error.cause.cause.message).toContain(expectedCauseMessage);
      if (expectedRootCauseMessage !== null) {
        expect(error.cause.cause.cause).toBeInstanceOf(Error);
        if (!(error.cause.cause.cause instanceof Error)) {
          throw new Error("Expected root transport cause.");
        }
        expect(error.cause.cause.cause.message).toContain(expectedRootCauseMessage);
      }
    };
    const buildFetch = (directResponse: "http-502" | "throw" | "unsuccessful") =>
      vi.fn(async (
        url: string | URL | Request,
      ): Promise<Response> => {
        const parsed = new URL(String(url));
        if (parsed.pathname === "/api/v3.1/connected_accounts") {
          return jsonResponse({
            items: [
              {
                alias: "calendar",
                id: "ca_calendar",
                is_disabled: false,
                status: "ACTIVE",
                toolkit: { name: "Google Calendar", slug: "googlecalendar" },
                word_id: "quiet-calendar",
              },
            ],
          });
        }
        if (parsed.pathname === "/api/v3.1/tools/execute/GOOGLECALENDAR_CREATE_EVENT") {
          if (directResponse === "http-502") {
            return jsonResponse({
              error: {
                code: 2502,
                message: "upstream unavailable",
                slug: "UPSTREAM_UNAVAILABLE",
              },
            }, 502);
          }
          if (directResponse === "throw") {
            throw new Error("socket closed after provider accepted request");
          }
          return jsonResponse({
            data: null,
            error: "permission denied",
            successful: false,
          });
        }
        throw new Error(`Unexpected Composio request ${String(url)}`);
      });

    await expectCalendarCreateFailure(
      "unsuccessful",
      {
        operationName: "GOOGLECALENDAR_CREATE_EVENT",
        type: "composio_direct_execute_unsuccessful",
      },
      "direct tool execution did not succeed",
    );
    await expectCalendarCreateFailure(
      "throw",
      {
        operationName: "GOOGLECALENDAR_CREATE_EVENT",
        type: "composio_transport_error",
      },
      "temporarily unavailable",
      "socket closed after provider accepted request",
    );
    await expectCalendarCreateFailure(
      "http-502",
      {
        operationName: "GOOGLECALENDAR_CREATE_EVENT",
        statusCode: 502,
        type: "composio_http_error",
      },
      "failed with status 502. Provider error: code=2502, slug=UPSTREAM_UNAVAILABLE",
    );
  });

  it("keeps removed-toolkit grants manageable without making them executable", async () => {
    vi.stubEnv("COMPOSIO_CONNECTED_APP_TOOLKITS", "googlecalendar");
    const harness = installPrismaHarness();
    harness.intents.set("completed-gmail", {
      createdAt: new Date("2026-08-31T07:35:00.000Z"),
      alias: "work",
      claimHash: "completed-gmail",
      completedAt: new Date("2026-08-31T07:45:00.000Z"),
      connectedAccountId: "ca_gmail",
      expiresAt: new Date("2026-08-31T08:00:00.000Z"),
      memberId: "hbm_member",
      startedAt: new Date("2026-08-31T07:40:00.000Z"),
      toolkit: "gmail",
    });
    const fetchImpl = vi.fn(async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/api/v3.1/connected_accounts") {
        expect(init?.method).toBe("GET");
        expect(parsed.searchParams.getAll("user_ids")).toEqual(["hbm_member"]);
        expect(parsed.searchParams.getAll("toolkit_slugs")).toEqual([]);
        return jsonResponse({
          items: [
            {
              alias: "work",
              id: "ca_gmail",
              is_disabled: false,
              status: "ACTIVE",
              toolkit: { name: "Gmail", slug: "gmail" },
              word_id: "bright-river",
            },
          ],
        });
      }
      if (parsed.pathname === "/api/v3.1/connected_accounts/ca_gmail/revoke") {
        expect(init?.method).toBe("POST");
        return jsonResponse({});
      }
      throw new Error(`Unexpected Composio request ${String(url)}`);
    });

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl,
      memberId: "hbm_member",
      request: {
        input: { action: "list" },
        operation: "manage",
      },
    })).resolves.toMatchObject({
      accounts: [
        {
          connectedAt: "2026-08-31T07:45:00.000Z",
          id: "ca_gmail",
          toolkit: "gmail",
          toolkitConfigured: false,
        },
      ],
      toolkits: [
        {
          slug: "googlecalendar",
        },
      ],
    });

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl,
      memberId: "hbm_member",
      request: {
        input: {
          account: "ca_gmail",
          action: "disconnect",
        },
        operation: "manage",
      },
    })).resolves.toMatchObject({
      account: {
        id: "ca_gmail",
        toolkit: "gmail",
        toolkitConfigured: false,
      },
      status: "disconnected",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("does not execute against removed-toolkit grants", async () => {
    vi.stubEnv("COMPOSIO_CONNECTED_APP_TOOLKITS", "googlecalendar");
    installPrismaHarness();
    const fetchImpl = vi.fn(async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/api/v3.1/tool_router/session") {
        expect(init?.method).toBe("POST");
        const body = readJsonBody(init);
        expect(body).toMatchObject({
          toolkits: {
            enable: [
              "googlecalendar",
              "composio_search",
              "instacart",
              "openweather_api",
            ],
          },
        });
        return jsonResponse({ session_id: "trs_member" });
      }
      if (parsed.pathname === "/api/v3.1/connected_accounts") {
        expect(init?.method).toBe("GET");
        expect(parsed.searchParams.getAll("toolkit_slugs")).toEqual(["googlecalendar"]);
        return jsonResponse({ items: [] });
      }
      if (parsed.pathname.includes("/execute")) {
        throw new Error("Removed-toolkit account should not be executable.");
      }
      throw new Error(`Unexpected Composio request ${String(url)}`);
    });

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl,
      memberId: "hbm_member",
      request: {
        input: {
          account: "ca_gmail",
          arguments: {},
          toolSlug: "GMAIL_FETCH_EMAILS",
        },
        operation: "execute",
      },
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_ACCOUNT_NOT_FOUND",
      httpStatus: 404,
    });
  });

  it("recreates stored Tool Router sessions when session-defining config changes", async () => {
    const harness = installPrismaHarness();
    const createdSessions: string[] = [];
    const searchFetch = vi.fn(async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/api/v3.1/tool_router/session") {
        const body = readJsonBody(init);
        const sessionId = `trs_${createdSessions.length + 1}`;
        createdSessions.push(sessionId);
        return jsonResponse({ session_id: sessionId, toolkits: body.toolkits });
      }
      if (parsed.pathname.endsWith("/search")) {
        return jsonResponse({ tools: [] });
      }
      throw new Error(`Unexpected Composio request ${String(url)}`);
    });

    vi.stubEnv("COMPOSIO_CONNECTED_APP_TOOLKITS", "gmail");
    await executeHostedConnectedAppsRequest({
      fetchImpl: searchFetch,
      memberId: "hbm_member",
      request: {
        input: {
          query: "find mail",
          toolkits: ["gmail"],
        },
        operation: "search",
      },
    });
    const firstRevision = harness.sessions.get("hbm_member")?.policyRevision;

    vi.stubEnv("COMPOSIO_CONNECTED_APP_TOOLKITS", "gmail,googlecalendar");
    await executeHostedConnectedAppsRequest({
      fetchImpl: searchFetch,
      memberId: "hbm_member",
      request: {
        input: {
          query: "find calendar events",
          toolkits: ["googlecalendar"],
        },
        operation: "search",
      },
    });

    expect(createdSessions).toEqual(["trs_1", "trs_2"]);
    expect(harness.sessions.get("hbm_member")).toMatchObject({
      remoteSessionId: "trs_2",
    });
    expect(harness.sessions.get("hbm_member")?.policyRevision).not.toBe(firstRevision);
  });

  it("rejects ambiguous execution account selectors before execution egress", async () => {
    installPrismaHarness();
    const executeFetch = vi.fn(async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/api/v3.1/tool_router/session") {
        return jsonResponse({ session_id: "trs_member" });
      }
      if (parsed.pathname === "/api/v3.1/connected_accounts") {
        return jsonResponse({
          items: [
            {
              alias: "work",
              id: "ca_work",
              is_disabled: false,
              status: "ACTIVE",
              toolkit: { name: "Gmail", slug: "gmail" },
              word_id: "bright-river",
            },
            {
              alias: "work",
              id: "ca_personal",
              is_disabled: false,
              status: "ACTIVE",
              toolkit: { name: "Gmail", slug: "gmail" },
              word_id: "quiet-forest",
            },
          ],
        });
      }
      if (parsed.pathname.includes("/execute")) {
        throw new Error("Execute should not be called for ambiguous accounts.");
      }
      throw new Error(`Unexpected Composio request ${String(url)} ${init?.method}`);
    });

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl: executeFetch,
      memberId: "hbm_member",
      request: {
        input: {
          account: "work",
          arguments: {},
          toolSlug: "GMAIL_FETCH_EMAILS",
        },
        operation: "execute",
      },
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_ACCOUNT_AMBIGUOUS",
      httpStatus: 409,
    });
  });

  it("rejects stale execution account selectors before execution egress", async () => {
    installPrismaHarness();
    const executeFetch = vi.fn(async (
      url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/api/v3.1/tool_router/session") {
        return jsonResponse({ session_id: "trs_member" });
      }
      if (parsed.pathname === "/api/v3.1/connected_accounts") {
        return jsonResponse({
          items: [
            {
              alias: "work",
              id: "ca_work",
              is_disabled: false,
              status: "ACTIVE",
              toolkit: { name: "Gmail", slug: "gmail" },
              word_id: "bright-river",
            },
          ],
        });
      }
      if (parsed.pathname.includes("/execute")) {
        throw new Error("Execute should not be called for stale accounts.");
      }
      throw new Error(`Unexpected Composio request ${String(url)} ${init?.method}`);
    });

    await expect(executeHostedConnectedAppsRequest({
      fetchImpl: executeFetch,
      memberId: "hbm_member",
      request: {
        input: {
          account: "ca_missing",
          arguments: {},
          toolSlug: "GMAIL_FETCH_EMAILS",
        },
        operation: "execute",
      },
    })).rejects.toMatchObject({
      code: "CONNECTED_APPS_ACCOUNT_NOT_FOUND",
      httpStatus: 404,
    });
  });
});

function startCompanionGmail(appReturn: string) {
  return startCompanion(new Request("https://hosted.example.test/api/connected-apps/companion/apps/gmail/start", {
    method: "POST", headers: { authorization: `Bearer murph_auth_v1.${"c".repeat(32)}` },
    body: JSON.stringify({ appReturn }),
  }), { params: Promise.resolve({ appId: "gmail" }) });
}

function installPrismaHarness(): ConnectedAppsPrismaHarness {
  const harness = new ConnectedAppsPrismaHarness();
  prismaMocks.getPrisma.mockReturnValue(harness.prisma);
  return harness;
}

async function createConnectClaim(memberId: string): Promise<string> {
  const fetchImpl = vi.fn(async (): Promise<Response> => {
    throw new Error("Creating a local connect intent should not call Composio.");
  });
  const result = await executeHostedConnectedAppsRequest({
    fetchImpl,
    memberId,
    request: {
      input: {
        action: "connect",
        alias: "work",
        toolkit: "gmail",
      },
      operation: "manage",
    },
  });

  expect(fetchImpl).not.toHaveBeenCalled();
  return extractClaim(readStringProperty(result, "connectUrl"));
}

function createStartFetch(input: {
  claim: string;
  connectedAccountId?: string;
  linkStatus?: number;
  remoteSessionId: string;
}): ReturnType<typeof vi.fn<(
  url: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>>> {
  return vi.fn(async (
    url: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const parsed = new URL(String(url));
    if (parsed.pathname === "/api/v3.1/tool_router/session") {
      expect(init?.method).toBe("POST");
      return jsonResponse({ session_id: input.remoteSessionId });
    }
    if (
      parsed.pathname
      === `/api/v3.1/tool_router/session/${input.remoteSessionId}/link`
    ) {
      expect(init?.method).toBe("POST");
      const body = readJsonBody(init);
      expect(readStringProperty(body, "alias")).toBe("work");
      expect(readStringProperty(body, "toolkit")).toBe("gmail");
      const callbackUrl = new URL(readStringProperty(body, "callback_url"));
      expect(callbackUrl.origin).toBe("https://hosted.example.test");
      expect(callbackUrl.pathname).toBe("/integrations/connect/complete");
      expect(callbackUrl.searchParams.get("claim")).toBe(input.claim);
      expect(callbackUrl.searchParams.has("appReturn")).toBe(false);

      return jsonResponse(
        input.linkStatus && input.linkStatus >= 400
          ? { error: "provider failed" }
          : {
              connected_account_id: input.connectedAccountId ?? "ca_work",
              redirect_url: "https://oauth.composio.test/connect",
            },
        input.linkStatus ?? 200,
      );
    }
    throw new Error(`Unexpected Composio request ${String(url)}`);
  });
}

function expectVerificationQuery(url: string | URL | Request): void {
  const parsed = new URL(String(url));
  expect(parsed.origin).toBe("https://backend.composio.test");
  expect(parsed.pathname).toBe("/api/v3.1/connected_accounts");
  expect(parsed.searchParams.get("account_type")).toBe("PRIVATE");
  expect(parsed.searchParams.get("limit")).toBe("100");
  expect(parsed.searchParams.getAll("connected_account_ids")).toEqual(["ca_work"]);
  expect(parsed.searchParams.getAll("statuses")).toEqual(["ACTIVE"]);
  expect(parsed.searchParams.getAll("toolkit_slugs")).toEqual(["gmail"]);
  expect(parsed.searchParams.getAll("user_ids")).toEqual(["hbm_member"]);
}

function createVerificationFetch(): ReturnType<typeof vi.fn<(
  url: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>>> {
  return vi.fn(async (
    url: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    expect(init?.method).toBe("GET");
    expectVerificationQuery(url);
    return jsonResponse({
      items: [{
        alias: "work",
        id: "ca_work",
        is_disabled: false,
        status: "ACTIVE",
        toolkit: { name: "Gmail", slug: "gmail" },
        word_id: "bright-river",
      }],
    });
  });
}

function matchesIntentWhere(row: IntentRow, where?: IntentWhere): boolean {
  if (!where) {
    return true;
  }
  if (where.claimHash !== undefined && row.claimHash !== where.claimHash) {
    return false;
  }
  if (where.memberId !== undefined && row.memberId !== where.memberId) {
    return false;
  }
  if (
    where.connectedAccountId !== undefined
    && row.connectedAccountId !== where.connectedAccountId
  ) {
    return false;
  }
  if ("completedAt" in where && row.completedAt !== where.completedAt) {
    return false;
  }
  if ("startedAt" in where) {
    if (where.startedAt === null && row.startedAt !== null) {
      return false;
    }
    if (where.startedAt && "not" in where.startedAt && row.startedAt === where.startedAt.not) {
      return false;
    }
  }
  if (where.expiresAt?.gt && row.expiresAt <= where.expiresAt.gt) {
    return false;
  }
  if (where.expiresAt?.lte && row.expiresAt > where.expiresAt.lte) {
    return false;
  }
  return true;
}

function applyIntentUpdate(row: IntentRow, data: IntentUpdateData): void {
  if ("completedAt" in data) {
    row.completedAt = data.completedAt ?? null;
  }
  if ("connectedAccountId" in data) {
    row.connectedAccountId = data.connectedAccountId ?? null;
  }
  if ("startedAt" in data) {
    row.startedAt = data.startedAt ?? null;
  }
}

function extractClaim(connectUrl: string): string {
  const claim = new URL(connectUrl).pathname.split("/").filter(Boolean).pop();
  if (!claim) {
    throw new Error(`Connect URL did not contain a claim: ${connectUrl}`);
  }
  return decodeURIComponent(claim);
}

function hashClaim(claim: string): string {
  return createHash("sha256").update(claim).digest("hex");
}

function readJsonBody(init?: RequestInit): Record<string, unknown> {
  const record = asRecord(JSON.parse(String(init?.body)));
  if (!record) {
    throw new Error("Expected a JSON object request body.");
  }
  return record;
}

function readStringProperty(value: unknown, property: string): string {
  const propertyValue = asRecord(value)?.[property];
  if (typeof propertyValue !== "string") {
    throw new Error(`Expected string property ${property}.`);
  }
  return propertyValue;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function cloneNullableIntent(row: IntentRow | null): IntentRow | null {
  return row ? cloneIntent(row) : null;
}

function cloneIntent(row: IntentRow): IntentRow {
  return { ...row };
}

function cloneNullableSession(row: SessionRow | null): SessionRow | null {
  return row ? cloneSession(row) : null;
}

function cloneSession(row: SessionRow): SessionRow {
  return { ...row };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    headers: { "content-type": "application/json" },
    status,
  });
}

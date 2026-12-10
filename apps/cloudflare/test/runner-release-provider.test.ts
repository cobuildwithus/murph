import { describe, expect, it, vi } from "vitest";
import { RETIRED_WORKER_SECRET_NAMES } from "../scripts/deploy-retired-inference-secrets.ts";
import { createRunnerReleaseProvider } from "../scripts/runner-release-provider.ts";

vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

describe("recent Worker version metadata", () => {
  it("requests the latest two uploads without filtering inactive versions and preserves provider order", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      success: true,
      result: { items: [
        { id: "latest-inactive", deployable: false, metadata: { privateFixture: true } },
        { id: "previous-live", deployable: true },
      ] },
    }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture/account", apiToken: "fixture-token", fetchImpl })
      .readRecentWorkerVersionIds("worker/name?")).resolves.toEqual(["latest-inactive", "previous-live"]);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      "https://api.cloudflare.com/client/v4/accounts/fixture%2Faccount/workers/scripts/worker%2Fname%3F/versions?per_page=2",
    );
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ method: "GET", cache: "no-store" });
  });

  it("reads three ordered versions when proving a two-upload recovery", async () => {
    const ids = ["latest", "older", "live"];
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      success: true, result: { items: ids.map(id => ({ id })) },
    }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .readRecentWorkerVersionIds("worker", 3)).resolves.toEqual(ids);
    expect(String(fetchImpl.mock.calls[0]?.[0])).toMatch(/per_page=3$/);
  });

  it("accepts a Worker with only one uploaded version", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      success: true, result: { items: [{ id: "first-upload" }] },
    }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .readRecentWorkerVersionIds("worker")).resolves.toEqual(["first-upload"]);
  });

  it.each([
    undefined, null, {}, [], { items: null }, { items: {} }, { items: [] },
    { items: [{ id: "one" }, { id: "two" }, { id: "three" }] },
    { items: [null] }, { items: ["private-fixture"] }, { items: [[]] }, { items: [{}] },
    { items: [{ id: 7 }] }, { items: [{ id: "" }] }, { items: [{ id: " \t" }] },
    { items: [{ id: " padded-fixture" }] }, { items: [{ id: "padded-fixture " }] },
    { items: [{ id: "duplicate-fixture" }, { id: "duplicate-fixture" }] },
  ])("rejects malformed inventories without exposing response content (%#)", async (result) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ success: true, result }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .readRecentWorkerVersionIds("worker")).rejects.toMatchObject({
        message: "Authoritative runner release state is unavailable; deployment stopped. Recent Worker version metadata is invalid.",
      });
  });

  it("stops when the metadata request fails without forwarding the transport error", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error("private transport fixture"); });
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .readRecentWorkerVersionIds("worker")).rejects.toMatchObject({
        message: "Authoritative runner release state is unavailable; deployment stopped. Read recent Worker versions: request failed before a response.",
      });
  });
});

describe("Worker version propagation reads", () => {
  const versionNotFound = () => Response.json({
    success: false,
    errors: [{ code: 100146, message: "The requested Worker version could not be found, please check the ID being passed and try again." }],
  }, { status: 404 });

  it("fails immediately on HTTP 404 (100146) when propagation waiting is not enabled", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => versionNotFound());
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .readWorkerVersion("worker", "version-1")).rejects.toThrow("Read Worker version: HTTP 404");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("polls transient HTTP 404 (100146) until a newly uploaded version propagates and notifies retry once", async () => {
    const onPropagationRetry = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(versionNotFound())
      .mockResolvedValueOnce(versionNotFound())
      .mockResolvedValueOnce(Response.json({ success: true, result: { id: "version-1", resources: { bindings: [] } } }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .readWorkerVersion("worker", "version-1", { waitForPropagation: true, onPropagationRetry }))
      .resolves.toEqual({ id: "version-1", resources: { bindings: [] } });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(onPropagationRetry).toHaveBeenCalledOnce();
  });

  it.each([
    ["other 404 code", () => Response.json({ success: false, errors: [{ code: 10007, message: "script not found" }] }, { status: 404 })],
    ["mixed error codes", () => Response.json({ success: false, errors: [{ code: 100146, message: "not found" }, { code: 10000, message: "auth" }] }, { status: 404 })],
    ["empty errors", () => Response.json({ success: false, errors: [] }, { status: 404 })],
    ["malformed success true 404", () => Response.json({ success: true, errors: [{ code: 100146, message: "not found" }] }, { status: 404 })],
    ["HTTP 500 with 100146", () => Response.json({ success: false, errors: [{ code: 100146, message: "not found" }] }, { status: 500 })],
    ["HTTP 200 with success false", () => Response.json({ success: false, errors: [{ code: 100146, message: "not found" }] }, { status: 200 })],
    ["invalid JSON 404", () => new Response("not json", { status: 404 })],
  ])("does not retry non-propagation failure during waitForPropagation: %s", async (_label, makeResponse) => {
    const onPropagationRetry = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>(async () => makeResponse());
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .readWorkerVersion("worker", "version-1", { waitForPropagation: true, onPropagationRetry }))
      .rejects.toThrow("Read Worker version:");
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(onPropagationRetry).not.toHaveBeenCalled();
  });

  it("stops retrying HTTP 404 (100146) once the 30s propagation deadline expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const fetchImpl = vi.fn<typeof fetch>(async () => {
        vi.setSystemTime(Date.now() + 500);
        return versionNotFound();
      });
      await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
        .readWorkerVersion("worker", "version-1", { waitForPropagation: true }))
        .rejects.toThrow('Read Worker version: HTTP 404; errors=[{"code":100146');
      expect(fetchImpl).toHaveBeenCalledTimes(60);
    } finally {
      vi.useRealTimers();
    }
  });

  it("redacts worker name and version ID if echoed by a Worker version read error", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      success: false,
      errors: [{ code: 10001, message: "worker-secret-name rejected version-secret-id" }],
    }, { status: 403 }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .readWorkerVersion("worker-secret-name", "version-secret-id")).rejects.toMatchObject({
        message: 'Authoritative runner release state is unavailable; deployment stopped. Read Worker version: HTTP 403; errors=[{"code":10001,"message":"<redacted> rejected <redacted>"}].',
      });
  });
});

describe("rollback deployment history", () => {
  const sequence = ["live", "newest", "older", "live"];
  it.each(["exact", "reordered", "split", "missing", "foreign"])("validates the full sequence: %s", async scenario => {
    const ids = scenario === "reordered" ? ["live", "older", "newest", "live"] : [...sequence];
    if (scenario === "missing") ids.pop();
    if (scenario === "foreign") ids[3] = "other";
    const deployments = ids.map((id, index) => ({ versions: [{ version_id: id, percentage: index === 2 && scenario === "split" ? 90 : 100 }] }));
    const api = createRunnerReleaseProvider({ accountId: "account", apiToken: "test", fetchImpl: async () => Response.json({ success: true, result: { deployments } }) });
    const read = api.assertRollbackHistory("worker", "live", ["newest", "older"]);
    if (scenario === "exact") await expect(read).resolves.toBeUndefined();
    else await expect(read).rejects.toThrow("exact staged Worker deployments");
  });
});
describe("native Worker secret retirement", () => {
  const input = { workerName: "worker/name?", versionMessage: "fixture retirement message", versionTag: "fixture-retirement-tag" };

  it("references an exact live binding in the provider patch without its value", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ success: true, result: { id: "fresh" } }));
    const binding = { type: "inherit" as const, version_id: "live-id" };
    await createRunnerReleaseProvider({ accountId: "account", apiToken: "test", fetchImpl })
      .removeRetiredInferenceSecrets({ ...input, retainedSecrets: { RETAINED: binding } });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)).env).toEqual({
      ...Object.fromEntries(RETIRED_WORKER_SECRET_NAMES.map(name => [name, null])), RETAINED: binding,
    });
  });
  it("removes exactly the retired secrets in one merge patch and returns only the new version ID", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      success: true, result: { id: "retired-version", privateFixture: "discarded" },
    }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture/account", apiToken: "fixture-token", fetchImpl })
      .removeRetiredInferenceSecrets(input)).resolves.toBe("retired-version");
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      "https://api.cloudflare.com/client/v4/accounts/fixture%2Faccount/workers/workers/worker%2Fname%3F/versions/latest",
    );
    const request = fetchImpl.mock.calls[0]?.[1];
    expect(request).toMatchObject({ method: "PATCH", cache: "no-store", signal: expect.any(AbortSignal) });
    expect(request?.headers).toEqual({
      Authorization: "Bearer fixture-token", "Content-Type": "application/merge-patch+json",
    });
    expect(JSON.parse(String(request?.body))).toEqual({
      env: {
        BRAVE_API_KEY: null,
        CLOUDFLARE_IMAGES_API_KEY: null,
        EXA_API_KEY: null,
        GARMIN_CLIENT_ID: null,
        GARMIN_CLIENT_SECRET: null,
        HOSTED_AI_USAGE_GATE_ALLOW_SIGNING_KEY_ID: null,
        HOSTED_AI_USAGE_GATE_ALLOW_SIGNING_SECRET: null,
        HOSTED_DATABASE_ALERT_LINQ_SECONDARY_CHAT_ID: null,
        HOSTED_EXECUTION_AUTOMATION_RECIPIENT_PUBLIC_JWK: null,
        HOSTED_EXECUTION_RECOVERY_RECIPIENT_PUBLIC_JWK: null,
        HOSTED_EXECUTION_SMALL_RUNNER_MEMBER_SHA256: null,
        HOSTED_PROVIDER_EGRESS_CREDENTIAL_SIGNING_SECRET: null,
        OURA_CLIENT_ID: null,
        OURA_CLIENT_SECRET: null,
        STRAVA_CLIENT_ID: null,
        STRAVA_CLIENT_SECRET: null,
        STRAVA_WEBHOOK_SIGNING_SECRET: null,
        VENICE_API_KEY: null,
        VERCEL_AI_API_KEY: null,
        WHOOP_CLIENT_ID: null,
        WHOOP_CLIENT_SECRET: null,
      },
      annotations: { "workers/message": input.versionMessage, "workers/tag": input.versionTag },
    });
  });

  it.each([
    undefined, null, [], {}, "private-fixture", { id: null }, { id: 7 }, { id: {} },
    { id: "" }, { id: " \t" }, { id: " padded-fixture" }, { id: "padded-fixture " },
  ])("rejects absent or malformed version IDs without exposing the response (%#)", async result => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ success: true, result }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .removeRetiredInferenceSecrets(input)).rejects.toMatchObject({
        message: "Authoritative runner release state is unavailable; deployment stopped. Worker secret retirement returned invalid version metadata.",
      });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([200, 400])("rejects failed provider envelopes with redacted request context at HTTP %s", async status => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      success: false, result: { id: "ignored-version" },
      errors: [{ code: 10001, message: ["fixture-account", "fixture-token", input.workerName,
        input.versionMessage, input.versionTag].join(" | "), details: { privateFixture: "discarded" } }],
    }, { status }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture-account", apiToken: "fixture-token", fetchImpl })
      .removeRetiredInferenceSecrets(input)).rejects.toMatchObject({
        message: `Authoritative runner release state is unavailable; deployment stopped. Retire inference secrets: HTTP ${status}; errors=[{"code":10001,"message":"<redacted> | <redacted> | <redacted> | <redacted> | <redacted>"}].`,
      });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("stops on a transport failure without forwarding the raw exception or retrying the mutation", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error("private transport fixture"); });
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .removeRetiredInferenceSecrets(input)).rejects.toMatchObject({
        message: "Authoritative runner release state is unavailable; deployment stopped. Retire inference secrets: request failed before a response.",
      });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("stops on invalid JSON without reflecting the provider body", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("private response fixture", { status: 502 }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .removeRetiredInferenceSecrets(input)).rejects.toMatchObject({
        message: "Authoritative runner release state is unavailable; deployment stopped. Retire inference secrets: HTTP 502; invalid JSON response.",
      });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

describe("native account capacity evidence", () => {
  it("reads the account's actual quota and excludes unrelated private fields", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      success: true,
      result: {
        external_account_id: "private-fixture",
        defaults: { privateFixture: true },
        limits: { total_vcpu: 80, total_memory_mib: 240_000, total_disk_mb: 480_000 },
      },
    })));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .readAccountLimits()).resolves.toEqual({ vcpu: 80, memoryMiB: 240_000, diskMB: 480_000 });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://api.cloudflare.com/client/v4/accounts/fixture/containers/me");
  });

  it.each([undefined, null, {}, { total_vcpu: 0 }, { total_vcpu: "80" }])(
    "does not substitute published defaults for missing or invalid account limits: %s", async (limits) => {
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
        success: true, result: { limits },
      })));
      await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
        .readAccountLimits()).rejects.toThrow("unavailable");
    },
  );
});

describe("inactive runner target drain admission", () => {
  const response = (state: string) => new Response(JSON.stringify({
    success: true,
    result: { instances: [{ id: "native-fixture", current_placement: { status: { container_status: state } } }] },
  }));

  it("permits reuse only when the provider reports stopped instances", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => response("stopped"));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .assertDrained("inactive-app")).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each(["running", "stopping", "unknown"])("keeps %s instances protected until they stop", async (state) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(state))
      .mockResolvedValueOnce(response("stopped"));
    const work = createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .assertDrained("inactive-app");
    await work;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("reads every dashboard page before permitting reuse and ignores inactive historical objects", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ success: true, result: { instances: [],
        durable_objects: [{ id: "historical-object" }] }, result_info: { next_page_token: "second page" } }))
      .mockResolvedValueOnce(response("stopped"));
    await createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl }).assertDrained("inactive-app");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const urls = fetchImpl.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls[0]?.pathname).toBe("/client/v4/accounts/fixture/containers/dash/applications/inactive-app/instances");
    expect(urls[0]?.searchParams.get("per_page")).toBe("1000");
    expect(urls[1]?.searchParams.get("page_token")).toBe("second page");
    expect(fetchImpl.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("requests a bounded larger page while still requiring terminal drain evidence", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      const largePage = new URL(String(url)).searchParams.get("per_page") === "1000";
      return Response.json({ success: true,
        result: { instances: [{ current_placement: { status: { container_status: "stopped" } } }],
          durable_objects: Array.from({ length: largePage ? 250 : 100 }, (_, index) => ({ id: `synthetic-object-${index}` })) },
        result_info: { next_page_token: largePage ? null : "synthetic-repeating-cursor" } });
    });
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .assertDrained("inactive-app")).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("restarts the complete drain observation when a later page is still running", async () => {
    const firstPage = () => Response.json({ success: true, result: { instances: [] }, result_info: { next_page_token: "more" } });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(firstPage()).mockResolvedValueOnce(response("running"))
      .mockResolvedValueOnce(firstPage()).mockResolvedValueOnce(response("stopped"));
    await createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl }).assertDrained("inactive-app");
    expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("page_token"))).toEqual([null, "more", null, "more"]);
  });

  it("waits for unplaced instances instead of treating them as drained", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ success: true, result: { instances: [{ id: "unplaced" }] } }))
      .mockResolvedValueOnce(response("stopped"));
    await createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl }).assertDrained("inactive-app");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("rejects repeated page tokens without inferring drain", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ success: true,
      result: { instances: [] }, result_info: { next_page_token: "same" } }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .assertDrained("inactive-app")).rejects.toThrow("Inactive instance pagination rejected: repeated token; page=2; nativeRows=0.");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    { token: 123, reason: "non-string token" },
    { token: false, reason: "non-string token" },
    { token: { privateCursor: "synthetic-private-value" }, reason: "non-string token" },
    { token: ["synthetic-private-value"], reason: "non-string token" },
    { token: "   ", reason: "blank token" },
    { token: "synthetic-private-value".repeat(100), reason: "oversized token (length=2300)" },
  ])("explains $reason without exposing the provider cursor", async ({ token, reason }) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ success: true,
      result: { instances: [{ current_placement: { status: { container_status: "stopped" } } }] },
      result_info: { next_page_token: token } }));
    await expect(createRunnerReleaseProvider({ accountId: "synthetic-private-account",
      apiToken: "synthetic-private-secret", fetchImpl }).assertDrained("synthetic-private-application"))
      .rejects.toMatchObject({ message: `Authoritative runner release state is unavailable; deployment stopped. Inactive instance pagination rejected: ${reason}; page=1; nativeRows=1.` });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("bounds distinct pages and native rows", async () => {
    let page = 0;
    const pages = vi.fn<typeof fetch>(async () => Response.json({ success: true,
      result: { instances: [] }, result_info: { next_page_token: String(++page) } }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl: pages })
      .assertDrained("inactive-app")).rejects.toThrow("page bound");
    expect(pages).toHaveBeenCalledTimes(100);
    const rows = vi.fn<typeof fetch>(async () => Response.json({ success: true,
      result: { instances: Array.from({ length: 10_001 }, () => ({})) } }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl: rows })
      .assertDrained("inactive-app")).rejects.toThrow("unavailable");
    expect(rows).toHaveBeenCalledOnce();
  });

  it("keeps opaque page tokens and application identity out of provider failure diagnostics", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ success: true, result: { instances: [] }, result_info: { next_page_token: "opaque-cursor" } }))
      .mockResolvedValueOnce(Response.json({ success: false, errors: [{ code: 10001, message: "inactive-app rejected opaque-cursor" }] }, { status: 404 }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
      .assertDrained("inactive-app")).rejects.toThrow('Read inactive instances: HTTP 404; errors=[{"code":10001,"message":"<redacted> rejected <redacted>"}]');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not infer a drained target from failed or incomplete provider evidence", async () => {
    for (const body of [{ success: false }, { success: true, result: {} }, {
      success: true, result: [], result_info: { next_page_token: "next-page" },
    }]) {
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body)));
      await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl })
        .assertDrained("inactive-app")).rejects.toThrow("unavailable");
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
  });
});

describe("native candidate admission", () => {
  const specification = {
    scheduling_policy: "default", max_instances: 12,
    configuration: { image: `registry.example.test/runner@sha256:${"a".repeat(64)}`, vcpu: 2, memory_mib: 4096, disk: { size_mb: 6000 }, observability: { logs: { enabled: true } }, wrangler_ssh: { enabled: false } },
    constraints: { tiers: [1, 2] }, rollout_active_grace_period: 300,
  };
  const input = { applicationId: "candidate", namespaceId: "candidate-namespace", name: "candidate-app", specification };
  const envelope = (result: unknown) => Response.json({ success: true, result });

  it.each([0, 300])("creates the namespace-backed application with numeric grace %s", async grace => {
    const specification = { ...input.specification, rollout_active_grace_period: grace };
    const fetchImpl = vi.fn<typeof fetch>(async () => envelope({ id: "new-candidate" }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl }).admitApplication({ ...input, specification, applicationId: null })).resolves.toBe("created");
    const [, request] = fetchImpl.mock.calls[0]!;
    expect(request?.method).toBe("POST");
    expect(JSON.parse(String(request?.body))).toEqual({ ...specification, instances: 0, name: input.name, durable_objects: { namespace_id: input.namespaceId } });
  });

  it("reports rejected quota without retrying creation or reducing capacity", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ success: false, errors: [{ code: 400, message: "synthetic quota failure" }] }, { status: 400 }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl }).admitApplication({ ...input, applicationId: null })).rejects.toThrow('Create inactive application: HTTP 400; errors=[{"code":400,"message":"synthetic quota failure"}].');
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)).max_instances).toBe(12);
  });

  it("redacts the requested application name and image while preserving rejection details", async () => {
    const message = `Application ${input.name}, image ${specification.configuration.image}: 12 instances exceed the available limit.\nNo application created.`;
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ success: false, errors: [{ code: 1607, message, details: { private: "discarded" } }] }, { status: 400 }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "synthetic-token", fetchImpl }).admitApplication({ ...input, applicationId: null })).rejects.toMatchObject({
      message: 'Authoritative runner release state is unavailable; deployment stopped. Create inactive application: HTTP 400; errors=[{"code":1607,"message":"Application <redacted>, image <redacted>: 12 instances exceed the available limit. No application created."}].',
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)).max_instances).toBe(12);
  });

  it("reconciles an interrupted PATCH before rollout instead of mistaking target equality for distribution", async () => {
    const target = { ...specification, id: "candidate", version: 2, name: input.name, durable_objects: { namespace_id: input.namespaceId } };
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => init?.method !== "GET" ? envelope({ id: "native-rollout" }) : String(url).includes("/rollouts?") ? envelope([]) : envelope(target));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl }).admitApplication(input)).resolves.toBe("modified");
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET", "POST"]);
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
    expect(String(fetchImpl.mock.calls[2]?.[0])).toMatch(/\/candidate\/rollouts$/u);
    expect(JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body))).toMatchObject({ target_configuration: specification.configuration, step_percentage: 100 });
  });

  it("rejects an application bound to a different namespace before mutation", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => envelope({ ...specification, name: input.name, durable_objects: { namespace_id: "serving-namespace" } }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl }).admitApplication(input)).rejects.toThrow("unavailable");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("waits for native distribution completion and exact image/configuration before allowing a Worker switch", async () => {
    const listApplications = vi.fn()
      .mockResolvedValueOnce([{ ...specification, active_rollout_id: "pending" }])
      .mockResolvedValueOnce([{ ...specification, configuration: { ...specification.configuration, image: "old-image" } }])
      .mockResolvedValueOnce([{ ...specification, id: "candidate", version: 2 }]);
    const fetchImpl = vi.fn<typeof fetch>(async () => envelope([{ id: "native-rollout", target_version: 2, status: "completed", target_configuration: specification.configuration }]));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl }).assertApplicationReady({ ...input, listApplications })).resolves.toBeUndefined();
    expect(listApplications).toHaveBeenCalledTimes(3);
  });
});

describe("native provider failure diagnostics", () => {
  const provider = (fetchImpl: typeof fetch) => createRunnerReleaseProvider({
    accountId: "private-account", apiToken: "private-token", fetchImpl,
  });

  it.each([400, 403, 429, 503])("retains HTTP %s and native rejection codes without private details", async (status) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      success: false,
      errors: [{ code: 10000, message: "SURPASSED_TOTAL_LIMITS", details: { account: "private-account" } }],
      result: { token: "private-token" },
    }, { status }));
    await expect(provider(fetchImpl).readAccountLimits()).rejects.toMatchObject({
      message: `Authoritative runner release state is unavailable; deployment stopped. Read account limits: HTTP ${status}; errors=[{"code":10000,"message":"SURPASSED_TOTAL_LIMITS"}].`,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("retains an unsuccessful API envelope even when HTTP succeeds", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      success: false, errors: [{ code: 10000, message: "VALIDATE_INPUT" }],
    }));
    await expect(provider(fetchImpl).readAccountLimits()).rejects.toThrow('HTTP 200; errors=[{"code":10000,"message":"VALIDATE_INPUT"}]');
  });

  it("preserves actionable provider prose while redacting known credentials and identifiers", async () => {
    const resource = "a".repeat(32);
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      success: false,
      errors: [null, { code: 1607, message: `Account private-account cannot admit 12 instances. Token private-token; namespace ${resource}; contact ops@example.test.`, details: { private: "unpublished body" } }],
      result: { private: "unpublished result" },
    }, { status: 400 }));
    await expect(provider(fetchImpl).readAccountLimits()).rejects.toMatchObject({
      message: 'Authoritative runner release state is unavailable; deployment stopped. Read account limits: HTTP 400; errors=[{"code":1607,"message":"Account <redacted> cannot admit 12 instances. Token <redacted>; namespace <redacted-resource>; contact <redacted-email>."}].',
    });
  });

  it("bounds messages and error count and excludes malformed code values", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      success: false,
      errors: [...Array.from({ length: 5 }, () => ({ code: "private-token", message: "A".repeat(400) })), { code: 999, message: "EXCLUDED" }],
    }, { status: 400 }));
    await expect(provider(fetchImpl).readAccountLimits()).rejects.toMatchObject({
      message: `Authoritative runner release state is unavailable; deployment stopped. Read account limits: HTTP 400; errors=${JSON.stringify(Array.from({ length: 5 }, () => ({ code: null, message: "A".repeat(320) })))}.`,
    });
  });

  it("reports invalid JSON with the known HTTP status", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("private response", { status: 502 }));
    await expect(provider(fetchImpl).readAccountLimits()).rejects.toMatchObject({ message: "Authoritative runner release state is unavailable; deployment stopped. Read account limits: HTTP 502; invalid JSON response." });
  });

  it("identifies a transport failure without exposing its raw exception", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error("private-account private-token"); });
    await expect(provider(fetchImpl).readAccountLimits()).rejects.toMatchObject({ message: "Authoritative runner release state is unavailable; deployment stopped. Read account limits: request failed before a response." });
  });
});

describe("single-fleet rollout recovery", () => {
  const configuration = { image: `registry.example.test/runner@sha256:${"a".repeat(64)}`, vcpu: 2, memory_mib: 6144, disk: { size_mb: 6000 }, observability: { logs: { enabled: true } }, wrangler_ssh: { enabled: false } };
  const specification = { configuration, max_instances: 748, scheduling_policy: "default", constraints: { tiers: [1, 2] }, rollout_active_grace_period: 300 };
  const input = { applicationId: "serving", name: "serving-app", namespaceId: "serving-namespace", specification };
  const live = { ...specification, id: input.applicationId, name: input.name, durable_objects: { namespace_id: input.namespaceId }, version: 5 };
  const envelope = (result: unknown) => Response.json({ success: true, result });

  it.each(["progressing", "completed"])("reconciles an accepted rollout after a lost response: %s", async status => {
    const rollout = { id: "rollout-fixture", current_version: 4, target_version: 5, status, target_configuration: configuration };
    const fetchImpl = vi.fn<typeof fetch>(async url => String(url).includes("/rollouts")
      ? envelope(status === "completed" ? [rollout] : rollout)
      : envelope({ ...live, ...(status === "progressing" ? { active_rollout_id: rollout.id, version: 4, configuration: { ...configuration, image: "old-image" } } : {}) }));
    const provider = createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl });
    await expect(provider.admitApplication(input)).resolves.toBe(status === "completed" ? "unchanged" : "modified");
    expect(fetchImpl.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("refuses to replace an active rollout for another image", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async url => String(url).includes("/rollouts")
      ? envelope({ id: "other-rollout", current_version: 4, target_version: 5, status: "progressing", target_configuration: { ...configuration, image: "other-image" } })
      : envelope({ ...live, active_rollout_id: "other-rollout" }));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl }).admitApplication(input)).rejects.toThrow("does not match");
    expect(fetchImpl.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it.each([0, 1200])("preserves numeric grace %s while updating the application in one rollout step", async grace => {
    const specification = { ...input.specification, rollout_active_grace_period: grace };
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => envelope(init?.method === "GET"
      ? { ...live, configuration: { ...configuration, image: "old-image" } } : {}));
    await createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl }).admitApplication({ ...input, specification });
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "PATCH", "POST"]);
    expect(fetchImpl.mock.calls[1]?.[1]?.headers).toEqual({ Authorization: "Bearer fixture", "Content-Type": "application/json" });
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toEqual(specification);
    const rollout = JSON.parse(String(fetchImpl.mock.calls.at(-1)?.[1]?.body));
    expect(rollout).toMatchObject({ strategy: "rolling", kind: "full_auto", step_percentage: 100, target_configuration: configuration });
    expect(rollout).not.toHaveProperty("steps");
  });

  // Each list call stands in for one ten-second poll, so the deadline is visible as a call count.
  it.each([[0, 150], [1200, 270]])("waits out grace %ss plus drain and startup before reporting non-convergence", async (grace, polls) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const listApplications = vi.fn(async () => {
        vi.setSystemTime(Date.now() + 10_000);
        return [{ ...live, active_rollout_id: "pending" }];
      });
      const fetchImpl = vi.fn<typeof fetch>();
      const work = createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl }).assertApplicationReady({
        name: input.name, specification: { ...specification, rollout_active_grace_period: grace }, listApplications,
      });
      await expect(work).rejects.toThrow("did not converge; the compatible Worker and pending image remain selected");
      expect(listApplications).toHaveBeenCalledTimes(polls);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, 1, 2])("accounts for smoke and every other application before expansion (other=%s)", async others => {
    const fetchImpl = vi.fn<typeof fetch>(async url => envelope(String(url).endsWith("/me")
      ? { limits: { total_vcpu: 1500, total_memory_mib: 6_000_000, total_disk_mb: 6_000_000 } }
      : [{ ...live, max_instances: 324 }, { id: "retired", configuration, max_instances: 0 }, { id: "smoke", configuration, max_instances: 1 }, { id: "unrelated", configuration, max_instances: others }]));
    const work = createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl }).assertCapacity(input);
    if (others <= 1) await expect(work).resolves.toBeUndefined();
    else await expect(work).rejects.toThrow("exceeds the measured");
    expect(fetchImpl.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("does not retire a pool whose stopped observation changed before mutation", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async url => envelope(String(url).includes("/instances?")
      ? { instances: [{ current_placement: { status: { container_status: "running" } } }] } : live));
    await expect(createRunnerReleaseProvider({ accountId: "fixture", apiToken: "fixture", fetchImpl }).retireApplication(input)).rejects.toThrow("not drained");
    expect(fetchImpl.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });
});

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { executeMigrationCommand, parseMigrationCommand, runMigrationCli } from "../scripts/ops-hosted-crypto-migration";

const profile = vi.hoisted(() => ({ cookies: vi.fn(), close: vi.fn(), debugAtImport: [] as unknown[] }));
vi.mock("@playwright/test", () => {
  profile.debugAtImport.push(process.env.DEBUG, process.env.PWDEBUG);
  return { chromium: { launchPersistentContext: async () => profile } };
});
vi.mock("../scripts/ops-feedback", async load => ({
  ...await load<typeof import("../scripts/ops-feedback")>(),
  prepareFeedbackProfile: vi.fn(),
}));

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const cookie = "__Host-murph-auth-session=synthetic-session";
const origin = "https://www.withmurph.ai";
const endpoint = origin + "/api/ops/hosted-crypto-migration";
const status = {
  env: "test", authority: { keyVersionName: "projects/example/version/2", alg: "GCP-KMS-ML-DSA-65" },
  recipients: { cloudflareAutomation: { keyId: "kem-v2", alg: "ML-KEM-768" }, teeRuntime: null, recovery: null },
  authorityCounts: [], recipientWrapCounts: [], readiness: { readableNonMlDsaAuthorityCount: 0, readableNonMlKemRecipientWrapCount: 1,
    activeConfigReady: true, readableMissingRequiredWrapCount: 0, readableMalformedEnvelopeCount: 0,
    activeStaleAutomationWrapCount: 0, decryptOnlyRuntimeLegacyWrapCount: 1, readyForHardCut: false },
};
const result = (nextAfterId: string | null) => ({ operation: "resign-authority-batch", resigned: 1, conflicts: 0, nextAfterId });
function response(data: unknown, headers = {}) {
  return Response.json(data, { headers });
}
function run(argv: string[], ...responses: Response[]) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const value of responses) fetch.mockResolvedValueOnce(value);
  vi.stubGlobal("fetch", fetch);
  const pages = executeMigrationCommand(cookie, parseMigrationCommand(argv)!);
  async function collect() {
    const results = [];
    for await (const page of pages) results.push(page);
    return results;
  }
  return { fetch, collect };
}

describe("hosted crypto migration CLI", () => {
  it("defaults to status and one bounded page per explicit operation", () => {
    expect(parseMigrationCommand([])).toEqual({ status: true });
    expect(parseMigrationCommand(["--help"])).toBeNull();
    for (const [flag, operation] of [["--rewrap-kms-readable", "rewrap-kms-readable-batch"], ["--resign-authority", "resign-authority-batch"],
      ["--rewrap-decrypt-only-runtime", "rewrap-decrypt-only-runtime-batch"], ["--rotate-active-recipients", "rotate-active-recipient-batch"]]) {
      expect(parseMigrationCommand([flag])).toMatchObject({ status: false, request: { operation, limit: 25 }, maxPages: 1 });
    }
    expect(parseMigrationCommand(["--rotate-active-recipients", "--drain"])).toMatchObject({ maxPages: 200 });
  });

  it.each([
    ["--status", "--rewrap-kms-readable"], ["--resign-authority", "--rotate-active-recipients"], ["--drain"],
    ["--rewrap-kms-readable", "--limit", "0"], ["--resign-authority", "--limit", "51"], ["--resign-authority", "--limit", "1.2"],
    ["--resign-authority", "--after-id", "x".repeat(129)], ["--rotate-active-recipients", "--drain", "--max-pages", "1001"],
    ["--resign-authority", "--max-pages", "2"], ["--url", "https://other.invalid"], ["extra"],
  ])("rejects incompatible or invalid flags", (...args) => {
    expect(() => parseMigrationCommand(args)).toThrow();
  });

  it("reads status with the existing session and fixed production origin", async () => {
    const res = response(status);
    const { fetch, collect } = run(["--status"], res);
    await expect(collect()).resolves.toEqual([status]);
    expect(fetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({
      method: "GET", body: undefined, redirect: "manual", headers: { Origin: origin, Accept: "application/json", Cookie: cookie },
    }));
  });

  it("posts the historical runtime sweep and accepts its bounded result", async () => {
    const page = { operation: "rewrap-decrypt-only-runtime-batch", scanned: 2, rewrapped: 1, skipped: 0, conflicts: 1, nextAfterId: "c2" };
    const { fetch, collect } = run(["--rewrap-decrypt-only-runtime", "--after-id", "c1", "--limit", "2"], response(page));
    await expect(collect()).resolves.toEqual([page]);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ operation: page.operation, afterId: "c1", limit: 2 });
  });

  it("returns the resume cursor after a single page", async () => {
    const { fetch, collect } = run(["--resign-authority", "--after-id", "p1", "--limit", "50"], response(result("p2")));
    await expect(collect()).resolves.toEqual([result("p2")]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(endpoint, expect.objectContaining({
      method: "POST", redirect: "manual",
    }));
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ operation: "resign-authority-batch", limit: 50, afterId: "p1" });
  });

  it.each([["2", ["p2", "p3"]], ["5", ["p2", "p3", null]]] as const)("drains through null or the page bound", async (max, cursors) => {
    const { fetch, collect } = run(["--resign-authority", "--after-id", "p1", "--drain", "--max-pages", max],
      ...["p2", "p3", null].map(cursor => response(result(cursor))));
    await expect(collect()).resolves.toEqual(cursors.map(cursor => result(cursor)));
    expect(fetch.mock.calls.map(call => JSON.parse(String(call[1]?.body)).afterId)).toEqual(["p1", "p2", "p3"].slice(0, cursors.length));
  });

  it.each([
    { ...result(null), memberId: "synthetic-value" }, { ...result(null), resigned: -1 }, { ...result(null), conflicts: "1" },
    { operation: "rotate-active-recipient-batch", rotated: 1, conflicts: 0, nextAfterId: null }, result("already-seen"),
    { extra: "z".repeat(256 * 1024) },
  ])("rejects unexpected and oversized mutation responses before printing", async payload => {
    const res = response(payload);
    await expect(run(["--resign-authority", "--after-id", "already-seen"], res).collect()).rejects.toThrow();
  });

  it("rejects extra nested status fields and a declared oversize before reading", async () => {
    await expect(run([], response({ ...status, authority: { ...status.authority, pem: "synthetic" } })).collect()).rejects.toThrow();
    await expect(run([], response({ ...status, readiness: { ...status.readiness, readyForHardCut: true } })).collect()).rejects.toThrow();
    const res = response(status, { "content-length": "10000000" });
    await expect(run([], res).collect()).rejects.toThrow();
    expect(res.bodyUsed).toBe(false);
  });

  it("aborts on the first decoded chunk over the cap without reading the rest", async () => {
    const chunk = new Uint8Array(1024);
    let reads = 0;
    const stream = new ReadableStream({
      pull(controller) {
        reads++;
        if (reads > 5) throw new Error("Read past the response cap");
        controller.enqueue(chunk);
      },
    }, { highWaterMark: 0 });
    const { fetch, collect } = run(["--resign-authority"], new Response(stream, { headers: { "content-length": "32" } }));
    await expect(collect()).rejects.toThrow("Ops response too large.");
    expect(reads).toBe(5);
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("clears debug flags before the shell wrapper starts pnpm", () => {
    const wrapper = fileURLToPath(new URL("../../../scripts/ops-hosted-crypto-migration", import.meta.url));
    const directory = mkdtempSync(join(tmpdir(), "ops-cli-"));
    try {
      writeFileSync(join(directory, "pnpm"), '#!/bin/sh\ntest -z "${DEBUG+x}${PWDEBUG+x}"\n', { mode: 0o700 });
      execFileSync(wrapper, ["--help"], { env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, DEBUG: "pw:*", PWDEBUG: "1" } });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("disables protocol logging before import, closes the scoped session and prints only status", async () => {
    vi.stubEnv("DEBUG", "pw:*");
    vi.stubEnv("PWDEBUG", "1");
    expect(profile.debugAtImport).toEqual([]);
    profile.cookies.mockResolvedValue([
      { name: "__Host-murph-auth-session", value: "synthetic-session" }, { name: "other", value: "unused-cookie" },
    ]);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(status));
    vi.stubGlobal("fetch", fetch);
    await runMigrationCli([]);
    expect(profile.debugAtImport).toEqual([undefined, undefined]);
    expect(profile.cookies).toHaveBeenCalledExactlyOnceWith([origin]);
    expect(profile.close.mock.invocationCallOrder[0]).toBeLessThan(fetch.mock.invocationCallOrder[0]!);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(endpoint, expect.objectContaining({ redirect: "manual",
      headers: expect.objectContaining({ Cookie: cookie }) }));
    expect(stdout).toHaveBeenCalledOnce();
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual(status);
    expect(stderr).not.toHaveBeenCalled();
  });
});

import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";

import { describe, expect, test } from "vitest";

import {
  listHostedLocalE2eScenarios,
  resolveHostedLocalE2eScenarios,
} from "../src/e2e.ts";
import {
  listHostedLocalProfiles,
  applyHostedLocalProfile,
  resolveHostedLocalProfile,
} from "../src/profiles.ts";
import {
  resolveHostedLocalDevConfig,
} from "../src/dev-hosted-local/config.ts";
import {
  createHostedLocalHarnessState,
} from "../src/state.ts";
import { hostedLocalHarnessRepoRoot as repoRoot } from "../src/repo.ts";

describe("hosted-local harness", () => {
  test("keeps root hosted-local scripts canonical", async () => {
    const rootPackage = JSON.parse(
      await readFile(path.join(repoRoot, "package.json"), "utf8"),
    ) as {
      scripts?: Record<string, string>;
    };
    const scripts = rootPackage.scripts ?? {};

    expect(scripts["hosted-local"]).toBe(
      "pnpm exec tsx --tsconfig tsconfig.base.json scripts/hosted-local.ts",
    );
    expect(scripts["dev"]).toBe("pnpm hosted-local up");
    expect(scripts["dev:worktree"]).toBe("pnpm hosted-local worktree up");
    expect(scripts["dev:reset"]).toBe(
      "MURPH_DEV_FORCE_RESET_LOCAL_DB=1 MURPH_DEV_TEMPORAL=managed pnpm hosted-local up",
    );
    expect(scripts["test:e2e:hosted-local"]).toBe("pnpm hosted-local e2e");
  });

  test("keeps Cloudflare package hosted-local E2E surface generic", async () => {
    const cloudflarePackage = JSON.parse(
      await readFile(path.join(repoRoot, "apps", "cloudflare", "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };
    const scripts = cloudflarePackage.scripts ?? {};

    expect(scripts["test:e2e:hosted-local"]).toBe(
      "pnpm --dir ../.. hosted-local e2e",
    );

    const allowedLocalE2eScripts = new Set([
      "test:e2e:local",
      "test:e2e:hosted-local",
      "test:e2e:workers:local",
      "test:e2e:runner-python:local",
    ]);

    const bespokeLocalE2eScripts = Object.keys(scripts).filter(
      (name) =>
        name.startsWith("test:e2e:") &&
        name.endsWith(":local") &&
        !allowedLocalE2eScripts.has(name),
    );

    expect(bespokeLocalE2eScripts).toEqual([]);
  });

  test("resolves aliases, rejects duplicate selections and locates every scenario file", () => {
    expect(resolveHostedLocalE2eScenarios(["linq-delivery", "telegram"]).map(({ name }) => name))
      .toEqual(["linq-first-contact", "telegram-first-contact"]);
    expect(() => resolveHostedLocalE2eScenarios(["linq-delivery", "linq-first-contact"]))
      .toThrow("Duplicate hosted-local E2E scenario selection");
    expect(() => resolveHostedLocalE2eScenarios(["all", "telegram"]))
      .toThrow("cannot be combined");
    for (const scenario of listHostedLocalE2eScenarios()) {
      expect(resolveHostedLocalE2eScenarios(scenario.name)).toEqual([scenario]);
      expect(existsSync(path.join(repoRoot, scenario.file)), scenario.file).toBe(true);
    }
  });

  test("keeps promoted hosted E2E scenarios on their required registry boundaries", () => {
    const scenarios = new Map(
      listHostedLocalE2eScenarios().map((scenario) => [scenario.name, scenario]),
    );

    expect(scenarios.get("analyze-video-roundtrip")).toMatchObject({
      requiresParserToolchain: true,
      testControls: true,
    });
    expect(scenarios.get("linq-webhook-audio")).toMatchObject({
      requiresParserToolchain: true,
      testControls: true,
    });
    expect(scenarios.get("linq-lost-active-operation")).toMatchObject({
      manualOnly: true,
      testControls: true,
    });
    for (const name of [
      "canonical-receipt-lost-ack-recovery",
      "codex-image-media-delivery",
      "foreground-reply-priority",
      "retryable-outbox-foreground-restart",
      "shutdown-checkpoint-conversation-ahead",
      "snapshot-publication-fallback",
      "vault-file-approval-resume",
    ] as const) {
      expect(scenarios.get(name)).toMatchObject({
        testControls: true,
      });
    }
    for (const name of [
      "linq-onboarding-followup",
      "openai-egress-authority",
      "provider-egress-token-bridge",
      "warm-reuse-egress",
    ] as const) {
      expect(scenarios.get(name)).toMatchObject({
        dedicatedVitestProcess: true,
      });
    }
    expect(scenarios.get("timezone-injection")).toEqual({
      file: "apps/cloudflare/test/hosted-local-timezone-injection-e2e.test.ts",
      name: "timezone-injection",
    });
    expect(scenarios.get("linq-same-wake-batching")).toEqual({
      file: "apps/cloudflare/test/hosted-local-linq-same-wake-batching-e2e.test.ts",
      name: "linq-same-wake-batching",
    });
  });

  test("lists diagnostic scenarios but leaves them out of the default suite", () => {
    const selected = new Set(resolveHostedLocalE2eScenarios("all").map(({ name }) => name));
    const excluded = listHostedLocalE2eScenarios().filter(({ name }) => !selected.has(name));
    expect(excluded.map(({ name }) => name)).toEqual([
      "recap-show-files",
      "hot-admission-latency",
      "active-turn-latency",
      "cold-start-benchmark",
      "container-continuity",
      "codex-container-continuity",
      "codex-gateway-prefix",
      "codex-long-thread",
      "hosted-web-browser-smoke",
      "device-sync-wake",
      "device-sync-junction-wearable-direct-resource-replay",
      "junction-wearable-fixture",
      "imessage-member-action-timestamp",
      "linq-group-ios-app-download",
      "linq-lost-active-operation",
      "personalized-next-trials",
      "linq-reminder-device-sync-non-starvation",
      "linq-first-turn-held",
      "postgres-runtime-warm-reuse",
      "runner-warm-reuse",
      "snapshot-stress",
      "stripe-billing-browser-matrix",
      "stuck-invocation-recovery",
      "vault-persistence",
    ]);
  });

  test("applies deterministic stub defaults without overwriting callers", () => {
    const result = applyHostedLocalProfile({
      env: { MURPH_DEV_CODEX_BRIDGE: "1" },
      profileName: "e2e:stub",
    });

    expect(resolveHostedLocalProfile("worker-only").mode).toBe("debug");
    expect(result.env.MURPH_HOSTED_LOCAL_PROFILE).toBe("e2e:stub");
    expect(result.env.HOSTED_EXECUTION_RUNNER_IDLE_TTL_MS).toBe("1000");
    expect(result.env.MURPH_DEV_CODEX_BRIDGE).toBe("1");
    expect(result.env.MURPH_DEV_SKIP_STRIPE_LISTEN).toBe("1");
    expect(result.env.MURPH_DEV_TEMPORAL).toBe("managed");
    expect(result.env.TEMPORAL_DEV_HEADLESS).toBe("1");
  });

  test("uses auto Temporal for the default interactive hosted-local profile", () => {
    const result = applyHostedLocalProfile({
      env: {},
      profileName: "dev",
    });

    expect(result.env.MURPH_HOSTED_LOCAL_PROFILE).toBe("dev");
    expect(result.env.MURPH_DEV_TEMPORAL).toBeUndefined();
    expect(resolveHostedLocalDevConfig(result.env).temporal.mode).toBe("auto");
  });

  test("keeps worktree off the public hosted-local profile list", () => {
    expect(listHostedLocalProfiles().map((profile) => profile.name)).not.toContain("worktree");
    expect(() => resolveHostedLocalProfile("worktree")).toThrow(
      "Unsupported hosted-local profile",
    );
  });

  test("keeps E2E profile defaults away from live tunnels and listeners", () => {
    const result = applyHostedLocalProfile({
      env: {},
      profileName: "e2e:stub",
    });

    expect(result.env.MURPH_HOSTED_LOCAL_PROFILE).toBe("e2e:stub");
    expect(result.env.MURPH_DEV_LINQ_WEBHOOK_TUNNEL).toBe("0");
    expect(result.env.MURPH_DEV_SKIP_HEALTH_COMMONS_WATCH).toBe("1");
    expect(result.env.MURPH_DEV_SKIP_LINQ_WEBHOOK_REGISTER).toBe("1");
    expect(result.env.MURPH_DEV_SKIP_STRIPE_LISTEN).toBe("1");
    expect(result.env.MURPH_DEV_SKIP_VERCEL_PULL).toBe("1");
    expect(result.env.MURPH_DEV_TEMPORAL).toBe("managed");
    expect(result.env.TEMPORAL_DEV_HEADLESS).toBe("1");
    expect(resolveHostedLocalDevConfig(result.env).temporal.mode).toBe("managed");
  });

  test("redacts identifiers, payload-like env values, and command secrets in state files", async () => {
    const authorizationHeaderName = "Authorization";
    const authorizationScheme = "Bearer";
    const authorizationHeaderSecret = "hosted-local-header-secret";
    const authorizationFlagSecret = "hosted-local-inline-secret";
    const { profile } = applyHostedLocalProfile({
      env: {},
      profileName: "e2e:stub",
    });
    const state = await createHostedLocalHarnessState({
      command: [
        "hosted-local",
        "run",
        "--api-key=sk_test_fixture",
        "--token",
        "split-token-fixture",
        "-H",
        `${authorizationHeaderName}: ${authorizationScheme} ${authorizationHeaderSecret}`,
        `--authorization=${authorizationScheme} ${authorizationFlagSecret}`,
        `${process.cwd()}/local-command-path`,
      ],
      env: {
        HOSTED_MEMBER_ID: "member-123",
        LINQ_CHAT_ID: "chat-123",
        MURPH_DEV_SKIP_WEB: "1",
        MURPH_E2E_WHOOP_OTP: "654321",
        MURPH_E2E_OURA_OTP: "765432",
        TELEGRAM_MESSAGE_TEXT: "hello from fixture",
      },
      profile,
      runIdSuffix: "redaction-test",
    });

    try {
      const text = await readFile(path.join(repoRoot, state.statePath), "utf8");
      expect(text).not.toContain("member-123");
      expect(text).not.toContain("chat-123");
      expect(text).not.toContain("hello from fixture");
      expect(text).not.toContain("sk_test_fixture");
      expect(text).not.toContain("split-token-fixture");
      expect(text).not.toContain("654321");
      expect(text).not.toContain("765432");
      expect(text).not.toContain(authorizationHeaderSecret);
      expect(text).not.toContain(authorizationFlagSecret);
      expect(text).not.toContain(process.cwd());
      expect(text).toContain('"HOSTED_MEMBER_ID": "[redacted]"');
      expect(text).toContain('"MURPH_DEV_SKIP_WEB": "1"');
      expect(text).toContain("<REPO_ROOT>");
    } finally {
      await rm(path.join(repoRoot, state.artifactDir), { force: true, recursive: true });
    }
  });
});

import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  createVitestAliasesFromTsconfigPaths,
  createVitestWorkspaceRuntimeAliases,
  resolveHostedWebWorkspaceSourceEntries,
} from "../config/workspace-source-resolution.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("workspace source resolution", () => {
  it("keeps the complete Web typecheck independent of built workspace declarations", () => {
    const output = execFileSync(process.execPath, [
      path.join(repoRoot, "scripts/run-typescript.mjs"), "web", "-p", "apps/web/tsconfig.json",
      "--listFilesOnly", "--pretty", "false",
    ], { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    const workspaceArtifacts = output.split(/\r?\n/u)
      .map(file => path.relative(repoRoot, file))
      .filter(file => /^packages[/\\][^/\\]+[/\\](?:dist|\.test-dist)[/\\]/u.test(file));
    // Ordinary Web typecheck catches unresolved imports on a clean checkout;
    // this companion check catches imports masked by an earlier package build.
    expect(workspaceArtifacts).toEqual([]);
  });

  it.each([
    { packageName: "query", entry: "browser-replica.ts", specifier: "@murphai/query/browser-replica", symbol: "createBrowserVaultMetricSelectionRows" },
    { packageName: "query", entry: "medical-summary-pdf.ts", specifier: "@murphai/query/medical-summary-pdf", symbol: "renderMedicalSummaryPdf" },
    { packageName: "vault-usecases", entry: "health-cli-descriptors.ts", specifier: "@murphai/vault-usecases/health-cli-descriptors", symbol: "healthListResultSchema" },
    { packageName: "vault-usecases", entry: "option-utils.ts", specifier: "@murphai/vault-usecases/option-utils", symbol: "normalizeRepeatableFlagOption" },
    { packageName: "vault-usecases", entry: "json-input.ts", specifier: "@murphai/vault-usecases/json-input", symbol: "inputFileOptionSchema" },
    { packageName: "contracts", entry: "health-entities.ts", specifier: "@murphai/contracts/health-entities", symbol: "healthEntityDefinitions" },
    { packageName: "contracts", entry: "shares.ts", specifier: "@murphai/contracts/shares", symbol: "foodUpsertPayloadSchema" },
    { packageName: "contracts", entry: "time.ts", specifier: "@murphai/contracts/time", symbol: "toLocalDayKey" },
    { packageName: "contracts", entry: "zod.ts", specifier: "@murphai/contracts/zod", symbol: "jsonObjectSchema" },
    { packageName: "contracts", entry: "constants.ts", specifier: "@murphai/contracts/constants", symbol: "CONDITION_CLINICAL_STATUSES" },
    { packageName: "core", entry: "event-read.ts", specifier: "@murphai/core/event-read", symbol: "readEvent" },
    { packageName: "core", entry: "clinical-event-read.ts", specifier: "@murphai/core/clinical-event-read", symbol: "readClinicalPresentationAliases" },
    { packageName: "contracts", entry: "recap-show.ts", specifier: "@murphai/contracts/recap-show", symbol: "gameRecapDraftSchema" },
    { packageName: "contracts", entry: "recap-material.ts", specifier: "@murphai/contracts/recap-material", symbol: "recapMaterialSchema" },
    { packageName: "contracts", entry: "recap-validation.ts", specifier: "@murphai/contracts/recap-validation", symbol: "withValidGameSuperlatives" },
    { packageName: "contracts", entry: "supplement-label.ts", specifier: "@murphai/contracts/supplement-label", symbol: "projectCompactSupplementLabel" },
    { packageName: "contracts", entry: "zod-runtime.ts", specifier: "@murphai/contracts/zod-runtime", symbol: "object" },
    { packageName: "contracts", entry: "validation-error.ts", specifier: "@murphai/contracts/validation-error", symbol: "ContractValidationError" },
    { packageName: "contracts", entry: "elevenlabs-music.ts", specifier: "@murphai/contracts/elevenlabs-music", symbol: "elevenLabsMusicModelIds" },
    { packageName: "operator-config", entry: "generated-audio.ts", specifier: "@murphai/operator-config/generated-audio", symbol: "inspectGeneratedMp3Audio" },
    { packageName: "device-syncd", entry: "service.ts", specifier: "@murphai/device-syncd/service", symbol: "SqliteDeviceSyncStore" },
    { packageName: "hosted-execution", entry: "usage-diagnostics.ts", specifier: "@murphai/hosted-execution/usage-diagnostics", symbol: "parseHostedUsageDiagnosticsRequest" },
    { packageName: "hosted-execution", entry: "request-input.ts", specifier: "@murphai/hosted-execution/request-input", symbol: "parseInput" },
    { packageName: "importers", entry: "clinical-records/index.ts", specifier: "@murphai/importers/clinical-records", symbol: "readClinicalAttachmentText" },
  ])("resolves $specifier through Web source when package dist is absent", ({ packageName, entry, specifier, symbol }) => {
    const fixtureRoot = fs.mkdtempSync(path.join(tmpdir(), "murph-web-source-"));
    const webDir = path.join(fixtureRoot, "apps/web");
    const packageDir = path.join(fixtureRoot, "packages", packageName);
    const servicePath = path.join(packageDir, "src", entry);

    try {
      fs.mkdirSync(webDir, { recursive: true });
      fs.mkdirSync(path.dirname(servicePath), { recursive: true });
      fs.mkdirSync(path.join(webDir, "node_modules/@murphai"), { recursive: true });
      fs.symlinkSync(packageDir, path.join(webDir, "node_modules/@murphai", packageName), "dir");
      for (const relativePath of ["tsconfig.base.json", `packages/${packageName}/package.json`, `packages/${packageName}/src/${entry}`]) {
        fs.copyFileSync(path.join(repoRoot, relativePath), path.join(fixtureRoot, relativePath));
      }
      const config = JSON.parse(fs.readFileSync(path.join(repoRoot, "apps/web/tsconfig.json"), "utf8"));
      config.include = ["probe.ts"];
      config.exclude = [];
      config.compilerOptions.incremental = false;
      config.compilerOptions.types = [];
      config.compilerOptions.plugins = [];
      delete config.compilerOptions.tsBuildInfoFile;
      fs.writeFileSync(path.join(webDir, "tsconfig.json"), JSON.stringify(config));
      fs.writeFileSync(path.join(webDir, "probe.ts"), `import { ${symbol} } from "${specifier}";\nvoid ${symbol};\n`);

      const output = execFileSync(process.execPath, [
        path.join(repoRoot, "scripts/run-typescript.mjs"),
        "web", "-p", path.join(webDir, "tsconfig.json"), "--listFilesOnly", "--pretty", "false",
      ], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

      // Resolution proof only: sibling source dependencies are deliberately absent.
      expect(output.split(/\r?\n/u)).toContain(servicePath);
      expect(fs.existsSync(path.join(packageDir, "dist"))).toBe(false);
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("keeps configured package source anchors on files that exist", () => {
    const entries = resolveHostedWebWorkspaceSourceEntries(path.join(repoRoot, "apps/web"));

    for (const [specifier, replacement] of Object.entries(entries)) {
      expect(fs.existsSync(replacement), `${specifier} -> ${replacement}`).toBe(true);
    }
  });

  it("maps public workspace package subpaths to explicit source entry files", () => {
    const aliases = createVitestWorkspaceRuntimeAliases(
      resolveHostedWebWorkspaceSourceEntries(path.join(repoRoot, "apps/web")),
    );

    expect(resolveAliasReplacement(aliases, "@murphai/hosted-execution")).toBe(
      path.join(repoRoot, "packages/hosted-execution/src/index.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/contracts/recap-show")).toBe(
      path.join(repoRoot, "packages/contracts/src/recap-show.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/operator-config/generated-audio")).toBe(
      path.join(repoRoot, "packages/operator-config/src/generated-audio.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/clinical-records")).toBe(
      path.join(repoRoot, "packages/clinical-records/src/index.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/clinical-records/retrieval-limits")).toBe(
      path.join(repoRoot, "packages/clinical-records/src/retrieval-limits.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/hosted-execution/hosted-email")).toBe(
      path.join(repoRoot, "packages/hosted-execution/src/hosted-email.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/hosted-execution/browser-vault")).toBe(
      path.join(repoRoot, "packages/hosted-execution/src/browser-vault.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/runtime-state/node/assistant-state-fs")).toBe(
      path.join(repoRoot, "packages/runtime-state/src/node/assistant-state-fs.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/health-commons/generated/biomarker-desired-directions.json")).toBe(
      path.join(repoRoot, "packages/health-commons/generated/biomarker-desired-directions.json"),
    );
  });

  it("does not alias the root specifier for subpath-only workspace packages", () => {
    const aliases = createVitestWorkspaceRuntimeAliases(
      resolveHostedWebWorkspaceSourceEntries(path.join(repoRoot, "apps/web")),
    );

    expect(resolveAliasReplacement(aliases, "@murphai/cloudflare-hosted-control")).toBeNull();
    expect(resolveAliasReplacement(aliases, "@murphai/messaging-ingress")).toBeNull();
    expect(resolveAliasReplacement(aliases, "@murphai/cloudflare-hosted-control/client")).toBe(
      path.join(repoRoot, "packages/cloudflare-hosted-control/src/client.ts"),
    );
    expect(
      resolveAliasReplacement(
        aliases,
        "@murphai/cloudflare-hosted-control/device-webhook-queue",
      ),
    ).toBe(
      path.join(
        repoRoot,
        "packages/cloudflare-hosted-control/src/device-webhook-queue.ts",
      ),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/cloudflare-hosted-control/routes")).toBe(
      path.join(repoRoot, "packages/cloudflare-hosted-control/src/routes.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/messaging-ingress/linq-webhook")).toBe(
      path.join(repoRoot, "packages/messaging-ingress/src/linq-webhook.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/messaging-ingress/telegram-webhook")).toBe(
      path.join(repoRoot, "packages/messaging-ingress/src/telegram-webhook.ts"),
    );
    expect(
      resolveAliasReplacement(aliases, "@murphai/messaging-ingress/telegram-webhook-payload"),
    ).toBe(path.join(repoRoot, "packages/messaging-ingress/src/telegram-webhook-payload.ts"));
  });

  it("does not alias private workspace internals through wildcard subpath fallbacks", () => {
    const aliases = createVitestWorkspaceRuntimeAliases(
      resolveHostedWebWorkspaceSourceEntries(path.join(repoRoot, "apps/web")),
    );

    expect(resolveAliasReplacement(aliases, "@murphai/hosted-execution/parsers/assertions")).toBeNull();
    expect(
      resolveAliasReplacement(aliases, "@murphai/cloudflare-hosted-control/inference-verification"),
    ).toBeNull();
    expect(
      aliases.some((alias) => alias.find.test("@murphai/hosted-execution/private-internal")),
    ).toBe(false);
  });

  it("keeps hosted web tsconfig off broad sibling package source wildcards", () => {
    const tsconfig = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "apps/web/tsconfig.json"), "utf8"),
    ) as {
      compilerOptions?: {
        paths?: Record<string, readonly string[]>;
      };
    };

    const broadSourceAliases = Object.entries(tsconfig.compilerOptions?.paths ?? {})
      .flatMap(([specifier, targets]) =>
        targets
          .filter((target) =>
            specifier.startsWith("@murphai/")
            && specifier.includes("*")
            && /^\.\.\/\.\.\/packages\/[^/]+\/src\/.*\*/u.test(target),
          )
          .map((target) => `${specifier} -> ${target}`),
      );

    expect(broadSourceAliases).toEqual([]);
  });

  it("derives non-web Vitest workspace aliases from the root tsconfig paths", () => {
    const aliases = createVitestAliasesFromTsconfigPaths({
      workspaceDir: path.join(repoRoot, "packages/core"),
      specifierFilter: (specifier) =>
        specifier === "#hosted-web-testing"
        || specifier === "murph"
        || specifier.startsWith("@murphai/"),
    });

    expect(resolveAliasReplacement(aliases, "@murphai/core")).toBe(
      path.join(repoRoot, "packages/core/src/index.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/hosted-execution/usage-diagnostics")).toBe(
      path.join(repoRoot, "packages/hosted-execution/src/usage-diagnostics.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/operator-config/operator-config/storage")).toBe(
      path.join(repoRoot, "packages/operator-config/src/operator-config/storage.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/vault-usecases/testing")).toBe(
      path.join(repoRoot, "packages/vault-usecases/src/testing.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/device-syncd/client")).toBe(
      path.join(repoRoot, "packages/device-syncd/src/client.ts"),
    );
    expect(resolveAliasReplacement(aliases, "@murphai/importers/clinical-records")).toBe(
      path.join(repoRoot, "packages/importers/src/clinical-records/index.ts"),
    );
    expect(resolveAliasReplacement(aliases, "#hosted-web-testing")).toBe(
      path.join(repoRoot, "apps/web/test/support/hosted-web-testkit.ts"),
    );
    expect(resolveAliasReplacement(aliases, "murph")).toBe(
      path.join(repoRoot, "packages/cli/src/index.ts"),
    );
  });

  it("keeps shared public package aliases on explicit exported subpaths", () => {
    const tsconfig = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "tsconfig.base.json"), "utf8"),
    ) as {
      compilerOptions?: {
        paths?: Record<string, readonly string[]>;
      };
    };

    expect(tsconfig.compilerOptions?.paths?.["@murphai/contracts/*"]).toBeUndefined();
    expect(tsconfig.compilerOptions?.paths?.["@murphai/runtime-state/*"]).toBeUndefined();
    expect(tsconfig.compilerOptions?.paths?.["@murphai/contracts/schemas"]).toEqual([
      "./packages/contracts/src/schemas.ts",
    ]);
    expect(tsconfig.compilerOptions?.paths?.["@murphai/runtime-state/node/hosted-bundle-codec"])
      .toEqual(["./packages/runtime-state/src/node/hosted-bundle-codec.ts"]);
    expect(tsconfig.compilerOptions?.paths?.["@murphai/hosted-execution/phone-calls"]).toEqual([
      "./packages/hosted-execution/src/phone-calls.ts",
    ]);
    expect(tsconfig.compilerOptions?.paths?.["@murphai/hosted-execution/plan-usage"])
      .toEqual(["./packages/hosted-execution/src/plan-usage.ts"]);
    expect(tsconfig.compilerOptions?.paths?.["@murphai/hosted-execution/usage-diagnostics"])
      .toEqual(["./packages/hosted-execution/src/usage-diagnostics.ts"]);
    expect(tsconfig.compilerOptions?.paths?.["@murphai/hosted-execution/assistant-identifiers"])
      .toEqual(["./packages/hosted-execution/src/assistant-identifiers.ts"]);
    expect(tsconfig.compilerOptions?.paths?.["@murphai/hosted-execution/assistant-personalization"])
      .toEqual(["./packages/hosted-execution/src/assistant-personalization.ts"]);
    expect(tsconfig.compilerOptions?.paths?.["@murphai/clinical-records/retrieval-limits"])
      .toEqual(["./packages/clinical-records/src/retrieval-limits.ts"]);
    expect(
      tsconfig.compilerOptions?.paths?.[
        "@murphai/cloudflare-hosted-control/inference-verification"
      ],
    ).toEqual([
      "./packages/cloudflare-hosted-control/src/inference-verification.ts",
    ]);
  });
});

function resolveAliasReplacement(
  aliases: ReadonlyArray<{ find: RegExp, replacement: string }>,
  specifier: string,
): string | null {
  const alias = aliases.find((candidate) => candidate.find.test(specifier));
  return alias ? specifier.replace(alias.find, alias.replacement) : null;
}

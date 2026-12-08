import { spawnSync } from "node:child_process";
import { access, chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { build, type Metafile, type Plugin } from "esbuild";
import {
  memoryDocumentSnapshotSchema,
} from "@murphai/contracts";
import {
  MURPH_HEALTH_COMMONS_PACKAGE_ROOT_ENV,
} from "@murphai/health-commons/runtime";

import {
  VAULT_CLI_MEMORY_SHOW_ARGS,
  createInitializedVaultCliMemoryFixture,
} from "./vault-cli-memory-fixture.js";
import {
  collectStaticRunnerBundleOutputPaths,
  RUNNER_BUNDLE_SHARED_EXTERNALS,
  RUNNER_BUNDLE_SHARED_FORBIDDEN_INPUT_MARKERS,
} from "./bundle-shared.js";
import { buildPortableNodeBinWrapper } from "./runtime-shape.js";

// Externals and drift-guard markers are shared with the container-entrypoint
// bundler; the rationale lives on the lists in bundle-shared.ts.
const VAULT_CLI_BUNDLE_EXTERNALS = RUNNER_BUNDLE_SHARED_EXTERNALS;
const VAULT_CLI_BUNDLE_FORBIDDEN_INPUT_MARKERS =
  RUNNER_BUNDLE_SHARED_FORBIDDEN_INPUT_MARKERS;

const VAULT_CLI_BUNDLE_DIRECTORY_NAME = ".bundle";
const VAULT_CLI_BUNDLE_LAZY_OPTIONAL_PACKAGE_NAMES = [
  "@cfworker/json-schema",
  "@modelcontextprotocol/server",
  "yaml",
] as const;
const VAULT_CLI_BUNDLE_LAZY_OPTIONAL_INPUT_MARKERS =
  VAULT_CLI_BUNDLE_LAZY_OPTIONAL_PACKAGE_NAMES.map(
    (packageName) => `/${packageName}/`,
  );
const VAULT_CLI_JSON_IMPORT_SURFACE_PROBE = [
  "--no-config",
  "exercise",
  "facets",
  "--format",
  "json",
] as const;
const VAULT_CLI_IMPORT_SURFACE_HOOK_SOURCE = [
  "import { writeFileSync } from 'node:fs'",
  "import { registerHooks } from 'node:module'",
  "",
  "const logPath = process.env.MURPH_IMPORT_SURFACE_LOG",
  "if (typeof logPath !== 'string' || logPath.length === 0) {",
  "  throw new Error('runner vault-cli import-surface hook requires MURPH_IMPORT_SURFACE_LOG.')",
  "}",
  "",
  "const resolvedModuleUrls = new Set()",
  "registerHooks({",
  "  resolve(specifier, context, nextResolve) {",
  "    const resolution = nextResolve(specifier, context)",
  "    resolvedModuleUrls.add(resolution.url)",
  "    return resolution",
  "  },",
  "})",
  "",
  "process.on('exit', () => {",
  "  writeFileSync(logPath, [...resolvedModuleUrls].join('\\n'), 'utf8')",
  "})",
  "",
].join("\n");

// `loadRuntimeModule(specifier)` in these packages is a variable `import()`,
// which esbuild cannot follow. Left alone, every vault-backed command loads a
// second, unbundled copy of the data graph (core, query, contracts, zod: about
// 430 files) from node_modules at run time and builds every contract schema
// twice. The bundler rewrites the helper so each known specifier is a literal
// import inside the one bundled graph; unknown specifiers keep the native
// lookup. Keys are the owning package directory names.
const VAULT_CLI_BUNDLE_RUNTIME_IMPORT_SPECIFIERS: Readonly<
  Record<string, readonly string[]>
> = {
  "inbox-services": [
    "@murphai/core",
    "@murphai/importers",
    "@murphai/inboxd",
    "@murphai/parsers",
  ],
  "vault-usecases": [
    "@murphai/core",
    "@murphai/core/event-read",
    "@murphai/health-commons/runtime",
    "@murphai/importers",
    "@murphai/importers/clinical-records",
    "@murphai/parsers",
    "@murphai/query",
    "@murphai/runtime-state",
  ],
};
const VAULT_CLI_RUNTIME_IMPORT_HELPER_FILTER =
  /[\\/](?:inbox-services|vault-usecases)[\\/]dist[\\/]runtime-import\.js$/;
// The helper as TypeScript emits it: one export whose body is a single
// variable import (optionally through the relative-extension rewrite shim).
const VAULT_CLI_RUNTIME_IMPORT_HELPER_SOURCE_PATTERN =
  /export function loadRuntimeModule\(specifier\) \{\s*return import\((?:__rewriteRelativeImportExtension\(specifier\)|specifier)\);\s*\}\s*(?:\/\/# sourceMappingURL=\S+\s*)?$/u;

// A vault-backed read is the only probe that reaches the by-name runtime
// imports (the no-vault probes fail before them). The bundled run must not
// resolve any of these from the installed packages.
const VAULT_CLI_VAULT_READ_IMPORT_SURFACE_PROBE = [
  "wearables",
  "day",
  "2026-01-01",
  "--format",
  "json",
] as const;
const VAULT_CLI_BUNDLE_VAULT_READ_FORBIDDEN_PACKAGE_NAMES = [
  "@murphai/contracts",
  "@murphai/core",
  "@murphai/health-commons",
  "@murphai/importers",
  "@murphai/inboxd",
  "@murphai/parsers",
  "@murphai/query",
  "zod",
] as const;

// Keep the boot-critical CLI surfaces bounded at assembly time. Total lazy
// output is compared to the exact first parent on canonical Linux CI instead
// of using an absolute production cap.
const VAULT_CLI_BUNDLE_ENTRY_BYTES_BUDGET = 20_000;
const VAULT_CLI_BUNDLE_STATIC_CLOSURE_BYTES_BUDGET = 33_200;

// Known divergence the parity battery cannot reach (it would need a live
// codex session): assistant-engine resolves two assets relative to its own
// module location, which differs inside chunks — `resolveAssistantSkillsRoot`
// and the prebuilt CLI surface contract path would land inside the bundle
// directory. In the hosted runner image both are pinned to the installed
// engine package via Dockerfile ENV (`MURPH_ASSISTANT_SKILLS_ROOT`,
// `MURPH_ASSISTANT_CLI_SURFACE_PREBUILT_ARTIFACT_PATH`), which covers this
// bundled vault-cli and the bundled container entrypoint alike. Outside the
// image (no env pins) the bundled CLI still degrades softly to runtime
// generation / the package fallback paths.

// Bundled and unbundled binaries must produce byte-identical output on the
// discovery surfaces and on a representative scoped command (which exercises
// command routing, the loader-backed services, and the lazy runtime imports).
// The scoped probes run without a vault on purpose: the missing-vault error is
// emitted (on stderr) after the full scoped module graph has loaded, so
// identical output still proves the bundled graph wires up correctly.
const VAULT_CLI_BUNDLE_PARITY_PROBES: ReadonlyArray<readonly string[]> = [
  ["--help"],
  ["--llms"],
  ["--llms-full", "--format", "json"],
  ["wearables", "day", "2026-01-01", "--format", "json"],
  ["meal", "totals", "--from", "2026-01-01", "--to", "2026-01-01", "--format", "json"],
  // Reads Health Commons generated artifacts through the image-pinned package
  // root; catches asset-root resolution drift inside the bundled graph.
  ["commons", "goal", "list", "--query", "sleep", "--limit", "3", "--format", "json"],
];

export async function bundleInstalledVaultCliBinary(
  bundleDir: string,
): Promise<void> {
  const cliPackageDir = path.join(bundleDir, "node_modules", "@murphai", "murph");
  const entryPath = path.join(cliPackageDir, "dist", "bin.js");
  await access(entryPath);

  const bundleOutDir = path.join(cliPackageDir, VAULT_CLI_BUNDLE_DIRECTORY_NAME);
  await rm(bundleOutDir, { force: true, recursive: true });

  const buildResult = await build({
    absWorkingDir: bundleDir,
    banner: {
      js: "import { createRequire as __vaultCliCreateRequire } from 'node:module'; const require = __vaultCliCreateRequire(import.meta.url);",
    },
    bundle: true,
    charset: "utf8",
    entryPoints: [path.relative(bundleDir, entryPath)],
    external: [
      ...VAULT_CLI_BUNDLE_EXTERNALS,
      ...VAULT_CLI_BUNDLE_LAZY_OPTIONAL_PACKAGE_NAMES,
    ],
    format: "esm",
    logLevel: "error",
    metafile: true,
    minifySyntax: true,
    // Whitespace minification pays for the runtime modules that now live in
    // the bundle: total output stays below the pre-unification size.
    minifyWhitespace: true,
    outdir: bundleOutDir,
    platform: "node",
    plugins: [createVaultCliRuntimeImportPlugin()],
    splitting: true,
    // The bundle directory sits at the package root so `../package.json`
    // resolved through createRequire(import.meta.url) inside chunks still
    // lands on the installed package manifest.
    tsconfigRaw: "{}",
  });

  assertVaultCliBundleInputsStayExternal(Object.keys(buildResult.metafile.inputs));
  assertVaultCliBundleInlinesSingleCopies(Object.keys(buildResult.metafile.inputs));
  const bundleBytes = assertVaultCliBundleWithinBudgets(buildResult.metafile);
  console.log(
    `vault-cli bundle size: total ${bundleBytes.totalBytes}B, entry ${bundleBytes.entryBytes}B of ${VAULT_CLI_BUNDLE_ENTRY_BYTES_BUDGET}B budget, static startup closure ${bundleBytes.staticClosureBytes}B of ${VAULT_CLI_BUNDLE_STATIC_CLOSURE_BYTES_BUDGET}B budget`,
  );
  const healthCommonsPackageRoot = path.join(
    bundleDir,
    "node_modules",
    "@murphai",
    "health-commons",
  );
  await assertVaultCliBundleParity({
    bundleOutDir,
    cliPackageDir,
    entryPath,
    healthCommonsPackageRoot,
  });
  await assertVaultCliJsonImportSurface({
    bundleOutDir,
    cliPackageDir,
    entryPath,
    healthCommonsPackageRoot,
  });
  await retargetVaultCliBinWrappers(bundleDir, cliPackageDir);
}

function buildVaultCliRuntimeImportHelperSource(
  specifiers: readonly string[],
): string {
  return [
    "const bundledRuntimeModules = {",
    ...specifiers.map(
      (specifier) =>
        `  ${JSON.stringify(specifier)}: () => import(${JSON.stringify(specifier)}),`,
    ),
    "};",
    "export function loadRuntimeModule(specifier) {",
    "  return Object.hasOwn(bundledRuntimeModules, specifier)",
    "    ? bundledRuntimeModules[specifier]()",
    "    : import(specifier);",
    "}",
    "",
  ].join("\n");
}

function createVaultCliRuntimeImportPlugin(): Plugin {
  return {
    name: "vault-cli-literal-runtime-imports",
    setup(pluginBuild) {
      pluginBuild.onLoad(
        { filter: VAULT_CLI_RUNTIME_IMPORT_HELPER_FILTER },
        async (args) => {
          const packageDirectoryName = path.basename(
            path.dirname(path.dirname(args.path)),
          );
          const specifiers =
            VAULT_CLI_BUNDLE_RUNTIME_IMPORT_SPECIFIERS[packageDirectoryName];
          if (!specifiers) {
            return undefined;
          }

          // Replace only the exact helper this rewrite was written against;
          // a helper that grew other behavior must fail the assembly instead
          // of silently losing it.
          const source = await readFile(args.path, "utf8");
          if (
            !VAULT_CLI_RUNTIME_IMPORT_HELPER_SOURCE_PATTERN.test(source) ||
            source.split(/\bexport\b/u).length !== 2 ||
            source.split("import(").length !== 2
          ) {
            throw new Error(
              `vault-cli bundle cannot rewrite ${args.path}: the runtime-import helper no longer matches the expected single variable import. Update the bundler rewrite to match it.`,
            );
          }

          return {
            contents: buildVaultCliRuntimeImportHelperSource(specifiers),
            loader: "js",
            resolveDir: path.dirname(args.path),
          };
        },
      );
    },
  };
}

function assertVaultCliBundleInputsStayExternal(inputPaths: string[]): void {
  for (const inputPath of inputPaths) {
    if (!inputPath.includes("node_modules")) {
      continue;
    }

    for (const marker of VAULT_CLI_BUNDLE_FORBIDDEN_INPUT_MARKERS) {
      if (inputPath.includes(`node_modules${marker}`)) {
        throw new Error(
          `vault-cli bundle inlined ${inputPath}; keep ${marker.replaceAll("/", "")} external so the runtime resolves the installed copy.`,
        );
      }
    }

    for (const marker of VAULT_CLI_BUNDLE_LAZY_OPTIONAL_INPUT_MARKERS) {
      if (inputPath.includes(`node_modules${marker}`)) {
        throw new Error(
          `vault-cli bundle inlined ${inputPath}; keep ${marker.replaceAll("/", "")} lazy so JSON commands do not load optional output/MCP dependencies.`,
        );
      }
    }
  }
}

// Packages with module-level registries must be inlined from exactly one
// physical copy: two copies (for example a root install plus a nested
// node_modules copy) get bundled as two module instances whose state never
// meets. incur keys its command tree in module-level WeakMaps, so a split
// leaves command groups registered through one copy invisible to the copy
// that serves the invocation (June 2026 deploy smoke failure: `vault-cli
// --llms` threw "commands is not iterable" in the runner container).
const VAULT_CLI_BUNDLE_SINGLE_COPY_PACKAGE_NAMES = ["incur"] as const;

// Exported for direct unit testing with synthetic input paths; the production
// call site always uses the real bundle's metafile inputs.
export function assertVaultCliBundleInlinesSingleCopies(inputPaths: string[]): void {
  for (const packageName of VAULT_CLI_BUNDLE_SINGLE_COPY_PACKAGE_NAMES) {
    const marker = `node_modules/${packageName}/`;
    const packageRoots = new Set<string>();

    for (const inputPath of inputPaths) {
      const markerIndex = inputPath.lastIndexOf(marker);
      if (markerIndex !== -1) {
        packageRoots.add(inputPath.slice(0, markerIndex + marker.length));
      }
    }

    if (packageRoots.size > 1) {
      throw new Error(
        `vault-cli bundle inlined ${packageName} from multiple copies (${[...packageRoots]
          .sort()
          .join(", ")}); duplicate copies split ${packageName} module state, so command registrations through one copy are invisible to the copy serving the invocation.`,
      );
    }
  }
}

// Exported for direct unit testing with synthetic metafiles; the production
// call site always uses the default budgets above. Returns the measured
// bytes so the assembly log can report actual-vs-budget on success.
export function assertVaultCliBundleWithinBudgets(
  metafile: Metafile,
  budgets: {
    entryBytes: number;
    staticClosureBytes: number;
  } = {
    entryBytes: VAULT_CLI_BUNDLE_ENTRY_BYTES_BUDGET,
    staticClosureBytes: VAULT_CLI_BUNDLE_STATIC_CLOSURE_BYTES_BUDGET,
  },
): { entryBytes: number; staticClosureBytes: number; totalBytes: number } {
  const outputs = Object.entries(metafile.outputs);
  const totalBytes = outputs.reduce((sum, [, output]) => sum + output.bytes, 0);

  // With code splitting, esbuild stamps `entryPoint` on dynamic-import
  // chunks too, so entryPoint presence alone is ambiguous. The real CLI
  // entry output keeps the entry file's plain name (`bin.js`) while shared
  // and dynamic chunks carry content-hash suffixes.
  const entryOutput = outputs.find(
    ([outputPath, output]) =>
      output.entryPoint !== undefined && path.basename(outputPath) === "bin.js",
  );
  if (!entryOutput) {
    throw new Error(
      "vault-cli bundle metafile has no bin.js entry-point output; cannot enforce the entry-chunk byte budget.",
    );
  }
  const [entryPath, { bytes: entryBytes }] = entryOutput;
  const staticOutputPaths = collectStaticRunnerBundleOutputPaths(
    metafile,
    entryPath,
  );
  const staticClosureBytes = [...staticOutputPaths].reduce(
    (sum, outputPath) => sum + (metafile.outputs[outputPath]?.bytes ?? 0),
    0,
  );

  const violations: string[] = [];
  if (entryBytes > budgets.entryBytes) {
    violations.push(
      `entry chunk ${entryPath} ${entryBytes}B exceeds budget ${budgets.entryBytes}B`,
    );
  }
  if (staticClosureBytes > budgets.staticClosureBytes) {
    violations.push(
      `static startup closure ${staticClosureBytes}B exceeds budget ${budgets.staticClosureBytes}B`,
    );
  }
  if (violations.length === 0) {
    return { entryBytes, staticClosureBytes, totalBytes };
  }

  // List the heaviest inputs so the failure is diagnosable from the build
  // log alone: the culprit of graph creep is almost always near the top.
  const largestInputs = Object.entries(metafile.inputs)
    .sort(([, left], [, right]) => right.bytes - left.bytes)
    .slice(0, 10)
    .map(([inputPath, input]) => `  ${input.bytes}B ${inputPath}`);

  throw new Error(
    [
      `vault-cli bundle exceeded its byte budget: ${violations.join("; ")}.`,
      "Investigate the largest metafile inputs below before changing the startup budgets:",
      ...largestInputs,
    ].join("\n"),
  );
}

async function assertVaultCliBundleParity(input: {
  bundleOutDir: string;
  cliPackageDir: string;
  entryPath: string;
  healthCommonsPackageRoot: string;
}): Promise<void> {
  const bundledEntryPath = path.join(input.bundleOutDir, "bin.js");

  for (const probe of VAULT_CLI_BUNDLE_PARITY_PROBES) {
    const results = runVaultCliParityPair({
      args: probe,
      bundledEntryPath,
      cwd: input.cliPackageDir,
      healthCommonsPackageRoot: input.healthCommonsPackageRoot,
      label: probe.join(" "),
      unbundledEntryPath: input.entryPath,
    });

    // Symmetric unknown-command output would otherwise "pass" parity while
    // proving nothing — a renamed command or broken CLI bootstrap must fail
    // the assembly, not slip through as matching error text.
    if (results.unbundled.stdout.includes("is not a command for")) {
      throw new Error(
        [
          `Unbundled vault-cli no longer recognizes parity probe \`${probe.join(" ")}\`.`,
          "Update VAULT_CLI_BUNDLE_PARITY_PROBES to match the current command surface.",
          formatVaultCliParityResult("unbundled", results.unbundled),
        ].join("\n"),
      );
    }

    assertVaultCliParityMatch({
      bundled: results.bundled,
      label: probe.join(" "),
      unbundled: results.unbundled,
    });
  }

  const fixtureRoot = await mkdtemp(
    path.join(tmpdir(), "murph-runner-vault-cli-memory-parity-"),
  );
  const fixtureCases = [
    {
      compareStdout: true,
      expectedExists: true,
      expectedRecords: "populated",
      label: "populated",
      vaultRoot: path.join(fixtureRoot, "populated-home", "vault"),
    },
    {
      // Empty documents are created at read time, so their timestamps differ
      // across the two processes. Status, stderr, and shape remain the parity
      // contract.
      compareStdout: false,
      expectedExists: false,
      expectedRecords: "empty",
      label: "missing",
      vaultRoot: path.join(fixtureRoot, "missing-home", "vault"),
    },
  ] as const;

  try {
    await Promise.all(
      fixtureCases.map((fixtureCase) =>
        createInitializedVaultCliMemoryFixture({
          includeMemory: fixtureCase.expectedExists,
          vaultRoot: fixtureCase.vaultRoot,
        }),
      ),
    );

    for (const fixtureCase of fixtureCases) {
      const label = `memory show --format json (${fixtureCase.label})`;
      const results = runVaultCliParityPair({
        args: VAULT_CLI_MEMORY_SHOW_ARGS,
        bundledEntryPath,
        cwd: fixtureCase.vaultRoot,
        healthCommonsPackageRoot: input.healthCommonsPackageRoot,
        homeRoot: path.dirname(fixtureCase.vaultRoot),
        label,
        unbundledEntryPath: input.entryPath,
        vaultRoot: fixtureCase.vaultRoot,
      });
      const unbundledMemory = assertVaultCliMemoryShowResult({
        expectedExists: fixtureCase.expectedExists,
        expectedRecords: fixtureCase.expectedRecords,
        label: `unbundled ${fixtureCase.label} memory`,
        result: results.unbundled,
      });
      const bundledMemory = assertVaultCliMemoryShowResult({
        expectedExists: fixtureCase.expectedExists,
        expectedRecords: fixtureCase.expectedRecords,
        label: `bundled ${fixtureCase.label} memory`,
        result: results.bundled,
      });
      if (!fixtureCase.expectedExists) {
        assertVaultCliMissingMemoryParity({
          bundled: bundledMemory,
          bundledResult: results.bundled,
          label,
          unbundled: unbundledMemory,
          unbundledResult: results.unbundled,
        });
      }
      assertVaultCliParityMatch({
        bundled: results.bundled,
        compareStdout: fixtureCase.compareStdout,
        label,
        unbundled: results.unbundled,
      });
    }
  } finally {
    await rm(fixtureRoot, { force: true, recursive: true });
  }
}

function runVaultCliParityPair(options: {
  args: readonly string[];
  bundledEntryPath: string;
  cwd: string;
  healthCommonsPackageRoot: string;
  homeRoot?: string;
  label: string;
  unbundledEntryPath: string;
  vaultRoot?: string;
}): { bundled: VaultCliParityResult; unbundled: VaultCliParityResult } {
  const unbundledStartedAt = performance.now();
  const unbundled = runVaultCliParityProbe({
    args: options.args,
    cwd: options.cwd,
    entryPath: options.unbundledEntryPath,
    healthCommonsPackageRoot: options.healthCommonsPackageRoot,
    homeRoot: options.homeRoot,
    vaultRoot: options.vaultRoot,
  });
  const unbundledDurationMs = Math.round(performance.now() - unbundledStartedAt);
  const bundledStartedAt = performance.now();
  const bundled = runVaultCliParityProbe({
    args: options.args,
    cwd: options.cwd,
    entryPath: options.bundledEntryPath,
    healthCommonsPackageRoot: options.healthCommonsPackageRoot,
    homeRoot: options.homeRoot,
    vaultRoot: options.vaultRoot,
  });
  const bundledDurationMs = Math.round(performance.now() - bundledStartedAt);

  // Warn-only longitudinal trend signal in the assembly log. Never turn
  // this into a hard assertion: shared CI runners make wall-time budgets
  // flake, and a budget loose enough to be stable would catch nothing.
  console.log(
    `parity probe \`${options.label}\`: unbundled ${unbundledDurationMs}ms, bundled ${bundledDurationMs}ms`,
  );

  return { bundled, unbundled };
}

function assertVaultCliParityMatch(input: {
  bundled: VaultCliParityResult;
  compareStdout?: boolean;
  label: string;
  unbundled: VaultCliParityResult;
}): void {
  if (
    (input.compareStdout !== false && input.unbundled.stdout !== input.bundled.stdout) ||
    input.unbundled.stderr !== input.bundled.stderr ||
    input.unbundled.status !== input.bundled.status
  ) {
    throwVaultCliParityMismatch(input);
  }
}

function throwVaultCliParityMismatch(input: {
  bundled: VaultCliParityResult;
  label: string;
  unbundled: VaultCliParityResult;
}): never {
  throw new Error(
    [
      `Bundled vault-cli output diverged for \`${input.label}\`.`,
      formatVaultCliParityResult("unbundled", input.unbundled),
      formatVaultCliParityResult("bundled", input.bundled),
    ].join("\n"),
  );
}

const vaultCliMemoryShowRecordSchema =
  memoryDocumentSnapshotSchema.shape.records.element.extend({
    sourceLine:
      memoryDocumentSnapshotSchema.shape.records.element.shape.sourceLine.optional(),
    sourcePath:
      memoryDocumentSnapshotSchema.shape.records.element.shape.sourcePath.optional(),
  });

const vaultCliMemoryShowDocumentSchema = memoryDocumentSnapshotSchema.extend({
  markdown: memoryDocumentSnapshotSchema.shape.markdown.optional(),
  sourcePath: memoryDocumentSnapshotSchema.shape.sourcePath.optional(),
  records: vaultCliMemoryShowRecordSchema.array(),
});

type VaultCliMemoryShowDocument = ReturnType<
  typeof vaultCliMemoryShowDocumentSchema.parse
>;

function assertVaultCliMemoryShowResult(input: {
  expectedExists: boolean;
  expectedRecords: "empty" | "populated";
  label: string;
  result: VaultCliParityResult;
}): VaultCliMemoryShowResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.result.stdout);
  } catch {
    throwVaultCliMemoryShowFailure(input.label, input.result);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throwVaultCliMemoryShowFailure(input.label, input.result);
  }
  const root = parsed as Record<string, unknown>;
  const documentValue = root.document;
  const documentRead = vaultCliMemoryShowDocumentSchema.safeParse(documentValue);
  if (!documentRead.success) {
    throwVaultCliMemoryShowFailure(input.label, input.result);
  }
  const document = documentRead.data;
  const records = document.records;
  if (
    input.result.status !== 0 ||
    input.result.stderr.length !== 0 ||
    // vault-cli no longer echoes the vault root; the populated and missing
    // fixtures still prove which vault each process read.
    !isDeepStrictEqual(Object.keys(root).sort(), ["document", "memory"]) ||
    document.exists !== input.expectedExists ||
    (input.expectedRecords === "empty"
      ? records.length !== 0
      : records.length === 0) ||
    (!input.expectedExists && document.updatedAt !== null) ||
    root.memory !== null
  ) {
    throwVaultCliMemoryShowFailure(input.label, input.result);
  }

  return {
    document,
    memory: null,
  };
}

function assertVaultCliMissingMemoryParity(input: {
  bundled: VaultCliMemoryShowResult;
  bundledResult: VaultCliParityResult;
  label: string;
  unbundled: VaultCliMemoryShowResult;
  unbundledResult: VaultCliParityResult;
}): void {
  if (
    !isDeepStrictEqual(
      normalizeVaultCliMissingMemoryResult(input.unbundled),
      normalizeVaultCliMissingMemoryResult(input.bundled),
    )
  ) {
    throwVaultCliParityMismatch({
      bundled: input.bundledResult,
      label: input.label,
      unbundled: input.unbundledResult,
    });
  }
}

function normalizeVaultCliMissingMemoryResult(
  input: VaultCliMemoryShowResult,
): VaultCliMemoryShowResult {
  const readTime = input.document.frontmatter.updatedAt;
  const frontmatter = {
    ...input.document.frontmatter,
    updatedAt: "<read-time>",
  };
  return {
    document: {
      ...input.document,
      frontmatter,
      ...(input.document.markdown !== undefined
        ? { markdown: input.document.markdown.replaceAll(readTime, "<read-time>") }
        : {}),
    },
    memory: null,
  };
}

function throwVaultCliMemoryShowFailure(
  label: string,
  result: VaultCliParityResult,
): never {
  throw new Error(
    [
      `vault-cli memory show parity probe failed for ${label}.`,
      formatVaultCliParityResult("result", result),
    ].join("\n"),
  );
}

function formatVaultCliParityResult(
  label: string,
  result: VaultCliParityResult,
): string {
  return [
    `${label} status=${result.status}`,
    `stdoutBytes=${Buffer.byteLength(result.stdout, "utf8")}`,
    `stderrBytes=${Buffer.byteLength(result.stderr, "utf8")}`,
  ].join(" ");
}

interface VaultCliParityResult {
  status: number;
  stderr: string;
  stdout: string;
}

interface VaultCliMemoryShowResult {
  document: VaultCliMemoryShowDocument;
  memory: null;
}

function runVaultCliParityProbe(input: {
  args: readonly string[];
  cwd: string;
  entryPath: string;
  healthCommonsPackageRoot: string;
  homeRoot?: string;
  vaultRoot?: string;
}): VaultCliParityResult {
  const result = spawnSync(process.execPath, [input.entryPath, ...input.args], {
    cwd: input.cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      // Keep probes hermetic: no operator config or vault may leak in from
      // the assembling machine. Fixture probes opt into only their synthetic
      // HOME and VAULT roots.
      HOME: input.homeRoot ?? path.join(input.cwd, ".parity-probe-home"),
      [MURPH_HEALTH_COMMONS_PACKAGE_ROOT_ENV]: input.healthCommonsPackageRoot,
      VAULT: input.vaultRoot ?? "",
    },
    // The full `--llms-full` manifest exceeds the 1MiB default; a too-small
    // buffer kills the child mid-stream and turns OS pipe chunking into
    // phantom parity divergence.
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });

  // A child that exited on its own has a numeric status and no signal;
  // anything else (spawn failure, timeout kill, buffer kill) is probe
  // infrastructure breaking and must fail the assembly loudly instead of
  // posing as a parity result.
  if (result.error || result.signal !== null || typeof result.status !== "number") {
    const failureKind = result.error
      ? "spawn_error"
      : result.signal !== null
        ? "signal"
        : "missing_status";
    throw new Error(
      [
        `vault-cli parity probe \`${input.args.join(" ")}\` did not exit cleanly.`,
        `outcome=${failureKind} status=${result.status ?? -1} stdoutBytes=${Buffer.byteLength(result.stdout ?? "", "utf8")} stderrBytes=${Buffer.byteLength(result.stderr ?? "", "utf8")}`,
      ].join("\n"),
    );
  }

  return {
    status: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
  };
}

async function assertVaultCliJsonImportSurface(input: {
  bundleOutDir: string;
  cliPackageDir: string;
  entryPath: string;
  healthCommonsPackageRoot: string;
}): Promise<void> {
  const probeDir = await mkdtemp(path.join(tmpdir(), "murph-runner-vault-cli-imports-"));
  const hookPath = path.join(probeDir, "import-surface-hook.mjs");
  await writeFile(hookPath, VAULT_CLI_IMPORT_SURFACE_HOOK_SOURCE, "utf8");

  try {
    await Promise.all([
      assertVaultCliJsonImportSurfaceForEntry({
        cwd: input.cliPackageDir,
        entryPath: input.entryPath,
        healthCommonsPackageRoot: input.healthCommonsPackageRoot,
        hookPath,
        label: "unbundled",
        logPath: path.join(probeDir, "unbundled-resolved-imports.log"),
      }),
      assertVaultCliJsonImportSurfaceForEntry({
        cwd: input.cliPackageDir,
        entryPath: path.join(input.bundleOutDir, "bin.js"),
        healthCommonsPackageRoot: input.healthCommonsPackageRoot,
        hookPath,
        label: "bundled",
        logPath: path.join(probeDir, "bundled-resolved-imports.log"),
      }),
    ]);
    await assertVaultCliVaultReadStaysBundled({
      bundledEntryPath: path.join(input.bundleOutDir, "bin.js"),
      healthCommonsPackageRoot: input.healthCommonsPackageRoot,
      hookPath,
      logPath: path.join(probeDir, "bundled-vault-read-resolved-imports.log"),
      vaultRoot: path.join(probeDir, "vault-read-home", "vault"),
    });
  } finally {
    await rm(probeDir, { force: true, recursive: true });
  }
}

async function assertVaultCliVaultReadStaysBundled(input: {
  bundledEntryPath: string;
  healthCommonsPackageRoot: string;
  hookPath: string;
  logPath: string;
  vaultRoot: string;
}): Promise<void> {
  await createInitializedVaultCliMemoryFixture({
    includeMemory: false,
    vaultRoot: input.vaultRoot,
  });
  const label = VAULT_CLI_VAULT_READ_IMPORT_SURFACE_PROBE.join(" ");
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      pathToFileURL(input.hookPath).href,
      input.bundledEntryPath,
      ...VAULT_CLI_VAULT_READ_IMPORT_SURFACE_PROBE,
    ],
    {
      cwd: input.vaultRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: path.dirname(input.vaultRoot),
        MURPH_IMPORT_SURFACE_LOG: input.logPath,
        [MURPH_HEALTH_COMMONS_PACKAGE_ROOT_ENV]: input.healthCommonsPackageRoot,
        VAULT: input.vaultRoot,
      },
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    },
  );

  if (result.error || result.signal !== null || result.status !== 0) {
    throw new Error(
      `runner bundled vault-cli vault-read probe \`${label}\` failed (${
        result.error?.message ?? `status ${result.status ?? "unknown"} signal ${result.signal ?? "none"}`
      }); stdoutBytes=${Buffer.byteLength(result.stdout ?? "", "utf8")} stderrBytes=${Buffer.byteLength(result.stderr ?? "", "utf8")}`,
    );
  }

  const resolvedPackageNames = new Set(
    (await readFile(input.logPath, "utf8"))
      .split("\n")
      .flatMap((url) => {
        const packageName = normalizeResolvedNodeModulePackageName(url);
        return packageName === null ? [] : [packageName];
      }),
  );
  const unbundledPackageNames =
    VAULT_CLI_BUNDLE_VAULT_READ_FORBIDDEN_PACKAGE_NAMES.filter((packageName) =>
      resolvedPackageNames.has(packageName),
    );

  if (unbundledPackageNames.length > 0) {
    throw new Error(
      `runner bundled vault-cli vault-read probe \`${label}\` loaded installed packages at run time: ${unbundledPackageNames.join(", ")}. A by-name runtime import escaped the bundle; add its specifier to VAULT_CLI_BUNDLE_RUNTIME_IMPORT_SPECIFIERS.`,
    );
  }
}

async function assertVaultCliJsonImportSurfaceForEntry(input: {
  cwd: string;
  entryPath: string;
  healthCommonsPackageRoot: string;
  hookPath: string;
  label: string;
  logPath: string;
}): Promise<void> {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      pathToFileURL(input.hookPath).href,
      input.entryPath,
      ...VAULT_CLI_JSON_IMPORT_SURFACE_PROBE,
    ],
    {
      cwd: input.cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: path.join(input.cwd, ".parity-probe-home"),
        MURPH_IMPORT_SURFACE_LOG: input.logPath,
        [MURPH_HEALTH_COMMONS_PACKAGE_ROOT_ENV]: input.healthCommonsPackageRoot,
        VAULT: "",
      },
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    },
  );

  if (result.error || result.signal !== null || result.status !== 0) {
    throw new Error(
      `runner ${input.label} vault-cli JSON import-surface probe failed (${
        result.error?.message ?? `status ${result.status ?? "unknown"} signal ${result.signal ?? "none"}`
      }); stderr head: ${result.stderr.slice(0, 400)}`,
    );
  }

  const parsedOutput = JSON.parse(result.stdout) as {
    facets?: { kinds?: unknown };
  };
  if (
    !Array.isArray(parsedOutput.facets?.kinds) ||
    parsedOutput.facets.kinds[0] !== "exercise" ||
    parsedOutput.facets.kinds[1] !== "stretch"
  ) {
    throw new Error(
      `runner ${input.label} vault-cli JSON import-surface probe returned an unexpected payload.`,
    );
  }

  const resolvedModuleUrls = (await readFile(input.logPath, "utf8"))
    .split("\n")
    .filter((line) => line.length > 0);
  const resolvedPackageNames = new Set(
    resolvedModuleUrls.flatMap((url) => {
      const packageName = normalizeResolvedNodeModulePackageName(url);
      return packageName === null ? [] : [packageName];
    }),
  );
  const eagerlyResolvedLazyPackages =
    VAULT_CLI_BUNDLE_LAZY_OPTIONAL_PACKAGE_NAMES.filter((packageName) =>
      resolvedPackageNames.has(packageName),
    );

  if (eagerlyResolvedLazyPackages.length > 0) {
    throw new Error(
      `runner ${input.label} vault-cli JSON probe resolved lazy optional dependencies: ${eagerlyResolvedLazyPackages.join(", ")}.`,
    );
  }
}

function normalizeResolvedNodeModulePackageName(url: string): string | null {
  if (!url.startsWith("file:")) {
    return null;
  }

  const filePath = fileURLToPath(url);
  const nodeModulesMarker = `${path.sep}node_modules${path.sep}`;
  const nodeModulesIndex = filePath.lastIndexOf(nodeModulesMarker);

  if (nodeModulesIndex === -1) {
    return null;
  }

  const segments = filePath
    .slice(nodeModulesIndex + nodeModulesMarker.length)
    .split(path.sep);
  const [head, scopedName] = segments;

  if (!head) {
    return null;
  }

  if (head.startsWith("@")) {
    return scopedName ? `${head}/${scopedName}` : null;
  }

  return head;
}

async function retargetVaultCliBinWrappers(
  bundleDir: string,
  cliPackageDir: string,
): Promise<void> {
  const binDir = path.join(bundleDir, "node_modules", ".bin");
  const bundledEntryPath = path.join(
    cliPackageDir,
    VAULT_CLI_BUNDLE_DIRECTORY_NAME,
    "bin.js",
  );

  // The package manifest is the single source of truth for bin names: every
  // bin that pointed at the unbundled entry is retargeted to the bundle.
  const manifest = JSON.parse(
    await readFile(path.join(cliPackageDir, "package.json"), "utf8"),
  ) as { bin?: Record<string, string> | string };
  const binMap = typeof manifest.bin === "string" ? null : manifest.bin ?? null;

  if (!binMap) {
    throw new Error(
      "Installed @murphai/murph package manifest has no bin map to retarget.",
    );
  }

  const relativeTargetPath = path
    .relative(binDir, bundledEntryPath)
    .replaceAll(path.sep, "/");
  let retargetedCount = 0;

  const unbundledEntryPath = path.resolve(cliPackageDir, "dist", "bin.js");

  for (const [binName, binTarget] of Object.entries(binMap)) {
    if (path.resolve(cliPackageDir, binTarget) !== unbundledEntryPath) {
      continue;
    }

    const wrapperPath = path.join(binDir, binName);
    await writeFile(
      wrapperPath,
      buildPortableNodeBinWrapper(relativeTargetPath),
      "utf8",
    );
    await chmod(wrapperPath, 0o755);
    retargetedCount += 1;
  }

  if (retargetedCount === 0) {
    throw new Error(
      "No @murphai/murph bin entries pointed at dist/bin.js; the bundle retarget found nothing to rewrite.",
    );
  }
}

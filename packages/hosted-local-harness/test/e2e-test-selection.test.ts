import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { hostedLocalE2eScenarios } from "../src/e2e.ts";
import { assertHostedLocalVitestSelection } from "../src/e2e-test-selection.ts";

it("uses real Vitest collection to reject empty, overlapping and incomplete process selections before hooks run", async () => {
  const cwd = path.resolve(import.meta.dirname, "../../..");
  const directory = await mkdtemp(path.join(tmpdir(), "murph-selection-proof-"));
  const config = path.join(directory, "vitest.config.mts");
  const file = path.join(directory, "selection.test.mjs");
  const marker = path.join(directory, "stack-started");
  try {
    await writeFile(config, `export default { test: { include: [${JSON.stringify(file)}], maxWorkers: 1 } }`);
    await writeFile(file, [
      `import { beforeAll, describe, it } from ${JSON.stringify(import.meta.resolve("vitest"))};`,
      `import { writeFileSync } from 'node:fs';`,
      `beforeAll(() => writeFileSync(${JSON.stringify(marker)}, 'started'));`,
      "describe('alpha', () => it.each([1, 2])('dynamic %s', () => {}));",
      "describe('beta', () => it('recovers', () => {}));",
      "it.skip('intentionally unavailable', () => {});",
    ].join("\n"));
    const input = { config, cwd, env: process.env, files: [file] };
    await expect(assertHostedLocalVitestSelection({ ...input, patterns: ["^alpha", "^beta"] })).resolves.toBeUndefined();
    await expect(assertHostedLocalVitestSelection({ ...input, patterns: ["missing"] })).rejects.toThrow("zero runnable tests");
    await expect(assertHostedLocalVitestSelection({ ...input, patterns: ["^alpha", "dynamic"] })).rejects.toThrow("overlap");
    await expect(assertHostedLocalVitestSelection({ ...input, patterns: ["dynamic 1", "^beta"] })).rejects.toThrow("omit runnable tests");
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}, 120_000);

it("matches every declared scenario process and shard pattern against real Vitest collection", async () => {
  const cwd = path.resolve(import.meta.dirname, "../../..");
  const linqFirstContact = hostedLocalE2eScenarios.find((scenario) => scenario.name === "linq-first-contact");
  expect(linqFirstContact).toBeDefined();
  const checks: Array<{ env: NodeJS.ProcessEnv; file: string; patterns: readonly string[] }> = [];
  for (const scenario of hostedLocalE2eScenarios) {
    const env = { ...process.env };
    if (scenario.testControls === true) {
      env.MURPH_HOSTED_LOCAL_E2E_TEST_CONTROLS = "1";
    } else {
      delete env.MURPH_HOSTED_LOCAL_E2E_TEST_CONTROLS;
    }
    for (const patterns of [scenario.vitestProcessTestNamePatterns, scenario.vitestShardOnlyTestNamePatterns]) {
      if (patterns) checks.push({ env, file: scenario.file, patterns });
    }
  }
  checks.push({
    env: { ...process.env, MURPH_RUN_REAL_LINQ_FIRST_TURN_E2E: "1" },
    file: linqFirstContact!.file,
    patterns: ["continues a real Web-model first turn through the hosted runtime"],
  });
  for (const check of checks) {
    await expect(assertHostedLocalVitestSelection({
      config: "apps/cloudflare/vitest.e2e.config.ts",
      cwd,
      env: check.env,
      files: [check.file],
      patterns: check.patterns,
    })).resolves.toBeUndefined();
  }
}, 120_000);

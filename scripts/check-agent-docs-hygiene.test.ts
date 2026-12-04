import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

const { checkHygiene, checkIndex, checkPlanAge, checkProductionUrls } =
  await import(new URL("./check-agent-docs-hygiene.mjs", import.meta.url).href);

it("requires a leading H1 and rejects links to archived plans", () => {
  expect(checkIndex("\r\n# Guide\r\n[Active](exec-plans/active/work.md)")).toEqual([]);
  expect(checkIndex("\nIntro\n# Guide")).toHaveLength(1);
  expect(checkIndex("   ")).toHaveLength(1);
  for (const link of ["[Plan](../exec-plans/completed/old.md)", "[p]: ./exec-plans/completed/old.md", "https://example.invalid/exec-plans/completed/old.md"]) {
    expect(checkIndex(`# Guide\n${link}`)).toHaveLength(1);
  }
});

it("allows the exact TTL and rejects the next millisecond", () => {
  const lastCommit = new Date("2030-01-01T00:00:00Z");
  expect(checkPlanAge("plan.md", lastCommit, new Date("2030-01-15T00:00:00Z"))).toEqual([]);
  expect(checkPlanAge("plan.md", lastCommit, new Date("2030-01-15T00:00:00.001Z"))).toHaveLength(1);
  expect(checkPlanAge("plan.md", lastCommit, new Date("2030-01-15T00:00:00Z"), 7)).toHaveLength(1);
});

it("requires HTTPS and www for the production domain", () => {
  for (const url of ["http://withmurph.ai", "http://www.withmurph.ai?q", "https://WITHMURPH.AI#top"]) {
    expect(checkProductionUrls("source.ts", `\n"${url}"`)).toEqual(["source.ts:2: use https://www.withmurph.ai"]);
  }
  for (const url of ["https://www.withmurph.ai/settings", "https://withmurph.ai.example", "http://withmurph.ai-test"]) {
    expect(checkProductionUrls("source.ts", url)).toEqual([]);
  }
});

it("checks document bytes, committed plan age and tracked production sources in a working tree", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-docs-hygiene-"));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const index = "agent-docs/index.md";
  const active = "agent-docs/exec-plans/active";
  const text = "# Café\n";
  const bytes = Buffer.byteLength(text);
  const url = "https://withmurph.ai/settings";
  const now = new Date("2030-02-01T00:00:00Z");
  try {
    write(index, text);
    write(`${active}/old.md`, "Old plan");
    write(`${active}/recent plan.md`, "Original plan");
    write(`${active}/README.md`, "Instructions");
    write(`${active}/nested/archived.md`, "Nested");
    write("apps/site/src/page.ts", url);
    write("packages/client/src/deep/link.ts", url);
    for (const name of ["test/use.ts", "tests/use.ts", "__tests__/use.ts", "fixtures/use.ts", "legal/use.ts", "use.test.ts", "use.spec.ts"]) {
      write(`apps/site/src/${name}`, url);
    }
    write("packages/client/docs/guide.md", url);
    let commitDate = "2030-01-01T12:00:00Z";
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_DATE: commitDate, GIT_COMMITTER_DATE: commitDate },
      stdio: "pipe",
    });
    git("init", "-q");
    git("add", ".");
    const commit = () => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "Fixture");
    commit();
    commitDate = "2030-01-25T12:00:00Z";
    write(`${active}/recent plan.md`, "Reviewed plan");
    git("add", ".");
    commit();
    write("apps/site/src/untracked.ts", url);
    write(`${active}/new.md`, "New plan");
    write(`${active}/old.md`, "Recently edited");

    const issues = checkHygiene(root, { budgets: { [index]: bytes - 1 }, now });
    expect(issues).toEqual([
      expect.stringContaining(`${index}: ${bytes} bytes`),
      expect.stringContaining(`${active}/old.md: last committed 2030-01-01`),
      "apps/site/src/page.ts:1: use https://www.withmurph.ai",
      "packages/client/src/deep/link.ts:1: use https://www.withmurph.ai",
    ]);
    write("apps/site/src/page.ts", "https://www.withmurph.ai");
    rmSync(join(root, "packages/client/src/deep/link.ts"));
    expect(checkHygiene(root, { budgets: { [index]: bytes }, now, maxAgeDays: 32 })).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const indexPath = "agent-docs/index.md";
const activeDir = "agent-docs/exec-plans/active";

export const docByteBudgets = {
  "ARCHITECTURE.md": 768_000,
  "agent-docs/references/hosted-runtime-protocol.md": 366_500,
  "agent-docs/references/testing-ci-map.md": 186_300,
  "docs/hosted-runtime-log-database.md": 222_000,
  // About 10% above the pruned sizes; AGENTS.md stays within 3 KiB after
  // removing the mandatory pre-read table (verified via blinded A/B/C ablation).
  "AGENTS.md": 3_072,
  "DESIGN.md": 47_300,
  "apps/web/README.md": 206_100,
  "agent-docs/index.md": 19_300,
  "agent-docs/FRONTEND.md": 5_200,
  "agent-docs/PRODUCT_SENSE.md": 9_000,
  "agent-docs/PLANS.md": 1_100,
  ".agents/skills/crabbox/SKILL.md": 1_400,
  ".agents/skills/feedback-diagnostics/SKILL.md": 1_100,
  ".agents/skills/frog/SKILL.md": 1_900,
  ".agents/skills/incident-response/SKILL.md": 1_500,
  ".agents/skills/write-changelog/SKILL.md": 4_700,
};

export function checkByteBudget(path, size, maxBytes) {
  return size > maxBytes ? [`${path}: ${size} bytes exceeds the ${maxBytes}-byte budget`] : [];
}

export function checkIndex(content) {
  const issues = [];
  const firstLine = content.split(/\r?\n/u).find((line) => line.trim());
  if (!firstLine?.startsWith("# ")) {
    issues.push(`${indexPath}: start with a level-one heading`);
  }
  const archivedLink = /(?:\]\(\s*<?|^\s*\[[^\]]+\]:\s*<?|https?:\/\/|href\s*=\s*["'])[^\s)>]*exec-plans\/completed\//imu;
  if (archivedLink.test(content)) {
    issues.push(`${indexPath}: remove links to completed execution plans`);
  }
  return issues;
}

export function checkPlanAge(path, committedAt, now, maxAgeDays = 14) {
  const ageDays = (now.getTime() - committedAt.getTime()) / 86_400_000;
  return ageDays > maxAgeDays
    ? [`${path}: last committed ${committedAt.toISOString().slice(0, 10)} (limit ${maxAgeDays} days)`]
    : [];
}

export function isProductionSource(path) {
  return /^(?:apps|packages)\/[^/]+\/src\//u.test(path)
    && !/(?:^|\/)(?:__tests__|__fixtures__|tests?|testing|fixtures?|legal|hosted-local-test)\//u.test(path)
    && !/\.(?:spec|test|fixtures?)\./u.test(path);
}

export function checkProductionUrls(path, content) {
  const issues = [];
  const nonCanonicalOrigin = /\b(?:http:\/\/(?:www\.)?|https:\/\/)withmurph\.ai(?![\w-]|\.[\w-])/iu;
  for (const [index, line] of content.split("\n").entries()) {
    if (nonCanonicalOrigin.test(line)) {
      issues.push(`${path}:${index + 1}: use https://www.withmurph.ai`);
    }
  }
  return issues;
}

export function checkHygiene(root, { budgets = docByteBudgets, now = new Date(), maxAgeDays = 14 } = {}) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  const issues = [];
  for (const [path, maxBytes] of Object.entries(budgets)) {
    const stat = statSync(join(root, path), { throwIfNoEntry: false });
    if (stat) issues.push(...checkByteBudget(path, stat.size, maxBytes));
    else issues.push(`${path}: missing budgeted document`);
  }

  issues.push(...checkIndex(readFileSync(join(root, indexPath), "utf8")));
  const plans = readdirSync(join(root, activeDir), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== "README.md")
    .map((entry) => `${activeDir}/${entry.name}`);
  if (plans.length) {
    // Read the history once. Git emits a timestamp followed by NUL-delimited
    // paths, with a newline before each commit's first path.
    const history = git("log", "--format=%ct", "--name-only", "-z", "--no-renames", "--", ...plans);
    const pending = new Set(plans);
    let committedAt;
    for (const token of history.split("\0")) {
      if (/^\d+$/u.test(token)) {
        committedAt = new Date(Number(token) * 1000);
      } else if (pending.delete(token.trimStart())) {
        issues.push(...checkPlanAge(token.trimStart(), committedAt, now, maxAgeDays));
      }
    }
    // Paths absent from history start their clock at their first commit.
  }

  const tracked = git("ls-files", "-z", "--", ":(glob)apps/*/src/**", ":(glob)packages/*/src/**");
  for (const path of tracked.split("\0").filter(isProductionSource)) {
    const absolute = join(root, path);
    if (existsSync(absolute)) issues.push(...checkProductionUrls(path, readFileSync(absolute, "utf8")));
  }
  return issues;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const issues = checkHygiene(process.cwd());
  if (issues.length) {
    console.error(issues.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("Agent docs hygiene passed.");
  }
}

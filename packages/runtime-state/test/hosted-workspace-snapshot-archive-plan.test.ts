import { lstat, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";

import { collectHostedWorkspaceSnapshotArchivePlan } from "../src/hosted-bundles.ts";

test("archive plan carries plan-time file stats so the archiver needs no preflight walk", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hosted-snapshot-plan-stats-"));
  try {
    const durableRoot = path.join(root, "durable");
    const vaultRoot = path.join(durableRoot, "vault");
    const notePath = path.join(vaultRoot, "bank", "notes", "synthetic.md");
    await mkdir(path.dirname(notePath), { recursive: true });
    await mkdir(path.join(vaultRoot, ".git"), { recursive: true });
    await writeFile(notePath, "synthetic note\n");
    await writeFile(path.join(vaultRoot, ".git", "config"), "[core]\n");
    await utimes(notePath, new Date("2026-01-02T03:04:05.000Z"), new Date("2026-01-02T03:04:05.000Z"));

    const plan = await collectHostedWorkspaceSnapshotArchivePlan({
      durableRoot,
      // An explicit file that the policy also admits appears exactly once.
      extraFiles: [{ path: "bank/notes/synthetic.md", root: "vault" }],
      vaultRoot,
    });

    const noteStats = await lstat(notePath);
    expect(plan.entries.filter((entry) => entry.kind === "file")).toEqual([{
      absolutePath: notePath,
      archivePath: "vault/bank/notes/synthetic.md",
      kind: "file",
      mtimeMs: noteStats.mtimeMs,
      relativePath: "bank/notes/synthetic.md",
      root: "vault",
      size: noteStats.size,
    }]);
    const directories = plan.entries.filter((entry) => entry.kind === "directory");
    expect(directories.map((entry) => entry.archivePath).sort()).toEqual(["vault", "vault/bank", "vault/bank/notes"]);
    expect(directories.every((entry) => entry.mtimeMs === null && entry.size === null)).toBe(true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

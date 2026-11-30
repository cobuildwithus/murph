import { expect, it } from "vitest";

import { readPageOnce, type ClinicalPageReads } from "../src/clinical-page-reads.js";

it("reads a page once per pass, and again after a failed read", async () => {
  const reads: ClinicalPageReads<string> = new Map();
  let calls = 0;
  await expect(readPageOnce(reads, "page", async () => { calls++; throw new Error("Synthetic busy file."); })).rejects.toThrow("Synthetic busy file.");
  const read = async () => { calls++; return "parsed"; };
  expect(await readPageOnce(reads, "page", read)).toBe("parsed");
  expect(await readPageOnce(reads, "page", read)).toBe("parsed");
  expect(calls).toBe(2);
});

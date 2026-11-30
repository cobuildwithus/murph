import { appendFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { archiveClosedEventLedgerShards, findEventByExternalRef, findEventsByExternalRefs, importEventBatch, initializeVault } from "../src/index.ts";

const shardReads = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/event-ledger-storage.ts", async (importOriginal) => {
  const storage = await importOriginal<typeof import("../src/event-ledger-storage.ts")>();
  return { ...storage, readEventLedgerShardRecords: (input: Parameters<typeof storage.readEventLedgerShardRecords>[0]) => {
    shardReads.count++;
    return storage.readEventLedgerShardRecords(input);
  } };
});

const roots: string[] = [];
const v1 = "2026-07-01T12:00:00Z";
const v2 = "2026-07-02T12:00:00Z";
const parent = (version = v1, resourceId = "synthetic-parent") => ({ system: "synthetic-fhir", resourceType: "document-reference", resourceId, version });
const fact = (facet: string, version = v1, resourceId?: string) => ({ action: "upsert", sourceParent: parent(version, resourceId), payload: {
  kind: "test", occurredAt: v1, title: "Synthetic source fact", testName: "Synthetic test", resultStatus: "normal", summary: "Synthetic clinical fact.", source: "import",
  externalRef: { ...parent(version, resourceId), facet } } });
const withdraw = (version = v2) => ({ action: "retract", externalRef: parent(version), reason: "Synthetic source withdrawn", retractFacetPrefixes: ["document-extraction"] });
async function vault() {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), "event-external-ref-lookup-")); roots.push(vaultRoot);
  await initializeVault({ vaultRoot, timezone: "UTC", createdAt: v1 }); return vaultRoot;
}
const imports = (vaultRoot: string, decisions: Record<string, unknown>[]) => importEventBatch({ vaultRoot, apply: true, decisions });
const shards = async (vaultRoot: string) => (await readdir(path.join(vaultRoot, "ledger/events"), { recursive: true })).filter((file) => file.includes(".jsonl")).sort();
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe("external reference lookups", () => {
  it("sees each revision written after an earlier lookup", async () => {
    const vaultRoot = await vault();
    const first = { vaultRoot, ...parent(), facet: "document-extraction-first", includeDeleted: true };
    expect(await findEventByExternalRef(first)).toBeNull();
    await imports(vaultRoot, [fact("document-extraction-first")]);
    const live = await findEventByExternalRef(first);
    expect(live).toMatchObject({ externalRef: { facet: "document-extraction-first" } });
    expect(live?.lifecycle?.state).not.toBe("deleted");
    await imports(vaultRoot, [withdraw()]);
    expect(await findEventByExternalRef({ ...first, includeDeleted: false })).toBeNull();
    // An event first written after the month was read is still found.
    await imports(vaultRoot, [fact("document-extraction-second", v1, "synthetic-later")]);
    expect(await findEventByExternalRef({ vaultRoot, ...parent(v1, "synthetic-later"), facet: "document-extraction-second" }))
      .toMatchObject({ externalRef: { resourceId: "synthetic-later", facet: "document-extraction-second" } });
  });

  it("reads again only the shards holding a match until the ledger changes", async () => {
    const vaultRoot = await vault();
    await imports(vaultRoot, [fact("document-extraction-first")]);
    const ref = { vaultRoot, ...parent(), facet: "document-extraction-first" };
    expect(await findEventByExternalRef(ref)).not.toBeNull();
    shardReads.count = 0;
    expect(await findEventByExternalRef(ref)).not.toBeNull();
    expect(shardReads.count).toBe(1);
    shardReads.count = 0;
    expect(await findEventByExternalRef({ ...ref, resourceId: "synthetic-absent" })).toBeNull();
    expect(shardReads.count).toBe(0);
  });

  it("fails only the lookups that a malformed revision matches", async () => {
    const vaultRoot = await vault();
    await imports(vaultRoot, [fact("document-extraction-first")]);
    const [shard] = (await shards(vaultRoot)).filter((file) => file.endsWith(".jsonl"));
    const ref = { vaultRoot, ...parent(), facet: "document-extraction-first" };
    expect(await findEventByExternalRef(ref)).not.toBeNull();
    await appendFile(path.join(vaultRoot, "ledger/events", shard!), `${JSON.stringify({ kind: "test", externalRef: { ...parent(), facet: "document-extraction-broken" } })}\n`);
    expect(await findEventByExternalRef(ref)).toMatchObject({ externalRef: { facet: "document-extraction-first" } });
    await expect(findEventByExternalRef({ ...ref, facet: "document-extraction-broken" })).rejects.toThrow();
  });

  it("answers a batch by identity, version and facet, matching only the latest revision", async () => {
    const vaultRoot = await vault();
    await imports(vaultRoot, [fact("document-extraction-a"), fact("document-extraction-b"), fact("document-extraction-a", v1, "synthetic-other")]);
    const found = await findEventsByExternalRefs({ vaultRoot, refs: [
      { ...parent(), facet: "document-extraction-a" },
      { ...parent(v2), facet: "document-extraction-a" },
      { ...parent(), facet: "document-extraction-missing" },
      { ...parent(v1, "synthetic-other"), facet: "document-extraction-a" },
      { ...parent(), facet: "document-extraction-b" },
    ] });
    expect(found.map((event) => event && [event.externalRef?.resourceId, event.externalRef?.facet])).toEqual([
      ["synthetic-parent", "document-extraction-a"], null, null, ["synthetic-other", "document-extraction-a"], ["synthetic-parent", "document-extraction-b"]]);
  });

  it("follows a month into its archive after an earlier lookup read it plain", async () => {
    const vaultRoot = await vault();
    await imports(vaultRoot, [fact("document-extraction-first")]);
    const ref = { vaultRoot, ...parent(), facet: "document-extraction-first" };
    expect(await findEventByExternalRef(ref)).not.toBeNull();
    const plain = await shards(vaultRoot);
    expect(plain.some((file) => file.endsWith(".jsonl"))).toBe(true);
    const later = new Date(Date.now() + 62 * 24 * 60 * 60 * 1000);
    await archiveClosedEventLedgerShards({ vaultRoot, now: later });
    const archived = await shards(vaultRoot);
    expect(archived.every((file) => !file.endsWith(".jsonl"))).toBe(true);
    expect(await findEventByExternalRef(ref)).toMatchObject({ externalRef: { facet: "document-extraction-first" } });
    expect(await findEventByExternalRef({ ...ref, facet: "document-extraction-missing" })).toBeNull();
  });
});

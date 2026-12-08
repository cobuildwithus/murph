import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, test, vi } from "vitest";
import type { CanonicalEntity } from "../src/canonical-entities.ts";
import { readBrowserVaultReplicaSource, readBrowserVaultReplicaVault } from "../src/browser-replica/source.ts";
import * as sources from "../src/vault-source.ts";
import { createBrowserVaultReplica } from "../src/browser-replica/build.ts";
import { createVaultReadModel } from "../src/read-model.ts";
import { isDefaultProjectedQueryEntity } from "../src/query-visibility.ts";
import { buildMetricProjection } from "../src/metrics/projection.ts";
import * as wearables from "../src/wearables.ts";
import * as candidates from "../src/wearables/candidates.ts";

const generatedAt = "2026-04-20T12:00:00.000Z";
function fixture(filtered: boolean) {
  const entities: CanonicalEntity[] = Array.from({ length: 18 }, (_, index) => {
    const id = `evt_synthetic_${index}`; const date = `2026-04-${String(index + 1).padStart(2, "0")}`;
    return { entityId: id, primaryLookupId: id, lookupIds: [id], family: "event", recordClass: "ledger",
      kind: "observation", status: null, occurredAt: `${date}T08:00:00Z`, date,
      path: "ledger/events/2026/2026-04.jsonl", title: "Synthetic steps", body: null,
      attributes: { metric: "steps", value: 8000 + index, unit: "count", source: "device",
        recordedAt: `${date}T09:00:00Z`, timeZone: "UTC", ...(index % 2 ? { canonicalFact: true } : {}),
        externalRef: { system: "oura", resourceType: "daily", resourceId: id } },
      frontmatter: null, links: [], relatedIds: [], stream: null, experimentSlug: null, tags: [] };
  });
  const vault = createVaultReadModel({ vaultRoot: "browser://synthetic-reuse", metadata: { timezone: "UTC" },
    entities: filtered ? entities.filter(isDefaultProjectedQueryEntity) : entities });
  return { vault, metricPoints: buildMetricProjection(vault).metricPoints, generatedAt, sourceBundleHash: "a".repeat(64) };
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value); for (const nested of Object.values(value)) freeze(nested);
  }
  return value;
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

for (const filtered of [false, true]) {
  test(`replica reuses only equivalent bundles and matches independent old derivations (filtered=${filtered})`, async () => {
    const input = fixture(filtered); const before = JSON.stringify(input); freeze(input);
    const defaultVault = createVaultReadModel({ ...input.vault, entities: input.vault.entities.filter(isDefaultProjectedQueryEntity) });
    const build = wearables.buildWearableSummaryBundle;
    const selectHealth = wearables.summarizeWearableSourceHealthFromBundle;
    const selectAssistant = wearables.buildWearableAssistantSummaryFromBundle;
    const buildFromDataset = wearables.buildWearableSummaryBundleFromDataset;
    const bundles = vi.spyOn(wearables, "buildWearableSummaryBundleFromDataset").mockImplementation((...args) => freeze(buildFromDataset(...args)));
    const collected = vi.spyOn(candidates, "collectWearableDataset");
    const health = vi.spyOn(wearables, "summarizeWearableSourceHealthFromBundle");
    const assistant = vi.spyOn(wearables, "buildWearableAssistantSummaryFromBundle");
    const replica = await createBrowserVaultReplica(input);
    assert.equal(bundles.mock.calls.length, 1);
    assert.equal(collected.mock.calls.length, 1);
    const defaultBundle = health.mock.calls[0]![0];
    assert.equal(assistant.mock.calls[0]![0], defaultBundle);
    assert.equal(JSON.stringify(input), before);
    vi.restoreAllMocks();
    // Independent old inputs for the two consumers; reuse the unchanged
    // replica renderer/hash instead of copying an entire alternative builder.
    vi.spyOn(wearables, "summarizeWearableSourceHealthFromBundle")
      .mockImplementation((_bundle, filters) => selectHealth(build(defaultVault), filters));
    vi.spyOn(wearables, "buildWearableAssistantSummaryFromBundle")
      .mockImplementation((_bundle, filters) => selectAssistant(build(defaultVault), filters));
    const reference = await createBrowserVaultReplica(input);
    assert.equal(JSON.stringify(replica), JSON.stringify(reference));
    assert.equal(replica.source.dataVersion, reference.source.dataVersion);
    assert.equal(JSON.stringify(input), before);
    const summary = selectAssistant(build(defaultVault));
    assert.deepEqual(replica.assistantSummary, { highlights: summary.highlights, latestDate: summary.latestDate });
  });
}

test("assistant wrapper preserves provider/date/range metadata and the full summary contract", () => {
  const { vault } = fixture(false);
  for (const filters of [{}, { providers: ["oura", "oura"] }, { providers: ["missing"] },
    { date: "2026-04-03" }, { from: "2026-04-02", to: "2026-04-12", providers: ["oura"] }]) {
    const bundle = freeze(wearables.buildWearableSummaryBundleFromDataset(candidates.collectWearableDataset(vault, filters)));
    const before = JSON.stringify(bundle);
    assert.deepEqual(wearables.buildWearableAssistantSummary(vault, filters), wearables.buildWearableAssistantSummaryFromBundle(bundle, filters));
    assert.equal(JSON.stringify(bundle), before);
  }
});

for (const checkpoint of [0, 1, 2, 3, 4]) {
  test(`replica still observes cancellation at existing checkpoint ${checkpoint}`, async () => {
    const input = fixture(true);
    const controller = new AbortController(); const reason = new Error("synthetic cancellation");
    const originalTimer = globalThis.setTimeout;
    let scheduled = 0;
    vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) => {
      const timer = originalTimer(callback, ms, ...args);
      // Abort at the actual scheduling boundary, not after a fake timer drain
      // which can run several of the zero-delay continuations at once.
      if (++scheduled === checkpoint) controller.abort(reason);
      return timer;
    });
    const assistant = vi.spyOn(wearables, "buildWearableAssistantSummaryFromBundle");
    if (checkpoint === 0) controller.abort(reason);
    await assert.rejects(createBrowserVaultReplica({ ...input, signal: controller.signal }), error => error === reason);
    assert.equal(scheduled, checkpoint);
    assert.equal(assistant.mock.calls.length, 0);
  });
}

function replicaSourceFixture(mixed: boolean) {
  const { vault, sourceBundleHash } = fixture(!mixed);
  const first = vault.entities[0]!;
  const audit: CanonicalEntity = { ...first, family: "audit", entityId: "aud_synthetic", kind: "create" };
  const sample: CanonicalEntity = {
    ...first, family: "sample", kind: "metric_sample", entityId: "smp_synthetic",
    stream: "glucose", attributes: { metric: "glucose", quality: "raw", source: "device", value: 127, unit: "mg_dL" },
  };
  const entities = [...vault.entities, audit, ...(mixed ? [sample] : [])];
  vi.spyOn(sources, "readVaultSourceStrict").mockResolvedValue({ entities, metadata: vault.metadata });
  return { vaultRoot: vault.vaultRoot, sourceBundleHash };
}

// SHA-256 of the complete serialized replicas produced by the generation-24 builder.
test.each([
  [false, 1, "7d06fb986e3d02888032d4daa13863638a9d28636b7d4242f6c8ad2c51343e57"],
  [true, 2, "28eb37f7e0561434becfbc1759722ca6873e4b186fcbb85ff70976860cbcafcb"],
] as const)("strict source and replica preserve the published bytes (hidden wearable inputs: %s)", async (mixed, collections, digest) => {
  const { vaultRoot, sourceBundleHash } = replicaSourceFixture(mixed);
  const collected = vi.spyOn(candidates, "collectWearableDataset");
  const { metricPoints, vault } = await readBrowserVaultReplicaSource(vaultRoot);
  assert.deepEqual(vault.entities, (await readBrowserVaultReplicaVault(vaultRoot)).entities);
  // The hosted caller extracts these two fields and reads experiments between calls.
  assert.equal(vault.experiments.length, 0);
  const replica = await createBrowserVaultReplica({ vault, metricPoints, generatedAt, sourceBundleHash });
  assert.equal(createHash("sha256").update(JSON.stringify(replica)).digest("hex"), digest);
  assert.equal(collected.mock.calls.length, collections);
  assert.ok(vault.entities.every(isDefaultProjectedQueryEntity));
});

test.each(["visibility", "value"] as const)("a %s change between source and build invalidates prepared wearable inputs", async edit => {
  const { vaultRoot, sourceBundleHash } = replicaSourceFixture(false);
  const { metricPoints, vault } = await readBrowserVaultReplicaSource(vaultRoot);
  const changed = vault.events[0]!;
  if (edit === "visibility") delete changed.attributes.canonicalFact;
  else changed.attributes.value = 321;
  const collected = vi.spyOn(candidates, "collectWearableDataset");
  const replica = await createBrowserVaultReplica({ vault, metricPoints, generatedAt, sourceBundleHash });
  assert.equal(collected.mock.calls.length, 1);
  const referenceVault = createVaultReadModel({ ...vault, entities: vault.entities });
  const reference = await createBrowserVaultReplica({ vault: referenceVault, metricPoints, generatedAt, sourceBundleHash });
  assert.equal(JSON.stringify(replica), JSON.stringify(reference));
  if (edit === "visibility") assert.ok(!replica.entities.some(entity => entity.id === changed.entityId));
});

test("a browser-only derivation error propagates when building the replica", async () => {
  const { vaultRoot, sourceBundleHash } = replicaSourceFixture(false);
  const failure = new Error("Synthetic source health failure");
  vi.spyOn(wearables, "summarizeWearableSourceHealthFromBundle").mockImplementation(() => { throw failure; });
  const source = await readBrowserVaultReplicaSource(vaultRoot);
  await assert.rejects(createBrowserVaultReplica({ ...source, generatedAt, sourceBundleHash }), error => error === failure);
});

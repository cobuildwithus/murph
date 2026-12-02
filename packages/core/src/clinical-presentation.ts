import { stat } from "node:fs/promises";
import { resolveVaultPathOnDisk } from "./path-safety.ts";
import { createHash } from "node:crypto";
import { classifyClinicalFhirSourceRevision, externalRefForFhir, indexOriginalClinicalResources } from "@murphai/clinical-records";
import type { EventRecord } from "@murphai/contracts";
import { clinicalWitnesses, lookupClinicalProof, type ClinicalRecordChange } from "./clinical-change-receipts.ts";
import { readAttestedClinicalPage } from "./clinical-evidence.ts";
import { clinicalMatchKey as counterpart, clinicalLineageKey as sourceKey, clinicalParentRef as ref, clinicalRefKey as key, type ClinicalFrozenPresentation, type ClinicalProofLocator, type ClinicalRetrievalBinding, type ClinicalWitness } from "./clinical-proof-types.ts";
import { findEventsByExternalRefs, historicalClinicalParentIds } from "./domains/events/ledger.ts";

type Ref = Pick<NonNullable<EventRecord["externalRef"]>, "system" | "resourceType" | "resourceId" | "facet">;
function attestedResources(vaultRoot: string) {
  const pages = new Map<string, ReturnType<typeof readPage>>();
  async function readPage(p: ClinicalProofLocator) {
    try {
      const bytes = await readAttestedClinicalPage(vaultRoot, p.rawRef, p, p.type, "overlap", p);
      return indexOriginalClinicalResources(bytes.toString("utf8"));
    } catch {
      throw new Error("Clinical match evidence could not be verified.");
    }
  }
  return async (p: ClinicalProofLocator) => {
    const id = JSON.stringify([p.rawRef, p.manifestSha256, p.pageSha256, p.system]);
    let read = pages.get(id);
    if (!read) {
      if (pages.size >= 8) pages.clear();
      read = readPage(p);
      pages.set(id, read);
    }
    const content = (await read).get(p.type + "/" + p.id);
    if (!content || createHash("sha256").update(content).digest("hex") !== p.contentSha256) return null;
    const revision = classifyClinicalFhirSourceRevision(JSON.parse(content).meta?.lastUpdated);
    return revision.source === "resource" && revision.version === p.version ? content : null;
  };
}

export interface ClinicalUnitEvidence {
  binding: ClinicalRetrievalBinding;
  labResultCount: number;
  reviewDecisionCount: number;
  labRefs: Ref[];
}

/** Already paired Apple changes without matching direct evidence stay in their immutable raw retrieval. */
export async function heldAppleClinicalParents(vaultRoot: string, binding: ClinicalRetrievalBinding, refs: Ref[], fallbackIssuer: boolean) {
  const { parents, ...location } = binding;
  const incoming = parents.map(parent => ({ ...location, ...parent }));
  const { paired, matches } = await lookupClinicalProof(vaultRoot, new Set(incoming.map(counterpart)), new Set(refs.map(key)), true);
  const held = new Set(paired.keys());
  for (const parent of incoming) {
    const lineage = sourceKey(parent);
    const witness = paired.get(lineage);
    if (!witness) continue;
    const repeatsWitness = fallbackIssuer && parent.version === witness.apple.version && parent.contentSha256 === witness.apple.contentSha256;
    if (repeatsWitness || matches.get(counterpart(parent))?.has(sourceKey(witness.direct))) held.delete(lineage);
  }
  return refs.map(ref => held.has(key(ref)));
}

type Counts = Pick<ClinicalFrozenPresentation, "createdCount" | "supersededCount" | "retractedCount">;

/** Called under the canonical import lock, before appends. Only historical candidates with an exact digest read raw pages. */
export async function clinicalUnitPublication(vaultRoot: string, unit: ClinicalUnitEvidence, counts: Counts,
  changes: ClinicalRecordChange[], appended: ReadonlySet<string> = new Set()) {
  const { parents, ...binding } = unit.binding;
  const apple = binding.sourceSystem === "apple-health-fhir";
  const supplied = parents.map(parent => ({ ...binding, ...parent }));
  const unseen = supplied.filter(parent => !appended.has(sourceKey(parent)));
  const historical = await historicalClinicalParentIds(vaultRoot, unseen.map(parent => ({ ...ref(parent), version: parent.version })));
  const admittedHere = new Set(unseen.filter((_, i) => historical[i]!.size).map(sourceKey));
  const incoming = supplied.filter(parent => appended.has(sourceKey(parent)) || admittedHere.has(sourceKey(parent)));
  const eligible = new Map(incoming.map(p => [counterpart(p), p]));
  const affected = new Set([...incoming.map(sourceKey), ...changes.map(c => key(c.externalRef)), ...unit.labRefs.map(key)]);
  const { matches, paired, appleBases } = await lookupClinicalProof(vaultRoot, new Set(eligible.keys()), affected, apple);
  // An admitted parent must exist in the physical ledger, even when a newer
  // head has changed kind or withdrawn it. A staged raw page alone cannot pair.
  const prior = [...matches.values()].flatMap(options => [...options.values()]);
  const ids = await historicalClinicalParentIds(vaultRoot, prior.map(ref));
  const admitted = new Set(prior.filter((_, i) => ids[i]!.size).map(sourceKey));
  const verify = attestedResources(vaultRoot);
  const witnesses: ClinicalWitness[] = [];
  for (const [id, options] of matches) {
    if (apple && options.size !== 1) continue;
    const current = eligible.get(id)!;
    for (const other of options.values()) {
      if (!admitted.has(sourceKey(other))) continue;
      const witness = apple ? { direct: other, apple: current } : { direct: current, apple: other };
      const appleLineage = sourceKey(witness.apple);
      const bases = appleBases.get(appleLineage);
      if (paired.has(appleLineage) || (bases && (bases.size > 1 || !bases.has(witness.apple.fhirBaseUrlHash)))) continue;
      const original = await verify(current);
      if (!original || original !== await verify(other)) continue;
      witnesses.push(witness);
      paired.set(sourceKey(witness.apple), witness);
    }
  }

  // Apple reports notice-eligible receipt actions. SMART reports canonical import
  // counts, which can include a document bookkeeping parent. Preserve each contract.
  const presentation: ClinicalFrozenPresentation = {
    ...counts, reviewDecisionCount: unit.reviewDecisionCount, labResultCount: unit.labResultCount, visibleChanges: [],
  };
  if (apple) {
    presentation.createdCount = changes.filter(c => c.action === "created").length;
    presentation.retractedCount = changes.filter(c => c.action === "retracted").length;
    presentation.supersededCount = changes.filter(c => c.action === "superseded").length;
  }
  const suppressed = new Set(apple ? paired.keys() : []);
  const suppressedLabs = new Set(suppressed);
  if (!apple && witnesses.length) {
    const previous = await findEventsByExternalRefs({ vaultRoot, refs: witnesses.map(w => ({ ...ref(w.apple), facet: null })) });
    witnesses.forEach((w, i) => {
      const live = previous[i];
      if (live && !(live.kind === "note" && live.noteType === "clinical-document-receipt")) suppressed.add(sourceKey(w.direct));
      if (live?.kind === "test" && live.testCategory === "laboratory") suppressedLabs.add(sourceKey(w.direct));
    });
  }
  presentation.visibleChanges = changes.filter(change => {
    if (!suppressed.has(key(change.externalRef))) return true;
    const field = change.action === "created" ? "createdCount" : change.action === "superseded" ? "supersededCount" : "retractedCount";
    presentation[field] = Math.max(0, presentation[field] - 1);
    return false;
  });
  presentation.labResultCount = Math.max(0, unit.labResultCount - unit.labRefs.filter(r => suppressedLabs.has(key(r))).length);

  const incomingSet = new Set(incoming);
  return { binding: { ...binding, parents: parents.filter((_, i) => incomingSet.has(supplied[i]!)) }, ...(witnesses.length ? { witnesses } : {}), presentation };
}

// Cache successful attestation only, scoped to the physical files that supplied it.
// A restore or an in-place modification changes the stamp. No resource text survives a read.
const verifiedVaults = new Map<string, Set<string>>();

function namedFileStamps(vaultRoot: string) {
  const files = new Map<string, Promise<string>>();
  async function stamp(relativePath: string) {
    const location = await resolveVaultPathOnDisk(vaultRoot, relativePath);
    const info = await stat(location.absolutePath, { bigint: true });
    return [info.dev, info.ino, info.ctimeNs, info.size].join("/");
  }
  return (relativePath: string) => {
    const existing = files.get(relativePath);
    if (existing) return existing;
    const pending = stamp(relativePath);
    files.set(relativePath, pending);
    return pending;
  };
}

async function verifyNamedWitness(witness: ClinicalWitness, verify: ReturnType<typeof attestedResources>,
  stamp: ReturnType<typeof namedFileStamps>, previous: ReadonlySet<string> | undefined, certified: Set<string>) {
  const parts = [witness.apple, witness.direct];
  if (witness.apple.sourceSystem !== "apple-health-fhir" || witness.direct.sourceSystem === "apple-health-fhir"
    || counterpart(witness.apple) !== counterpart(witness.direct)
    || parts.some(p => externalRefForFhir({ ...p, resourceType: p.type, resourceId: p.id }).system !== p.system)) return false;
  const stamps = await Promise.all(parts.flatMap(p => [p.manifestPath, p.rawRef]).map(stamp));
  const certificate = createHash("sha256").update(JSON.stringify([witness, stamps])).digest("base64");
  if (!previous?.has(certificate)) {
    const apple = await verify(witness.apple);
    if (!apple || apple !== await verify(witness.direct)) return false;
  }
  certified.add(certificate);
  return true;
}

/** The key is a physical Apple event id. A null target withholds an unverified or withdrawn fact. */
export async function readClinicalPresentationAliases(vaultRoot: string, signal?: AbortSignal) {
  const aliases = new Map<string, string | null>();
  const pairs: ClinicalWitness[] = [];
  for await (const witness of clinicalWitnesses(vaultRoot)) {
    signal?.throwIfAborted();
    pairs.push(witness);
  }
  if (!pairs.length) return aliases;
  const appleIds = await historicalClinicalParentIds(vaultRoot, pairs.map(w => ref(w.apple)));
  const heads = await findEventsByExternalRefs({ vaultRoot, refs: pairs.map(w => ({ ...ref(w.direct), facet: null })) });
  const verify = attestedResources(vaultRoot);
  const stamp = namedFileStamps(vaultRoot);
  const previous = verifiedVaults.get(vaultRoot);
  const certified = new Set<string>();
  for (const [index, witness] of pairs.entries()) {
    signal?.throwIfAborted();
    let target = null;
    try {
      if (await verifyNamedWitness(witness, verify, stamp, previous, certified)) target = heads[index]?.id ?? null;
    } catch {
      // Preserve suppression if an immutable proof file is missing on restore.
    }
    for (const id of appleIds[index]!) {
      aliases.set(id, aliases.has(id) && aliases.get(id) !== target ? null : target);
    }
  }
  // Retain a complete pass for each resident vault, replacing stale certificates on every read.
  verifiedVaults.delete(vaultRoot);
  if (verifiedVaults.size >= 4) verifiedVaults.delete(verifiedVaults.keys().next().value!);
  verifiedVaults.set(vaultRoot, certified);
  return aliases;
}

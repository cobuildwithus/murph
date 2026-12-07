import { normalizeIanaTimeZone, hasMemoryDisplayNameEvidence, resolveMemoryDemographics, resolveMemoryDisplayName } from "@murphai/contracts";
import { readLegacyProfileName, readMemoryDocument } from "@murphai/core";
import { toBrowserVaultLabResultRows } from "./browser-replica/lab-results.ts";
import { readBrowserVaultReplicaVault } from "./browser-replica/source.ts";
import { extractMetricPointsFromCanonicalEntities } from "./metrics/index.ts";
import { buildMedicalSummary } from "./medical-summary.ts";

export async function readMedicalSummaryIdentity(vaultRoot: string) {
  const memory = await readMemoryDocument(vaultRoot).catch(() => null);
  if (!memory) return { identity: { name: null, dob: null }, demographics: undefined };
  const profile = hasMemoryDisplayNameEvidence(memory)
    ? resolveMemoryDisplayName(memory)
    : await readLegacyProfileName(vaultRoot).catch(() => null);
  const name = profile?.displayName ?? null;
  const birth = await resolveMemoryDemographics(memory);
  // A validated, unambiguous birth year may still have come from a year alone.
  const record = memory.records.find(r => r.section === "Identity" && r.text.startsWith("Date of birth: "));
  const dob = birth.birthYear !== null && birth.birthYearPrecision === "exact" && record
    ? record.text.slice("Date of birth: ".length) : null;
  return { identity: { name, dob }, demographics: birth };
}

export async function readMedicalSummary(vaultRoot: string) {
  const [vault, { identity }] = await Promise.all([readBrowserVaultReplicaVault(vaultRoot), readMedicalSummaryIdentity(vaultRoot)]);
  const tests = vault.events.filter(e => e.kind === "test");
  const labs = toBrowserVaultLabResultRows({ entities: tests, points: extractMetricPointsFromCanonicalEntities(tests) });
  const zone = vault.metadata?.timezone;
  return buildMedicalSummary(vault.entities, labs, identity, normalizeIanaTimeZone(typeof zone === "string" ? zone : null) ?? "UTC");
}

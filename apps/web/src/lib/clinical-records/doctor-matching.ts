import type { ClinicalProviderDirectoryEntry } from "./provider-directory-artifact";
import { addressKey, buildingKey, withoutEntitySuffix } from "./provider-display";
import { normalizeDoctorText } from "./doctor-query";
import { CLINICAL_DOCTOR_MATCH_BASES } from "./client-contracts";

export const DOCTOR_MATCH_BASES = CLINICAL_DOCTOR_MATCH_BASES;
export type DoctorPortalCandidate = {
  providerDirectoryEntryId: string;
  matchBasis: typeof DOCTOR_MATCH_BASES[number];
  confidence: "high" | "medium";
};
export type DoctorPractice = { practiceName: string | null; street: readonly string[]; city: string | null; state: string | null; postalCode: string | null };
export type DoctorAffiliation = { name: string; state: string };

type Place = { id: string; city: string; state: string };
type NamedPlaces = { id: string; places: readonly Place[] };
function add<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const values = map.get(key);
  if (values) values.push(value); else map.set(key, [value]);
}
function streetKeys(place: Omit<DoctorPractice, "practiceName">, key: typeof addressKey = addressKey): string[] {
  if (!place.street.length || !place.state || (!place.postalCode && !place.city)) return [];
  const keys: string[] = [];
  if (place.postalCode) keys.push(key(place.street, null, place.state, place.postalCode));
  if (place.city) keys.push(key(place.street, place.city, place.state, null));
  return keys.filter(Boolean);
}
/** "Lark Family Care, P.C." and "Lark Family Care" name one practice. */
const practiceKey = (name: string | null | undefined) => normalizeDoctorText(withoutEntitySuffix(name ?? ""));

/** Index once for the national file, rather than scan every portal per clinician. */
export function createDoctorPortalMatcher(entries: readonly ClinicalProviderDirectoryEntry[]) {
  const addresses = new Map<string, Place[]>();
  const buildings = new Map<string, Place[]>();
  const names = new Map<string, NamedPlaces[]>();
  for (const entry of entries) {
    const places = entry.facilities.map(facility => ({ id: entry.id, city: normalizeDoctorText(facility.city), state: normalizeDoctorText(facility.state) }));
    const entryNames = new Set([entry.brandName, ...entry.aliases].map(practiceKey).filter(Boolean));
    const namedEntry = { id: entry.id, places: [...new Map(places.map(place => [`${place.city}|${place.state}`, place])).values()] };
    // Alias names share one location set. Do not multiply thousands of aliases by thousands of sites.
    for (const name of entryNames) add(names, name, namedEntry);
    for (const facility of entry.facilities) {
      const place = { id: entry.id, city: normalizeDoctorText(facility.city), state: normalizeDoctorText(facility.state) };
      for (const key of streetKeys({ ...facility, street: facility.street ?? [] })) add(addresses, key, place);
      for (const key of streetKeys({ ...facility, street: facility.street ?? [] }, buildingKey)) add(buildings, key, place);
      for (const name of new Set([facility.name, ...facility.aliases ?? []])) {
        const key = practiceKey(name);
        if (key && place.state && !entryNames.has(key)) add(names, key, { id: entry.id, places: [place] });
      }
    }
  }
  return (practice: DoctorPractice, affiliations: readonly DoctorAffiliation[] = []): DoctorPortalCandidate[] => {
    const candidates = new Map<string, DoctorPortalCandidate>();
    const keep = (id: string, matchBasis: DoctorPortalCandidate["matchBasis"], confidence: "high" | "medium") => {
      const prior = candidates.get(id);
      if (!prior || (prior.confidence === "medium" && confidence === "high")) {
        candidates.set(id, { providerDirectoryEntryId: id, matchBasis, confidence });
      }
    };
    for (const key of streetKeys(practice)) for (const match of addresses.get(key) ?? []) keep(match.id, "cms_address", "high");
    // Same building, suite left out on either side: the building has other tenants, so only the
    // practice name below can make this high.
    for (const key of streetKeys(practice, buildingKey)) for (const match of buildings.get(key) ?? []) keep(match.id, "cms_address", "medium");
    const state = normalizeDoctorText(practice.state), city = normalizeDoctorText(practice.city);
    for (const match of names.get(practiceKey(practice.practiceName)) ?? []) {
      if (state && match.places.some(place => place.state === state && (!city || place.city === city))) keep(match.id, "cms_org_name", city ? "high" : "medium");
    }
    for (const affiliation of affiliations.slice(0, 20)) {
      for (const match of names.get(practiceKey(affiliation.name)) ?? []) {
        if (match.places.some(place => place.state === normalizeDoctorText(affiliation.state))) keep(match.id, "cms_facility_affiliation", "medium");
      }
    }
    // Direct evidence before hospital privileges, so affiliation guesses only fill spare slots.
    const affiliated = (candidate: DoctorPortalCandidate) => Number(candidate.matchBasis === "cms_facility_affiliation");
    return [...candidates.values()].sort((a, b) => Number(b.confidence === "high") - Number(a.confidence === "high")
      || affiliated(a) - affiliated(b) || a.providerDirectoryEntryId.localeCompare(b.providerDirectoryEntryId)).slice(0, 8);
  };
}

export function readDoctorPortalCandidates(value: unknown): DoctorPortalCandidate[] {
  if (!Array.isArray(value) || value.length > 8) return [];
  return value.flatMap((candidate): DoctorPortalCandidate[] => {
    if (!candidate || typeof candidate !== "object") return [];
    const { providerDirectoryEntryId, matchBasis, confidence } = candidate;
    if (Object.keys(candidate).some(key => !["providerDirectoryEntryId", "matchBasis", "confidence"].includes(key))
      || typeof providerDirectoryEntryId !== "string" || !/^[a-z0-9-]{1,120}$/u.test(providerDirectoryEntryId)
      || !DOCTOR_MATCH_BASES.includes(matchBasis) || (confidence !== "high" && confidence !== "medium")) return [];
    return [{ providerDirectoryEntryId, matchBasis, confidence }];
  });
}

import {
  DETAILED_WORKOUT_TYPES,
  type DetailedWorkout,
  type StrengthSession,
  type ProjectedActivitySession,
} from "./activity-session-types.ts";
import { activityTextMatchesKind, addDaysToIsoDate, isStrictIsoDate, isStrictIsoDateTime } from "@murphai/contracts";
import { workoutProviderFamily } from "@murphai/health-metrics/wearable-provider-catalog";
import { resolveExperimentSessionStatus } from "../experiment-adherence.ts";
import type { CanonicalEntity } from "../canonical-entities.ts";
import type { VaultReadModel } from "../read-model.ts";
import {
  buildActivitySessionCandidate,
  dedupeActivitySessionCandidates,
  groupMetricCandidatesByDate,
  resolveActivitySessionCandidatePublicProvider,
} from "../wearables/candidates.ts";
import { readWearableExternalRef } from "../wearables/observation.ts";
import type { WearableDataset, WearableMetricCandidate } from "../wearables/types.ts";
import { isRunActivity } from "./runs.ts";

function detailedType(value: string | null | undefined) {
  const key = value?.trim().toLowerCase().replace(/[ -]+/g, "_");
  if (activityTextMatchesKind(value, "strength") || key === "weight_training" || key === "resistance_training")
    return "strength_training";
  if (key === "bike" || key === "biking") return "cycling";
  if (key === "swim") return "swimming";
  return DETAILED_WORKOUT_TYPES.find((type) => type === key);
}

function sessionType(activity: string | null | undefined): ProjectedActivitySession["type"] {
  const kind = activity
    ?.trim()
    .toLowerCase()
    .replace(/[\s_]+/gu, "-");
  if (isRunActivity(kind)) return "run";
  if (kind === "walk" || kind === "walking") return "walk";
  if (kind === "sauna" || kind === "dry-sauna") return "sauna";
  if (kind === "hiit" || kind === "high-intensity-interval-training") return "hiit";
  if (kind === "basketball") return "basketball";
  return "other";
}

// Murph's own record of the workout decides, so a member's type correction wins.
// The list is Murph's strength names plus the Strava and Apple names for the same thing.
const strengthTypes = new Set([
  "strength", "weights", "weightlifting", "weighttraining", "weight_training", "strength_training",
  "resistance_training", "traditional_strength_training", "functional_strength_training",
  "traditionalstrengthtraining", "functionalstrengthtraining",
]);
function isStrengthType(type: unknown) {
  return typeof type === "string" && strengthTypes.has(
    type.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^hkworkoutactivitytype_?/, ""));
}

function loggedIntervention(event: CanonicalEntity) {
  const { sessionStatus, interventionType, sessionLocalDate, source } = event.attributes;
  if (typeof interventionType !== "string") return null;
  const strength = isStrengthType(interventionType);
  // A member-logged lift with no status is completed, as the experiment reader treats it.
  const status = strength && source === "manual" ? resolveExperimentSessionStatus(sessionStatus) : sessionStatus;
  if (status !== "completed" || (strength && source === "derived")) return null;
  const type = strength ? interventionType : sessionType(interventionType);
  if (type === "other") return null; // Unclassified interventions can describe private treatment.
  const session = buildActivitySessionCandidate(event, "manual", null);
  return (
    session && {
      ...session,
      activityType: type,
      date: typeof sessionLocalDate === "string" ? sessionLocalDate : session.date,
    }
  );
}

function loggedSession(event: CanonicalEntity) {
  if (event.kind === "intervention_session") return loggedIntervention(event);
  if (event.kind !== "activity_session") return null;
  const ref = readWearableExternalRef(event.attributes.externalRef);
  if (ref?.system && ref.system.toLowerCase() !== "manual") return null;
  const workout = event.attributes.workout;
  if (
    workout &&
    typeof workout === "object" &&
    "sourceApp" in workout &&
    workout.sourceApp === "murph-live" &&
    !("endedAt" in workout && workout.endedAt)
  )
    return null;
  return buildActivitySessionCandidate(event, "manual", ref);
}

const zoneProviders: Record<string, NonNullable<ProjectedActivitySession["zones"]>["provider"]> = {
  whoop: "whoop",
  garmin: "garmin",
  garmin_connect: "garmin",
  apple_watch: "apple_watch",
  apple_health: "apple_health",
  apple_health_kit: "apple_health",
  apple_healthkit: "apple_health",
  fitbit: "fitbit",
  google_health: "google_health",
};

function workoutInterval(row: WearableMetricCandidate) {
  return { ...(row.sessionStartAt && isStrictIsoDateTime(row.sessionStartAt) && { start: row.sessionStartAt }), ...(row.sessionEndAt && isStrictIsoDateTime(row.sessionEndAt) && { end: row.sessionEndAt }) };
}

function sessionZones(row: WearableMetricCandidate): ProjectedActivitySession["zones"] {
  const zones = row.heartRateZones;
  if (!zones?.length || zones.length > 20) return;
  const source = resolveActivitySessionCandidatePublicProvider(row).toLowerCase().replaceAll("-", "_");
  if (!Object.hasOwn(zoneProviders, source)) return;
  const bins = [...zones].sort((a, b) => (a.zone ?? -1) - (b.zone ?? -1));
  const first = bins[0].zone;
  if (first === undefined || !Number.isInteger(first) || first < 0 || first > 20) return;
  if (bins.some((bin, i) => bin.zone !== first + i || !Number.isFinite(bin.durationMinutes) ||
    bin.durationMinutes < 0 || bin.durationMinutes > 1440)) return;
  return {
    provider: zoneProviders[source],
    first,
    minutes: bins.map(bin => bin.durationMinutes),
    ...(row.recordedAt && { reportedAt: row.recordedAt }),
  };
}

/** The composer counts sessions this month. Retain enough for a delayed publication at a month boundary. */
export function projectActivitySessions(
  vault: VaultReadModel, wearables: Pick<WearableDataset, "activitySessionCandidates">, today: string,
) {
  const from = addDaysToIsoDate(today, -62);
  const strengthFrom = addDaysToIsoDate(today, -183);
  const candidates = [...wearables.activitySessionCandidates];
  const loggedLifts: WearableMetricCandidate[] = []; // Strength interventions count for Age only.
  for (const event of vault.events) {
    if (event.kind !== "intervention_session" && event.date && event.date < strengthFrom) continue;
    const candidate = loggedSession(event);
    if (!candidate) continue;
    const lift = event.kind === "intervention_session" && isStrengthType(candidate.activityType);
    (lift ? loggedLifts : candidates).push(candidate);
  }
  const usable = (row: WearableMetricCandidate) =>
    isStrictIsoDate(row.date) &&
    row.date >= strengthFrom &&
    row.date <= today &&
    Number.isFinite(row.value) &&
    row.value > 0 &&
    row.value <= 1440;
  const recent = candidates.filter(usable);
  const detailedWorkouts: DetailedWorkout[] = [];
  const lifts = [...recent, ...loggedLifts.filter(usable)].filter(row => isStrengthType(row.activityType));
  const strengthSessions: StrengthSession[] = lifts.map(row => {
    const id = row.recordIds[0] ?? row.sessionStartAt;
    const provider = resolveActivitySessionCandidatePublicProvider(row);
    return { date: row.date, minutes: row.value, provider,
      ...(workoutProviderFamily(provider) && workoutInterval(row)), ...(id && { id }) };
  }).sort((a, b) => a.date.localeCompare(b.date));
  const activitySessions = [...groupMetricCandidatesByDate(recent.filter(row => row.date >= from))]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([date, rows]) => {
      // Use the winning original session. Mirrored aggregates can combine different devices' bins.
      const originals = new Map(rows.map(row => [row.candidateId,row]));
      return dedupeActivitySessionCandidates(rows).flatMap((row) => {
        const type = sessionType(row.activityType);
        const detail = type === "other" && detailedType(row.activityType);
        const source = originals.get(row.candidateId);
        const zones = source && sessionZones(source);
        const interval = source && zones ? { ...workoutInterval(source), id: source.candidateId } : {};
        const session = {date, minutes:row.value, ...interval, ...(zones && {zones})};
        if (detail) detailedWorkouts.push({ ...session, type: detail });
        return [{date,type,minutes:row.value,...(!detail && zones && {zones,...interval})}];
      });
    });
  return { activitySessions, detailedWorkouts, strengthSessions };
}

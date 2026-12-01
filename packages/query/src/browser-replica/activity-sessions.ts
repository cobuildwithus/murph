import {
  DETAILED_WORKOUT_TYPES,
  type DetailedWorkout,
  type StrengthSession,
  type ProjectedActivitySession,
} from "./activity-session-types.ts";
import { activityTextMatchesKind, addDaysToIsoDate, isStrengthSession, isStrictIsoDate } from "@murphai/contracts";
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

function loggedSession(event: CanonicalEntity) {
  if (event.kind === "intervention_session") {
    const { sessionStatus, interventionType, sessionLocalDate } = event.attributes;
    if (sessionStatus !== "completed" || typeof interventionType !== "string") return null;
    const type = isStrengthSession(interventionType) ? interventionType : sessionType(interventionType);
    if (type === "other") return null; // Unclassified interventions can describe private treatment.
    const session = buildActivitySessionCandidate(event, "manual", null);
    return (
      session && {
        ...session,
        activityType: type,
        receivedAt: session.receivedAt ?? session.recordedAt,
        date: typeof sessionLocalDate === "string" ? sessionLocalDate : session.date,
      }
    );
  }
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

const appleProviders = new Set(["apple", "apple_watch", "apple_health", "apple_health_kit", "apple_healthkit"]);
export function strengthType(row: WearableMetricCandidate) {
  if (row.activityType && isStrengthSession(row.activityType)) return row.activityType.trim().toLowerCase().replaceAll("-", "_");
  const sport = row.activityType?.trim().toLowerCase().replace(/[ -]+/g, "_");
  const provider = resolveActivitySessionCandidatePublicProvider(row).toLowerCase().replaceAll("-", "_");
  if (provider === "strava" && sport === "weighttraining") return "weight_training";
  const appleSport = sport?.replace(/^hkworkoutactivitytype\.?/, "");
  if (appleProviders.has(provider) && appleSport && /^(?:traditional|functional)(?:strengthtraining|_strength_training)$/.test(appleSport))
    return "strength_training";
  return null;
}

/** The composer counts sessions this month. Retain enough for a delayed publication at a month boundary. */
export function projectActivitySessions(vault: VaultReadModel, wearables: WearableDataset, today: string) {
  const from = addDaysToIsoDate(today, -62);
  const strengthFrom = addDaysToIsoDate(today, -183);
  const candidates = [...wearables.activitySessionCandidates];
  for (const event of vault.events) {
    if (event.kind !== "intervention_session" && event.date && event.date < strengthFrom) continue;
    const candidate = loggedSession(event);
    if (candidate) candidates.push(candidate);
  }
  const recent = candidates.filter(
    (row) =>
      isStrictIsoDate(row.date) &&
      row.date >= strengthFrom &&
      row.date <= today &&
      Number.isFinite(row.value) &&
      row.value > 0 &&
      row.value <= 1440,
  );
  const detailedWorkouts: DetailedWorkout[] = [];
  // Keep originals and their own release times. The historical scorer reconciles
  // the subset that was visible on the day being reconstructed.
  const strengthSessions: StrengthSession[] = recent.flatMap(row => {
    const type = strengthType(row);
    if (!type || row.receivedAt === null) return [];
    const id = row.recordIds[0] ?? row.sessionStartAt;
    return [{ date: row.date, type, minutes: row.value, provider: resolveActivitySessionCandidatePublicProvider(row),
      ...(id && { id }), ...(row.recordedAt && { reportedAt: row.recordedAt }),
      ...(row.receivedAt && { receivedAt: row.receivedAt }) }];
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
        const session = {date, minutes:row.value, ...(zones && {zones})};
        if (detail) detailedWorkouts.push({ ...session, type: detail });
        return [{date,type,minutes:row.value,...(!detail && zones && {zones})}];
      });
    });
  return { activitySessions, detailedWorkouts, strengthSessions };
}

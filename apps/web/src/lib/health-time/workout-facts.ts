import type { DailyAction } from "./types";
import { isStrengthSession } from "@murphai/contracts";
import { eligible, validSessionMinutes, type Observation } from "../health-you/engine/model";
import { knownSensors } from "../health-you/engine/observations";
import { sensorRecord } from "../health-you/engine/wear-days";
import { occurrenceId, type Candidate } from "./earning-week";
import { classes } from "./types";

function originalProvider(value: unknown) {
  if (typeof value !== "string") return null;
  const key = value.toLowerCase().replaceAll("-", "_");
  const name = key === "apple_watch" ? "apple" : key === "garmin_connect" ? "garmin" : key;
  return knownSensors.includes(name) ? name : null;
}

/** The short workout projection carries a provider only when it retained the original's zones.
 * Dated strength sessions carry their provider independently. A manual or relay source cannot attest to either. */
export function wearableWorkout(row: Observation, day: string, observedAt: string, revision: string, publishedDay: string): Candidate<DailyAction> | null {
  const provider = originalProvider(row.source ?? row.provider);
  if (!provider || (row.provider != null && originalProvider(row.provider) !== provider) || !sensorRecord(row)) return null;
  if (!eligible(row, publishedDay) || row.assessment || row.unfinished || typeof row.type !== "string" || !validSessionMinutes(row.minutes)) return null;
  const strength = isStrengthSession(row.type);
  const kind = strength ? "strength_session" : row.type === "run" ? "running" : row.type;
  if (!strength && classes.get(kind)?.rule !== "workout") return null;
  const id = occurrenceId(kind, day);
  return { observedAt, sourceId: [provider,id,row.id ?? row.minutes].join("/"), sourceKind: "vault", revision,
    action: { id, kind, day, received: day, proof: "device", provider, original: true, complete: !row.partial,
      identity_resolved: true, eligible_on_day: true, minutes: row.minutes, dose: strength ? 1 : row.minutes,
      assessment: row.assessment, strength_purpose: strength && row.strength_purpose !== false,
      deleted: row.deleted, partial: row.partial, off_body: row.off_body, pain_or_stop: row.pain_or_stop,
      bins: row.zone_min, edges: row.zone_lower_hrr, standard: row.whoop_standard_zones === true },
  };
}

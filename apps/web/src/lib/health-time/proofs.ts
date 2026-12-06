import { isWritableIsoDateTime } from "@murphai/contracts";
import { day, isObject, lookup, model, validSessionMinutes, contrast, distance, offset } from "../health-you/engine/model";
import { onset, onsetDeviation } from "../health-you/engine/daily";
import { onsetLog } from "../health-you/engine/observations";
import { bounded, catalog, type Action, type QualificationPin } from "./types";

const maxGap = 30;

function validSessionSeconds(value: unknown): value is number {
  return typeof value === "number" && validSessionMinutes(value / 60);
}

/** One [seconds, latitude, longitude, accuracy] fix, later than every fix before it. */
function validFix(fix: readonly number[], last: number | undefined) {
  if (!Array.isArray(fix) || fix.length !== 4) return false;
  const [stamp, lat, lon, accuracy] = fix;
  return bounded(stamp, 0, 1e11) && bounded(lat, -90, 90) && bounded(lon, -180, 180) &&
    bounded(accuracy, 0, 10000) && !(last !== undefined && stamp <= last);
}

/** Transient authenticated fixes in separate unpaused legs. Return only scalar evidence. */
export function routeSummary(kind: string, legs: readonly (readonly (readonly number[])[])[], elapsed: number, distanceM: number) {
  if (!lookup(catalog.recorder_kmh, kind) || !Array.isArray(legs) || !legs.length) return null;
  let active = 0, covered = 0, path = 0, peak = 0, gap = 0;
  let first: number | undefined, last: number | undefined;
  const radians = Math.PI / 180;
  for (const leg of legs) {
    if (!Array.isArray(leg) || leg.length < 2) return null;
    let previous: readonly number[] | undefined;
    for (const fix of leg) {
      if (!validFix(fix, last)) return null;
      const [stamp, lat, lon, accuracy] = fix;
      first ??= stamp;
      last = stamp;
      if (previous) {
        const [start, y, x, acc] = previous;
        const dt = stamp - start;
        active += dt;
        gap = Math.max(gap, dt);
        if (Math.max(accuracy, acc) <= 25) {
          const hav = Math.sin((lat - y) * radians / 2) ** 2 +
            Math.cos(y * radians) * Math.cos(lat * radians) * Math.sin((lon - x) * radians / 2) ** 2;
          const meters = 12742000 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, hav))));
          path += meters;
          covered += dt;
          peak = Math.max(peak, 3.6 * meters / dt);
        }
      }
      previous = fix;
    }
  }
  if (!validSessionSeconds(elapsed) || last === undefined || first === undefined ||
    Math.abs(last - first - elapsed) > 0.5) return null;
  return { elapsed_s: elapsed, active_s: active, covered_s: covered, path_m: path, distance_m: distanceM,
    max_gap_s: gap, peak_segment_kmh: peak, clean_segments: true, native_capture: true };
}

export function recorderMinutes(a: Action) {
  const r = a.route, bounds = lookup(catalog.recorder_kmh, a.kind);
  if (!bounds || !isObject(r) || a.provider !== "app_recorder" || a.original !== true ||
      r.native_capture !== true || r.clean_segments !== true) return null;
  const { active_s: active, elapsed_s: elapsed, path_m: path, distance_m: recorded } = r;
  if (!validSessionSeconds(elapsed) || !validSessionSeconds(active) || active > elapsed ||
    !bounded(r.covered_s, 0.95 * active, active) || !bounded(r.max_gap_s, 0, maxGap) ||
    !bounded(path, 100, 1e6) || !bounded(recorded, 100, 1e6) || Math.abs(path - recorded) > Math.max(25, 0.1 * recorded))
    return null;
  const speed = 3.6 * path / active;
  if (!bounded(speed, bounds[0], bounds[1]) || !bounded(r.peak_segment_kmh, speed, 2 * bounds[1]) ||
    !validSessionMinutes(a.dose) || Math.abs(a.dose * 60 - active) > 0.5) return null;
  return active / 60;
}

/** Paired known seconds exactly one day apart on a stable-offset epoch stream. */
export function sriPairs(states: readonly number[], epoch: number) {
  if (!Number.isInteger(epoch) || !bounded(epoch, 1, 60) || 86400 % epoch) return null;
  const lag = 86400 / epoch;
  if (!Array.isArray(states) || states.length !== 7 * lag) return null;
  for (const state of states) if (state !== -1 && state !== 0 && state !== 1) return null;
  let paired = 0, matching = 0;
  for (let i = lag; i < states.length; i++) {
    if (states[i] === -1 || states[i - lag] === -1) continue;
    paired += epoch;
    if (states[i] === states[i - lag]) matching += epoch;
  }
  return { paired_s: paired, matching_s: matching };
}

export function sriLogBenefit(index: number) {
  const field = model.catalog.sleep_regularity;
  return Math.max(0, -field.shrinkage * contrast(field, index)!);
}

function validSleepTimestamp(value: unknown) {
  // The onset protocol also accepts timestamps recorded at minute precision.
  return typeof value === "string" &&
    isWritableIsoDateTime(value.replace(/(T\d{2}:\d{2})(Z|[+-]\d{2}:\d{2})$/i, "$1:00$2"));
}

export function timingDose(m: QualificationPin, a: Action) {
  if (a.kind !== m.timing_owner || !m.sleep_provider || a.provider !== m.sleep_provider ||
    a.proof !== "device" || a.original !== true || a.week_sealed !== true || a.stream_verified !== true ||
    a.day !== offset(m.week, 6) || a.received <= a.day || a.dose !== 1) return null;
  return a.kind === "sri_week" ? sriDose(a) : onsetDose(m, a);
}

function sriDose(a: Action) {
  const { paired_s: paired, matching_s: same } = a;
  if (a.protocol !== "windred_24h" || a.stable_offset !== true ||
    !bounded(paired, 120 * 3600, 144 * 3600) || !Number.isInteger(paired) ||
    !bounded(same, 0, paired) || !Number.isInteger(same)) return null;
  return sriLogBenefit(200 * same / paired - 100);
}

function onsetDose(m: QualificationPin, a: Action) {
  if (m.shift_worker !== false || !Array.isArray(a.nights) || a.nights.length > 7) return null;
  const nights = new Map<string, number>();
  for (const night of a.nights) {
    if (!isObject(night) || night.main !== true || typeof night.wake !== "string" ||
      day(night.wake) !== night.wake || nights.has(night.wake) || !bounded(distance(night.wake, m.week), 0, 6)) return null;
    if (!validSleepTimestamp(night.start_at) || !validSleepTimestamp(night.end_at)) return null;
    const clock = onset({ ...night, date: night.wake });
    if (clock === null) return null;
    nights.set(night.wake, clock);
  }
  const sd = onsetDeviation([...nights].sort(([a], [b]) => a.localeCompare(b)).map(([date, value]) => ({ date, value })));
  return sd === null ? null : Math.max(0, -onsetLog(sd));
}

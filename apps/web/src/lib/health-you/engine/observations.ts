import { completeWear, durations, stepWear, type WearBySource, type WearDates } from "./wear-days";
import { comparableLabSpecimen, labDraw, latestReading, latestAcquisitions, labSamples, representativeDraw, resolvedSample, sameLabSample, type LabDraw as Candidate, type RowReading } from "./lab-draws";
import {
  between,
  interp,
  scale,
  catalog,
  dated,
  day,
  device,
  distance,
  effectiveAnswer,
  eligible,
  fields,
  hasKnownCardiovascularDisease,
  latestDayRows,
  logTable,
  model,
  native,
  number,
  offset,
  pick,
  released,
  rowDay,
  unique,
  YEAR,
  swappedNumber,
  type Contribution,
  type FactorSwap,
  type MemberEvidence,
  type Observation,
  type Rows,
  type Sex,
} from "./model";

import { releasedGroups, chooseSource, clamp, factor, onset, replay, visibleRevisions, type StreamDates } from "./daily";
import { pressurePairs } from "./feeds";

export function restrictions(p: Observation) {
  const cond = Array.isArray(p.conditions) ? p.conditions : [],
    meds = Array.isArray(p.meds) ? p.meds : [];
  const wheelchair = p.wheelchair || cond.includes("wheelchair_user");
  const restricted =
    wheelchair ||
    p.adapted_mobility ||
    p.exercise_restriction ||
    cond.includes("exercise_restriction") ||
    p.pem ||
    cond.includes("pem");
  const rate = p.rate_limiting_medication || meds.includes("beta_blocker") || meds.includes("rate_limiting");
  return {
    restricted,
    rate,
    wheelchair,
    pulse: rate || p.arrhythmia || cond.includes("arrhythmia"),
    body: p.edema || cond.includes("edema") || p.eating_disorder || cond.includes("eating_disorder"),
  };
}

const UNKNOWN_STEP_WEAR_REFERENCE = "recorded wrist steps, wear unknown";

export function hasUnknownStepWear(rows: Rows) {
  return rows.steps?.reference === UNKNOWN_STEP_WEAR_REFERENCE;
}

type Stream = "steps" | "step_proxy" | "sleep" | "pulse" | "hip_minutes" | "activity" | "onset_sd" | "hrv";
type AddSample = (key: Stream, value: number | null, min: number, max: number, stream?: string) => void;
function recordIntensity(r: Observation, source: string, add: AddSample) {
  const mod = number(r.moderate_min),
    vig = number(r.vigorous_min);
  if (r.intensity_kind === "apple_exercise" && source === "apple" && r.effort_confirmed === true) {
    if (between(mod, 0, 960)) add("activity", 7 * mod, 0, 6720);
  } else if (
    ["garmin_im", "fitbit_azm"].includes(String(r.intensity_kind)) &&
    r.equivalent_minutes === true &&
    r.effort_confirmed === true
  ) {
    if (between(mod, 0, 1920)) add("activity", 7 * mod, 0, 13440);
  } else if (between(mod, 0, 960) && between(vig, 0, 960 - mod)) {
    if (["research_hip", "validated_moderate_vigorous"].includes(String(r.intensity_kind)))
      add("hip_minutes", mod + 2 * vig, 0, 1920);
    else if (
      (r.intensity_kind == null || r.intensity_kind === "moderate_vigorous") &&
      r.equivalent_minutes !== true
    )
      add("activity", 7 * (mod + 2 * vig), 0, 13440);
  }
}
function recordDailyMetrics(
  r: Observation,
  source: string,
  limit: ReturnType<typeof restrictions>,
  add: AddSample,
  separate: ReturnType<typeof durations>,
  minutes: WearBySource,
  legacy: boolean,
) {
  if (!limit.pulse) {
    add("pulse", number(r.rhr), 30, 180);
    if (["overnight", "sleeping", "slow_wave_sleep"].includes(String(r.series_method)))
      add("hrv", number(r.rmssd), 3, 300);
  }
  if (limit.restricted) return;
  const wear = stepWear(r, separate, legacy),
    stream = wear.instrument ? source + "|" + r.device_id : source;
  const steps = number(r.steps),
    date = rowDay(r);
  if (completeWear(wear.row)) {
    add("steps", steps, 0, 65000, stream);
    const duration = number(wear.row.worn_min);
    if (steps !== null && duration !== null) {
      const days = minutes.get(stream) ?? (new Map() as WearDates);
      const old = days.get(date);
      days.set(
        date,
        old === null || (old && (old.minutes !== duration || old.mask !== wear.mask))
          ? null
          : { minutes: duration, mask: wear.mask, flag: wear.row.wear_complete },
      );
      minutes.set(stream, days);
    }
  } else if (
    wear.row.wear_complete == null &&
    wear.row.worn_min == null &&
    (r.projected ||
      (!legacy && ["apple", "garmin", "whoop", "fitbit", "oura"].includes(source.split("|")[0])))
  )
    add("step_proxy", steps, model.policy.minimum_step_proxy, 65000, stream);
  if (limit.rate || !completeWear(r)) return;
  recordIntensity(r, source, add);
}
// Separate hardware without allowing delimiters inside a measurement protocol to change its meaning.
export function physiologyStream(vendor: string, method: unknown, deviceId: unknown) {
  return [
    vendor.replaceAll("%", "%25").replaceAll("|", "%7C"),
    String(method || "").replaceAll("%", "%25").replaceAll("|", "%7C"),
    typeof deviceId === "string" ? deviceId : "",
  ].join("|");
}

function observedStreams(
  data: MemberEvidence,
  at: string,
  legacy = false,
  minutes: WearBySource = new Map(),
) {
  const separate = legacy ? new Map() : durations(data, at);
  const limit = restrictions(data.profile);
  const streams = new Map<Stream, Map<string, Map<string, Set<number>>>>();
  for (const group of ["daily", "sleep_sessions"] as const) {
    for (const r of visibleRevisions(data[group] ?? [], at, (r) => [
      r.source,
      r.series_method,
      r.key || r.metric || "",
      r.type || "",
      legacy ? "" : r.device_id || "",
    ])) {
      const vendor = typeof r.source === "string" ? r.source.trim().toLowerCase() : "";
      const source = r.series_method ? vendor + "|" + r.series_method : vendor,
        date = rowDay(r);
      if (
        !vendor ||
        model.feeds.excluded_providers.includes(vendor) ||
        model.feeds.excluded_methods.includes(String(r.series_method)) ||
        ["partial", "off_body", "unfinished", "nap", "is_nap"].some((k) => r[k])
      )
        continue;
      const physiologySource = legacy ? source : physiologyStream(vendor, r.series_method, r.device_id);
      function add(
        key: Stream,
        value: number | null,
        lo: number,
        hi: number,
        stream = ["pulse", "sleep", "hrv", "onset_sd"].includes(key) ? physiologySource : source,
      ) {
        if (!between(value, lo, hi)) return;
        const dates = streams.get(key) ?? new Map<string, Map<string, Set<number>>>();
        const sources = dates.get(date) ?? new Map<string, Set<number>>();
        const values = sources.get(String(stream)) ?? new Set<number>();
        values.add(value);
        sources.set(String(stream), values);
        dates.set(date, sources);
        streams.set(key, dates);
      }
      if (group === "sleep_sessions") {
        if (r.type == null || r.type === "main") {
          add("sleep", (number(r.asleep_min) ?? NaN) / 60, 3, 16);
          if (!data.profile.shift_worker) add("onset_sd", onset(r), 0, 24);
        }
        continue;
      }
      recordDailyMetrics(r, source, limit, add, separate, minutes, legacy);
    }
  }
  return streams;
}
export function recentSleepNights(data: MemberEvidence, at: string) {
  const dates = observedStreams(data, at).get("sleep");
  if (!dates) return 0;
  let last = "",
    source = "",
    count = 0;
  for (const date of [...dates.keys()].filter((date) => distance(at, date) < model.daily.window).sort()) {
    const next = chooseSource(dates.get(date)!, String(data.profile.preferred_source), source, true);
    if (!next) continue;
    count = source !== next || distance(date, last) > model.daily.fresh ? 1 : count + 1;
    last = date;
    source = next;
  }
  return last && distance(at, last) <= model.daily.fresh ? count : 0;
}

export const knownSensors = ["apple", "garmin", "whoop", "fitbit", "oura", "research_hip"];

export function sleepLog(hours: number, mult = 1) {
  const d = model.daily;
  const logs = d.sleep_hr.map(x => Math.log(x));
  return mult * d.sleep_quality * (interp(hours, d.sleep_hours, logs) - interp(d.sleep_center_hours, d.sleep_hours, logs));
}

export function onsetLog(deviation: number, mult = 1) {
  const d = model.daily;
  return mult * d.timing_quality * Math.log(d.onset_hr_hour) * (Math.min(3, deviation) - d.onset_ref_hours);
}

function wearableFactor(key: Stream, value: number, source: string, age: number, sex: Sex, legacy: boolean) {
  const d = model.daily,
    mult = model.policy.years_per_published_log_unit * scale(age);
  const [vendor, method] = source.split("|");
  if (key === "steps" || key === "step_proxy" || key === "hip_minutes") {
    const steps = key !== "hip_minutes";
    const rec = device(
      steps ? "steps" : key,
      steps && vendor !== "research_hip" ? value / d.watch_count_ratio : value,
      age,
      sex,
      legacy,
    );
    if (!rec) return null;
    if (key === "step_proxy") {
      rec.years = Math.min(0, rec.years);
      rec.reference = UNKNOWN_STEP_WEAR_REFERENCE;
    }
    if (!knownSensors.includes(vendor)) {
      rec.years *= d.unknown_watch_quality;
      rec.quality *= d.unknown_watch_quality;
    }
    if (steps) {
      rec.value = value;
      rec.target = d.step_plateau[Number(age >= d.step_age)] * d.watch_count_ratio;
      rec.target_source = "Upper research plateau mapped to wrist counts";
    }
    return rec;
  }
  if (key === "sleep")
    return factor(key, value, "h/night", 7.5, sleepLog(value, mult), d.sleep_quality);
  if (key === "onset_sd")
    return factor(
      key,
      value,
      "h SD",
      0.75,
      onsetLog(value, mult),
      d.timing_quality,
    );
  if (key === "hrv") return factor(key, value, "ms RMSSD", null, 0, 0, "C, overnight measurement only");
  if (key === "pulse" && ["sleeping", "overnight", "slow_wave_sleep"].includes(method)) {
    const ref = d.overnight_pulse_ref,
      q = d.overnight_pulse_quality;
    return factor(
      key,
      value,
      "bpm asleep",
      ref,
      mult * q * Math.log(d.overnight_pulse_hr10) * clamp((value - ref) / 10, -1, 3),
      q,
    );
  }
  return native(
    key,
    value,
    age,
    sex,
    key === "pulse" && !["seated", "daytime_resting"].includes(method)
      ? d.generic_pulse_quality
      : model.policy.protocol.wear_proxy_quality[key],
    legacy,
  );
}
/** One scoring date's wearable history and the rows it replays to. */
export interface WearReadings {
  scope: string;
  feeds: unknown[];
  minutes: WearBySource;
  streams: [Stream, StreamDates][];
  rows: Map<string, Contribution | null>;
}
function wearReadings(
  data: MemberEvidence,
  at: string,
  age: number,
  sex: Sex,
  legacy: boolean,
  kept?: { wear?: WearReadings },
): WearReadings {
  const scope = JSON.stringify([at, age, sex, legacy, data.profile]);
  const feeds = Object.values(data).filter(Array.isArray);
  const wear = kept?.wear;
  if (wear && wear.scope === scope && wear.feeds.length === feeds.length && wear.feeds.every((feed, i) => feed === feeds[i]))
    return wear;
  const minutes: WearBySource = new Map();
  const read = { scope, feeds, minutes, streams: [...observedStreams(data, at, legacy, minutes)], rows: new Map() };
  if (kept) kept.wear = read;
  return read;
}
/**
 * A one-factor comparison changes at most one stream. With `kept`, the other streams reuse the rows this
 * date already replayed, so the comparison does not walk the wearable history again.
 */
export function habits(
  data: MemberEvidence,
  at: string,
  age: number,
  sex: Sex,
  legacy = false,
  swap?: FactorSwap,
  kept?: { wear?: WearReadings },
) {
  const result: Rows = {};
  const read = wearReadings(data, at, age, sex, legacy, kept);
  for (const [key, dates] of read.streams) {
    const scored = key === "step_proxy" ? "steps" : key;
    const compared = swap?.key === scored;
    let r = compared ? undefined : read.rows.get(key);
    if (r === undefined) {
      r = replay(
        key,
        dates,
        at,
        (v, src) => wearableFactor(key, swappedNumber(swap, scored, v), src, age, sex, legacy),
        data.profile.preferred_source,
        !legacy,
        key === "steps" ? read.minutes : undefined,
      );
      if (!compared) read.rows.set(key, r);
    }
    // Later steps cap and center rows in place.
    if (r) result[key] = { ...r };
  }
  if (result.step_proxy) {
    result.steps ??= result.step_proxy;
    delete result.step_proxy;
  }
  if (result.hip_minutes || result.steps) delete result.activity;
  if (result.hip_minutes) delete result.steps;
  return result;
}

const labFields: Record<string, string[]> = model.labs;
function unit(x: unknown) {
  return String(x ?? "")
    .toLowerCase()
    .replace(/[µμ]/g, "u")
    .replaceAll(" ", "");
}
function validLabValue(key: string, v: number, profile: Observation) {
  if (key === "crp") return v <= model.policy.protocol.crp_max;
  if (["hdl", "total_cholesterol"].includes(key))
    return v > 0 && v < model.policy.protocol.max_component_lipid;
  if (["ldl", "lpa"].includes(key)) return v <= model.policy.protocol.max_lipid;
  return !(key === "a1c" && profile.unreliable_a1c);
}
function labMeasurement(row: Observation, key: string, expected: string): number | null {
  const value = number(row.value);
  const reported = unit(row.unit);
  if (!comparableLabSpecimen(key, row.specimen)) return null;
  if (key !== "wbc") return reported === unit(expected) ? value : null;
  if (["cells/ul", "{cells}/ul", "/ul"].includes(reported)) return value === null ? null : value / 1_000;
  if (reported === unit(expected) || ["10^3/ul", "10*3/ul", "k/ul", "10^9/l", "10*9/l"].includes(reported))
    return value;
  return null;
}
function labCandidate(r: Observation, key: string, expected: string, data: MemberEvidence, at: string) {
  const v = labMeasurement(r, key, expected);
  const f = fields[key];
  const valid =
    eligible(r, at) &&
    !r.comparator &&
    ["final", "corrected", "amended"].includes(String(r.status ?? "final")) &&
    between(v, f?.min ?? 0, f?.max ?? 799.999) &&
    validLabValue(key, v, data.profile);
  return labDraw(r, valid ? v : null);
}
function lipidPairs(components: (Candidate & { marker: string })[], labs: Map<string, Candidate[]>) {
  for (const draw of labSamples(components)) {
    if (draw.some((row) => row.marker === "non_hdl")) continue;
    const component = (marker: string) => representativeDraw(resolvedSample(draw.filter((row) => row.marker === marker)));
    const hdl = component("hdl"), tc = component("total_cholesterol");
    if (!hdl || hdl.value === null || !tc || tc.value === null) continue;
    if (!sameLabSample(hdl, tc)) continue;
    const value = tc.value - hdl.value;
    if (!between(value, fields.non_hdl.min, fields.non_hdl.max)) continue;
    const instant = hdl.instant || tc.instant;
    const date = hdl.date > tc.date ? hdl.date : tc.date;
    const candidate = {
      ...hdl,
      date,
      instant,
      collected: instant,
      aliasInstant: (hdl.date === date && hdl.aliasInstant) || (tc.date === date && tc.aliasInstant) || "",
      reported: "",
      revision: -1,
      value,
      // No record holds this value, and the HDL result's verdict is not a verdict on it.
      flag: null,
      workedOut: true,
    };
    labs.set("non_hdl", [...(labs.get("non_hdl") ?? []), candidate]);
  }
}
/** Each lab row's newest valid draw: its value, and what its copies say to the rule for a flagged result. */
export function labReadings(data: MemberEvidence, at: string) {
  const labs = new Map<string, Candidate[]>(),
    components: (Candidate & { marker: string })[] = [];
  for (const r of data.labs ?? []) {
    const marker = String(r.marker),
      date = rowDay(r),
      age = distance(at, date);
    if (!date || age < 0 || age > (marker === "lpa" ? 36500 : 365) || !released(r, at)) continue;
    if (!Object.hasOwn(labFields, marker) && !["hdl", "total_cholesterol", "ldl", "lpa"].includes(marker))
      continue;
    const [key, expected] = labFields[marker] ?? [marker, "mg/dL"];
    const candidate = labCandidate(r, key, expected, data, at);
    const rows = labs.get(key) ?? [];
    rows.push(candidate);
    labs.set(key, rows);
    if (candidate.sample && ["hdl", "total_cholesterol", "non_hdl"].includes(key))
      components.push({ ...candidate, marker: key });
  }
  lipidPairs(components, labs);
  const values: Record<string, number | null> = {},
    readings: Record<string, RowReading> = {};
  for (const [key, rows] of labs) {
    const { draw, reading } = latestReading(rows);
    values[key] = draw?.value ?? null;
    // The published LDL row is `ldl_c`. The row named `ldl` reads the lipid bridge's own acquisition.
    if (reading) readings[key === "ldl" ? "ldl_c" : key] = reading;
  }
  return { values, readings };
}
export function labValues(data: MemberEvidence, at: string) {
  return labReadings(data, at).values;
}
/** Freeze the selected specimen's reference at its first eligible disclosure, including after correction. */
export function rdwDisclosure(data: MemberEvidence, at: string) {
  const candidates = (data.labs ?? []).flatMap((row) => {
    const field = labFields[String(row.marker)];
    if (field?.[0] !== "rdw" || !between(distance(at, rowDay(row)), 0, 365) || !released(row, at)) return [];
    return [
      {
        ...labCandidate(row, "rdw", field[1], data, at),
        release: [rowDay(row), day(row.reported_at), day(row.received_at)].sort().at(-1)!,
      },
    ];
  });
  const samples = labSamples(candidates);
  const winners = new Set(latestAcquisitions(samples.flatMap(resolvedSample)));
  if (!winners.size) return null;
  return samples
    .filter((sample) => sample.some((row) => winners.has(row)))
    .flat()
    .filter((row) => row.value !== null)
    .map((r) => r.release)
    .sort()[0];
}
function bpReading(r: Observation) {
  const source =
    r.setting === "office" || r.setting === "clinic" ? "clinic" : r.setting === "home" ? "home" : r.source;
  const s = number(r.systolic ?? r.sbp),
    d = number(r.diastolic ?? r.dbp),
    date = rowDay(r);
  const time = String(r.measured_at ?? r.datetime ?? r.time ?? "");
  const hm = /T(\d{2}):(\d{2})/.exec(time);
  if (
    !hm ||
    day(time) !== date ||
    Number(hm[1]) > 23 ||
    Number(hm[2]) > 59 ||
    !between(s, 60, 280) ||
    d === null ||
    d < 35 ||
    d >= s ||
    !(source === "clinic" || (source === "home" && r.validated === true))
  )
    return null;
  return { source, s, d, date, minute: Number(hm[1]) * 60 + Number(hm[2]) };
}
export function bpValue(data: MemberEvidence, at: string, submitted?: Observation) {
  const policy = model.policy.protocol;
  const target = submitted && bpReading(submitted);
  type Reading = NonNullable<ReturnType<typeof bpReading>>;
  const groups = new Map<string, Map<string, Map<number, Reading>>>();
  const candidates: Observation[] = [...(data.bp ?? []), ...pressurePairs(data, at)];
  const raw = candidates.filter(
    (r) =>
      between(distance(at, rowDay(r)), 0, policy.bp_days) &&
      Number.isInteger(r.revision ?? 0) &&
      Number(r.revision ?? 0) >= 0,
  );
  const sameMinute = (r: Observation) => [
    r.setting === "office" || r.setting === "clinic" ? "clinic" : (r.setting ?? r.source),
    String(r.measured_at ?? r.datetime ?? r.time ?? "").slice(0, 16),
    r.setting === "home" ? r.validated : null,
  ];
  for (const revisions of releasedGroups(raw, at, sameMinute)) {
    const readings = revisions.map((r) =>
      eligible(r, at) && !r.partial && ["final", "amended", "corrected"].includes(String(r.status ?? "final"))
        ? bpReading(r)
        : null,
    );
    const reading = readings[0];
    if (!reading || readings.some((r) => r?.s !== reading.s || r?.d !== reading.d)) continue;
    const { source, date, minute } = reading;
    const days = groups.get(source) ?? new Map<string, Map<number, Reading>>();
    const times = days.get(date) ?? new Map<number, Reading>();
    times.set(minute, reading);
    days.set(date, times);
    groups.set(source, days);
  }
  const options = [];
  for (const [source, dates] of groups) {
    const complete = [];
    for (const [date, times] of [...dates].sort()) {
      const minutes = [...times.keys()].sort((a, b) => a - b);
      const pairs = minutes.slice(1).flatMap((end, i) => {
        const start = minutes[i];
        if (!between(end - start, policy.bp_min_pair_gap, policy.bp_max_pair_gap)) return [];
        const a = times.get(start)!,
          b = times.get(end)!;
        return [{ start, end, value: (a.s + b.s) / 2 }];
      });
      if (
        !pairs.length ||
        (source === "home" && pairs.at(-1)!.start - pairs[0].start < policy.bp_session_gap)
      )
        continue;
      // Adjacent pairs can share a reading. Count that acquisition once in the display.
      const qualified = new Set(pairs.flatMap(({ start, end }) => [start, end]));
      const readings = [...qualified].map((minute) => times.get(minute)!);
      complete.push({
        date,
        lower: readings.reduce((sum, r) => sum + r.d, 0) / readings.length,
        value: readings.reduce((sum, r) => sum + r.s, 0) / readings.length,
        legacyValue: pairs.reduce((sum, pair) => sum + pair.value, 0) / pairs.length,
        includesSubmitted: target?.source === source && target.date === date && qualified.has(target.minute),
      });
    }
    if (complete.length >= (source === "clinic" ? policy.clinic_days : policy.home_days)) {
      const last = complete.slice(-policy.bp_last_days);
      options.push({
        lower: Math.max(...last.map((r) => r.lower)),
        date: last.at(-1)!.date,
        source,
        includesSubmitted: last.some((day) => day.includesSubmitted),
        value: last.reduce((sum, day) => sum + day.value, 0) / last.length,
        legacyValue: last.reduce((sum, day) => sum + day.legacyValue, 0) / last.length,
      });
    }
  }
  return options.sort((a, b) => a.date.localeCompare(b.date) || a.source.localeCompare(b.source)).at(-1);
}
type AddClinical = (key: string, value: unknown, quality?: number) => void;
function latestDirectBody(rows: Observation[], key: "waist" | "bmi", legacy: boolean) {
  const field = key === "waist" ? "waist_cm" : "bmi";
  if (legacy) return pick(rows, field);
  const { min, max } = fields[key];
  let last = "";
  for (const row of rows) {
    const date = rowDay(row);
    if (date > last && between(number(row[field]), min, max)) last = date;
  }
  // Include every reading from that day so conflicting measurements still withhold the factor.
  return pick(rows.filter((r) => rowDay(r) === last), field);
}

function bodyFactors(data: MemberEvidence, at: string, add: AddClinical, legacy: boolean) {
  const limit = restrictions(data.profile);
  const body = dated(data, "body", at, 730);
  if (!limit.body) {
    const current = body.filter((r) => distance(at, rowDay(r)) <= 180);
    add("waist", latestDirectBody(current, "waist", legacy));
    if (!limit.wheelchair && !data.profile.unreliable_stature) {
      const bmis = current.flatMap((r) => {
        const heights = body.filter((h) => rowDay(h) <= rowDay(r) && between(number(h.height_cm), 100, 230));
        const h = number(pick(heights, "height_cm") ?? data.profile.height_cm),
          w = number(r.weight_kg);
        const bmi = between(h, 100, 230) && w !== null ? w / (h / 100) ** 2 : null;
        return between(bmi, 12, 95) ? [{ date: rowDay(r), bmi }] : [];
      });
      add("bmi", pick(bmis, "bmi") ?? latestDirectBody(current, "bmi", legacy));
    }
  }
}
function earliestPossibleBirth(profile: Observation, at: string, age: number) {
  const birth = day(profile.birth_date);
  if (birth) return profile.approximate_birth_date ? birth.slice(0, 4) + "-01-01" : birth;
  // An integer age permits a full year of possible birthdays.
  return offset(at, -Math.ceil((age + 1) * YEAR) - 1);
}

/** The latest possible day gives the shortest supported cessation duration. */
export function quitPeriod(answer: unknown, reported?: string) {
  const year = String(answer);
  if (/^[0-9]{4}$/.test(year)) {
    if (!reported || year === "0000" || year > reported.slice(0, 4)) return null;
    return { earliest: year + "-01-01", latest: year === reported.slice(0, 4) ? reported : year + "-12-31" };
  }
  const date = day(answer);
  return date ? { earliest: date, latest: date } : null;
}

function confirmedQuit(ci: Observation[], history: Observation[], earliestBirth: string) {
  const answers = ci.filter(r => typeof r.quit_date === "string" || typeof r.quit_date === "number");
  const reported = answers.reduce((latest, r) => rowDay(r) > latest ? rowDay(r) : latest, "");
  const period = quitPeriod(pick(answers, "quit_date"), reported);
  if (!period || period.latest < earliestBirth || period.latest > reported) return "";
  const interrupted = history.some((r) =>
    (r.smoking === "current" || r.smoking === "never") && rowDay(r) > period.earliest && effectiveAnswer(r, rowDay(r)),
  );
  return interrupted ? "" : period.latest;
}

function smokingFactor(
  ci: Observation[],
  history: Observation[],
  earliestBirth: string,
  at: string,
  add: AddClinical,
  result: Rows,
  swap?: FactorSwap,
) {
  const observed = pick(
    ci.filter((r) => ["never", "former", "current"].includes(String(r.smoking))),
    "smoking",
  );
  const quitToday = observed === "current" && swap?.key === "smoking" && swap.value === model.policy.protocol.smoking_codes.former;
  const smoking = quitToday ? "former" : observed;
  add("smoking", smoking === "never" ? 0 : smoking === "former" ? 0.4 : smoking === "current" ? 1 : null);
  if (smoking === "former") {
    const quit = quitToday ? at : confirmedQuit(ci, history, earliestBirth);
    if (quit) {
      const f = catalog.smoking,
        log = logTable(f, distance(at, quit) / YEAR);
      if (log !== null) {
        add("smoking", log / Math.log(f.curve.current!));
        if (result.smoking) {
          result.smoking.quit = quit;
          result.smoking.source = "joint smoking fit with published cessation trajectory";
        }
      }
    }
  }
}
function habitualFactors(
  ci: Observation[],
  recent: Observation[],
  at: string,
  age: number,
  sex: Sex,
  add: AddClinical,
  result: Rows,
  swap?: FactorSwap,
) {
  for (const k of ["fibre", "alcohol"] as const) {
    const field = k === "fibre" ? "habitual_fibre_g_day" : "alcohol_g_day";
    const current = number(pick(recent, field));
    if (current === null) continue;
    add(k, current);
    const dates = new Map<string, number[]>();
    for (const r of ci) {
      const v = number(r[field]);
      if (v === null || !native(k, v, age, sex)) continue;
      const release = [rowDay(r), day(r.received_at), day(r.reported_at)].sort().at(-1)!;
      dates.set(release, [...(dates.get(release) ?? []), v]);
    }
    let state = 0,
      target = 0,
      last = "",
      start = "";
    const tau = model.policy.habitual_check_tau_days[k];
    for (const d of [...dates.keys()].sort()) {
      const v = unique(dates.get(d)!);
      if (v === null) {
        last = "";
        continue;
      }
      const rec = native(k, swappedNumber(swap, k, v), age, sex)!;
      if (!last || distance(d, last) > model.policy.protocol.check_valid_days) {
        state = rec.years;
        start = d;
      } else state = target + (state - target) * Math.exp(-distance(d, last) / tau);
      target = rec.years;
      last = d;
    }
    if (last && result[k])
      Object.assign(result[k], {
        series: start,
        years: target + (state - target) * Math.exp(-distance(at, last) / tau),
      });
  }
}
function adjustDiastolic(result: Rows, bp: ReturnType<typeof bpValue>, age: number, data: MemberEvidence) {
  if (
    bp &&
    result.sbp &&
    age >= 45 &&
    bp.value >= 120 &&
    bp.lower < 60 &&
    result.disease?.value !== 1 &&
    !hasKnownCardiovascularDisease(data.profile)
  ) {
    const weight = 0.12 * Math.min(1, (60 - bp.lower) / 5);
    result.sbp.years +=
      result.sbp.quality * weight * Math.log(1.48) * scale(age) * model.policy.years_per_published_log_unit;
    result.sbp.diastolic_comparison = "Repeated lower readings below 60 mmHg";
    result.sbp.diastolic_source = "https://doi.org/10.1016/j.amjcard.2017.07.094";
  }
}

function coreDisease(history: Observation[], current: Observation[]) {
  const answers = latestDayRows(current.filter(r => "serious_disease" in r));
  if (!answers.length || answers.some(r => r.serious_disease !== null))
    return unique(answers.map(r => r.serious_disease));

  // An explicit unknown keeps the last known boolean for the core only. Retain
  // the reporting instant so corrections earlier on the same day stay ordered.
  let prior = latestDayRows(history.filter(r => typeof r.serious_disease === "boolean"));
  if (prior.every(r => typeof r.answerInstant === "number")) {
    const lastInstant = prior.reduce((n, r) => Math.max(n, Number(r.answerInstant)), -Infinity);
    prior = prior.filter(r => r.answerInstant === lastInstant);
  }
  return unique(prior.map(r => r.serious_disease));
}

export function clinical(data: MemberEvidence, at: string, age: number, sex: Sex, legacy = false, swap?: FactorSwap) {
  const history = dated(data, "checkins", at, model.policy.protocol.checkin_days).map((r) =>
    typeof r.topic === "string" ? { ...r, [r.topic]: r.answer } : r,
  );
  const ci = history.filter((r) => effectiveAnswer(r, at));
  const recent = ci.filter((r) => distance(at, rowDay(r)) <= model.policy.protocol.check_valid_days);
  const result: Rows = {},
    { values: labs, readings } = labReadings(data, at),
    limit = restrictions(data.profile);
  function add(k: string, x: unknown, q = 1) {
    const v = number(x);
    if (v === null) return;
    const observed = native(k, v, age, sex, q, legacy);
    if (!observed) return;
    const value = k === "smoking" ? v : swappedNumber(swap, k, v);
    const row = value === v ? observed : native(k, value, age, sex, q, legacy);
    if (row) result[k] = row;
  }
  for (const [k, v] of Object.entries(labs)) add(k, v);
  bodyFactors(data, at, add, legacy);
  const bp = bpValue(data, at);
  if (bp) bp.value = swappedNumber(swap, "sbp", bp.value);
  if (bp) add("sbp", legacy ? bp.legacyValue : bp.value, bp.source === "home" ? model.policy.protocol.home_quality : 1);
  smokingFactor(ci, history, earliestPossibleBirth(data.profile, at, age), at, add, result, swap);
  const disease = coreDisease(history, ci);
  if (typeof disease === "boolean") add("disease", Number(disease));
  for (const [k, field] of Object.entries({
    diabetes: "diabetes",
    health: "health",
    phq9: "phq9",
    activity: "leisure_moderate_equivalent_min_week",
  })) {
    const v =
      pick(recent, field) ??
      (k === "diabetes" && typeof pick(ci, field) === "boolean" ? pick(ci, field) : null);
    add(k, typeof v === "boolean" && k === "diabetes" ? Number(v) : v);
  }
  for (const [k, field] of Object.entries({
    fev1: "clinical_fev1_l",
    gait: "timed_20ft_gait_mps",
    knee: "isokinetic_knee_newtons",
    vo2: "nhanes_submax_vo2_mlkgmin",
  }))
    if (k === "fev1" || !limit.restricted)
      add(
        k,
        pick(
          recent.filter((r) => r.method_verified === true),
          field,
        ),
      );
  habitualFactors(ci, recent, at, age, sex, add, result, swap);
  if (!legacy) adjustDiastolic(result, bp, age, data);
  return { result, ci, labs, readings };
}

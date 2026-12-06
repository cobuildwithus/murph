import { toLocalDayKey } from "@murphai/contracts";
import { distance, isObject, lookup, model } from "../health-you/engine/model";
import { actionZones, qualify, summaryMinutes, type Rejection } from "./qualification";
import { recorderMinutes } from "./proofs";
import { bounded, catalog, type Action, type Fact, type PacedPin, type Plan, type WorkoutMethod } from "./types";

export const ambulatory = (kind: unknown) => kind === "running" || kind === "walking" || kind === "hiking";
export const wearables = ["apple", "garmin", "whoop", "oura", "fitbit", "polar"];
const maxSpeed = catalog.recorder_kmh.running[1] / 3.6;
type Measure = { method: WorkoutMethod; mod: number; vig: number; covered: number };
type Span = [number, number];
export function combined(pin: PacedPin) {
  return pin.lane === "steps_zones" && pin.zones_ok && Boolean(pin.workout_providers?.length) &&
    Boolean(pin.step_provider && pin.step_provider !== "research_hip");
}

function boundaries(provider: unknown, z: Record<string, unknown>) {
  const { layout, basis } = z;
  if (basis !== "hrr" && basis !== "hrmax") return null;
  if (layout === "junction" && basis === "hrmax") {
    const edges = [0,.5,.6,.7,.8,.9];
    return !("lower" in z) || JSON.stringify(z.lower) === JSON.stringify(edges) ? edges : null;
  }
  if (layout !== provider || typeof layout !== "string" || !wearables.includes(layout)) return null;
  return providerEdges(layout,z);
}

function providerEdges(layout: string, z: Record<string, unknown>) {
  const basis = z.basis;
  const catchAll = ["apple","whoop"].includes(layout);
  if (catchAll && basis !== "hrr" || layout === "oura") return null;
  const lower = layout === "whoop" && z.lower == null && z.standard === true ? model.projection.whoop_default_hrr : z.lower;
  const count = layout === "whoop" ? 6 : layout === "fitbit" ? 4 : 5;
  if (!Array.isArray(lower) || lower.length !== count || catchAll && lower[0] !== 0) return null;
  return lower.every((e,i) => bounded(e,0,1) && e < 1 && (!i || e > lower[i-1])) ? lower : null;
}

function measured(a: Action): Measure | null {
  if (a.original !== true || a.proof !== "device") return null;
  const limit = a.moving_s == null ? a.dose : bounded(a.moving_s,0,a.dose*60) ? a.moving_s / 60 : -1;
  const pair = actionZones(a);
  if (pair && Array.isArray(a.bins)) {
    const covered = a.bins.reduce((s,n) => s + n,0);
    if (covered <= limit + 1e-6) return { method: "hrr", mod: pair.mod, vig: pair.vig, covered };
  }
  const z = a.zone_evidence;
  if (!isObject(z) || z.verified !== true) return null;
  const edges = boundaries(a.provider,z), bins = z.seconds;
  if (!edges || !Array.isArray(bins) || bins.length !== edges.length || !bins.every(n => bounded(n,0,28800))) return null;
  const covered = bins.reduce((s,n) => s+n,0)/60;
  if (!covered || covered > limit + 1e-6) return null;
  const reserve = z.basis === "hrr";
  let mod = 0, vig = 0;
  edges.forEach((edge,i) => {
    if (edge >= (reserve ? .6 : .77)) vig += bins[i];
    else if (edge >= (reserve ? .4 : .64)) mod += bins[i];
  });
  return { method: reserve ? "hrr" : "hrmax", mod: mod/60, vig: vig/60, covered };
}

export function absoluteRun(a: Plan): Measure | null {
  if (a.kind !== "running") return null;
  const route = a.proof === "recorder" && isObject(a.route) ? a.route : null;
  const moving = route ? route.active_s : a.moving_s, meters = route ? route.path_m : a.distance_m;
  if (!bounded(moving,1,a.dose*60+1e-6)) return null;
  const segments = a.segments ?? [[moving, meters]];
  if (!Array.isArray(segments) || !segments.length) return null;
  let seconds = 0, length = 0, mod = 0, vig = 0;
  for (const part of segments) {
    if (!Array.isArray(part) || part.length !== 2) return null;
    const [s,m] = part;
    if (!bounded(s,0,moving) || !s || !bounded(m,0,maxSpeed*s)) return null;
    seconds += s;
    length += m;
    if (m >= 4*.44704*s) vig += s;
    else if (m >= 2.6*.44704*s) mod += s;
  }
  if (!consistentDistance(meters, moving, seconds, length)) return null;
  return { method: "absolute", mod: mod/60, vig: vig/60, covered: seconds/60 };
}

function consistentDistance(meters: unknown, moving: number, seconds: number, length: number) {
  if (seconds > moving+1e-6) return false;
  if (meters != null && (!bounded(meters,0,maxSpeed*moving) || length > meters+1e-6 ||
    Math.abs(seconds-moving) < 1e-6 && Math.abs(meters-length) > 1e-6)) return false;
  return true;
}

function elapsed(a: Action): number | Rejection {
  if (a.proof === "recorder" && isObject(a.route)) return recorderMinutes(a) === null ? "route_proof" : Number(a.route.elapsed_s);
  if (a.proof === "recorder_summary") return summaryMinutes(a) === null ? "route_proof" : Number(a.elapsed_s);
  if (a.proof !== "device" || !wearables.includes(String(a.provider)) ||
    !(a.original === true || a.original == null && a.recorded === true)) return "workout_proof";
  return bounded(a.dose,1,480) ? 60*a.dose : "unresolved_interval";
}

function effort(pin: PacedPin, a: Action) {
  if (a.proof === "recorder_summary" || a.zones_allowed_on_day === false || !pin.zones_ok || !pin.workout_providers?.includes(String(a.provider))) return null;
  if (pin.lane === "zones") return measured(a);
  return combined(pin) ? measured(a) ?? absoluteRun(a) : null;
}

function eligibleCopy(pin: PacedPin, a: Action): Rejection | null {
  if (a.identity_resolved !== true) return "unresolved_identity";
  if (!pin.eligible || !pin.movement_ok || a.eligible_on_day !== true) return "profile";
  if (a.complete !== true || a.deleted || a.partial || a.off_body || a.pain_or_stop) return "incomplete";
  return null;
}

function copyInterval(pin: PacedPin,a: Action): Rejection | Span {
  const duration = elapsed(a);
  if (typeof duration === "string") return duration;
  const { start_s: s, end_s: e } = a;
  if (!bounded(s,0,1e11) || !bounded(e,s+1,1e11) || !Number.isInteger(s) || !Number.isInteger(e) ||
    Math.abs(e-s-duration) > 1 || toLocalDayKey(s*1000,pin.zone!) !== a.day) return "unresolved_interval";
  if (!bounded(distance(a.day,pin.week),0,6) || !bounded(distance(a.received,a.day),0,2)) return "outside_window";
  return [s,e];
}

function candidate(pin: PacedPin, a: Action): { fact: Fact; covered: number; kind: string } | Rejection {
  const ride = a.kind === "cycling" && a.proof === "recorder_summary";
  if (!ride && !ambulatory(a.kind)) return "unresolved_identity";
  const rejected = eligibleCopy(pin,a);
  if (rejected) return rejected;
  const interval = copyInterval(pin,a);
  if (typeof interval === "string") return interval;
  if (ride) {
    const dose = qualify({ ...pin, version: "time-2" }, a);
    if (typeof dose === "string") return dose;
    return { kind: a.kind, covered: 0, fact: { ...dose, day: a.day, id: a.id, interval, copy_id: a.id,
      provider: "app_recorder", method: "session" } };
  }
  const measure = effort(pin,a) ?? { method: "recorded" as const, mod: 0, vig: 0, covered: 0 };
  const { mod, vig } = measure;
  const session = pin.lane === "sessions" && a.original === true;
  const full = pin.lane === "zones";
  const dose = session ? lookup(model.daily.workout_proxy, a.kind)! * a.dose : full || vig ? mod+2*vig : 0;
  return { kind: a.kind, covered: measure.covered, fact: { slot: session ? "aerobic" : "zone", day: a.day, id: a.id,
    interval, copy_id: a.id, provider: String(a.provider), dose, overlap: !full && vig ? mod+vig : 0,
    method: session ? "session" : measure.method, mv: [mod,vig], ...(a.kind === "running" && { run: true }) } };
}

export function sameOccurrence(a: Span, b: Span) {
  return 5*(Math.min(a[1],b[1])-Math.max(a[0],b[0])) >= 4*Math.max(a[1]-a[0],b[1]-b[0]);
}
const rank: Record<WorkoutMethod,number> = { hrr: 0, hrmax: 1, absolute: 2, session: 3, recorded: 4 };
const compareId = (a: string,b: string) => a < b ? -1 : a > b ? 1 : 0;

export function selectWorkout(pin: PacedPin, action: Action): Fact | Rejection {
  const copies = action.op === "workout" ? action.copies : [action];
  if (!Array.isArray(copies) || !copies.length) return "workout_proof";
  const accepted: Exclude<ReturnType<typeof candidate>,string>[] = [];
  let reason: Rejection = "workout_proof";
  for (const a of copies) {
    if (!a || typeof a.id !== "string" || !a.id) return "unresolved_identity";
    // The adapter assigns a midnight-spanning group to its earliest start.
    const adjacent = typeof action.anchor_day === "string" && action.anchor_day === action.day && distance(a.day,pin.week) === 7 && distance(a.day,action.day) === 1;
    const result = candidate(adjacent ? { ...pin, week: a.day } : pin,a);
    if (typeof result === "string") reason = result;
    else accepted.push(result);
  }
  if (!accepted.length) return reason;
  const keys = new Set(accepted.map(({fact}) => JSON.stringify([fact.provider,fact.copy_id])));
  if (keys.size !== accepted.length) return "unresolved_identity";
  if (accepted.some((a,i) => accepted.slice(i+1).some(b => a.kind !== b.kind ||
    !sameOccurrence(a.fact.interval!,b.fact.interval!)))) return "unresolved_interval";
  accepted.sort((a,b) => rank[a.fact.method!] - rank[b.fact.method!] || b.covered-a.covered ||
    compareId(a.fact.provider!,b.fact.provider!) || compareId(a.fact.id,b.fact.id));
  const fact = accepted[0].fact;
  if (!fact.run && !fact.dose) return "other_owner";
  const interval: Span = [Math.min(...accepted.map(a => a.fact.interval![0])), Math.max(...accepted.map(a => a.fact.interval![1]))];
  return { ...fact, day: typeof action.anchor_day === "string" && action.anchor_day === action.day ? action.day : fact.day, id: action.id, interval,
    copy_ids: [...keys].sort() };
}

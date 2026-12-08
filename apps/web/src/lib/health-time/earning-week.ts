import { workoutPricingAction } from "./typed-workout";
import type { WorkoutInput } from "./types";
import * as z from "@murphai/contracts/zod-runtime";
import { offset } from "../health-you/engine/model";
import { MODEL_VERSION } from "../health-you/engine";
import type { TimeProposal } from "./ledger";
import { PacedWeek, type Time3Fact } from "./paced-week";
import type { openTimeReceipts } from "./receipt";
import { catalog, classes, type Action, type PacedPin } from "./types";

export type OpenedRow = Awaited<ReturnType<typeof openTimeReceipts>>[number];
export type Candidate<Input extends Action | WorkoutInput = Action | WorkoutInput> = { action: Input; observedAt: string; sourceId: string; sourceKind: "game_photo" | "vault" | "recorder" | "workout"; revision: string };
export type TimedCandidate = Candidate<WorkoutInput> & { sourceKind: "workout" };
export const isStrength = (kind: string) => ["lift", "bodyweight"].includes(classes.get(kind)?.rule ?? "");
export const dailyClass = (kind: string) => isStrength(kind) ? "strength_session" : kind;
export const occurrenceId = (kind: string, day: string) => dailyClass(kind) + "/" + day;

const slot = z.enum(["aerobic", "zone", "lift", "sauna", "steps", "activity", "sleep", "fibre", "onset_week", "sri_week"]);
export const factSchema = z.object({ slot, dose: z.number(), day: z.iso.date(), id: z.string(), run: z.literal(true).optional(), overlap: z.number().nonnegative().optional(),
  method: z.enum(["hrr","hrmax","absolute","session","recorded"]).optional(), mv: z.tuple([z.number(),z.number()]).optional(),
  provider: z.string().optional(),
  interval: z.tuple([z.number(), z.number()]).optional(), schedule_days: z.number().optional() });
const pinSchema = z.object({
  version: z.enum(["time-3", "time-5"]), workout_providers: z.array(z.string()).optional(), pace_providers: z.array(z.string()).optional(), week: z.iso.date(), zone: z.string(), sex: z.enum(["1", "2"]), age: z.number(),
  eligible: z.boolean(), movement_ok: z.boolean(), food_ok: z.boolean(), zones_ok: z.boolean(),
  gap: z.number(), coverage: z.number(), panel: z.number(), reserve: z.record(z.string(), z.number()),
  history: z.record(z.string(), z.number()), lane: z.enum(["sessions", "steps", "zones", "steps_zones", "full_day"]),
  sleep_stream: z.string().nullish(), step_stream: z.string().nullish(),
  step_provider: z.string().nullable(), sleep_provider: z.string().nullable(), step_wear: z.enum(["full", "unknown"]),
  timing_owner: z.enum(["onset_week", "sri_week"]).nullish(), shift_worker: z.boolean().optional(),
  setting: z.enum(["conservative", "default", "generous"]).optional(), schedule: z.record(z.string(), z.number()).optional(),
  schedule_provenance: z.record(z.string(), z.object({ source: z.enum(["game", "verified_history"]), evidenceKey: z.string() })).optional(),
});

export const earningVersions = { modelVersion: MODEL_VERSION, catalogVersion: catalog.version };

export function replayWeek(pin: PacedPin, rows: readonly OpenedRow[]) {
  const week = new PacedWeek(pin);
  for (const row of rows) {
    if (row.kind === "week_pin" || row.kind === "workout_alias") continue;
    if (row.kind === "week_seal") {
      const closed = week.seal(z.iso.date().parse(row.settlement.state.asOf));
      if (closed.reason !== "sealed") throw Error("Invalid stored week seal.");
      continue;
    }
    if (row.settlement.version !== 3) throw Error("Unsupported stored time fact.");
    const fact = factSchema.parse(row.settlement.state.fact);
    const expected = pin.version === "time-5" && fact.method ? row.sourceId : occurrenceId(row.class, row.day);
    if (fact.day !== row.day || fact.id !== expected) throw Error("Time fact identity mismatch.");
    week.admitFact(fact);
  }
  return week;
}

export function storedPin(rows: readonly OpenedRow[]) {
  const row = rows.find(r => r.kind === "week_pin");
  if (!row) return null;
  if (row.version !== 3 && row.version !== 4) return null;
  if (row.state.catalogVersion !== earningVersions.catalogVersion)
    throw Error("Unsupported stored time pricing version.");
  const pin = pinSchema.parse(row.state.pin);
  if (pin.week !== row.weekStart) throw Error("Time pin date mismatch.");
  return { pin, receiptVersion: row.version, catalogVersion: row.state.catalogVersion };
}

export function pay(week: PacedWeek, { action: input, sourceId, sourceKind, revision }: Candidate, pinReceiptVersion: number): Extract<TimeProposal, { kind: "occurrence" }> | null {
  const action = input.op === "workout" ? workoutPricingAction(input, pinReceiptVersion) : input;
  if (!action) return null;
  const admitted: { fact?: Time3Fact } = {};
  const receipt = week.apply(action, qualified => {
    admitted.fact = qualified;
    return null;
  });
  if (!admitted.fact) return null;
  return {
    kind: "occurrence", day: action.day, class: dailyClass(action.kind), dose: action.dose, unit: classes.get(action.kind)!.unit,
    ...earningVersions, sourceKind, sourceId, ...receipt.credit,
    settlement: { version: 3, state: { evidence: "launch-1", fact: { ...admitted.fact }, kind: action.kind, received: action.received, revision } },
  };
}

export function closingPayment(week: PacedWeek, weekStart: string, today: string): Extract<TimeProposal, { kind: "week_seal" }> | null {
  const close = week.seal(today);
  return close.reason === "sealed" ? { kind: "week_seal", weekStart, ...earningVersions, ...close.credit,
    settlement: { version: 3, state: { asOf: today, byClass: week.standardRemainders() } } } : null;
}

/** Estimate an entire proposed goal on a private replay. The funded delta includes its weekly adjustment. */
export function estimateGoal(pin: PacedPin, rows: OpenedRow[], kind: string, dose: number, count: number, today: string) {
  if (!Number.isInteger(count) || count < 1 || count > 7) return null;
  const book = replayWeek(pin, rows);
  const before = book.funded.standard[1];
  const dates = new Set<string>();
  const qualifyingDates = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "occurrence" || row.class !== dailyClass(kind)) continue;
    dates.add(row.day);
    if (kind !== "steps_day" || row.dose >= dose) qualifyingDates.add(row.day);
  }
  let met = qualifyingDates.size;
  for (let i = 0; i < 7 && met < count; i++) {
    const day = offset(pin.week, i);
    if (day < today || dates.has(day)) continue;
    if (!book.projectPlan({ kind, dose, day, id: occurrenceId(kind, day), eligible_on_day: pin.eligible })) return null;
    met++;
  }
  if (met < count) return null;
  return book.funded.standard[1] - before;
}

import type { MemoryDemographicsProjection } from "@murphai/contracts";
import type { MemberEvidence } from "./engine/model";

export interface LabBounds {
  low?: number;
  high?: number;
  /**
   * A value exactly on the limit is outside: on the upper limit ("below 100", "70 to under 100"), or on the lower one
   * of a range with no upper limit ("above 59"). A range with both limits always takes its lower limit in.
   */
  exclusive?: boolean;
}
export interface MarkerInput {
  date: string;
  /** The lab catalog's key for the result, as its report named it. */
  key: string;
  /** What the result measures, the same under every catalog key it arrives under: eGFR and eGFR CKD-EPI are one. */
  analyte: string;
  label: string;
  value: number;
  unit: string;
  system: string;
  /**
   * As `labVerdict` decided it. Null where no side can be told: with no range of Murph's own and neither a flag nor a
   * readable range from the lab, for a result its lab marked abnormal that no limit puts high or low, or for one
   * printed past a value ("<30") that a limit sits beyond.
   */
  flag: "high" | "low" | "normal" | null;
  /** The range the value is read against, in its unit: the reporting lab's own, or Murph's where `rangeSource` says so. */
  range?: LabBounds;
  /**
   * Set when `range` is Murph's: its own range for the test, which decides whatever the lab printed, or on a day's
   * reading its typical adult range, where no copy came with a range of its lab's own.
   */
  rangeSource?: "murph";
  /** Murph's typical range for this copy, when its lab printed none and any flag the lab gave agrees with it. */
  typical?: LabBounds;
  /** The lab marked it abnormal or critical without saying high or low. */
  abnormal?: true;
  /** The result was printed past `value`, such as "<0.2". The age never reads it. */
  comparator?: "<" | "<=" | ">" | ">=";
  /** Murph worked the value out from other results (eGFR from creatinine): no lab printed it. */
  workedOut?: true;
  /** How many decimals the lab printed, up to two. Absent for a value converted from other units. */
  decimals?: number;
  /** When the sample was collected, where the report says: a day's latest draw is that day's reading. */
  collected?: string;
  modelKey?: string;
}
/** The side of a range whose limit is itself outside: 1 the upper, -1 the lower, 0 neither. */
const openSide = (range: LabBounds) => (range.exclusive !== true ? 0 : range.high === undefined ? -1 : 1);
/**
 * The lab's own high, low or normal wins. Otherwise the value against the lab's
 * range decides, except that a range never clears a result the lab marked abnormal.
 * A result printed past its value ("<0.2") takes the value's flag only when every
 * value past it has the same one: below a low limit is low, and below a value in
 * range is in range only with no low limit.
 */
export function labFlag(value: number, labFlag: string | null, range: LabBounds | undefined,
  comparator?: MarkerInput["comparator"]): MarkerInput["flag"] {
  if (labFlag === "high" || labFlag === "low" || labFlag === "normal") return labFlag;
  if (!range || (range.low === undefined && range.high === undefined)) return null;
  const open = openSide(range);
  const past = (bound: number | undefined, side: 1 | -1) =>
    bound !== undefined && ((value - bound) * side > 0 || (side === open && value === bound));
  const flag = past(range.low, -1) ? "low" : past(range.high, 1) ? "high" : "normal";
  if (flag === "normal" && labFlag !== null && labFlag !== "unknown") return null;
  if (!comparator) return flag;
  const below = comparator.startsWith("<");
  return flag === (below ? "low" : "high") || (flag === "normal" && (below ? range.low : range.high) === undefined) ? flag : null;
}
/** How many decimals a lab printed a value with, up to two. */
export const printedDecimals = (value: number) => Math.min(String(value).split(".")[1]?.length ?? 0, 2);
export type SavedChoice = { value: string | number; date?: string; expired: boolean };
export interface YouInputs {
  asOf: string;
  timeZone: string;
  sourceRevision: string;
  /** This publication proves its selected observations existed by this instant. */
  timeObservedAt?: string;
  typedWorkouts?: (import("../health-time/workout-source").ProjectedWorkout & { sourceDay?: string })[];
  timeRestrictionFrom?: string; // Frozen time-3 eligibility.
  timeRestrictions?: { kind: "movement" | "pulse"; from: string; until?: string }[];
  evidence: MemberEvidence;
  markers: MarkerInput[];
  /** First date for which this projection can supply any dated evidence. */
  historyFrom: string;
  /** First reconstructed age with full contributing workout windows. */
  ageHistoryFrom?: string;
  hasWearableData: boolean;
  hasRecentLabReport: boolean;
  /** Latest published one-off choice, before the scorer normalizes labels and units. */
  answers?: ReadonlyMap<string, SavedChoice>;
  publishedAnswerIds?: string[];
  hasPendingAnswers?: boolean;
  publishedDemographics?: MemoryDemographicsProjection;
  hasPendingDemographics?: boolean;
  hasHabitQuestions?: boolean;
  hasAnswerProjection?: boolean;
  hasRecentWhoop?: boolean;
  needsWhoopAnswer?: boolean;
  lifts?: string[];
  activeMinutes?: { date: string; value: number }[];
  /** Local bedtime minute of the day, per night. */
  bedtimes?: { date: string; minute: number }[];
  runDistances?: { date: string; km: number }[];
  workouts?: { runs: string[]; lifts: string[]; zone2: { date: string; minutes: number }[]; recent: boolean };
}

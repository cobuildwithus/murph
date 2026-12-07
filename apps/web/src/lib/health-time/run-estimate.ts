import { occurrenceId } from "./earning-week";
import type { PacedWeek } from "./paced-week";
import { runCurveMinutes } from "./pricing";
import { validTimedSummary } from "./qualification";
import { runFloorMeters, workoutPricingAction } from "./typed-workout";
import type { PacedPin, WorkoutInput } from "./types";

type QuoteBook = { pin: PacedPin; book: PacedWeek; receiptVersion: number };

export function runEstimatePoints({ pin, book, receiptVersion }: QuoteBook, day: string, startMs: number, zonesAllowed: boolean) {
  const points: { movingSeconds: number; amount: number }[] = [];
  // Sample each qualifying whole minute through the session ceiling or the fully covered pace dose.
  for (let minutes = 1; minutes <= runCurveMinutes(pin.lane); minutes++) {
    const movingSeconds = minutes * 60;
    const evidence = { kind: "running", day, received: day, proof: "recorder_summary", provider: "app_recorder",
      original: true, complete: true, identity_resolved: true, eligible_on_day: true, zones_allowed_on_day: zonesAllowed,
      elapsed_s: movingSeconds, moving_s: movingSeconds, distance_m: runFloorMeters(movingSeconds) };
    const timed: WorkoutInput = { ...evidence, op: "workout", id: "run-preview", interval: [startMs, startMs + movingSeconds * 1000] };
    const action = pin.version === "time-3" ? { ...evidence, id: occurrenceId("running", day), dose: minutes }
      : validTimedSummary(timed) && workoutPricingAction(timed, receiptVersion);
    points.push({ movingSeconds, amount: action ? book.standardRunCredit(action) : 0 });
  }
  // Past its peak a pace run's own amount shrinks as steps cover more of it, though the run still counts in
  // steps. The live readout never falls: end at the peak and the app holds the last point.
  const peak = points.reduce((best, point, index) => point.amount >= points[best]!.amount ? index : best, 0);
  return points[peak]!.amount > 0 ? points.slice(0, peak + 1) : null;
}

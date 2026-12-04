import type { ClientUnits } from "../../companion/client-info";
import type { PrivateImageDelivery } from "../../private-images";
import { formatHeight } from "../../game/progress/format";
import { splitUnit, splitUnitMeters } from "./recorded-route";
import { routeFrame, type RouteFrame } from "./route-frame";
import { formatHealthWinDistance } from "./shared";
import type { CardSpec, RecordedActivity } from "./types";

type DistanceUnit = keyof typeof splitUnitMeters;
type SplitRow = { label: string; seconds: number; text: string; partial?: true };
type RouteStat = { label: string; value: string; unit?: string };
export interface RouteCharts {
  activity_route: {
    type: "route_map"; paths: string[]; frame: RouteFrame; chips?: string[]; stats?: RouteStat[];
    /** Projected on published reads only. */
    painting?: string; paintingDelivery?: PrivateImageDelivery;
  };
  activity_splits: { type: "splits"; unit: DistanceUnit; line: string; splits: SplitRow[]; fastest: number | null };
}

const unitName = { mi: "mile", km: "km" } as const;
const speedUnit = { mi: "mph", km: "km/h" } as const;

function clock(seconds: number): string {
  const rounded = Math.round(seconds);
  const minutes = Math.floor(rounded / 60);
  const secondPart = String(rounded % 60).padStart(2, "0");
  if (minutes < 60) return `${minutes}:${secondPart}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${secondPart}`;
}

function distanceLabel(meters: number, unit: DistanceUnit): string {
  return `${formatHealthWinDistance(meters / splitUnitMeters[unit])} ${unit}`;
}

/** "17.8": one decimal, per hour in the display unit. */
function speedValue(seconds: number, meters: number, unit: DistanceUnit): string {
  const perHour = meters / splitUnitMeters[unit] / (seconds / 3600);
  return perHour.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

function speed(seconds: number, meters: number, unit: DistanceUnit): string {
  return `${speedValue(seconds, meters, unit)} ${speedUnit[unit]}`;
}

/** How a kind reads its moving rate: a ride its speed, a hike none (distance, time and climb), the rest their pace. */
function routeRate(activity: RecordedActivity, meters: number, unit: DistanceUnit) {
  if (activity.kind === "hike") return null;
  if (activity.kind === "ride") {
    const value = speedValue(activity.movingSec, meters, unit);
    const words = `${value} ${speedUnit[unit]}`;
    return { stat: { label: "Speed", value, unit: speedUnit[unit] }, chip: words, words, summary: ` at ${words}` };
  }
  const value = clock(activity.movingSec * splitUnitMeters[unit] / meters);
  const words = `${value} a ${unitName[unit]}`;
  return { stat: { label: "Pace", value, unit: `/${unit}` }, chip: `${value} /${unit}`, words, summary: `, ${words}` };
}

export function routeCards(activity: RecordedActivity, recorded: string, units: ClientUnits, word: string): CardSpec[] {
  const route = activity.route;
  if (!route?.paths) return [];
  const displayUnit = units === "metric" ? "km" : "mi";
  const distance = distanceLabel(route.distanceM, displayUnit);
  const duration = clock(activity.movingSec);
  const rate = routeRate(activity, route.distanceM, displayUnit);
  const summary = `in ${duration}${rate?.summary ?? ""}`;
  const base = {
    title: { number: distance, measure: word }, filter: "Fitness", theme: "fitness", share: { caption_tips: [] },
  } as const;

  const unit = splitUnit(route.splits, displayUnit);
  const splits: SplitRow[] = route.splits.map(({ distanceM, seconds }, index) => {
    // A ride's split reads its speed; the bar still follows its seconds.
    const text = activity.kind === "ride" ? speed(seconds, distanceM, displayUnit) : clock(seconds);
    if (distanceM !== splitUnitMeters[unit]) return { label: distanceLabel(distanceM, unit), seconds, text, partial: true };
    return { label: `${unit === "mi" ? "Mile" : "Km"} ${index + 1}`, seconds, text };
  });
  const fullSplits = splits.filter(split => !split.partial);
  const fastest = fullSplits.length < 2 ? null : splits.indexOf(
    fullSplits.reduce((best, split) => split.seconds < best.seconds ? split : best),
  );
  const climb = formatHeight(route.climbM / 0.3048, units);
  const line = [duration, ...rate ? [rate.words] : [], `${climb} up`];
  // No map when trimming left no path; the splits still tell the run.
  const map: CardSpec[] = [];
  if (route.paths.length) {
    const stats: RouteStat[] = [
      { label: "Distance", value: distance.split(" ")[0], unit: displayUnit },
      ...rate ? [rate.stat] : [],
      { label: "Time", value: duration },
    ];
    const [climbValue, climbUnit] = climb.split(" ");
    if (Number.parseInt(climbValue, 10) > 0) stats.push({ label: "Climb", value: climbValue, unit: climbUnit });
    // No heart rate here: it has its own card, which the member can hide or leave out.
    map.push({
      ...base, id: `activity:${activity.id}:activity_route`, kind: "activity_route",
      subtitle: summary, source_note: recorded,
      chart: { type: "route_map", paths: [...route.paths], frame: routeFrame(route.paths), chips: [distance, rate?.chip ?? duration], stats },
    });
  }
  const fastestWords = fastest === null ? null
    : `fastest ${unitName[unit]}${activity.kind === "ride" ? " at" : ""} ${splits[fastest].text}`;
  return [...map, {
    ...base, id: `activity:${activity.id}:activity_splits`, kind: "activity_splits",
    subtitle: fastestWords ?? summary,
    source_note: `${recorded}. Splits by ${unitName[unit]}.`,
    chart: { type: "splits", unit, line: line.join(" · "), splits, fastest },
  }];
}

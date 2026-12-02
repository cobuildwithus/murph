import { addDaysToIsoDate, combineProtocolKey, type CheckInInstrument, type CombineStation, type MemoryDemographics } from "@murphai/contracts";
import { resolveMetricDefinition } from "@murphai/health-metrics";
import tables from "./combine-norms.json";

type Session = Extract<CheckInInstrument, { instrument: "combine" }>;
type Sex = "male" | "female";
const instructions: Record<CombineStation, { steps: string; gear?: string }> = {
  grip_strength: { gear: "Hand dynamometer", steps: "Sit upright and squeeze with each hand. Enter the best reading in kilograms." },
  broad_jump: { gear: "Tape measure", steps: "If jumping feels safe and familiar, jump from two feet and measure from the line to your nearer heel." },
  single_leg_10s: { steps: "Stand beside a counter. Lift one foot and time the hold for up to 10 seconds." },
  tandem_10s: { steps: "With support within reach, stand heel to toe and time up to 10 seconds." },
  sppb_balance: { steps: "With a helper, complete the side-by-side, semi-tandem and tandem stances. Enter your SPPB balance subtotal." },
  seated_reach: { gear: "Tape measure", steps: "From a stable chair, reach forward comfortably and measure the distance." },
  sitting_rising: { steps: "If safe, sit on the floor and stand up. Start each part at five points. Subtract one per support and half a point for loss of balance." },
  pushups_max: { steps: "Choose toes, knees or wall. Count continuous repetitions with the same setup." },
  pushups_knees: { steps: "From your knees, count continuous push-ups." },
  pushups_wall: { steps: "Place your hands on a stable wall and count continuous wall push-ups." },
  pullups_max: { gear: "Pull-up bar", steps: "From a straight-arm hang, bring your chin above the bar without swinging. Count each repetition." },
  plank_hold: { steps: "On your forearms and toes with elbows under your shoulders, hold your body in one straight line. Time it until your hips sag or lift." },
  side_plank_hold: { steps: "On one elbow under your shoulder with your feet stacked, lift your hips into a straight line. Time each side and enter the shorter hold." },
  chair_stand_30s: { gear: "Stable chair, 43–46 cm high", steps: "Cross your arms and count full stands from the chair in 30 seconds." },
  squats_max: { steps: "Count continuous bodyweight squats to thigh level using the same depth each time." },
  wall_sit: { steps: "With your back flat on a wall, slide down until your hips and knees are at right angles and your knees are over your ankles. Keep your hands off your legs and time the hold." },
  step_3min: { gear: "30 cm step and metronome", steps: "Do this station first after five seated minutes. Step for three minutes at 96 beats per minute (24 cycles per minute). Sit and start a full 60-second pulse count within five seconds." },
  march_2min: { steps: "March in place for two minutes. Count right-knee lifts to halfway between your kneecap and hip." },
};
const strength: readonly CombineStation[] = ["grip_strength", "pullups_max", "pushups_max", "pushups_knees", "pushups_wall",
  "plank_hold", "side_plank_hold", "squats_max", "wall_sit", "chair_stand_30s"];
export function combineStationGroup(key: CombineStation) {
  return strength.includes(key) ? "strength" as const : "movement" as const;
}
function station(key: CombineStation) {
  const metric = resolveMetricDefinition(key.replaceAll("_", "-"))!;
  return { key, group: combineStationGroup(key), title: metric.displayName, unit: metric.canonicalUnit!, ...instructions[key] };
}
/** Holds the hosted runner can't parse before its next deploy, so new sessions don't offer them yet. */
const awaitingRunner: readonly CombineStation[] = ["plank_hold", "side_plank_hold", "wall_sit"];
export const combineStations = (Object.keys(instructions) as CombineStation[])
  .filter(key => key !== "pushups_knees" && key !== "pushups_wall" && !awaitingRunner.includes(key))
  .map(key => key === "pushups_max" ? { ...station(key), title: "Push-ups",
    variants: ["toes", "knees", "wall"].map(key => ({ key, label: key[0]!.toUpperCase() + key.slice(1) })) } : station(key));

function linear(x: number, xs: number[], ys: number[]) {
  if (x <= xs[0]!) return ys[0]!;
  const i = xs.findIndex(knot => knot >= x);
  if (i < 0) return ys.at(-1)!;
  const weight = (x - xs[i - 1]!) / (xs[i]! - xs[i - 1]!);
  return ys[i - 1]! + weight * (ys[i]! - ys[i - 1]!);
}
const ranks = [10, 25, 50, 75, 90];
const band = (age: number, starts: number[]) => starts.filter(start => start <= age).length;
const [z90, z95, z99] = [1.2815516, 1.6448536, 2.3263479];
/** The standard normal CDF as a percentile, absolute error below 8e-8. */
function normal(z: number) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const tail = Math.exp(-z * z / 2) / Math.sqrt(2 * Math.PI) * t
    * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return 100 * (z < 0 ? tail : 1 - tail);
}
/** Where an age sits from the 20–29 group (0, at 25 and younger) to the 50–59 group (1, at 55 and older). */
const midlife = (age: number) => Math.min(1, Math.max(0, (age - 25) / 30));

type Norm = (value: number, age: number, sex: Sex) => number | undefined;
/** Pull-ups and timed holds. */
const bodyweight: Partial<Record<CombineStation, Norm>> = {
  pullups_max: (value, age, sex) => {
    if (age > 69) return undefined;
    // Strict reps at Norwegian conscript selection, ages 17–21, as [percentile, reps]. The top 1% and
    // a woman's first rep follow the normal tail through the published 90th and 95th percentiles.
    const published = tables.PULL[sex] as [number, number][];
    const [[, p90], [, p95]] = published.slice(-2) as [[number, number], [number, number]];
    const slope = (p95 - p90) / (z95 - z90);
    const knots: [number, number][] = [[0, 0], ...(sex === "female" ? [[normal(z90 + (1 - p90) / slope), 1] as [number, number]] : []),
      ...published, [99, p95 + (z99 - z95) * slope]];
    // Each percentile shrinks with age as the same percentile of push-ups does from the 20s.
    const push = tables.PUSH[sex], decade = Math.max(0, Math.floor(age / 10) - 2);
    const reps = knots.map(([rank, count]) => {
      const i = Math.min(18, Math.round(rank / 5) - 1);
      return rank ? count * push[decade]![i]! / push[0]![i]! : 0;
    });
    return linear(value, reps, knots.map(([rank]) => rank));
  },
  plank_hold: (value, age, sex) => {
    if (age > 59) return undefined;
    // College students, 10th to 90th percentile, with the normal tail beyond. Firefighters held the
    // plank as long in their 50s as in their 20s (doi:10.3233/OER-2010-0181), so one table serves to 59.
    const row = tables.PLANK[sex], sd = (row[8]! - row[4]!) / z90;
    return linear(value, [0, ...row, row[4]! + z95 * sd, row[4]! + z99 * sd], [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 95, 99]);
  },
  side_plank_hold: (value, age, sex) => {
    if (age > 59) return undefined;
    // A full side plank in students aged 17–25 (right and left averaged), shortened with age as the
    // French side bridge was from 20–29 to 50–59.
    const [[rightMean, rightSd], [leftMean, leftSd]] = tables.SIDE[sex];
    const [[right25, left25], [right55, left55]] = tables.SIDE_AGE[sex];
    const scale = 1 + midlife(age) * ((right55! + left55!) / (right25! + left25!) - 1);
    return normal((value / scale - (rightMean! + leftMean!) / 2) / ((rightSd! + leftSd!) / 2));
  },
  wall_sit: (value, age, sex) => {
    if (age > 59) return undefined;
    // The Killy wall sit, 50 per sex at 20–29 and at 50–59, mean and SD between them by age.
    const [[mean25, sd25], [mean55, sd55]] = tables.WALL[sex], t = midlife(age);
    return normal((value - (mean25! + t * (mean55! - mean25!))) / (sd25! + t * (sd55! - sd25!)));
  },
};

// combine-3.2. Tables are published cohort aggregates. Grip: doi:10.1371/journal.pone.0113637.
// Push/step: NCJ 155768. Chair: Rev Med Chile 153, Table 2 and BMC Geriatr 24:833.
// March: Senior Fitness Test. Jump: Korea Sport Indicators 2021, table 2-3-3(2).
// Pull: doi:10.1007/s00421-021-04784-4, Online Resource 6. Plank: doi:10.2478/hukin-2014-0011, Table 2.
// Side plank: doi:10.3233/OER-2010-0181, Table 3. Side plank age and wall sit: doi:10.1186/s40798-021-00338-2, Tables 6–7.
export function stationPercentile(key: CombineStation, value: number, age: number, sex: Sex) {
  if (age < 18 || age > 90) return undefined;
  switch (key) {
    case "grip_strength": {
      const grid = tables.GRIP[sex];
      const index = Math.floor((age - 15) / 5);
      const fraction = (age - 15) % 5 / 5;
      const knots = grid[index]!.map((v, i) => v + fraction * (grid[Math.min(index + 1, grid.length - 1)]![i]! - v));
      return linear(value, [0, ...knots], [0, ...ranks]);
    }
    case "pushups_max":
    case "pushups_knees": {
      if (age < 20 || age > 69 || (key === "pushups_max") !== (sex === "male")) return undefined;
      const curve = new Map([[0, 0]]);
      tables.PUSH[sex][Math.floor(age / 10) - 2]!.forEach((count, i) => {
        const rank = 5 * (i + 1);
        if (count !== null && (!curve.has(count) || ranks.includes(rank))) curve.set(count, rank);
      });
      return linear(value, [...curve.keys()], [...curve.values()]);
    }
    case "chair_stand_30s": {
      const row = age < 70 ? tables.CHAIR[sex][band(age, [30, 40, 50, 60])]
        : tables.CHAIR_SENIOR[sex][Math.floor((age - 70) / 5)];
      return linear(value, [0, ...row!], [0, ...(age < 70 ? [2.5, 25, 50, 75, 97.5] : ranks)]);
    }
    case "step_3min": {
      if (age > 65) return undefined;
      const row = tables.STEP[sex][band(age, [26, 36, 46, 56])]!;
      return linear(-value, row.map(n => -n), row.map((_, i) => i * 5));
    }
    case "march_2min": {
      if (age < 60) return undefined;
      return linear(value, [0, ...tables.MARCH[sex][Math.floor((age - 60) / 5)]!], [0, ...ranks]);
    }
    case "broad_jump": {
      if (age < 19 || age > 64) return undefined;
      const [mean, sd] = tables.JUMP[sex][Math.max(0, Math.floor(age / 5) - 4)]!;
      return normal((value - mean!) / sd!);
    }
    default: return bodyweight[key]?.(value, age, sex); // Self-reported task benchmarks have no population percentile.
  }
}

function label(percentile: number) {
  if (percentile >= 60) return `Top ${Math.max(1, Math.ceil(100 - percentile))}%`;
  return undefined;
}

export function combineResult(id: string, session: Session, demographics?: MemoryDemographics,
  ageEffect?: (session: Session) => number | undefined) {
  const age = demographics?.birthYear == null ? undefined : Number(session.date.slice(0, 4)) - demographics.birthYear;
  const sex = demographics?.status === "resolved" ? demographics.biologicalSex : null;
  const tests = session.tests.flatMap(row => {
    if (row.skipped || row.value === undefined) return [];
    const key = combineProtocolKey(row);
    const { title, unit } = station(key);
    const percentile = sex && age !== undefined ? stationPercentile(key, row.value, age, sex) : undefined;
    return [{ key, title, unit, value: row.value, ...(percentile === undefined ? {} : {
      percentile: Number(percentile.toFixed(3)), label: label(percentile),
    }) }];
  });
  const ranked = tests.filter(t => t.percentile !== undefined)
    .filter(t => t.key !== "step_3min" || !tests.some(row => row.key === "march_2min" && row.percentile !== undefined));
  const meanRank = ranked.length ? ranked.reduce((sum, t) => sum + t.percentile!, 0) / ranked.length : undefined;

  const completed = tests.length;
  const skipped = session.tests.filter(row => row.skipped).length;
  const years = completed >= 3 ? ageEffect?.(session) : undefined;
  return { id, date: session.date, completed, skipped, tests, recorded: tests.filter(t => t.percentile === undefined)
    .map(({ key, title, value }) => ({ key, title, value })), retestOn: addDaysToIsoDate(session.date, 42),
    ...(meanRank === undefined ? {} : {
      ...(label(meanRank) ? { rank: { percentile: Math.round(meanRank), label: label(meanRank)!,
        cohort: `Compared with ${sex === "male" ? "men" : "women"} of similar age on ${ranked.length} ranked ${ranked.length === 1 ? "test" : "tests"}` } } : {}),
      score: Math.floor(ranked.reduce((sum, t) => sum + linear(t.percentile!, [0, 10, 25, 50, 75], [0, 50, 70, 85, 100]), 0) / ranked.length),
    }), ...(years === undefined ? {} : { years }) };
}

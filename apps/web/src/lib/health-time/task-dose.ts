// Extract a candidate in catalogue units. The decision must separately confirm that
// it describes one completion of the selected class (not a deadline, quota or rest).
const small = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const tens = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const fraction = ["three quarters of an", "half an", "a quarter", "half", "quarter"];
const numeral = [
  /\d+(?:,\d{3})*(?:\.\d+)?/.source, ...fraction,
  `(?:${tens.join("|")})(?:[- ](?:${small.slice(1, 10).join("|")}))?`, ...small, /an?\b/.source,
].join("|");
const measure = new RegExp(`(?<![\\w.,:/⁄+−-])(${numeral})[- ]*(seconds?|secs?|minutes?|mins?|hours?|hrs?|h|min|s|(?:total )?steps?|grams?|g|servings?|meals?|nights?|days?|doses?|answers?|assessments?|forms?|contacts?|measurements?|finishes|finish)\\b`, "gu");

// Unconsumed numbers or units can extend the matched amount. A hyphenated
// fraction adjective can also describe the activity (for example, a half-court game).
const unconsumedNumber = new RegExp(`[\\p{N}⁄]|\\b(?:${[...small, ...tens, "hundred", "thousand", "dozen", "point"].join("|")})\\b`, "u");
const unfinishedFraction = /\b(?:half|quarters?|thirds?)\b(?!-[a-z])|\b(?:hours?|hrs?|minutes?|mins?|seconds?|secs?)\b/u;
const qualifiedAmount = /\b(?:between|up to|at (?:most|least)|(?:less|more) than|twice|thrice|double|triple|alternating sides|times|multiplied by)\b|[×±]|\b(?:per|each|both|either)[ -](?:side|arm|leg|hand)s?\b|\b(?:on (?:the )?)?(?:left and right|right and left)\b/u;
const durationScale = (unit: string) => unit.startsWith("h") ? 3600 : unit.startsWith("m") ? 60 : 1;

function numberValue(raw: string): number {
  if (/^\d/u.test(raw)) return Number(raw.replaceAll(",", ""));
  if (raw === "a" || raw === "an") return 1;
  if (fraction.includes(raw)) return raw.startsWith("three") ? 0.75 : raw.includes("half") ? 0.5 : 0.25;
  const [lead, tail] = raw.split(/[- ]/u);
  return tens.includes(lead) ? (tens.indexOf(lead) + 2) * 10 + (tail ? small.indexOf(tail) : 0) : small.indexOf(lead);
}

export function taskQuantities(text: string) {
  const matches = [...text.matchAll(measure)];
  const values: { minutes: number | null; steps: number | null; grams: number | null; counts: Record<string, number | undefined> } = {
    minutes: null, steps: null, grams: null, counts: {},
  };
  const remainder = text.replace(measure, " ");
  if (unconsumedNumber.test(remainder) || unfinishedFraction.test(remainder) || qualifiedAmount.test(remainder) || /\bx\b/u.test(remainder)) return values;
  const durations = matches.filter(m => /^(?:sec|s$|min|h)/u.test(m[2]));
  // Joined unlike units can be parts of a single quantity (days and hours, for example).
  for (let i = 1; i < matches.length; i++) {
    const previous = matches[i - 1], next = matches[i];
    const join = text.slice(previous.index + previous[0].length, next.index).trim();
    if (/^(?:and|or|plus|to|through|[-–—])?$/u.test(join) && !(durations.includes(previous) && durations.includes(next))) return values;
  }
  for (const [, raw, unit] of matches.filter(m => !durations.includes(m))) {
    const key = unit.endsWith("step") || unit.endsWith("steps") ? "steps"
      : unit.startsWith("g") ? "grams" : unit === "finishes" ? "finish" : unit.replace(/s$/u, "");
    values.counts[key] = key in values.counts ? undefined : numberValue(raw);
  }
  values.steps = values.counts.steps ?? null;
  values.grams = values.counts.grams ?? null;
  // Only combine adjacent components of one duration, never two targets or a range.
  if (!durations.length || durations.some((m, i) => i > 0 &&
    (durationScale(durations[i - 1][2]) <= durationScale(m[2]) ||
      !/^\s*(?:and\s*)?$/u.test(text.slice(durations[i - 1].index + durations[i - 1][0].length, m.index))))) return values;
  values.minutes = durations.reduce((sum, [, raw, unit]) =>
    sum + numberValue(raw) * durationScale(unit) / 60, 0);
  return values;
}
export type TaskQuantities = ReturnType<typeof taskQuantities>;

export function candidateDose(row: { rule: string; unit: string }, amounts: TaskQuantities): number | null {
  switch (row.rule) {
    case "bodyweight": return null;
    case "timing": case "sauna": case "lift": return 1;
    case "sleep": return amounts.minutes === null ? null : amounts.minutes / 60;
    case "steps": return amounts.steps;
    case "fibre": return amounts.grams;
    default: {
      if (row.unit.endsWith("minutes")) return amounts.minutes;
      if (row.unit === "goal steps") return amounts.steps;
      return amounts.counts[row.unit.replace(/^(?:reported|completed|dated) /u, "")] ?? null;
    }
  }
}

export function validDose(rule: string, dose: number): boolean {
  if (!Number.isFinite(dose) || dose <= 0) return false;
  switch (rule) {
    case "workout": return dose >= 1 && dose <= 480;
    case "sleep": return dose >= 3 && dose <= 16;
    case "steps": return Number.isInteger(dose) && dose <= 65_000;
    case "fibre": return dose <= 100;
    case "lift": case "timing": case "sauna": return dose === 1;
    case "bodyweight": return false;
    default: return true;
  }
}

// Extract a candidate in catalogue units. The decision must separately confirm that
// it describes one completion of the selected class (not a deadline, quota or rest).
const small = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const tens = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const fraction = ["three quarters of an", "half an", "a quarter", "half", "quarter"];
const numeral = [
  /\d+(?:,\d{3})*(?:\.\d+)?/.source, ...fraction,
  `(?:${tens.join("|")})(?:[- ](?:${small.slice(1, 10).join("|")}))?`, ...small,
].join("|");
const measure = new RegExp(`(?<![\\w.,:/⁄+−-])(${numeral})[- ]*(seconds?|secs?|minutes?|mins?|hours?|hrs?|h|min|s|(?:total )?steps?|grams?|g|servings?|meals?|nights?|days?|doses?|answers?|assessments?|forms?|contacts?|measurements?|finishes|finish)\\b`, "gu");

function numberValue(raw: string): number {
  if (/^\d/u.test(raw)) return Number(raw.replaceAll(",", ""));
  if (fraction.includes(raw)) return raw.startsWith("three") ? 0.75 : raw.includes("half") ? 0.5 : 0.25;
  const [lead, tail] = raw.split(/[- ]/u);
  return tens.includes(lead) ? (tens.indexOf(lead) + 2) * 10 + (tail ? small.indexOf(tail) : 0) : small.indexOf(lead);
}

export function taskQuantities(text: string) {
  const matches = [...text.matchAll(measure)];
  const values: { minutes: number | null; steps: number | null; grams: number | null; counts: Record<string, number | undefined> } = {
    minutes: null, steps: null, grams: null, counts: {},
  };
  // A trailing number in a range or a partially parsed word number is not a dose.
  if (matches.some(m => /(?:\b(?:to|through|hundred|thousand)(?: and)?|\d\s*[-–—×x])\s*$/u.test(text.slice(0, m.index)))) return values;
  const durations = matches.filter(m => /^(?:sec|s$|min|h)/u.test(m[2]));
  for (const [, raw, unit] of matches.filter(m => !durations.includes(m))) {
    const key = unit.endsWith("step") || unit.endsWith("steps") ? "steps"
      : unit.startsWith("g") ? "grams" : unit === "finishes" ? "finish" : unit.replace(/s$/u, "");
    values.counts[key] = key in values.counts ? undefined : numberValue(raw);
  }
  values.steps = values.counts.steps ?? null;
  values.grams = values.counts.grams ?? null;
  // Only combine adjacent components of one duration, never two targets or a range.
  if (!durations.length || durations.some((m, i) => i > 0 &&
    !/^\s*(?:and\s*)?$/u.test(text.slice(durations[i - 1].index + durations[i - 1][0].length, m.index)))) return values;
  values.minutes = durations.reduce((sum, [, raw, unit]) =>
    sum + numberValue(raw) * (unit.startsWith("h") ? 60 : unit.startsWith("s") ? 1 / 60 : 1), 0);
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

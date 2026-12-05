import { expect, it } from "vitest";
import { model, type Contribution, type Sex } from "./engine/model";
import { HEALTHY_YEARS, OFF_YEARS, STEP_YEARS, loneCost, probeZones } from "./factor-zone-probe";
import { factorScale } from "./factor-targets";
import zones from "./factor-zones.json";

type Entry = (number | null)[] | null;
const keys: Record<string, { span: number[]; stepped?: boolean; "1": Entry[]; "2": Entry[] }> = zones.keys;
const sexes: Sex[] = ["1", "2"];
/** Every key and sex at every tenth year of age that has an entry: the model's own age knots. */
function entries() {
  return Object.entries(keys).flatMap(([key, zone]) => sexes.flatMap(sex => zones.ages.flatMap((age, i) => {
    const edges = zone[sex][i];
    return age % 10 === 5 && edges ? [{ key, sex, age, edges, span: zone.span, name: [key, sex, age].join(" ") }] : [];
  })));
}

it("holds what the engine answers today for every reading the probe can make, at every age", () => {
  // `pnpm exec tsx apps/web/scripts/health-you/zones.ts` writes the file. A model release that moves a side or
  // an edge fails here until it is run again.
  expect(JSON.parse(JSON.stringify(probeZones()))).toEqual(zones);
}, 900_000);

it("stores an edge where a lone reading's cost rounds to a tenth of a year and to a year, and none where it never does", () => {
  for (const { key, sex, age, edges, span, name } of entries()) {
    const lone = loneCost(key, age, sex)!;
    expect(lone.cost(lone.reference), name).toBe(0);
    edges.forEach((edge, i) => {
      const years = i < 2 ? HEALTHY_YEARS : OFF_YEARS, end = span[i % 2], away = Math.sign(end - lone.reference);
      if (edge === null) {
        // Below and above the reference alike: walking to the end of the scale never reaches the cost.
        for (let j = 1; j <= 8; j++) {
          const cost = lone.cost(lone.reference + (end - lone.reference) * j / 8);
          if (!Number.isNaN(cost)) expect(cost, name + " side " + i).toBeLessThan(years);
        }
        return;
      }
      // An edge is kept to five digits, so the crossing is looked for a little to each side of it.
      const step = 2e-4 * Math.max(Math.abs(edge), span[1] - span[0]);
      expect(lone.cost(edge - away * step), name + " inside " + edge).toBeLessThan(years);
      expect(lone.cost(edge + away * step), name + " outside " + edge).toBeGreaterThanOrEqual(years);
    });
  }
});

it("marks a reading the engine prices in steps, where the cost jumps over the line instead of climbing through it", () => {
  for (const { key, sex, age, edges, span, name } of entries()) {
    const lone = loneCost(key, age, sex)!;
    for (const edge of edges) {
      if (edge === null) continue;
      // A slope climbs three times as far over three times the distance. A step climbs the same.
      const step = 2e-4 * Math.max(Math.abs(edge), span[1] - span[0]);
      const rise = (by: number) => Math.abs(lone.cost(edge + by) - lone.cost(edge - by));
      if (rise(step) > STEP_YEARS && rise(3 * step) < 2 * rise(step)) expect(keys[key].stepped, name + " " + edge).toBe(true);
    }
  }
  // Lp(a) and the inflammation marker are scored in published bins. ApoB and sodium are scored on curves.
  expect(["lpa", "crp", "apob", "sodium"].map(key => keys[key].stepped ?? false)).toEqual([true, true, false, false]);

  // Between two stored ages such a reading keeps the nearer year's edges: a value between two steps is no step.
  let lines = 0;
  for (const [key, zone] of Object.entries(keys)) for (const sex of sexes) zones.ages.forEach((age, i) => {
    const before = zone[sex][i], after = zone[sex][i + 1];
    if (!zone.stepped || !before || !after) return;
    for (const [between, nearer] of [[age + 0.6, before], [age + 1.4, after]] as const) {
      const drawn = factorScale(key, { value: 0, unit: "" } as Contribution, between, sex, String)?.priced?.lines ?? [];
      expect(drawn.map(line => line.value).sort(), [key, sex, between].join(" ")).toEqual(nearer.filter(edge => edge !== null).sort());
      lines += drawn.length;
    }
  });
  expect(lines).toBeGreaterThan(100);
});

it("draws zones at an age between two stored ones that say what the engine charges there", () => {
  let dots = 0;
  for (const [key, { span: [from, to] }] of Object.entries(keys)) for (const sex of sexes) for (const age of [30, 44, 58, 72]) {
    const row = { value: 0, unit: "" } as Contribution;
    const scale = factorScale(key, row, age, sex, String), bar = scale?.priced && scale.bar;
    const lone = bar ? loneCost(key, age, sex) : null;
    if (!scale || !bar || !lone) continue;
    for (let i = 0; i <= 24; i++) {
      const value = from + (to - from) * i / 24, at = scale.read({ ...row, value })!.at, cost = lone.cost(value);
      // A value past the end of the scale has its dot held there, so the dot no longer says where the value is.
      if (Number.isNaN(cost) || at === 0 || at === 1) continue;
      const tones = bar.zones.filter((zone, j) => at >= (bar.zones[j - 1]?.to ?? 0) - 1e-9 && at <= zone.to + 1e-9).map(zone => zone.tone);
      // A dot on the line between two zones belongs to both.
      if (tones.length !== 1) continue;
      const name = [key, sex, age, value].join(" ");
      dots++;
      // Between two ages a dot's zone is right to within 0.02 years of the healthy line. The off line can be 0.15
      // out where an off zone starts at the end of the scale at one of the two ages only.
      if (tones[0] === "healthy") expect(cost, name).toBeLessThan(HEALTHY_YEARS + 0.02);
      else expect(cost, name).toBeGreaterThan(HEALTHY_YEARS - 0.02);
      if (tones[0] === "off") expect(cost, name).toBeGreaterThan(OFF_YEARS - 0.15);
      else expect(cost, name).toBeLessThan(OFF_YEARS + 0.15);
    }
  }
  expect(dots).toBeGreaterThan(2500);
});

it("labels a priced bar only with healthy values, and a band that costs on both sides at both edges or at its middle", () => {
  let labels = 0, whole = 0;
  const row = { value: 0, unit: "" } as Contribution;
  for (const key of Object.keys(keys)) for (const sex of sexes) for (let age = 18; age <= 85; age += 0.5) {
    const scale = factorScale(key, row, age, sex, String), bar = scale?.priced && scale.bar;
    if (!scale || !bar) continue;
    const edge = (away: number) => scale.priced!.lines.find(line => line.years === HEALTHY_YEARS && line.away === away)?.value;
    const [from, to] = [edge(-1) ?? -Infinity, edge(1) ?? Infinity], name = [key, sex, age].join(" ");
    for (const label of bar.labels) {
      const value = Number(label.text);
      labels++;
      // A label names a value inside Healthy, a whole number from 100, and sits where that value does.
      expect(value, name).toBeGreaterThanOrEqual(from);
      expect(value, name).toBeLessThanOrEqual(to);
      if (value >= 100) {
        whole++;
        expect(Number.isInteger(value), name).toBe(true);
      }
      expect(label.at, name).toBeCloseTo(scale.read({ ...row, value })!.at, 12);
    }
    // A band that costs on both sides is never labelled at one edge alone.
    if (Number.isFinite(from) && Number.isFinite(to)) {
      expect(bar.labels.length, name).toBeGreaterThan(0);
      if (bar.labels.length === 1) expect(Math.abs(Number(bar.labels[0].text) - (from + to) / 2), name).toBeLessThanOrEqual(0.5);
    }
  }
  expect(labels).toBeGreaterThan(5000);
  expect(whole).toBeGreaterThan(1000);
});

it("reads an edge midway between two stored ages off a straight line that stays close to the engine's own", () => {
  let lines = 0;
  for (const [key, zone] of Object.entries(keys)) for (const sex of sexes) zones.ages.forEach((age, i) => {
    const before = zone[sex][i], after = zone[sex][i + 1];
    if (zone.stepped || !before || !after || i % 3) return;
    const scale = factorScale(key, { value: 0, unit: "" } as Contribution, age + 1, sex, String);
    const lone = scale?.priced ? loneCost(key, age + 1, sex) : null;
    if (!scale?.priced || !lone) return;
    before.forEach((edge, j) => {
      if (edge === null || after[j] === null) return;
      const years = j < 2 ? HEALTHY_YEARS : OFF_YEARS;
      const line = scale.priced!.lines.find(line => line.years === years && line.away === (j % 2 ? 1 : -1))!;
      // The nearer stored age alone would miss the healthy line by 0.06 years and the off line by 0.15.
      expect(Math.abs(lone.cost(line.value) - years), [key, sex, age + 1, line.value].join(" ")).toBeLessThan(j < 2 ? 0.025 : 0.06);
      lines++;
    });
  });
  expect(lines).toBeGreaterThan(300);
});

it("never finds a cost that falls again further from the healthy band", () => {
  for (const { key, sex, age, edges: [from, to], span, name } of entries()) {
    const lone = loneCost(key, age, sex)!;
    for (const [edge, end] of [[from, span[0]], [to, span[1]]] as [number | null, number][]) {
      if (edge === null) continue;
      let last = 0;
      for (let j = 0; j <= 24; j++) {
        const cost = lone.cost(edge + (end - edge) * j / 24);
        if (Number.isNaN(cost)) break;
        expect(cost, name).toBeGreaterThanOrEqual(last - 1e-9);
        last = cost;
      }
    }
  }
});

it("finds the engine free on the side each target declares better", () => {
  for (const [key, zone] of Object.entries(keys)) {
    const side = model.targets[key as keyof typeof model.targets] as { better_region?: { above?: unknown; below?: unknown } };
    if (!side.better_region) continue;
    const free = side.better_region.above !== undefined ? 1 : 0;
    for (const sex of sexes) for (const edges of zone[sex]) if (edges) expect(edges[free], key).toBeNull();
  }
});

it("accounts for every single-value signal target: probed, or drawn by its target alone", () => {
  const unprobed = Object.entries(model.targets as Record<string, { role: string; bar: number[] | null; edges?: unknown[]; choices?: unknown }>)
    .filter(([key, spec]) => spec.role === "signal" && spec.bar && !spec.choices && spec.edges?.[0] === spec.edges?.[1] && !(key in keys))
    .map(([key]) => key).sort();
  // A new key lands here until it gets a seed in the probe or is left to its target on purpose.
  expect(unprobed).toEqual(["cac", "chair", "delayed", "fev1", "floor_rise", "gait", "gait_speed", "grip", "k6", "knee",
    "meal_density", "omega_3_index", "oral_rating", "phq9", "pulse", "pushups_max", "triglycerides", "vo2", "vo2_peak", "weight_loss", "whtr"]);
  expect(zones.model).toBe(model.version);
});

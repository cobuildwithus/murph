import { releasedGroups, visibleRevisions, factor, clamp } from "./daily";
import { stepCapacity } from "./combine";
import {
  between,
  catalog,
  contrast,
  publishedLogEffect,
  curveAt,
  dated,
  eligible,
  interp,
  distance,
  model,
  lookup,
  number,
  percentile,
  pick,
  rowDay,
  shrink,
  refs,
  swappedNumber,
  type FactorSwap,
  type MemberEvidence,
  type Observation,
  type Rows,
  type Scalar,
  type Sex,
} from "./model";
import { restrictions } from "./observations";

function peakOxygen(data: MemberEvidence, at: string, inputs: Record<string, unknown>) {
  const vo = dated(data, "vo2", at, 180).filter((r) => between(number(r.value), 8, 100));
  const cpet = vo.filter((r) => r.method === "lab_cpet");
  const watch = vo.filter(
    (r) =>
      r.method === "device_estimate" &&
      ["apple", "garmin"].includes(String(r.source)) &&
      distance(at, rowDay(r)) <= 42,
  );
  const vendors = [...new Set(watch.map((r) => String(r.source)))]
    .sort()
    .filter((s) => new Set(watch.filter((r) => r.source === s).map(rowDay)).size >= 2);
  const vendor = vendors.includes(String(data.profile.preferred_source))
    ? data.profile.preferred_source
    : vendors[0];
  const peak = number(pick(cpet.length ? cpet : watch.filter((r) => r.source === vendor), "value"));
  if (peak !== null) {
    inputs.vo2_peak = peak / 3.5;
    inputs.vo2_method = cpet.length ? "cpet" : "watch";
    inputs.vo2_instrument = cpet.length ? "lab_cpet" : String(vendor);
  }
}
function floorAndBalance(
  tests: Observation[],
  age: number,
  inputs: Record<string, unknown>,
  proxy: Record<string, number>,
  legacy: boolean,
) {
  for (const [test, key, u] of [
    ["sit_and_rise", "floor_rise", "points"],
    ["floor_rise", "floor_rise", "points"],
    ["one_leg_balance", "balance", "s"],
  ]) {
    if (!legacy && test === "floor_rise") continue;
    const aliases = legacy
      ? [test]
      : key === "floor_rise"
        ? ["sit_and_rise", "floor_rise"]
        : ["one_leg_balance", "single_leg_balance"];
    let matches = tests.filter((r) => aliases.includes(String(r.test)) && r.unit === u);
    if (!legacy) {
      const latest = matches.map(rowDay).sort().at(-1);
      matches = matches.filter((r) => rowDay(r) === latest);
    }
    if ((legacy ? tests.filter((r) => r.test === test) : matches).some((r) => r.verified === "self"))
      proxy[key] = model.feeds.self_test_quality;
    const v = number(pick(matches, "value"));
    if (!between(v, 0, 10)) continue;
    if (key === "floor_rise") {
      inputs[key] = v;
      if (
        !legacy &&
        age >= 51 &&
        matches.every((r) => r.verified !== "self" && r.completed_protocol === true)
      )
        inputs.observed_floor = true;
    } else if (v === 10) inputs[key] = "pass";
    else if (
      !legacy &&
      matches.every((r) => r.eyes_open === true && r.attempts === 3 && r.completed_protocol === true)
    )
      inputs[key] = "fail";
  }
}

function performance(
  data: MemberEvidence,
  at: string,
  age: number,
  sex: Sex,
  inputs: Record<string, unknown>,
  proxy: Record<string, number>,
  legacy: boolean,
) {
  peakOxygen(data, at, inputs);
  const released = legacy
    ? dated(data, "fitness_tests", at, 49)
    : visibleRevisions(data.fitness_tests ?? [], at, (r) => [
        r.test,
        r.session_id ?? "",
        r.side ?? "",
      ]).filter(
        (r) =>
          distance(at, rowDay(r)) <= model.policy.protocol.combine_days &&
          ["final", "amended", "corrected"].includes(String(r.status ?? "final")),
      );
  const tests = released.filter(
    (r) =>
      ["video", "coach", "self"].includes(String(r.verified)) &&
      r.protocol === "murph-combine-v1" &&
      !r.pain_or_stop,
  );
  const hands = new Map<string, { date: string; left: number[]; right: number[] }>();
  for (const r of tests) {
    const v = number(r.value);
    if (
      ["grip", "grip_strength", "grip_max"].includes(String(r.test)) &&
      r.equipment === "dynamometer" &&
      r.unit === "kg" &&
      (r.side === "left" || r.side === "right") &&
      between(v, 1, 100)
    ) {
      const date = rowDay(r),
        id = JSON.stringify([date, r.session_id ?? ""]);
      const hand = hands.get(id) ?? { date, left: [], right: [] };
      hand[r.side].push(v);
      hands.set(id, hand);
    }
  }
  floorAndBalance(tests, age, inputs, proxy, legacy);
  const completeHands = [...hands.entries()].filter(([, h]) => h.left.length && h.right.length);
  const grip = number(
    pick(
      completeHands.map(([, h]) => ({
        date: h.date,
        value: (Math.max(...h.left) + Math.max(...h.right)) / 2,
      })),
      "value",
    ),
  );
  const latestDay = completeHands
    .map(([, h]) => h.date)
    .sort()
    .at(-1);
  const latestSessions = new Set(completeHands.filter(([, h]) => h.date === latestDay).map(([id]) => id));
  const qs = curveAt(age, model.grip_ref[sex], (r) => r);
  if (grip !== null && qs) {
    if (
      tests.some(
        (r) =>
          (legacy || latestSessions.has(JSON.stringify([rowDay(r), r.session_id ?? ""]))) &&
          r.verified === "self" &&
          ["grip", "grip_max", "grip_strength"].includes(String(r.test)),
      )
    )
      proxy.grip = model.feeds.self_test_quality;
    inputs.grip = grip - qs[2];
    return { grip, qs };
  }
  return null;
}

function methodWeight(k: string, inputs: Record<string, unknown>, legacy: boolean) {
  const f = catalog[k];
  const method = f.method_key && String(inputs[f.method_key]);
  return !legacy && k === "vo2_peak" && method === "step"
    ? model.projection.step_vo2.quality
    : method
      ? f.method_weights?.[method]
      : 1;
}

function studyWeight(k: string, age: number, observedFloor: unknown, legacy: boolean) {
  let shrinkage = (!legacy && lookup(model.display_weights, k)) || catalog[k].shrinkage;
  if (!legacy && age < 51 && ["balance", "floor_rise"].includes(k)) shrinkage *= 0.65;
  if (!legacy && age < 51 && k === "grip") shrinkage = interp(age, [35, 51], [0.62, 0.32]);
  if (!legacy && k === "floor_rise" && observedFloor) shrinkage = 0.18;
  return shrinkage;
}

function publishedCurves(
  age: number,
  inputs: Record<string, unknown>,
  excluded: Set<string>,
  legacy: boolean,
) {
  const result: Rows = {};
  for (const k of model.optional) {
    const f = catalog[k],
      v = inputs[k];
    if (
      !f ||
      excluded.has(k) ||
      (typeof v !== "number" && typeof v !== "string") ||
      (f.age_range &&
        !(!legacy && age >= 20 && age < 51 && ["floor_rise", "balance"].includes(k)) &&
        !between(age, f.age_range[0], f.age_range[1])) ||
      Object.entries(f.requires ?? {}).some(([key, value]) => inputs[key] !== value)
    )
      continue;
    const weight = methodWeight(k, inputs, legacy);
    if (weight == null) continue;
    const shrinkage = studyWeight(k, age, inputs.observed_floor, legacy);
    const effect = publishedLogEffect(f, v, age, inputs.sex, shrinkage * weight);
    if (effect === null) continue;
    let target: Scalar;
    if (f.curve.bounds) target = f.curve.bounds.slice().sort((a, b) => contrast(f, a)! - contrast(f, b)!)[0];
    else target = f.curve.rows!.reduce((a, b) => (a.ratio <= b.ratio ? a : b)).value;
    result[k] = {
      value: v,
      unit: f.unit,
      years: effect,
      quality: shrinkage,
      percentile: null,
      target,
      grade: f.grade,
      reference: "published cohort",
      source: f.source,
      target_source: "Lowest modeled contrast within the published range",
    };
  }
  return result;
}
function coreExclusions(core: Rows) {
  const { priority_groups: groups, suppresses } = model.overlap;
  const excluded = new Set<string>();
  for (const [owned, keys] of [
    [core.sleep, groups.sleep],
    [core.steps || core.activity || core.hip_minutes || core.zone_intensity, groups.volume],
    [core.non_hdl, groups.atherogenic_lipids],
    [core.gait || core.knee, groups.function],
    [core.fibre, ["fibre", ...suppresses.fibre, "diet_pattern"]],
  ] as const)
    if (owned) keys.forEach((k) => excluded.add(k));
  return excluded;
}
function questionnaireInputs(
  data: MemberEvidence,
  at: string,
  ci: Observation[],
  inputs: Record<string, unknown>,
  proxy: Record<string, number>,
) {
  const checked = ci.filter((r) => r.method_verified === true && distance(at, rowDay(r)) <= 90);
  for (const k of model.optional) inputs[k] = pick(checked, k);
  for (const k of model.overlap.absolute_log_caps.food.factors) {
    const v = number(
      pick(
        ci.filter((r) => r.food_proxy === k && distance(at, rowDay(r)) <= model.policy.protocol.food_days),
        "food_value",
      ),
    );
    if (
      v !== null &&
      inputs[k] == null &&
      !data.profile.eating_disorder &&
      !(Array.isArray(data.profile.conditions) && data.profile.conditions.includes("eating_disorder"))
    ) {
      inputs[k] = v;
      proxy[k] = model.feeds.food_proxy_quality;
    }
  }
  for (const k of ["nonexerciser", "traditional_sauna", "stable_ldl"]) inputs[k] = pick(ci, k);
}
function addStepCapacity(
  data: MemberEvidence,
  at: string,
  age: number,
  sex: Sex,
  inputs: Record<string, unknown>,
  core: Rows,
  limited: boolean,
) {
  if (!limited && !restrictions(data.profile).pulse && inputs.vo2_peak == null && !core.vo2) {
    const value = stepCapacity(data, at, age, sex);
    if (value !== null) {
      inputs.vo2_peak = value / model.policy.protocol.met_oxygen;
      inputs.vo2_method = "step";
      inputs.vo2_instrument = "step";
    }
  }
}

function centerPublishedLipids(result: Rows, age: number, sex: Sex) {
  for (const k of ["ldl_c", "lpa"] as const) {
    const row = result[k];
    if (!row) continue;
    const median = curveAt(age, model.extra_ranks[k][sex], (r) => [r[2]])?.[0];
    const ref = median !== undefined ? contrast(catalog[k], median) : null;
    if (ref !== null) row.years = row.quality * (contrast(catalog[k], row.value)! - ref);
  }
}

function describeCapacity(result: Rows, inputs: Record<string, unknown>, age: number, sex: Sex) {
  const vo = result.vo2_peak;
  // Which test or watch gave the number. It scores nothing.
  if (vo && inputs.vo2_instrument) vo.instrument = String(inputs.vo2_instrument);
  if (vo && inputs.vo2_method === "step")
    Object.assign(vo, {
      grade: "C, checked recovery-pulse estimate",
      source: "https://doi.org/10.3390/app12031371",
      quality: vo.quality * model.projection.step_vo2.quality,
    });
  const qs = vo && curveAt(age, refs.vo2.ref[sex], (r) => r.q);
  if (qs) {
    vo.percentile = percentile(Number(vo.value) * 3.5, qs);
    vo.reference = "NHANES eligible submaximal treadmill estimate, measurement proxy";
  }
}

function pushupFactor(
  data: MemberEvidence,
  at: string,
  age: number,
  sex: Sex,
  core: Rows,
  result: Rows,
  multiplier: number,
  swap?: FactorSwap,
) {
  if (
    between(age, 20, 50) &&
    !["grip", "floor_rise", "balance", "gait", "gait_speed", "knee"].some((k) => result[k] || core[k])
  ) {
    const rows = releasedGroups(data.fitness_tests ?? [], at, (r) => r.test)
      .flat()
      .filter(
        (r) =>
          r.test === "pushups_max" &&
          r.protocol === "murph-combine-v1" &&
          distance(at, rowDay(r)) <= model.policy.protocol.combine_days,
      );
    const latest = rows.map(rowDay).sort().at(-1),
      group = rows.filter((r) => rowDay(r) === latest),
      n = number(group[0]?.value);
    if (
      between(n, 0, 300) &&
      Number.isInteger(n) &&
      group.every(
        (r) =>
          number(r.value) === n &&
          eligible(r, at) &&
          !r.partial &&
          !r.pain_or_stop &&
          ["final", "amended", "corrected"].includes(String(r.status ?? "final")) &&
          r.variant === "toes" &&
          r.unit === "reps" &&
          ["coach", "video", "self"].includes(String(r.verified)),
      )
    ) {
      const q = 0.045 * (group.some((r) => r.verified === "self") ? 0.65 : 1) * (sex === "2" ? 0.65 : 1);
      const value = swappedNumber(swap, "pushups_max", n);
      result.pushups_max = factor(
        "pushups_max",
        value,
        "reps",
        null,
        (multiplier * q * Math.log(0.04) * (clamp(value, 10, 41) - 25)) / 31,
        q,
        "C, occupational cardiovascular event transfer",
        "https://pubmed.ncbi.nlm.nih.gov/30768197/",
      );
    }
  }
}

function replacePublishedInput(inputs: Record<string, unknown>, grip: ReturnType<typeof performance>, swap?: FactorSwap) {
  if (!swap || inputs[swap.key] == null) return;
  if (swap.key === "grip" && grip && typeof swap.value === "number") {
    grip.grip = swap.value;
    inputs.grip = grip.grip - grip.qs[2];
  } else inputs[swap.key] = swap.value;
}

export function published(
  data: MemberEvidence,
  at: string,
  age: number,
  sex: Sex,
  core: Rows,
  ci: Observation[],
  labs: Record<string, number | null>,
  legacy = false,
  swap?: FactorSwap,
) {
  const inputs: Record<string, unknown> = { sex: sex === "1" ? "male" : "female" };
  const proxy: Record<string, number> = {};
  questionnaireInputs(data, at, ci, inputs, proxy);
  const { absolute_log_caps: caps } = model.overlap;
  const limited = Boolean(restrictions(data.profile).restricted);
  const grip = limited ? null : performance(data, at, age, sex, inputs, proxy, legacy);
  if (limited) for (const k of caps.conditioning.factors) delete inputs[k];
  delete inputs.lifting; // The core has already compared sessions, verified days and reports.
  if (core.vo2) delete inputs.vo2_peak;
  if (between(labs.ldl, 0, 700)) inputs.ldl_c = labs.ldl;
  if (between(labs.lpa, 0, 700)) inputs.lpa = labs.lpa;
  if (!legacy) addStepCapacity(data, at, age, sex, inputs, core, limited);
  replacePublishedInput(inputs, grip, swap);
  const excluded = coreExclusions(core);
  const multiplier = model.policy.years_per_published_log_unit * shrink(age) * model.strength;
  const result = publishedCurves(age, inputs, excluded, legacy);
  limitOverlap(result, {}, multiplier, legacy);
  if (!legacy) centerPublishedLipids(result, age, sex);
  for (const [k, q] of Object.entries(proxy))
    if (result[k]) {
      result[k].years *= q;
      result[k].quality *= q;
      result[k].reference += "; member-reported proxy";
    }
  limitOverlap(result, core, multiplier, legacy);
  for (const row of Object.values(result)) row.years *= multiplier;
  describeCapacity(result, inputs, age, sex);
  if (result.grip && grip)
    Object.assign(result.grip, {
      value: grip.grip,
      reference: "2011–12 NHANES bilateral grip",
      target_source: "2011–12 NHANES grip upper decile",
      unit: "kg, mean hand maximum",
      percentile: percentile(grip.grip, grip.qs),
      target: grip.qs.at(-1),
    });
  if (!legacy && !limited) pushupFactor(data, at, age, sex, core, result, multiplier, swap);
  return result;
}

function limitOverlap(result: Rows, core: Rows, multiplier: number, legacy: boolean) {
  const { absolute_log_caps: caps, priority_groups: groups, suppresses } = model.overlap;
  for (const family of Object.values(groups))
    for (const k of family.filter((k) => result[k]).slice(1)) delete result[k];
  for (const [owner, keys] of Object.entries(suppresses))
    if (result[owner]) keys.forEach((k) => delete result[k]);
  const retained = {
    conditioning: ["activity", "pulse", "hip_minutes", "steps", "knee", "gait", "vo2", "running", "lifting"],
    food: ["fibre"],
    lipids: ["non_hdl"],
  };
  for (const family of ["conditioning", "food", "lipids"] as const) {
    const cap = caps[family],
      remaining = Math.max(
        0,
        (family === "conditioning" && !legacy ? model.conditioning_cap : cap.max_abs_log) -
          retained[family].reduce((s, k) => s + Math.abs(core[k]?.years ?? 0) / multiplier, 0),
      );
    const used = cap.factors.reduce((s, k) => s + Math.abs(result[k]?.years ?? 0), 0);
    if (used > remaining) for (const k of cap.factors) if (result[k]) result[k].years *= remaining / used;
  }
}

import {
  ambiguousBirthYear,
  between,
  calendarAge,
  day,
  distance,
  hasKnownCardiovascularDisease,
  interp,
  lookup,
  model,
  pick,
  rowDay,
  YEAR,
  sumYears,
  unique,
  type FactorSwap,
  type MemberEvidence,
  type Observation,
  type Rows,
  type Scalar,
  type Sex,
} from "./model";
import { habitQuestionsV1 } from "@murphai/contracts";
import { habitDays, habitSpec } from "./habit-catalog";
import { clamp, factor } from "./daily";

const cov = model.coverage,
  evidence = model.evidence;
type Source = { row: Observation; value: unknown };
type Group = { date: string; revision: number; release: string; sources: Source[] };
type Order = Omit<Group, "sources">;
function compareOrder(a: Order, b: Order) {
  return a.date.localeCompare(b.date) || a.revision - b.revision || a.release.localeCompare(b.release);
}
function instrumentOrder(row: Observation, at: string, days?: number | null, coverage = false): Order | null {
  const date = day(row.date);
  if (!date || date !== row.date || date > at || (days != null && distance(at, date) > days)) return null;
  const end = day(row.superseded_on);
  if (end && end === row.superseded_on && end <= at) return null;
  const releases = [row.reported_at, row.received_at].filter(v => v != null);
  if (releases.some(v => !day(v) || day(v) !== v || day(v) > at)) return null;
  const revision = row.revision === undefined ? 0 : row.revision;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) return null;
  const release = coverage ? (releases.map(day).sort().at(-1) ?? date) : "";
  return { date, revision, release };
}

function collect(groups: Map<string, Group>, key: string, order: Order, source: Source, swap?: FactorSwap) {
  if (swap?.key === key && source.value != null) source = { ...source, value: swap.value };
  const prev = groups.get(key);
  const cmp = prev ? compareOrder(order, prev) : 1;
  if (cmp > 0) groups.set(key, { ...order, sources: [source] });
  else if (prev && !cmp) prev.sources.push(source);
}

function observations(data: MemberEvidence, at: string, swap?: FactorSwap) {
  const groups = new Map<string, Group>();
  for (const family of ["extensions", "checkins"] as const)
    for (const row of data[family] ?? []) {
      const key = family === "extensions" ? row.key : row.topic;
      if (typeof key !== "string") continue;
      const coverage = lookup(cov.factors, key);
      const days = coverage?.days ?? habitDays(key);
      if (days === undefined) continue;
      const order = instrumentOrder(row, at, days, !!coverage);
      if (!order) continue;
      let value = family === "extensions" ? row.value : row.answer;
      if (value == null && row.form === "murph-habits-v1")
        value = lookup(habitSpec(key)?.legacy_interpretation ?? {}, row._legacy_option) ?? null;
      collect(groups, key, order, { row, value }, swap);
    }
  return groups;
}
function validStatus(row: Observation) {
  return !row.retracted && !row.invalid && !row.partial &&
    ["final", "amended", "corrected"].includes(String(row.status === undefined ? "final" : row.status));
}
function matches(row: Observation, spec: { unit: string; protocol: string }) {
  return row.unit === spec.unit && row.protocol === spec.protocol && !row.comparator && validStatus(row);
}
function instrumentEligible(key: string, profile: Observation, conditions: unknown[], row: Observation) {
  if ((key === "k6" && row.items_completed !== 6) || (key === "delayed" && row.items_completed !== 3))
    return false;
  if (
    key === "chair" &&
    (profile.wheelchair || profile.adapted_mobility || conditions.includes("wheelchair_user"))
  )
    return false;
  if (
    key === "cac" &&
    (row.source !== "clinical_report" ||
      row.asymptomatic !== true ||
      row.known_cvd !== false ||
      hasKnownCardiovascularDisease(profile))
  )
    return false;
  return true;
}

function coveredValue(key: string, group: Group, profile: Observation) {
  const spec = lookup(cov.factors, key)!;
  const conditions = Array.isArray(profile.conditions) ? profile.conditions : [];
  return unique(
    group.sources.map(({ row, value }) => {
      const v = typeof value === "boolean" && spec.unit === "yes=1" ? Number(value) : value;
      if (
        typeof v !== "number" ||
        !between(v, spec.bounds[0], spec.bounds[1]) ||
        (spec.integer && !Number.isInteger(v)) ||
        !matches(row, spec)
      )
        return null;
      if (!instrumentEligible(key, profile, conditions, row)) return null;
      return v;
    }),
  );
}
function coverageContrast(key: string, v: number, age: number, sex: Sex) {
  const spec = lookup(cov.factors, key)!;
  if ("ratios" in spec) {
    const i = v === 0 ? 0 : Math.max(1, spec.cutpoints.filter((x) => x <= v).length - 1);
    return Math.log(spec.ratios[i]);
  }
  const center = 25 + 10 * Math.floor((Math.floor(age) - 20) / 10);
  const refs = spec.refs[sex];
  if (!refs.some((r) => r[0] === center)) return null;
  const near = refs.filter((r) => Math.abs(r[0] - center) <= 10);
  return (
    (spec.beta *
      ((spec.transform === "log1p" ? Math.log1p(v) : v) -
        interp(
          age,
          near.map((r) => r[0]),
          near.map((r) => r[1]),
        ))) /
    spec.sd
  );
}
type Terms = Record<string, { value: Scalar; log: number; family: string }>;
function constrain(terms: Terms, keys: string[], available: number) {
  const used = sumYears(keys.map((k) => Math.abs(terms[k].log)));
  if (used > available) for (const k of keys) terms[k].log *= available / used;
}
function constrainFamilies(
  terms: Terms,
  families: Record<string, { cap: number; reserve: string[]; fraction?: number }>,
  base: Rows,
  scale: number,
) {
  for (const [family, budget] of Object.entries(families)) {
    const used =
      (sumYears(budget.reserve.map((k) => Math.abs(base[k]?.years ?? 0))) / scale) * (budget.fraction ?? 1);
    constrain(
      terms,
      Object.keys(terms).filter((k) => terms[k].family === family),
      Math.max(0, budget.cap - used),
    );
  }
}
function coverage(
  data: MemberEvidence,
  groups: Map<string, Group>,
  rows: Rows,
  age: number,
  sex: Sex,
  scale: number,
  reasons: Record<string, string>,
) {
  const rating = groups.get("oral_rating"),
    teeth = groups.get("edentulous");
  if (
    rating &&
    teeth &&
    coveredValue("oral_rating", rating, data.profile) !== null &&
    coveredValue("edentulous", teeth, data.profile) === 1
  ) {
    for (const k of [
      ...(rating.date <= teeth.date ? ["oral_rating"] : []),
      ...(teeth.date <= rating.date ? ["edentulous"] : []),
    ]) {
      groups.delete(k);
      reasons[k] = "Conflicting dentition reports; use one consistent current assessment.";
    }
  }
  const terms: Terms = {};
  for (const k of cov.priority) {
    const g = groups.get(k);
    if (!g) continue;
    const spec = lookup(cov.factors, k)!,
      v = coveredValue(k, g, data.profile);
    if (v === null || age < spec.min_age || age >= spec.max_age + 1) {
      reasons[k] = "Measurement, population or protocol outside supported comparison.";
      continue;
    }
    if (
      rows[k] ||
      lookup(cov.suppress, k)?.some((b) => rows[b]) ||
      (k === "edentulous" && terms.oral_rating)
    ) {
      reasons[k] = "A more specific measurement already owns this comparison.";
      continue;
    }
    const log = coverageContrast(k, v, age, sex);
    if (log === null) {
      reasons[k] = "Development survey lacks a matching age and sex reference.";
      continue;
    }
    terms[k] = {
      value: v,
      log: clamp(log * spec.weight, -cov.individual_log_cap, cov.individual_log_cap),
      family: spec.family,
    };
  }
  constrainFamilies(terms, cov.families, rows, scale);
  constrain(terms, Object.keys(terms), cov.joint_log_cap);
  for (const [k, t] of Object.entries(terms)) {
    const s = lookup(cov.factors, k)!;
    rows[k] = factor(k, t.value, s.unit, null, t.log * scale, s.weight, s.grade, s.source);
  }
}
interface Study {
  family: string;
  protocol: string;
  unit: string;
  source: string;
  requires: Record<string, boolean>;
  ratio: Record<string, number> | number[][];
  ratio_overrides?: Record<string, Record<string, number>>;
  bounds?: number[];
  whole?: boolean;
  half_open?: boolean;
}
function studyRatio({ row, value }: Source, s: Study, sex: unknown) {
  if (
    !matches(row, s) ||
    row.source !== s.source ||
    Object.entries(s.requires).some(([k, v]) => row[k] !== v)
  )
    return null;
  if (!Array.isArray(s.ratio))
    return lookup(lookup(s.ratio_overrides ?? {}, sex) ?? {}, value) ?? lookup(s.ratio, value) ?? null;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (s.whole && !Number.isInteger(value)) ||
    (s.bounds && !between(value, s.bounds[0], s.bounds[1]))
  )
    return null;
  return s.ratio.find(([lo, hi]) => lo <= value && (s.half_open ? value < hi : value <= hi))?.[2] ?? null;
}
function contextValue(groups: Map<string, Group>, key: string) {
  const group = groups.get(key);
  if (!group) return null;
  const spec = lookup(evidence.factors, key) ?? { protocol: key + "_v1", unit: "category", source: "questionnaire" };
  return unique(group.sources.map(({ row, value }) =>
    matches(row, spec) && row.source === spec.source && typeof value === "string" ? value : null));
}

export function reportedLifting(data: MemberEvidence, at: string, age: number, ci: Observation[]) {
  const key = "lifting_frequency";
  const [min, max] = habitQuestionsV1.lifting_frequency.ages;
  if (age >= min && age < max + 1 && !ambiguousBirthYear(data.profile, at, min)) {
    const checkins = data.checkins?.filter(row => row.topic === key);
    if (checkins?.length) {
      const code = contextValue(observations({ profile: data.profile, checkins }, at), key);
      if (code != null) return code;
    }
  }
  return pick(ci.filter(row => row.method_verified === true &&
    distance(at, rowDay(row)) <= model.policy.protocol.check_valid_days), "lifting");
}

function deriveStudies(groups: Map<string, Group>, swap?: FactorSwap) {
  for (const [key, rule] of Object.entries(evidence.derivations)) {
    const primary = groups.get(rule.inputs[0]);
    if (!primary) continue;
    const order = rule.inputs.reduce((latest, k) => {
      const group = groups.get(k);
      return group && compareOrder(group, latest) > 0 ? group : latest;
    }, primary);
    const inputs = rule.inputs.map(k => contextValue(groups, k));
    const value = inputs.includes(null) ? null : lookup(rule.codes, inputs.join("|")) ?? null;
    const { unit, protocol, source, family } = lookup(evidence.factors, key)!;
    collect(groups, key, order, { row: { unit, protocol, source, ...(family === "tobacco" && { lifetime_other_tobacco: false }) }, value }, swap);
  }
}

function diseaseContext(data: MemberEvidence, base: Rows, at: string) {
  const rule = evidence.attestations.free_of_cvd_and_cancer;
  const excluded = (v: unknown) => Array.isArray(v) && v.some(code => rule.exclude_conditions.includes(code));
  if (data.profile.free_of_cvd_and_cancer === false || excluded(data.profile.conditions)) return false;
  let newest: Order | null = null;
  let values: (boolean | null)[] = [];
  const checkins = data.checkins ?? [];
  for (const row of checkins) {
    const order = instrumentOrder(row, at);
    if (!order) continue;
    const valid = validStatus(row) && !row.sick && !row.acute_illness;
    if (valid && excluded(row.conditions)) return false;
    if (!("serious_disease" in row)) continue;
    const cmp = newest ? compareOrder(order, newest) : 1;
    if (cmp < 0) continue;
    if (cmp > 0) values = [];
    newest = order;
    values.push(valid && typeof row.serious_disease === "boolean" ? !row.serious_disease : null);
  }
  if (checkins.some(row => "serious_disease" in row)) return unique(values);
  const value = base[rule.core]?.value;
  return value === rule.allow ? true : value === rule.deny ? false : null;
}

function attested(key: string, spec: Study, row: Observation, groups: Map<string, Group>,
  disease: boolean | null, data: MemberEvidence, base: Rows) {
  const result = { ...row };
  for (const field of Object.keys(spec.requires)) {
    const rule = lookup(evidence.attestations, field);
    if (!rule) continue;
    if ("core" in rule) {
      if (disease === false || (disease === true && !(field in result))) result[field] = disease;
    } else if (groups.has(rule.input)) {
      const value = contextValue(groups, rule.input);
      const derived = Object.entries(rule).find(([code]) => code === value)?.[1];
      const attestation = typeof derived === "boolean" ? derived : null;
      if (field === "lifetime_other_tobacco") {
        if (value !== "never_tobacco" && key === "passive_smoke") result[field] = null;
        else if (base.smoking?.value === 0 && !(field in result)) result[field] = attestation;
      } else if (attestation !== true || !(field in result)) result[field] = attestation;
    } else if (field === "postmenopausal" && !(field in result)) result[field] = data.profile[field];
  }
  return result;
}

type EvidenceFactor = (typeof evidence.factors)[keyof typeof evidence.factors];
function ownerFraction(key: string, spec: EvidenceFactor, rows: Rows) {
  if (rows[key]) return 0;
  if (!habitSpec(key) || "keep_owner_rule" in spec) return spec.suppress.some(k => rows[k]) ? 0 : 1;
  let fraction = 1;
  for (const owner of spec.suppress) {
    const row = rows[owner];
    if (!row || row.lifting_category === "never" || row.value === lookup(evidence.owner_reference, owner) ||
      (row.years === 0 && !row.current_years)) continue;
    const retained = "retained_log_fraction" in spec ? lookup(spec.retained_log_fraction, owner) : undefined;
    fraction = Math.min(fraction, retained ?? 0);
  }
  return fraction;
}

export const exclusiveStudyReason = "Overlapping or contradictory measurements share one comparison.";

function studyLogTerm(key: string, spec: EvidenceFactor, ratio: number, fraction: number, rows: Rows, scale: number) {
  const cap = evidence.individual_log_cap;
  const weighted = Math.log(ratio) * spec.weight;
  const usual = clamp(weighted * fraction, -cap, cap);
  if (usual >= 0 || !rows.lifting || !spec.suppress.includes("lifting")) return usual;
  const { lifting, ...otherOwners } = rows;
  const withoutLifting = Math.max(-cap, weighted * ownerFraction(key, spec, otherOwners));
  return Math.min(usual, withoutLifting + Math.max(0, -lifting.years) / scale);
}

function resolveExclusiveStudies(terms: Terms, groups: Map<string, Group>, reasons: Record<string, string>) {
  for (const group of evidence.exclusive_groups) {
    const keys = group.filter((k) => terms[k]);
    if (keys.length < 2) continue;
    let winner: string | undefined = keys.find((k) => terms[k].log !== 0) ?? keys[0];
    if (terms[keys[0]].family === "tobacco") {
      const latest = keys
        .map((k) => groups.get(k)!.date)
        .sort()
        .at(-1);
      let current = keys.filter((k) => groups.get(k)!.date === latest);
      if (current.includes("passive_smoke") && current.every(k => k === "passive_smoke" || terms[k].value === "never_tobacco"))
        current = ["passive_smoke"];
      winner =
        current.length > 1 && current.some((k) => terms[k].value !== "never_tobacco")
          ? undefined
          : current[0];
    }
    if (terms[keys[0]].family === "oral") winner = keys[0];
    if (terms[keys[0]].family === "social") {
      let eligible = keys;
      if (keys.includes("visits_household") && keys.includes("living_alone")) {
        const joint = groups.get("visits_household")!.date,
          solo = groups.get("living_alone")!.date;
        if (
          String(terms.visits_household.value).endsWith("_alone") !== (terms.living_alone.value === "yes") &&
          solo >= joint
        )
          eligible = keys.filter((k) => k !== "visits_household" && (k !== "living_alone" || solo !== joint));
      }
      winner = eligible[0];
    }
    for (const k of keys)
      if (k !== winner) {
        delete terms[k];
        reasons[k] = exclusiveStudyReason;
      }
  }
}

function studyExclusion(
  key: string,
  at: string,
  fraction: number,
  disease: boolean | null,
  s: EvidenceFactor,
  data: MemberEvidence,
  rows: Rows,
  age: number,
) {
  let reason = "";
  if (fraction === 0) reason = "An existing factor owns the comparison.";
  else if (age < s.ages[0] || age >= s.ages[1] + 1 || (habitSpec(key) && ambiguousBirthYear(data.profile, at, s.ages[0])))
    reason = "Outside the research age window.";
  else if ("sexes" in s && !s.sexes.some((sex) => sex === String(data.profile.sex).toLowerCase()))
    reason = "The study did not show a clear comparison in this group.";
  else if (
    "exclude_conditions" in s &&
    (s.exclude_conditions.some(
      (c) => Array.isArray(data.profile.conditions) && data.profile.conditions.includes(c),
    ) ||
      disease === false)
  )
    reason = "The study enrolled people without known heart disease or cancer.";
  else if (s.family === "tobacco" && rows.smoking && ![0, "never"].includes(rows.smoking.value))
    reason = "The cigarette history conflicts with an exclusive product history.";
  else if (
    s.family === "motion" &&
    (["wheelchair", "adapted_mobility", "pem", "exercise_restriction"].some((key) => data.profile[key]) ||
      (Array.isArray(data.profile.conditions) && data.profile.conditions.includes("wheelchair_user")))
  )
    reason = "The study lacks a matching adapted-mobility comparison.";
  return reason;
}

function studySource(spec: EvidenceFactor, value: Scalar) {
  const source = "option_sources" in spec ? lookup(spec.option_sources, value) : undefined;
  return source ?? ("url" in spec ? spec.url : "https://pubmed.ncbi.nlm.nih.gov/" + spec.pmid + "/");
}

function latestNegativeMenopause(groups: Map<string, Group>) {
  const menopause = contextValue(groups, "menopause") === "yes" ? groups.get("menopause")?.date : null;
  return [...groups].flatMap(([key, g]) => {
    const spec = lookup(evidence.factors, key);
    if (!spec || !("postmenopausal" in spec.requires) || (menopause && menopause > g.date)) return [];
    return g.sources.some(({ row }) => row.postmenopausal === false && row.source === spec.source && matches(row, spec)) ? [g.date] : [];
  }).sort().at(-1);
}

export function studyFactors(
  data: MemberEvidence,
  at: string,
  rows: Rows,
  age: number,
  sex: Sex,
  reasons: Record<string, string>,
  swap?: FactorSwap,
) {
  const groups = observations(data, at, swap);
  if (!groups.size) return;
  const p = data.profile,
    birth = day(p.birth_date),
    anchor = day(p.age_as_of) || at;
  const candidate = birth
    ? calendarAge(birth, at).age
    : typeof p.age === "number"
      ? p.age + distance(at, anchor) / YEAR
      : age;
  const coverageAge = Math.abs(candidate - age) <= 0.051 ? candidate : age;
  coverage(
    data,
    groups,
    rows,
    coverageAge,
    sex,
    cov.years_per_log_unit * cov.strength * interp(coverageAge, cov.age_knots, cov.age_values),
    reasons,
  );
  const scale =
    interp(age, evidence.age_knots, evidence.age_values) * evidence.strength * evidence.years_per_log_unit;
  const terms: Terms = {};
  deriveStudies(groups, swap);
  const disease = diseaseContext(data, rows, at);
  const negativeMenopause = latestNegativeMenopause(groups);
  for (const [k, g] of groups) {
    const s = lookup(evidence.factors, k);
    if (!s) continue;
    if ("postmenopausal" in s.requires && (p.postmenopausal === false || (negativeMenopause && negativeMenopause >= g.date))) {
      reasons[k] = "This food comparison requires a consistent history of menopause.";
      continue;
    }
    const fraction = ownerFraction(k, s, rows);
    const reason = studyExclusion(k, at, fraction, disease, s, data, rows, age);
    if (reason) {
      reasons[k] = reason;
      continue;
    }
    const ratio = unique(g.sources.map(({ row, value }) => studyRatio({
      row: attested(k, s, row, groups, disease, data, rows), value,
    }, s, p.sex)));
    const v = unique(g.sources.map(r => r.value));
    if (ratio === null || (typeof v !== "string" && typeof v !== "number")) {
      reasons[k] = "Supply a consistent, released measurement matching the study protocol.";
      continue;
    }
    terms[k] = {
      value: v,
      log: studyLogTerm(k, s, ratio, fraction, rows, scale),
      family: s.family,
    };
  }
  resolveExclusiveStudies(terms, groups, reasons);
  const covered = Object.keys(terms).filter((key) =>
    lookup(evidence.factors, key)!.suppress.some((owner) => terms[owner]),
  );
  for (const key of covered) {
    delete terms[key];
    reasons[key] = "An existing factor owns the comparison.";
  }
  constrainFamilies(terms, evidence.families, rows, scale);
  const used = sumYears(evidence.coverage_keys.map((k) => Math.abs(rows[k]?.years ?? 0))) / scale;
  constrain(terms, Object.keys(terms), Math.max(0, evidence.joint_log_cap - used));
  for (const [k, t] of Object.entries(terms)) {
    const s = lookup(evidence.factors, k)!;
    rows[k] = {
      ...factor(
        k,
        t.value,
        s.unit,
        null,
        scale * t.log,
        s.weight,
        s.grade,
        studySource(s, t.value),
      ),
      reference: s.reference,
    };
  }
}

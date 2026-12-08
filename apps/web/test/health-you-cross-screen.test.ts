/**
 * Every screen of the Health "You" tab must tell a member the same thing about one lab result or row. This suite
 * builds views from three sources and runs `crossScreenViolations` over each:
 * 1. the synthetic reference personas the age model's parity suite holds, with made-up lab ranges, as the goldens
 *    are built;
 * 2. seeded, generated lab reports pushed through the real projection (`projectYouInputs`): ranges present, absent
 *    or unreadable, flags that agree or disagree, same-day copies, alias keys, SI units, worked-out values with newer
 *    parts, mixed reports, members under 18 and members of unknown sex, and every way Murph's own range meets what
 *    a lab printed (`EXERCISED`);
 * 3. the saved goldens the companion app reads.
 * A class listed in KNOWN is a contradiction found and not yet fixed; one in BY_DESIGN is accepted by the owner.
 * Any other class fails the suite, and so does a KNOWN class that no longer occurs, so a fix removes its entry.
 * Set CROSS_SCREEN_REPORT to a file path to write every finding.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createBrowserVaultQueryClient } from "@murphai/query/browser";
import { resolveLabResultMetricDefinition } from "@murphai/health-metrics";
import type { BrowserVaultReplica } from "@murphai/query/browser";
import { afterAll, describe, expect, it } from "vitest";
import { labReferenceBounds } from "../src/lib/health-wins/lab-inputs";
import { bundleSchema, type Bundle } from "../src/lib/health-you/contract";
import { labFlag, type YouInputs } from "../src/lib/health-you/evidence";
import { projectYouInputs } from "../src/lib/health-you/inputs";
import { buildViews } from "../src/lib/health-you/views";
import { crossScreenViolations, summarize, type Violation } from "./support/health-you-cross-screen";
import { clock, generated, personaInput, prng, type Case } from "./support/health-you-generated-labs";

/** Contradictions found and not yet fixed: class → where it comes from (paths under apps/web/src/lib/health-you). */
const KNOWN: Record<string, string> = {
  // The blood results list.
  "results.stale:no-comparable-value": "The replica gives no comparable value: a unit with a (calc) suffix, or a white count from a report-level specimen such as blood and urine.",
  "results.missing:no-comparable-value": "The same, with no older draw to show.",
  "results.stale:unit-not-listed": "A unit outside inputs.ts sourceLabUnits (a (calc) suffix, ng/dL, mIU/mL, million/uL) hides the newest draw.",
  "results.missing:unit-not-listed": "The same, so the result never lists (red cells, testosterone, free T4).",
  "results.missing:same-day-conflict": "Copies disagree on every day a result was drawn, so no value can be told and views.ts bloodViews lists none.",
  // A row against its result page.
  "row.reads-older-draw": "The engine reads an older draw when the newest is in a unit it cannot price (LDL in mmol/L); pricing it changes ages.",
  "row.shows-other-value": "The row's value and its page's value differ in text (any of the above).",
  "row.reads-older-draw:comparator": "The engine never prices a result printed with < or > (pricing it changes ages), so the row reads the draw before the one its page shows.",
  "row.shows-other-value:comparator": "The same, in the values the row and the page write.",
  "row.page-flagged-row-healthy": "The page flags the newest draw high or low while the row, priced from an older draw (see row.reads-older-draw), lists Healthy.",
  // Years against lists, and what the app adds up.
  "ios.flagged-keeping-you-young:older-draw": "The page's newest draw is flagged while the row reads an older one the engine can price (see row.reads-older-draw), so the row carries no labFlag.",
  "ios.flagged-years-green:older-draw": "The same row's years print green.",
  "rows.off-dot-costs-nothing:lab-flagged": "A result its lab flags past the model's off line, whose cost another reading carries (a creatinine beside a reported eGFR): the lab bar's off zone is a lone reading's.",
  "ios.healthy-aging-you": "A Healthy blood row with positive years (low-normal HbA1c) sits under Aging you on the blood sheet.",
  "rows.healthy-but-aging": "Model design, the other way: in the target band yet worse than average (former smoker, sleep).",
  "rows.healthy-but-aging:lab": "The same, for a lab row (low-normal HbA1c).",
  "rows.green-dot-costs-years": "The same rows: a green dot beside positive years.",
};
/** Accepted by the owner, or not a contradiction. */
const BY_DESIGN: Record<string, string> = {
  // The owner's call: a row's zones measure it against its target, its years against an average person of the
  // member's age and sex, so a reading below target but better than average lists Needs work with negative years.
  "rows.needs-work-but-young": "Below target but better than average: Needs work with negative years (steps, sleep).",
  "rows.needs-work-but-young:lab": "The same, for a lab row.",
  "ios.needs-work-keeping-you-young": "The same rows on the blood sheet, which sorts by the years' sign: a Needs work row with negative years and no lab flag sits under Keeping you young.",
  "known.lab-normal-needs-work":
    "A lab-normal result sits in green on its lab's range while the model charges a little, so the row lists Needs work.",
  "rows.needs-work-costs-nothing:lab-flagged": "A result its lab flags lists Needs work whatever the model charges.",
  "results.missing:text": "A text result (a screen, a pattern) has no number to list.",
  "results.missing:no-unit": "A result printed with no unit cannot be placed.",
  "results.stale:same-day-conflict": "Copies of the newest draw disagree, so the latest day that tells one value stands.",
};

const seen = new Map<string, Violation[]>();
/** How many views, rows and results each source checked, for the report. */
const checked: Record<string, { views: number; rows: number; results: number }> = {};
function count(source: string, bundle: Bundle) {
  const c = (checked[source] ??= { views: 0, rows: 0, results: 0 });
  c.views++;
  c.rows += bundle.you.factors.length;
  c.results += Object.keys(bundle.markers).length;
}
function record(source: string, violations: Violation[]) {
  for (const v of violations) seen.set(v.cls, [...(seen.get(v.cls) ?? []), { ...v, note: `[${source}] ${v.note ?? ""}` }]);
}
afterAll(() => {
  const path = process.env.CROSS_SCREEN_REPORT;
  if (path) writeFileSync(path, JSON.stringify({ checked, classes: summarize([...seen.values()].flat(), 12) }, null, 1));
});
function unexplained(violations: Violation[]) {
  return [...new Set(violations.map((v) => v.cls))].filter((cls) => !(cls in KNOWN) && !(cls in BY_DESIGN));
}

/** Each way Murph's own range meets what a lab printed. The seeded reports must hold every one. */
const EXERCISED = [
  "the lab flags it and Murph's range passes it", "the lab passes it and Murph's range flags it", "a flag printed with no range",
  "split by sex: female", "split by sex: male", "split by sex: sex unknown, so the lab's", "triglycerides marked fasting",
  "triglycerides marked not fasting", "triglycerides that don't say, so the lab's", "hemoglobin with its lab's upper limit",
  "hemoglobin with no upper limit", "hemoglobin its lab flagged high, with no upper limit", "another unit, so the lab's",
  "under 18, so the lab's", "a test left to its lab",
];
/** Which of them one member's reports hold, read off each result printed once that day and the reading the projection made of it. */
function exercised(r: BrowserVaultReplica, input: YouInputs) {
  const found = new Set<string>();
  const { biologicalSex: sex, birthYear } = r.demographics!;
  const flagged = (flag: string | null) => flag === "high" || flag === "low";
  for (const m of input.markers) {
    const printed = r.labResultRows.filter((row) => resolveLabResultMetricDefinition(row.metricKey)?.key === m.key
      && row.date === m.date && row.normalizedValue === m.value);
    if (printed.length !== 1) continue;
    const [row] = printed, own = m.rangeSource === "murph", adult = Number(m.date.slice(0, 4)) - birthYear! > 18;
    const lab = labFlag(m.value, row.flag, labReferenceBounds(row) ?? undefined, m.comparator);
    const add = (when: unknown, what: string) => when && found.add(what);
    add(own && flagged(lab) && m.flag === "normal", "the lab flags it and Murph's range passes it");
    add(own && lab === "normal" && flagged(m.flag), "the lab passes it and Murph's range flags it");
    add(own && !row.referenceRange && flagged(row.flag), "a flag printed with no range");
    if (m.key === "hdl-c" && adult) add(own === (sex !== null), `split by sex: ${sex ?? "sex unknown, so the lab's"}`);
    if (m.key === "triglycerides" && adult) add(own === (row.fastingStatus !== "unknown"), "triglycerides "
      + { fasting: "marked fasting", non_fasting: "marked not fasting", unknown: "that don't say, so the lab's" }[row.fastingStatus]);
    if (m.key === "hemoglobin") add(own, m.range?.high === undefined ? "hemoglobin with no upper limit" : "hemoglobin with its lab's upper limit");
    add(m.key === "hemoglobin" && own && m.range?.high === undefined && row.flag === "high" && m.flag === "high",
      "hemoglobin its lab flagged high, with no upper limit");
    add(m.key === "lipoprotein-a" && m.unit === "mg/dL" && adult && !own, "another unit, so the lab's");
    add(m.key === "ldl-c" && m.unit === "mg/dL" && !adult && !own, "under 18, so the lab's");
    add(m.key === "alt" && !own && m.flag === lab && flagged(lab), "a test left to its lab");
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------

describe("the You tab tells a member one thing about each result and row", () => {
  it("on the reference personas", () => {
    const cases: Case[] = JSON.parse(readFileSync(new URL("./fixtures/health-you/reference.json", import.meta.url), "utf8"));
    const rng = prng(11);
    const all: Violation[] = [];
    // A persona takes about half a second, so by default: the adapted members (whole lives, where the model's target
    // and its average part ways), every persona answering the joint visits question (the one joint answer a bar
    // draws), every twelfth persona with lab results and every fortieth of the rest. CROSS_SCREEN_PERSONAS=all reads
    // every one. One in eight reads its weeks of history.
    const every = process.env.CROSS_SCREEN_PERSONAS === "all";
    const chosen = cases.filter((c, i) => every || /^adapted-|visit/.test(c.case) ||
      (/"labs"/.test(JSON.stringify(c.member)) ? i % 12 === 0 : i % 40 === 0));
    for (const [i, row] of chosen.entries()) {
      const input = personaInput(row, rng, i % 8 === 0);
      const bundle = bundleSchema.parse(buildViews(input));
      count("persona", bundle);
      const found = crossScreenViolations({ bundle, input }).map((v) => ({ ...v, note: `${row.case} ${v.note ?? ""}` }));
      all.push(...found);
    }
    record("persona", all);
    expect(chosen.length).toBeGreaterThan(100);
    expect(unexplained(all), JSON.stringify(summarize(all.filter((v) => unexplained([v]).length), 3), null, 1)).toEqual([]);
  }, 30 * 60_000);

  it("on seeded lab reports through the real projection", () => {
    const all: Violation[] = [];
    const held = new Set<string>();
    const runs = Number(process.env.CROSS_SCREEN_RUNS ?? 160);
    for (let seed = 1; seed <= runs; seed++) {
      const r = generated(seed);
      const input = projectYouInputs(createBrowserVaultQueryClient(structuredClone(r)), clock, new Date("2031-12-01T00:00:00Z"));
      for (const what of exercised(r, input)) held.add(what);
      const bundle = bundleSchema.parse(buildViews(input));
      count("generated", bundle);
      all.push(...crossScreenViolations({ bundle, input, labRows: r.labResultRows }).map((v) => ({ ...v, note: `seed ${seed} ${v.note ?? ""}` })));
    }
    record("generated", all);
    expect(unexplained(all), JSON.stringify(summarize(all.filter((v) => unexplained([v]).length), 3), null, 1)).toEqual([]);
    expect(EXERCISED.filter((what) => !held.has(what))).toEqual([]);
  }, 10 * 60_000);

  it("on the saved goldens the companion reads", () => {
    const dir = new URL("./fixtures/health-you/goldens/", import.meta.url);
    const you = JSON.parse(readFileSync(new URL("you-complete.json", dir), "utf8"));
    const part = (name: string) => JSON.parse(readFileSync(new URL(name + ".json", dir), "utf8"));
    const bundle: Bundle = bundleSchema.parse({ you, age: part("age"), week: part("week"), lifestyle: part("lifestyle"),
      sleep: part("sleep"), fitness: part("fitness"), blood: part("blood"),
      markers: { "alkaline-phosphatase": part("marker"), "hs-crp": part("marker-typical") } });
    // The goldens hold two result pages: list-level checks, and rows whose page is not among them, are left out here.
    const unpaged = new Set(bundle.you.factors.filter((f) => f.markerKey && !bundle.markers[f.markerKey]).map((f) => f.key));
    const all = crossScreenViolations({ bundle }).filter((v) => !v.cls.startsWith("results.") && !unpaged.has(v.key));
    expect(readdirSync(dir).length).toBeGreaterThan(10);
    record("golden", all);
    expect(unexplained(all), JSON.stringify(summarize(all, 3), null, 1)).toEqual([]);
  });

  it("lists no known contradiction that no longer occurs", () => {
    expect(Object.keys(KNOWN).filter((cls) => !seen.has(cls))).toEqual([]);
  });
});

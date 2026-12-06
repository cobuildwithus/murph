/**
 * Every screen of the Health "You" tab must tell a member the same thing about one lab result or row. This suite
 * builds views from three sources and runs `crossScreenViolations` over each:
 * 1. the synthetic reference personas the age model's parity suite holds, with made-up lab ranges, as the goldens
 *    are built;
 * 2. seeded, generated lab reports pushed through the real projection (`projectYouInputs`): ranges present, absent
 *    or unreadable, flags that agree or disagree, same-day copies, alias keys, SI units, worked-out values with newer
 *    parts, mixed reports, members under 18 and members of unknown sex;
 * 3. the saved goldens the companion app reads.
 * A class listed in KNOWN is a contradiction found and not yet fixed; one in BY_DESIGN is accepted by the owner.
 * Any other class fails the suite, and so does a KNOWN class that no longer occurs, so a fix removes its entry.
 * Set CROSS_SCREEN_REPORT to a file path to write every finding.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createBrowserVaultQueryClient } from "@murphai/query/browser";
import { afterAll, describe, expect, it } from "vitest";
import { bundleSchema, type Bundle } from "../src/lib/health-you/contract";
import { projectYouInputs } from "../src/lib/health-you/inputs";
import { buildViews } from "../src/lib/health-you/views";
import { crossScreenViolations, summarize, type Violation } from "./support/health-you-cross-screen";
import { clock, generated, personaInput, prng, type Case } from "./support/health-you-generated-labs";

/** Contradictions found and not yet fixed: class → where it comes from (paths under apps/web/src/lib/health-you). */
const KNOWN: Record<string, string> = {
  // The blood results list.
  "results.duplicate-analyte": "One analyte under two catalog keys (eGFR and eGFR CKD-EPI; LDL and calculated LDL) lists twice: inputs.ts keys markers by def.key, views.ts bloodViews groups by that key.",
  "results.duplicate-label": "The same: both results carry the analyte's label.",
  "results.stale-flag-in-worth-a-look": "The same: the older alias's high or low sits in Worth a look beside a newer normal one.",
  "results.stale:comparator": "A newest result printed with < or > is dropped (inputs.ts markerReading), so an older draw shows as current.",
  "results.missing:comparator": "The same, when the only draws are printed with < or >.",
  "results.stale:no-comparable-value": "The replica gives no comparable value: a unit with a (calc) suffix, or a white count from a report-level specimen such as blood and urine.",
  "results.missing:no-comparable-value": "The same, with no older draw to show.",
  "results.stale:unit-not-listed": "A unit outside inputs.ts sourceLabUnits (a (calc) suffix, ng/dL, mIU/mL, million/uL) hides the newest draw.",
  "results.missing:unit-not-listed": "The same, so the result never lists (red cells, testosterone, free T4).",
  "results.missing:same-day-conflict": "Two copies of the newest draw disagree, and views.ts bloodViews drops the whole result, older draws too.",
  "page.flagged-on-limit": "A value on an exclusive limit (HbA1c 5.7 against <5.7) is flagged, but labRange drops `exclusive`, so the band holds the dot.",
  // A row against its result page.
  "row.value-worked-out": "eGFR (or non-HDL) worked out from a newer creatinine (or cholesterol) on the row; the page shows the lab's older value.",
  "row.links-older-alias": "A row links to the first marker with its model key (views.ts factorFor), which can be an older alias key.",
  "row.link-missing": "The same link lands on a result bloodViews dropped for a same-day conflict, so the row opens no page.",
  "row.links-other-key": "The same: the draw the row reads is under another key than the page it opens.",
  "row.reads-older-draw": "The fasting glucose row reads the latest fasting draw; its page is keyed glucose and shows a newer non-fasting one.",
  "row.shows-other-value": "The row's value and its page's value differ in text (any of the above).",
  "row.page-flagged-row-healthy": "The page flags the newest draw high or low while the row, reading another draw or a worked-out value, lists Healthy.",
  "row.lab-report-set-aside": "labReading sets a lab's report aside when a part was drawn later, though the engine still read that report's value.",
  "row.value-text-differs": "The row writes one decimal (views.ts fmt); the app's result page writes two.",
  "row.unit-text-differs": "views.ts displayUnit maps ug/dL to µg/dL but not mcg/dL, so the row and page spell the unit differently.",
  "row.flagged-dot-on-green-edge": "A flagged result's dot sits on the green edge: an exclusive limit, or a flag the lab gave against its own range.",
  "row.lab-normal-needs-work-no-gain": "A lab-normal result in green lists Needs work with no gain: factorList ignores the cost when the model's band says out.",
  // Years against lists, and what the app adds up.
  "ios.flagged-keeping-you-young": "A result its lab flags lists Needs work but keeps the model's negative years; YouFactorSide.split puts it under Keeping you young.",
  "ios.flagged-years-green": "The same row's years print green (youYears colours by sign).",
  "ios.needs-work-keeping-you-young": "Any Needs work blood row with negative years sits under Keeping you young on the blood sheet.",
  "ios.healthy-aging-you": "A Healthy blood row with positive years (low-normal HbA1c) sits under Aging you on the blood sheet.",
  "rows.needs-work-but-young": "Model design: zones measure against the target, years against an average person, so below target but above average lists Needs work with negative years.",
  "rows.needs-work-but-young:lab": "The same, for a lab row.",
  "rows.needs-work-but-young:lab-flagged": "A flagged result keeps the model's negative years (views.ts listFields).",
  "rows.healthy-but-aging": "Model design, the other way: in the target band yet worse than average (former smoker, sleep).",
  "rows.healthy-but-aging:lab": "The same, for a lab row (low-normal HbA1c).",
  "rows.green-dot-costs-years": "The same rows: a green dot beside positive years.",
  "rows.needs-work-costs-nothing": "Needs work with no years and no gain: factorList lists by the band alone (sleep, salt, fruit juice).",
  "rows.needs-work-costs-nothing:lab": "The same, for a lab row.",
  "rows.off-dot-costs-nothing": "The same rows with the dot in the off zone.",
  "rows.off-dot-costs-nothing:lab": "The same, for a lab row.",
  "bar.dot-vs-list": "A row's dot and list disagree outside the accepted lab case: its lab bar is drawn for a draw its page does not show.",
  "bar.same-text-two-places": "A joint answer's bar writes only its first question's answer (views.ts barTexts you), the same word as an end label at another step.",
};
/** Accepted by the owner, or not a contradiction. */
const BY_DESIGN: Record<string, string> = {
  "known.lab-normal-needs-work":
    "A lab-normal result sits in green on its lab's range while the model charges a little, so the row lists Needs work.",
  "rows.needs-work-costs-nothing:lab-flagged": "A result its lab flags lists Needs work whatever the model charges.",
  "results.missing:text": "A text result (a screen, a pattern) has no number to list.",
  "results.missing:no-unit": "A result printed with no unit cannot be placed.",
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
    const runs = Number(process.env.CROSS_SCREEN_RUNS ?? 160);
    for (let seed = 1; seed <= runs; seed++) {
      const r = generated(seed);
      const input = projectYouInputs(createBrowserVaultQueryClient(structuredClone(r)), clock, new Date("2031-12-01T00:00:00Z"));
      const bundle = bundleSchema.parse(buildViews(input));
      count("generated", bundle);
      all.push(...crossScreenViolations({ bundle, input, labRows: r.labResultRows }).map((v) => ({ ...v, note: `seed ${seed} ${v.note ?? ""}` })));
    }
    record("generated", all);
    expect(unexplained(all), JSON.stringify(summarize(all.filter((v) => unexplained([v]).length), 3), null, 1)).toEqual([]);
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

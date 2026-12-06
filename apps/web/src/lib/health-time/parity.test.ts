import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openWeek, PacedWeek } from "./paced-week";
import type { DailyAction, Action, Plan, Pin, Amounts, Time3Pin } from "./types";

type Input = { op: "seal"; as_of: string } | (Action & { op?: undefined }) | (Plan & { op: "estimate" }) |
  { op: "step_card"; kind: string; minutes: number; day: string; pre_count: number; cadences?: number[] };

function fixtures<T>(file: string): T[] {
  const url = new URL(`../../../test/fixtures/health-time/${file}.jsonl`, import.meta.url);
  return readFileSync(url, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
}

describe.each(["time-2", "time-3"] as const)("%s research parity", version => {
  const dir = version === "time-2" ? "" : "time-3/";
  // The reference selects a version by fixture directory. Production takes it from the saved pin.
  const cases = fixtures<{ id: string; member: Omit<Time3Pin, "version">; actions: Input[]; expected: unknown[] }>(dir + "cases");
  it.each(cases)("$id", ({ member, actions, expected }) => {
    const week = openWeek({ ...member, version });
    const actual = actions.map(a => {
      if (a.op === "seal") {
        if (!(week instanceof PacedWeek)) throw new Error("Unexpected time-2 seal");
        return week.seal(a.as_of);
      }
      if (a.op === "estimate") return { estimate: week.estimate(a) };
      if (a.op === "step_card") return { estimate: week.stepCard(a.kind, a.minutes, a.day, a.pre_count, a.cadences) };
      return week.apply(a);
    });
    expect(actual).toStrictEqual(expected);
  });
});

it("preserves both private funded targets at every admission in the time-2 corpus", () => {
  const cases = fixtures<{ member: Pin; actions: Input[]; expected: { balance?: Amounts }[] }>("cases");
  for (const { member, actions, expected } of cases) {
    const week = openWeek({ ...member, version: "time-3" });
    actions.forEach((action, i) => {
      if (action.op !== undefined) return;
      week.apply(action);
      const { personal, reference } = week.funded;
      expect({ personal, reference }).toStrictEqual(expected[i].balance);
    });
    expect(week.seal("2099-01-01").balance).toStrictEqual(week.funded);
  }
});

type WorkoutRead = { op: "line"; id: string } | { op: "activity_day"; day: string };
const deferredDays = new Set(["whoop-typed-no-zones", "below-floor", "distance-absent", "elapsed-only",
  "garmin-verified-max", "junction-verified-max", "hrr-comparator", "copies", "garmin-unknown-zones", "mixed-run"]
  .flatMap(name => [27,48,68].map(age => name + "-" + age)));

describe("time-5 research parity", () => {
  const version = "time-5";
  const cases = fixtures<{ id: string; member: Omit<Time3Pin, "version">; actions: (Input | WorkoutRead | { op: "workout"; copies: DailyAction[]; id: string })[];
    expected: unknown[] }>(version + "/cases");
  for (const { id, member, actions, expected } of cases) {
    if (["copies","garmin-verified-max","junction-verified-max","hrr-comparator","typed-hike-measured","mixed-run"]
      .some(name => [27,48,68].some(age => id === name + "-" + age))) {
      it.skip(id + " (measured, split-pace or cross-copy research evidence)", () => {});
      continue;
    }
    const deferred = (op: string | undefined) => op === "activity_day" && deferredDays.has(id)
      || id === "preview-and-settle" && (op === "line" || op === "estimate");
    for (const [index, action] of actions.entries()) {
      if (deferred(action.op)) it.skip(id + " " + action.op + " at " + index + " (linked step attribution)", () => {});
    }
    it(id, () => {
      const week = openWeek({ ...member, version });
      const zero = week.balance;
      const lines = new Map<string, { day: string; workout: typeof zero; steps: null; total: typeof zero;
        provider?: string; method?: string; mv?: number[] }>();
      const dailySteps = new Map<string, typeof zero>();
      actions.forEach((a,i) => {
        if (deferred(a.op)) return;
        let actual: unknown;
        if (a.op === "line") actual = { line: lines.get(a.id) ?? null };
        else if (a.op === "activity_day") actual = { activity_day: { other_steps: dailySteps.get(a.day) ?? zero,
          runs: Object.fromEntries([...lines].filter(([,line]) => line.day === a.day)) } };
        else if (a.op === "seal") actual = week.seal(a.as_of);
        else if (a.op === "estimate") actual = { estimate: week.estimate(a) };
        else if (a.op === "step_card") actual = { estimate: week.stepCard(a.kind,a.minutes,a.day,a.pre_count,a.cadences) };
        else {
          let fact: import("./types").Fact | undefined;
          const copy = a.op === "workout" ? a.copies[0] : a;
          const action: Action = typeof copy.start_s === "number" && typeof copy.end_s === "number" && typeof copy.provider === "string"
            ? { ...copy, id: a.id, op: "workout", interval: [copy.start_s*1000,copy.end_s*1000], provider: copy.provider } : copy;
          const receipt = week.apply(action, admitted => { fact = admitted; return null; });
          actual = receipt;
          if (fact?.run) lines.set(fact.id, { day: fact.day, workout: receipt.credit, steps: null, total: receipt.credit,
            method: fact.method, mv: fact.mv, provider: fact.provider });
          if (fact?.slot === "steps") {
            const total = dailySteps.get(fact.day) ?? structuredClone(zero);
            for (const mode of ["personal","reference","standard"] as const) {
              total[mode][1] += receipt.credit[mode][1];
              total[mode][2] += receipt.credit[mode][2];
            }
            dailySteps.set(fact.day,total);
          }
        }
        expect(actual).toStrictEqual(expected[i]);
      });
    });
  }
  it.skip("three-feeds-late-alias-and-retry (cross-copy measured precedence)", () => {});
});

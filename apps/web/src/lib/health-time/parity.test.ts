import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { settle, type Operation, type SettlementPin } from "./settlement";
import { openWeek, PacedWeek } from "./paced-week";
import type { Action, Plan, Pin, Amounts, Time3Pin } from "./types";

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

  const transactions = fixtures<{ id: string; pins: SettlementPin[]; ops: Operation[]; expected: unknown[] }>(dir + "transactions");
  it.each(transactions)("$id", ({ pins, ops, expected }) => {
    expect(settle(pins.map(pin => ({ ...pin, version })), ops)).toStrictEqual(expected);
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

type RunLine = NonNullable<ReturnType<PacedWeek["line"]>>;
type DayLines = ReturnType<PacedWeek["activityDay"]>;
type V4Read = { op: "line"; id: string } | { op: "activity_day"; day: string };
describe.each(["time-4","time-5"] as const)("%s research parity with daily step receipts", version => {
  const cases = fixtures<{ id: string; member: Omit<Time3Pin, "version">; actions: (Input | V4Read)[];
    expected: { line?: RunLine | null; activity_day?: DayLines; credit?: ReturnType<PacedWeek["apply"]>["credit"]; balance?: ReturnType<PacedWeek["apply"]>["balance"] }[] }>(version + "/cases");
  it.each(cases)("$id", ({ member, actions, expected }) => {
    const week = openWeek({ ...member, version });
    actions.forEach((a,i) => {
      const want = expected[i];
      if (a.op === "line") {
        const line = week.line(a.id);
        expect(line).toStrictEqual(want.line ? { ...want.line, steps: null, total: want.line.workout } : null);
      } else if (a.op === "activity_day") {
        const actual = week.activityDay(a.day), day = want.activity_day!;
        expect(Object.keys(actual.runs)).toEqual(Object.keys(day.runs));
        const unlinked = structuredClone(day.other_steps);
        for (const [id,line] of Object.entries(day.runs)) {
          expect(actual.runs[id]).toEqual({ ...line, steps: null, total: line!.workout });
          const linked = line!.steps as typeof unlinked | null;
          if (linked) for (const mode of ["personal","reference","standard"] as const) {
            unlinked[mode][1] += linked[mode][1];
            unlinked[mode][2] += linked[mode][2];
          }
        }
        expect(actual.other_steps).toEqual(unlinked);
      } else if (a.op === "seal") expect(week.seal(a.as_of)).toStrictEqual(want);
      else if (a.op === "estimate") {
        if (!a.bracket_expected) expect({ estimate: week.estimate(a) }).toStrictEqual(want);
        else if (version === "time-5") {
          // The fixture quotes a run and a conditional step endpoint at this exact state.
          expect(week.estimate(a)).toStrictEqual(expected[i+1].credit);
          const preview = openWeek({ ...member, version });
          expect(i).toBe(0);
          expect(preview.projectPlan({ ...a, id: "planned-workout" })).toBe(true);
          expect(preview.projectPlan({ id: "planned-endpoint", day: a.day, kind: "steps_day",
            dose: Number(a.pre_count) + Number(a.planned_steps), eligible_on_day: true })).toBe(true);
          expect({ estimate: preview.funded }).toStrictEqual(want);
        }
      } else if (a.op === "step_card") {
        expect({ estimate: week.stepCard(a.kind, a.minutes, a.day, a.pre_count, a.cadences) }).toStrictEqual(want);
      } else expect(week.apply(a)).toStrictEqual(want);
    });
  });
  it.each(fixtures<{ id: string; pins: SettlementPin[]; ops: Operation[]; expected: unknown[] }>(version + "/transactions"))(
    "$id", ({ pins, ops, expected }) => expect(settle(pins.map(p => ({ ...p, version })), ops)).toStrictEqual(expected));
});

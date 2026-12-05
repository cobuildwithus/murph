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

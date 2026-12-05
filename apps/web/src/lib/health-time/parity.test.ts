import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { settle, type Operation, type SettlementPin } from "./settlement";
import { Week, type Receipt } from "./week";
import type { Action, Amounts, Pin, Plan } from "./types";

type Input = (Action & { op?: undefined }) | (Plan & { op: "estimate" }) |
  { op: "step_card"; kind: string; minutes: number; day: string; pre_count: number; cadences?: number[] };

function fixtures<T>(file: string): T[] {
  const url = new URL(`../../../test/fixtures/health-time/${file}.jsonl`, import.meta.url);
  return readFileSync(url, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
}

describe("time-2 research parity", () => {
  const cases = fixtures<{ id: string; member: Pin; actions: Input[]; expected: (Receipt | { estimate: Amounts | null })[] }>("cases");
  it.each(cases)("$id", ({ member, actions, expected }) => {
    const week = new Week(member);
    const actual = actions.map(a => {
      if (a.op === "estimate") return { estimate: week.estimate(a) };
      if (a.op === "step_card") return { estimate: week.stepCard(a.kind, a.minutes, a.day, a.pre_count, a.cadences) };
      return week.apply(a);
    });
    expect(actual).toStrictEqual(expected);
  });

  const transactions = fixtures<{ id: string; pins: SettlementPin[]; ops: Operation[]; expected: unknown[] }>("transactions");
  it.each(transactions)("$id", ({ pins, ops, expected }) => {
    expect(settle(pins, ops)).toStrictEqual(expected);
  });
});

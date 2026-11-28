import { describe, expect, it } from "vitest";
import { fromRaw } from "./index";
import type { Observation } from "./model";

const date = "2031-02-12";
const draw = { date, marker: "white-blood-cell-count", value: 7.4, unit: "Thousand/uL" };
const profile = { age: 53, biological_sex: "female" };

function report(labs: Observation[]) {
  return fromRaw({ profile, labs }, date);
}

describe("total blood white-cell count", () => {
  it.each([
    [7.4, "10*3/uL", "whole blood (EDTA)"],
    [7.4, "10*9/L", "venous blood"],
    [7_400, "cells/µL", "Blood, Venous"],
    [7_400, "{cells}/uL", "WB"],
    [7_400, "/μL", "capillary blood"],
  ] as const)("normalizes %s %s in %s", (value, unit, specimen) => {
    const canonical = report([draw]);
    expect(canonical.factors).toMatchObject({ wbc: { value: 7.4 } });
    expect(report([{ ...draw, value, unit, specimen }])).toEqual(canonical);
  });

  it.each(["urine", "CSF", "plasma", "erythrocytes", "unresolved"])(
    "withholds a count from an explicit %s specimen", (specimen) => {
      expect(report([{ ...draw, specimen }])).toEqual(report([]));
    },
  );

  it("converts before validation and rejects unrelated units", () => {
    expect(report([{ ...draw, value: 499, unit: "cells/uL" }])).toEqual(report([]));
    expect(report([{ ...draw, value: 500, unit: "cells/uL" }])).toEqual(report([{ ...draw, value: 0.5 }]));
    expect(report([{ ...draw, unit: "cells/mL" }])).toEqual(report([]));
    expect(report([{ ...draw, marker: "rdw", unit: "10*3/uL" }])).toEqual(report([]));
  });

  it("compares same-draw duplicates after conversion and honors a specimen correction", () => {
    const first = { ...draw, draw_id: "draw-a", revision: 1 };
    const equivalent = { ...first, value: 7_400, unit: "cells/uL" };
    expect(report([first, equivalent])).toEqual(report([first]));
    expect(report([first, { ...equivalent, value: 8_400 }])).toEqual(report([]));
    expect(report([first, { ...equivalent, revision: 2, specimen: "urine" }])).toEqual(report([]));
  });
});

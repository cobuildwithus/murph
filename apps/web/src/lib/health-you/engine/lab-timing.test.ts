import { describe, expect, it } from "vitest";
import { adapt } from "./feeds";
import { score } from "./index";
import type { Observation } from "./model";

const date = "2032-05-17";
const profile = { age: 63, sex: "female" };

function panel(labs: Observation[]) {
  return score(adapt({ profile, labs }), date)!.rows;
}

function lipid(marker: string, value: number, draw: string, collected: string) {
  return { date, marker, value, unit: "mg/dL", draw_id: draw, collected_at: date + collected };
}

describe("laboratory collection and release times", () => {
  const early = lipid("non_hdl", 94, "morning", "T13:30:00+04:00");
  const total = lipid("total_cholesterol", 234, "afternoon", "T12:30:00Z");
  const hdl = lipid("hdl", 54, "afternoon", "T08:30:00.000-04:00");
  const direct = lipid("non_hdl", 180, "afternoon", "T12:30:00Z");

  it("selects the latest same-day specimen across direct results, derived results and component revisions", () => {
    const corrected = { ...total, value: 229, revision: 1 };
    const earlierComponents = [
      { ...early, marker: "total_cholesterol", value: 148 },
      { ...early, marker: "hdl", value: 54 },
    ];
    const expected = panel([{ ...direct, value: 175 }]).non_hdl;
    expect(expected.value).toBe(175);
    for (const older of [[early], earlierComponents]) {
      const rows = [...older, total, corrected, hdl];
      expect(panel(rows).non_hdl).toEqual(expected);
      expect(panel([...rows].reverse()).non_hdl).toEqual(expected);
    }
  });

  it("uses equivalent collection instants for legacy rows without a draw identifier", () => {
    const rows = [total, hdl].map((row) => ({ ...row, draw_id: null }));
    expect(panel(rows).non_hdl).toEqual(panel([direct]).non_hdl);
    const otherTime = { ...rows[1], collected_at: date + "T08:30:00-05:00" };
    expect(panel([rows[0], otherTime]).non_hdl).toBeUndefined();
  });

  it("keeps distinct specimens and contradictory collection times separate", () => {
    expect(panel([total, { ...hdl, draw_id: "separate" }]).non_hdl).toBeUndefined();
    expect(panel([total, { ...hdl, collected_at: date + "T08:45:00-04:00" }]).non_hdl).toBeUndefined();
    const delayed = { ...hdl, received_at: "2032-05-18" };
    expect(panel([early, total, delayed]).non_hdl).toEqual(panel([early]).non_hdl);
  });

  it("chooses equally revised lab reports by their release instant", () => {
    const report = {
      date,
      marker: "albumin",
      unit: "g/dL",
      draw_id: "single",
      collected_at: date + "T08:00:00Z",
    };
    const latest = { ...report, value: 4.4, reported_at: date + "T16:00:00Z" };
    const previous = { ...report, value: 3.3, reported_at: date + "T18:00:00+04:00" };
    expect(panel([latest, previous]).albumin.value).toBe(4.4);
  });
});

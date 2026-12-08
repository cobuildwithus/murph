import { describe, expect, it } from "vitest";
import { bpValue, clinical } from "./observations";

const dates = ["2025-04-12", "2025-04-14", "2025-04-16"];
const at = dates[2]!;
function session(date: string, setting: "office" | "home", hour: number) {
  return [[124, 72], [148, 60], [112, 84]].map(([systolic, diastolic], i) => ({
    date, setting, validated: true, measured_at: `${date}T${hour}:0${i}:00Z`, systolic, diastolic,
  }));
}

describe("qualified cuff readings", () => {
  it("counts each overlapping acquisition once and preserves the fitted risk input", () => {
    const bp = dates.slice(0, 2).flatMap((date) => session(date, "office", 13));
    const data = { profile: {}, bp };
    expect(bpValue(data, at, bp[1])).toMatchObject({ value: 128, lower: 72, includesSubmitted: true });
    expect(clinical(data, at, 62, "1").result.sbp.value).toBe(128);
    expect(clinical(data, at, 62, "1", true).result.sbp.value).toBe(133);
  });

  it("uses the latest visible correction once and excludes isolated readings", () => {
    const bp = dates.flatMap((date) => {
      const raw = session(date, "office", 13);
      return [...raw, { ...raw[1]!, systolic: 136, revision: 1, status: "corrected" },
        { ...raw[1]!, systolic: 190, revision: 2, received_at: "2025-04-19" },
        { ...raw[0]!, measured_at: `${date}T14:30:00Z`, systolic: 160 }];
    }).reverse();
    expect(bpValue({ profile: {}, bp }, at, bp[0])).toMatchObject({ value: 124, includesSubmitted: false });
  });

  it("requires home sessions on three days and preserves nonoverlapping two-reading pairs", () => {
    const bp = dates.flatMap((date) => [10, 19].flatMap((hour) => session(date, "home", hour).slice(0, 2)));
    expect(bpValue({ profile: {}, bp }, at)).toMatchObject({ value: 136, lower: 66, legacyValue: 136 });
    expect(bpValue({ profile: {}, bp: bp.filter((r) => r.date !== at) }, at)).toBeUndefined();
    expect(bpValue({ profile: {}, bp: bp.filter((r) => r.measured_at.includes("T10")) }, at)).toBeUndefined();
  });
});

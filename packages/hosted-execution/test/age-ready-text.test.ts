import { describe, expect, it } from "vitest";
import { nextAgeTextAttempt } from "../src/age-ready-text.ts";

describe("age text delivery hours", () => {
  it("permits delivery at opening and defers from closing through a clock change", () => {
    const zone = "America/New_York";
    expect(nextAgeTextAttempt(new Date("2032-03-13T14:00:00Z"), zone)).toBeNull();
    expect(nextAgeTextAttempt(new Date("2032-03-14T02:00:00Z"), zone)).toEqual(new Date("2032-03-14T13:00:00Z"));
    expect(nextAgeTextAttempt(new Date("2032-03-14T12:59:59Z"), zone)).toEqual(new Date("2032-03-14T13:00:00Z"));
  });

  it("defers when the member's zone is missing", () => {
    expect(nextAgeTextAttempt(new Date("2032-01-17T15:00:00Z"), null)).toEqual(new Date("2032-01-17T16:00:00Z"));
  });
});

import { describe, expect, it } from "vitest";
import { earningDay } from "./day";

describe("earning day", () => {
  it("crosses midnight in the published zone even when the game profile is a day ahead", () => {
    const zones = { publishedZone: "America/Denver", profileZone: "Asia/Tokyo" };
    expect(earningDay(new Date("2025-07-08T05:59:59Z"), zones)).toBe("2025-07-07");
    expect(earningDay(new Date("2025-07-08T06:00:00Z"), zones)).toBe("2025-07-08");
  });

  it("uses the profile until a vault zone is published and follows a zone change", () => {
    const instant = new Date("2025-07-08T02:00:00Z");
    expect(earningDay(instant, { profileZone: "America/Denver" })).toBe("2025-07-07");
    expect(earningDay(instant, { publishedZone: "Europe/Oslo", profileZone: "America/Denver" })).toBe("2025-07-08");
    expect(earningDay(instant, {})).toBe("2025-07-08");
  });
});

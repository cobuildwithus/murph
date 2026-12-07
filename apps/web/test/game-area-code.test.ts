import { describe, expect, it } from "vitest";
import { gameAreaCode } from "../src/lib/game/area-code";

describe("self area-code hint", () => {
  it("derives three digits only from verified NANP phones", () => {
    expect(gameAreaCode("+12125550123")).toBe("212");
    expect(gameAreaCode("+14165550123")).toBe("416");
  });
  it.each([
    null,
    "+442079460123",
    "+11235550123",
    "+1212555012",
    "2125550123",
  ])("omits unknown or non-NANP hints", verifiedPhone => {
    expect(gameAreaCode(verifiedPhone)).toBeUndefined();
  });
});

import { afterEach, expect, it, vi } from "vitest";
import { assertHealthEnabled, healthRecordCapability, isHealthEnabled } from "./flag";

afterEach(() => vi.unstubAllEnvs());

it("offers every recording capability while games are enabled", () => {
  vi.stubEnv("MURPH_GAME_ENABLED", "true");
  expect(isHealthEnabled()).toBe(true);
  expect(healthRecordCapability()).toEqual({ timed: true, route: true, named: true });
});

it("hides health features while games are disabled", () => {
  vi.stubEnv("MURPH_GAME_ENABLED", "false");
  expect(healthRecordCapability()).toBeUndefined();
  expect(assertHealthEnabled).toThrow(expect.objectContaining({ httpStatus: 404 }));
});

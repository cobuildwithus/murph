import { afterEach, expect, it, vi } from "vitest";
import { reconcileTimeAfterEvent } from "./event";
import { reconcileTime } from "./reconcile";

vi.mock("./reconcile", () => ({ reconcileTime: vi.fn() }));
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it("returns the source response at its deadline and signals cancellation to admission", async () => {
  vi.stubEnv("MURPH_GAME_ENABLED", "true");
  for (const flag of ["FEED", "YOU", "TIME"]) vi.stubEnv("MURPH_HEALTH_" + flag + "_MEMBER_IDS", "*");
  vi.mocked(reconcileTime).mockImplementation((_id, _published, _clock, signal) => new Promise((_resolve, reject) => {
    signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
  }));
  const start = performance.now();
  await reconcileTimeAfterEvent("fixture-owner");
  const elapsed = Math.round(performance.now() - start);
  expect(vi.mocked(reconcileTime).mock.calls[0]?.[3]?.aborted).toBe(true);
  expect(elapsed).toBeGreaterThanOrEqual(600);
  expect(elapsed).toBeLessThan(1500);
  console.info("Time event deadline observed (ms)", elapsed);
});

it("does no earning work for excluded members", async () => {
  vi.stubEnv("MURPH_HEALTH_TIME_MEMBER_IDS", "");
  await reconcileTimeAfterEvent("fixture-owner");
  expect(reconcileTime).not.toHaveBeenCalled();
});

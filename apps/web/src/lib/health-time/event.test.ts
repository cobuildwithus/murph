import { afterEach, expect, it, vi } from "vitest";
import { areHostedDomainRootProviderCallsDisabled } from "../hosted-crypto/domain-root-unwrap-cache";
import { reconcileTimeAfterEvent } from "./event";
import { reconcileTime } from "./reconcile";

vi.mock("./reconcile", () => ({ reconcileTime: vi.fn() }));
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it("returns the source response at its deadline and signals cancellation to admission", async () => {
  vi.stubEnv("MURPH_GAME_ENABLED", "true");
  for (const flag of ["FEED", "YOU", "TIME"]) vi.stubEnv("MURPH_HEALTH_" + flag + "_MEMBER_IDS", "*");
  vi.useFakeTimers();
  try {
    // An uninterruptible read ignores cancellation and never settles within the request.
    vi.mocked(reconcileTime).mockImplementation(() => {
      expect(areHostedDomainRootProviderCallsDisabled()).toBe(true);
      return new Promise(() => {});
    });
    let returned = false;
    const response = reconcileTimeAfterEvent("fixture-owner",{ kind: "photo", gameId: "fixture-game", entryId: "fixture-entry" }).then(() => { returned = true; });
    await vi.advanceTimersByTimeAsync(649);
    expect(returned).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await response;
    expect(vi.mocked(reconcileTime).mock.calls[0]?.[3]?.aborted).toBe(true);
  } finally { vi.useRealTimers(); }
});

it("does no earning work for excluded members", async () => {
  vi.stubEnv("MURPH_HEALTH_TIME_MEMBER_IDS", "");
  await reconcileTimeAfterEvent("fixture-owner",{ kind: "photo", gameId: "fixture-game", entryId: "fixture-entry" });
  expect(reconcileTime).not.toHaveBeenCalled();
});

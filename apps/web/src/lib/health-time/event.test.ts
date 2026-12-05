import { afterEach, expect, it, vi } from "vitest";
import { areHostedDomainRootProviderCallsDisabled } from "../hosted-crypto/domain-root-unwrap-cache";
import { reconcileTimeAfterEvent } from "./event";
import { reconcileTime } from "./reconcile";

vi.mock("./reconcile", () => ({ reconcileTime: vi.fn() }));
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it("returns the source response at its deadline and signals cancellation to admission", async () => {
  vi.stubEnv("MURPH_GAME_ENABLED", "true");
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

it("does no earning work when games are off", async () => {
  vi.stubEnv("MURPH_GAME_ENABLED", "false");
  await reconcileTimeAfterEvent("fixture-owner",{ kind: "photo", gameId: "fixture-game", entryId: "fixture-entry" });
  expect(reconcileTime).not.toHaveBeenCalled();
});

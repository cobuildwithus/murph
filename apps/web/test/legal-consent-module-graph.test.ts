import { describe, expect, it, vi } from "vitest";

describe("legal consent and runtime-owner module graph", () => {
  it("evaluates consent before member-access and runtime-owner without a TDZ cycle", async () => {
    vi.resetModules();
    const consent = await import("@/src/lib/legal/consent");
    const memberAccess = await import("@/src/lib/hosted-onboarding/member-access");
    const runtimeOwner = await import("@/src/lib/hosted-execution/runtime-owner");

    expect(consent.HOSTED_HEALTH_DATA_CONSENT_SCOPE).toBe("launch.health-data");
    expect(memberAccess.hostedRuntimeAiMemberAccessSelect).toBeDefined();
    expect(typeof runtimeOwner.lockHostedRuntimeOwnerRowTx).toBe("function");
    expect(typeof runtimeOwner.retireHostedRuntimeTx).toBe("function");
  });

  it("loads the device-webhook admit-batch route without mocking consent or runtime-owner", async () => {
    vi.resetModules();
    const route = await import(
      "@/app/api/internal/device-sync/webhooks/admit-batch/route"
    );

    expect(typeof route.POST).toBe("function");
  });
});

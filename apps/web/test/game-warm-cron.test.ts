import { afterEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/internal/game/warm/cron/route";

const url = "https://example.test/api/internal/game/warm/cron";

describe("game warm cron", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("answers Vercel's cron with no content", async () => {
    vi.stubEnv("CRON_SECRET", "synthetic-warm-secret");
    const response = await GET(new Request(url, { headers: { authorization: "Bearer synthetic-warm-secret" } }));
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });

  it("refuses any other caller", async () => {
    vi.stubEnv("CRON_SECRET", "synthetic-warm-secret");
    const response = await GET(new Request(url, { headers: { authorization: "Bearer another-value" } }));
    expect(response.status).toBe(401);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ member: vi.fn(), lockAddress: vi.fn(), release: vi.fn(), current: vi.fn(), findUnique: vi.fn(), upsert: vi.fn() }));
vi.mock("@/src/lib/game/http/auth", async original => ({
  ...await original<typeof import("@/src/lib/game/http/auth")>(), requireGameMemberAuth: m.member,
}));
vi.mock("@/src/lib/better-auth/native-auth", () => ({ assertHostedNativeMemberAuthCurrentTx: m.current }));
vi.mock("@/src/lib/prisma", () => ({
  getPrisma: () => ({ $transaction: async (run: (tx: object) => Promise<void>) => run({ $executeRaw: m.lockAddress, companionPushRoute: { deleteMany: m.release, upsert: m.upsert, findUnique: m.findUnique } }) }),
}));
import { POST } from "../app/api/game/v1/push-route/route";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import { gameHttpError } from "@/src/lib/game/http/errors";

const registration = {
  alertsAllowed: true, environment: "development",
  installationId: "00000000-0000-4000-8000-000000000001",
  token: "ab".repeat(32), topic: "ai.withmurph.app.dev",
};
const request = (body: unknown) => new Request("https://backend.test/api/game/v1/push-route", {
  method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
});
describe("game push registration", () => {
  beforeEach(() => { vi.resetAllMocks(); m.member.mockResolvedValue({ member: { id: "free-game-player" }, sessionId: "game-session" }); });
  it("binds the address to the game-authenticated member without a paid assistant requirement", async () => {
    expect((await POST(request(registration))).status).toBe(200);
    expect(m.findUnique).not.toHaveBeenCalled();
    expect(m.upsert).toHaveBeenCalledExactlyOnceWith({
      where: { userId: "free-game-player" },
      create: { ...registration, gameReminders: false, reopenReminders: null, gameSessionId: "game-session", userId: "free-game-player", updatedAt: expect.any(Date) },
      update: { ...registration, gameReminders: false, reopenReminders: null, gameSessionId: "game-session", updatedAt: expect.any(Date) },
    });
  });
  it.each([true, false])("records the phone's reopen reminders switch as %s", async (reopenReminders) => {
    expect((await POST(request({ ...registration, reopenReminders }))).status).toBe(200);
    expect(m.upsert.mock.calls[0]?.[0].update.reopenReminders).toBe(reopenReminders);
    expect(m.upsert.mock.calls[0]?.[0].create.reopenReminders).toBe(reopenReminders);
  });
  it("records explicit reminder capability", async () => {
    expect((await POST(request({ ...registration, gameReminders: true }))).status).toBe(200);
    expect(m.upsert.mock.calls[0]?.[0].update.gameReminders).toBe(true);
  });
  it.each([
    { ...registration, memberId: "another-member" },
    { ...registration, topic: "unrelated.app" },
    { ...registration, token: "not-a-token" },
    { ...registration, gameReminders: "true" },
    { ...registration, reopenReminders: "false" },
  ])("rejects forged authority and invalid addresses", async (body) => {
    expect((await POST(request(body))).status).toBe(400);
    expect(m.upsert).not.toHaveBeenCalled();
  });
  it("preserves the game auth and feature gate", async () => {
    m.member.mockRejectedValue(gameHttpError("GAME_DISABLED", 404, "Not found."));
    expect((await POST(request(registration))).status).toBe(404);
    expect(m.upsert).not.toHaveBeenCalled();
  });
  it("refuses a session revoked between admission and registration", async () => {
    m.current.mockRejectedValue(hostedOnboardingError({ code: "AUTH_REQUIRED", httpStatus: 401, message: "Sign in to continue." }));
    const response = await POST(request(registration));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
    expect(m.upsert).not.toHaveBeenCalled();
  });
  it("preserves a commit-time suspension refusal", async () => {
    m.current.mockRejectedValue(hostedOnboardingError({ code: "MEMBER_SUSPENDED", httpStatus: 403, message: "Access suspended." }));
    const response = await POST(request(registration));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "MEMBER_SUSPENDED", retryable: false } });
    expect(m.upsert).not.toHaveBeenCalled();
  });
  it("keeps an allowed destination when another installation registers without alerts", async () => {
    m.findUnique.mockResolvedValue({ installationId: "00000000-0000-4000-8000-000000000002", alertsAllowed: true });
    expect((await POST(request({ ...registration, alertsAllowed: false }))).status).toBe(200);
    expect(m.release).toHaveBeenCalledWith({ where: {
      environment: registration.environment, topic: registration.topic, token: registration.token,
      userId: { not: "free-game-player" },
    } });
    expect(m.upsert).not.toHaveBeenCalled();
  });
  it("records revoked alert permission without erasing the wearable background address", async () => {
    m.findUnique.mockResolvedValue(registration);
    expect((await POST(request({ ...registration, alertsAllowed: false }))).status).toBe(200);
    expect(m.upsert.mock.calls[0]?.[0].update.alertsAllowed).toBe(false);
  });
});

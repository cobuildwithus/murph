import { beforeEach, expect, it, vi } from "vitest";
import { hostedOnboardingError } from "../src/lib/hosted-onboarding/errors";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), current: vi.fn(), currentRead: vi.fn(), profile: vi.fn(), command: vi.fn() }));
vi.mock("@/src/lib/game/http/auth", () => ({ requireGameMemberAuth: mocks.auth, assertGameMemberAuthCurrentForRead: mocks.currentRead, assertGameMemberAuthCurrentTx: mocks.current }));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: () => ({ gameProfile: { findUnique: mocks.profile } }) }));
vi.mock("@/src/lib/game/service", () => ({ runGameCommand: mocks.command }));
import { GET, PUT } from "../app/api/game/v1/progress/everyone/route";

const auth = { member: { id: "member-viewer" } };
const url = "https://example.test/api/game/v1/progress/everyone";
const put = (body: unknown) => PUT(new Request(url, { method: "PUT", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }));
beforeEach(() => { vi.resetAllMocks(); mocks.auth.mockResolvedValue(auth); });

it.each([
  [null, { joined: false, photo: true }],
  [{ everyoneJoinedAt: null, everyonePhotoHidden: false }, { joined: false, photo: true }],
  [{ everyoneJoinedAt: new Date("2026-10-03T12:00:00Z"), everyonePhotoHidden: false }, { joined: true, photo: true }],
  [{ everyoneJoinedAt: new Date("2026-10-03T12:00:00Z"), everyonePhotoHidden: true }, { joined: true, photo: false }],
])("reads only the own membership flags: %j", async (profile, expected) => {
  mocks.profile.mockResolvedValue(profile);
  const response = await GET(new Request(url));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual(expected);
  expect(mocks.profile).toHaveBeenCalledExactlyOnceWith({ where: { memberId: "member-viewer" },
    select: { everyoneJoinedAt: true, everyonePhotoHidden: true } });
  expect(mocks.currentRead).toHaveBeenCalledExactlyOnceWith(auth, expect.anything());
});

it.each([{}, { joined: null }, { joined: "true" }, { joined: 1 }, { joined: true, memberId: "member-other" }, { joined: false, firstName: "Maren" },
  { photo: true }, { joined: true, photo: null }, { joined: true, photo: "false" }, { joined: true, photo: 0 },
  { joined: true, photo: false, everyonePhoto: false }, [true]])("rejects an invalid membership write before the command: %j", async body => {
  const response = await put(body);
  expect(response.status).toBe(400);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(mocks.command).not.toHaveBeenCalled();
});

it.each<[{ joined: boolean; photo?: boolean }, Record<string, unknown>]>([
  [{ joined: true }, { type: "setProfile", everyoneJoined: true }],
  [{ joined: false }, { type: "setProfile", everyoneJoined: false }],
  [{ joined: true, photo: true }, { type: "setProfile", everyoneJoined: true, everyonePhoto: true }],
  [{ joined: true, photo: false }, { type: "setProfile", everyoneJoined: true, everyonePhoto: false }],
])("adapts %j to the canonical profile command", async (body, command) => {
  const photo = body.photo ?? true;
  mocks.command.mockResolvedValue({ ok: true, game: null, joined: body.joined, photo });
  const response = await put(body);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, joined: body.joined, photo });
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const [input] = mocks.command.mock.calls[0]!;
  expect(input).toEqual({ actorMemberId: "member-viewer", command, beforeMutationTx: expect.any(Function) });
  const tx = { synthetic: true };
  await input.beforeMutationTx(tx);
  expect(mocks.current).toHaveBeenCalledWith(auth, tx);
  expect(mocks.profile).not.toHaveBeenCalled();
});

it("preserves command refusal and revoked-session errors", async () => {
  mocks.command.mockResolvedValue({ ok: false, status: 409, error: { code: "PROFILE_REQUIRED", message: "Create a profile first." } });
  expect((await put({ joined: true })).status).toBe(409);
  mocks.currentRead.mockRejectedValue(hostedOnboardingError({ code: "UNAUTHENTICATED", httpStatus: 401, message: "Sign in.", retryable: false }));
  mocks.profile.mockResolvedValue({ everyoneJoinedAt: new Date() });
  const response = await GET(new Request(url));
  expect(response.status).toBe(401);
  expect(await response.json()).not.toHaveProperty("joined");
});

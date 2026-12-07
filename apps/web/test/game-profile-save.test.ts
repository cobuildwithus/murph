import { beforeEach, expect, it, vi } from "vitest";
import { hostedOnboardingError } from "../src/lib/hosted-onboarding/errors";
import { runGameCommand } from "../src/lib/game/service";

const m = vi.hoisted(() => ({ seal: vi.fn(), open: vi.fn(), profile: vi.fn(), consent: vi.fn(), submit: vi.fn() }));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: () => ({
  gameProfile: { findUnique: async () => null },
  $transaction: async (run: (tx: object) => Promise<unknown>) => run({ gameProfile: { upsert: m.profile } }),
}) }));
vi.mock("@/src/lib/game/crypto", () => ({ sealGameText: m.seal, openGameTexts: m.open }));
vi.mock("@/src/lib/browser-vault/authority", () => ({ assertBrowserVaultMemberAuthority: m.consent }));
vi.mock("@/src/lib/member-actions/submit", () => ({ submitMemberAction: m.submit }));

beforeEach(() => {
  vi.resetAllMocks();
  m.seal.mockResolvedValue("sealed-new-name");
  m.profile.mockResolvedValue({ memberId: "profile-owner", firstNameEncrypted: "sealed-new-name", timeZone: "UTC",
    photoKey: null, notForMe: [], coverKind: "art", coverArt: "ink", coverPhotoKey: null });
});

it("returns the saved name and confirmed cover without opening the new ciphertext", async () => {
  const result = await runGameCommand({ actorMemberId: "profile-owner", command: {
    type: "setProfile", firstName: "Aster", timeZone: "UTC", coverArt: "ink",
  } });
  expect(result).toMatchObject({ ok: true, profile: { firstName: "Aster", cover: { kind: "art", key: "ink" } } });
  expect(m.consent).toHaveBeenCalledOnce();
  expect(m.seal).toHaveBeenCalledOnce();
  expect(m.open).not.toHaveBeenCalled();
});

it.each([true, false])("returns an existing cover on an ordinary save only with vault access (%s)", async allowed => {
  if (!allowed) m.consent.mockRejectedValueOnce(hostedOnboardingError({
    httpStatus: 403, code: "HOSTED_CONSENT_REQUIRED", message: "Test consent unavailable.",
  }));
  const result = await runGameCommand({ actorMemberId: "profile-owner", command: {
    type: "setProfile", firstName: "Aster", timeZone: "UTC",
  } });
  expect(result).toMatchObject({ ok: true, profile: { firstName: "Aster" } });
  if (allowed) expect(result).toHaveProperty("profile.cover", { kind: "art", key: "ink" });
  else expect(result).not.toHaveProperty("profile.cover");
  expect(m.open).not.toHaveBeenCalled();
});

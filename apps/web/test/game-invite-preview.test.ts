import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as crypto from "@/src/lib/game/crypto";
import { hostedOnboardingError } from "@/src/lib/hosted-onboarding/errors";
import * as media from "@/src/lib/game/media";

const { authenticate, quoteTask, consume } = vi.hoisted(() => ({ authenticate: vi.fn(), quoteTask: vi.fn(), consume: vi.fn() }));
vi.mock("@/src/lib/better-auth/rate-limit", () => ({ hostedAuthRateLimitStorage: () => ({ consume }) }));
vi.mock("@/src/lib/game/http/auth", async importOriginal => ({
  ...await importOriginal<typeof import("@/src/lib/game/http/auth")>(), requireGameMemberAuth: authenticate,
}));
vi.mock("@/src/lib/health-time/read", async importOriginal => ({
  ...await importOriginal<typeof import("@/src/lib/health-time/read")>(), quoteTimeTask: quoteTask,
}));

const db = vi.hoisted(() => ({
  game: { findUnique: vi.fn(), findFirst: vi.fn() },
  gameBlock: { findMany: vi.fn<() => Promise<{ blockerMemberId: string; blockedMemberId: string }[]>>(async () => []) },
  gameEntry: { findMany: vi.fn(async () => []) },
  gameProfile: { findMany: vi.fn<() => Promise<{ memberId: string; timeZone: string | null }[]>>(async () => []) },
  $queryRaw: vi.fn(async () => [{ now: new Date("2026-11-12T12:00:00Z") }]),
}));
vi.mock("@/src/lib/prisma", () => ({ getPrisma: () => db }));
vi.mock("@/app/_og/og-shared", () => ({
  loadMurphHeroOgAssets: async () => ({ fonts: [] }),
  OG_CONTENT_TYPE: "image/png", OG_SIZE: { width: 1200, height: 630 },
}));
vi.mock("next/og", () => ({
  ImageResponse: class extends Response {
    constructor(element: ReactNode, options: ResponseInit) {
      super(renderToStaticMarkup(element), options);
    }
  },
}));

const { readInvitePreview } = await import("@/src/lib/game/service");
const { GET } = await import("@/app/api/game/v1/invites/[token]/route");
// The page reads the device from the request; these tests are an iPhone.
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148" }) }));
const { default: Page, generateMetadata } = await import("@/app/g/[token]/page");
const { default: Image } = await import("@/app/g/[token]/opengraph-image");
const props = { params: Promise.resolve({ token: "synthetic-invite" }) };
const request = () => new Request("https://www.withmurph.ai/api/game/v1/invites/synthetic-invite", {
  headers: { "X-Murph-Game-Multiplayer": "1" },
});
const now = new Date("2026-11-12T12:00:00Z");
const later = new Date("2026-11-13T12:00:00Z");
const earlier = new Date("2026-11-11T12:00:00Z");
const player = { memberId: "member_leo", seat: 0, leftAt: null, dayOne: null, timeZone: "UTC", joinedAt: now };
const tasks = [{ seat: 0, text: "Read a chapter" }, { seat: 1, text: "Take a walk" }];

async function invite() {
  return {
    id: "synthetic-game", status: "invited", maxPlayers: 2, createdBy: "member_leo",
    creator: { memberId: "member_leo", photoKey: "game/member_leo/synthetic-photo.jpg", firstNameEncrypted: await crypto.sealGameText({ memberId: "member_leo", table: "game_profile", rowId: "member_leo", field: "first_name" }, "Leo") },
    wordsOwnerMemberId: "member_leo", createdAt: now, inviteExpiresAt: later, devClockOffsetMs: null,
    players: [player], invitees: [], events: [], chatContainerMemberId: null, lengthDays: 7, startsOn: null,
    terms: { v: 1, versions: [{ n: 1, fromDay: 0, schedule: { count: 5 }, stakes: [] }] },
    termsWordsEncrypted: await crypto.sealGameText({ memberId: "member_leo", table: "game", rowId: "synthetic-game", field: "terms_words" }, JSON.stringify({ v: 1, versions: [{ n: 1, tasks, stakes: [] }] })),
  };
}

describe("public invite preview privacy", () => {
  beforeEach(() => {
    consume.mockReset().mockResolvedValue({ allowed: true });
    authenticate.mockReset();
    quoteTask.mockReset();
    db.game.findUnique.mockReset();
    db.game.findFirst.mockReset();
    vi.stubEnv("MURPH_GAME_ENABLED", "true");
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it.each([
    ["cancelled by inviter", { status: "void", events: [{ actor: "member_leo" }] }],
    ["declined", { status: "void", events: [{ actor: "member_ava" }] }],
    ["expired", { inviteExpiresAt: earlier }],
    ["at the expiry deadline", { inviteExpiresAt: now }],
    ["accepted by someone else", { status: "live" }],
    ["negotiating", { status: "negotiating" }],
    ["settled", { status: "settled" }],
    ["void", { status: "void" }],
    ["deleted inviter", { creator: null }],
    ["empty group", { maxPlayers: 10, players: [] }],
    ["group with only deleted identities", { maxPlayers: 10, players: [{ ...player, memberId: null }], invitees: [{ memberId: null }] }],
    ["closed group", { status: "settled", maxPlayers: 10 }],
    ["full group", { status: "live", maxPlayers: 10, players: Array.from({ length: 10 }, (_, seat) => ({ ...player, seat })) }],
    ["unknown state", { status: "unknown" }],
  ])("makes a %s invite indistinguishable from missing without decryption", async (_label, changes) => {
    const row = { ...await invite(), ...changes };
    const decrypt = vi.spyOn(crypto, "openGameTexts");
    db.game.findUnique.mockResolvedValue(null);
    const missing = await GET(request(), props);
    const missingBody = await missing.json();
    const missingPage = renderToStaticMarkup(await Page(props));
    const missingImage = await (await Image(props)).text();
    const missingMetadata = await generateMetadata(props);

    db.game.findUnique.mockResolvedValue(row);
    expect(await readInvitePreview("synthetic-invite", true)).toBeNull();
    const closed = await GET(request(), props);
    expect(closed.status).toBe(404);
    expect(closed.status).toBe(missing.status);
    expect(await closed.json()).toEqual(missingBody);
    expect(renderToStaticMarkup(await Page(props))).toBe(missingPage);
    expect(await (await Image(props)).text()).toBe(missingImage);
    expect(await generateMetadata(props)).toEqual(missingMetadata);
    expect(decrypt).not.toHaveBeenCalled();
  });

  it("keeps open invite details on the API, page and Open Graph image", async () => {
    const sign = vi.spyOn(media, "gameMediaDelivery");
    db.game.findUnique.mockResolvedValue(await invite());
    const response = await GET(request(), props);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, preview: { status: "open", inviterFirstName: "Leo", terms: { tasks } } });
    expect(body.preview).not.toHaveProperty("inviterAvatarUrl");
    for (const html of [renderToStaticMarkup(await Page(props)), await (await Image(props)).text()]) {
      expect(html).toContain("Leo");
      expect(html).toContain("Read a chapter");
      expect(html).not.toContain("synthetic-photo");
    }
    expect(sign).not.toHaveBeenCalled();
  });

  it.each([false, true])("quotes only the invitee's task and pin (multiplayer header %s)", async multiplayer => {
    const viewer = { member: { id: "fixture-invite-reader" } };
    authenticate.mockResolvedValue(viewer);
    const row = await invite();
    db.game.findUnique.mockResolvedValue({ ...row, invitees: [{ seat: 1, memberId: viewer.member.id }] });
    const signedIn = () => {
      const req = request();
      req.headers.set("Authorization", "Bearer synthetic-session");
      if (!multiplayer) req.headers.delete("X-Murph-Game-Multiplayer");
      return GET(req, props);
    };
    const publicPreview = await (await GET(request(), props)).json();
    expect(publicPreview.preview).not.toHaveProperty("yourTime");
    expect(quoteTask).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();

    quoteTask.mockResolvedValueOnce(720).mockResolvedValueOnce(null);
    const priced = await (await signedIn()).json();
    expect(priced.preview.yourTime).toEqual({ amount: 720 });
    expect(quoteTask).toHaveBeenCalledExactlyOnceWith(viewer, tasks[1].text, expect.any(AbortSignal),
      { schedule: { count: 5 }, lengthDays: 7 });
    expect((await (await signedIn()).json()).preview).not.toHaveProperty("yourTime");

    authenticate.mockResolvedValue({ member: { id: "fixture-unaddressed" } });
    expect((await (await signedIn()).json()).preview).not.toHaveProperty("yourTime");
    expect(quoteTask).toHaveBeenCalledTimes(2);
  });

  it("omits the price when the viewer's shared quote budget is spent", async () => {
    const viewer = { member: { id: "fixture-rate-limited-reader" } };
    authenticate.mockResolvedValue(viewer);
    db.game.findUnique.mockResolvedValue(await invite());
    consume.mockResolvedValue({ allowed: false });
    const req = request();
    req.headers.set("authorization", "Bearer synthetic-session");
    const response = await GET(req, props);
    expect(response.status).toBe(200);
    expect((await response.json()).preview).not.toHaveProperty("yourTime");
    expect(consume).toHaveBeenCalledExactlyOnceWith(`health-time-quote:member:${viewer.member.id}`, { max: 60, window: 60 });
    expect(quoteTask).not.toHaveBeenCalled();
  });

  it.each([[401, "AUTH_REQUIRED"], [403, "HOSTED_MEMBER_SUSPENDED"]] as const)(
    "propagates pricing authority failure %s", async (httpStatus, code) => {
      authenticate.mockResolvedValue({ member: { id: "fixture-invite-reader" } });
      db.game.findUnique.mockResolvedValue(await invite());
      quoteTask.mockRejectedValue(hostedOnboardingError({ httpStatus, code, message: "Access denied." }));
      const req = request();
      req.headers.set("authorization", "Bearer synthetic-session");
      const response = await GET(req, props);
      expect(response.status).toBe(httpStatus);
      expect(await response.json()).toMatchObject({ error: { code } });
    },
  );

  it("projects the challenger's earliest Day 1 for a pair invite with no picked start", async () => {
    const row = { ...await invite(), players: [{ ...player, timeZone: "America/New_York" }] };
    db.game.findUnique.mockResolvedValue(row);
    // 7am in New York: today. 3pm: tomorrow, whatever the reader's clock says.
    expect(await readInvitePreview("synthetic-invite")).toMatchObject({ earliestStart: "2026-11-12" });
    db.$queryRaw.mockResolvedValueOnce([{ now: new Date("2026-11-12T20:00:00Z") }]);
    expect(await readInvitePreview("synthetic-invite")).toMatchObject({ earliestStart: "2026-11-13" });
    db.game.findUnique.mockResolvedValue({ ...row, startsOn: new Date("2026-11-20T00:00:00Z") });
    expect(await readInvitePreview("synthetic-invite")).not.toHaveProperty("earliestStart");
  });

  it("projects Day 1 from the challenger's zone now, as accepting does", async () => {
    // Leo's seat still says Los Angeles, but his profile says New York, where 20:01 UTC is past 3pm.
    db.game.findUnique.mockResolvedValue({ ...await invite(), players: [{ ...player, timeZone: "America/Los_Angeles" }] });
    db.gameProfile.findMany.mockResolvedValueOnce([{ memberId: "member_leo", timeZone: "America/New_York" }]);
    db.$queryRaw.mockResolvedValueOnce([{ now: new Date("2026-11-12T20:01:00Z") }]);
    expect(await readInvitePreview("synthetic-invite")).toMatchObject({ earliestStart: "2026-11-13" });
  });

  it("signs the current inviter photo only for a signed-in open pair preview", async () => {
    const row = await invite();
    db.game.findUnique.mockResolvedValue(row);
    db.game.findFirst.mockResolvedValue(row);
    vi.spyOn(media, "servesSignedGameMedia").mockReturnValue(true);
    const url = "https://imagedelivery.net/synthetic/avatar?exp=1&sig=synthetic";
    const sign = vi.spyOn(media, "gameMediaDelivery").mockResolvedValue({ url, expiresAt: later.toISOString() });
    expect(await readInvitePreview("synthetic-invite", false, "member_ava")).toMatchObject({ inviterAvatarUrl: url });
    expect(sign).toHaveBeenCalledWith(row.creator.photoKey, "avatar");
    expect(db.game.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      status: "invited", createdBy: "member_leo", creator: { photoKey: row.creator.photoKey, reportsReceived: { none: { reporterMemberId: "member_ava", about: "player" } } },
    }) }));
  });

  it.each(["no photo", "unsigned media", "changed invitation or profile", "expired", "new block", "signing failure"])("returns a null signed-in photo for %s", async reason => {
    const row = await invite();
    db.game.findUnique.mockResolvedValue(reason === "no photo" ? { ...row, creator: { ...row.creator, photoKey: null } } : row);
    db.game.findFirst.mockResolvedValue(reason === "changed invitation or profile" ? null : reason === "expired" ? { ...row, inviteExpiresAt: now } : row);
    vi.spyOn(media, "servesSignedGameMedia").mockReturnValue(reason !== "unsigned media");
    const sign = vi.spyOn(media, "gameMediaDelivery").mockRejectedValue(new Error("Unavailable"));
    if (reason === "new block") db.gameBlock.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { blockerMemberId: "member_leo", blockedMemberId: "member_ava" },
    ]);
    expect(await readInvitePreview("synthetic-invite", false, "member_ava")).toMatchObject({ inviterAvatarUrl: null });
    if (reason !== "signing failure") expect(sign).not.toHaveBeenCalled();
  });

  it("keeps authenticated cancellation status without decrypting personal details", async () => {
    db.game.findUnique.mockResolvedValue({ ...await invite(), status: "void", events: [{ actor: "member_leo" }] });
    const decrypt = vi.spyOn(crypto, "openGameTexts");
    expect(await readInvitePreview("synthetic-invite", true, "member_leo")).toEqual({ status: "expired", reason: "cancelled" });
    expect(decrypt).not.toHaveBeenCalled();
  });
});

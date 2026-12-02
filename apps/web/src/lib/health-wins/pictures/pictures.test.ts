import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as postPicture } from "@/app/api/game/v1/health/posts/[id]/cards/[cardId]/picture/route";
import { GET as winPicture } from "@/app/api/game/v1/health/wins/[id]/picture/route";
import { gameNotFound } from "../../game/http/errors";
import { freezeHealthSelections, prepareRecordedCandidate, previewRecordedCandidate, specDigest } from "../card-options";
import type { CardSpec } from "../engine/types";
import { hasCardPicture, withCardPicture } from "./index";
import { renderCardPicture } from "./render";

const service = vi.hoisted(() => ({
  frozen: vi.fn(), recheck: vi.fn(), candidate: vi.fn(), payoff: vi.fn(), mine: vi.fn(), combine: vi.fn(), authority: vi.fn(), draw: vi.fn(),
  activity: vi.fn(), sessionRead: vi.fn(), vaultRead: vi.fn(),
}));
const auth = { member: { id: "picture-reader" } };
vi.mock("../../game/http/auth", () => ({
  requireGameMemberAuth: async () => auth, assertGameMemberAuthCurrentForRead: service.sessionRead,
}));
vi.mock("../../browser-vault/authority", () => ({ assertBrowserVaultMemberAuthority: service.vaultRead }));
vi.mock("../../prisma", () => ({ getPrisma: () => ({ healthActivity: { findFirst: service.activity } }) }));
vi.mock("../read", () => ({ readVisibleFrozenCard: service.frozen, assertVisibleFrozenCardCurrent: service.recheck }));
vi.mock("../wins", () => ({ readCurrentCandidateSpec: service.candidate }));
vi.mock("../payoff", () => ({ readPayoffCandidateSpec: service.payoff }));
vi.mock("../see-yours", () => ({ readSeeYoursCandidateSpec: service.mine }));
vi.mock("../combine", () => ({ readCombineCandidateSpec: service.combine }));
vi.mock("../input-authority", () => ({ assertPrivateHealthAuthority: service.authority }));
// Use a real engine spec as the synthetic picture type so the fixture also goes through normal previews and freezing.
vi.mock("./registry", async importOriginal => ({
  ...await importOriginal<typeof import("./registry")>(), cardPictureRenderers: { duration: service.draw },
}));

const fixture = {
  kind: "activity_time", chart: { type: "duration", minutes: 8 }, title: { number: "8", measure: "minutes" },
  id: "sample:display", theme: "fitness", filter: "Fitness", subtitle: "", source_note: "", share: { caption_tips: [] },
} satisfies CardSpec;
const postId = "a94b8efd-0f28-4514-a16e-c005c8164bf2";
const cardId = "sample:selection";
const native = prepareRecordedCandidate(fixture, "Timed activity").variants[1]!.spec!;
const signature = [137, 80, 78, 71, 13, 10, 26, 10];

function getPost(id = cardId) {
  const request = new Request(`https://fixture.test/api/game/v1/health/posts/${postId}/cards/${encodeURIComponent(id)}/picture`);
  return postPicture(request, { params: Promise.resolve({ id: postId, cardId: id }) });
}

function getWin(id: string) {
  const request = new Request(`https://fixture.test/api/game/v1/health/wins/${encodeURIComponent(id)}/picture`, {
    headers: { "X-Murph-Client-Units": "metric" },
  });
  return winPicture(request, { params: Promise.resolve({ id }) });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("MURPH_HEALTH_FEED_MEMBER_IDS", auth.member.id);
  service.draw.mockReturnValue({
    element: createElement("div", { style: { display: "flex", fontFamily: "Fraunces" } }, "8"), width: 24, height: 24,
  });
});
afterEach(() => vi.unstubAllEnvs());

it("projects encoded paths onto picture specs and preserves native specs and revisions", () => {
  const revision = specDigest(fixture);
  expect(hasCardPicture(fixture)).toBe(true);
  expect(withCardPicture(fixture, cardId, postId)).toEqual({
    ...fixture, picture: `/api/game/v1/health/posts/${postId}/cards/sample%3Aselection/picture`,
  });
  expect(hasCardPicture(native)).toBe(false);
  expect(withCardPicture(native, cardId, postId)).toBe(native);

  const candidate = { ...prepareRecordedCandidate(fixture, "Timed activity"), id: cardId };
  expect(previewRecordedCandidate(candidate)).toMatchObject({
    picture: "/api/game/v1/health/wins/sample%3Aselection/picture", candidateId: cardId, specRevision: revision,
  });
  const [frozen] = freezeHealthSelections([candidate], [{ candidateId: cardId, option: "original" }]);
  expect(frozen.spec).toBe(fixture);
  expect(frozen.spec).not.toHaveProperty("picture");
  expect(specDigest(frozen.spec)).toBe(revision);
});

it("renders a tiny element to PNG bytes", async () => {
  expect([...new Uint8Array(await renderCardPicture(fixture), 0, 8)]).toEqual(signature);
});

it("returns a private PNG after checking the frozen post version", async () => {
  service.frozen.mockResolvedValue({ spec: fixture, version: 7 });
  const response = await getPost();
  expect(response.status).toBe(200);
  expect(Object.fromEntries(response.headers)).toEqual({
    "content-type": "image/png", "cache-control": "private, no-store", "x-content-type-options": "nosniff",
  });
  expect([...new Uint8Array(await response.arrayBuffer(), 0, 8)]).toEqual(signature);
  expect(service.frozen).toHaveBeenCalledExactlyOnceWith(auth.member.id, postId, cardId, expect.any(AbortSignal));
  expect(service.recheck).toHaveBeenCalledExactlyOnceWith(auth, postId, 7);
  expect(service.draw).toHaveBeenCalledBefore(service.recheck);
});

it("returns 404 for a native chart or an invisible post before drawing", async () => {
  service.frozen.mockResolvedValueOnce({ spec: native, version: 2 }).mockRejectedValueOnce(gameNotFound());
  for (const response of [await getPost(), await getPost()]) {
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  }
  expect(service.draw).not.toHaveBeenCalled();
});

it("discards the rendered PNG when the post version has changed", async () => {
  service.frozen.mockResolvedValue({ spec: fixture, version: 3 });
  service.recheck.mockRejectedValue(gameNotFound());
  const response = await getPost();
  expect(response.status).toBe(404);
  expect(response.headers.get("content-type")).not.toBe("image/png");
  expect(service.draw).toHaveBeenCalledBefore(service.recheck);
});

it("rejects an invalid card ID before opening the post", async () => {
  expect((await getPost("x".repeat(257))).status).toBe(400);
  expect(service.frozen).not.toHaveBeenCalled();
});

it("renders only the authenticated member's candidate", async () => {
  service.candidate.mockResolvedValueOnce(fixture).mockRejectedValueOnce(gameNotFound());
  const response = await getWin(cardId);
  expect(response.status).toBe(200);
  expect([...new Uint8Array(await response.arrayBuffer(), 0, 8)]).toEqual(signature);
  expect(service.candidate).toHaveBeenCalledExactlyOnceWith(auth, cardId, expect.any(AbortSignal));
  expect(service.authority).toHaveBeenCalledExactlyOnceWith(auth);
  expect((await getWin("unlisted")).status).toBe(404);
});

it("resolves payoff, See yours and Combine pictures from their own previews", async () => {
  service.payoff.mockResolvedValue(fixture);
  service.mine.mockResolvedValue(fixture);
  service.combine.mockResolvedValue(fixture);
  const combine = "combine:6c5b4a39-2817-4f06-9e5d-4c3b2a190807:strength";
  expect((await getWin(combine)).status).toBe(200);
  expect(service.combine).toHaveBeenCalledExactlyOnceWith(auth, combine, expect.any(AbortSignal));
  expect((await getWin("game:fixture")).status).toBe(200);
  expect(service.payoff).toHaveBeenCalledExactlyOnceWith(auth, "game:fixture", expect.any(AbortSignal));
  expect((await getWin("mine:steps:trend_change")).status).toBe(200);
  expect(service.mine).toHaveBeenCalledExactlyOnceWith(auth, "mine:steps:trend_change", "metric", expect.any(AbortSignal));
  expect(service.candidate).not.toHaveBeenCalled();
});

it("resolves a recording only through the member's retained post card", async () => {
  const id = "b4361189-bb95-4b90-9e37-dce1ab38f056";
  const pick = `activity:${id}:activity_time`;
  vi.stubEnv("MURPH_HEALTH_RECORD_MEMBER_IDS", auth.member.id);
  service.activity.mockResolvedValueOnce(null).mockResolvedValueOnce({ postId });
  expect((await getWin(pick)).status).toBe(404);
  expect(service.frozen).not.toHaveBeenCalled();
  service.frozen.mockResolvedValue({ spec: fixture, version: 3 });
  expect((await getWin(pick)).status).toBe(200);
  expect(service.activity).toHaveBeenCalledWith({
    where: { id, memberId: auth.member.id, deletedAt: null, post: { authorMemberId: auth.member.id, deletedAt: null } },
    select: { postId: true },
  });
  expect(service.recheck).toHaveBeenCalledExactlyOnceWith(auth, postId, 3);
});

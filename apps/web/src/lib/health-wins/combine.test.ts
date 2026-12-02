import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as cardsRoute } from "../../../app/api/game/v1/health/combine/sessions/[id]/cards/route";
import { resolveCombineSelections, readCombineCandidateSpec } from "./combine";
import { buildCombineCards, type CombineShareSession } from "./engine/combine";
import { renderCardPicture } from "./pictures/render";
import { createPostBody, patchPostBody } from "./request";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(async () => ({ member: { id: "fixture-member" } })),
  share: vi.fn(),
}));
vi.mock("../game/http/auth", () => ({ requireGameMemberAuth: mocks.auth }));
vi.mock("../health-you/check-ins/service", () => ({ readCombineShare: mocks.share }));

const sessionId = "5b1d2c3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e";
const otherSession = "0a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d";
const session: CombineShareSession = {
  id: sessionId, date: "2031-04-09", against: "women of similar age", rank: { percentile: 76, label: "Top 24%" },
  tests: [
    { part: "strength", key: "pullups_max", title: "Pull-ups", value: 9, unit: "reps", percentile: 99.2, label: "Top 1%" },
    { part: "strength", key: "grip_strength", title: "Grip strength", value: 33, unit: "kg", percentile: 71.5, label: "Top 29%" },
    { part: "movement", key: "broad_jump", title: "Standing broad jump", value: 182, unit: "cm", percentile: 58.4 },
    { part: "movement", key: "single_leg_10s", title: "Single-leg hold", value: 10, unit: "s" },
  ],
};
const auth = { member: { id: "fixture-member" } } as Parameters<typeof resolveCombineSelections>[0];
const signal = new AbortController().signal;

beforeEach(() => {
  vi.stubEnv("MURPH_GAME_ENABLED", "true");
  vi.stubEnv("MURPH_HEALTH_FEED_MEMBER_IDS", "fixture-member");
  vi.stubEnv("MURPH_HEALTH_YOU_MEMBER_IDS", "fixture-member");
  mocks.share.mockResolvedValue({ session, today: "2031-04-12" });
});
afterEach(() => {
  vi.unstubAllEnvs();
  mocks.share.mockReset();
});

function openCards(id: string) {
  return cardsRoute(new Request(`https://fixture.test/api/game/v1/health/combine/sessions/${id}/cards`), { params: Promise.resolve({ id }) });
}

it("builds a cover, then Strength and Movement, naming the group without its age band", () => {
  const [cover, strength, movement, ...rest] = buildCombineCards(session, "2031-04-12");
  expect(rest).toEqual([]);
  expect(cover).toMatchObject({ id: `combine:${sessionId}:shape`, title: { number: "Top 24%", measure: "Murph Combine" },
    subtitle: "vs women of similar age", chart: { type: "combine_shape", rank: { percentile: 76, label: "Top 24%" } } });
  expect(strength).toMatchObject({ title: { number: "Top 1%", measure: "Pull-ups" }, chart: { type: "combine_tests", part: "strength" } });
  expect(movement).toMatchObject({ title: { number: "2", measure: "movement tests" }, chart: { part: "movement" } });
  expect(JSON.stringify(cover)).not.toMatch(/"part"/u);

  // A rank below average stays with the member: the shared test keeps its number only.
  const [, low] = buildCombineCards({ ...session, tests: [{ ...session.tests[1]!, percentile: 31.2, label: undefined }] }, "2031-04-12");
  expect(low).toMatchObject({ title: { number: "1", measure: "strength test" } });
  expect(low!.chart).toMatchObject({ tests: [{ key: "grip_strength", value: 33 }] });
  expect(JSON.stringify(low)).not.toMatch(/percentile/u);

  const unranked = buildCombineCards({ ...session, rank: null, against: null,
    tests: session.tests.filter(test => test.part === "movement") }, "2031-04-12");
  expect(unranked.map(card => card.id)).toEqual([`combine:${sessionId}:shape`, `combine:${sessionId}:movement`]);
  expect(unranked[0]).toMatchObject({ title: { number: "2", measure: "Combine tests" }, subtitle: "Murph Combine · Apr 9",
    source_note: "Murph Combine, Apr 9." });
});

it("draws each Combine picture", async () => {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (const card of buildCombineCards(session, "2031-04-12")) {
    expect([...new Uint8Array(await renderCardPicture(card), 0, 8)]).toEqual(signature);
  }
}, 30_000);

it("previews the member's own session with each card's picture and options", async () => {
  const response = await openCards(sessionId);
  expect(response.status).toBe(200);
  const { cards } = await response.json();
  expect(mocks.share).toHaveBeenCalledWith(expect.anything(), sessionId, expect.anything());
  expect(cards.map((card: { candidateId: string }) => card.candidateId)).toEqual(
    ["shape", "strength", "movement"].map(part => `combine:${sessionId}:${part}`));
  expect(cards[0]).toMatchObject({
    kind: "combine", specRevision: expect.stringMatching(/^[a-f0-9]{64}$/u),
    picture: `/api/game/v1/health/wins/combine%3A${sessionId}%3Ashape/picture`,
  });
  expect(cards[0].change_options.map((option: { id: string }) => option.id)).toEqual(["original", "hide_numbers"]);
  expect(cards[0].change_options[1].spec).toMatchObject({ chart: { type: "hidden" }, title: { measure: "Did the Murph Combine" } });
  expect(cards[0].change_options[1].spec).not.toHaveProperty("picture");
});

it("hides another member's or a missing session, and refuses a malformed id", async () => {
  mocks.share.mockResolvedValueOnce(null);
  expect((await openCards(sessionId)).status).toBe(404);
  expect((await openCards("not-a-session")).status).toBe(400);
  vi.stubEnv("MURPH_HEALTH_YOU_MEMBER_IDS", "");
  expect((await openCards(sessionId)).status).toBe(404);
  expect(mocks.share).toHaveBeenCalledTimes(1);
});

it("posts only the cards the composer showed, from one session", async () => {
  const { cards } = await (await openCards(sessionId)).json();
  const [cover, strength] = cards as { candidateId: string; specRevision: string; change_options: { id: string; specRevision: string }[] }[];
  const picks = [
    { candidateId: cover!.candidateId, option: "original", specRevision: cover!.specRevision },
    { candidateId: strength!.candidateId, option: "hide_numbers", specRevision: strength!.change_options[1]!.specRevision },
  ];
  const frozen = await resolveCombineSelections(auth, picks, signal);
  expect(frozen.get(cover!.candidateId)).toMatchObject({ id: cover!.candidateId, spec: { chart: { type: "combine_shape" } } });
  expect(frozen.get(strength!.candidateId)?.spec.chart.type).toBe("hidden");

  await expect(resolveCombineSelections(auth, [{ ...picks[0]!, specRevision: "0".repeat(64) }], signal))
    .rejects.toMatchObject({ code: "HEALTH_COMBINE_CHANGED", httpStatus: 409 });
  await expect(resolveCombineSelections(auth, [picks[0]!, { ...picks[1]!, candidateId: `combine:${otherSession}:strength` }], signal))
    .rejects.toMatchObject({ httpStatus: 400 });
  await expect(resolveCombineSelections(auth, [{ ...picks[0]!, candidateId: `combine:${sessionId}:shape:extra` }], signal))
    .rejects.toMatchObject({ httpStatus: 400 });
  mocks.share.mockResolvedValueOnce(null);
  await expect(resolveCombineSelections(auth, picks, signal)).rejects.toMatchObject({ code: "HEALTH_COMBINE_CHANGED" });
});

it("finds one candidate's spec for its picture", async () => {
  await expect(readCombineCandidateSpec(auth, `combine:${sessionId}:movement`, signal))
    .resolves.toMatchObject({ chart: { type: "combine_tests", part: "movement" } });
  await expect(readCombineCandidateSpec(auth, `combine:${sessionId}:legs`, signal)).rejects.toMatchObject({ httpStatus: 404 });
});

it("requires each Combine pick's revision and keeps Combine cards out of edits", () => {
  const pick = { candidateId: `combine:${sessionId}:shape`, option: "original" };
  const post = { id: otherSession, cards: [pick] };
  expect(createPostBody.safeParse(post).success).toBe(false);
  expect(createPostBody.safeParse({ ...post, cards: [{ ...pick, specRevision: "a".repeat(64) }] }).success).toBe(true);
  expect(patchPostBody.safeParse({ expectedVersion: 2, setRevision: otherSession, cards: [pick] }).success).toBe(false);
  expect(patchPostBody.safeParse({ expectedVersion: 2, removeCardIds: [pick.candidateId] }).success).toBe(false);
});

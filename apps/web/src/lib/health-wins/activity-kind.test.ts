import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GAME_IDEAS_MODEL } from "../game/ideas/writer";
import { decideHealthActivityKind } from "./activity-kind";
import type { RecordedActivityKind } from "./engine/types";

const { post, consume, findUnique, createManyAndReturn } = vi.hoisted(() => ({
  post: vi.fn(), consume: vi.fn(), findUnique: vi.fn(), createManyAndReturn: vi.fn(),
}));
vi.mock("openai", () => ({ default: class { post = post; } }));
vi.mock("../prisma", () => ({ getPrisma: () => ({ healthActivityKindDecision: { findUnique, createManyAndReturn } }) }));
vi.mock("../better-auth/rate-limit", () => ({ hostedAuthRateLimitStorage: () => ({ consume }) }));

const kinds = ["run", "walk", "hike", "ride", "sauna", "cold_plunge", "lift", "other"] as const;
const answers = (kind: RecordedActivityKind, route: number, timer: number) => [
  { type: "predicate", name: "route", probability: route },
  { type: "choice", name: "kind", choice: kind, confidence: 0.9,
    probabilities: kinds.map(value => ({ value, probability: value === kind ? 0.9 : 0.02 })) },
  { type: "predicate", name: "timer", probability: timer },
] as const;
const memberId = "fixture-recorder";
const decide = (name: string) => decideHealthActivityKind({
  name, memberId, signal: new AbortController().signal,
});
const fallback = (name: string) => ({ name, kind: "other", timer: false, decided: false });

beforeEach(() => {
  vi.stubEnv("MURPH_HEALTH_ACTIVITY_DECISIONS", "true");
  vi.stubEnv("OPENAI_API_KEY", "fixture-api-key");
  vi.stubEnv("HOSTED_CONTACT_PRIVACY_CURRENT_KEY_VERSION", "v2");
  vi.stubEnv("HOSTED_CONTACT_PRIVACY_KEYS", "v2:" + Buffer.alloc(32, 57).toString("base64"));
  const rows = new Map<string, { kind: RecordedActivityKind; route: boolean; timer: boolean }>();
  findUnique.mockImplementation(async ({ where }) => rows.get(where.key) ?? null);
  createManyAndReturn.mockImplementation(async ({ data }) => {
    if (rows.has(data.key)) return [];
    rows.set(data.key, data);
    return [data];
  });
  consume.mockResolvedValue({ allowed: true, retryAfter: 0 });
});
afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("sends only the admitted name in three question instructions", async () => {
  const name = "Forest hike";
  post.mockResolvedValue({ model: GAME_IDEAS_MODEL, usage: {}, answers: answers("walk", 0.6, 0.2) });
  await decide(name);
  expect(findUnique).toHaveBeenCalledTimes(1);
  expect(consume).toHaveBeenCalledExactlyOnceWith(`health-activity-kind:member:${memberId}`, { max: 30, window: 86_400 });
  expect(post).toHaveBeenCalledExactlyOnceWith("/decisions", {
    maxRetries: 0, timeout: 3_000, signal: expect.any(AbortSignal),
    body: {
      model: GAME_IDEAS_MODEL, input: expect.not.stringContaining(name),
      questions: [
        { type: "choice", name: "kind", instructions: expect.stringContaining(name),
          choices: kinds.map(value => ({ value, description: expect.stringMatching(/\S/u) })) },
        { type: "predicate", name: "route", instructions: expect.stringContaining(name) },
        { type: "predicate", name: "timer", instructions: expect.stringContaining(name) },
      ],
    },
  });
  const body = JSON.stringify(post.mock.calls[0][1].body);
  expect(body.split(name)).toHaveLength(4);
  expect(body).not.toContain(memberId);
});

it.each([
  ["Forest hike", "hike", 0.5, 0.49, "hike", false],
  ["Canal stroll", "walk", 0.5, 0, "walk", false],
  ["Cycling", "ride", 0.9, 0, "ride", false],
  ["Spin class", "ride", 0.49, 0.1, "other", false],
  ["Steam room", "sauna", 0, 0, "sauna", true],
  ["Cool dip", "cold_plunge", 0, 0, "cold_plunge", true],
  ["Plank", "other", 0, 0.5, "other", true],
  ["Trail jog", "run", 1, 0, "run", false],
  ["Powerlifting", "lift", 0, 0, "lift", false],
] as const)("maps the most likely recorder and thresholds for %s", async (name, closest, route, timer, kind, useTimer) => {
  post.mockResolvedValue({ answers: answers(closest, route, timer) });
  expect(await decide(name)).toEqual({ name, kind, timer: useTimer, decided: true });
});

it("reuses a normalized opaque key across members", async () => {
  post.mockResolvedValue({ answers: answers("hike", 1, 0) });
  const name = "Ｆorest hike";
  expect(await decide(name)).toEqual({ name, kind: "hike", timer: false, decided: true });
  const [{ data, skipDuplicates }] = createManyAndReturn.mock.calls[0];
  expect(skipDuplicates).toBe(true);
  expect(data).toEqual({ key: expect.stringMatching(/^name:v2:v2:[A-Za-z0-9_-]{43}$/u), kind: "hike", route: true, timer: false });
  // The kind is a closed value; the key carries no part of the name or the member.
  expect(data.key).not.toMatch(/forest|hike|recorder/iu);
  expect(await decideHealthActivityKind({ name: "FOREST HIKE", memberId: "fixture-partner",
    signal: new AbortController().signal })).toEqual({ name: "FOREST HIKE", kind: "hike", timer: false, decided: true });
  expect(post).toHaveBeenCalledTimes(1);
  expect(consume).toHaveBeenCalledTimes(1);
  expect(createManyAndReturn).toHaveBeenCalledTimes(1);
});

it("uses the winning stored answer when another request inserts first", async () => {
  findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ kind: "sauna", route: false, timer: false });
  createManyAndReturn.mockResolvedValueOnce([]);
  post.mockResolvedValue({ answers: answers("other", 0, 0) });
  expect(await decide("Heat session")).toEqual({ name: "Heat session", kind: "sauna", timer: true, decided: true });
  expect(createManyAndReturn).toHaveBeenCalledWith({ data: expect.objectContaining({ kind: "other" }), select: { kind: true, route: true, timer: true }, skipDuplicates: true });
});

const [route, choice, timer] = answers("walk", 0.8, 0);
it.each([
  ["absent answers", {}],
  ["missing timer", { answers: [choice, route] }],
  ["duplicate predicate", { answers: [choice, route, route] }],
  ["extra answer", { answers: [choice, route, timer, choice] }],
  ["refusal", { answers: [choice, route, { name: "timer", type: "refusal" }] }],
  ["out-of-range probability", { answers: [choice, route, { ...timer, probability: 2 }] }],
  ["missing kind", { answers: [{ ...choice, probabilities: choice.probabilities.slice(1) }, route, timer] }],
  ["duplicate kind", { answers: [{ ...choice, probabilities: kinds.map(() => ({ value: "walk", probability: 0.1 })) }, route, timer] }],
  ["unknown kind", { answers: [{ ...choice, probabilities: [
    ...choice.probabilities.slice(1), { value: "cycle", probability: 0.8 },
  ] }, route, timer] }],
])("returns an uncached fallback on %s", async (_case, payload) => {
  post.mockResolvedValueOnce(payload).mockResolvedValueOnce({ answers: answers("walk", 1, 0) });
  expect(await decide("Trail loop")).toEqual(fallback("Trail loop"));
  expect(createManyAndReturn).not.toHaveBeenCalled();
  expect(await decide("Trail loop")).toMatchObject({ kind: "walk", decided: true });
});

it.each(["request", "deadline"])("honors the %s abort signal before caching", async source => {
  const request = new AbortController();
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  post.mockImplementation(async () => {
    (source === "request" ? request : deadline).abort();
    return { answers: answers("run", 1, 1) };
  });
  const name = "Track intervals";
  expect(await decideHealthActivityKind({ name, memberId, signal: request.signal })).toEqual(fallback(name));
  expect(post.mock.calls[0][1].signal.aborted).toBe(true);
  expect(timeout).toHaveBeenCalledWith(3_000);
  expect(createManyAndReturn).not.toHaveBeenCalled();
});

it("falls back when the provider fails", async () => {
  post.mockRejectedValue(new Error("fixture service failure"));
  expect(await decide("Stretch")).toEqual(fallback("Stretch"));
  expect(createManyAndReturn).not.toHaveBeenCalled();
});

it.each([["false", "fixture-key"], ["true", ""]])("skips lookup, budget and provider when disabled or unconfigured", async (flag, key) => {
  vi.stubEnv("MURPH_HEALTH_ACTIVITY_DECISIONS", flag);
  vi.stubEnv("OPENAI_API_KEY", key);
  expect(await decide("Spin")).toEqual(fallback("Spin"));
  expect(findUnique).not.toHaveBeenCalled();
  expect(consume).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it("skips the provider and storage write when the daily budget is used up", async () => {
  consume.mockResolvedValue({ allowed: false, retryAfter: 50 });
  expect(await decide("Rowing")).toEqual(fallback("Rowing"));
  expect(post).not.toHaveBeenCalled();
  expect(createManyAndReturn).not.toHaveBeenCalled();
});

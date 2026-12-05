import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { healthTimeTaskLookupKeys } from "../hosted-onboarding/contact-privacy-core";
import type { StoredTerms, TermWords } from "../game/rules";
import { catalogVersion, interpretTaskDecision, taskChoices, type TaskResolution } from "./task-decision";
import { lookupTimeTask, resolveCreditedDayTask, resolveTimeTask } from "./task-resolver";

const { post, consume, findMany, findUnique, createMany } = vi.hoisted(() => ({
  post: vi.fn(), consume: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), createMany: vi.fn(),
}));
vi.mock("openai", () => ({ default: class { decisions = { create: post }; } }));
vi.mock("../prisma", () => ({ getPrisma: () => ({ healthTimeTaskDecision: { findMany, findUnique, createMany } }) }));
vi.mock("../better-auth/rate-limit", () => ({ hostedAuthRateLimitStorage: () => ({ consume }) }));

const member = "fixture-resolver";
const signal = () => new AbortController().signal;
const resolve = (text: string, id = member) => resolveTimeTask(text, id, signal());
function payload(id: string, amount = 1, single = 1, score = 1) {
  return { answers: [
    { type: "choice", name: "action", choice: id, confidence: score, probabilities: taskChoices.map(c => ({ value: c.value, probability: c.value === id ? score : 0 })) },
    { type: "predicate", name: "amount", probability: amount },
    { type: "predicate", name: "single", probability: single },
  ] };
}
const keys = [1, 2].map(i => `v${i}:${Buffer.alloc(32, i).toString("base64url")}`);
const stored: (TaskResolution & { lookup: string })[] = [];
beforeEach(() => {
  vi.resetAllMocks();
  stored.length = 0;
  vi.stubEnv("MURPH_GAME_ENABLED", "true");
  for (const flag of ["FEED", "YOU", "TIME"]) vi.stubEnv(`MURPH_HEALTH_${flag}_MEMBER_IDS`, "*");
  vi.stubEnv("OPENAI_API_KEY", "fixture-eval");
  vi.stubEnv("HOSTED_CONTACT_PRIVACY_KEYS", keys[0]);
  vi.stubEnv("HOSTED_CONTACT_PRIVACY_CURRENT_KEY_VERSION", "v1");
  consume.mockResolvedValue({ allowed: true });
  findMany.mockImplementation(({ where }) => stored.filter(row => row.catalogVersion === where.catalogVersion && where.lookup.in.includes(row.lookup)));
  createMany.mockImplementation(({ data }) => stored.push(data));
  findUnique.mockImplementation(({ where }) => {
    const row = stored.find(item => item.lookup === where.catalogVersion_lookup.lookup && item.catalogVersion === where.catalogVersion_lookup.catalogVersion);
    if (!row) return null;
    return { catalogVersion: row.catalogVersion, class: row.class, dose: row.dose, unit: row.unit };
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("answers catalogue titles and aliases even without a provider", async () => {
  vi.stubEnv("OPENAI_API_KEY", "");
  for (const [text, id] of [["  ＲＵＮ ", "running"], ["weight training", "strength_session"], ["meditation", "meditation"]]) {
    expect(await resolve(text)).toMatchObject({ catalogVersion, class: id });
  }
  expect(findMany).not.toHaveBeenCalled();
  expect(consume).not.toHaveBeenCalled();
});

it("reuses the stored winner across members and read-key epochs, scoped to the catalogue", async () => {
  const text = "Jog for 19 minutes";
  post.mockResolvedValue(payload("running"));
  const first = await resolve(text);
  expect(first).toEqual({ catalogVersion, class: "running", dose: 19, unit: "session minutes" });
  expect(consume).toHaveBeenCalledExactlyOnceWith(`health-time-task:member:${member}`, { max: 30, window: 86_400 });
  expect(createMany).toHaveBeenCalledWith({ data: { ...first, lookup: expect.stringMatching(/^task-v2:hbidx:health-time-task:v1:[a-f0-9]{64}$/u) }, skipDuplicates: true });
  vi.stubEnv("HOSTED_CONTACT_PRIVACY_KEYS", keys.join(","));
  vi.stubEnv("HOSTED_CONTACT_PRIVACY_CURRENT_KEY_VERSION", "v2");
  vi.stubEnv("OPENAI_API_KEY", "");
  expect(await resolve(text.toUpperCase(), "fixture-second")).toEqual(first);
  expect(consume).toHaveBeenCalledTimes(1);
  stored[0].catalogVersion = "earlier-catalog";
  vi.stubEnv("OPENAI_API_KEY", "fixture-eval");
  expect(await resolve(text)).toEqual(first);
  expect(stored[1].lookup).toMatch(/^task-v2:hbidx:health-time-task:v2:/u);
  expect(post).toHaveBeenCalledTimes(2);
});

it("returns the persisted answer when a concurrent miss wins", async () => {
  post.mockResolvedValue(payload("running"));
  const winner = { catalogVersion, class: "running", unit: "session minutes", dose: null };
  findUnique.mockResolvedValue(winner);
  expect(await resolve("Jog one lap")).toEqual(winner);
});

it.each(["budget", "failure", "deadline", "unknown", "subthreshold", "compound", "malformed", "duplicate"])(
  "abstains without writing after %s", async reason => {
    const task = "Jog around the pond";
    if (reason === "budget") consume.mockResolvedValue({ allowed: false });
    else if (reason === "failure") post.mockRejectedValue(new Error("unavailable"));
    else if (reason === "deadline") {
      const abort = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
      post.mockImplementation(() => { abort.abort(); return payload("running"); });
    } else if (reason === "malformed") post.mockResolvedValue({ answers: [] });
    else if (reason === "duplicate") {
      const answer = payload("running");
      answer.answers[2] = answer.answers[1];
      post.mockResolvedValue(answer);
    } else post.mockResolvedValue(payload(reason === "unknown" ? "undecided" : "running", 1, reason === "compound" ? 0 : 1, reason === "subthreshold" ? 0.94 : 1));
    const decision = await lookupTimeTask(task, member, catalogVersion, signal(), "publication");
    if (["unknown", "subthreshold", "compound"].includes(reason)) expect(decision).toBeNull();
    else expect(decision).toBeUndefined();
    expect(createMany).not.toHaveBeenCalled();
    if (reason === "budget") expect(post).not.toHaveBeenCalled();
    if (reason === "deadline") expect(AbortSignal.timeout).toHaveBeenCalledWith(3000);
  },
);

it.each([
  ["run for 4 days", "running", 1, null], ["jog 6 miles", "running", 1, null],
  ["jog 85 minutes this week", "running", 0, null], ["jog 1 h 14 min", "running", 1, 74],
  ["swim for a quarter hour", "swimming", 1, 15], ["sleep for 7.5 hours", "sleep_duration", 1, 7.5],
  ["end today at 6,200 steps", "steps_day", 1, 6200], ["eat 31 grams throughout today", "whole_day_fibre", 1, 31],
  ["25 pullups", "pullups", 1, null], ["hold plank for 2 minutes", "plank", 1, null],
  ["dance 15 to 23 minutes", "dance", 1, null], ["half-court drills for 8 minutes", "basketball", 1, 8],
  ["ride for 29 minutes on 2 days", "cycling", 1, 29], ["dance for 1/2 hour", "dance", 1, null],
  ["cook 3 meals", "cooking", 1, 3], ["hit a total of 730 steps", "photo_step_goal", 1, 730],
  ["steam room for 9 minutes", "generic_sauna", 1, 9],
] as const)("checks per-completion units for %s", (text, id, amount, dose) => {
  expect(interpretTaskDecision(text, payload(id, amount))).toMatchObject({ class: id, dose });
});
it("rejects a stated out-of-range amount and a contradictory task", () => {
  expect(interpretTaskDecision("pedal for 800 minutes", payload("cycling"))).toBeNull();
  expect(interpretTaskDecision("skip the session", payload("strength_session", 1, 0))).toBeNull();
});

it("uses the accepted seat override or group default on the credited day, inheriting scalar edits", async () => {
  const terms: StoredTerms = { v: 1, versions: [1, 3, 6].map((fromDay, i) => ({ fromDay, n: i + 1, stakes: [], schedule: { count: 2 } })) };
  const words: TermWords = { v: 1, versions: [
    { n: 1, tasks: [{ seat: 2, text: "pullups" }], defaultTask: "reading", stakes: [] },
    { n: 2, tasks: [{ seat: 2, text: "pushups" }], stakes: [] },
  ] };
  const day = (seat: number, index: number) => resolveCreditedDayTask({ terms, words }, { seat, memberId: member }, index, catalogVersion, signal());
  expect(await day(2, 2)).toEqual(await resolve("pullups"));
  expect(await day(2, 3)).toEqual(await resolve("pushups"));
  expect(await day(2, 6)).toEqual(await resolve("pushups"));
  expect(await day(3, 1)).toEqual(await resolve("reading"));
  expect(await day(3, 4)).toBeNull();
});

function credit(text: string, pinned = catalogVersion) {
  return resolveCreditedDayTask({
    terms: { v: 1, versions: [{ fromDay: 1, n: 1, schedule: { count: 1 }, stakes: [] }] },
    words: { v: 1, versions: [{ n: 1, tasks: [{ seat: 1, text }], stakes: [] }] },
  }, { seat: 1, memberId: member }, 1, pinned, signal());
}

it("returns a cold credited day without spending, dispatching or writing", async () => {
  post.mockResolvedValue(payload("walking"));
  expect(await credit("Walk the towpath")).toBeNull();
  expect(findMany).toHaveBeenCalledTimes(1);
  expect(consume).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
  expect(createMany).not.toHaveBeenCalled();
});

it("honors the outstanding pin for both exact titles and warmed words", async () => {
  const prior = "fixture-older";
  const text = "Walk the towpath";
  post.mockResolvedValue(payload("walking"));
  const current = await resolve(text);
  expect(current?.class).toBe("walking");
  stored.push({ ...stored[0], catalogVersion: prior, dose: 12 });
  expect(await credit(text, prior)).toEqual({ ...current, catalogVersion: prior, dose: 12 });
  expect(await credit(text)).toEqual(current);
  expect(await credit("pullups", prior)).toBeNull();
  expect(await credit("pullups")).toMatchObject({ catalogVersion, class: "pullups" });
  expect(post).toHaveBeenCalledOnce();
});

it("leaves a cache-only miss and an unavailable catalogue pending without provider work", async () => {
  for (const [revision, mode] of [[catalogVersion, "cache-only"], ["fixture-older", "publication"]] as const) {
    expect(await lookupTimeTask("custom challenge", member, revision, signal(), mode)).toBeUndefined();
  }
  expect(findMany).toHaveBeenCalledTimes(2);
  expect(consume).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
  expect(createMany).not.toHaveBeenCalled();
});

it("ignores decisions written before the policy correction", async () => {
  const text = "Jog in the courtyard";
  stored.push({ lookup: healthTimeTaskLookupKeys(text.toLowerCase()).current, catalogVersion,
    class: "running", dose: 11, unit: "session minutes" });
  expect(await credit(text)).toBeNull();
  post.mockResolvedValue(payload("running", 0));
  expect(await resolve(text)).toMatchObject({ dose: null });
  expect(post).toHaveBeenCalledOnce();
  expect(await credit(text)).toMatchObject({ dose: null });
});

it.each(["choice", "confidence"])("rejects and never stores a choice answer missing %s", async field => {
  const answer = payload("walking");
  Reflect.deleteProperty(answer.answers[0], field);
  post.mockResolvedValue(answer);
  expect(await resolve("Walk the towpath")).toBeNull();
  expect(createMany).not.toHaveBeenCalled();
});

it("disables SDK prompt caching for the private task request", async () => {
  post.mockResolvedValue(payload("walking"));
  await resolve("Walk the towpath");
  const [body, options] = post.mock.calls[0];
  expect(body.prompt_cache_options).toEqual({ mode: "explicit" });
  expect(JSON.stringify(body)).not.toContain("prompt_cache_breakpoint");
  expect(options).toMatchObject({ timeout: 3000, maxRetries: 0 });
});

it.each([
  "dance for two and a half hours", "dance for 2 and 1/2 hours", "dance for 2½ hours",
  "dance between 16 and 22 minutes", "dance for twelve or fifteen minutes",
  "dance for 16 minutes to 22", "dance for 16 minutes x2", "dance 3x 16 minutes",
  "dance for 16 minutes per side", "dance for half an hour twice",
  "dance for a day and four hours", "dance for four hours and one day",
  "dance for up to sixteen minutes", "dance for 16 minutes per-side",
  "dance for an hour and a half", "dance for 1 hour and a half", "dance for 1 h and 1/2 h",
])("never publishes a partial or repeated quantity for %s", text => {
  // A conservative parser can abstain on these forms.
  expect(interpretTaskDecision(text, payload("dance"))).toMatchObject({ class: "dance", dose: null });
});
it("keeps a recognized class when the rejected quantity is out of bounds", () => {
  expect(interpretTaskDecision("swim before a 12-hour shift", payload("swimming", 0))).toMatchObject({
    class: "swimming", dose: null,
  });
});

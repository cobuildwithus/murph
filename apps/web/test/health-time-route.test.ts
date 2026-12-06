import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "../app/api/game/v1/health/time/quote/route";
import { catalogVersion, taskChoices } from "../src/lib/health-time/task-decision";
import { GET } from "../app/api/game/v1/health/time/route";
import { hostedOnboardingError } from "../src/lib/hosted-onboarding/errors";

const { requireAuth, current, consent, consume, read, published, fresh, games, provider, cache } = vi.hoisted(() => ({
  requireAuth: vi.fn(), current: vi.fn(), consent: vi.fn(), consume: vi.fn(), read: vi.fn(),
  published: vi.fn(), fresh: vi.fn(), games: vi.fn(), provider: vi.fn(),
  cache: { findMany: vi.fn(), createMany: vi.fn(), findUnique: vi.fn() },
}));
vi.mock("openai", () => ({ default: class { decisions = { create: provider }; } }));
vi.mock("../src/lib/health-you/read", () => ({ readTimePublication: published, currentTimePublication: fresh }));
vi.mock("../src/lib/game/crypto", () => ({ openGameTexts: (rows: { value: string }[]) => rows.map(r => r.value) }));
vi.mock("../src/lib/health-wins/crypto", () => ({ openHealthTexts: (rows: { value: string }[]) => rows.map(r => r.value) }));
vi.mock("../src/lib/game/http/auth", () => ({ requireGameMemberAuth: requireAuth }));
vi.mock("../src/lib/better-auth/native-auth", () => ({ assertHostedNativeMemberAuthCurrentForRead: current }));
vi.mock("../src/lib/browser-vault/authority", () => ({ assertBrowserVaultMemberAuthority: consent }));
vi.mock("../src/lib/better-auth/rate-limit", () => ({ hostedAuthRateLimitStorage: () => ({ consume }) }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({
  $queryRaw: games, healthTimeTaskDecision: cache,
  $transaction: (work: (tx: object) => unknown) => work({}), healthTimeEntry: { findMany: read },
}) }));

const req = new Request("https://unit.example.test/api/game/v1/health/time");
const memberId = "fixture-time-owner";
const denied = () => hostedOnboardingError({ httpStatus: 403, code: "HOSTED_CONSENT_REQUIRED", message: "Consent required." });
beforeEach(() => {
  vi.resetAllMocks();
  requireAuth.mockResolvedValue({ member: { id: memberId } });
  consume.mockResolvedValue({ allowed: true });
  vi.stubEnv("MURPH_GAME_ENABLED", "true");
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it(
  "returns private 404 before rate limiting or loading when games are disabled", async () => {
    vi.stubEnv("MURPH_GAME_ENABLED", "false");
    const response = await GET(req);
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(consume).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  },
);
it("requires an authenticated member", async () => {
  requireAuth.mockRejectedValue(hostedOnboardingError({ httpStatus: 401, code: "AUTH_REQUIRED", message: "Sign in." }));
  expect((await GET(req)).status).toBe(401);
  expect(consume).not.toHaveBeenCalled();
});
it("spends the member's minute budget before opening health data", async () => {
  consume.mockResolvedValue({ allowed: false });
  expect((await GET(req)).status).toBe(429);
  expect(consume).toHaveBeenCalledWith(`health-time:member:${memberId}`, { max: 60, window: 60 });
  expect(read).not.toHaveBeenCalled();
});
it("serves only the authenticated owner's balance with current authority", async () => {
  const result = { balance: 0, week: 0, today: 0, since: null, entries: [], groups: [], cards: [], ideas: {} };
  read.mockResolvedValue([]);
  const response = await GET(req);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(result);
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ memberId }) }));
  expect(current).toHaveBeenCalledTimes(2);
  expect(consent).toHaveBeenCalledTimes(2);
});
it("returns the private-health denial on withdrawal before opening the ledger", async () => {
  consent.mockRejectedValue(denied());
  expect((await GET(req)).status).toBe(403);
  expect(read).not.toHaveBeenCalled();
});
it("withholds a loaded balance when consent is withdrawn during the read", async () => {
  read.mockImplementation(() => {
    consent.mockRejectedValue(denied());
    return [];
  });
  const response = await GET(req);
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: "HOSTED_CONSENT_REQUIRED" } });
  expect(read).toHaveBeenCalledOnce();
});

const day = "2032-05-03";
function setupWeek(schedule: { lift?: number } = { lift: 4 }) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(day + "T12:00:00Z"));
  const pin = { version: "time-5", week: day, zone: "UTC", age: 48, sex: "2", lane: "sessions", eligible: true,
    movement_ok: true, zones_ok: false, food_ok: false, gap: 0, coverage: 0, panel: 0, step_provider: null,
    sleep_provider: null, reserve: {}, history: {}, schedule, step_wear: "unknown" };
  const receipt = { kind: "week_pin", version: 3, weekStart: day, state: { pin, catalogVersion } };
  read.mockResolvedValue([{ kind: receipt.kind, day: new Date(day), sequence: 1, receiptEncrypted: JSON.stringify(receipt) }]);
  published.mockResolvedValue({ eligible: true, asOf: day, timeZone: "UTC", dates: [day], zones: [], stepCounts: [] });
  fresh.mockResolvedValue(true);
  vi.stubEnv("OPENAI_API_KEY", "test-only");
  vi.stubEnv("HOSTED_CONTACT_PRIVACY_KEYS", `v1:${Buffer.alloc(32, 3).toString("base64url")}`);
  vi.stubEnv("HOSTED_CONTACT_PRIVACY_CURRENT_KEY_VERSION", "v1");
  cache.findMany.mockResolvedValue([]);
}

function postBody(body: string) {
  return POST(new Request(req.url + "/quote", { method: "POST", body }));
}
const quote = (text: string) => postBody(JSON.stringify({ text }));
function captureLogs() {
  return (["debug", "info", "log", "warn", "error"] as const).map(method => vi.spyOn(console, method).mockImplementation(() => {}));
}

it("enforces the health switch, a distinct minute budget and private authority for quotes", async () => {
  vi.stubEnv("MURPH_GAME_ENABLED", "false");
  const disabled = await quote("rowing");
  expect(disabled.status).toBe(404);
  expect(disabled.headers.get("Cache-Control")).toBe("private, no-store");
  expect(consume).not.toHaveBeenCalled();
  vi.stubEnv("MURPH_GAME_ENABLED", "true");
  consume.mockResolvedValueOnce({ allowed: false });
  expect((await quote("rowing")).status).toBe(429);
  expect(consume).toHaveBeenCalledExactlyOnceWith(`health-time-quote:member:${memberId}`, { max: 60, window: 60 });
  consent.mockRejectedValue(denied());
  expect((await quote("rowing")).status).toBe(403);
  expect(published).not.toHaveBeenCalled();
});

it.each(["", " ", "z".repeat(201), 23])("rejects invalid game task text", async value => {
  expect((await postBody(JSON.stringify({ text: value }))).status).toBe(400);
  expect(read).not.toHaveBeenCalled();
});

it("keeps private words out of parser and unexpected-error logs and responses", async () => {
  const logs = captureLogs();
  const marker = "synthetic-cobalt-trail";
  const invalid = await postBody(marker);
  expect(invalid.status).toBe(400);
  published.mockRejectedValue(new Error(marker));
  const failed = await quote(marker);
  expect(failed.status).toBe(503);
  expect(await failed.text() + await invalid.text()).not.toContain(marker);
  expect(JSON.stringify(logs.map(log => log.mock.calls))).not.toContain(marker);
});

it.each(["missing pin", "stale publication", "restricted", "no dose", "no class", "budget", "timeout", "zero"])(
  "returns a successful null quote for %s", async reason => {
    setupWeek();
    let text = "strength session";
    if (reason === "missing pin") read.mockResolvedValue([]);
    if (reason === "stale publication") fresh.mockResolvedValue(false);
    if (reason === "restricted") published.mockResolvedValue({ eligible: true, asOf: day, timeZone: "UTC", dates: [] });
    if (reason === "no dose") text = "running";
    if (reason === "no class") text = "77";
    if (reason === "budget" || reason === "timeout") {
      text = "Jog beside the sundial for sixteen minutes";
      if (reason === "budget") consume.mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce({ allowed: false });
      else provider.mockRejectedValue(new DOMException("Deadline", "TimeoutError"));
    }
    if (reason === "zero") {
      const rows = await read();
      const receipt = { kind: "occurrence", weekStart: day, class: "strength_session", dose: 1, unit: "session",
        standard: [0, 1, 1], modelVersion: "fixture", catalogVersion, sourceKind: "game_photo", sourceId: "fixture-photo",
        settlement: { version: 3, state: { fact: { slot: "lift", day, dose: 1, id: "strength_session/" + day } } } };
      read.mockResolvedValue([...rows, { kind: receipt.kind, day: new Date(day), sequence: 2, receiptEncrypted: JSON.stringify(receipt) }]);
    }
    const response = await quote(text);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ amount: null });
    expect(cache.createMany).not.toHaveBeenCalled();
    if (reason === "budget") expect(provider).not.toHaveBeenCalled();
  },
);

it("withholds a first strength quote until its weekly frequency is known", async () => {
  setupWeek({});
  const response = await quote("strength session");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ amount: null });
});

it.each(["Jog around the sundial for 26 minutes", "run for 32 minutes at 5 mph", "strength session"])(
  "prices a task before creation and on its live card with the same pin", async text => {
    setupWeek();
    const logs = captureLogs();
    provider.mockResolvedValue({ answers: [
      { type: "choice", name: "action", choice: "running", confidence: 1,
        probabilities: taskChoices.map(c => ({ value: c.value, probability: Number(c.value === "running") })) },
      { type: "predicate", name: "amount", probability: 1 }, { type: "predicate", name: "single", probability: 1 },
    ] });
    cache.createMany.mockImplementation(({ data }) => {
      cache.findUnique.mockResolvedValue(data);
      cache.findMany.mockResolvedValue([data]);
    });
    const before = await quote(text);
    expect(before.status).toBe(200);
    const { amount } = await before.json();
    expect(amount).toBeGreaterThan(0);
    expect(consent).toHaveBeenCalledTimes(2);
    if (text.startsWith("Jog")) {
      expect(cache.createMany).toHaveBeenCalledExactlyOnceWith({ data: { catalogVersion, class: "running", dose: 26,
        unit: "session minutes", lookup: expect.stringMatching(/^task-v2:hbidx:health-time-task:v1:[a-f0-9]{64}$/u) }, skipDuplicates: true });
      expect(consume).toHaveBeenCalledWith(`health-time-task:member:${memberId}`, { max: 30, window: 86400 });
    } else expect(provider).not.toHaveBeenCalled();
    expect(JSON.stringify(logs.map(log => log.mock.calls)).toLowerCase()).not.toContain(text.toLowerCase());

    games.mockResolvedValue([{ gameId: "fixture-game", seat: 1, joined: new Date(day), leftAt: null, zone: "UTC",
      first: day, length: 7, status: "live", owner: "fixture-creator",
      terms: { v: 1, versions: [{ n: 1, fromDay: 0, schedule: { count: 2 }, stakes: [] }] },
      encrypted: JSON.stringify({ v: 1, versions: [{ n: 1, stakes: [], tasks: [{ seat: 1, text }] }] }) }]);
    const live = await GET(req);
    expect(live.status).toBe(200);
    expect((await live.json()).cards).toEqual([{ gameId: "fixture-game", amount }]);
  },
);

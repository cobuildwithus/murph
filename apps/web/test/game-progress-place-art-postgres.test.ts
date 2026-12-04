import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrisma } from "../src/lib/prisma";

const images = vi.hoisted(() => ({ putPrivateImage: vi.fn(), purgePrivateImage: vi.fn(), privateImageDelivery: vi.fn() }));
vi.mock("../src/lib/hosted-execution/control", () => ({ readHostedExecutionControlClientIfConfigured: () => images }));
const after = vi.hoisted(() => ({ jobs: [] as (() => Promise<void>)[] }));
vi.mock("next/server", () => ({ after: (job: () => Promise<void>) => { after.jobs.push(job); } }));
import { ART_DEADLINE_MS, artState, claimArt, ensureArt, finishArt, readArtBytes, readArtRows, spendImageAttempt } from "../src/lib/game/progress/place-art";
import { readPlaceStory, storyKey } from "../src/lib/game/progress/place-story";
import type OpenAI from "openai";

const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
if (enabled && !/^postgres(?:ql)?:\/\/[^/]*@(?:127\.0\.0\.1|localhost):\d+\/murph_test_[a-z0-9_]+$/u.test(process.env.DATABASE_URL ?? "")) throw new Error("Place art proof needs an isolated loopback test database.");
const db = getPrisma();
const day = new Date("2031-03-04T12:00:00.000Z");
const at = (ms: number) => new Date(day.getTime() + ms);
const STORY = { deadlineMs: 12_000, retryAfterMs: 60_000, budgeted: false };
const story = { title: "River mills town", facts: ["It sits on a river.", "Mills once ran here.", "A college is nearby."] };
const firstDay = new Date("2031-03-04"), nextDay = new Date("2031-03-05");

async function clear() {
  await db.gamePlaceArt.deleteMany({ where: { OR: [{ key: { startsWith: "poster:v1:test-" } }, { key: { startsWith: "story:v1:test-" } }] } });
  await db.gamePlaceArtBudget.deleteMany({ where: { day: { in: [firstDay, nextDay] } } });
}

describe.skipIf(!enabled)("shared place art store", () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    after.jobs.length = 0;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(day);
    await clear();
  });
  afterEach(() => { vi.useRealTimers(); });
  afterAll(clear);

  it("gives one of many concurrent readers the attempt, and counts it once", async () => {
    const claims = await Promise.all(Array.from({ length: 8 }, () => claimArt("poster:v1:test-a", "poster", day)));
    expect(claims.filter(claim => claim === 1)).toHaveLength(1);
    expect(claims.filter(claim => claim === null)).toHaveLength(7);
    expect((await db.gamePlaceArtBudget.findUniqueOrThrow({ where: { day: new Date("2031-03-04") } })).attempts).toBe(1);
  });

  it("spends one day's image allowance across place art and run paintings, and starts again the next UTC day", async () => {
    await db.gamePlaceArtBudget.create({ data: { day: firstDay, attempts: 149 } });
    const spent = await Promise.all([spendImageAttempt(undefined, day), spendImageAttempt(undefined, day)]);
    expect(spent.filter(Boolean)).toHaveLength(1);
    expect(await claimArt("poster:v1:test-d", "poster", day)).toBeNull();
    expect(await db.gamePlaceArt.count({ where: { key: "poster:v1:test-d" } })).toBe(0);
    expect((await db.gamePlaceArtBudget.findUniqueOrThrow({ where: { day: firstDay } })).attempts).toBe(150);
    expect(await spendImageAttempt(undefined, nextDay)).toBe(true);
    expect((await db.gamePlaceArtBudget.findUniqueOrThrow({ where: { day: nextDay } })).attempts).toBe(1);
  });

  it("retires shared area paintings after the drain, and clears paintings an older function left on deleted posts", async () => {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    const migration = await readFile(new URL("../prisma/contract-migrations/20261203130000_retire_area_paintings/migration.sql", import.meta.url), "utf8");
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL search_path = pg_temp");
      await client.query(`CREATE TEMP TABLE game_place_art (key text PRIMARY KEY, status text NOT NULL DEFAULT 'ready', released_claims int NOT NULL DEFAULT 0,
          CONSTRAINT game_place_art_status_check CHECK (status IN ('making', 'ready', 'failed', 'available')));
        CREATE TEMP TABLE game_area_art_member_budget (member_id text PRIMARY KEY);
        CREATE TEMP TABLE health_post (id text PRIMARY KEY, deleted_at timestamptz, painting_encrypted text);
        INSERT INTO game_place_art (key) VALUES ('area:v2:fixture'), ('poster:v1:fixture'), ('map:v1:card:fixture');
        INSERT INTO health_post VALUES ('live', NULL, 'sealed'), ('deleted', now(), 'sealed'), ('plain', now(), NULL);`);
      await client.query(migration);
      await client.query(migration);
      expect((await client.query("SELECT key FROM game_place_art ORDER BY key")).rows.map(row => row.key)).toEqual(["map:v1:card:fixture", "poster:v1:fixture"]);
      expect((await client.query("SELECT to_regclass('pg_temp.game_area_art_member_budget') AS name")).rows[0].name).toBeNull();
      expect((await client.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE column_name = 'released_claims' AND table_schema LIKE 'pg_temp%'")).rows[0].n).toBe(0);
      expect((await client.query("SELECT id, painting_encrypted FROM health_post ORDER BY id")).rows).toEqual([
        { id: "deleted", painting_encrypted: null }, { id: "live", painting_encrypted: "sealed" }, { id: "plain", painting_encrypted: null },
      ]);
      await expect(client.query("UPDATE game_place_art SET status = 'available'")).rejects.toThrow(/game_place_art_status_check/u);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.end();
    }
  });

  it("publishes only the current claim and purges the late finisher's exclusive key", async () => {
    const key = "poster:v1:test-b";
    await ensureArt([{ key, kind: "poster", make: async () => Buffer.from("late") }], new Map());
    vi.setSystemTime(at(ART_DEADLINE_MS + 1));
    await ensureArt([{ key, kind: "poster", make: async () => Buffer.from("fresh") }], await readArtRows([key]));
    await after.jobs[1]!();
    await after.jobs[0]!();
    const [winner, loser] = images.putPrivateImage.mock.calls.map(([input]) => input);
    expect(winner).toMatchObject({ userId: "shared:place-art", mediaId: expect.stringMatching(/^x\//u), bytes: Buffer.from("fresh") });
    expect(loser.mediaId).not.toBe(winner.mediaId);
    expect(images.purgePrivateImage).toHaveBeenCalledExactlyOnceWith({ userId: winner.userId, mediaId: loser.mediaId });
    expect(await db.gamePlaceArt.findUniqueOrThrow({ where: { key } })).toMatchObject({
      attempts: 2, status: "ready", bytes: null, imageKey: winner.mediaId,
    });
    expect(await claimArt(key, "poster", at(10 * ART_DEADLINE_MS))).toBeNull();
    images.privateImageDelivery.mockResolvedValue({ url: "https://imagedelivery.net/test/photo?exp=1&sig=test", expiresAt: day.toISOString() });
    vi.stubGlobal("fetch", async () => new Response(winner.bytes, { headers: { "Content-Type": "image/jpeg" } }));
    expect(await readArtBytes(key)).toEqual(Buffer.from("fresh"));
    expect(images.privateImageDelivery).toHaveBeenCalledExactlyOnceWith({ userId: winner.userId, mediaId: winner.mediaId, variant: "photo" });
  });

  it("marks an unsuccessful stage failed even when best-effort cleanup fails", async () => {
    const key = "poster:v1:test-stage";
    images.putPrivateImage.mockRejectedValueOnce(new Error("upload unavailable"));
    images.purgePrivateImage.mockRejectedValueOnce(new Error("cleanup unavailable"));
    await ensureArt([{ key, kind: "poster", make: async () => Buffer.from("poster") }], new Map());
    await after.jobs[0]!();
    const { userId, mediaId } = images.putPrivateImage.mock.calls[0]![0];
    expect(images.purgePrivateImage).toHaveBeenCalledExactlyOnceWith({ userId, mediaId });
    expect(await db.gamePlaceArt.findUniqueOrThrow({ where: { key } })).toMatchObject({ status: "failed", imageKey: null, bytes: null });
  });

  it("retries a failure after an hour, three attempts in all", async () => {
    expect(await claimArt("poster:v1:test-c", "poster", day)).toBe(1);
    expect(await finishArt("poster:v1:test-c", 1, { failure: "timeout" })).toBe(true);
    expect(await claimArt("poster:v1:test-c", "poster", at(60_000))).toBeNull();
    expect(await claimArt("poster:v1:test-c", "poster", at(3_600_001))).toBe(2);
    expect(await finishArt("poster:v1:test-c", 2, { failure: "refused" })).toBe(true);
    expect(await claimArt("poster:v1:test-c", "poster", at(7_200_002))).toBe(3);
    expect(await finishArt("poster:v1:test-c", 3, { failure: "generation_failed" })).toBe(true);
    expect(await claimArt("poster:v1:test-c", "poster", at(86_400_000))).toBeNull();
    expect(artState((await readArtRows(["poster:v1:test-c"])).get("poster:v1:test-c"), "poster")).toBeNull();
  });

  it("stops at the day's allowance and leaves an over-budget key unclaimed", async () => {
    await db.gamePlaceArtBudget.create({ data: { day: new Date("2031-03-04"), attempts: 150 } });
    expect(await claimArt("poster:v1:test-d", "poster", day)).toBeNull();
    expect(await db.gamePlaceArt.findUnique({ where: { key: "poster:v1:test-d" } })).toBeNull();
    // The next UTC day has its own allowance.
    expect(await claimArt("poster:v1:test-d", "poster", at(86_400_000))).toBe(1);
  });

  it("makes claimed art after the response and records a failed make", async () => {
    const started = await ensureArt([
      { key: "poster:v1:test-e", kind: "poster", make: async () => Buffer.from("poster") },
      { key: "poster:v1:test-f", kind: "poster", make: async () => { throw new Error("provider down"); } },
      { key: "poster:v1:test-g", kind: "poster", make: async () => Buffer.from("third") },
    ], new Map());
    expect([...started.keys()]).toEqual(["poster:v1:test-e", "poster:v1:test-f"]);
    expect(artState(started.get("poster:v1:test-e"), "poster")).toMatchObject({ state: "making", typicalSeconds: 8 });
    await Promise.all(after.jobs.map(job => job()));
    const rows = await readArtRows(["poster:v1:test-e", "poster:v1:test-f", "poster:v1:test-g"]);
    expect(artState(rows.get("poster:v1:test-e"), "poster")).toEqual({ state: "ready", path: "/api/game/v1/progress/art/poster%3Av1%3Atest-e" });
    expect(await db.gamePlaceArt.findUniqueOrThrow({ where: { key: "poster:v1:test-f" }, select: { status: true, failureCode: true } }))
      .toEqual({ status: "failed", failureCode: "generation_failed" });
    expect(rows.has("poster:v1:test-g")).toBe(false);
  });

  it("claims a story on its own lease and outside the image allowance", async () => {
    await db.gamePlaceArtBudget.create({ data: { day: new Date("2031-03-04"), attempts: 150 } });
    const claims = await Promise.all(Array.from({ length: 6 }, () => claimArt("story:v1:test-a", "story", day, STORY)));
    expect(claims.filter(claim => claim === 1)).toHaveLength(1);
    expect((await db.gamePlaceArt.findUniqueOrThrow({ where: { key: "story:v1:test-a" } })).kind).toBe("story");
    expect((await db.gamePlaceArtBudget.findUniqueOrThrow({ where: { day: new Date("2031-03-04") } })).attempts).toBe(150);
    // A story write is dead after 12 s; a poster's lease is unchanged.
    expect(await claimArt("story:v1:test-a", "story", at(12_001), STORY)).toBe(2);
    await db.gamePlaceArtBudget.delete({ where: { day: firstDay } });
    expect(await claimArt("poster:v1:test-h", "poster", day)).toBe(1);
    expect(await claimArt("poster:v1:test-h", "poster", at(12_001))).toBeNull();
  });

  it("retries a failed story after a minute, and reads an abandoned last try as failed", async () => {
    expect(await claimArt("story:v1:test-b", "story", day, STORY)).toBe(1);
    expect(await finishArt("story:v1:test-b", 1, { failure: "timeout" })).toBe(true);
    expect(await claimArt("story:v1:test-b", "story", at(30_000), STORY)).toBeNull();
    expect(await claimArt("story:v1:test-b", "story", at(60_001), STORY)).toBe(2);
    expect(await finishArt("story:v1:test-b", 2, { failure: "refused" })).toBe(true);
    expect(await claimArt("story:v1:test-b", "story", at(120_002), STORY)).toBe(3);
    // The third writer never finishes. Once its lease ends, it reads as failed and no one claims it.
    await db.gamePlaceArt.update({ where: { key: "story:v1:test-b" }, data: { startedAt: new Date(Date.now() - 13_000) } });
    const write = vi.fn();
    expect(await readPlaceStory({ id: "test-b", label: "Middle, Delaware, United States" },
      { client: { responses: { create: write } } as unknown as OpenAI })).toEqual({ state: "failed" });
    expect(write).not.toHaveBeenCalled();
  });

  it("starts one write for many first flips, and everyone after reads it", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const write = vi.fn(async () => { await gate; return { status: "completed", output_text: JSON.stringify(story) }; });
    const client = { responses: { create: write } } as unknown as OpenAI;
    const place = { id: "test-c", label: "Middle, Delaware, United States" };
    // Keep the winning writer in flight through the five concurrent reads.
    let readersFinished = 0;
    const views = await Promise.all(Array.from({ length: 6 }, async () => {
      const view = await readPlaceStory(place, { client });
      readersFinished += 1;
      if (readersFinished === 5) release();
      return view;
    }));
    expect(views.filter(view => view.state === "ready")).toHaveLength(1);
    expect(views.filter(view => view.state === "making")).toHaveLength(5);
    expect(await readPlaceStory(place, { client })).toEqual({ state: "ready", ...story });
    expect(write).toHaveBeenCalledTimes(1);
    expect(await db.gamePlaceArt.findUniqueOrThrow({ where: { key: storyKey(place.id) } })).toMatchObject({
      bytes: null, storyJson: JSON.stringify(story), imageKey: null,
    });
  });
});

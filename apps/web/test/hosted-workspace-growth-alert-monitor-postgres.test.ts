import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  HOSTED_WORKSPACE_GROWTH_DAILY_BYTES_THRESHOLD as THRESHOLD,
  readHostedWorkspaceGrowthHealth,
} from "@/src/lib/hosted-runtime-log/workspace-growth-alert-monitor";

const enabled = process.env.MURPH_TEST_POSTGRES_CONCURRENCY === "1";
const databaseUrl = process.env.DATABASE_URL ?? "";
if (enabled && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(databaseUrl).hostname)) {
  throw new Error("Workspace growth aggregate proof requires a local DATABASE_URL.");
}

describe.skipIf(!enabled)("workspace growth PostgreSQL aggregate", () => {
  const now = new Date("2026-12-08T16:00:00Z");
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 60 * 60_000);
  const client = new pg.Client({ connectionString: databaseUrl });
  const database = { async query<Row extends Record<string, unknown>>(sql: string, values?: readonly unknown[]) {
    return client.query<Row>(sql, values ? [...values] : undefined);
  } };
  const subject = (digit: string) => digit.repeat(8) + "0".repeat(56);
  beforeAll(async () => {
    await client.connect();
    // Connection-local synthetic table shadows any real table, with no durable writes.
    await client.query(`CREATE TEMP TABLE hosted_runtime_log (
      subject_key text, at timestamptz, event_code text, redacted_json jsonb
    )`);
  });
  afterAll(async () => { await client.end(); });
  beforeEach(async () => { await client.query("TRUNCATE pg_temp.hosted_runtime_log"); });

  async function snapshot(key: string, at: Date, bytes: unknown, input: {
    event?: string; files?: unknown; classes?: unknown;
  } = {}) {
    await client.query("INSERT INTO pg_temp.hosted_runtime_log VALUES ($1, $2, $3, $4::jsonb)", [
      key, at, input.event ?? "checkpoint.snapshot_finished", JSON.stringify({
        workspaceSnapshotPlainBytes: bytes, workspaceSnapshotFileCount: input.files ?? 100,
        ...(input.classes === undefined ? {} : { workspaceSnapshotClassSummary: input.classes }),
      }),
    ]);
  }
  async function growth(key: string, sizes: readonly [number, number, number], files = [100, 100, 100]) {
    await snapshot(key, hoursAgo(47), sizes[0], { files: files[0] });
    await snapshot(key, hoursAgo(25), sizes[1], { files: files[1] });
    await snapshot(key, hoursAgo(1), sizes[2], { files: files[2] });
  }

  it.each([
    [THRESHOLD - 1, THRESHOLD, false],
    [THRESHOLD, THRESHOLD - 1, false],
    [THRESHOLD, THRESHOLD, true],
  ])("alerts only when both days grow by the threshold (%s then %s)", async (previousDay, lastDay, alerts) => {
    await growth(subject("a"), [50_000_000, 50_000_000 + previousDay, 50_000_000 + previousDay + lastDay]);
    const health = await readHostedWorkspaceGrowthHealth({ now, database });
    expect(health.anomalous).toBe(alerts);
    expect(health.subjects).toHaveLength(alerts ? 1 : 0);
  });

  it("reports growth from each subject's own first, middle and last snapshots", async () => {
    await growth(subject("a"), [100_000_000, 130_000_000, 162_000_000], [1_000, 1_300, 1_640]);
    // Snapshots inside each day are ignored: only the day's first/last points count.
    await snapshot(subject("a"), hoursAgo(40), 999_000_000);
    await snapshot(subject("a"), hoursAgo(10), 1);
    // Other events, non-numeric sizes and rows outside the two days are excluded.
    await snapshot(subject("a"), hoursAgo(2), 5_000_000_000, { event: "runtime.invocation_finished" });
    await snapshot(subject("a"), hoursAgo(3), "5000000000");
    await snapshot(subject("a"), hoursAgo(49), 1);
    await snapshot(subject("a"), new Date(now.getTime() + 60_000), 5_000_000_000);
    expect(await readHostedWorkspaceGrowthHealth({ now, database })).toEqual({
      anomalous: true, growingSubjectCount: 1,
      subjects: [{ subjectPrefix: "aaaaaaaa", currentBytes: 162_000_000, lastDayBytes: 32_000_000,
        previousDayBytes: 30_000_000, twoDayFiles: 640, topClass: null }],
    });
  });

  it("ranks by two-day growth, keeps the full count and names the fastest class", async () => {
    const classes = (raw: number) => [`class=raw,files=10,inlineBytes=${raw},externalBytes=0,externalCount=0`];
    await growth(subject("a"), [10_000_000, 25_000_000, 40_000_000]);
    await growth(subject("b"), [10_000_000, 60_000_000, 110_000_000]);
    await snapshot(subject("b"), hoursAgo(47.5), 10_000_000, { classes: classes(1_000_000) });
    await snapshot(subject("b"), hoursAgo(0.5), 110_000_000, { classes: classes(91_000_000) });
    await growth("not-a-digest", [10_000_000, 30_000_000, 50_000_000]);
    const health = await readHostedWorkspaceGrowthHealth({ now, database });
    expect(health.growingSubjectCount).toBe(3);
    expect(health.subjects.map(subject => subject.subjectPrefix)).toEqual(["bbbbbbbb", "unknown", "aaaaaaaa"]);
    expect(health.subjects[0]?.topClass).toEqual({ name: "raw", bytes: 90_000_000, files: 0 });
  });

  it("does not alert on a single-day jump or a workspace that shrinks", async () => {
    await growth(subject("a"), [50_000_000, 50_000_000, 110_000_000]);
    await growth(subject("b"), [200_000_000, 260_000_000, 220_000_000]);
    expect(await readHostedWorkspaceGrowthHealth({ now, database }))
      .toEqual({ anomalous: false, growingSubjectCount: 0, subjects: [] });
  });
});

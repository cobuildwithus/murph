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
  // Evaluated on 12-08; the complete UTC days are 12-06 and 12-07.
  const now = new Date("2026-12-08T16:00:00Z");
  const at = (iso: string) => new Date(`2026-12-${iso}Z`);
  const client = new pg.Client({ connectionString: databaseUrl });
  const database = { async query<Row extends Record<string, unknown>>(sql: string, values?: readonly unknown[]) {
    return client.query<Row>(sql, values ? [...values] : undefined);
  } };
  const subject = (index: number) => index.toString(16).padStart(8, "0") + "0".repeat(56);
  beforeAll(async () => {
    await client.connect();
    // Connection-local synthetic table shadows any real table, with no durable writes.
    await client.query(`CREATE TEMP TABLE hosted_runtime_log (
      subject_key text, at timestamptz, event_code text, redacted_json jsonb
    )`);
  });
  afterAll(async () => { await client.end(); });
  beforeEach(async () => { await client.query("TRUNCATE pg_temp.hosted_runtime_log"); });

  async function snapshot(key: string, time: Date, bytes: unknown, input: {
    event?: string; files?: unknown; classes?: unknown;
  } = {}) {
    await client.query("INSERT INTO pg_temp.hosted_runtime_log VALUES ($1, $2, $3, $4::jsonb)", [
      key, time, input.event ?? "checkpoint.snapshot_finished", JSON.stringify({
        workspaceSnapshotPlainBytes: bytes, workspaceSnapshotFileCount: input.files ?? 100,
        ...(input.classes === undefined ? {} : { workspaceSnapshotClassSummary: input.classes }),
      }),
    ]);
  }
  // One snapshot before each midnight: the sizes at 12-06, 12-07 and 12-08 00:00.
  async function growth(key: string, sizes: readonly [number, number, number], files = [100, 100, 100]) {
    await snapshot(key, at("05T20:00:00"), sizes[0], { files: files[0] });
    await snapshot(key, at("06T20:00:00"), sizes[1], { files: files[1] });
    await snapshot(key, at("07T20:00:00"), sizes[2], { files: files[2] });
  }

  it.each([
    [THRESHOLD - 1, THRESHOLD, false],
    [THRESHOLD, THRESHOLD - 1, false],
    [THRESHOLD, THRESHOLD, true],
  ])("alerts only when both days grow by the threshold (%s then %s)", async (previousDay, lastDay, alerts) => {
    await growth(subject(1), [50_000_000, 50_000_000 + previousDay, 50_000_000 + previousDay + lastDay]);
    const health = await readHostedWorkspaceGrowthHealth({ now, database });
    expect(health.anomalous).toBe(alerts);
    expect(health.subjects).toHaveLength(alerts ? 1 : 0);
  });

  it("reads each midnight's size from the latest snapshot at or before it", async () => {
    await growth(subject(1), [100_000_000, 130_000_000, 162_000_000], [1_000, 1_300, 1_640]);
    // Earlier snapshots on the same day are superseded by the later one.
    await snapshot(subject(1), at("06T03:00:00"), 999_000_000);
    await snapshot(subject(1), at("07T03:00:00"), 1);
    // Other events, non-numeric sizes, the current day and the future are excluded.
    await snapshot(subject(1), at("07T21:00:00"), 5_000_000_000, { event: "runtime.invocation_finished" });
    await snapshot(subject(1), at("07T22:00:00"), "5000000000");
    await snapshot(subject(1), at("08T10:00:00"), 1);
    await snapshot(subject(1), at("09T00:00:00"), 1);
    expect(await readHostedWorkspaceGrowthHealth({ now, database })).toEqual({
      anomalous: true, growingSubjectCount: 1,
      subjects: [{ subjectPrefix: "00000001", currentBytes: 162_000_000, lastDayBytes: 32_000_000,
        previousDayBytes: 30_000_000, twoDayFiles: 640, topClass: null }],
    });
  });

  it("finds the first size up to three days back and skips subjects without one", async () => {
    await snapshot(subject(1), at("03T01:00:00"), 50_000_000);
    await snapshot(subject(1), at("06T12:00:00"), 70_000_000);
    await snapshot(subject(1), at("07T12:00:00"), 90_000_000);
    await snapshot(subject(2), at("02T23:00:00"), 50_000_000);
    await snapshot(subject(2), at("06T12:00:00"), 70_000_000);
    await snapshot(subject(2), at("07T12:00:00"), 90_000_000);
    const health = await readHostedWorkspaceGrowthHealth({ now, database });
    expect(health.subjects.map(entry => entry.subjectPrefix)).toEqual(["00000001"]);
  });

  it("keeps the same answer all day for steady growth just above the threshold", async () => {
    // +3 MB at 02:00, 08:00, 14:00 and 20:00 every day: 12 MB a day.
    let bytes = 50_000_000;
    for (const day of ["04", "05", "06", "07", "08"]) {
      for (const hour of ["02", "08", "14", "20"]) {
        bytes += 3_000_000;
        await snapshot(subject(1), at(`${day}T${hour}:00:00`), bytes);
      }
    }
    for (let minute = 0; minute < 24 * 60; minute += 5) {
      const evaluatedAt = new Date(Date.parse("2026-12-08T00:00:00Z") + minute * 60_000);
      expect((await readHostedWorkspaceGrowthHealth({ now: evaluatedAt, database })).anomalous).toBe(true);
    }
  });

  it("does not alert on a one-off import, even one split across checkpoints", async () => {
    await snapshot(subject(1), at("05T12:00:00"), 50_000_000);
    await snapshot(subject(1), at("06T15:00:00"), 80_000_000);
    await snapshot(subject(1), at("06T16:30:00"), 110_000_000);
    await snapshot(subject(1), at("07T12:00:00"), 110_000_000);
    await growth(subject(2), [200_000_000, 260_000_000, 220_000_000]);
    for (let minute = 0; minute < 24 * 60; minute += 5) {
      const evaluatedAt = new Date(Date.parse("2026-12-08T00:00:00Z") + minute * 60_000);
      expect(await readHostedWorkspaceGrowthHealth({ now: evaluatedAt, database }))
        .toEqual({ anomalous: false, growingSubjectCount: 0, subjects: [] });
    }
  });

  it("ranks by two-day growth, counts past the limit and names the fastest class", async () => {
    const classes = (raw: number) => [`class=raw,files=10,inlineBytes=${raw},externalBytes=0,externalCount=0`];
    for (let index = 1; index <= 11; index += 1) {
      await growth(subject(index), [10_000_000, 25_000_000 + index, 40_000_000 + 2 * index]);
    }
    await growth(subject(12), [10_000_000, 60_000_000, 110_000_000]);
    await snapshot(subject(12), at("05T21:00:00"), 10_000_000, { classes: classes(1_000_000) });
    await snapshot(subject(12), at("07T21:00:00"), 110_000_000, { classes: classes(91_000_000) });
    await growth("not-a-digest", [10_000_000, 30_000_000, 50_000_000]);
    const health = await readHostedWorkspaceGrowthHealth({ now, database });
    expect(health.growingSubjectCount).toBe(13);
    expect(health.subjects).toHaveLength(10);
    expect(health.subjects.slice(0, 3).map(entry => entry.subjectPrefix))
      .toEqual(["0000000c", "unknown", "0000000b"]);
    expect(health.subjects[0]?.topClass).toEqual({ name: "raw", bytes: 90_000_000, files: 0 });
  });
});

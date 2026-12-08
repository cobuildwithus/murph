import "server-only";

import {
  runHostedOperationalEmailIncident,
  type HostedOperationalAlertMonitorSpec,
  type HostedOperationalAlertPrismaClient,
  type HostedOperationalAlertSend,
} from "../hosted-operational-alert/incident-email-monitor";
import { readHostedRuntimeLatencyAlertConfig } from "../hosted-runtime-latency/alert-monitor";
import { getPrisma } from "../prisma";
import { getHostedRuntimeLogPool, isHostedRuntimeLogDatabaseConfigured } from "./database";
import type { HostedRuntimeLogSqlDatabase } from "./store";

// Seven-day calibration (2026-12-01 to 2026-12-08): healthy workspaces grow
// under 1 MB a day, and one-off imports add 20 to 60 MB in a single day before
// going flat. Only duplicated clinical raw files grew 11 to 69 MB on every day.
// Requiring this growth on two consecutive UTC days separates the two.
export const HOSTED_WORKSPACE_GROWTH_DAILY_BYTES_THRESHOLD = 10_000_000;
export const HOSTED_WORKSPACE_GROWTH_DAY_MS = 24 * 60 * 60_000;
// How far before the first day boundary to look for a subject's size there.
export const HOSTED_WORKSPACE_GROWTH_LOOKBACK_MS = 3 * HOSTED_WORKSPACE_GROWTH_DAY_MS;
export const HOSTED_WORKSPACE_GROWTH_SUBJECT_LIMIT = 10;
export const HOSTED_WORKSPACE_GROWTH_REMINDER_INTERVAL_MS = HOSTED_WORKSPACE_GROWTH_DAY_MS;

// Snapshot classes from @murphai/runtime-state's hosted bundle classifier. Only
// these labels may leave the diagnostic database in an email.
const EMAIL_SNAPSHOT_CLASSES = new Set([
  "bank", "derived", "journal", "ledger", "operator-codex-home", "operator-home-other",
  "raw", "runtime-assistant", "runtime-other", "unknown-root", "vault-canonical",
]);
const CLASS_SUMMARY_PATTERN =
  /^class=([a-z-]+),files=(\d+),inlineBytes=(\d+),externalBytes=(\d+),externalCount=\d+$/u;

type ClassGrowth = { name: string; bytes: number; files: number };
type GrowthSubject = {
  subjectPrefix: string;
  currentBytes: number;
  lastDayBytes: number;
  previousDayBytes: number;
  twoDayFiles: number;
  topClass: ClassGrowth | null;
};
type GrowthHealth = {
  anomalous: boolean;
  growingSubjectCount: number;
  subjects: GrowthSubject[];
};
type GrowthRow = {
  subjectPrefix: string;
  startBytes: string;
  middleBytes: string;
  endBytes: string;
  startFiles: string;
  endFiles: string;
  startClasses: unknown;
  endClasses: unknown;
  growingSubjectCount: string;
};
type LogDatabase = Pick<HostedRuntimeLogSqlDatabase, "query">;

export async function readHostedWorkspaceGrowthHealth(input: {
  now: Date;
  database?: LogDatabase;
}): Promise<GrowthHealth> {
  const database = input.database ?? getHostedRuntimeLogPool();
  // Sizes are the latest snapshot at or before three fixed UTC midnights, so
  // health changes only at a day boundary and each day's growth includes every
  // checkpoint in it. Time-indexed range, no member lookup.
  const end = Math.floor(input.now.getTime() / HOSTED_WORKSPACE_GROWTH_DAY_MS) * HOSTED_WORKSPACE_GROWTH_DAY_MS;
  const start = end - 2 * HOSTED_WORKSPACE_GROWTH_DAY_MS;
  const result = await database.query<GrowthRow>(`
    WITH snapshots AS (
      SELECT subject_key, at,
        (redacted_json->>'workspaceSnapshotPlainBytes')::numeric AS bytes,
        (redacted_json->>'workspaceSnapshotFileCount')::numeric AS files,
        redacted_json->'workspaceSnapshotClassSummary' AS classes
      FROM hosted_runtime_log
      WHERE at > $1 AND at <= $4
        AND event_code = 'checkpoint.snapshot_finished'
        AND jsonb_typeof(redacted_json->'workspaceSnapshotPlainBytes') = 'number'
        AND jsonb_typeof(redacted_json->'workspaceSnapshotFileCount') = 'number'
    ), points AS (
      SELECT subject_key,
        (array_agg(bytes ORDER BY at DESC) FILTER (WHERE at <= $2))[1] AS start_bytes,
        (array_agg(bytes ORDER BY at DESC) FILTER (WHERE at <= $3))[1] AS middle_bytes,
        (array_agg(bytes ORDER BY at DESC))[1] AS end_bytes,
        (array_agg(files ORDER BY at DESC) FILTER (WHERE at <= $2))[1] AS start_files,
        (array_agg(files ORDER BY at DESC))[1] AS end_files,
        (array_agg(classes ORDER BY at DESC) FILTER (WHERE at <= $2))[1] AS start_classes,
        (array_agg(classes ORDER BY at DESC))[1] AS end_classes
      FROM snapshots
      GROUP BY subject_key
    )
    SELECT
      CASE WHEN subject_key ~ '^[a-f0-9]{64}$'
        THEN left(subject_key, 8) ELSE 'unknown' END AS "subjectPrefix",
      start_bytes::text AS "startBytes", middle_bytes::text AS "middleBytes",
      end_bytes::text AS "endBytes", start_files::text AS "startFiles",
      end_files::text AS "endFiles", start_classes AS "startClasses",
      end_classes AS "endClasses", count(*) OVER ()::text AS "growingSubjectCount"
    FROM points
    WHERE middle_bytes - start_bytes >= $5 AND end_bytes - middle_bytes >= $5
    ORDER BY end_bytes - start_bytes DESC, subject_key
    LIMIT $6
  `, [new Date(start - HOSTED_WORKSPACE_GROWTH_LOOKBACK_MS), new Date(start),
    new Date(start + HOSTED_WORKSPACE_GROWTH_DAY_MS), new Date(end),
    HOSTED_WORKSPACE_GROWTH_DAILY_BYTES_THRESHOLD, HOSTED_WORKSPACE_GROWTH_SUBJECT_LIMIT]);
  return {
    anomalous: result.rows.length > 0,
    growingSubjectCount: Number(result.rows[0]?.growingSubjectCount ?? 0),
    subjects: result.rows.map(row => ({
      subjectPrefix: row.subjectPrefix,
      currentBytes: Number(row.endBytes),
      lastDayBytes: Number(row.endBytes) - Number(row.middleBytes),
      previousDayBytes: Number(row.middleBytes) - Number(row.startBytes),
      twoDayFiles: Number(row.endFiles) - Number(row.startFiles),
      topClass: readTopClassGrowth(row.startClasses, row.endClasses),
    })),
  };
}

function readClassSizes(value: unknown): Map<string, { bytes: number; files: number }> | null {
  if (!Array.isArray(value)) return null;
  const sizes = new Map<string, { bytes: number; files: number }>();
  for (const entry of value) {
    const match = typeof entry === "string" ? CLASS_SUMMARY_PATTERN.exec(entry) : null;
    if (!match) return null;
    const name = EMAIL_SNAPSHOT_CLASSES.has(match[1]!) ? match[1]! : "unknown";
    const previous = sizes.get(name) ?? { bytes: 0, files: 0 };
    sizes.set(name, {
      bytes: previous.bytes + Number(match[3]) + Number(match[4]),
      files: previous.files + Number(match[2]),
    });
  }
  return sizes;
}

function readTopClassGrowth(start: unknown, end: unknown): ClassGrowth | null {
  const before = readClassSizes(start);
  const after = readClassSizes(end);
  if (!before || !after) return null;
  let top: ClassGrowth | null = null;
  for (const [name, size] of after) {
    const bytes = size.bytes - (before.get(name)?.bytes ?? 0);
    if (bytes > 0 && (!top || bytes > top.bytes)) {
      top = { name, bytes, files: size.files - (before.get(name)?.files ?? 0) };
    }
  }
  return top;
}

const megabytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;
const signed = (count: number) => `${count >= 0 ? "+" : ""}${count.toLocaleString("en-US")}`;

export function buildHostedWorkspaceGrowthAlertMessage(health: GrowthHealth, now: Date): string {
  const worst = health.subjects[0];
  const summary = worst
    ? `One member's workspace grew ${megabytes(worst.lastDayBytes)} yesterday and ${megabytes(worst.previousDayBytes)} the day before (UTC days), and was ${megabytes(worst.currentBytes)} at midnight UTC. At this rate it adds about ${(((worst.lastDayBytes + worst.previousDayBytes) / 2) * 30 / 1_000_000_000).toFixed(1)} GB a month, and every restore and checkpoint gets slower until it is fixed.`
    : "A member's workspace is growing quickly and needs attention.";
  return [
    summary,
    `Growing workspaces: ${health.growingSubjectCount}.`,
    `Threshold: at least ${megabytes(HOSTED_WORKSPACE_GROWTH_DAILY_BYTES_THRESHOLD)} of growth on each of the last two complete UTC days, from workspaceSnapshotPlainBytes on checkpoint.snapshot_finished events.`,
    `Top ${health.subjects.length} subjects (digest prefixes):`,
    ...health.subjects.map(subject => [
      `${subject.subjectPrefix}: ${megabytes(subject.currentBytes)}; yesterday +${megabytes(subject.lastDayBytes)}, day before +${megabytes(subject.previousDayBytes)}; ${signed(subject.twoDayFiles)} files over two days`,
      subject.topClass
        ? `; most growth in ${subject.topClass.name} (+${megabytes(subject.topClass.bytes)}, ${signed(subject.topClass.files)} files).`
        : ".",
    ].join("")),
    `Checked ${now.toISOString()}.`,
  ].join("\n");
}

export async function runHostedWorkspaceGrowthAlertMonitor(input: {
  env?: Readonly<Record<string, string | undefined>>;
  now?: Date;
  prisma?: HostedOperationalAlertPrismaClient;
  database?: LogDatabase;
  sendAlert?: HostedOperationalAlertSend;
  signal?: AbortSignal;
} = {}) {
  const alertConfig = readHostedRuntimeLatencyAlertConfig(input.env ?? process.env);
  if (!alertConfig || (!input.database && !isHostedRuntimeLogDatabaseConfigured())) {
    return { configured: false, outcome: "disabled" as const };
  }
  const now = input.now ?? new Date();
  const readHealth = ({ now }: { now: Date }) => readHostedWorkspaceGrowthHealth({
    now, database: input.database,
  });
  const health = await readHealth({ now });
  const spec: HostedOperationalAlertMonitorSpec<GrowthHealth, HostedOperationalAlertPrismaClient> = {
    id: "hosted-workspace-growth-monitor:v1",
    kind: "hosted_workspace_growth_monitor",
    idempotencyScope: "murph/workspace-growth",
    subject: "Member workspace growing too fast",
    reminderIntervalMs: HOSTED_WORKSPACE_GROWTH_REMINDER_INTERVAL_MS,
    status: { healthy: "growth_healthy", alerting: "growth_alerting",
      alertSending: "growth_sending", alertFailed: "growth_failed" },
    error: {
      incidentInvalidCode: "WORKSPACE_GROWTH_INCIDENT_INVALID", incidentInvalidMessage: "Workspace growth incident is invalid.",
      messageInvalidCode: "WORKSPACE_GROWTH_MESSAGE_INVALID", messageInvalidMessage: "Workspace growth message is invalid.",
      sendFailedCode: "WORKSPACE_GROWTH_SEND_FAILED", sendFailedMessage: "Workspace growth alert delivery failed.",
      stateInvalidCode: "WORKSPACE_GROWTH_STATE_INVALID", stateInvalidMessage: "Workspace growth alert state is invalid.",
      unknownSendErrorCode: "WORKSPACE_GROWTH_SEND_FAILED",
    },
    readHealth,
    buildDetails: ({ health, incidentId, now, phase, message }) => ({
      schema: "murph.workspace-growth-alert.v1", health,
      incidentId, phase, lastEvaluatedAt: now.toISOString(), message: message ?? null,
    }),
    buildMessage: ({ health, now }) => buildHostedWorkspaceGrowthAlertMessage(health, now),
  };
  const result = await runHostedOperationalEmailIncident({
    alertConfig, initialHealth: health, initialNow: now, now: input.now,
    prisma: input.prisma ?? getPrisma(), sendAlert: input.sendAlert,
    signal: input.signal, spec,
  });
  return { configured: true, ...result };
}

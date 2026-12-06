import "server-only";

import { Prisma, type PrismaClient } from "@prisma/client";
import { classifyHostedSystemMailboxExecutionClass } from "@murphai/hosted-execution/orchestration-control";

import { parseGameRecapEventId, type HostedRuntimeLogEntry } from "@murphai/hosted-execution/runtime-control";
import { after } from "next/server";

import { readHostedAiUsageGate } from "../hosted-execution/usage-allowance";
import { HOSTED_MAILBOX_RETENTION_MS } from "../hosted-mailbox/store";
import {
  readHostedRuntimeAiAllowedMemberIds,
} from "../hosted-onboarding/member-access";
import {
  HOSTED_ACCESS_RESTORATION_RUNTIME_EVENT_ID_PREFIX,
} from "../hosted-onboarding/member-access-runtime-handoff";
import {
  runHostedOperationalEmailIncident,
  type HostedOperationalAlertMonitorOutcome,
  type HostedOperationalAlertMonitorSpec,
  type HostedOperationalAlertSend,
} from "../hosted-operational-alert/incident-email-monitor";
import {
  readHostedRuntimeLatencyAlertConfig,
  readHostedRuntimeCheckpointPublicationExpectedBy,
  readHostedRuntimeTerminalNonReplyCommittedAt,
  readHostedRuntimeTerminalReplyCommittedAt,
} from "../hosted-runtime-latency/alert-monitor";
import { writeHostedRuntimeLogs } from "../hosted-runtime-log/write";
import { getPrisma } from "../prisma";

export const HOSTED_RUNTIME_PROGRESS_STALL_THRESHOLD_MS = 15 * 60_000;
// Work queued while a member had no access drains over several wakes after
// restore. Its clock starts at restore and allows this long before alerting.
export const HOSTED_RUNTIME_PROGRESS_ACCESS_RESTORE_DRAIN_MS = 60 * 60_000;
// Recap shows can spend twenty minutes retrying Flex before a standard-tier turn.
const RECAP_PROGRESS_DEADLINE_MS = 30 * 60_000;
export const HOSTED_RUNTIME_PROGRESS_REMINDER_INTERVAL_MS = 6 * 60 * 60_000;
export const HOSTED_RUNTIME_PROGRESS_ALERT_SAMPLE_LIMIT = 20;
const HOSTED_RUNTIME_PROGRESS_ALERT_OBSERVATION_BUDGET_MS = 10_000;
const HOSTED_RUNTIME_FOREGROUND_CHECKPOINT_DEFERRED_SYSTEM_HEAD_KIND_SET: ReadonlySet<string> = new Set([
  "member.activated",
  "device-sync.wake",
  "meal-photo.captured",
  "clinical-records.sync-requested",
  "clinical-records.apple-batch",
  "clinical-records.enrichment-requested",
]);

const HOSTED_RUNTIME_PROGRESS_MONITOR_ID = "hosted-runtime-progress-monitor:v1";
const HOSTED_RUNTIME_PROGRESS_MONITOR_KIND = "hosted_runtime_progress_monitor";
const HOSTED_RUNTIME_PROGRESS_MONITOR_SCHEMA =
  "murph.hosted-runtime-progress-monitor.v1";
const HOSTED_RUNTIME_PROGRESS_MONITOR_SUBJECT =
  "Hosted runtime progress stalled";
const HOSTED_RUNTIME_PROGRESS_READ_LIMIT = 20_000;
const HOSTED_RUNTIME_PROGRESS_READ_PAGE_SIZE = 500;
export const HOSTED_RUNTIME_PROGRESS_USAGE_READ_LIMIT = 25;

const MONITOR_STATUS = {
  alertFailed: "progress_alert_failed",
  alertSending: "progress_alert_sending",
  alerting: "progress_alerting",
  healthy: "progress_healthy",
} as const;

type HostedRuntimeProgressPrismaClient = Prisma.TransactionClient;

export interface HostedRuntimeProgressHealthRow {
  accessRestoredAt?: Date | null;
  foregroundCheckpointEvidence: unknown;
  checkpointEvidence: unknown;
  deliveryAcceptedAt: Date | null;
  chronologyInvalid: boolean;
  agedHighWaterSeq: bigint | null;
  durableHighWaterSeq: bigint;
  effectiveConsumedSeq: bigint;
  headKind: string;
  headDedupeKey?: string | null;
  headLaneSeq: bigint;
  lane: string;
  nextDefaultProcessingWakeAt: Date | null;
  nextDefaultProcessingWakeReason: string | null;
  nextWakeAt: Date | null;
  nextWakeReason: string | null;
  pendingCount: bigint;
  progressOriginAt: Date;
  runtimeKey: string;
  systemMailboxProgressGeneration: bigint | null;
  usageBlocked: boolean;
  workspaceCanonicalReceiptLogPending?: boolean;
  workspaceCheckpointedAt: Date | null;
  workspaceSystemImportedSeq: bigint | null;
}

type HostedRuntimeProgressQueryRow = HostedRuntimeProgressHealthRow;

export interface HostedRuntimeProgressHealth {
  anomalous: boolean;
  excludedInactiveLaneCount: number;
  excludedUsageBlockedConversationLaneCount: number;
  excludedUsageBlockedSystemLaneCount: number;
  invalidRowCount: number;
  oldestStalledAgeMs: number | null;
  pendingItemCount: number;
  scanTruncated: boolean;
  stalledConversationLaneCount: number;
  stalledLaneCount: number;
  stalledRuntimeCount: number;
  stalledSystemLaneCount: number;
  systemDiagnostics: HostedRuntimeProgressSystemDiagnostics;
  thresholdMs: number;
}

export interface HostedRuntimeProgressSystemDiagnostics {
  assistantWakeLaneCount: number;
  deviceSyncHeadLaneCount: number;
  deviceSyncWakeLaneCount: number;
  fullyImportedLaneCount: number;
  importedUnhandledItemCount: number;
  otherOrMissingWakeLaneCount: number;
  partiallyImportedLaneCount: number;
  unimportedHeadLaneCount: number;
  unknownImportLaneCount: number;
}

export interface HostedRuntimeStalledRecheckCandidate {
  pendingItemCount: string;
  stalledSince: string;
  userId: string;
}

export interface HostedRuntimeStalledRecheckCandidateScan {
  candidates: HostedRuntimeStalledRecheckCandidate[];
  scanTruncated: boolean;
}

interface HostedRuntimeProgressStalledLaneSample {
  headLaneSeq: bigint;
  lane: "conversation" | "system";
  runtimeKey: string;
}

// The cron route serializes health, so private lane samples stay off that object.
const stalledLaneSamplesByHealth = new WeakMap<
  HostedRuntimeProgressHealth,
  readonly HostedRuntimeProgressStalledLaneSample[]
>();

export type HostedRuntimeProgressObservationScheduler =
  (task: () => Promise<void>) => void;

export type HostedRuntimeProgressAlertMonitorOutcome =
  | HostedOperationalAlertMonitorOutcome
  | "disabled";

export interface HostedRuntimeProgressAlertMonitorResult {
  configured: boolean;
  health: HostedRuntimeProgressHealth;
  outcome: HostedRuntimeProgressAlertMonitorOutcome;
}

const HOSTED_RUNTIME_PROGRESS_MONITOR_SPEC: HostedOperationalAlertMonitorSpec<
  HostedRuntimeProgressHealth,
  HostedRuntimeProgressPrismaClient
> = {
  buildDetails: buildHostedRuntimeProgressAlertDetails,
  buildMessage: buildHostedRuntimeProgressAlertMessage,
  error: {
    incidentInvalidCode: "HOSTED_RUNTIME_PROGRESS_ALERT_INCIDENT_INVALID",
    incidentInvalidMessage: "Hosted runtime progress alert incident is invalid.",
    messageInvalidCode: "HOSTED_RUNTIME_PROGRESS_ALERT_MESSAGE_INVALID",
    messageInvalidMessage: "Hosted runtime progress alert message is invalid.",
    sendFailedCode: "HOSTED_RUNTIME_PROGRESS_ALERT_SEND_FAILED",
    sendFailedMessage: "Hosted runtime progress alert send failed.",
    stateInvalidCode: "HOSTED_RUNTIME_PROGRESS_ALERT_STATE_INVALID",
    stateInvalidMessage: "Hosted runtime progress alert state is invalid.",
    unknownSendErrorCode: "UNKNOWN_RUNTIME_PROGRESS_ALERT_ERROR",
  },
  id: HOSTED_RUNTIME_PROGRESS_MONITOR_ID,
  idempotencyScope: "murph/runtime-progress",
  kind: HOSTED_RUNTIME_PROGRESS_MONITOR_KIND,
  readHealth: readHostedRuntimeProgressHealth,
  reminderIntervalMs: HOSTED_RUNTIME_PROGRESS_REMINDER_INTERVAL_MS,
  sendDuringQuietHours: true,
  status: MONITOR_STATUS,
  subject: HOSTED_RUNTIME_PROGRESS_MONITOR_SUBJECT,
};

export async function runHostedRuntimeProgressAlertMonitor(input: {
  env?: Readonly<Record<string, string | undefined>>;
  now?: Date;
  prisma?: HostedRuntimeProgressPrismaClient;
  scheduleObservation?: HostedRuntimeProgressObservationScheduler;
  sendAlert?: HostedOperationalAlertSend;
  signal?: AbortSignal;
  writeRuntimeLogs?: typeof writeHostedRuntimeLogs;
} = {}): Promise<HostedRuntimeProgressAlertMonitorResult> {
  const now = input.now ?? new Date();
  const prisma = input.prisma ?? getPrisma();
  const health = await readHostedRuntimeProgressHealth({ now, prisma });
  const alertConfig = readHostedRuntimeLatencyAlertConfig(
    input.env ?? process.env,
  );

  if (!alertConfig) {
    return {
      configured: false,
      health,
      outcome: "disabled",
    };
  }

  const result = await runHostedOperationalEmailIncident({
    alertConfig,
    initialHealth: health,
    initialNow: now,
    now: input.now,
    prisma,
    sendAlert: input.sendAlert,
    signal: input.signal,
    spec: {
      ...HOSTED_RUNTIME_PROGRESS_MONITOR_SPEC,
      // A scheduler failure is caught by the claim hook; the observation is dropped.
      onNotificationClaimed: (claim) => {
        const schedule = input.scheduleObservation ?? after;
        const write = input.writeRuntimeLogs ?? writeHostedRuntimeLogs;
        schedule(() => recordHostedRuntimeProgressAlertObservation({ ...claim, write }));
      },
    },
  });

  return {
    configured: true,
    health: result.health,
    outcome: result.outcome,
  };
}

export async function readHostedRuntimeProgressHealth(input: {
  now?: Date;
  prisma?: Prisma.TransactionClient;
} = {}): Promise<HostedRuntimeProgressHealth> {
  const now = input.now ?? new Date();
  const prisma = input.prisma ?? getPrisma();
  const observation = await readHostedRuntimeProgressObservation({ now, prisma });

  return summarizeHostedRuntimeProgressRows({
    activeRuntimeKeys: [
      ...new Set(observation.alertableRows.map((row) => row.runtimeKey)),
    ],
    excludedInactiveLaneCount: observation.excludedInactiveLaneCount,
    excludedUsageBlockedConversationLaneCount:
      observation.excludedUsageBlockedConversationLaneCount,
    excludedUsageBlockedSystemLaneCount:
      observation.excludedUsageBlockedSystemLaneCount,
    now,
    rows: observation.alertableRows,
    scanTruncated: observation.scanTruncated,
  });
}

export async function readHostedRuntimeStalledRecheckCandidates(input: {
  now?: Date;
  prisma?: Prisma.TransactionClient;
} = {}): Promise<HostedRuntimeStalledRecheckCandidateScan> {
  const now = input.now ?? new Date();
  const prisma = input.prisma ?? getPrisma();
  const stalledBefore = new Date(
    now.getTime() - HOSTED_RUNTIME_PROGRESS_STALL_THRESHOLD_MS,
  );
  const observation = await readHostedRuntimeProgressObservation({ now, prisma });
  const candidates = observation.alertableRows
    .filter((row) => (
      classifyHostedRuntimeProgressRow(row, now) === "stalled"
      && row.lane === "system"
      && row.headKind === "device-sync.wake"
      && row.nextWakeAt !== null
      && row.nextWakeAt <= stalledBefore
      && row.nextWakeReason === "device-sync.reconcile"
      && row.nextDefaultProcessingWakeAt === null
      && row.nextDefaultProcessingWakeReason === null
      && row.systemMailboxProgressGeneration === null
      && row.workspaceCheckpointedAt !== null
    ))
    .map((row) => ({
      pendingItemCount: row.pendingCount.toString(),
      stalledSince: row.progressOriginAt.toISOString(),
      userId: row.runtimeKey,
    }))
    .sort(compareHostedRuntimeRecheckCandidates);

  return {
    candidates,
    scanTruncated: observation.scanTruncated,
  };
}

interface HostedRuntimeProgressObservation {
  alertableRows: HostedRuntimeProgressQueryRow[];
  excludedInactiveLaneCount: number;
  excludedUsageBlockedConversationLaneCount: number;
  excludedUsageBlockedSystemLaneCount: number;
  scanTruncated: boolean;
}

function compareHostedRuntimeRecheckCandidates(
  left: HostedRuntimeStalledRecheckCandidate,
  right: HostedRuntimeStalledRecheckCandidate,
): number {
  if (left.userId < right.userId) {
    return -1;
  }
  return left.userId > right.userId ? 1 : 0;
}

async function readHostedRuntimeProgressObservation(input: {
  now: Date;
  prisma: Prisma.TransactionClient;
}): Promise<HostedRuntimeProgressObservation> {
  const { now, prisma } = input;
  const stalledBefore = new Date(
    now.getTime() - HOSTED_RUNTIME_PROGRESS_STALL_THRESHOLD_MS,
  );
  const retainedAfter = new Date(now.getTime() - HOSTED_MAILBOX_RETENTION_MS);
  const alertableRows: HostedRuntimeProgressQueryRow[] = [];
  let cursor: HostedRuntimeProgressReadCursor | null = null;
  let candidateRowCount = 0;
  let excludedInactiveLaneCount = 0;
  let excludedUsageBlockedConversationLaneCount = 0;
  let excludedUsageBlockedSystemLaneCount = 0;
  let usageReadCount = 0;

  while (candidateRowCount <= HOSTED_RUNTIME_PROGRESS_READ_LIMIT) {
    const pageLimit = Math.min(
      HOSTED_RUNTIME_PROGRESS_READ_PAGE_SIZE,
      HOSTED_RUNTIME_PROGRESS_READ_LIMIT + 1 - candidateRowCount,
    );
    const page = await readHostedRuntimeProgressCandidatePage({
      cursor,
      limit: pageLimit,
      now,
      prisma,
      retainedAfter,
      stalledBefore,
    });
    if (page.length === 0) {
      break;
    }

    const remainingVisibleCandidateCount = Math.max(
      0,
      HOSTED_RUNTIME_PROGRESS_READ_LIMIT - candidateRowCount,
    );
    const visiblePage = page.slice(0, remainingVisibleCandidateCount);
    candidateRowCount += page.length;

    const allowedRuntimeKeys = visiblePage.length === 0
      ? new Set<string>()
      : await readHostedRuntimeAiAllowedMemberIds({
          forRuntimeStart: true,
          memberIds: [...new Set(visiblePage.map((row) => row.runtimeKey))],
          now,
          prisma,
        });
    for (const row of visiblePage) {
      if (!allowedRuntimeKeys.has(row.runtimeKey)) {
        excludedInactiveLaneCount += 1;
        continue;
      }
      if (row.usageBlocked && row.lane === "conversation") {
        excludedUsageBlockedConversationLaneCount += 1;
        continue;
      }
      if (isImportedDefaultOwnedSystemHead(row, now)
        && usageReadCount < HOSTED_RUNTIME_PROGRESS_USAGE_READ_LIMIT) {
        usageReadCount += 1;
        // Each page has one head per lane. Bound sequential, read-only allowance
        // checks across the scan; an unknown decision must retain the alert.
        try {
          const gate = await readHostedAiUsageGate({
            memberId: row.runtimeKey,
            now,
            prisma,
          });
          if (!gate.allowed && gate.reason === "ai_usage_limit_exceeded") {
            excludedUsageBlockedSystemLaneCount += 1;
            continue;
          }
        } catch {
          // A failed read is not proof of an intentional pause.
        }
      }
      alertableRows.push(row);
    }

    const last = page.at(-1);
    if (!last) {
      break;
    }
    cursor = {
      lane: last.lane,
      progressOriginAt: last.progressOriginAt,
      runtimeKey: last.runtimeKey,
    };
    if (
      candidateRowCount > HOSTED_RUNTIME_PROGRESS_READ_LIMIT
      || page.length < pageLimit
    ) {
      break;
    }
  }

  const scanTruncated =
    candidateRowCount > HOSTED_RUNTIME_PROGRESS_READ_LIMIT;
  return {
    alertableRows,
    excludedInactiveLaneCount,
    excludedUsageBlockedConversationLaneCount,
    excludedUsageBlockedSystemLaneCount,
    scanTruncated,
  };
}

// Fresh suffix arrivals do not inherit the paused head's age. Import must
// cover every live pending row already at the stall boundary.
// Deliberately use default ownership here: imported deterministic work can be
// dormant behind enrichment or an old runner. The usage gate below owns exemption.
function isImportedDefaultOwnedSystemHead(
  row: HostedRuntimeProgressHealthRow,
  now: Date,
): boolean {
  return row.lane === "system"
    && row.headDedupeKey != null
    && classifyHostedSystemMailboxExecutionClass({
      kind: row.headKind,
      dedupeKey: row.headDedupeKey,
    }) === "default_owned"
    && row.workspaceSystemImportedSeq !== null
    && row.agedHighWaterSeq !== null
    && row.agedHighWaterSeq >= row.headLaneSeq
    && row.workspaceSystemImportedSeq >= row.agedHighWaterSeq
    && row.workspaceSystemImportedSeq <= row.durableHighWaterSeq
    && classifyHostedRuntimeProgressRow(row, now) === "stalled";
}

interface HostedRuntimeProgressReadCursor {
  lane: string;
  progressOriginAt: Date;
  runtimeKey: string;
}

async function readHostedRuntimeProgressCandidatePage(input: {
  cursor: HostedRuntimeProgressReadCursor | null;
  limit: number;
  now: Date;
  prisma: Pick<PrismaClient, "$queryRaw">;
  retainedAfter: Date;
  stalledBefore: Date;
}): Promise<HostedRuntimeProgressQueryRow[]> {
  const cursorWhere = input.cursor === null
    ? Prisma.empty
    : Prisma.sql`
        AND (
          progress_lane.progress_origin_at,
          progress_lane.user_id,
          progress_lane.lane
        ) > (
          ${input.cursor.progressOriginAt},
          ${input.cursor.runtimeKey},
          ${input.cursor.lane}
        )
      `;
  return await input.prisma.$queryRaw<HostedRuntimeProgressQueryRow[]>(Prisma.sql`
    WITH lane_boundary AS (
      SELECT
        lane_counter.user_id,
        lane_counter.lane,
        lane_counter.next_seq - 1::bigint AS durable_high_water_seq,
        GREATEST(
          lane_counter.consumed_seq,
          oldest_live.lane_seq - 1::bigint
        ) AS effective_consumed_seq
      FROM hosted_mailbox_lane_counter AS lane_counter
      JOIN LATERAL (
        SELECT mailbox_item.lane_seq
        FROM hosted_mailbox_item AS mailbox_item
        WHERE mailbox_item.user_id = lane_counter.user_id
          AND mailbox_item.lane = lane_counter.lane
          AND mailbox_item.created_at > ${input.retainedAfter}
          AND (
            mailbox_item.expires_at IS NULL
            OR mailbox_item.expires_at > ${input.now}
          )
        ORDER BY mailbox_item.lane_seq ASC
        LIMIT 1
      ) AS oldest_live ON TRUE
      WHERE lane_counter.next_seq - 1::bigint > lane_counter.consumed_seq
    ),
    lagging_lane AS (
      SELECT
        lane_boundary.user_id,
        lane_boundary.lane,
        lane_boundary.durable_high_water_seq,
        lane_boundary.effective_consumed_seq,
        pending_head.lane_seq AS head_lane_seq,
        pending_head.ai_usage_denied_at AS head_usage_denied_at,
        pending_head.created_at AS head_created_at,
        pending_head.id AS head_item_id,
        pending_head.kind AS head_kind,
        pending_head.dedupe_key AS head_dedupe_key,
        pending_head.pending_count,
        pending_head.aged_high_water_seq,
        pending_head.access_restored_at
      FROM lane_boundary
      JOIN LATERAL (
        SELECT
          mailbox_item.ai_usage_denied_at,
          mailbox_item.created_at,
          mailbox_item.id,
          mailbox_item.kind,
          mailbox_item.dedupe_key,
          mailbox_item.lane_seq,
          COUNT(*) OVER () AS pending_count,
          MAX(mailbox_item.lane_seq) FILTER (
            WHERE mailbox_item.created_at <= ${input.stalledBefore}
          ) OVER () AS aged_high_water_seq,
          -- Rows ahead of a pending system-lane restore marker were queued
          -- while the member had no access; their clock starts at restore.
          MAX(mailbox_item.created_at) FILTER (
            WHERE mailbox_item.lane = 'system'
              AND mailbox_item.kind = 'runtime.maintenance-requested'
              AND starts_with(
                mailbox_item.dedupe_key,
                ${HOSTED_ACCESS_RESTORATION_RUNTIME_EVENT_ID_PREFIX}
              )
          ) OVER () AS access_restored_at
        FROM hosted_mailbox_item AS mailbox_item
        WHERE mailbox_item.user_id = lane_boundary.user_id
          AND mailbox_item.lane = lane_boundary.lane
          AND mailbox_item.lane_seq > lane_boundary.effective_consumed_seq
          AND (
            lane_boundary.lane <> 'conversation'
            OR mailbox_item.consumed_at IS NULL
          )
          AND mailbox_item.created_at > ${input.retainedAfter}
          AND (
            mailbox_item.expires_at IS NULL
            OR mailbox_item.expires_at > ${input.now}
          )
        ORDER BY mailbox_item.lane_seq ASC
        LIMIT 1
      ) AS pending_head ON TRUE
    ),
    workspace_evidence AS (
      SELECT
        lagging_lane.*,
        CASE
          WHEN jsonb_typeof(
            workspace.redacted_status_json -> 'hostedMailboxSystemImportedSeq'
          ) = 'string'
            AND (
              workspace.redacted_status_json ->> 'hostedMailboxSystemImportedSeq'
            ) ~ '^(0|[1-9][0-9]{0,18})$'
            AND (
              length(
                workspace.redacted_status_json ->> 'hostedMailboxSystemImportedSeq'
              ) < 19
              OR (
                workspace.redacted_status_json ->> 'hostedMailboxSystemImportedSeq'
              ) <= '9223372036854775807'
            )
            THEN (
              workspace.redacted_status_json ->> 'hostedMailboxSystemImportedSeq'
            )::bigint
          ELSE NULL
        END AS workspace_system_imported_seq,
        workspace.checkpointed_at AS workspace_checkpointed_at,
        (
          jsonb_typeof(
            workspace.redacted_status_json -> 'hostedCanonicalWriteReceiptLogSha256'
          ) = 'string'
        ) AS workspace_canonical_receipt_log_pending,
        workspace.next_default_processing_wake_at
          AS workspace_next_default_processing_wake_at,
        workspace.next_default_processing_wake_reason
          AS workspace_next_default_processing_wake_reason,
        workspace.next_wake_at AS workspace_next_wake_at,
        workspace.next_wake_reason AS workspace_next_wake_reason,
        workspace.system_mailbox_progress_generation
          AS workspace_system_mailbox_progress_generation
      FROM lagging_lane
      LEFT JOIN hosted_workspace AS workspace
        ON workspace.user_id = lagging_lane.user_id
    ),
    progress_evidence AS (
      SELECT
        workspace_evidence.*,
        foreground_checkpoint.evidence AS foreground_checkpoint_evidence,
        CASE WHEN delivery.status IN ('accepted', 'delivered', 'sent_no_receipt_expected')
          THEN delivery.accepted_at ELSE NULL END AS delivery_accepted_at,
        jsonb_build_object('assistant', jsonb_build_object(
          'checkpointPublicationExpectedByEpochMs',
            trace.phase_breakdown_json -> 'assistant' -> 'checkpointPublicationExpectedByEpochMs',
          'terminalReplyCommittedAtEpochMs',
            trace.phase_breakdown_json -> 'assistant' -> 'terminalReplyCommittedAtEpochMs',
          'terminalNonReplyCommittedAtEpochMs',
            trace.phase_breakdown_json -> 'assistant' -> 'terminalNonReplyCommittedAtEpochMs'
        )) AS checkpoint_evidence,
        evidence.first_post_denial_at,
        COALESCE(evidence.has_future_evidence, FALSE) AS has_future_evidence,
        COALESCE(
          evidence.has_pre_denial_evidence,
          FALSE
        ) AS has_pre_denial_evidence
      FROM workspace_evidence
      LEFT JOIN hosted_ingress_latency_trace AS trace
        ON trace.user_id = workspace_evidence.user_id
        AND trace.mailbox_item_id = workspace_evidence.head_item_id
      LEFT JOIN hosted_linq_delivery AS delivery
        ON delivery.id = trace.linq_delivery_id
      LEFT JOIN LATERAL (
        SELECT jsonb_build_object('assistant', jsonb_build_object(
          'checkpointPublicationExpectedByEpochMs',
            foreground.phase_breakdown_json -> 'assistant' -> 'checkpointPublicationExpectedByEpochMs',
          'terminalReplyCommittedAtEpochMs',
            foreground.phase_breakdown_json -> 'assistant' -> 'terminalReplyCommittedAtEpochMs',
          'terminalNonReplyCommittedAtEpochMs',
            foreground.phase_breakdown_json -> 'assistant' -> 'terminalNonReplyCommittedAtEpochMs'
        )) AS evidence
        FROM (
          SELECT candidate.runtime_attempt_id, candidate.phase_breakdown_json
          FROM hosted_ingress_latency_trace AS candidate
          WHERE workspace_evidence.lane = 'system'
            AND workspace_evidence.head_kind IN (
              'member.activated',
              'device-sync.wake',
              'meal-photo.captured',
              'clinical-records.sync-requested',
              'clinical-records.apple-batch',
              'clinical-records.enrichment-requested'
            )
            AND candidate.user_id = workspace_evidence.user_id
            AND candidate.accepted_at >= workspace_evidence.head_created_at
            AND candidate.accepted_at <= ${input.now}
          ORDER BY candidate.accepted_at DESC
          LIMIT 1
        ) AS foreground
        JOIN hosted_runtime_owner AS owner
          ON owner.user_id = workspace_evidence.user_id
          AND owner.phase = 'active'
          AND owner.processing_mode = 'default'
          AND owner.completed_at IS NULL
          AND owner.attempt_id = foreground.runtime_attempt_id
          AND owner.generation::text = foreground.phase_breakdown_json -> 'assistant' ->> 'runtimeLeaseGeneration'
      ) AS foreground_checkpoint ON TRUE
      LEFT JOIN LATERAL (
        SELECT
          MIN(execution_evidence.at) FILTER (
            WHERE execution_evidence.at
              > workspace_evidence.head_usage_denied_at
              AND execution_evidence.at <= ${input.now}
          ) AS first_post_denial_at,
          COALESCE(
            BOOL_OR(execution_evidence.at > ${input.now}),
            FALSE
          ) AS has_future_evidence,
          COALESCE(
            BOOL_OR(
              execution_evidence.at
                <= workspace_evidence.head_usage_denied_at
            ),
            FALSE
          ) AS has_pre_denial_evidence
        FROM (
          VALUES
            (trace.assistant_input_staged_at),
            (trace.provider_start_at),
            (delivery.accepted_at)
        ) AS execution_evidence(at)
        WHERE execution_evidence.at IS NOT NULL
      ) AS evidence ON TRUE
    ),
    progress_lane AS (
      SELECT
        progress_evidence.user_id,
        progress_evidence.access_restored_at,
        progress_evidence.foreground_checkpoint_evidence,
        progress_evidence.delivery_accepted_at,
        progress_evidence.checkpoint_evidence,
        progress_evidence.aged_high_water_seq,
        progress_evidence.durable_high_water_seq,
        progress_evidence.effective_consumed_seq,
        progress_evidence.head_kind,
        progress_evidence.head_dedupe_key,
        progress_evidence.head_lane_seq,
        progress_evidence.lane,
        progress_evidence.pending_count,
        progress_evidence.workspace_checkpointed_at,
        progress_evidence.workspace_canonical_receipt_log_pending,
        progress_evidence.workspace_next_default_processing_wake_at,
        progress_evidence.workspace_next_default_processing_wake_reason,
        progress_evidence.workspace_next_wake_at,
        progress_evidence.workspace_next_wake_reason,
        progress_evidence.workspace_system_mailbox_progress_generation,
        progress_evidence.workspace_system_imported_seq,
        CASE
          WHEN progress_evidence.lane = 'conversation'
            AND progress_evidence.head_usage_denied_at IS NOT NULL
            AND progress_evidence.head_usage_denied_at
              >= progress_evidence.head_created_at
            AND progress_evidence.head_usage_denied_at <= ${input.now}
            AND NOT progress_evidence.has_pre_denial_evidence
            AND progress_evidence.first_post_denial_at IS NOT NULL
            THEN progress_evidence.first_post_denial_at
          WHEN progress_evidence.access_restored_at IS NOT NULL
            THEN GREATEST(
              progress_evidence.head_created_at,
              progress_evidence.access_restored_at
            )
          ELSE progress_evidence.head_created_at
        END AS progress_origin_at,
        (
          progress_evidence.lane = 'conversation'
          AND progress_evidence.head_usage_denied_at IS NOT NULL
          AND (
            progress_evidence.head_usage_denied_at
              < progress_evidence.head_created_at
            OR progress_evidence.head_usage_denied_at > ${input.now}
            OR progress_evidence.has_future_evidence
          )
        ) AS chronology_invalid,
        (
          progress_evidence.lane = 'conversation'
          AND progress_evidence.head_usage_denied_at IS NOT NULL
          AND progress_evidence.head_usage_denied_at
            >= progress_evidence.head_created_at
          AND progress_evidence.head_usage_denied_at <= ${input.now}
          AND NOT progress_evidence.has_pre_denial_evidence
          AND progress_evidence.first_post_denial_at IS NULL
          AND NOT progress_evidence.has_future_evidence
        ) AS usage_blocked
      FROM progress_evidence
    )
    SELECT
      progress_lane.access_restored_at AS "accessRestoredAt",
      progress_lane.foreground_checkpoint_evidence AS "foregroundCheckpointEvidence",
      progress_lane.checkpoint_evidence AS "checkpointEvidence",
      progress_lane.delivery_accepted_at AS "deliveryAcceptedAt",
      progress_lane.chronology_invalid AS "chronologyInvalid",
      progress_lane.aged_high_water_seq AS "agedHighWaterSeq",
      progress_lane.durable_high_water_seq AS "durableHighWaterSeq",
      progress_lane.effective_consumed_seq AS "effectiveConsumedSeq",
      progress_lane.head_kind AS "headKind",
      progress_lane.head_dedupe_key AS "headDedupeKey",
      progress_lane.head_lane_seq AS "headLaneSeq",
      progress_lane.lane,
      progress_lane.workspace_next_default_processing_wake_at
        AS "nextDefaultProcessingWakeAt",
      progress_lane.workspace_next_default_processing_wake_reason
        AS "nextDefaultProcessingWakeReason",
      progress_lane.workspace_next_wake_at AS "nextWakeAt",
      progress_lane.workspace_next_wake_reason AS "nextWakeReason",
      progress_lane.pending_count AS "pendingCount",
      progress_lane.progress_origin_at AS "progressOriginAt",
      progress_lane.user_id AS "runtimeKey",
      progress_lane.workspace_system_mailbox_progress_generation
        AS "systemMailboxProgressGeneration",
      progress_lane.usage_blocked AS "usageBlocked",
      progress_lane.workspace_canonical_receipt_log_pending
        AS "workspaceCanonicalReceiptLogPending",
      progress_lane.workspace_checkpointed_at AS "workspaceCheckpointedAt",
      progress_lane.workspace_system_imported_seq
        AS "workspaceSystemImportedSeq"
    FROM progress_lane
    WHERE (
      progress_lane.chronology_invalid
      OR progress_lane.usage_blocked
      OR progress_lane.progress_origin_at <= ${input.stalledBefore}
    )
    ${cursorWhere}
    ORDER BY
      progress_lane.progress_origin_at ASC,
      progress_lane.user_id ASC,
      progress_lane.lane ASC
    LIMIT ${input.limit}
  `);
}

export function summarizeHostedRuntimeProgressRows(input: {
  activeRuntimeKeys: readonly string[];
  excludedInactiveLaneCount?: number;
  excludedUsageBlockedConversationLaneCount?: number;
  excludedUsageBlockedSystemLaneCount?: number;
  now: Date;
  rows: readonly HostedRuntimeProgressHealthRow[];
  scanTruncated?: boolean;
}): HostedRuntimeProgressHealth {
  const activeRuntimeKeys = new Set(input.activeRuntimeKeys);
  const stalledRuntimeKeys = new Set<string>();
  let excludedInactiveLaneCount = input.excludedInactiveLaneCount ?? 0;
  let excludedUsageBlockedConversationLaneCount =
    input.excludedUsageBlockedConversationLaneCount ?? 0;
  let invalidRowCount = 0;
  let oldestStalledAgeMs: number | null = null;
  let pendingItemCount = 0;
  let stalledConversationLaneCount = 0;
  let stalledLaneCount = 0;
  let stalledSystemLaneCount = 0;
  const stalledLaneSamples: HostedRuntimeProgressStalledLaneSample[] = [];
  const systemDiagnostics: HostedRuntimeProgressSystemDiagnostics = {
    assistantWakeLaneCount: 0,
    deviceSyncHeadLaneCount: 0,
    deviceSyncWakeLaneCount: 0,
    fullyImportedLaneCount: 0,
    importedUnhandledItemCount: 0,
    otherOrMissingWakeLaneCount: 0,
    partiallyImportedLaneCount: 0,
    unimportedHeadLaneCount: 0,
    unknownImportLaneCount: 0,
  };

  for (const row of input.rows) {
    if (!activeRuntimeKeys.has(row.runtimeKey)) {
      excludedInactiveLaneCount += 1;
      continue;
    }
    const disposition = classifyHostedRuntimeProgressRow(row, input.now);
    if (disposition === "invalid") {
      invalidRowCount += 1;
      continue;
    }
    if (disposition === "usage_blocked") {
      excludedUsageBlockedConversationLaneCount += 1;
      continue;
    }
    if (disposition === "fresh") {
      continue;
    }

    const progressOriginAtMs = row.progressOriginAt.getTime();

    stalledLaneCount += 1;
    stalledRuntimeKeys.add(row.runtimeKey);
    if (stalledLaneSamples.length < HOSTED_RUNTIME_PROGRESS_ALERT_SAMPLE_LIMIT) {
      stalledLaneSamples.push({
        headLaneSeq: row.headLaneSeq,
        lane: row.lane === "conversation" ? "conversation" : "system",
        runtimeKey: row.runtimeKey,
      });
    }
    oldestStalledAgeMs = Math.max(
      oldestStalledAgeMs ?? 0,
      input.now.getTime() - progressOriginAtMs,
    );
    pendingItemCount = addBoundedCount(pendingItemCount, row.pendingCount);
    if (row.lane === "conversation") {
      stalledConversationLaneCount += 1;
    } else {
      stalledSystemLaneCount += 1;
      summarizeHostedRuntimeSystemDiagnostics(systemDiagnostics, row);
    }
  }

  const scanTruncated = input.scanTruncated === true;
  const health: HostedRuntimeProgressHealth = {
    anomalous: stalledLaneCount > 0 || invalidRowCount > 0 || scanTruncated,
    excludedInactiveLaneCount,
    excludedUsageBlockedConversationLaneCount,
    excludedUsageBlockedSystemLaneCount: input.excludedUsageBlockedSystemLaneCount ?? 0,
    invalidRowCount,
    oldestStalledAgeMs,
    pendingItemCount,
    scanTruncated,
    stalledConversationLaneCount,
    stalledLaneCount,
    stalledRuntimeCount: stalledRuntimeKeys.size,
    stalledSystemLaneCount,
    systemDiagnostics,
    thresholdMs: HOSTED_RUNTIME_PROGRESS_STALL_THRESHOLD_MS,
  };
  stalledLaneSamplesByHealth.set(health, stalledLaneSamples);
  return health;
}

// Records which lane heads a newly built notification sampled. Writes are
// best effort and run after the response; absence is never evidence. The
// budget only stops starting writes; each write keeps its store's own bounds.
async function recordHostedRuntimeProgressAlertObservation(input: {
  attemptedAt: Date;
  health: HostedRuntimeProgressHealth;
  healthCheckedAt: Date;
  incidentId: string;
  write: typeof writeHostedRuntimeLogs;
}): Promise<void> {
  const samples = stalledLaneSamplesByHealth.get(input.health) ?? [];
  if (samples.length === 0) {
    return;
  }
  const deadlineMs = Date.now() + HOSTED_RUNTIME_PROGRESS_ALERT_OBSERVATION_BUDGET_MS;
  const redactedJson = {
    alertIncidentId: input.incidentId,
    healthCheckedAt: input.healthCheckedAt.toISOString(),
    sampleCount: samples.length,
    sampleOverflowCount: Math.max(0, input.health.stalledLaneCount - samples.length),
    scanTruncated: input.health.scanTruncated,
  };
  const samplesByRuntime = new Map<string, HostedRuntimeProgressStalledLaneSample[]>();
  for (const sample of samples) {
    const group = samplesByRuntime.get(sample.runtimeKey) ?? [];
    group.push(sample);
    samplesByRuntime.set(sample.runtimeKey, group);
  }
  for (const [runtimeKey, group] of samplesByRuntime) {
    if (Date.now() >= deadlineMs) {
      return;
    }
    try {
      await input.write({
        entries: group.map((sample): HostedRuntimeLogEntry => ({
          at: input.attemptedAt.toISOString(),
          component: "mailbox",
          eventCode: "mailbox.progress_alert_sampled",
          level: "warn",
          mailboxLane: sample.lane,
          mailboxSeqEnd: sample.headLaneSeq.toString(),
          mailboxSeqStart: sample.headLaneSeq.toString(),
          phase: "invoke",
          redactedJson,
        })),
        userId: runtimeKey,
      });
    } catch (error) {
      console.warn("Hosted runtime progress alert observation write failed.", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
  }
}

function summarizeHostedRuntimeSystemDiagnostics(
  diagnostics: HostedRuntimeProgressSystemDiagnostics,
  row: HostedRuntimeProgressHealthRow,
): void {
  if (row.headKind === "device-sync.wake") {
    diagnostics.deviceSyncHeadLaneCount += 1;
  }

  if (row.nextWakeReason === "assistant") {
    diagnostics.assistantWakeLaneCount += 1;
  } else if (row.nextWakeReason === "device-sync.reconcile") {
    diagnostics.deviceSyncWakeLaneCount += 1;
  } else {
    diagnostics.otherOrMissingWakeLaneCount += 1;
  }

  const importedSeq = row.workspaceSystemImportedSeq;
  if (importedSeq === null || importedSeq > row.durableHighWaterSeq) {
    diagnostics.unknownImportLaneCount += 1;
    return;
  }
  if (importedSeq < row.headLaneSeq) {
    diagnostics.unimportedHeadLaneCount += 1;
    return;
  }
  if (importedSeq === row.durableHighWaterSeq) {
    diagnostics.fullyImportedLaneCount += 1;
  } else {
    diagnostics.partiallyImportedLaneCount += 1;
  }

  const importedUnhandledCount = importedSeq - row.effectiveConsumedSeq;
  if (importedUnhandledCount > 0n) {
    diagnostics.importedUnhandledItemCount = addBoundedCount(
      diagnostics.importedUnhandledItemCount,
      importedUnhandledCount,
    );
  }
}

type HostedRuntimeProgressRowDisposition =
  | "fresh"
  | "invalid"
  | "stalled"
  | "usage_blocked";

function classifyHostedRuntimeProgressRow(
  row: HostedRuntimeProgressHealthRow,
  now: Date,
): HostedRuntimeProgressRowDisposition {
  if (row.chronologyInvalid) {
    return "invalid";
  }
  if (row.usageBlocked && row.lane === "conversation") {
    return "usage_blocked";
  }

  const progressOriginAtMs = row.progressOriginAt.getTime();
  if (
    !Number.isFinite(progressOriginAtMs)
    || progressOriginAtMs > now.getTime()
    || row.pendingCount <= 0n
    || (row.lane !== "conversation" && row.lane !== "system")
  ) {
    return "invalid";
  }
  if (row.lane === "conversation" && isCompletionAwaitingCheckpoint(row, now)) {
    return "fresh";
  }
  if (isSystemWorkAwaitingForegroundCheckpoint(row, now) || isRecapRetryInProgress(row, now)) {
    return "fresh";
  }
  const thresholdMs = row.accessRestoredAt != null
    ? HOSTED_RUNTIME_PROGRESS_ACCESS_RESTORE_DRAIN_MS
    : HOSTED_RUNTIME_PROGRESS_STALL_THRESHOLD_MS;
  return now.getTime() - progressOriginAtMs >= thresholdMs
    ? "stalled"
    : "fresh";
}

function isRecapRetryInProgress(row: HostedRuntimeProgressHealthRow, now: Date): boolean {
  // Only a lone, fully imported recap can use this grace. A workspace wake
  // is shared across jobs, so by itself it cannot establish head progress.
  if (row.lane !== "system" || row.headKind !== "assistant.notification.requested"
    || row.pendingCount !== 1n || row.headLaneSeq !== row.durableHighWaterSeq
    || row.workspaceSystemImportedSeq !== row.headLaneSeq
    || !parseGameRecapEventId(row.headDedupeKey ?? "")
    || row.systemMailboxProgressGeneration == null
    || row.nextDefaultProcessingWakeReason !== "assistant"
    || row.workspaceCheckpointedAt === null || row.nextDefaultProcessingWakeAt === null) {
    return false;
  }
  const checkpoint = row.workspaceCheckpointedAt.getTime();
  const origin = row.progressOriginAt.getTime();
  const wake = row.nextDefaultProcessingWakeAt.getTime();
  // The five-minute capacity delay starts before the checkpoint. Ordinary
  // execution errors retry in one minute and keep the usual stall clock.
  const remainingDelay = wake - checkpoint;
  return origin < checkpoint && checkpoint <= now.getTime()
    && remainingDelay > 60_000 && remainingDelay <= 5 * 60_000
    && now.getTime() - checkpoint < HOSTED_RUNTIME_PROGRESS_STALL_THRESHOLD_MS
    && now.getTime() - origin < RECAP_PROGRESS_DEADLINE_MS;
}

function isSystemWorkAwaitingForegroundCheckpoint(
  row: HostedRuntimeProgressHealthRow,
  now: Date,
): boolean {
  if (
    row.lane !== "system"
    || !HOSTED_RUNTIME_FOREGROUND_CHECKPOINT_DEFERRED_SYSTEM_HEAD_KIND_SET.has(row.headKind)
    || row.workspaceSystemImportedSeq === null
    || row.workspaceSystemImportedSeq < row.headLaneSeq
    || row.workspaceSystemImportedSeq > row.durableHighWaterSeq
    || row.workspaceCheckpointedAt === null
  ) {
    return false;
  }
  // Activation, device sync, meal photos and clinical sync/enrichment publish
  // clean handling through full snapshot checkpoints. Lightweight canonical
  // receipt-log status commits update checkpointed_at without compacting that
  // snapshot, so only current-owner foreground evidence may defer their alerts.
  const completedAt = readHostedRuntimeTerminalReplyCommittedAt(row.foregroundCheckpointEvidence)
    ?? readHostedRuntimeTerminalNonReplyCommittedAt(row.foregroundCheckpointEvidence);
  return completedAt !== null
    && (completedAt.getTime() > row.workspaceCheckpointedAt.getTime()
      || row.workspaceCanonicalReceiptLogPending === true)
    && isCompletionAwaitingCheckpoint({
      progressOriginAt: row.progressOriginAt,
      checkpointEvidence: row.foregroundCheckpointEvidence,
      deliveryAcceptedAt: null,
    }, now);
}

function isCompletionAwaitingCheckpoint(
  row: Pick<HostedRuntimeProgressHealthRow,
    "checkpointEvidence" | "deliveryAcceptedAt" | "progressOriginAt">,
  now: Date,
): boolean {
  const expectedBy = readHostedRuntimeCheckpointPublicationExpectedBy(row.checkpointEvidence);
  const completedAt = row.deliveryAcceptedAt
    ?? readHostedRuntimeTerminalReplyCommittedAt(row.checkpointEvidence)
    ?? readHostedRuntimeTerminalNonReplyCommittedAt(row.checkpointEvidence);
  return expectedBy !== null && completedAt !== null
    && completedAt.getTime() >= row.progressOriginAt.getTime()
    && completedAt.getTime() <= now.getTime()
    && expectedBy.getTime() >= completedAt.getTime()
    && now.getTime() <= expectedBy.getTime();
}

function buildHostedRuntimeProgressAlertDetails(input: {
  health: HostedRuntimeProgressHealth;
  incidentId: string | null;
  message?: string | null;
  now: Date;
  phase: "alert" | "healthy";
}): Prisma.InputJsonObject {
  return {
    health: {
      excludedInactiveLaneCount: input.health.excludedInactiveLaneCount,
      excludedUsageBlockedConversationLaneCount:
        input.health.excludedUsageBlockedConversationLaneCount,
      excludedUsageBlockedSystemLaneCount:
        input.health.excludedUsageBlockedSystemLaneCount,
      invalidRowCount: input.health.invalidRowCount,
      oldestStalledAgeMs: input.health.oldestStalledAgeMs,
      pendingItemCount: input.health.pendingItemCount,
      scanTruncated: input.health.scanTruncated,
      stalledConversationLaneCount:
        input.health.stalledConversationLaneCount,
      stalledLaneCount: input.health.stalledLaneCount,
      stalledRuntimeCount: input.health.stalledRuntimeCount,
      stalledSystemLaneCount: input.health.stalledSystemLaneCount,
      systemDiagnostics: { ...input.health.systemDiagnostics },
    },
    incidentId: input.incidentId,
    lastEvaluatedAt: input.now.toISOString(),
    message: input.message ?? null,
    phase: input.phase,
    schema: HOSTED_RUNTIME_PROGRESS_MONITOR_SCHEMA,
    thresholdMs: input.health.thresholdMs,
  };
}

function buildHostedRuntimeProgressAlertMessage(input: {
  health: HostedRuntimeProgressHealth;
  notificationKind: "alert" | "reminder";
  now: Date;
}): string {
  const evidence = [
    input.health.stalledRuntimeCount > 0
      ? `${input.health.stalledRuntimeCount} active ${pluralizeRuntime(input.health.stalledRuntimeCount)} have durable mailbox work that has remained beyond the clean-handling high-water for at least 15 minutes`
      : null,
    input.health.invalidRowCount > 0
      ? `${input.health.invalidRowCount} invalid mailbox progress ${pluralizeRow(input.health.invalidRowCount)}`
      : null,
    input.health.scanTruncated
      ? "the bounded mailbox progress scan was truncated"
      : null,
  ].filter((value): value is string => value !== null);
  const timing = [
    input.health.oldestStalledAgeMs !== null
      ? `Oldest stalled work: ${formatDuration(input.health.oldestStalledAgeMs)}`
      : null,
    input.health.stalledLaneCount > 0
      ? `Affected lanes: ${input.health.stalledSystemLaneCount} system, ${input.health.stalledConversationLaneCount} conversation`
      : null,
    input.health.pendingItemCount > 0
      ? `Pending live items: ${input.health.pendingItemCount}`
      : null,
  ].filter((value): value is string => value !== null);
  const systemDiagnostics = input.health.stalledSystemLaneCount > 0
    ? formatHostedRuntimeProgressSystemDiagnostics(
        input.health.systemDiagnostics,
        input.health.stalledSystemLaneCount,
      )
    : null;

  return [
    input.notificationKind === "reminder"
      ? "Murph runtime progress reminder."
      : "Murph runtime progress alert.",
    `${evidence.join("; ")}.`,
    timing.length > 0 ? `${timing.join(". ")}.` : null,
    systemDiagnostics,
    `Checked ${formatAlertTime(input.now)}.`,
  ].filter((value): value is string => value !== null).join(" ");
}

function formatHostedRuntimeProgressSystemDiagnostics(
  diagnostics: HostedRuntimeProgressSystemDiagnostics,
  stalledSystemLaneCount: number,
): string {
  return `System diagnostics: ${diagnostics.deviceSyncHeadLaneCount}/${stalledSystemLaneCount} device-sync heads; import coverage ${diagnostics.fullyImportedLaneCount} full, ${diagnostics.partiallyImportedLaneCount} partial, ${diagnostics.unimportedHeadLaneCount} head-unimported, ${diagnostics.unknownImportLaneCount} unknown; ${diagnostics.importedUnhandledItemCount} imported-but-unhandled items; wake owners ${diagnostics.assistantWakeLaneCount} assistant, ${diagnostics.deviceSyncWakeLaneCount} device-sync, ${diagnostics.otherOrMissingWakeLaneCount} other/missing.`;
}

function addBoundedCount(current: number, addition: bigint): number {
  const remaining = BigInt(Number.MAX_SAFE_INTEGER - current);
  return addition >= remaining
    ? Number.MAX_SAFE_INTEGER
    : current + Number(addition);
}

function formatAlertTime(value: Date): string {
  return value.toISOString().replace(".000Z", "Z");
}

function formatDuration(valueMs: number): string {
  if (valueMs < 60_000) {
    return `${(valueMs / 1_000).toFixed(1)}s`;
  }
  if (valueMs < 60 * 60_000) {
    return `${(valueMs / 60_000).toFixed(1)}m`;
  }
  return `${(valueMs / (60 * 60_000)).toFixed(1)}h`;
}

function pluralizeRuntime(count: number): string {
  return count === 1 ? "runtime" : "runtimes";
}

function pluralizeRow(count: number): string {
  return count === 1 ? "row" : "rows";
}

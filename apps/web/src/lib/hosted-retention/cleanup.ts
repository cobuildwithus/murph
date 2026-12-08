import { HOSTED_DEVICE_SYNC_CALLBACK_PROOF_MAX_AGE_SECONDS } from "../device-sync/browser-callback-proof";
import { expireHostedLinqGroupRiskBatch } from "../hosted-routing/linq-group-risk-ledger";
import { ContractValidationError } from "@murphai/contracts/validation-error";
import type { Prisma, PrismaClient } from "@prisma/client";

import { hostedConnectedAppStartedIntentOwnerCutoff } from "../connected-apps/connect-intent-ownership";
import {
  HOSTED_SOURCE_DELIVERY_STALL_MAILBOX_DEDUPE_PREFIX,
  HOSTED_SOURCE_DELIVERY_STALL_MAILBOX_KIND,
} from "../device-sync/source-delivery-stall-episode";
import { hostedRuntimeMemberEligibleSql } from "../hosted-onboarding/member-access";
import { getPrisma } from "../prisma";
import { HOSTED_OPERATOR_TASK_RESULT_RETENTION_MS } from "../hosted-ops/operator-task-retention";
import {
  HOSTED_MAILBOX_PENDING_CURRENT_SENDER_ASK_RETENTION_DISPOSITION,
  HOSTED_MAILBOX_RETENTION_MS,
} from "../hosted-mailbox/store";
import {
  formatHostedExecutionSafeLogErrorDetails,
} from "../hosted-execution/logging";

const DAY_MS = 86_400_000;

export const HOSTED_RUN_LOG_RETENTION_MS = 14 * DAY_MS;
export const HOSTED_RUN_LOG_VERBOSE_RETENTION_MS = 7 * DAY_MS;
// Re-exported for existing importers; the window itself is owned by the mailbox
// store so content retirement and the live-item read filter cannot drift.
export { HOSTED_MAILBOX_RETENTION_MS };
export const HOSTED_MAILBOX_STRUCTURAL_RETENTION_MS = 30 * DAY_MS;
export const HOSTED_INGRESS_LATENCY_TRACE_RETENTION_MS = 7 * DAY_MS;
export const HOSTED_TYPING_ALERT_RETENTION_MS = 30 * DAY_MS;
export const HOSTED_DEVICE_WEBHOOK_TRACE_RETENTION_MS = 30 * DAY_MS;
// Requests expire after an hour and answer repeat calls for an hour after their decision; the rest is record.
export const HOSTED_CUSTOM_CONNECTION_ACTION_RETENTION_MS = 30 * DAY_MS;
export const HOSTED_LINQ_PROVIDER_EVENT_DIAGNOSTIC_RETENTION_MS = 7 * DAY_MS;
export const HOSTED_RUNTIME_LEDGER_RETENTION_MS = 30 * DAY_MS;
// Every batched retention category uses ordered work with an explicit per-run
// ceiling, so one hourly invocation can never open a long transaction against
// the production pool. High-volume callback nonces keep the same small
// statement size while using a dedicated catch-up ceiling; unrelated retention
// categories retain the shared four-batch limit.
export const HOSTED_RETENTION_BATCH_SIZE = 5_000;
export const HOSTED_RETENTION_MAX_BATCHES = 4;
export const HOSTED_CALLBACK_REQUEST_NONCE_RETENTION_MAX_BATCHES =
  HOSTED_RETENTION_MAX_BATCHES * 100;
// Short-lived control artifacts are normally tiny and should never inherit the
// high-volume diagnostic drain budget. Across the eleven categories below this caps
// one hourly pass at 22 statements and 5,500 deleted or compacted rows.
export const HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE = 250;
export const HOSTED_CONTROL_ARTIFACT_RETENTION_MAX_BATCHES = 2;
// Clinical Records started intents remain the completion owner after their
// bearer link expires. Keep that owner through the bounded OAuth continuation.
export const CLINICAL_RECORD_STARTED_CONNECT_INTENT_RETENTION_GRACE_MS =
  30 * 60 * 1_000;
export const DEVICE_STARTED_CONNECT_INTENT_RETENTION_GRACE_MS =
  30 * 60 * 1_000;
export const HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_BATCH_SIZE = 5;
export const HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_TIMEOUT_MS = 10_000;

type HostedRuntimeRecheckSignal = (input: {
  abortSignal?: AbortSignal;
  userId: string;
}) => Promise<unknown>;

export interface HostedControlPlaneRetentionCleanupResult {
  compactedLinqProviderEventDiagnostics: number;
  expiredLinqGroupRisk: { handles: number; sightings: number };
  expiredAssistantRuntimeIssuesDeleted: number;
  expiredAuthRecordsDeleted: number;
  expiredAppleClinicalBatches: number;
  expiredClinicalRecordConnectIntentsDeleted: number;
  expiredClinicalRecordOauthSessionsDeleted: number;
  expiredConnectedAppConnectIntentsDeleted: number;
  expiredConversationPolicyNonRepliesRecorded: number;
  expiredDeviceConnectIntentsDeleted: number;
  expiredDeviceOauthSessionsDeleted: number;
  expiredCustomConnectionAuthorizationsDeleted: number;
  expiredCustomConnectionActionRequestsDeleted: number;
  expiredDeviceWebhookTracesDeleted: number;
  expiredEmailPublicBootstrapAttemptsDeleted: number;
  expiredGroupParticipantObservationsDeleted: number;
  expiredGroupCurrentSenderClarificationsDeleted: number;
  expiredIngressLatencyTracesDeleted: number;
  expiredTypingAlertsDeleted: number;
  expiredFinalReplyDeliveryAlertsDeleted: number;
  expiredMailboxContentRetired: number;
  expiredMailboxTombstonesDeleted: number;
  expiredOperatorTaskResultsRetired: number;
  expiredRuntimePutDrainsDeleted: number;
  expiredSensitiveActionChallengesDeleted: number;
  expiredSignupNotificationContextsRetired: number;
}

export interface HostedRuntimeSignalRetentionCleanupResult {
  inboxMediaRetentionRuntimeSignalFailures: number;
  inboxMediaRetentionRuntimeSignalsSent: number;
}

export async function runHostedControlPlaneRetentionCleanup(input: {
  now?: Date | string;
  prisma?: PrismaClient;
} = {}): Promise<HostedControlPlaneRetentionCleanupResult> {
  const prisma = input.prisma ?? getPrisma();
  const now = normalizeHostedRetentionDate(input.now ?? new Date());
  // Serial by design: short-lived control-plane backlog cleanup lives here,
  // never in a member-facing creation transaction. Exact addressed reads may
  // still remove their own expired row while failing closed.
  const expiredConnectedAppConnectIntentsDeleted =
    await deleteExpiredConnectedAppConnectIntents({ now, prisma });
  const expiredSensitiveActionChallengesDeleted =
    await deleteExpiredSensitiveActionChallenges({ now, prisma });
  const expiredAuthRecordsDeleted = await deleteExpiredHostedAuthRecords({ now, prisma });
  const expiredDeviceConnectIntentsDeleted =
    await deleteExpiredDeviceConnectIntents({ now, prisma });
  const expiredDeviceOauthSessionsDeleted =
    await deleteExpiredDeviceOauthSessions({ now, prisma });
  const expiredClinicalRecordOauthSessionsDeleted =
    await deleteExpiredClinicalRecordOauthSessions({ now, prisma });
  const expiredClinicalRecordConnectIntentsDeleted =
    await deleteExpiredClinicalRecordConnectIntents({ now, prisma });
  const expiredEmailPublicBootstrapAttemptsDeleted =
    await deleteExpiredEmailPublicBootstrapAttempts({ now, prisma });
  const expiredSignupNotificationContextsRetired =
    await retireExpiredSignupNotificationContexts({ now, prisma });
  const expiredOperatorTaskResultsRetired =
    await retireExpiredOperatorTaskResults({ now, prisma });
  const expiredMailboxItems = await retireExpiredMailboxContent({
    now,
    prisma,
  });
  const expiredGroupCurrentSenderClarificationsDeleted =
    await deleteExpiredGroupCurrentSenderClarifications({ now, prisma });
  const expiredGroupParticipantObservationsDeleted =
    await deleteExpiredGroupParticipantObservations({ now, prisma });
  const expiredIngressLatencyTracesDeleted = await deleteExpiredIngressLatencyTraces({
    now,
    prisma,
  });
  const expiredTypingAlertsDeleted = await deleteExpiredTypingAlerts({ now, prisma });
  const expiredFinalReplyDeliveryAlertsDeleted =
    await deleteExpiredFinalReplyDeliveryAlerts({ now, prisma });
  const expiredAssistantRuntimeIssuesDeleted = await deleteExpiredAssistantRuntimeIssues({
    now,
    prisma,
  });
  const expiredDeviceWebhookTracesDeleted = await deleteExpiredDeviceWebhookTraces({
    now,
    prisma,
  });
  const expiredLinqGroupRisk = await expireHostedLinqGroupRiskBatch({ now, prisma });
  const compactedLinqProviderEventDiagnostics = await compactOldLinqProviderEventDiagnostics({
    now,
    prisma,
  });
  const expiredRuntimePutDrainsDeleted = await deleteExpiredRuntimePutDrains({ now, prisma });

  const expiredCustomConnectionAuthorizationsDeleted = await deleteExpiredCustomConnectionAuthorizations({ now, prisma });
  const expiredCustomConnectionActionRequestsDeleted = await deleteExpiredCustomConnectionActionRequests({ now, prisma });
  const expiredAppleClinicalBatches = await expireAppleClinicalBatches({ now, prisma });
  return {
    expiredAppleClinicalBatches,
    expiredLinqGroupRisk,
    compactedLinqProviderEventDiagnostics,
    expiredAssistantRuntimeIssuesDeleted,
    expiredAuthRecordsDeleted,
    expiredClinicalRecordConnectIntentsDeleted,
    expiredClinicalRecordOauthSessionsDeleted,
    expiredConnectedAppConnectIntentsDeleted,
    expiredConversationPolicyNonRepliesRecorded:
      expiredMailboxItems.policyNonReplies,
    expiredDeviceConnectIntentsDeleted,
    expiredDeviceOauthSessionsDeleted,
    expiredCustomConnectionAuthorizationsDeleted,
    expiredCustomConnectionActionRequestsDeleted,
    expiredDeviceWebhookTracesDeleted,
    expiredEmailPublicBootstrapAttemptsDeleted,
    expiredGroupParticipantObservationsDeleted,
    expiredGroupCurrentSenderClarificationsDeleted,
    expiredIngressLatencyTracesDeleted,
    expiredTypingAlertsDeleted,
    expiredFinalReplyDeliveryAlertsDeleted,
    expiredMailboxContentRetired: expiredMailboxItems.retired,
    expiredMailboxTombstonesDeleted: expiredMailboxItems.tombstonesDeleted,
    expiredOperatorTaskResultsRetired,
    expiredRuntimePutDrainsDeleted,
    expiredSensitiveActionChallengesDeleted,
    expiredSignupNotificationContextsRetired,
  };
}

export async function runHostedRuntimeSignalRetentionCleanup(input: {
  now?: Date | string;
  prisma?: PrismaClient;
  signalRuntimeRecheck?: HostedRuntimeRecheckSignal;
} = {}): Promise<HostedRuntimeSignalRetentionCleanupResult> {
  const prisma = input.prisma ?? getPrisma();
  const now = normalizeHostedRetentionDate(input.now ?? new Date());
  const mediaRetentionSignals = await signalDueInboxMediaRetentionRuntimes({
    now,
    prisma,
    signalRuntimeRecheck: input.signalRuntimeRecheck,
  });

  return {
    inboxMediaRetentionRuntimeSignalFailures: mediaRetentionSignals.failures,
    inboxMediaRetentionRuntimeSignalsSent: mediaRetentionSignals.sent,
  };
}

// Keep task identity/status as the durable duplicate gate; only results expire.
export async function retireExpiredOperatorTaskResults(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  const cutoff = new Date(
    input.now.getTime() - HOSTED_OPERATOR_TASK_RESULT_RETENTION_MS,
  );
  return await runControlArtifactRetentionBatches(() => input.prisma.$executeRaw`
    WITH expired AS MATERIALIZED (
      SELECT task."id"
      FROM "hosted_operator_task" AS task
      WHERE task."result_encrypted" IS NOT NULL
        AND task."completed_at" <= ${cutoff}
      ORDER BY task."completed_at" ASC, task."id" ASC
      LIMIT ${HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE}
      FOR UPDATE OF task SKIP LOCKED
    )
    UPDATE "hosted_operator_task" AS task
    SET "result_encrypted" = NULL
    FROM expired
    WHERE task."id" = expired."id"
  `);
}

// Signup context is optional notification projection data, not member history.
// The partial expiry index keeps this bounded sweep off unrelated member rows.
async function retireExpiredSignupNotificationContexts(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  return await runRetentionBatches(() => input.prisma.$executeRaw`
    WITH due AS MATERIALIZED (
      SELECT member."id"
      FROM "hosted_member" AS member
      WHERE member."signup_notification_context_encrypted" IS NOT NULL
        AND (
          member."signup_notification_context_expires_at" IS NULL
          OR member."signup_notification_context_expires_at" <= ${input.now}
        )
      ORDER BY
        member."signup_notification_context_expires_at" ASC NULLS FIRST,
        member."id" ASC
      LIMIT ${HOSTED_RETENTION_BATCH_SIZE}
      FOR UPDATE OF member SKIP LOCKED
    )
    UPDATE "hosted_member" AS member
    SET
      "signup_notification_context_encrypted" = NULL,
      "signup_notification_context_expires_at" = NULL
    FROM due
    WHERE member."id" = due."id"
  `);
}

async function deleteExpiredGroupCurrentSenderClarifications(input: {
  now: Date;
  prisma: PrismaClient;
}): Promise<number> {
  return await runRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS (
      SELECT "group_runtime_member_id", "target_member_id"
      FROM "hosted_group_current_sender_clarification"
      WHERE "expires_at" <= ${input.now}
      ORDER BY "expires_at" ASC, "group_runtime_member_id" ASC,
        "target_member_id" ASC
      LIMIT ${HOSTED_RETENTION_BATCH_SIZE}
    )
    DELETE FROM "hosted_group_current_sender_clarification" AS clarification
    USING doomed
    WHERE clarification."group_runtime_member_id" =
        doomed."group_runtime_member_id"
      AND clarification."target_member_id" = doomed."target_member_id"
  `);
}

async function deleteExpiredGroupParticipantObservations(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  return await runRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS (
      SELECT "contact_lookup_key"
      FROM "hosted_group_participant_observation"
      WHERE "expires_at" <= ${input.now}
      ORDER BY "expires_at" ASC, "contact_lookup_key" ASC
      LIMIT ${HOSTED_RETENTION_BATCH_SIZE}
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM "hosted_group_participant_observation" AS observation
    USING doomed
    WHERE observation."contact_lookup_key" = doomed."contact_lookup_key"
  `);
}

async function signalDueInboxMediaRetentionRuntimes(input: {
  now: Date;
  prisma: PrismaClient;
  signalRuntimeRecheck?: HostedRuntimeRecheckSignal;
}): Promise<{ failures: number; sent: number }> {
  const workspaces = await claimDueInboxMediaRetentionSignalWorkspaces({
    now: input.now,
    prisma: input.prisma,
  });

  if (workspaces.length === 0) {
    return { failures: 0, sent: 0 };
  }

  let signalRuntimeRecheck: HostedRuntimeRecheckSignal;
  try {
    signalRuntimeRecheck =
      input.signalRuntimeRecheck ?? await readDefaultHostedRuntimeRecheckSignal();
  } catch (error) {
    console.error("Hosted inbox media retention signal module load failed.", {
      ...formatHostedExecutionSafeLogErrorDetails(error, {
        code: "inbox_media_retention_signal_module_load_failed",
      }),
      failureCount: workspaces.length,
    });
    return { failures: workspaces.length, sent: 0 };
  }

  let failures = 0;
  let sent = 0;
  const results = await Promise.all(workspaces.map(
    (workspace) => signalRuntimeRecheckWithDeadline({
      signalRuntimeRecheck,
      userId: workspace.userId,
    }),
  ));
  for (const ok of results) {
    if (ok) {
      sent += 1;
    } else {
      failures += 1;
    }
  }

  return { failures, sent };
}

async function claimDueInboxMediaRetentionSignalWorkspaces(input: {
  now: Date;
  prisma: PrismaClient;
}): Promise<Array<{ userId: string }>> {
  return await input.prisma.$queryRaw<Array<{ userId: string }>>`
    WITH due AS (
      SELECT "user_id"
      FROM "hosted_workspace"
      JOIN "hosted_member" AS "member" ON "member"."id" = "hosted_workspace"."user_id"
      WHERE "inbox_media_retention_wake_at" <= ${input.now}
        AND ${hostedRuntimeMemberEligibleSql()}
      ORDER BY
        "inbox_media_retention_signal_attempted_at" ASC NULLS FIRST,
        "inbox_media_retention_wake_at" ASC,
        "user_id" ASC
      LIMIT ${HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_BATCH_SIZE}
    )
    UPDATE "hosted_workspace"
    SET "inbox_media_retention_signal_attempted_at" = ${input.now}
    FROM due
    WHERE "hosted_workspace"."user_id" = due."user_id"
    RETURNING "hosted_workspace"."user_id" AS "userId"
  `;
}

async function signalRuntimeRecheckWithDeadline(input: {
  signalRuntimeRecheck: HostedRuntimeRecheckSignal;
  userId: string;
}): Promise<boolean> {
  const abortController = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timeout = setTimeout(
      () => {
        abortController.abort(
          new Error("Hosted inbox media retention runtime signal timed out."),
        );
        resolve("timeout");
      },
      HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_TIMEOUT_MS,
    );
  });
  const signalPromise = Promise.resolve().then(() =>
    input.signalRuntimeRecheck({
      abortSignal: abortController.signal,
      userId: input.userId,
    })
  ).then(
    () => "sent" as const,
    (error: unknown) => {
      console.error("Hosted inbox media retention runtime signal failed.", {
        ...formatHostedExecutionSafeLogErrorDetails(error, {
          code: "inbox_media_retention_runtime_signal_failed",
        }),
      });
      return "failed" as const;
    },
  );
  const result = await Promise.race([signalPromise, timeoutPromise]);
  if (timeout) {
    clearTimeout(timeout);
  }
  return result === "sent";
}

async function readDefaultHostedRuntimeRecheckSignal(): Promise<HostedRuntimeRecheckSignal> {
  const runtimeSignalModule = await import("../hosted-orchestration/signal-runtime");
  return runtimeSignalModule.signalHostedRetentionRuntimeRecheck;
}

export async function retireExpiredMailboxContent(input: {
  now: Date;
  prisma: PrismaClient | Prisma.TransactionClient;
}): Promise<{
  policyNonReplies: number;
  retired: number;
  tombstonesDeleted: number;
}> {
  const cutoff = new Date(input.now.getTime() - HOSTED_MAILBOX_RETENTION_MS);
  const structuralCutoff = new Date(
    input.now.getTime() - HOSTED_MAILBOX_STRUCTURAL_RETENTION_MS,
  );
  // Retire content in place before pruning ordinary structural tombstones.
  // An unhandled conversation row becomes an explicit policy non-reply in the
  // same owner row, and its lane watermark advances in the same transaction.
  // That keeps accepted-work terminality durable while both inline and sidecar
  // ciphertext disappear at the privacy deadline. Current preference causal
  // rows retain only their retired structural metadata until a newer field
  // watermark supersedes them, preserving logical ordering without payload.
  // A consumed preference row
  // from before causal sequencing cannot be updated after the current check
  // constraint was installed, so retention deletes that already-handled legacy
  // tombstone directly instead of inventing a causal sequence. Both content
  // retirement and later structural pruning are bounded so an hourly cleanup
  // cannot monopolize the production pool while a backlog drains. A wearable
  // no-data check-in keeps its retired row: that row's dedupe key is the only
  // record that its silence episode was already asked about, and pruning it
  // let the same months-old episode be asked about again every 30 days.
  return await runMailboxRetentionBatches(async () => {
    const rows = await input.prisma.$queryRaw<
      Array<{
        policyNonReplies: bigint;
        retired: bigint;
        tombstonesDeleted: bigint;
      }>
    >`
      WITH eligible AS MATERIALIZED (
        SELECT
          "id",
          "user_id",
          "lane",
          "lane_seq",
          "kind",
          "causal_seq",
          "consumed_at"
        FROM "hosted_mailbox_item"
        WHERE "content_retired_at" IS NULL
          AND (
            (
              "expires_at" <= ${input.now}
              AND NOT (
                "kind" = 'assistant.ask.requested'
                AND "lane" = 'system'
                AND "retention_disposition" IS NOT DISTINCT FROM
                  ${HOSTED_MAILBOX_PENDING_CURRENT_SENDER_ASK_RETENTION_DISPOSITION}
                AND "lane_seq" > COALESCE(
                  (
                    SELECT counter."consumed_seq"
                    FROM "hosted_mailbox_lane_counter" AS counter
                    WHERE counter."user_id" = "hosted_mailbox_item"."user_id"
                      AND counter."lane" = 'system'
                  ),
                  0
                )
              )
            )
            OR "created_at" <= ${cutoff}
          )
        ORDER BY "created_at" ASC, "id" ASC
        LIMIT ${HOSTED_RETENTION_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ),
      legacy_consumed_preferences AS MATERIALIZED (
        SELECT eligible."id"
        FROM eligible
        LEFT JOIN "hosted_mailbox_lane_counter" AS counter
          ON counter."user_id" = eligible."user_id"
          AND counter."lane" = eligible."lane"
        WHERE eligible."kind" = 'member.preferences.updated'
          AND eligible."causal_seq" IS NULL
          AND eligible."lane_seq" <= COALESCE(counter."consumed_seq", 0)
      ),
      removed_sidecars AS (
        DELETE FROM "hosted_mailbox_payload" AS payload
        USING eligible
        WHERE payload."mailbox_item_id" = eligible."id"
          AND NOT EXISTS (
            SELECT 1
            FROM legacy_consumed_preferences AS legacy
            WHERE legacy."id" = eligible."id"
          )
        RETURNING payload."mailbox_item_id"
      ),
      retired_legacy_preferences AS (
        DELETE FROM "hosted_mailbox_item" AS item
        USING legacy_consumed_preferences AS legacy
        WHERE item."id" = legacy."id"
        RETURNING item."id"
      ),
      retired AS (
        UPDATE "hosted_mailbox_item" AS item
        SET
          "payload_inline_ciphertext" = NULL,
          "payload_ref" = NULL,
          "payload_bytes" = NULL,
          "payload_hash" = NULL,
          "content_retired_at" = ${input.now},
          "retention_disposition" = CASE
            WHEN eligible."kind" = 'conversation.message'
              AND eligible."consumed_at" IS NULL
              THEN 'policy_non_reply.content_expired'
            ELSE NULL
          END,
          "consumed_at" = CASE
            WHEN eligible."kind" = 'conversation.message'
              AND eligible."consumed_at" IS NULL
              THEN ${input.now}
            ELSE eligible."consumed_at"
          END,
          "updated_at" = ${input.now}
        FROM eligible
        WHERE item."id" = eligible."id"
          AND NOT EXISTS (
            SELECT 1
            FROM legacy_consumed_preferences AS legacy
            WHERE legacy."id" = eligible."id"
          )
        RETURNING
          item."id",
          item."user_id",
          item."lane",
          item."lane_seq",
          item."retention_disposition"
      ),
      conversation_users AS (
        SELECT DISTINCT "user_id"
        FROM retired
        WHERE "lane" = 'conversation'
          AND "retention_disposition" = 'policy_non_reply.content_expired'
      ),
      conversation_floor AS (
        SELECT
          conversation_users."user_id",
          COALESCE(
            blocker."lane_seq" - 1,
            counter."next_seq" - 1
          ) AS "lane_seq"
        FROM conversation_users
        JOIN "hosted_mailbox_lane_counter" AS counter
          ON counter."user_id" = conversation_users."user_id"
          AND counter."lane" = 'conversation'
        LEFT JOIN LATERAL (
          SELECT blocker."lane_seq"
          FROM "hosted_mailbox_item" AS blocker
          WHERE blocker."user_id" = conversation_users."user_id"
            AND blocker."lane" = 'conversation'
            AND blocker."lane_seq" > counter."consumed_seq"
            AND blocker."consumed_at" IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM retired AS policy_non_reply
              WHERE policy_non_reply."id" = blocker."id"
                AND policy_non_reply."retention_disposition"
                  = 'policy_non_reply.content_expired'
            )
          ORDER BY blocker."lane_seq" ASC
          LIMIT 1
        ) AS blocker ON TRUE
      ),
      advanced AS (
        UPDATE "hosted_mailbox_lane_counter" AS counter
        SET
          "consumed_seq" = GREATEST(
            counter."consumed_seq",
            LEAST(conversation_floor."lane_seq", counter."next_seq" - 1)
          ),
          "updated_at" = ${input.now}
        FROM conversation_floor
        WHERE counter."user_id" = conversation_floor."user_id"
          AND counter."lane" = 'conversation'
        RETURNING counter."user_id"
      ),
      prunable AS MATERIALIZED (
        SELECT item."id"
        FROM "hosted_mailbox_item" AS item
        WHERE item."content_retired_at" IS NOT NULL
          AND item."retention_disposition" IS NULL
          AND item."created_at" < ${structuralCutoff}
          AND NOT (
            item."kind" = ${HOSTED_SOURCE_DELIVERY_STALL_MAILBOX_KIND}
            AND starts_with(item."dedupe_key", ${HOSTED_SOURCE_DELIVERY_STALL_MAILBOX_DEDUPE_PREFIX})
          )
          AND NOT EXISTS (
            SELECT 1
            FROM "hosted_member" AS member
            WHERE member."id" = item."user_id"
              AND item."causal_seq" IN (
                member."assistant_persona_causal_seq",
                member."assistant_tone_causal_seq",
                member."assistant_voice_causal_seq",
                member."assistant_humor_causal_seq",
                member."assistant_push_causal_seq",
                member."assistant_detail_causal_seq",
                member."assistant_unhinged_causal_seq"
              )
          )
        ORDER BY item."created_at" ASC, item."id" ASC
        LIMIT ${HOSTED_RETENTION_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ),
      pruned AS (
        DELETE FROM "hosted_mailbox_item" AS item
        USING prunable
        WHERE item."id" = prunable."id"
        RETURNING item."id"
      )
      SELECT
        (
          (SELECT COUNT(*) FROM retired)
          + (SELECT COUNT(*) FROM retired_legacy_preferences)
        )::bigint AS "retired",
        (
          SELECT COUNT(*)
          FROM retired
          WHERE "retention_disposition" = 'policy_non_reply.content_expired'
        )::bigint AS "policyNonReplies",
        (SELECT COUNT(*) FROM pruned)::bigint AS "tombstonesDeleted"
    `;
    const result = rows[0];
    return {
      policyNonReplies: Number(result?.policyNonReplies ?? 0n),
      retired: Number(result?.retired ?? 0n),
      tombstonesDeleted: Number(result?.tombstonesDeleted ?? 0n),
    };
  });
}

// Callback freshness accepts the exact expiry millisecond, so cleanup uses the
// same truncated UTC database clock and a strict cutoff.
export async function deleteExpiredHostedCallbackRequestNonces(input: {
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  return await runRetentionBatches(
    () => input.prisma.$executeRaw`
      WITH database_clock AS MATERIALIZED (
        SELECT date_trunc(
          'milliseconds',
          clock_timestamp() AT TIME ZONE 'UTC'
        ) AS "now"
      ),
      doomed AS MATERIALIZED (
        SELECT request_nonce."nonce_hash"
        FROM "hosted_web_internal_request_nonce" AS request_nonce
        CROSS JOIN database_clock
        WHERE request_nonce."expires_at" < database_clock."now"
        ORDER BY
          request_nonce."expires_at" ASC,
          request_nonce."nonce_hash" ASC
        LIMIT ${HOSTED_RETENTION_BATCH_SIZE}
        FOR UPDATE OF request_nonce SKIP LOCKED
      )
      DELETE FROM "hosted_web_internal_request_nonce" AS request_nonce
      USING doomed
      WHERE request_nonce."nonce_hash" = doomed."nonce_hash"
    `,
    HOSTED_CALLBACK_REQUEST_NONCE_RETENTION_MAX_BATCHES,
  );
}

export async function deleteExpiredConnectedAppConnectIntents(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  const startedIntentCutoff = hostedConnectedAppStartedIntentOwnerCutoff(input.now);
  return await runControlArtifactRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS MATERIALIZED (
      SELECT intent."claim_hash"
      FROM "hosted_connected_app_connect_intent" AS intent
      WHERE intent."expires_at" <= ${input.now}
        AND (
          intent."completed_at" IS NOT NULL
          OR intent."started_at" IS NULL
          OR intent."expires_at" <= ${startedIntentCutoff}
        )
      ORDER BY intent."expires_at" ASC, intent."claim_hash" ASC
      LIMIT ${HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE}
      FOR UPDATE OF intent SKIP LOCKED
    )
    DELETE FROM "hosted_connected_app_connect_intent" AS intent
    USING doomed
    WHERE intent."claim_hash" = doomed."claim_hash"
  `);
}

export async function deleteExpiredEmailPublicBootstrapAttempts(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  return await runControlArtifactRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS MATERIALIZED (
      SELECT attempt."id"
      FROM "hosted_email_public_bootstrap_attempt" AS attempt
      WHERE attempt."expires_at" <= ${input.now}
      ORDER BY attempt."expires_at" ASC, attempt."id" ASC
      LIMIT ${HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE}
      FOR UPDATE OF attempt SKIP LOCKED
    )
    DELETE FROM "hosted_email_public_bootstrap_attempt" AS attempt
    USING doomed
    WHERE attempt."id" = doomed."id"
  `);
}

export async function deleteExpiredHostedAuthRecords(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  let deleted = 0;
  // Give sessions and pre-auth OTP/rate-limit state separate indexed budgets.
  // User/account projections have no expiry and are removed only by their owner.
  for (const model of ["session", "verification"] as const) {
    deleted += await runControlArtifactRetentionBatches(() => input.prisma.$executeRaw`
      WITH doomed AS MATERIALIZED (
        SELECT record."model", record."id"
        FROM "hosted_auth_record" AS record
        WHERE record."model" = ${model}::"HostedAuthModel"
          AND record."expires_at" <= ${input.now}
        ORDER BY record."expires_at" ASC, record."id" ASC
        LIMIT ${HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE}
        FOR UPDATE OF record SKIP LOCKED
      )
      DELETE FROM "hosted_auth_record" AS record
      USING doomed
      WHERE record."model" = doomed."model" AND record."id" = doomed."id"
    `);
  }
  return deleted;
}

async function deleteExpiredSensitiveActionChallenges(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  return await runControlArtifactRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS MATERIALIZED (
      SELECT challenge."token_hash"
      FROM "hosted_sensitive_action_challenge" AS challenge
      WHERE challenge."approval_key" IS NULL
        AND challenge."expires_at" <= ${input.now}
      ORDER BY challenge."expires_at" ASC, challenge."token_hash" ASC
      LIMIT ${HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE}
      FOR UPDATE OF challenge SKIP LOCKED
    )
    DELETE FROM "hosted_sensitive_action_challenge" AS challenge
    USING doomed
    WHERE challenge."token_hash" = doomed."token_hash"
  `);
}

async function deleteExpiredDeviceConnectIntents(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  const startedIntentCutoff = new Date(
    input.now.getTime() - DEVICE_STARTED_CONNECT_INTENT_RETENTION_GRACE_MS,
  );
  return await runControlArtifactRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS MATERIALIZED (
      SELECT intent."claim_hash"
      FROM "device_connect_intent" AS intent
      WHERE intent."expires_at" <= ${input.now}
        AND (
          intent."started_at" IS NULL
          OR intent."expires_at" <= ${startedIntentCutoff}
        )
      ORDER BY intent."expires_at" ASC, intent."claim_hash" ASC
      LIMIT ${HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE}
      FOR UPDATE OF intent SKIP LOCKED
    )
    DELETE FROM "device_connect_intent" AS intent
    USING doomed
    WHERE intent."claim_hash" = doomed."claim_hash"
  `);
}

export async function deleteExpiredDeviceOauthSessions(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  return await runControlArtifactRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS MATERIALIZED (
      SELECT oauth_session."state"
      FROM "device_oauth_session" AS oauth_session
      WHERE oauth_session."expires_at" <= ${input.now}
        AND oauth_session."consumed_at" IS NULL
      ORDER BY oauth_session."expires_at" ASC, oauth_session."state" ASC
      LIMIT ${HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE}
      FOR UPDATE OF oauth_session SKIP LOCKED
    )
    DELETE FROM "device_oauth_session" AS oauth_session
    USING doomed
    WHERE oauth_session."state" = doomed."state"
  `);
}

export async function expireAppleClinicalBatches({ now, prisma }: { now: Date; prisma: PrismaClient }) {
  const count = await runControlArtifactRetentionBatches(() => prisma.$executeRaw`
    WITH due AS MATERIALIZED (
      SELECT member_id, batch_id, status FROM apple_clinical_batch WHERE expires_at <= ${now}
      ORDER BY expires_at, member_id, batch_id LIMIT ${HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE}
      FOR UPDATE SKIP LOCKED
    ), expired AS (
      UPDATE apple_clinical_batch b SET status = 'expired', expires_at = ${new Date(now.getTime() + 30 * DAY_MS)}
      FROM due WHERE (b.member_id, b.batch_id) = (due.member_id, due.batch_id) AND due.status = 'queued'
    )
    DELETE FROM apple_clinical_batch b USING due
    WHERE (b.member_id, b.batch_id) = (due.member_id, due.batch_id) AND due.status <> 'queued'
  `);
  const cleanup = await prisma.appleClinicalBatch.findMany({ where: { status: { not: "queued" }, stageId: { not: null } },
    select: { memberId: true, batchId: true, stageId: true }, orderBy: { expiresAt: "asc" }, take: 16 });
  if (cleanup.length) {
    const { clearOwnedAppleStage } = await import("../clinical-records/apple-batches");
    for (const row of cleanup) await clearOwnedAppleStage(row, prisma);
  }
  return count;
}

async function deleteExpiredClinicalRecordConnectIntents(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  const startedIntentCutoff = new Date(
    input.now.getTime() - CLINICAL_RECORD_STARTED_CONNECT_INTENT_RETENTION_GRACE_MS,
  );
  return await runControlArtifactRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS MATERIALIZED (
      SELECT intent."claim_hash"
      FROM "clinical_record_connect_intent" AS intent
      WHERE intent."expires_at" <= ${input.now}
        AND (
          intent."started_at" IS NULL
          OR intent."expires_at" <= ${startedIntentCutoff}
        )
      ORDER BY intent."expires_at" ASC, intent."claim_hash" ASC
      LIMIT ${HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE}
      FOR UPDATE OF intent SKIP LOCKED
    )
    DELETE FROM "clinical_record_connect_intent" AS intent
    USING doomed
    WHERE intent."claim_hash" = doomed."claim_hash"
  `);
}

export async function deleteExpiredClinicalRecordOauthSessions(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  // Keep native callback routing and replay evidence through the proof's lifetime.
  const proofCutoff = new Date(input.now.getTime() - HOSTED_DEVICE_SYNC_CALLBACK_PROOF_MAX_AGE_SECONDS * 1000);
  return await runControlArtifactRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS MATERIALIZED (
      SELECT oauth_session."state_hash"
      FROM "clinical_record_oauth_session" AS oauth_session
      WHERE oauth_session."expires_at" <= ${input.now}
        AND (oauth_session."app_return" IS NULL OR oauth_session."created_at" <= ${proofCutoff})
        AND (
          oauth_session."consumed_at" IS NULL
          OR NOT EXISTS (
            SELECT 1
            FROM "clinical_record_connect_intent" AS intent
            WHERE intent."claim_hash" = oauth_session."connect_intent_claim_hash"
              AND intent."completed_at" IS NULL
          )
        )
      ORDER BY oauth_session."expires_at" ASC, oauth_session."state_hash" ASC
      LIMIT ${HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE}
      FOR UPDATE OF oauth_session SKIP LOCKED
    )
    DELETE FROM "clinical_record_oauth_session" AS oauth_session
    USING doomed
    WHERE oauth_session."state_hash" = doomed."state_hash"
  `);
}

export async function deleteExpiredIngressLatencyTraces(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  const cutoff = new Date(
    input.now.getTime() - HOSTED_INGRESS_LATENCY_TRACE_RETENTION_MS,
  );
  return await runRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS (
      SELECT "id"
      FROM "hosted_ingress_latency_trace"
      WHERE "accepted_at" < ${cutoff}
        AND "updated_at" < ${cutoff}
      ORDER BY "accepted_at" ASC, "id" ASC
      LIMIT ${HOSTED_RETENTION_BATCH_SIZE}
    )
    DELETE FROM "hosted_ingress_latency_trace" AS trace
    USING doomed
    WHERE trace."id" = doomed."id"
  `);
}

export async function deleteExpiredTypingAlerts(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  const cutoff = new Date(input.now.getTime() - HOSTED_TYPING_ALERT_RETENTION_MS);
  // Keep unsent obligations. Sent identities outlive the seven-day trace scan,
  // so retiring them cannot recreate an alert for an old message.
  return runRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS (
      SELECT id FROM hosted_linq_alert
      WHERE kind IN ('runtime_warm_typing_slow', 'runtime_cold_typing_slow')
        AND status = 'sent' AND claimed_at < ${cutoff}
      ORDER BY claimed_at, id
      LIMIT ${HOSTED_RETENTION_BATCH_SIZE}
    )
    DELETE FROM hosted_linq_alert AS alert USING doomed
    WHERE alert.id = doomed.id
  `);
}

export async function deleteExpiredFinalReplyDeliveryAlerts(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  const cutoff = new Date(input.now.getTime() - HOSTED_TYPING_ALERT_RETENTION_MS);
  // Unsent obligations stay. The monitor's lookback is far shorter than this
  // retention, so retiring a sent identity cannot recreate its alert.
  return runRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS (
      SELECT id FROM hosted_linq_alert
      WHERE kind = 'runtime_final_reply_delivery_slow'
        AND status = 'sent' AND claimed_at < ${cutoff}
      ORDER BY claimed_at, id
      LIMIT ${HOSTED_RETENTION_BATCH_SIZE}
    )
    DELETE FROM hosted_linq_alert AS alert USING doomed
    WHERE alert.id = doomed.id
  `);
}

// The rows already carry their own expiry; nothing was enforcing it.
async function deleteExpiredAssistantRuntimeIssues(input: {
  now: Date;
  prisma: PrismaClient;
}): Promise<number> {
  return await runRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS (
      SELECT "id"
      FROM "hosted_assistant_runtime_issue"
      WHERE "expires_at" <= ${input.now}
      ORDER BY "expires_at" ASC, "id" ASC
      LIMIT ${HOSTED_RETENTION_BATCH_SIZE}
    )
    DELETE FROM "hosted_assistant_runtime_issue" AS issue
    USING doomed
    WHERE issue."id" = doomed."id"
  `);
}

// `device_sync_signal` is deliberately absent: its `webhook_hint` rows are the
// companion status read model for per-resource `lastReceivedAt`, so deleting
// old rows would report an established device as "waiting for first data".
//
// Only processed traces expire; an in-flight claim is still the duplicate gate.
async function deleteExpiredDeviceWebhookTraces(input: {
  now: Date;
  prisma: PrismaClient;
}): Promise<number> {
  const cutoff = new Date(
    input.now.getTime() - HOSTED_DEVICE_WEBHOOK_TRACE_RETENTION_MS,
  );
  return await runRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS (
      SELECT "provider", "trace_id"
      FROM "device_webhook_trace"
      WHERE "status" = 'processed'
        AND "received_at" < ${cutoff}
      ORDER BY "received_at" ASC, "provider" ASC, "trace_id" ASC
      LIMIT ${HOSTED_RETENTION_BATCH_SIZE}
    )
    DELETE FROM "device_webhook_trace" AS trace
    USING doomed
    WHERE trace."provider" = doomed."provider"
      AND trace."trace_id" = doomed."trace_id"
  `);
}

// A completed receipt only matters to its own attempt or its upload session,
// expired sessions included. Attempt and snapshot identities are random and
// never return, so outside both no later command can reuse it, and a late settle
// finds nothing and fails closed. Media admission has no owner fence, so media
// receipts stay.
export async function deleteExpiredRuntimePutDrains(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  const cutoff = new Date(input.now.getTime() - HOSTED_RUNTIME_LEDGER_RETENTION_MS);
  return await runRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS MATERIALIZED (
      SELECT drain."user_id", drain."write_id"
      FROM "hosted_runtime_put_drain" AS drain
      WHERE drain."completed_at" < ${cutoff}
        AND drain."kind" IN ('replica', 'snapshot', 'apple_clinical')
        AND NOT EXISTS (
          SELECT 1
          FROM "hosted_runtime_owner" AS owner
          WHERE owner."user_id" = drain."user_id"
            AND owner."attempt_id" = drain."attempt_id"
            AND owner."generation" = drain."generation"
        )
        AND NOT EXISTS (
          SELECT 1
          FROM "hosted_runtime_snapshot_upload" AS upload
          WHERE upload."user_id" = drain."user_id"
            AND 'snapshot:' || upload."snapshot_id" = drain."write_id"
        )
      ORDER BY drain."completed_at" ASC
      LIMIT ${HOSTED_RETENTION_BATCH_SIZE}
      FOR UPDATE OF drain SKIP LOCKED
    )
    DELETE FROM "hosted_runtime_put_drain" AS drain
    USING doomed
    WHERE drain."user_id" = doomed."user_id"
      AND drain."write_id" = doomed."write_id"
  `);
}

// The provider-event row is the durable webhook duplicate gate and must not be
// deleted. Only its optional diagnostic JSON expires.
export async function compactOldLinqProviderEventDiagnostics(input: {
  now: Date;
  prisma: PrismaClient;
}): Promise<number> {
  const cutoff = new Date(
    input.now.getTime() - HOSTED_LINQ_PROVIDER_EVENT_DIAGNOSTIC_RETENTION_MS,
  );
  return await runRetentionBatches(() => input.prisma.$executeRaw`
    WITH compactable AS MATERIALIZED (
      SELECT provider_event."event_id"
      FROM "hosted_linq_provider_event" AS provider_event
      WHERE provider_event."received_at" < ${cutoff}
        AND (
          provider_event."extraction_json" IS NOT NULL
          OR provider_event."payload_sanitized_json" IS NOT NULL
          OR provider_event."payload_shape_json" IS NOT NULL
        )
      ORDER BY provider_event."received_at" ASC, provider_event."event_id" ASC
      LIMIT ${HOSTED_RETENTION_BATCH_SIZE}
      FOR UPDATE OF provider_event SKIP LOCKED
    )
    UPDATE "hosted_linq_provider_event" AS provider_event
    SET
      "extraction_json" = NULL,
      "payload_sanitized_json" = NULL,
      "payload_shape_json" = NULL
    FROM compactable
    WHERE provider_event."event_id" = compactable."event_id"
  `);
}

type MailboxRetentionBatchResult = {
  policyNonReplies: number;
  retired: number;
  tombstonesDeleted: number;
};

async function runMailboxRetentionBatches(
  mutateBatch: () => Promise<MailboxRetentionBatchResult>,
): Promise<MailboxRetentionBatchResult> {
  const total: MailboxRetentionBatchResult = {
    policyNonReplies: 0,
    retired: 0,
    tombstonesDeleted: 0,
  };
  for (let batch = 0; batch < HOSTED_RETENTION_MAX_BATCHES; batch += 1) {
    const result = await mutateBatch();
    total.policyNonReplies += result.policyNonReplies;
    total.retired += result.retired;
    total.tombstonesDeleted += result.tombstonesDeleted;
    if (
      result.retired < HOSTED_RETENTION_BATCH_SIZE
      && result.tombstonesDeleted < HOSTED_RETENTION_BATCH_SIZE
    ) {
      break;
    }
  }

  return total;
}

// Runs one bounded batch at a time and stops as soon as a batch comes back
// short. The caller-owned ceiling bounds total work without enlarging any one
// lock-holding statement.
async function runRetentionBatches(
  mutateBatch: () => Promise<number>,
  maxBatches = HOSTED_RETENTION_MAX_BATCHES,
): Promise<number> {
  let affected = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const count = await mutateBatch();
    affected += count;
    if (count < HOSTED_RETENTION_BATCH_SIZE) {
      break;
    }
  }

  return affected;
}

async function runControlArtifactRetentionBatches(
  mutateBatch: () => Promise<number>,
): Promise<number> {
  let affected = 0;
  for (
    let batch = 0;
    batch < HOSTED_CONTROL_ARTIFACT_RETENTION_MAX_BATCHES;
    batch += 1
  ) {
    const count = await mutateBatch();
    affected += count;
    if (count < HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE) {
      break;
    }
  }

  return affected;
}

export function normalizeHostedRetentionDate(value: Date | string): Date {
  const date = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw new ContractValidationError("Hosted retention cleanup date must be valid.");
  }

  return date;
}

export async function deleteExpiredCustomConnectionAuthorizations(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  return runControlArtifactRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS MATERIALIZED (
      SELECT pending."connection_id"
      FROM "hosted_mcp_pending_authorization" AS pending
      WHERE pending."expires_at" <= ${input.now}
      ORDER BY pending."expires_at", pending."connection_id"
      LIMIT ${HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE}
      FOR UPDATE OF pending SKIP LOCKED
    )
    DELETE FROM "hosted_mcp_pending_authorization" AS pending
    USING doomed WHERE pending."connection_id" = doomed."connection_id"
  `);
}

/** A request older than 30 days can no longer be confirmed or reused. A confirmation holding its row is skipped. */
export async function deleteExpiredCustomConnectionActionRequests(input: {
  now: Date;
  prisma: Pick<PrismaClient, "$executeRaw">;
}): Promise<number> {
  const cutoff = new Date(input.now.getTime() - HOSTED_CUSTOM_CONNECTION_ACTION_RETENTION_MS);
  return runRetentionBatches(() => input.prisma.$executeRaw`
    WITH doomed AS MATERIALIZED (
      SELECT request."id"
      FROM "hosted_mcp_action_request" AS request
      WHERE request."created_at" < ${cutoff}
      ORDER BY request."created_at", request."id"
      LIMIT ${HOSTED_RETENTION_BATCH_SIZE}
      FOR UPDATE OF request SKIP LOCKED
    )
    DELETE FROM "hosted_mcp_action_request" AS request
    USING doomed WHERE request."id" = doomed."id"
  `);
}

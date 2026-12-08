vi.mock("@/src/lib/hosted-routing/linq-group-risk-ledger", () => ({ expireHostedLinqGroupRiskBatch: vi.fn(async () => ({ handles: 0, sightings: 0 })) }));
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as hostedRuntimeSignals from "@/src/lib/hosted-orchestration/signal-runtime";
import { HOSTED_CONNECTED_APP_STARTED_INTENT_OWNER_GRACE_MS } from "@/src/lib/connected-apps/connect-intent-ownership";
import {
  CLINICAL_RECORD_STARTED_CONNECT_INTENT_RETENTION_GRACE_MS,
  DEVICE_STARTED_CONNECT_INTENT_RETENTION_GRACE_MS,
  HOSTED_CALLBACK_REQUEST_NONCE_RETENTION_MAX_BATCHES,
  HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE,
  HOSTED_CONTROL_ARTIFACT_RETENTION_MAX_BATCHES,
  HOSTED_CUSTOM_CONNECTION_ACTION_RETENTION_MS,
  HOSTED_DEVICE_WEBHOOK_TRACE_RETENTION_MS,
  HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_BATCH_SIZE,
  HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_TIMEOUT_MS,
  HOSTED_INGRESS_LATENCY_TRACE_RETENTION_MS,
  HOSTED_LINQ_PROVIDER_EVENT_DIAGNOSTIC_RETENTION_MS,
  HOSTED_MAILBOX_RETENTION_MS,
  HOSTED_MAILBOX_STRUCTURAL_RETENTION_MS,
  HOSTED_RETENTION_BATCH_SIZE,
  HOSTED_RETENTION_MAX_BATCHES,
  HOSTED_RUNTIME_LEDGER_RETENTION_MS,
  deleteExpiredHostedCallbackRequestNonces,
  runHostedControlPlaneRetentionCleanup,
  runHostedRuntimeSignalRetentionCleanup,
} from "@/src/lib/hosted-retention/cleanup";

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function sqlOf(call: readonly unknown[]): string {
  return (call[0] as TemplateStringsArray).join("?");
}

function findRetentionCall(
  executeRaw: ReturnType<typeof vi.fn>,
  fragment: string,
): unknown[] {
  const call = executeRaw.mock.calls.find((candidate) =>
    sqlOf(candidate).includes(fragment)
  );
  if (!call) {
    throw new Error(`Expected retention SQL containing ${fragment}.`);
  }

  return call;
}


/** Every retention statement resolves to `0`, so each category runs one batch. */
function createRetentionPrisma(input?: {
  executeRaw?: ReturnType<typeof vi.fn>;
  queryRaw?: ReturnType<typeof vi.fn>;
}) {
  return {
    $executeRaw: input?.executeRaw ?? vi.fn().mockResolvedValue(0),
    $queryRaw: input?.queryRaw ?? vi.fn().mockResolvedValue([]),
    appleClinicalBatch: { findMany: vi.fn().mockResolvedValue([]) },
    hostedComputerRun: {
      findMany: vi.fn().mockResolvedValue([]),
    },
  };
}

describe("hosted retention cleanup", () => {
  it("uses the retention-only runtime signal for due inactive workspaces", async () => {
    const now = new Date("2026-04-25T12:00:00.000Z");
    const signalRetentionRecheck = vi.spyOn(
      hostedRuntimeSignals,
      "signalHostedRetentionRuntimeRecheck",
    ).mockResolvedValue({
      signalAccepted: true,
      workflowId: "hosted-user-runtime:member_inactive",
    });
    const queryRaw = vi.fn()
      .mockResolvedValueOnce([{ userId: "member_inactive" }]);
    const prisma = createRetentionPrisma({ queryRaw });

    await expect(runHostedRuntimeSignalRetentionCleanup({
      now,
      prisma: prisma as never,
    })).resolves.toMatchObject({
      inboxMediaRetentionRuntimeSignalFailures: 0,
      inboxMediaRetentionRuntimeSignalsSent: 1,
    });
    expect(signalRetentionRecheck).toHaveBeenCalledWith({
      abortSignal: expect.anything(),
      userId: "member_inactive",
    });
  });

  it("prunes every ordinary control-plane retention table serially", async () => {
    const now = new Date("2026-04-25T12:00:00.000Z");
    const countsByStatement = new Map<string, number>([
      ['DELETE FROM "hosted_connected_app_connect_intent"', 1],
      ['DELETE FROM "hosted_email_public_bootstrap_attempt"', 2],
      ['DELETE FROM "hosted_sensitive_action_challenge"', 2],
      ['DELETE FROM "hosted_auth_record"', 1],
      ['DELETE FROM "device_connect_intent"', 3],
      ['DELETE FROM "device_oauth_session"', 4],
      ['DELETE FROM "clinical_record_connect_intent"', 5],
      ['DELETE FROM "clinical_record_oauth_session"', 6],
      ['DELETE FROM "hosted_ingress_latency_trace"', 1],
      ['DELETE FROM "hosted_assistant_runtime_issue"', 2],
      ['DELETE FROM "hosted_group_current_sender_clarification"', 3],
      ['DELETE FROM "hosted_group_participant_observation"', 4],
      ['DELETE FROM "device_webhook_trace"', 4],
      ['DELETE FROM "hosted_runtime_put_drain"', 6],
      ['DELETE FROM "hosted_mcp_action_request"', 7],
      ['UPDATE "hosted_linq_provider_event"', 5],
      ['UPDATE "hosted_member"', 3],
      ['UPDATE "hosted_operator_task"', 2],
    ]);
    const executeRaw = vi.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      if (sql.includes('FROM "hosted_web_session"')) {
        return sql.includes('"expires_at" <') ? 4 : 5;
      }
      return [...countsByStatement]
        .find(([fragment]) => sql.includes(fragment))?.[1] ?? 0;
    });
    const queryRaw = vi.fn().mockResolvedValueOnce([{
      policyNonReplies: 0n,
      retired: 7n,
      tombstonesDeleted: 3n,
    }]);
    const prisma = createRetentionPrisma({
      executeRaw,
      queryRaw,
    });

    await expect(runHostedControlPlaneRetentionCleanup({
      now,
      prisma: prisma as never,
    })).resolves.toEqual({
      compactedLinqProviderEventDiagnostics: 5,
      expiredLinqGroupRisk: { handles: 0, sightings: 0 },
      expiredAssistantRuntimeIssuesDeleted: 2,
      expiredAuthRecordsDeleted: 2,
      expiredAppleClinicalBatches: 0,
      expiredClinicalRecordConnectIntentsDeleted: 5,
      expiredClinicalRecordOauthSessionsDeleted: 6,
      expiredConnectedAppConnectIntentsDeleted: 1,
      expiredConversationPolicyNonRepliesRecorded: 0,
      expiredDeviceConnectIntentsDeleted: 3,
      expiredDeviceOauthSessionsDeleted: 4,
      expiredCustomConnectionAuthorizationsDeleted: 0,
      expiredCustomConnectionActionRequestsDeleted: 7,
      expiredDeviceWebhookTracesDeleted: 4,
      expiredEmailPublicBootstrapAttemptsDeleted: 2,
      expiredGroupParticipantObservationsDeleted: 4,
      expiredGroupCurrentSenderClarificationsDeleted: 3,
      expiredIngressLatencyTracesDeleted: 1,
      expiredTypingAlertsDeleted: 0,
      expiredFinalReplyDeliveryAlertsDeleted: 0,
      expiredMailboxContentRetired: 7,
      expiredMailboxTombstonesDeleted: 3,
      expiredOperatorTaskResultsRetired: 2,
      expiredRuntimePutDrainsDeleted: 6,
      expiredSensitiveActionChallengesDeleted: 2,
      expiredSignupNotificationContextsRetired: 3,
    });

    const signupContextRetentionCall = findRetentionCall(
      executeRaw,
      'UPDATE "hosted_member" AS member',
    );
    const signupContextRetentionSql = sqlOf(signupContextRetentionCall);
    expect(signupContextRetentionSql).toContain(
      '"signup_notification_context_expires_at" ASC NULLS FIRST',
    );
    expect(signupContextRetentionSql).toContain(
      '"signup_notification_context_expires_at" IS NULL',
    );
    expect(signupContextRetentionSql).toContain(
      "FOR UPDATE OF member SKIP LOCKED",
    );
    expect(signupContextRetentionSql).toContain(
      '"signup_notification_context_encrypted" = NULL',
    );
    expect(signupContextRetentionCall.slice(1)).toEqual([
      now,
      HOSTED_RETENTION_BATCH_SIZE,
    ]);

    const mailboxDeleteSql = String(queryRaw.mock.calls[0]?.[0].join("?"));
    expect(mailboxDeleteSql).toContain('UPDATE "hosted_mailbox_item"');
    expect(mailboxDeleteSql).toContain('DELETE FROM "hosted_mailbox_payload"');
    expect(mailboxDeleteSql).toContain('"content_retired_at"');
    expect(mailboxDeleteSql).toContain("'policy_non_reply.content_expired'");
    expect(mailboxDeleteSql).toContain("legacy_consumed_preferences");
    expect(mailboxDeleteSql).toContain(
      "eligible.\"lane_seq\" <= COALESCE(counter.\"consumed_seq\", 0)",
    );
    expect(mailboxDeleteSql).toContain(
      "DELETE FROM \"hosted_mailbox_item\" AS item",
    );
    expect(mailboxDeleteSql).toContain('UPDATE "hosted_mailbox_lane_counter"');
    expect(mailboxDeleteSql).toContain('"consumed_seq" = GREATEST');
    expect(mailboxDeleteSql).toContain("LEFT JOIN LATERAL");
    expect(mailboxDeleteSql).toContain(
      'blocker."lane_seq" > counter."consumed_seq"',
    );
    expect(mailboxDeleteSql).toContain('ORDER BY blocker."lane_seq" ASC');
    expect(mailboxDeleteSql).toContain("LIMIT 1");
    expect(mailboxDeleteSql).not.toContain('MIN(blocker."lane_seq")');
    expect(mailboxDeleteSql.match(/FOR UPDATE SKIP LOCKED/g)).toHaveLength(2);
    expect(queryRaw.mock.calls[0]?.slice(1)).toEqual([
      now,
      "assistant_ask.current_sender_pending",
      new Date(now.getTime() - HOSTED_MAILBOX_RETENTION_MS),
      HOSTED_RETENTION_BATCH_SIZE,
      now,
      now,
      now,
      now,
      new Date(now.getTime() - HOSTED_MAILBOX_STRUCTURAL_RETENTION_MS),
      // A wearable no-data check-in keeps its retired row: its dedupe key is the episode's only record.
      "assistant.notification.requested",
      "assistant.notification.requested:device-delivery-stalled:v1:",
      HOSTED_RETENTION_BATCH_SIZE,
    ]);

    // One statement per category: every short batch stops that category's loop.
    expect(executeRaw).toHaveBeenCalledTimes(23);
    expect(findRetentionCall(executeRaw, 'DELETE FROM "hosted_runtime_put_drain"').slice(1))
      .toEqual([new Date(now.getTime() - HOSTED_RUNTIME_LEDGER_RETENTION_MS), HOSTED_RETENTION_BATCH_SIZE]);
    expect(executeRaw.mock.calls.some(call => sqlOf(call).includes('DELETE FROM "hosted_runtime_orphan"'))).toBe(false);

    const finalReplyAlertCall = findRetentionCall(
      executeRaw,
      "kind = 'runtime_final_reply_delivery_slow'",
    );
    expect(sqlOf(finalReplyAlertCall)).toContain("status = 'sent'");

    const groupParticipantObservationCall = findRetentionCall(
      executeRaw,
      'DELETE FROM "hosted_group_participant_observation"',
    );
    expect(sqlOf(groupParticipantObservationCall)).toContain(
      'ORDER BY "expires_at" ASC, "contact_lookup_key" ASC',
    );
    expect(sqlOf(groupParticipantObservationCall)).toContain(
      "FOR UPDATE SKIP LOCKED",
    );
    expect(groupParticipantObservationCall.slice(1)).toEqual([
      now,
      HOSTED_RETENTION_BATCH_SIZE,
    ]);

    const deviceOauthCall = findRetentionCall(
      executeRaw,
      'DELETE FROM "device_oauth_session"',
    );
    expect(sqlOf(deviceOauthCall)).toContain(
      'oauth_session."consumed_at" IS NULL',
    );

    const latencyTraceCall = findRetentionCall(
      executeRaw,
      'DELETE FROM "hosted_ingress_latency_trace"',
    );
    expect(sqlOf(latencyTraceCall)).toContain('"accepted_at" <');
    expect(sqlOf(latencyTraceCall)).toContain('"updated_at" <');
    expect(latencyTraceCall.slice(1)).toEqual([
      new Date(now.getTime() - HOSTED_INGRESS_LATENCY_TRACE_RETENTION_MS),
      new Date(now.getTime() - HOSTED_INGRESS_LATENCY_TRACE_RETENTION_MS),
      HOSTED_RETENTION_BATCH_SIZE,
    ]);
    expect(
      findRetentionCall(executeRaw, 'DELETE FROM "hosted_assistant_runtime_issue"').slice(1),
    ).toEqual([now, HOSTED_RETENTION_BATCH_SIZE]);
    // `device_sync_signal` rows are the companion status read model, not
    // diagnostics, so retention must never touch them.
    expect(
      executeRaw.mock.calls.some((call) =>
        sqlOf(call).includes('device_sync_signal')
      ),
    ).toBe(false);

    // Action requests go after 30 days, skipping one a confirmation is holding.
    const actionRequestCall = findRetentionCall(executeRaw, 'DELETE FROM "hosted_mcp_action_request"');
    expect(sqlOf(actionRequestCall)).toContain('request."created_at" < ?');
    expect(sqlOf(actionRequestCall)).toContain("FOR UPDATE OF request SKIP LOCKED");
    expect(actionRequestCall.slice(1)).toEqual([
      new Date(now.getTime() - HOSTED_CUSTOM_CONNECTION_ACTION_RETENTION_MS),
      HOSTED_RETENTION_BATCH_SIZE,
    ]);

    // Only processed traces expire; an in-flight claim is still the duplicate gate.
    const webhookTraceCall = findRetentionCall(executeRaw, 'DELETE FROM "device_webhook_trace"');
    expect(sqlOf(webhookTraceCall)).toContain(`"status" = 'processed'`);
    expect(webhookTraceCall.slice(1)).toEqual([
      new Date(now.getTime() - HOSTED_DEVICE_WEBHOOK_TRACE_RETENTION_MS),
      HOSTED_RETENTION_BATCH_SIZE,
    ]);

    // Linq provider events are the durable webhook duplicate gate: their bulky
    // diagnostics are nulled, but the row itself must survive.
    const linqCall = findRetentionCall(executeRaw, 'UPDATE "hosted_linq_provider_event"');
    expect(sqlOf(linqCall)).toContain('"extraction_json" = NULL');
    expect(sqlOf(linqCall)).toContain('"payload_sanitized_json" = NULL');
    expect(sqlOf(linqCall)).toContain('"payload_shape_json" = NULL');
    expect(sqlOf(linqCall)).toContain("FOR UPDATE OF provider_event SKIP LOCKED");
    expect(linqCall.slice(1)).toEqual([
      new Date(now.getTime() - HOSTED_LINQ_PROVIDER_EVENT_DIAGNOSTIC_RETENTION_MS),
      HOSTED_RETENTION_BATCH_SIZE,
    ]);
    expect(
      executeRaw.mock.calls.some((call) =>
        sqlOf(call).includes('DELETE FROM "hosted_linq_provider_event"')
      ),
    ).toBe(false);

    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("keeps started connect intents through one bounded provider-continuation grace", async () => {
    const now = new Date("2026-04-25T12:00:00.000Z");
    const executeRaw = vi.fn().mockResolvedValue(0);
    const prisma = createRetentionPrisma({ executeRaw });

    await runHostedControlPlaneRetentionCleanup({
      now,
      prisma: prisma as never,
    });

    for (const fragment of [
      'DELETE FROM "hosted_connected_app_connect_intent"',
      'DELETE FROM "device_connect_intent"',
      'DELETE FROM "clinical_record_connect_intent"',
    ]) {
      const graceMs = fragment === 'DELETE FROM "hosted_connected_app_connect_intent"'
        ? HOSTED_CONNECTED_APP_STARTED_INTENT_OWNER_GRACE_MS
        : fragment === 'DELETE FROM "device_connect_intent"'
          ? DEVICE_STARTED_CONNECT_INTENT_RETENTION_GRACE_MS
          : CLINICAL_RECORD_STARTED_CONNECT_INTENT_RETENTION_GRACE_MS;
      const cutoff = new Date(now.getTime() - graceMs);
      const call = findRetentionCall(executeRaw, fragment);
      const sql = sqlOf(call);
      expect(sql).toContain('intent."expires_at" <= ?');
      if (fragment === 'DELETE FROM "hosted_connected_app_connect_intent"') {
        expect(sql).toContain('intent."completed_at" IS NOT NULL');
      }
      expect(sql).toContain('intent."started_at" IS NULL');
      expect(sql).toContain('OR intent."expires_at" <= ?');
      expect(call.slice(1)).toEqual([
        now,
        cutoff,
        HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE,
      ]);
    }

    const emailBootstrapCall = findRetentionCall(
      executeRaw,
      'DELETE FROM "hosted_email_public_bootstrap_attempt"',
    );
    expect(sqlOf(emailBootstrapCall)).toContain('attempt."expires_at" <= ?');
    expect(emailBootstrapCall.slice(1)).toEqual([
      now,
      HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE,
    ]);

    const clinicalOauthCall = findRetentionCall(
      executeRaw,
      'DELETE FROM "clinical_record_oauth_session"',
    );
    const clinicalOauthSql = sqlOf(clinicalOauthCall);
    expect(clinicalOauthSql).toContain('oauth_session."consumed_at" IS NULL');
    expect(clinicalOauthSql).toContain('OR NOT EXISTS');
    expect(clinicalOauthSql).toContain(
      'intent."claim_hash" = oauth_session."connect_intent_claim_hash"',
    );
    expect(clinicalOauthSql).toContain('intent."completed_at" IS NULL');
  });

  it("records an explicit policy non-reply instead of silently dropping accepted work", async () => {
    const now = new Date("2026-04-25T12:00:00.000Z");
    const queryRaw = vi.fn()
      .mockResolvedValueOnce([{
        policyNonReplies: 1n,
        retired: 3n,
        tombstonesDeleted: 0n,
      }])
      .mockResolvedValueOnce([]);
    const prisma = createRetentionPrisma({ queryRaw });
    await expect(runHostedControlPlaneRetentionCleanup({
      now,
      prisma: prisma as never,
    })).resolves.toMatchObject({
      expiredConversationPolicyNonRepliesRecorded: 1,
      expiredMailboxContentRetired: 3,
    });
    const sql = String(queryRaw.mock.calls[0]?.[0].join("?"));
    expect(sql).toContain('"payload_inline_ciphertext" = NULL');
    expect(sql).toContain('"payload_ref" = NULL');
    expect(sql).toContain('"consumed_at" = CASE');
    expect(sql).toContain('FROM "hosted_member" AS member');
    expect(sql).toContain('member."assistant_tone_causal_seq"');
    expect(sql).toContain('member."assistant_unhinged_causal_seq"');
  });

  it("bounds mailbox retirement and structural pruning to the per-run ceiling", async () => {
    let mailboxBatches = 0;
    const queryRaw = vi.fn(async (strings: TemplateStringsArray) => {
      if (!strings.join("?").includes('UPDATE "hosted_mailbox_item"')) {
        return [];
      }
      mailboxBatches += 1;
      return [{
        policyNonReplies: 1n,
        retired: BigInt(HOSTED_RETENTION_BATCH_SIZE),
        tombstonesDeleted: BigInt(HOSTED_RETENTION_BATCH_SIZE),
      }];
    });
    const prisma = createRetentionPrisma({ queryRaw });

    await expect(runHostedControlPlaneRetentionCleanup({
      now: "2026-04-25T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      expiredConversationPolicyNonRepliesRecorded: HOSTED_RETENTION_MAX_BATCHES,
      expiredMailboxContentRetired:
        HOSTED_RETENTION_BATCH_SIZE * HOSTED_RETENTION_MAX_BATCHES,
      expiredMailboxTombstonesDeleted:
        HOSTED_RETENTION_BATCH_SIZE * HOSTED_RETENTION_MAX_BATCHES,
    });
    expect(mailboxBatches).toBe(HOSTED_RETENTION_MAX_BATCHES);
    for (const call of queryRaw.mock.calls.slice(0, mailboxBatches)) {
      expect(sqlOf(call).match(/LIMIT \?/g)).toHaveLength(2);
      const values: readonly unknown[] = call.slice(1);
      expect(values.filter((value) =>
        value === HOSTED_RETENTION_BATCH_SIZE
      )).toHaveLength(2);
    }
  });

  it("gives callback nonces a catch-up ceiling without widening other categories", async () => {
    // A backlog that keeps returning full batches must not turn one hourly run
    // into an unbounded delete loop.
    let nonceBatches = 0;
    let traceBatches = 0;
    const executeRaw = vi.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      if (sql.includes('DELETE FROM "hosted_web_internal_request_nonce"')) {
        nonceBatches += 1;
        return HOSTED_RETENTION_BATCH_SIZE;
      }
      if (sql.includes('DELETE FROM "hosted_ingress_latency_trace"')) {
        traceBatches += 1;
        return HOSTED_RETENTION_BATCH_SIZE;
      }
      return 0;
    });
    const prisma = createRetentionPrisma({ executeRaw });

    await expect(deleteExpiredHostedCallbackRequestNonces({
      prisma: prisma as never,
    })).resolves.toBe(
      HOSTED_RETENTION_BATCH_SIZE
      * HOSTED_CALLBACK_REQUEST_NONCE_RETENTION_MAX_BATCHES,
    );
    await expect(runHostedControlPlaneRetentionCleanup({
      now: "2026-04-25T12:00:00.000Z",
      prisma: prisma as never,
    })).resolves.toMatchObject({
      expiredIngressLatencyTracesDeleted:
        HOSTED_RETENTION_BATCH_SIZE * HOSTED_RETENTION_MAX_BATCHES,
    });
    expect(nonceBatches).toBe(
      HOSTED_CALLBACK_REQUEST_NONCE_RETENTION_MAX_BATCHES,
    );
    expect(traceBatches).toBe(HOSTED_RETENTION_MAX_BATCHES);

    const callbackNonceCall = findRetentionCall(
      executeRaw,
      'DELETE FROM "hosted_web_internal_request_nonce"',
    );
    const callbackNonceSql = sqlOf(callbackNonceCall);
    expect(callbackNonceSql).toContain("WITH database_clock AS MATERIALIZED");
    expect(callbackNonceSql).toContain("doomed AS MATERIALIZED");
    expect(callbackNonceSql).toContain("date_trunc(");
    expect(callbackNonceSql).toContain("'milliseconds'");
    expect(callbackNonceSql).toContain(
      "clock_timestamp() AT TIME ZONE 'UTC'",
    );
    expect(callbackNonceSql).toContain(
      'WHERE request_nonce."expires_at" < database_clock."now"',
    );
    expect(callbackNonceSql).toContain('request_nonce."expires_at" ASC');
    expect(callbackNonceSql).toContain('request_nonce."nonce_hash" ASC');
    expect(callbackNonceSql).toContain("LIMIT ?");
    expect(callbackNonceSql).toContain(
      "FOR UPDATE OF request_nonce SKIP LOCKED",
    );
    expect(callbackNonceSql).toContain(
      'WHERE request_nonce."nonce_hash" = doomed."nonce_hash"',
    );
    expect(callbackNonceCall.slice(1)).toEqual([HOSTED_RETENTION_BATCH_SIZE]);
  });

  it("caps aggregate short-lived control-artifact work across all ten categories", async () => {
    const controlFragments = [
      'DELETE FROM "hosted_auth_record"',
      'DELETE FROM "hosted_connected_app_connect_intent"',
      'DELETE FROM "hosted_email_public_bootstrap_attempt"',
      'DELETE FROM "hosted_sensitive_action_challenge"',
      'DELETE FROM "device_connect_intent"',
      'DELETE FROM "device_oauth_session"',
      'DELETE FROM "clinical_record_connect_intent"',
      'DELETE FROM "clinical_record_oauth_session"',
      'UPDATE "hosted_operator_task"',
    ] as const;
    const executeRaw = vi.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      return controlFragments.some((fragment) => sql.includes(fragment))
        ? HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE
        : 0;
    });
    const prisma = createRetentionPrisma({ executeRaw });

    const result = await runHostedControlPlaneRetentionCleanup({
      now: "2026-04-25T12:00:00.000Z",
      prisma: prisma as never,
    });
    const perOwnerCeiling =
      HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE
      * HOSTED_CONTROL_ARTIFACT_RETENTION_MAX_BATCHES;
    expect({
      clinicalConnect: result.expiredClinicalRecordConnectIntentsDeleted,
      clinicalOauth: result.expiredClinicalRecordOauthSessionsDeleted,
      connectedApp: result.expiredConnectedAppConnectIntentsDeleted,
      emailBootstrap: result.expiredEmailPublicBootstrapAttemptsDeleted,
      deviceConnect: result.expiredDeviceConnectIntentsDeleted,
      deviceOauth: result.expiredDeviceOauthSessionsDeleted,
      sensitiveAction: result.expiredSensitiveActionChallengesDeleted,
      operatorResults: result.expiredOperatorTaskResultsRetired,
      authRecords: result.expiredAuthRecordsDeleted,
    }).toEqual({
      clinicalConnect: perOwnerCeiling,
      clinicalOauth: perOwnerCeiling,
      connectedApp: perOwnerCeiling,
      emailBootstrap: perOwnerCeiling,
      deviceConnect: perOwnerCeiling,
      deviceOauth: perOwnerCeiling,
      sensitiveAction: perOwnerCeiling,
      operatorResults: perOwnerCeiling,
      authRecords: perOwnerCeiling * 2,
    });
    const controlCalls = executeRaw.mock.calls.filter((call) =>
      controlFragments.some((fragment) => sqlOf(call).includes(fragment))
    );
    expect(controlCalls).toHaveLength(
      (controlFragments.length + 1)
      * HOSTED_CONTROL_ARTIFACT_RETENTION_MAX_BATCHES,
    );
    expect(
      controlCalls.length * HOSTED_CONTROL_ARTIFACT_RETENTION_BATCH_SIZE,
    ).toBe(5_000);
  });

  it("runs retention categories one at a time", async () => {
    // Serial database use is the protection this job owes the primary pool.
    // Immediately-resolving mocks would keep passing after a parallel fan-out
    // regression, so hold the first statement open and prove nothing else runs.
    let releaseFirstStatement: () => void = () => undefined;
    const firstStatementHeld = new Promise<void>((resolve) => {
      releaseFirstStatement = resolve;
    });
    let startedStatements = 0;
    const executeRaw = vi.fn(async () => {
      startedStatements += 1;
      if (startedStatements === 1) {
        await firstStatementHeld;
      }
      return 0;
    });
    const prisma = createRetentionPrisma({ executeRaw });

    const cleanup = runHostedControlPlaneRetentionCleanup({
      now: "2026-04-25T12:00:00.000Z",
      prisma: prisma as never,
    });
    for (let tick = 0; tick < 50; tick += 1) {
      await Promise.resolve();
    }

    expect(startedStatements).toBe(1);
    releaseFirstStatement();
    await cleanup;
    expect(startedStatements).toBeGreaterThan(1);
  });

  it("times out a stuck media-retention signal", async () => {
    vi.useFakeTimers();
    try {
      const now = new Date("2026-04-25T12:00:00.000Z");
      const queryRaw = vi.fn()
        .mockResolvedValueOnce([{ userId: "member_due_stuck" }]);
      const observedAbortSignals: AbortSignal[] = [];
      const signalRuntimeRecheck = vi.fn((input: {
        abortSignal?: AbortSignal;
        userId: string;
      }) => {
        if (input.abortSignal) {
          observedAbortSignals.push(input.abortSignal);
        }
        return new Promise(() => undefined);
      });
      const prisma = createRetentionPrisma({ queryRaw });

      const cleanup = runHostedRuntimeSignalRetentionCleanup({
        now,
        prisma: prisma as never,
        signalRuntimeRecheck,
      });

      for (let index = 0; index < 200 && queryRaw.mock.calls.length < 1; index += 1) {
        await Promise.resolve();
      }
      expect(queryRaw).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_TIMEOUT_MS);
      await expect(cleanup).resolves.toEqual({
        inboxMediaRetentionRuntimeSignalFailures: 1,
        inboxMediaRetentionRuntimeSignalsSent: 0,
      });
      expect(signalRuntimeRecheck).toHaveBeenCalledWith({
        abortSignal: expect.anything(),
        userId: "member_due_stuck",
      });
      expect(observedAbortSignals[0]?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  }, HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_TIMEOUT_MS + 1_000);

  it("starts one five-signal wave and contains synchronous adapter faults", async () => {
    const now = new Date("2026-04-25T12:00:00.000Z");
    const workspaces = Array.from(
      { length: HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_BATCH_SIZE },
      (_, index) => ({ userId: `member_due_${index + 1}` }),
    );
    const queryRaw = vi.fn().mockResolvedValueOnce(workspaces);
    let releaseSignals: () => void = () => undefined;
    const signalGate = new Promise<void>((resolve) => {
      releaseSignals = resolve;
    });
    const signalRuntimeRecheck = vi.fn((input: {
      abortSignal?: AbortSignal;
      userId: string;
    }) => {
      if (input.userId === workspaces[0]!.userId) {
        throw new Error("synchronous runtime adapter failure");
      }
      return signalGate;
    });
    const prisma = createRetentionPrisma({ queryRaw });

    const cleanup = runHostedRuntimeSignalRetentionCleanup({
      now,
      prisma: prisma as never,
      signalRuntimeRecheck,
    });

    for (
      let tick = 0;
      tick < 200
      && signalRuntimeRecheck.mock.calls.length
        < HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_BATCH_SIZE;
      tick += 1
    ) {
      await Promise.resolve();
    }
    expect(signalRuntimeRecheck).toHaveBeenCalledTimes(
      HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_BATCH_SIZE,
    );
    expect(
      signalRuntimeRecheck.mock.calls.map(([input]) => input.userId),
    ).toEqual(workspaces.map((workspace) => workspace.userId));

    releaseSignals();
    await expect(cleanup).resolves.toMatchObject({
      inboxMediaRetentionRuntimeSignalFailures: 1,
      inboxMediaRetentionRuntimeSignalsSent:
        HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_BATCH_SIZE - 1,
    });
  });

  it("rotates failed media-retention signal attempts past the oldest batch", async () => {
    const now = new Date("2026-04-25T12:00:00.000Z");
    const nextHour = new Date("2026-04-25T13:00:00.000Z");
    const workspaces = Array.from(
      { length: HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_BATCH_SIZE + 1 },
      (_, index) => ({
        attemptedAt: null as Date | null,
        userId: `member_due_${String(index + 1).padStart(2, "0")}`,
        wakeAt: now,
      }),
    );
    const queryRaw = vi.fn(async (
      sql: TemplateStringsArray,
      dueAt: Date,
      _eligibleMember: unknown,
      limit: number,
      attemptedAt: Date,
    ) => {
      void sql;
      const selected = workspaces
        .filter((workspace) => workspace.wakeAt <= dueAt)
        .sort((left, right) => {
          const leftAttemptedAt = left.attemptedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
          const rightAttemptedAt = right.attemptedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
          if (leftAttemptedAt !== rightAttemptedAt) {
            return leftAttemptedAt - rightAttemptedAt;
          }
          if (left.wakeAt.getTime() !== right.wakeAt.getTime()) {
            return left.wakeAt.getTime() - right.wakeAt.getTime();
          }
          return left.userId.localeCompare(right.userId);
        })
        .slice(0, limit);
      for (const workspace of selected) {
        workspace.attemptedAt = attemptedAt;
      }
      return selected.map((workspace) => ({ userId: workspace.userId }));
    });
    const signalRuntimeRecheck = vi.fn(async (input: { userId: string }) => {
      void input.userId;
      throw new Error("runtime unavailable");
    });
    const prisma = createRetentionPrisma({ queryRaw });

    await expect(runHostedRuntimeSignalRetentionCleanup({
      now,
      prisma: prisma as never,
      signalRuntimeRecheck,
    })).resolves.toMatchObject({
      inboxMediaRetentionRuntimeSignalFailures: HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_BATCH_SIZE,
      inboxMediaRetentionRuntimeSignalsSent: 0,
    });
    await expect(runHostedRuntimeSignalRetentionCleanup({
      now: nextHour,
      prisma: prisma as never,
      signalRuntimeRecheck,
    })).resolves.toMatchObject({
      inboxMediaRetentionRuntimeSignalFailures: HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_BATCH_SIZE,
      inboxMediaRetentionRuntimeSignalsSent: 0,
    });

    const firstRunUserIds = signalRuntimeRecheck.mock.calls
      .slice(0, HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_BATCH_SIZE)
      .map(([input]) => input.userId);
    const secondRunUserIds = signalRuntimeRecheck.mock.calls
      .slice(HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_BATCH_SIZE)
      .map(([input]) => input.userId);
    const deferredUserId =
      `member_due_${String(HOSTED_INBOX_MEDIA_RETENTION_SIGNAL_BATCH_SIZE + 1)
        .padStart(2, "0")}`;
    expect(firstRunUserIds).not.toContain(deferredUserId);
    expect(secondRunUserIds).toContain(deferredUserId);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });
});

import "server-only";

import {
  addDaysToIsoDate,
  projectMemoryDemographicsPatch,
  toLocalDayKey,
  type CheckInInstrument,
  type CompanionMealDay,
  type CompanionMealsProjection,
  type MemoryDemographicsPatch,
  type MemoryDemographicsProjection,
} from "@murphai/contracts";
import { isNonNegativeDecimalSeq } from "@murphai/contracts/browser-vault";
import { isManualMetricSource, resolveMetricDefinition } from "@murphai/health-metrics";
import { HOSTED_VAULT_SHARE_DAILY_METRIC_PROJECTION_SPECS } from "@murphai/hosted-execution/vault-share";
import { parseHostedExecutionWake } from "@murphai/hosted-execution/parsers";

import {
  decodeHostedMailboxStoredPayloads,
  HOSTED_MAILBOX_RETENTION_MS,
} from "../hosted-mailbox/store";
import { isHostedOnboardingError } from "../hosted-onboarding/errors";
import { getPrisma } from "../prisma";
import type { AcceptedAnswer } from "../health-you/checkins";

export interface PendingMemberActionWatermark {
  /** Canonical system-lane watermark stamped on the replica (`laneSeq > memberActionsThrough`). */
  memberActionsThrough?: string;
  /** Published replica timestamp; fallback cutoff for pre-watermark replicas. */
  replicaGeneratedAt: string;
  /** Optional earlier view-cache timestamp to detect settled actions missing from a stale cache. */
  since?: string;
  /** Action IDs already reflected in a cached view that SQL can skip directly. */
  excludeActionIds?: readonly string[];
}

export interface PendingDemographicsAction {
  id: string;
  laneSeq: string;
  requestedAt: string;
  applied: boolean;
  patch: MemoryDemographicsPatch;
}

export interface PendingMeasurementAction {
  id: string;
  laneSeq: string;
  requestedAt: string;
  metric: "estimated-vo2-max" | "body-height" | "body-weight";
  value: number;
}

export interface PendingFoodWeekAction {
  id: string;
  laneSeq: string;
  requestedAt: string;
  response: Extract<CheckInInstrument, { instrument: "food-week" }>;
}

export interface PendingCombineAction {
  id: string;
  laneSeq: string;
  requestedAt: string;
  response: Extract<CheckInInstrument, { instrument: "combine" }>;
}

export interface PendingMemberActions {
  /** Highest laneSeq across pending actions in this snapshot ("0" when empty). */
  readonly maxPendingSeq: string;
  readonly quizAnswers: readonly AcceptedAnswer[];
  readonly demographics: readonly PendingDemographicsAction[];
  readonly measurements: readonly PendingMeasurementAction[];
  readonly deletedMealIds: readonly string[];
  readonly foodWeeks: readonly PendingFoodWeekAction[];
  readonly combines: readonly PendingCombineAction[];
  readonly hasSettledDemographics: boolean;
}

export const EMPTY_PENDING_MEMBER_ACTIONS: PendingMemberActions = Object.freeze({
  maxPendingSeq: "0",
  quizAnswers: Object.freeze([]),
  demographics: Object.freeze([]),
  measurements: Object.freeze([]),
  deletedMealIds: Object.freeze([]),
  foodWeeks: Object.freeze([]),
  combines: Object.freeze([]),
  hasSettledDemographics: false,
});

type ReceiptRow = {
  requestId: string;
  hasOutcome: boolean;
  outcomeCreatedAt?: Date | null;
  mailboxItemId: string;
  laneSeq: bigint;
  dedupeKey: string;
  kind: string;
  occurredAt: Date;
  payloadInlineCiphertext: string;
  payloadSchema: string;
};

type DecodedAction =
  | { kind: "outcome"; requestId: string; actionId: string }
  | { kind: "quiz"; row: ReceiptRow; choice: AcceptedAnswer }
  | { kind: "demographics"; row: ReceiptRow; actionId: string; requestedAt: string; patch: MemoryDemographicsPatch }
  | { kind: "measurement"; row: ReceiptRow; actionId: string; requestedAt: string; metric: PendingMeasurementAction["metric"]; value: number }
  | { kind: "meal-delete"; row: ReceiptRow; actionId: string; mealId: string }
  | { kind: "food-week"; row: ReceiptRow; actionId: string; requestedAt: string; response: PendingFoodWeekAction["response"] }
  | { kind: "combine"; row: ReceiptRow; actionId: string; requestedAt: string; response: PendingCombineAction["response"] };

const MAX_PENDING_REQUESTS = 128;
const MAX_INLINE_ACTION_BYTES = 8192;
const MEAL_NUTRIENTS = ["calories", "proteinGrams", "carbsGrams", "fatGrams"] as const;
const VO2_MAX_SPEC = HOSTED_VAULT_SHARE_DAILY_METRIC_PROJECTION_SPECS.find(
  (spec) => spec.metricKey === "estimated-vo2-max",
)!;

function parseNonNegativeSeq(value: string | undefined): bigint | null {
  return isNonNegativeDecimalSeq(value) ? BigInt(value) : null;
}

function decodeReceiptRow(memberId: string, row: ReceiptRow, payload: unknown): DecodedAction | null {
  if (!payload) return null;
  const wake = parseHostedExecutionWake(payload);
  if (wake.userId !== memberId || wake.eventId !== row.dedupeKey || wake.kind !== row.kind) return null;
  if (wake.kind === "member.action.completed") {
    return wake.outcome.status !== "rejected"
      ? { kind: "outcome", requestId: row.requestId, actionId: wake.outcome.actionId }
      : null;
  }
  if (wake.kind !== "member.action.requested") return null;
  const { action, actionId, requestedAt } = wake.request;
  if (wake.eventId !== `member.action.requested:${actionId}`) return null;
  return classifyMemberAction(row, actionId, requestedAt, action);
}

function classifyMemberAction(
  row: ReceiptRow,
  actionId: string,
  requestedAt: string,
  action: Extract<ReturnType<typeof parseHostedExecutionWake>, { kind: "member.action.requested" }>["request"]["action"],
): DecodedAction | null {
  switch (action.kind) {
    case "demographics.set":
      return { kind: "demographics", row, actionId, requestedAt, patch: action.patch };
    case "measurement.add":
      return { kind: "measurement", row, actionId, requestedAt, metric: action.metric, value: action.value };
    case "meal.delete":
      return { kind: "meal-delete", row, actionId, mealId: action.mealId };
    case "assessment.respond":
      if (action.response.instrument === "you-answer") {
        return { kind: "quiz", row, choice: { id: actionId, requestedAt, answer: action.response.answer } };
      }
      if (action.response.instrument === "food-week") {
        return { kind: "food-week", row, actionId, requestedAt, response: action.response };
      }
      if (action.response.instrument === "combine") {
        return { kind: "combine", row, actionId, requestedAt, response: action.response };
      }
      return null;
    default:
      return null;
  }
}

function isSettledBeforeReplica(
  row: ReceiptRow,
  throughSeq: bigint | null,
  replicaGeneratedAtMs: number,
): boolean {
  if (throughSeq !== null) {
    return row.laneSeq <= throughSeq;
  }
  return Boolean(
    row.hasOutcome
      && row.outcomeCreatedAt
      && Number.isFinite(replicaGeneratedAtMs)
      && row.outcomeCreatedAt.getTime() < replicaGeneratedAtMs,
  );
}

function summarizePendingActions(
  entries: readonly DecodedAction[],
  throughSeq: bigint | null,
  replicaGeneratedAt: string,
): PendingMemberActions {
  const successful = new Map<string, string>();
  const requests: Exclude<DecodedAction, { kind: "outcome" }>[] = [];
  for (const entry of entries) {
    if (entry.kind === "outcome") successful.set(entry.requestId, entry.actionId);
    else requests.push(entry);
  }
  requests.sort((a, b) => (a.row.laneSeq < b.row.laneSeq ? -1 : a.row.laneSeq > b.row.laneSeq ? 1 : 0));

  const replicaGeneratedAtMs = Date.parse(replicaGeneratedAt);
  const quizAnswers: AcceptedAnswer[] = [];
  const demographics: PendingDemographicsAction[] = [];
  const measurements: PendingMeasurementAction[] = [];
  const deletedMealIds = new Set<string>();
  const foodWeeks: PendingFoodWeekAction[] = [];
  const combines: PendingCombineAction[] = [];
  let hasSettledDemographics = false;
  let maxPendingSeq = 0n;

  const isAccepted = (row: ReceiptRow, actionId: string) =>
    !row.hasOutcome || successful.get(row.requestId) === actionId;

  for (const entry of requests) {
    const actionId = entry.kind === "quiz" ? entry.choice.id : entry.actionId;
    if (!isAccepted(entry.row, actionId)) continue;
    const settled = isSettledBeforeReplica(entry.row, throughSeq, replicaGeneratedAtMs);
    if (entry.kind === "quiz") {
      // Quiz answers remain eligible while a stale view cache catches up; replica answer IDs dedupe settled ones.
      quizAnswers.push(entry.choice);
      if (entry.row.laneSeq > maxPendingSeq) maxPendingSeq = entry.row.laneSeq;
      continue;
    }
    if (settled) {
      if (entry.kind === "demographics" && entry.row.hasOutcome) hasSettledDemographics = true;
      continue;
    }
    if (entry.row.laneSeq > maxPendingSeq) maxPendingSeq = entry.row.laneSeq;
    recordPendingRequest(entry, { demographics, measurements, deletedMealIds, foodWeeks, combines });
  }

  return {
    maxPendingSeq: maxPendingSeq.toString(),
    quizAnswers,
    demographics,
    measurements,
    deletedMealIds: [...deletedMealIds],
    foodWeeks,
    combines,
    hasSettledDemographics,
  };
}

function recordPendingRequest(
  entry: Exclude<DecodedAction, { kind: "outcome" | "quiz" }>,
  buckets: {
    demographics: PendingDemographicsAction[];
    measurements: PendingMeasurementAction[];
    deletedMealIds: Set<string>;
    foodWeeks: PendingFoodWeekAction[];
    combines: PendingCombineAction[];
  },
): void {
  const laneSeq = entry.row.laneSeq.toString();
  switch (entry.kind) {
    case "demographics":
      buckets.demographics.push({
        id: entry.actionId,
        laneSeq,
        requestedAt: entry.requestedAt,
        applied: entry.row.hasOutcome,
        patch: entry.patch,
      });
      return;
    case "measurement":
      buckets.measurements.push({
        id: entry.actionId,
        laneSeq,
        requestedAt: entry.requestedAt,
        metric: entry.metric,
        value: entry.value,
      });
      return;
    case "meal-delete":
      buckets.deletedMealIds.add(entry.mealId);
      return;
    case "food-week":
      buckets.foodWeeks.push({
        id: entry.actionId,
        laneSeq,
        requestedAt: entry.requestedAt,
        response: entry.response,
      });
      return;
    case "combine":
      buckets.combines.push({
        id: entry.actionId,
        laneSeq,
        requestedAt: entry.requestedAt,
        response: entry.response,
      });
  }
}

async function queryPendingReceipts(
  memberId: string,
  watermark: PendingMemberActionWatermark,
  throughSeq: bigint | null,
  now: Date,
): Promise<ReceiptRow[]> {
  const prisma = getPrisma();
  const retentionCutoff = new Date(now.getTime() - HOSTED_MAILBOX_RETENTION_MS);
  const excludeKeys = (watermark.excludeActionIds ?? []).map((id) => `member.action.requested:${id}`);
  const since = watermark.since ?? watermark.replicaGeneratedAt;
  const strictWatermarkOnly = throughSeq !== null && since === watermark.replicaGeneratedAt;

  if (strictWatermarkOnly) {
    return prisma.$queryRaw<ReceiptRow[]>`
      WITH candidates AS MATERIALIZED (
        SELECT r.id,
          o.id IS NOT NULL AS "hasOutcome",
          o.created_at AS "outcomeCreatedAt",
          CASE
            WHEN o.kind = 'member.action.completed' AND o.lane = 'system'
              AND o.content_retired_at IS NULL AND o.payload_inline_ciphertext IS NOT NULL
              AND o.payload_bytes <= ${MAX_INLINE_ACTION_BYTES}
              AND (o.expires_at IS NULL OR o.expires_at > ${now})
            THEN o.id
            ELSE NULL
          END AS outcome
        FROM hosted_mailbox_item r
        LEFT JOIN hosted_mailbox_item o ON o.user_id = r.user_id
          AND o.dedupe_key = 'member.action.completed:' || split_part(r.dedupe_key, ':', 2)
        WHERE r.user_id = ${memberId} AND r.kind = 'member.action.requested' AND r.lane = 'system'
          AND r.lane_seq > ${throughSeq}
          AND r.created_at > ${retentionCutoff}
          AND (r.expires_at IS NULL OR r.expires_at > ${now})
          AND r.content_retired_at IS NULL AND r.payload_inline_ciphertext IS NOT NULL
          AND r.payload_bytes <= ${MAX_INLINE_ACTION_BYTES}
          AND NOT (r.dedupe_key = ANY(${excludeKeys}::text[]))
        LIMIT ${MAX_PENDING_REQUESTS + 1}
      )
      SELECT c.id AS "requestId", c."hasOutcome", c."outcomeCreatedAt",
        i.id AS "mailboxItemId", i.lane_seq AS "laneSeq", i.kind, i.dedupe_key AS "dedupeKey",
        i.occurred_at AS "occurredAt", i.payload_inline_ciphertext AS "payloadInlineCiphertext",
        i.payload_schema AS "payloadSchema"
      FROM candidates c JOIN hosted_mailbox_item i ON i.id IN (c.id, c.outcome) AND i.user_id = ${memberId}`;
  }

  return prisma.$queryRaw<ReceiptRow[]>`
    WITH candidates AS MATERIALIZED (
      SELECT r.id,
        o.id IS NOT NULL AS "hasOutcome",
        o.created_at AS "outcomeCreatedAt",
        CASE
          WHEN o.kind = 'member.action.completed' AND o.lane = 'system'
            AND o.content_retired_at IS NULL AND o.payload_inline_ciphertext IS NOT NULL
            AND o.payload_bytes <= ${MAX_INLINE_ACTION_BYTES}
            AND (o.expires_at IS NULL OR o.expires_at > ${now})
          THEN o.id
          ELSE NULL
        END AS outcome
      FROM hosted_mailbox_item r
      LEFT JOIN hosted_mailbox_item o ON o.user_id = r.user_id
        AND o.dedupe_key = 'member.action.completed:' || split_part(r.dedupe_key, ':', 2)
      WHERE r.user_id = ${memberId} AND r.kind = 'member.action.requested' AND r.lane = 'system'
        AND r.created_at > ${retentionCutoff}
        AND (r.expires_at IS NULL OR r.expires_at > ${now})
        AND r.content_retired_at IS NULL AND r.payload_inline_ciphertext IS NOT NULL
        AND r.payload_bytes <= ${MAX_INLINE_ACTION_BYTES}
        AND NOT (r.dedupe_key = ANY(${excludeKeys}::text[]))
        AND (
          (${throughSeq !== null} AND r.lane_seq > ${throughSeq ?? 0n})
          OR o.id IS NULL
          OR (o.created_at >= ${new Date(since)} AND o.kind = 'member.action.completed'
            AND o.lane = 'system' AND o.content_retired_at IS NULL AND o.payload_inline_ciphertext IS NOT NULL
            AND o.payload_bytes <= ${MAX_INLINE_ACTION_BYTES}
            AND (o.expires_at IS NULL OR o.expires_at > ${now}))
        )
      LIMIT ${MAX_PENDING_REQUESTS + 1}
    )
    SELECT c.id AS "requestId", c."hasOutcome", c."outcomeCreatedAt",
      i.id AS "mailboxItemId", i.lane_seq AS "laneSeq", i.kind, i.dedupe_key AS "dedupeKey",
      i.occurred_at AS "occurredAt", i.payload_inline_ciphertext AS "payloadInlineCiphertext",
      i.payload_schema AS "payloadSchema"
    FROM candidates c JOIN hosted_mailbox_item i ON i.id IN (c.id, c.outcome) AND i.user_id = ${memberId}`;
}

/**
 * Reads all accepted, non-rejected member actions newer than the replica's
 * `memberActionsThrough` watermark (or timestamp fallback on pre-watermark
 * replicas) in one bounded Postgres query and one member-bound batch decrypt.
 */
export async function readPendingMemberActions(
  memberId: string,
  watermark: PendingMemberActionWatermark,
  now = new Date(),
): Promise<PendingMemberActions> {
  const throughSeq = parseNonNegativeSeq(watermark.memberActionsThrough);
  const receipts = await queryPendingReceipts(memberId, watermark, throughSeq, now);
  if (receipts.length === 0) return EMPTY_PENDING_MEMBER_ACTIONS;
  if (new Set(receipts.map((row) => row.requestId)).size > MAX_PENDING_REQUESTS) {
    return EMPTY_PENDING_MEMBER_ACTIONS;
  }

  const decoded = await decodeHostedMailboxStoredPayloads({
    prisma: getPrisma(),
    entries: receipts.map((row) => ({
      ...row,
      userId: memberId,
      lane: "system",
      occurredAt: row.occurredAt.toISOString(),
    })),
  });
  const entries = receipts.flatMap((row, index) => {
    const parsed = decodeReceiptRow(memberId, row, decoded[index]);
    return parsed ? [parsed] : [];
  });
  return summarizePendingActions(entries, throughSeq, watermark.replicaGeneratedAt);
}

/**
 * Best-effort wrapper for owner read surfaces: preserves 4xx authority denials
 * and request aborts, but degrades gracefully to canonical published state if
 * the mailbox overlay query is transiently unavailable.
 */
export async function readPendingMemberActionsBestEffort(
  memberId: string,
  watermark: PendingMemberActionWatermark,
  now = new Date(),
  signal?: AbortSignal,
): Promise<PendingMemberActions> {
  try {
    return await readPendingMemberActions(memberId, watermark, now);
  } catch (error) {
    signal?.throwIfAborted();
    if (isHostedOnboardingError(error) && error.httpStatus < 500) throw error;
    console.warn("Pending member action overlay unavailable.");
    return EMPTY_PENDING_MEMBER_ACTIONS;
  }
}

export function overlayPendingDemographics<T extends MemoryDemographicsProjection>(
  base: T,
  patches: readonly Pick<PendingDemographicsAction, "applied" | "patch" | "requestedAt">[],
): { demographics: T; changed: boolean } {
  return projectMemoryDemographicsPatch(
    base,
    patches.map(({ applied, patch, requestedAt }) => ({ patch, requestedAt, settled: applied })),
  );
}

export interface OverlayableHealthNumber {
  unit: string | null;
  source: string | null;
  reported: boolean;
  latest: { date: string; value: number; source: string | null; observedAt: string };
  stale: boolean;
  daily: { date: string; value: number; source: string | null; observedAt: string }[];
}

export interface OverlayableHealthSeries {
  timeZone: string;
  window: { from: string; through: string };
  demographics: MemoryDemographicsProjection | null;
  heightCm: number | null;
  weightKg: number | null;
  numbers: {
    restingHeartRate: OverlayableHealthNumber | null;
    sleep: OverlayableHealthNumber | null;
    steps: OverlayableHealthNumber | null;
    vo2Max: OverlayableHealthNumber | null;
  };
}

export function overlayPendingMeasurements<T extends OverlayableHealthSeries>(
  snapshot: T,
  measurements: readonly PendingMeasurementAction[],
  includeBody: boolean,
): T {
  if (measurements.length === 0) return snapshot;
  let heightCm = snapshot.heightCm;
  let weightKg = snapshot.weightKg;
  let vo2Max = snapshot.numbers.vo2Max;
  let changed = false;

  for (const item of measurements) {
    if (item.metric === "body-height" && includeBody) {
      heightCm = item.value;
      changed = true;
    } else if (item.metric === "body-weight" && includeBody) {
      weightKg = item.value;
      changed = true;
    } else if (item.metric === "estimated-vo2-max") {
      const next = mergePendingVo2Max(vo2Max, item, snapshot.timeZone, snapshot.window);
      if (next !== vo2Max) {
        vo2Max = next;
        changed = true;
      }
    }
  }
  if (!changed) return snapshot;
  return {
    ...snapshot,
    heightCm,
    weightKg,
    numbers: vo2Max === snapshot.numbers.vo2Max ? snapshot.numbers : { ...snapshot.numbers, vo2Max },
  };
}

function mergePendingVo2Max(
  current: OverlayableHealthNumber | null,
  item: PendingMeasurementAction,
  timeZone: string,
  window: { from: string; through: string },
): OverlayableHealthNumber | null {
  if (item.value < VO2_MAX_SPEC.minValue || item.value > VO2_MAX_SPEC.maxValue) return current;
  const date = toLocalDayKey(item.requestedAt, timeZone);
  if (date < window.from || date > window.through) return current;
  const definition = resolveMetricDefinition("estimated-vo2-max")!;
  const byDate = new Map((current?.daily ?? []).map((point) => [point.date, point]));
  const existing = byDate.get(date);
  // Wearable sources keep precedence over manual entries on the same day.
  if (existing && existing.source !== null && !isManualMetricSource(existing.source)) {
    return current;
  }
  byDate.set(date, { date, value: item.value, source: "Manual", observedAt: item.requestedAt });
  const daily = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const latest = daily.at(-1)!;
  return {
    unit: definition.canonicalUnit,
    source: latest.source,
    reported: isManualMetricSource(latest.source),
    latest,
    stale: latest.date < addDaysToIsoDate(window.through, -(definition.selectionPolicy.staleAfterDays ?? 14)),
    daily,
  };
}

export function overlayPendingMealDeletions(
  projection: CompanionMealsProjection,
  deletedMealIds: readonly string[],
): CompanionMealsProjection {
  if (deletedMealIds.length === 0) return projection;
  const deleted = new Set(deletedMealIds);
  let changed = false;
  const days: CompanionMealDay[] = [];
  for (const day of projection.days) {
    const surviving = day.meals.filter((meal) => !deleted.has(meal.id));
    if (surviving.length === day.meals.length) {
      days.push(day);
      continue;
    }
    changed = true;
    if (surviving.length === 0) continue;
    days.push(rebuildMealDayTotals(day.date, surviving));
  }
  return changed ? { ...projection, days } : projection;
}

function rebuildMealDayTotals(date: string, meals: CompanionMealDay["meals"]): CompanionMealDay {
  const day: CompanionMealDay = {
    date,
    calories: null,
    proteinGrams: null,
    carbsGrams: null,
    fatGrams: null,
    mealCount: meals.length,
    calorieMealCount: 0,
    meals,
  };
  for (const meal of meals) {
    if (meal.calories !== null) day.calorieMealCount += 1;
    for (const nutrient of MEAL_NUTRIENTS) {
      if (meal[nutrient] !== null) day[nutrient] = (day[nutrient] ?? 0) + meal[nutrient];
    }
  }
  return day;
}

export function latestPendingFoodWeek(
  foodWeeks: readonly PendingFoodWeekAction[],
  timeZone: string,
  through: string,
) {
  return foodWeeks
    .map((item) => ({
      id: item.id,
      date: toLocalDayKey(item.requestedAt, timeZone),
      recordedAt: item.requestedAt,
      response: item.response,
    }))
    .filter((item) => item.date <= through)
    .sort((a, b) => b.date.localeCompare(a.date) || b.recordedAt.localeCompare(a.recordedAt) || a.id.localeCompare(b.id))[0];
}

export function latestPendingCombine(
  combines: readonly PendingCombineAction[],
  through: string,
) {
  return combines
    .map((item) => ({
      id: item.id,
      date: item.response.date,
      recordedAt: item.requestedAt,
      response: item.response,
    }))
    .filter((item) => item.date <= through)
    .sort((a, b) => b.date.localeCompare(a.date) || b.recordedAt.localeCompare(a.recordedAt) || a.id.localeCompare(b.id))[0];
}

import "server-only";
import {
  addDaysToIsoDate, bloodPressureFields, combineTestsSchema, foodWeekAnswersSchema, foodWeekDependencies, memberActionIdV1Schema,
  habitQuestionsV1, oneOffAnswerSchema, projectedCheckInSchema, toLocalDayKey, type MemberActionV1, type CheckInInstrument,
} from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";
import { parseHostedBrowserVaultReplicaRef } from "@murphai/hosted-execution/parsers";
import type { HostedNativeMemberAuth } from "../../better-auth/native-auth";
import { hostedAuthRateLimitStorage } from "../../better-auth/rate-limit";
import { submitCompanionMemberAction } from "../../device-sync/companion-member-actions";
import { loadPublishedCompanionMetricReplica } from "../../device-sync/companion-numbers";
import { assertHealthYouEnabled } from "../../health-wins/flag";
import { withHealthRoute } from "../../health-wins/http";
import { assertPrivateHealthAuthority, withInputAuthority } from "../../health-wins/input-authority";
import { hostedOnboardingError, isHostedOnboardingError } from "../../hosted-onboarding/errors";
import { readHostedOnboardingJsonObject } from "../../hosted-onboarding/http";
import { readHostedBrowserVaultReplicaState } from "../../hosted-workspace/store";
import { getPrisma } from "../../prisma";
import { model } from "../engine/model";
import { bpValue } from "../engine/observations";
import { combineAgeEffect, localPressureTime, pressureInputs } from "../checkins";
import { readAcceptedCombine } from "../accepted-answers";
import { readYouInputs } from "../inputs";
import {
  latestPendingCombine,
  latestPendingFoodWeek,
  overlayPendingDemographics,
  overlayPendingMealDeletions,
  readPendingMemberActionsBestEffort,
  type PendingDemographicsAction,
} from "../../member-actions/pending";
import { combineResult, combineStationGroup, combineStations } from "./combine";
import { foodWeekQuestions } from "./food-week";

function error(httpStatus: number, message: string) {
  return hostedOnboardingError({ code: `HEALTH_CHECK_IN_${httpStatus}`, httpStatus, message, retryable: httpStatus >= 500 || httpStatus === 429 });
}
type Handler = (request: Request, auth: HostedNativeMemberAuth) => Promise<unknown>;
export function checkInRoute(handler: Handler) {
  return withHealthRoute(async (request, auth) => {
    assertHealthYouEnabled(auth.member.id);
    if (new URL(request.url).searchParams.size) throw error(400, "Unexpected check-in parameters.");
    const budget = await hostedAuthRateLimitStorage(getPrisma()).consume(`health-check-in:member:${auth.member.id}`, { max: 60, window: 60 });
    if (!budget.allowed) throw error(429, "Please wait a minute and try again.");
    return Response.json(await handler(request, auth));
  });
}

async function body(request: Request) {
  return readHostedOnboardingJsonObject(request, {
    limitBytes: 10_240, tooLargeErrorCode: "HEALTH_CHECK_IN_INVALID", tooLargeErrorMessage: "This check-in is too large.",
  });
}
function validate<T>(schema: z.ZodType<T>, value: unknown) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw error(400, "Check the submitted values and try again.");
  return parsed.data;
}

async function requireCheckInGeneration(auth: HostedNativeMemberAuth, minGeneration: number) {
  return withInputAuthority(() => assertPrivateHealthAuthority(auth), async () => {
    let ref = null;
    try {
      const workspace = await readHostedBrowserVaultReplicaState({ userId: auth.member.id });
      ref = parseHostedBrowserVaultReplicaRef(workspace?.browserVaultReplicaRef ?? null, "Check-in replica");
    } catch {
      ref = null;
    }
    if (!ref || (ref.generation ?? 0) < minGeneration) {
      throw error(503, "Your private health data is getting ready. Try again soon.");
    }
    return ref;
  });
}

async function loadCheckInReplica(request: Pick<Request, "method" | "signal">, auth: HostedNativeMemberAuth, metricKeys: string[] = []) {
  const loaded = await loadPublishedCompanionMetricReplica({
    memberId: auth.member.id, signal: request.signal, metricKeys, requestedShards: metricKeys.length ? ["core", "metricsIndex"] : ["core"], timeoutMs: 5000,
  });
  if (loaded.state !== "ready" || (request.method === "GET" && loaded.freshness !== "fresh") || (loaded.client.replica.generation ?? 0) < 21
    || !loaded.client.replica.sleepTiming || !loaded.client.replica.meals) {
    throw error(503, "Your private health data is getting ready. Try again soon.");
  }
  return { client: loaded.client, freshness: loaded.freshness, replica: loaded.client.replica, meals: loaded.client.replica.meals };
}

async function checkInReplica(request: Pick<Request, "method" | "signal">, auth: HostedNativeMemberAuth, metricKeys: string[] = []) {
  return withInputAuthority(() => assertPrivateHealthAuthority(auth), () => loadCheckInReplica(request, auth, metricKeys));
}

async function checkInReplicaWithPending(request: Pick<Request, "method" | "signal">, auth: HostedNativeMemberAuth, now: Date) {
  return withInputAuthority(() => assertPrivateHealthAuthority(auth), async () => {
    const loaded = await loadCheckInReplica(request, auth);
    const pending = await readPendingMemberActionsBestEffort(
      auth.member.id,
      { memberActionsThrough: loaded.replica.memberActionsThrough, replicaGeneratedAt: loaded.replica.generatedAt },
      now,
      request.signal,
    );
    return { ...loaded, pending };
  });
}
async function submit(auth: HostedNativeMemberAuth, id: string, action: MemberActionV1, requestedAt = new Date().toISOString()) {
  await submitCompanionMemberAction({ auth, prisma: getPrisma(),
    request: { actionId: id, requestedAt, schemaVersion: 1, action } });
  return { state: "accepted" as const, countsBy: "Counts in your age soon" };
}
const id = memberActionIdV1Schema;
const pressureRequest = bloodPressureFields.safeExtend({ id });
export async function saveBloodPressure(request: Request, auth: HostedNativeMemberAuth) {
  const { id, takenAt, ...pair } = validate(pressureRequest, await body(request));
  if (Date.parse(takenAt) > Date.now()) throw error(400, "Choose a reading taken in the past.");
  const keys = pair.setting ? ["systolic-blood-pressure", "diastolic-blood-pressure"] : [];
  const { client, freshness, meals } = await checkInReplica(request, auth, keys);
  const timestamp = new Date(takenAt).toISOString();
  const today = toLocalDayKey(Date.now(), meals.timeZone);
  const datetime = localPressureTime(new Date(timestamp), meals.timeZone);
  const reading = { ...pair, validated: pair.setting === "home" && model.policy.protocol.member_entered_home_cuff_assumed_validated, datetime, date: datetime.slice(0, 10) };
  let qualifies = false;
  if (pair.setting && freshness === "fresh" && "metrics" in client) {
    const from = addDaysToIsoDate(today, -model.policy.protocol.bp_days);
    const rows = keys.flatMap(metricKey => client.metrics.list({ metricKey, from, to: today }));
    const bp = [...pressureInputs(rows, meals.timeZone), reading];
    qualifies = bpValue({ profile: {}, bp }, today, reading)?.includesSubmitted === true;
  }
  const receipt = await submit(auth, id, { kind: "measurement.blood-pressure", version: 1, ...pair, takenAt: timestamp }, timestamp);
  if (qualifies) return receipt;
  const next = pair.setting === "home" ? "For a home series, add morning and evening pairs on 3 days."
    : pair.setting === "clinic" ? "For a clinic series, add a pair of readings on 2 days."
    : "Choose home or clinic on future readings to count a series.";
  return { state: "recorded", next };
}

const foodRequest = z.object({ id, answers: foodWeekAnswersSchema }).strict();
export async function saveFoodWeek(request: Request, auth: HostedNativeMemberAuth) {
  const parsed = foodRequest.safeParse(await body(request));
  if (!parsed.success) {
    const messages = Object.values(foodWeekDependencies).map(limit => limit.message);
    const issue = parsed.error.issues.find(issue => messages.includes(issue.message));
    throw error(400, issue?.message ?? "Check the submitted values and try again.");
  }
  const { id, answers } = parsed.data;
  if (answers.some(row => row.key === "max_occasion" && row.value > 0) && !answers.some(row => row.key === "alcohol"))
    throw error(400, "Enter your total drinks for the week first.");
  await requireCheckInGeneration(auth, 21);
  return submit(auth, id, { kind: "assessment.respond", version: 1,
    response: { instrument: "food-week", instrumentVersion: 1, answers: answers.sort((a, b) => a.key.localeCompare(b.key)) } });
}
const answerRequest = z.strictObject({ id, key: z.string(), value: z.union([z.string(), z.number()]) });
export async function saveAnswer(request: Request, auth: HostedNativeMemberAuth) {
  const { id, ...fields } = validate(answerRequest, await body(request));
  const answer = validate(oneOffAnswerSchema, fields);
  const minGeneration = Object.hasOwn(habitQuestionsV1, answer.key) ? 22 : 21;
  if (answer.key === "quitDate") {
    const { meals, replica } = await checkInReplica(request, auth);
    if ((replica.generation ?? 0) < minGeneration) {
      throw error(503, "Your private health data is getting ready. Try again soon.");
    }
    if (answer.value > toLocalDayKey(Date.now(), meals.timeZone)) {
      throw error(400, "Choose a quit date through today.");
    }
  } else {
    await requireCheckInGeneration(auth, minGeneration);
  }
  const { state } = await submit(auth, id, { kind: "assessment.respond", version: 1, response: { instrument: "you-answer", instrumentVersion: 1, answer } });
  return { state };
}

type Replica = Awaited<ReturnType<typeof checkInReplica>>["replica"];
type CheckInEntry<T extends "food-week" | "combine"> = {
  id: string;
  date: string;
  recordedAt: string;
  response: Extract<CheckInInstrument, { instrument: T }>;
};

function compareCheckIns(
  left: { id: string; date: string; recordedAt: string },
  right: { id: string; date: string; recordedAt: string },
) {
  return right.date.localeCompare(left.date)
    || right.recordedAt.localeCompare(left.recordedAt)
    || left.id.localeCompare(right.id);
}

function latestCheckIn<T extends "food-week" | "combine">(
  replica: Replica,
  instrument: T,
  through: string,
  pending?: CheckInEntry<T>,
): CheckInEntry<T> | undefined {
  const entries: CheckInEntry<T>[] = replica.entities.filter(row => row.family === "assessment").flatMap(row => {
    const parsed = projectedCheckInSchema.safeParse(row.attributes.checkIn);
    if (!parsed.success || parsed.data.date > through || parsed.data.response.instrument !== instrument) {
      return [];
    }
    return [{
      id: parsed.data.id,
      date: parsed.data.date,
      recordedAt: row.occurredAt ?? "",
      response: parsed.data.response as Extract<CheckInInstrument, { instrument: T }>,
    }];
  });
  if (pending && !entries.some(entry => entry.id === pending.id)) {
    entries.push(pending);
  }
  return entries.sort(compareCheckIns)[0];
}

function overlayReplicaDemographics(
  replica: Replica,
  pending: readonly PendingDemographicsAction[],
) {
  if (!replica.demographics || pending.length === 0) return replica.demographics;
  const overlaid = overlayPendingDemographics(replica.demographics, pending);
  return overlaid.changed ? { ...replica.demographics, ...overlaid.demographics } : replica.demographics;
}

export async function readFoodWeek(request: Request, auth: HostedNativeMemberAuth) {
  const now = new Date();
  const { replica, meals: rawMeals, pending } = await checkInReplicaWithPending(request, auth, now);
  const meals = overlayPendingMealDeletions(rawMeals, pending.deletedMealIds);
  const today = toLocalDayKey(now, meals.timeZone);
  const start = addDaysToIsoDate(today, -6);
  const daysLogged = meals.days.filter(row => row.date >= start && row.date <= today && row.mealCount > 0).length;
  const last = latestCheckIn(replica, "food-week", today, latestPendingFoodWeek(pending.foodWeeks, meals.timeZone, today));
  return { state: last && addDaysToIsoDate(last.date, 42) > today ? "done" : "ready", daysLogged, questions: foodWeekQuestions,
    ...(last ? { last: { date: last.date } } : {}) };
}
async function scoreSession(request: Request, auth: HostedNativeMemberAuth, replica: Replica, id: string,
  session: Extract<CheckInInstrument, { instrument: "combine" }>,
  demographics = replica.demographics,
  pendingDemographics: readonly PendingDemographicsAction[] = []) {
  const today = toLocalDayKey(Date.now(), replica.meals!.timeZone);
  const completed = session.tests.filter(test => !test.skipped && test.value !== undefined);
  const eligible = completed.length >= 3 && session.date >= addDaysToIsoDate(today, -49) && completed.some(test =>
    (test.key === "sitting_rising" || (test.key === "single_leg_10s" && test.value === 10)));
  if (!eligible) return combineResult(id, session, demographics);
  return withInputAuthority(() => assertPrivateHealthAuthority(auth), async () => {
    try {
      const inputs = pendingDemographics.length
        ? await readYouInputs(auth.member.id, request.signal, new Date(), auth.member.createdAt, undefined, { acceptedDemographics: pendingDemographics })
        : await readYouInputs(auth.member.id, request.signal, new Date(), auth.member.createdAt, undefined);
      if (inputs.sourceRevision === replica.source.dataVersion) {
        return combineResult(id, session, demographics, () => combineAgeEffect(inputs, id, session));
      }
    } catch (error) {
      request.signal.throwIfAborted();
      if (isHostedOnboardingError(error) && error.httpStatus < 500) throw error;
    }
    return combineResult(id, session, demographics);
  });
}
export async function readCombine(request: Request, auth: HostedNativeMemberAuth) {
  const now = new Date();
  const { replica, meals, pending } = await checkInReplicaWithPending(request, auth, now);
  const today = toLocalDayKey(now, meals.timeZone);
  const last = latestCheckIn(replica, "combine", today, latestPendingCombine(pending.combines, today));
  const demographics = overlayReplicaDemographics(replica, pending.demographics);
  const latest = last ? await scoreSession(request, auth, replica, last.id, last.response, demographics, pending.demographics) : undefined;
  return { minutes: 40, tests: combineStations, ...(latest ? { latest, nextAt: latest.retestOn } : {}) };
}
const sessionRequest = z.object({ id, date: z.iso.date(), tests: combineTestsSchema,
  safety: z.object({ answer: z.literal("clear") }).strict() }).strict();
export async function saveCombine(request: Request, auth: HostedNativeMemberAuth) {
  const payload = await body(request);
  if (z.object({ answer: z.literal("stop") }).safeParse(payload.safety).success) {
    throw error(409, "Stop the session and rest. Your results were not submitted.");
  }
  const { id, date, tests } = validate(sessionRequest, payload);
  const now = new Date();
  const { replica, meals, pending } = await checkInReplicaWithPending(request, auth, now);
  if (date > toLocalDayKey(now, meals.timeZone)) throw error(400, "Choose a session date through today.");
  const response = { instrument: "combine", instrumentVersion: 1, date, tests } as const;
  const demographics = overlayReplicaDemographics(replica, pending.demographics);
  const preview = await scoreSession(request, auth, replica, id, response, demographics, pending.demographics);
  const saved = await submit(auth, id, { kind: "assessment.respond", version: 1, response });
  return { ...preview, saveState: saved.state, countsBy: saved.countsBy };
}

/**
 * The member's own Combine session for sharing, by its action ID: published, else still waiting to be.
 * The ranks are the results page's; the modeled years are not shared.
 */
export async function readCombineShare(auth: HostedNativeMemberAuth, id: string, signal: AbortSignal) {
  const { replica, meals } = await checkInReplica({ method: "POST", signal }, auth);
  const published = replica.entities.filter(row => row.family === "assessment")
    .map(row => projectedCheckInSchema.safeParse(row.attributes.checkIn).data)
    .find(row => row?.id === id && row.response.instrument === "combine")?.response;
  const session = published?.instrument === "combine" ? published : await readAcceptedCombine(auth.member.id, id);
  if (!session) return null;
  const result = combineResult(id, session, replica.demographics);
  const sex = replica.demographics?.status === "resolved" ? replica.demographics.biologicalSex : null;
  const ranked = result.tests.some(test => test.percentile !== undefined);
  return {
    today: toLocalDayKey(Date.now(), meals.timeZone),
    session: {
      id, date: result.date, rank: result.rank ? { percentile: result.rank.percentile, label: result.rank.label } : null,
      against: ranked && sex ? `${sex === "male" ? "men" : "women"} of similar age` : null,
      tests: result.tests.map(test => ({ ...test, part: combineStationGroup(test.key) })),
    },
  };
}

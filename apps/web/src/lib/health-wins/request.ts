import { memberActionIdV1Schema } from "@murphai/contracts";
import * as z from "@murphai/contracts/zod-runtime";
import { RequestInputError } from "@murphai/hosted-execution/request-input";

import { readJsonObject } from "../http";
import { hasActivityNameLength } from "./activity-name";

export type HealthIdContext = { params: Promise<{ id: string }> };
export type HealthMemberContext = { params: Promise<{ memberId: string }> };

const uuid = z.string().uuid().toLowerCase();
const memberId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const candidateId = z.string().min(1).max(256);
const option = z.string().min(1).max(100);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const card = z.strictObject({
  candidateId, option, specRevision: z.union([uuid, digest]).optional(), showsExperimentNightlyValues: z.boolean().optional(),
});
const bpm = z.number().min(30).max(230);
const seconds = z.number().int().nonnegative().max(6 * 60 * 60);
const heartRateSummary = z.strictObject({ avgBpm: bpm, lowBpm: bpm, peakBpm: bpm });
const routeTotals = z.strictObject({
  distanceM: z.number().positive().max(200_000),
  climbM: z.number().nonnegative().max(3000),
});
const splitSeconds = z.number().int().positive();
const routeSummary = routeTotals.extend({
  splits: z.array(z.strictObject({ distanceM: z.number().positive(), seconds: splitSeconds })).min(1).max(200),
});
const activitySummary = z.strictObject({
  id: uuid,
  kind: z.enum(["sauna", "cold_plunge", "lift", "other", "run", "walk", "ride", "hike"]),
  // Sealed summaries share this shape. Only new content goes through name admission.
  name: z.string().refine(hasActivityNameLength).optional(),
  startedAt: z.iso.datetime({ offset: true }),
  elapsedSec: seconds.positive(),
  movingSec: seconds,
  timerSec: seconds.positive().optional(),
  heartRate: heartRateSummary.optional(),
  route: routeSummary.optional(),
});
const activityWithDisplay = activitySummary.extend({
  heartRate: heartRateSummary.extend({ perMinute: z.array(bpm.int().nullable()).max(360) }).optional(),
  route: routeSummary.extend({ paths: z.array(z.string().min(1)).max(8) }).optional(),
});
export const sealedActivitySummary = activitySummary.extend({
  route: routeTotals.extend({ splitSec: z.array(splitSeconds).min(1).max(200) }).optional(),
});

export const activityKindBody = z.strictObject({ name: z.string().max(200) });
export const previewActivityBody = z.strictObject({ activity: activityWithDisplay });
export const saveActivityBody = z.strictObject({ activity: activitySummary });
const postFields = {
  caption: z.string().max(2000).nullable().optional(),
  setRevision: uuid.optional(),
  cards: z.array(card).max(12)
    .refine(cards => new Set(cards.map(card => card.candidateId)).size === cards.length).optional(),
};

export function isSeeYoursPick(pick: { candidateId: string }) {
  return pick.candidateId.startsWith("mine:");
}

export function isCombinePick(pick: { candidateId: string }) {
  return pick.candidateId.startsWith("combine:");
}

export function isPayoffPick(pick: { candidateId: string }) {
  return pick.candidateId.startsWith("game:");
}

export function validPayoffPost(input: { cards?: readonly { candidateId: string; specRevision?: string }[]; attachmentId?: string }) {
  const payoff = input.cards?.find(isPayoffPick);
  return !payoff || (input.cards?.length === 1 && Boolean(input.attachmentId) && digest.safeParse(payoff.specRevision).success);
}

export function hasExternalCardEdit(input: { cards?: readonly { candidateId: string }[]; removeCardIds?: readonly string[] }) {
  const external = (pick: { candidateId: string }) => isPayoffPick(pick) || isSeeYoursPick(pick) || isCombinePick(pick);
  return input.cards?.some(external) || input.removeCardIds?.some(candidateId => external({ candidateId }));
}

export const createPostBody = z.strictObject({
  ...postFields, id: uuid, attachmentId: uuid.optional(), activity: activityWithDisplay.optional(),
})
  .refine(validPayoffPost)
  .refine(input => (input.cards?.filter(isSeeYoursPick).length ?? 0) <= 1)
  .refine(input => input.cards?.every(card => {
    if (isSeeYoursPick(card) || isCombinePick(card)) return digest.safeParse(card.specRevision).success;
    if (card.candidateId.startsWith("activity:")) return input.activity !== undefined && digest.safeParse(card.specRevision).success;
    return isPayoffPick(card) || input.setRevision !== undefined;
  }) ?? true)
  .refine(input => Boolean(input.caption?.trim() || input.cards?.length || input.attachmentId));
export const patchPostBody = z.strictObject({
  ...postFields, expectedVersion: z.number().int().positive().max(2147483647),
  removeCardIds: z.array(candidateId).min(1).max(12).refine(ids => new Set(ids).size === ids.length).optional(),
})
  .refine(input => !hasExternalCardEdit(input))
  .refine(input => !input.cards?.length || input.setRevision !== undefined)
  .refine(input => !input.removeCardIds || (input.cards === undefined && input.setRevision === undefined))
  .refine(input => input.caption !== undefined || input.cards !== undefined || input.removeCardIds !== undefined);
const ordinaryCommentBody = z.strictObject({
  id: uuid,
  body: z.string().trim().min(1).max(2000),
  visibility: z.enum(["everyone", "poster"]).default("everyone"),
});
export const commentBody = z.union([
  ordinaryCommentBody,
  ordinaryCommentBody.extend({ replyTo: uuid, visibility: z.unknown().optional() }),
]);
export const changeWinBody = z.strictObject({ setRevision: uuid, option });
const winsQuery = z.strictObject({ refresh: z.enum(["0", "1"]).optional() });
const pageQuery = z.strictObject({ cursor: z.string().min(1).max(2048).optional() });
const postPageQuery = pageQuery.extend({ delivery: z.literal("signed").optional() });
export type HealthPostPageQuery = z.infer<typeof postPageQuery>;
const seeYoursQuery = z.strictObject({ card: candidateId });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new RequestInputError("Invalid health feed request.");
  return result.data;
}

export async function readHealthBody<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  return parse(schema, await readJsonObject(request, { limitBytes: 32 * 1024 }));
}
export function readHealthCursor(request: Request) {
  return parse(pageQuery, Object.fromEntries(new URL(request.url).searchParams)).cursor;
}
export function readHealthPostPageQuery(request: Request) {
  return parse(postPageQuery, Object.fromEntries(new URL(request.url).searchParams));
}
export function readSeeYoursCardId(request: Request) {
  return parse(seeYoursQuery, Object.fromEntries(new URL(request.url).searchParams)).card;
}
export function readWinsRefresh(request: Request) {
  return parse(winsQuery, Object.fromEntries(new URL(request.url).searchParams)).refresh === "1";
}
export async function healthRowId(context: HealthIdContext) {
  return parse(uuid, (await context.params).id);
}
export function recordedCandidateActivityId(candidateId: string) {
  const [prefix, id, kind, ...rest] = candidateId.split(":");
  if (prefix !== "activity" || !kind || rest.length) return null;
  return uuid.safeParse(id).data ?? null;
}
export async function combineSessionParam(context: HealthIdContext) {
  return parse(memberActionIdV1Schema, (await context.params).id);
}
export async function healthCandidateId(context: HealthIdContext) {
  return parse(candidateId, (await context.params).id);
}
export async function healthPostCardId(context: { params: Promise<{ cardId: string }> }) {
  return parse(candidateId, (await context.params).cardId);
}
export async function healthMemberId(context: HealthMemberContext) {
  return parse(memberId, (await context.params).memberId);
}

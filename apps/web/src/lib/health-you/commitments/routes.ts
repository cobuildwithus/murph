import "server-only";
import * as z from "@murphai/contracts/zod-runtime";
import type { HostedNativeMemberAuth } from "../../better-auth/native-auth";
import { hostedAuthRateLimitStorage } from "../../better-auth/rate-limit";
import { assertBrowserVaultMemberAuthority } from "../../browser-vault/authority";
import { assertGameMemberAuthCurrentForRead } from "../../game/http/auth";
import { gameNotFound } from "../../game/http/errors";
import { assertHealthYouEnabled } from "../../health-wins/flag";
import { withHealthRoute } from "../../health-wins/http";
import { hostedOnboardingError } from "../../hosted-onboarding/errors";
import { readHostedOnboardingJsonObject } from "../../hosted-onboarding/http";
import { getPrisma } from "../../prisma";
import { readCommitmentFacts } from "../read";
import { isIdea } from "./catalog";
import { commitmentDetail } from "./page";
import {
  actOnCommitment, memberToday, readCommitment, readCommitments, setReminders, snoozeIdea, startCommitment, type Action,
} from "./store";

type Context = { params: Promise<Record<string, string | undefined>> };
type Handler = (request: Request, auth: HostedNativeMemberAuth, params: Record<string, string | undefined>) => Promise<unknown>;

function invalid() {
  return hostedOnboardingError({ code: "HEALTH_COMMITMENT_INVALID", httpStatus: 400, message: "Check the request and try again." });
}

function route(handler: Handler) {
  return withHealthRoute(async (request: Request, auth: HostedNativeMemberAuth, context: Context) => {
    assertHealthYouEnabled(auth.member.id);
    if (new URL(request.url).searchParams.size) throw invalid();
    const budget = await hostedAuthRateLimitStorage(getPrisma()).consume(`health-commitment:member:${auth.member.id}`, { max: 60, window: 60 });
    if (!budget.allowed) {
      throw hostedOnboardingError({ code: "HEALTH_COMMITMENT_429", httpStatus: 429, retryable: true, message: "Please wait a minute and try again." });
    }
    return Response.json(await handler(request, auth, await context.params));
  });
}

async function body<T>(request: Request, schema: z.ZodType<T>) {
  const parsed = schema.safeParse(await readHostedOnboardingJsonObject(request, {
    limitBytes: 1024, tooLargeErrorCode: "HEALTH_COMMITMENT_INVALID", tooLargeErrorMessage: "This request is too large.",
  }));
  if (!parsed.success) throw invalid();
  return parsed.data;
}

const id = z.string().uuid();
const date = z.iso.date();
const action = z.union([
  z.object({ action: z.enum(["done", "undo"]), date }).strict(),
  z.object({ action: z.enum(["easier", "pause", "resume", "stop"]) }).strict(),
]);

async function detail(auth: HostedNativeMemberAuth, commitmentId: string, signal: AbortSignal) {
  const memberId = auth.member.id;
  const { today } = await memberToday(memberId);
  const [{ item }, facts, { reminders }] = await Promise.all([
    readCommitment(memberId, commitmentId, today, signal),
    readCommitmentFacts(memberId, signal),
    readCommitments(memberId, today, signal),
  ]);
  return commitmentDetail(item, facts, today, reminders);
}

/** POST commitments `{ idea }` */
export const start = route(async (request, auth) => {
  const { idea } = await body(request, z.object({ idea: z.string().refine(isIdea) }).strict());
  if (!isIdea(idea)) throw invalid();
  return startCommitment(auth, idea, await readCommitmentFacts(auth.member.id, request.signal), request.signal);
});

/** GET commitments/{id} */
export const read = route(async (request, auth, params) => {
  const parsed = id.safeParse(params.id);
  if (!parsed.success) throw gameNotFound();
  await getPrisma().$transaction(async (tx) => {
    await assertGameMemberAuthCurrentForRead(auth, tx);
    await assertBrowserVaultMemberAuthority({ memberId: auth.member.id, prisma: tx });
  });
  return detail(auth, parsed.data, request.signal);
});

/** POST commitments/{id} `{ action }`: the detail after it, or `{ stopped: true }`. */
export const act = route(async (request, auth, params) => {
  const parsed = id.safeParse(params.id);
  if (!parsed.success) throw gameNotFound();
  const change: Action = await body(request, action);
  const after = await actOnCommitment(auth, parsed.data, change, request.signal);
  return after ? detail(auth, parsed.data, request.signal) : { stopped: true };
});

/** POST ideas/{key} `{ action: "later" }` */
export const later = route(async (request, auth, params) => {
  const key = params.key;
  if (!isIdea(key)) throw gameNotFound();
  await body(request, z.object({ action: z.literal("later") }).strict());
  await snoozeIdea(auth, key);
  return { later: true };
});

/** POST reminders `{ on }`: the member's answer to Murph's weekly texts. */
export const reminders = route(async (request, auth) => {
  const { on } = await body(request, z.object({ on: z.boolean() }).strict());
  return setReminders(auth, on);
});

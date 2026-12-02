import "server-only";
import { createHash } from "node:crypto";
import OpenAI from "openai";
import * as z from "@murphai/contracts/zod-runtime";
import { hostedAuthRateLimitStorage } from "../better-auth/rate-limit";
import { getPrisma } from "../prisma";
import { readDoctorNameCandidates, type DoctorNameCandidate } from "./doctor-directory";
import type { DoctorQuery } from "./doctor-query";

export const DOCTOR_NAME_FIX_MODEL = "gpt-6-luna";
const FIX_MS = 4_000;
/** A pick this sure or more is the doctor; anything less is none. */
export const DOCTOR_NAME_FIX_BAR = 0.6;
/** Fixes one member can ask for in a day: only an explicit lookup that found no name asks. */
const FIXES_A_DAY = 30;
const CACHE_DAYS = 14;
const PROMPT_VERSION = "doctor-name-v1";

const answers = z.object({ answers: z.array(z.object({ type: z.literal("choice"), name: z.literal("doctor"),
  probabilities: z.array(z.object({ value: z.string(), probability: z.number().min(0).max(1) })) })).length(1) });
const cacheSchema = z.object({ version: z.literal(1), kind: z.literal("doctor_name"), name: z.string().min(1).max(160).nullable() }).strict();

/** Worth asking only for a safe, whole name (first and last, surname of 3+ letters). */
export function doctorNameFixApplies(query: DoctorQuery): boolean {
  return query.externalSafe && query.name.split(" ").length >= 2 && query.lastName.length >= 3;
}

function describe(candidate: DoctorNameCandidate): string {
  return [candidate.displayName, candidate.primarySpecialty, candidate.city, candidate.state].filter(Boolean).join(", ");
}

/**
 * One Decisions choice: which directory name the typed name meant, or none. Only the typed name and
 * public directory names, specialties and places go out. Luna can only pick a name we already have.
 */
export function doctorNameFixQuestion(typed: string, candidates: readonly DoctorNameCandidate[]) {
  return {
    model: DOCTOR_NAME_FIX_MODEL,
    input: `Someone looking for their doctor typed "${typed}", and the US doctor directory has nobody by that name. These are the closest names it has.`,
    questions: [{ type: "choice", name: "doctor",
      instructions: `Which doctor did they mean by "${typed}"? Pick none unless "${typed}" is a misspelling, nickname or short form of that doctor's name.`,
      choices: [...candidates.map((candidate, index) => ({ value: `d${index}`, description: describe(candidate) })),
        { value: "none", description: "none of these" }] }],
  };
}

/** The picked name, clear of the bar; null for none or an unsure answer; undefined when the answer is malformed. */
export function pickedDoctorName(payload: unknown, candidates: readonly DoctorNameCandidate[]): string | null | undefined {
  const parsed = answers.safeParse(payload);
  if (!parsed.success) return undefined;
  const best = parsed.data.answers[0]!.probabilities.reduce((top, item) => item.probability > top.probability ? item : top, { value: "none", probability: 0 });
  const index = /^d(\d{1,2})$/u.exec(best.value)?.[1];
  return index !== undefined && best.probability >= DOCTOR_NAME_FIX_BAR ? candidates[Number(index)]?.normalizedName ?? null : null;
}

/** Keyed by everything the answer depends on, so a changed directory or prompt asks again. */
export function doctorNameFixHash(typed: string, candidates: readonly DoctorNameCandidate[]): string {
  return createHash("sha256").update(JSON.stringify([PROMPT_VERSION, typed, candidates.map(candidate => [candidate.normalizedName, describe(candidate)])])).digest("hex");
}

/**
 * The directory name a typed name meant, for an explicit lookup that found nothing by that name.
 * Completed answers (a pick or none) are shared for two weeks; any failure is a miss and is not kept.
 */
export async function fixDoctorName(query: DoctorQuery, memberId: string, options: { client?: OpenAI } = {}): Promise<string | null> {
  if (!doctorNameFixApplies(query)) return null;
  const candidates = await readDoctorNameCandidates({ name: query.name, lastName: query.lastName, state: query.state });
  if (!candidates.length) return null;
  const known = (name: string | null) => name && candidates.some(candidate => candidate.normalizedName === name) ? name : null;
  const prisma = getPrisma(), queryHash = doctorNameFixHash(query.name, candidates), now = new Date();
  let picked: string | null | undefined;
  try {
    const cached = await prisma.clinicalDoctorLookupCache.findUnique({ where: { queryHash } });
    if (cached && cached.expiresAt > now) {
      const parsed = cacheSchema.safeParse(cached.result);
      if (parsed.success) return known(parsed.data.name);
    }
    const apiKey = process.env.OPENAI_API_KEY;
    if (!options.client && !apiKey) return null;
    const budget = await hostedAuthRateLimitStorage(prisma).consume(`clinical-doctor-name:day:${memberId}`, { max: FIXES_A_DAY, window: 86_400 });
    if (!budget.allowed) return null;
    const client = options.client ?? new OpenAI({ apiKey, maxRetries: 0, timeout: FIX_MS });
    picked = pickedDoctorName(await client.post<unknown>("/decisions", { body: doctorNameFixQuestion(query.name, candidates), timeout: FIX_MS, maxRetries: 0 }), candidates);
  } catch {
    // Provider errors may echo the typed name; do not log them or keep a transient miss.
    return null;
  }
  if (picked === undefined) return null;
  try {
    // The lookup cache's statuses: a pick is a match, none is not found.
    const status = picked ? "matched" : "not_found";
    const result = { version: 1, kind: "doctor_name", name: picked };
    const expiresAt = new Date(now.getTime() + CACHE_DAYS * 86_400_000);
    await prisma.clinicalDoctorLookupCache.upsert({ where: { queryHash }, create: { queryHash, status, result, expiresAt }, update: { status, result, expiresAt } });
  } catch {
    // A lost cache write costs one more question next time, not this answer.
  }
  return known(picked);
}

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
// v2: the answer is a corrected name to search, not one doctor's full name.
const PROMPT_VERSION = "doctor-name-v2";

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

/** Edits between two words, a swap of neighbours counting as one: "marlw" to "marlow" is 1, "vael" to "vale" is 1. */
function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => i || j));
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    rows[i]![j] = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + Number(a[i - 1] !== b[j - 1]));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i]![j] = Math.min(rows[i]![j]!, rows[i - 2]![j - 2]! + 1);
  }
  return rows[a.length]![b.length]!;
}

/**
 * The typed name with its spelling fixed from one directory name: each typed given name becomes the
 * directory's given name it spells (exactly, as a start, or within an edit or two), else the one in
 * its place (a nickname), and the typed surname becomes the directory surname. "jonathon marlw" read
 * against "jonathan q marlow" is "jonathan marlow", which finds every Jonathan Marlow, not one of them.
 */
export function correctedDoctorName(typed: string, candidate: Pick<DoctorNameCandidate, "normalizedName" | "normalizedLastName">): string {
  const surname = candidate.normalizedLastName;
  const given = candidate.normalizedName.split(" ").slice(0, -surname.split(" ").length);
  const words = typed.split(" ").slice(0, -1).map((word, index) => given.find(name => name === word)
    ?? given.find(name => name.startsWith(word) || name.length > 1 && editDistance(word, name) <= (Math.max(word.length, name.length) >= 6 ? 2 : 1))
    ?? given[index] ?? word);
  return [...words, surname].join(" ");
}

/**
 * The corrected name the answer points to, clear of the bar; null for none or an unsure answer;
 * undefined when the answer is malformed. Doctors who yield the same correction pool their
 * probability, so several Jonathan Marlows together can carry "jonathan marlow".
 */
export function pickedDoctorName(payload: unknown, candidates: readonly DoctorNameCandidate[], typed: string): string | null | undefined {
  const parsed = answers.safeParse(payload);
  if (!parsed.success) return undefined;
  const weights = new Map<string, number>();
  for (const item of parsed.data.answers[0]!.probabilities) {
    const candidate = candidates[Number(/^d(\d{1,2})$/u.exec(item.value)?.[1] ?? Number.NaN)];
    if (!candidate) continue;
    const name = correctedDoctorName(typed, candidate);
    weights.set(name, (weights.get(name) ?? 0) + item.probability);
  }
  const [name, weight] = [...weights].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] ?? [null, 0];
  return name && weight >= DOCTOR_NAME_FIX_BAR ? name : null;
}

/** Keyed by everything the answer depends on, so a changed directory or prompt asks again. */
export function doctorNameFixHash(typed: string, candidates: readonly DoctorNameCandidate[]): string {
  return createHash("sha256").update(JSON.stringify([PROMPT_VERSION, typed, candidates.map(candidate => [candidate.normalizedName, describe(candidate)])])).digest("hex");
}

/**
 * The name a typed name meant, spelled as the directory spells it, for an explicit lookup that found
 * nothing by that name. Completed answers (a pick or none) are shared for two weeks; any failure is
 * a miss and is not kept.
 */
/** A corrected name to search, with the directory's surname (which may be several words). */
export type DoctorNameFix = Pick<DoctorQuery, "name" | "lastName">;

export async function fixDoctorName(query: DoctorQuery, memberId: string, options: { client?: OpenAI } = {}): Promise<DoctorNameFix | null> {
  if (!doctorNameFixApplies(query)) return null;
  const candidates = await readDoctorNameCandidates({ name: query.name, lastName: query.lastName, state: query.state });
  if (!candidates.length) return null;
  // A correction must still come from a current candidate, and must change what is searched.
  const known = (name: string | null): DoctorNameFix | null => {
    const source = name && name !== query.name ? candidates.find(candidate => correctedDoctorName(query.name, candidate) === name) : undefined;
    return source ? { name: name!, lastName: source.normalizedLastName } : null;
  };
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
    picked = pickedDoctorName(await client.post<unknown>("/decisions", { body: doctorNameFixQuestion(query.name, candidates), timeout: FIX_MS, maxRetries: 0 }), candidates, query.name);
  } catch {
    // Provider errors may echo the typed name; do not log them or keep a transient miss.
    return null;
  }
  if (picked === undefined) return null;
  // Spelled as typed already: nothing to correct.
  if (picked === query.name) picked = null;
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

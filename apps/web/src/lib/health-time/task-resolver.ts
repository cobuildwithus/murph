import "server-only";
import { hostedAuthRateLimitStorage } from "../better-auth/rate-limit";
import { effectiveTermWords, termsForDay, type StoredTerms, type TermWords } from "../game/rules";
import { isHealthTimeEnabled } from "../health-wins/flag";
import { healthTimeTaskLookupKeys } from "../hosted-onboarding/contact-privacy-core";
import { getPrisma } from "../prisma";
import { askTaskDecision, catalogVersion, exactTask, classifyTaskResponse, type TaskResolution } from "./task-decision";
import { cleanTimeTask } from "./task-input";

export async function lookupTimeTask(text: string, memberId: string, signal: AbortSignal, cacheOnly = false): Promise<TaskResolution | null | undefined> {
  if (signal.aborted || !isHealthTimeEnabled(memberId)) return undefined;
  const exact = exactTask(text);
  if (exact) return exact;
  const db = getPrisma();
  const keys = healthTimeTaskLookupKeys(text);
  const select = { catalogVersion: true, class: true, dose: true, unit: true } as const;
  const cached = await db.healthTimeTaskDecision.findMany({
    where: { catalogVersion, lookup: { in: keys.candidates } }, select: { ...select, lookup: true },
  });
  // Prefer the current epoch if concurrent writers straddled a key rotation.
  const hit = cached.find(row => row.lookup === keys.current) ?? cached[0];
  if (signal.aborted) return undefined;
  if (hit) return { catalogVersion, class: hit.class, dose: hit.dose, unit: hit.unit };
  const apiKey = process.env.OPENAI_API_KEY;
  if (cacheOnly || !apiKey) return undefined;
  const budget = await hostedAuthRateLimitStorage(db).consume(`health-time-task:member:${memberId}`, { max: 30, window: 86_400 });
  if (!budget.allowed || signal.aborted) return undefined;
  const payload = await askTaskDecision(text, apiKey, signal);
  if (payload == null || signal.aborted) return undefined;
  const answer = classifyTaskResponse(text, payload);
  if (!answer) return answer;
  const lookup = keys.current;
  await db.healthTimeTaskDecision.createMany({ data: { ...answer, lookup }, skipDuplicates: true });
  const winner = await db.healthTimeTaskDecision.findUnique({ where: { catalogVersion_lookup: { catalogVersion, lookup } }, select });
  return signal.aborted ? undefined : winner ?? undefined;
}

export async function resolveTimeTask(raw: string, memberId: string, signal: AbortSignal, cacheOnly = false) {
  const text = cleanTimeTask(raw);
  return text ? await lookupTimeTask(text,memberId,signal,cacheOnly) ?? null : null;
}

export function creditedTaskText(game: { terms: StoredTerms; words: TermWords }, seat: number, dayIndex: number) {
  const words = effectiveTermWords(game.words, termsForDay(game.terms, dayIndex).n);
  const raw = words.tasks.find(candidate => candidate.seat === seat)?.text ?? words.defaultTask;
  return raw ? cleanTimeTask(raw) : null;
}

/** Pass authorized, opened game terms. The receipt writer must fence their revision before committing. */
export async function resolveCreditedDayTask(game: { terms: StoredTerms; words: TermWords },
  player: { seat: number; memberId: string }, dayIndex: number, signal: AbortSignal, cacheOnly = false) {
  const text = creditedTaskText(game,player.seat,dayIndex);
  return text ? await lookupTimeTask(text,player.memberId,signal,cacheOnly) ?? null : null;
}

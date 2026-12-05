import "server-only";
import { hostedAuthRateLimitStorage } from "../better-auth/rate-limit";
import { effectiveTermWords, termsForDay, type StoredTerms, type TermWords } from "../game/rules";
import { isHealthTimeEnabled } from "../health-wins/flag";
import { healthTimeTaskLookupKeys } from "../hosted-onboarding/contact-privacy-core";
import { getPrisma } from "../prisma";
import { askTaskDecision, catalogVersion, exactTask, interpretTaskDecision, type TaskResolution } from "./task-decision";
import { cleanTimeTask } from "./task-input";

export async function resolveTimeTask(raw: string, memberId: string, signal: AbortSignal, cacheOnly = false): Promise<TaskResolution | null> {
  if (signal.aborted || !isHealthTimeEnabled(memberId)) return null;
  const text = cleanTimeTask(raw);
  if (!text) return null;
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
  if (signal.aborted) return null;
  if (hit) return { catalogVersion, class: hit.class, dose: hit.dose, unit: hit.unit };
  const apiKey = process.env.OPENAI_API_KEY;
  if (cacheOnly || !apiKey) return null;
  const budget = await hostedAuthRateLimitStorage(db).consume(`health-time-task:member:${memberId}`, { max: 30, window: 86_400 });
  if (!budget.allowed || signal.aborted) return null;
  const answer = interpretTaskDecision(text, await askTaskDecision(text, apiKey, signal));
  if (!answer || signal.aborted) return null;
  const lookup = keys.current;
  await db.healthTimeTaskDecision.createMany({ data: { ...answer, lookup }, skipDuplicates: true });
  const winner = await db.healthTimeTaskDecision.findUnique({ where: { catalogVersion_lookup: { catalogVersion, lookup } }, select });
  return signal.aborted ? null : winner;
}

/** Pass authorized, opened game terms. The receipt writer must fence their revision before committing. */
export async function resolveCreditedDayTask(game: { terms: StoredTerms; words: TermWords },
  player: { seat: number; memberId: string }, dayIndex: number, signal: AbortSignal, cacheOnly = false) {
  const revision = termsForDay(game.terms, dayIndex).n;
  const words = effectiveTermWords(game.words, revision);
  const task = words.tasks.find(candidate => candidate.seat === player.seat)?.text ?? words.defaultTask;
  return task ? resolveTimeTask(task, player.memberId, signal, cacheOnly) : null;
}

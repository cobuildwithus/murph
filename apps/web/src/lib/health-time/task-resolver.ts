import "server-only";
import { hostedAuthRateLimitStorage } from "../better-auth/rate-limit";
import { effectiveTermWords, termsForDay, type StoredTerms, type TermWords } from "../game/rules";
import { isHealthEnabled } from "../health-wins/flag";
import { healthTimeTaskLookupKeys } from "../hosted-onboarding/contact-privacy-core";
import { getPrisma } from "../prisma";
import { askTaskDecision, catalogVersion, exactTask, interpretTaskDecision, type TaskResolution } from "./task-decision";
import { cleanTimeTask } from "./task-input";

const select = { catalogVersion: true, class: true, dose: true, unit: true } as const;
// Bump when prompt, thresholds, or quantity interpretation changes.
const policyKey = (digest: string) => `task-v2:${digest}`;

/** Only an admitted miss in the current catalogue may reach the provider. */
async function warmTask(text: string, lookup: string, memberId: string, signal: AbortSignal, checkAuthority?: () => Promise<void>) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return undefined;
  const db = getPrisma();
  const budget = await hostedAuthRateLimitStorage(db).consume(`health-time-task:member:${memberId}`, { max: 30, window: 86_400 });
  if (!budget.allowed || signal.aborted) return undefined;
  if (checkAuthority) await checkAuthority();
  const payload = await askTaskDecision(text, apiKey, signal);
  if (signal.aborted) return undefined;
  const answer = interpretTaskDecision(text, payload);
  if (!answer) return answer;
  await db.healthTimeTaskDecision.createMany({ data: { ...answer, lookup }, skipDuplicates: true });
  const winner = await db.healthTimeTaskDecision.findUnique({ where: { catalogVersion_lookup: { catalogVersion, lookup } }, select });
  return signal.aborted ? undefined : winner ?? undefined;
}

/** Undefined leaves settlement pending. Null is a definitive abstention. */
export async function lookupTimeTask(text: string, memberId: string, revision: string, signal: AbortSignal,
  mode: "cache-only" | "publication", checkAuthority?: () => Promise<void>): Promise<TaskResolution | null | undefined> {
  if (signal.aborted || !isHealthEnabled()) return undefined;
  const exact = exactTask(text, revision);
  if (exact) return exact;
  const keys = healthTimeTaskLookupKeys(text);
  const current = policyKey(keys.current);
  const cached = await getPrisma().healthTimeTaskDecision.findMany({
    where: { catalogVersion: revision, lookup: { in: keys.candidates.map(policyKey) } }, select: { ...select, lookup: true },
  });
  if (signal.aborted) return undefined;
  // Prefer the current epoch if concurrent writers straddled a key rotation.
  const hit = cached.find(row => row.lookup === current) ?? cached[0];
  if (hit) return { catalogVersion: hit.catalogVersion, class: hit.class, dose: hit.dose, unit: hit.unit };
  if (mode === "cache-only" || revision !== catalogVersion) return undefined;
  return warmTask(text, current, memberId, signal, checkAuthority);
}

export async function resolveTimeTask(raw: string, memberId: string, signal: AbortSignal) {
  const text = cleanTimeTask(raw);
  return text ? await lookupTimeTask(text, memberId, catalogVersion, signal, "publication") ?? null : null;
}

export function creditedTaskText(game: { terms: StoredTerms; words: TermWords }, seat: number, dayIndex: number) {
  const words = effectiveTermWords(game.words, termsForDay(game.terms, dayIndex).n);
  const raw = words.tasks.find(candidate => candidate.seat === seat)?.text ?? words.defaultTask;
  return raw ? cleanTimeTask(raw) : null;
}

/** Read authorized, opened game terms. The receipt writer fences their revision before committing. */
export async function resolveCreditedDayTask(game: { terms: StoredTerms; words: TermWords },
  player: { seat: number; memberId: string }, dayIndex: number, pinnedCatalogVersion: string, signal: AbortSignal) {
  const text = creditedTaskText(game, player.seat, dayIndex);
  return text ? await lookupTimeTask(text, player.memberId, pinnedCatalogVersion, signal, "cache-only") ?? null : null;
}

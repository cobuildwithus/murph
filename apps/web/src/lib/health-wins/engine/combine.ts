import { formatWinDate } from "./shared";
import type { CardSpec } from "./types";

/** One Combine test as shared. A percentile only from average up, a label (`Top 5%`) from the 60th. */
export interface CombineCardTest {
  key: string;
  title: string;
  value: number;
  unit: string;
  percentile?: number;
  label?: string;
}

export type CombinePart = "strength" | "movement";

/** Pictures only: no app build draws these, so their look can change with a server deploy. */
export interface CombineCharts {
  combine:
    | { type: "combine_shape"; rank: { percentile: number; label: string } | null; against: string | null; tests: CombineCardTest[] }
    | { type: "combine_tests"; part: CombinePart; against: string | null; tests: CombineCardTest[] };
}

export interface CombineShareSession {
  id: string;
  date: string;
  tests: readonly (CombineCardTest & { part: CombinePart })[];
  rank: { percentile: number; label: string } | null;
  /** "men of similar age": who the ranks compare with, never the age band itself. */
  against: string | null;
}

type CombineCard = Extract<CardSpec, { kind: "combine" }>;
const partTitles = { strength: "Strength", movement: "Movement" } satisfies Record<CombinePart, string>;
const tips = ["Which test was hardest?", "Who wants to try it?"];

const plural = (n: number, word: string) => n === 1 ? word : `${word}s`;

/** Only these fields leave in a shared card. A rank below average stays with the member. */
function shared({ key, title, value, unit, percentile, label }: CombineShareSession["tests"][number]): CombineCardTest {
  const ranked = percentile !== undefined && percentile >= 50;
  return { key, title, value, unit, ...(ranked ? { percentile } : {}), ...(ranked && label !== undefined ? { label } : {}) };
}

/** The cover, then Strength and Movement when the session has tests in them. */
export function buildCombineCards(session: CombineShareSession, today: string): CombineCard[] {
  const when = formatWinDate(session.date, today);
  const source_note = session.against
    ? `Murph Combine, ${when}. Ranks compare with published norms for ${session.against}.`
    : `Murph Combine, ${when}.`;
  const tests = session.tests.map(shared);
  const base = { kind: "combine" as const, filter: "Fitness" as const, theme: "fitness" as const, source_note, share: { caption_tips: tips } };
  const { rank, against } = session;
  const cards: CombineCard[] = [{
    ...base,
    id: `combine:${session.id}:shape`,
    title: rank ? { number: rank.label, measure: "Murph Combine" } : { number: String(tests.length), measure: plural(tests.length, "Combine test") },
    subtitle: rank && against ? `vs ${against}` : `Murph Combine · ${when}`,
    chart: { type: "combine_shape", rank, against, tests },
  }];
  for (const part of ["strength", "movement"] as const) {
    const rows = session.tests.filter(test => test.part === part).map(shared);
    if (!rows.length) continue;
    const best = rows.filter(test => test.label !== undefined).sort((a, b) => (b.percentile ?? 0) - (a.percentile ?? 0))[0];
    cards.push({
      ...base,
      id: `combine:${session.id}:${part}`,
      title: best?.label ? { number: best.label, measure: best.title } : { number: String(rows.length), measure: plural(rows.length, `${part} test`) },
      subtitle: `${partTitles[part]} · Murph Combine`,
      chart: { type: "combine_tests", part, against, tests: rows },
    });
  }
  return cards;
}

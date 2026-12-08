import "server-only";
import type { Prisma } from "@prisma/client";
import * as z from "@murphai/contracts/zod-runtime";
import { openHealthTextsOrNull } from "../health-wins/crypto";
import { getPrisma } from "../prisma";
import type { Bundle } from "./contract";
import { MODEL_VERSION } from "./engine";
import { offset } from "./engine/model";

type AgeDetail = NonNullable<Bundle["age"]>;
type Point = AgeDetail["history"][number];
// The chart's year, as the reconstructed line uses it: 52 weeks back from today.
const WINDOW = 364;
const pointSchema = z.object({ date: z.iso.date(), age: z.number(), real: z.number() });

export function mondayOf(date: string) {
  return offset(date, -((new Date(date).getUTCDay() + 6) % 7));
}

function binding(memberId: string, weekStart: string) {
  return { memberId, table: "health_age_week", rowId: weekStart, field: "point" } as const;
}

function readPoint(text: string | null) {
  if (text === null) return null;
  try {
    const parsed = pointSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/**
 * The saved weeks before this one. At most 52 fall in the chart's year, so a 53rd row
 * shows saving began before it. Opens only the rows in the year, in one batch.
 */
async function readShownWeeks(memberId: string, asOf: string, signal: AbortSignal) {
  const rows = await getPrisma().healthAgeWeek.findMany({
    where: { memberId, weekStart: { lt: mondayOf(asOf) } },
    orderBy: { weekStart: "desc" },
    take: 53,
    select: { weekStart: true, pointEncrypted: true },
  });
  const recent = rows.filter((row) => row.weekStart >= mondayOf(offset(asOf, -WINDOW))).reverse();
  const texts = recent.length
    ? await openHealthTextsOrNull(
        recent.map((row) => ({ ...binding(memberId, row.weekStart), value: row.pointEncrypted })),
        signal,
      )
    : [];
  const points = texts.flatMap((text) => readPoint(text) ?? []);
  if (points.length < recent.length)
    console.warn("Unreadable saved age weeks omitted from the chart.", { count: recent.length - points.length });
  return { since: rows.at(-1)?.weekStart, points };
}

function day(date: string, asOf: string) {
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    ...(date.slice(0, 4) !== asOf.slice(0, 4) && { year: "numeric" }),
    timeZone: "UTC",
  }).format(new Date(date));
}

/**
 * Each week shows Murph's last estimate that week, so a model update stays a step. Only weeks
 * before the member's first saved week keep the reconstructed line, marked as such.
 */
function shownHistory(
  age: AgeDetail,
  shown: Awaited<ReturnType<typeof readShownWeeks>>,
  asOf: string,
): AgeDetail {
  const saved: Point[] = [
    ...shown.points.filter((point) => point.date >= offset(asOf, -WINDOW)),
    { date: asOf, age: age.value, real: age.real },
  ];
  const first = shown.since ?? mondayOf(asOf);
  const earlier = age.history
    .filter((point) => point.date < first)
    .map((point) => ({ ...point, reconstructed: true as const }));
  return {
    ...age,
    history: [...earlier, ...saved],
    historyLabel: earlier.length
      ? `From ${day(saved[0].date, asOf)}, each week shows Murph's last estimate for that week. Earlier weeks are recalculated with the current model.`
      : "Each week shows Murph's last estimate for that week.",
  };
}

/** Puts the saved weeks into a ready view. Returns this week's point to seal with it, or nothing. */
export async function withShownWeeks(memberId: string, views: Bundle, asOf: string, signal: AbortSignal) {
  if (views.you.state !== "ready" || !views.age) return [];
  views.age = shownHistory(views.age, await readShownWeeks(memberId, asOf, signal), asOf);
  return [{ ...binding(memberId, mondayOf(asOf)), value: JSON.stringify(views.age.history.at(-1)) }];
}

/** Only the cache publication winner calls this, inside its transaction, so the row matches the served view. */
export async function saveShownWeeks(
  tx: Prisma.TransactionClient,
  weeks: ReturnType<typeof binding>[],
  sealed: string[],
) {
  for (const [i, week] of weeks.entries()) {
    const data = { modelVersion: MODEL_VERSION, pointEncrypted: sealed[i] };
    await tx.healthAgeWeek.upsert({
      where: { memberId_weekStart: { memberId: week.memberId, weekStart: week.rowId } },
      create: { memberId: week.memberId, weekStart: week.rowId, ...data },
      update: data,
    });
  }
}

import "server-only";
import { toLocalDayKey } from "@murphai/contracts";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import type { GameSchedule } from "../game/contract";
import { openGameTexts } from "../game/crypto";
import { parseStoredTerms, parseTermWords, termsForDay } from "../game/rules";
import { gameLocalDate, weekdayOf } from "../game/time";
import { distance, offset } from "../health-you/engine/model";
import { getPrisma } from "../prisma";
import { isStrength, occurrenceId, type Candidate } from "./earning-week";
import { exactTask, type TaskResolution } from "./task-decision";
import { creditedTaskText, lookupTimeTask } from "./task-resolver";

type Source = { gameId: string; seat: number; joined: Date; leftAt: Date | null; zone: string; first: string; length: number;
  status: string; terms: Prisma.JsonValue; encrypted: string; owner: string };
type Photo = { id: string; gameId: string; idx: number; at: Date; media: string[] };
type Mode = "event" | "publication" | "cards";
type Tx = Prisma.TransactionClient;

async function sources(db: Tx, member: string, week: string, lock: boolean, mode: Mode, gameId?: string, entryId?: string) {
  const end = offset(week, mode === "cards" ? 8 : 6);
  const from = mode === "cards" ? offset(week,-2) : week;
  const games = await db.$queryRaw<Source[]>`
    SELECT g.id AS "gameId", p.seat, p.joined_at AS joined, p.left_at AS "leftAt", p.time_zone AS zone,
      to_char(p.day_one,'YYYY-MM-DD') AS first, g.length_days AS length, g.status, g.terms,
      g.terms_words_encrypted AS encrypted, g.words_owner_member_id AS owner
    FROM game_player p JOIN game g ON g.id=p.game_id
    WHERE p.member_id=${member} AND p.joined_at IS NOT NULL AND p.time_zone IS NOT NULL
      ${mode === "cards" ? Prisma.sql`AND p.left_at IS NULL AND g.status='live'` : Prisma.empty}
      ${gameId ? Prisma.sql`AND g.id=${gameId}` : Prisma.empty}
      AND p.day_one <= ${end}::date AND p.day_one + g.length_days > ${from}::date
    ORDER BY p.joined_at, g.id LIMIT 101 ${lock ? Prisma.sql`FOR SHARE OF g,p` : Prisma.empty}`;
  if (games.length > 100) throw Error("Time games exceed the read limit.");
  const photos = mode === "cards" || !games.length ? [] : await db.$queryRaw<Photo[]>`
    WITH candidates AS MATERIALIZED (SELECT e.id, e.game_id AS "gameId", e.day_index AS idx, e.received_at AS at, e.media_keys AS media
    FROM game_entry e JOIN game_player p USING (game_id,member_id)
    WHERE e.member_id=${member} AND e.game_id IN (${Prisma.join(games.map(g => g.gameId))})
      ${entryId ? Prisma.sql`AND e.id=${entryId}` : Prisma.empty}
      AND p.day_one + e.day_index BETWEEN ${week}::date AND ${end}::date
      AND e.attempt > 0 AND e.kind='photo' AND e.incomplete IS NOT TRUE AND e.withdrawn_at IS NULL
      AND cardinality(e.media_keys)>0
    ), first_use AS (
      SELECT DISTINCT ON (k) k, e.id FROM game_entry e CROSS JOIN LATERAL unnest(e.media_keys) k
      WHERE e.member_id=${member} AND e.media_keys && ARRAY(SELECT unnest(media) FROM candidates)
      ORDER BY k,e.received_at,e.id
    )
    SELECT * FROM candidates c WHERE NOT EXISTS (
      SELECT 1 FROM first_use f WHERE f.k=ANY(c.media) AND f.id<>c.id
    ) ORDER BY at,id LIMIT 1401`;
  if (photos.length > 1400) throw Error("Time photos exceed the read limit.");
  return { games, photos };
}

export type GameTaskSchedule = { schedule: GameSchedule; lengthDays: number };

function weeklyGameSchedule({ schedule, lengthDays }: GameTaskSchedule) {
  if ("days" in schedule) return { schedule_days: schedule.days.length };
  // A count over a multi-week game does not prescribe a weekly frequency.
  return lengthDays <= 7 ? { schedule_days: schedule.count } : {};
}

export function explicitRunPlan(text: string) {
  const explicit = /^run(?: for)? (\d+(?:\.\d+)?) (?:minutes?|min) at (\d+(?:\.\d+)?) (mph|km\/h)$/u.exec(text);
  if (explicit) {
    const dose = Number(explicit[1]), mps = Number(explicit[2]) * (explicit[3] === "mph" ? .44704 : 1/3.6);
    if (dose >= 1 && dose <= 480 && mps > 0 && mps <= 30/3.6)
      return { kind: "running", dose, distanceM: dose*60*mps };
  }
  return null;
}

export function resolvedGamePlan(task: TaskResolution, game?: GameTaskSchedule) {
  if (isStrength(task.class)) return { kind: task.class, dose: 1, ...(game && weeklyGameSchedule(game)) };
  if (task.class === "running" && task.dose !== null) return { kind: task.class, dose: task.dose };
  return null;
}

export async function weekGames(member: string, week: string, signal: AbortSignal, mode: Mode, gameId?: string, entryId?: string) {
  const data = await sources(getPrisma(), member, week, false, mode, gameId, entryId);
  const plain = await openGameTexts(data.games.map(g => ({ memberId: g.owner, table: "game", rowId: g.gameId,
    field: "terms_words", value: g.encrypted })), signal);
  const games = data.games.map((g,i) => ({ ...g, terms: parseStoredTerms(g.terms), words: parseTermWords(plain[i]!) }));
  const byId = new Map(games.map(g => [g.gameId, g]));
  type Game = typeof games[number];
  const memo = new Map<string, ReturnType<typeof lookupTimeTask>>();
  function task(g: Game, idx: number, catalogVersion: string) {
    const text = creditedTaskText(g,g.seat,idx);
    if (!text) return null;
    const exact = exactTask(text, catalogVersion);
    if (exact) return exact;
    const key = JSON.stringify([catalogVersion, text]);
    const hit = memo.get(key);
    if (hit) return hit;
    if (mode === "cards" && memo.size >= 4) return undefined;
    const pending = lookupTimeTask(text, member, catalogVersion, signal, mode === "publication" ? "publication" : "cache-only");
    memo.set(key,pending);
    return pending;
  }
  async function scheduledTask(g: Game, date: string, catalogVersion: string): Promise<{ kind:string; idx:number; dose:number; schedule_days?:number; distanceM?:number } | null | undefined> {
    const idx = distance(date, g.first);
    if (idx < 0 || idx >= g.length || date < gameLocalDate(g.joined, g.zone)) return null;
    if (termsForDay(g.terms,idx).checkInKind === "heart_rate") return null;
    if (mode === "cards") {
      const run = explicitRunPlan(creditedTaskText(g,g.seat,idx) ?? "");
      if (run) return { ...run, idx };
    }
    const resolved = await task(g, idx, catalogVersion);
    if (resolved === undefined) return undefined;
    if (!resolved || (mode !== "cards" && !isStrength(resolved.class))) return null;
    const plan = resolvedGamePlan(resolved, { schedule: termsForDay(g.terms, idx).schedule, lengthDays: g.length });
    return plan && { ...plan, idx };
  }
  return {
    async primarySchedule(catalogVersion: string) {
      for (const g of games) {
        if (gameLocalDate(g.joined,g.zone) > week || (g.leftAt && gameLocalDate(g.leftAt,g.zone) < week)) continue;
        const match = await scheduledTask(g, week, catalogVersion);
        if (match?.schedule_days) return { days: match.schedule_days, key: g.gameId + "/" + termsForDay(g.terms, match.idx).n };
      }
    },
    async cards(clock: Date, catalogForDay: (day: string) => string | undefined) {
      const cards = [];
      for (const g of games) {
        const date = gameLocalDate(clock, g.zone);
        const revision = catalogForDay(date);
        const match = revision && await scheduledTask(g, date, revision);
        const rule = match && termsForDay(g.terms, match.idx).schedule;
        const scheduled = rule && ("count" in rule || rule.days.includes(weekdayOf(date)));
        cards.push({ gameId: g.gameId, plan: scheduled && match ? { ...match, day: date } : null });
      }
      return cards;
    },
    async photos(clock: Date, catalogVersion: string, eligible: (day: string) => boolean) {
      const candidates: Candidate[] = [];
      let unresolved = false;
      for (const p of data.photos) {
        const g = byId.get(p.gameId)!;
        const date = offset(g.first, p.idx);
        const received = toLocalDayKey(p.at,g.zone);
        if (p.at > clock || p.at < g.joined || (g.leftAt && p.at >= g.leftAt) || !eligible(date)) continue;
        if (received < date || received > offset(date,2)) continue;
        const match = await scheduledTask(g, date, catalogVersion);
        if (match === undefined) unresolved = true;
        if (!match) continue;
        const mediaKey = createHash("sha256").update(JSON.stringify([...p.media].sort())).digest("hex");
        const revision = createHash("sha256").update(JSON.stringify([
          p.id, p.at.toISOString(), mediaKey, g.gameId, g.seat, g.joined.toISOString(), date, g.terms, g.encrypted, match.kind,
        ])).digest("hex");
        candidates.push({ sourceKind: "game_photo", observedAt: p.at.toISOString(), sourceId: p.id, revision, action: {
          kind: match.kind, id: occurrenceId(match.kind, date), day: date, received, dose: 1,
          ...(match.schedule_days && { schedule_days: match.schedule_days }),
          // Launch policy accepts the credited participant photo as attestation of the resolved strength task.
          proof: "photo", photo_key: mediaKey, eligible_on_day: true, complete: true, identity_resolved: true,
          own_joined: true, matched: true, credited: true, movement_visible: true, strength_purpose: true, unique_photo: true,
        } });
      }
      return { candidates, unresolved };
    },
    async unchanged(tx: Tx) {
      return JSON.stringify(await sources(tx, member, week, true, mode, gameId, entryId)) === JSON.stringify(data);
    },
  };
}

import "server-only";
import { toLocalDayKey } from "@murphai/contracts";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { openGameTexts } from "../game/crypto";
import { parseStoredTerms, parseTermWords, termsForDay } from "../game/rules";
import { gameLocalDate, weekdayOf } from "../game/time";
import { distance, offset } from "../health-you/engine/model";
import { getPrisma } from "../prisma";
import { isStrength, occurrenceId, type Candidate } from "./earning-week";
import { resolveCreditedDayTask } from "./task-resolver";

type Source = { gameId: string; seat: number; joined: Date; zone: string; first: string; length: number;
  status: string; terms: Prisma.JsonValue; encrypted: string; owner: string };
type Photo = { id: string; gameId: string; idx: number; at: Date; media: string[] };
type Tx = Prisma.TransactionClient;

async function sources(db: Tx, member: string, week: string, lock: boolean, includePhotos: boolean) {
  const end = offset(week, 6);
  const games = await db.$queryRaw<Source[]>`
    SELECT g.id AS "gameId", p.seat, p.joined_at AS joined, p.time_zone AS zone,
      to_char(p.day_one,'YYYY-MM-DD') AS first, g.length_days AS length, g.status, g.terms,
      g.terms_words_encrypted AS encrypted, g.words_owner_member_id AS owner
    FROM game_player p JOIN game g ON g.id=p.game_id
    WHERE p.member_id=${member} AND p.joined_at IS NOT NULL AND p.left_at IS NULL AND p.time_zone IS NOT NULL
      AND g.status IN ('live','settled') AND p.day_one <= ${end}::date AND p.day_one + g.length_days > ${week}::date
    ORDER BY p.joined_at, g.id LIMIT 101 ${lock ? Prisma.sql`FOR SHARE OF g,p` : Prisma.empty}`;
  if (games.length > 100) throw Error("Time games exceed the read limit.");
  const photos = !includePhotos || !games.length ? [] : await db.$queryRaw<Photo[]>`
    SELECT e.id, e.game_id AS "gameId", e.day_index AS idx, e.received_at AS at, e.media_keys AS media
    FROM game_entry e JOIN game_player p USING (game_id,member_id)
    WHERE e.member_id=${member} AND e.game_id IN (${Prisma.join(games.map(g => g.gameId))})
      AND p.day_one + e.day_index BETWEEN ${week}::date AND ${end}::date
      AND e.attempt > 0 AND e.kind='photo' AND e.incomplete IS NOT TRUE AND e.withdrawn_at IS NULL
      AND cardinality(e.media_keys)>0
      AND NOT EXISTS (SELECT 1 FROM game_entry other WHERE other.member_id=e.member_id
        AND (other.received_at,other.id)<(e.received_at,e.id) AND other.media_keys && e.media_keys)
    ORDER BY e.received_at,e.id LIMIT 1401`;
  if (photos.length > 1400) throw Error("Time photos exceed the read limit.");
  return { games, photos };
}

export async function weekGames(member: string, week: string, signal: AbortSignal, mode: "event" | "publication" | "cards") {
  const data = await sources(getPrisma(), member, week, false, mode !== "cards");
  const plain = await openGameTexts(data.games.map(g => ({ memberId: g.owner, table: "game", rowId: g.gameId,
    field: "terms_words", value: g.encrypted })), signal);
  const games = data.games.map((g,i) => ({ ...g, terms: parseStoredTerms(g.terms), words: parseTermWords(plain[i]!) }));
  const byId = new Map(games.map(g => [g.gameId, g]));
  type Game = typeof games[number];
  const memo = new Map<string, ReturnType<typeof resolveCreditedDayTask>>();
  function task(g: Game, idx: number) {
    const version = termsForDay(g.terms, idx);
    const key = JSON.stringify([g.gameId,version.n]);
    let pending = memo.get(key);
    if (!pending) {
      pending = resolveCreditedDayTask(g, { seat: g.seat, memberId: member }, idx, signal, mode !== "publication");
      memo.set(key, pending);
    }
    return pending;
  }
  function schedule(g: Game, idx: number) {
    const { schedule } = termsForDay(g.terms, idx);
    if ("days" in schedule) return schedule.days.length;
    // A count over a multi-week game does not prescribe a weekly frequency.
    return g.length <= 7 ? schedule.count : undefined;
  }
  async function strength(g: Game, date: string) {
    const idx = distance(date, g.first);
    if (idx < 0 || idx >= g.length || date < gameLocalDate(g.joined, g.zone)) return null;
    const resolved = await task(g, idx);
    return resolved && isStrength(resolved.class) ? { kind: resolved.class, idx, schedule_days: schedule(g, idx) } : null;
  }
  return {
    async primarySchedule() {
      for (const g of games) {
        if (toLocalDayKey(g.joined, g.zone) > week) continue;
        const match = await strength(g, week);
        if (match?.schedule_days) return { days: match.schedule_days, key: g.gameId + "/" + termsForDay(g.terms, match.idx).n };
      }
    },
    async cards(clock: Date) {
      return Promise.all(games.filter(g => g.status === "live").map(async g => {
        const date = gameLocalDate(clock, g.zone), match = await strength(g, date);
        const rule = match && termsForDay(g.terms, match.idx).schedule;
        const scheduled = rule && ("count" in rule || rule.days.includes(weekdayOf(date)));
        return { gameId: g.gameId, plan: scheduled && match ? { ...match, day: date } : null };
      }));
    },
    async photos(zone: string, clock: Date, eligible: (day: string) => boolean) {
      const candidates: Candidate[] = [];
      for (const p of data.photos) {
        const g = byId.get(p.gameId)!;
        const date = offset(g.first, p.idx);
        if (p.at > clock || p.at < g.joined || !eligible(date)) continue;
        const match = await strength(g, date);
        if (!match) continue;
        const mediaKey = createHash("sha256").update(JSON.stringify([...p.media].sort())).digest("hex");
        const revision = createHash("sha256").update(JSON.stringify([
          p.id, p.at.toISOString(), mediaKey, g.gameId, g.seat, g.joined.toISOString(), date, g.terms, g.encrypted, match.kind,
        ])).digest("hex");
        candidates.push({ sourceKind: "game_photo", sourceId: p.id, revision, action: {
          kind: match.kind, id: occurrenceId(match.kind, date), day: date, received: toLocalDayKey(p.at, zone), dose: 1,
          ...(match.schedule_days && { schedule_days: match.schedule_days }),
          // Launch policy accepts the credited participant photo as attestation of the resolved strength task.
          proof: "photo", photo_key: mediaKey, eligible_on_day: true, complete: true, identity_resolved: true,
          own_joined: true, matched: true, credited: true, movement_visible: true, strength_purpose: true, unique_photo: true,
        } });
      }
      return candidates;
    },
    async unchanged(tx: Tx) {
      return JSON.stringify(await sources(tx, member, week, true, true)) === JSON.stringify(data);
    },
  };
}

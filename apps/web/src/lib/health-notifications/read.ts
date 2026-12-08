import "server-only";
import type { Prisma } from "@prisma/client";
import type { HostedNativeMemberAuth } from "../better-auth/native-auth";
import type { ClientUnits } from "../companion/client-info";
import { readGameVerifiedContacts, verifiedGameContactKeys } from "../game/audience";
import { openGameTexts } from "../game/crypto";
import { assertGameMemberAuthCurrentTx } from "../game/http/auth";
import { parseTermWords } from "../game/rules";
import { gameMediaUrl, stakeItem } from "../game/views";
import { assertBrowserVaultMemberAuthority } from "../browser-vault/authority";
import { factorInfo } from "../health-profile/factors";
import { workingFactor } from "../health-profile/storage";
import { isHealthEnabled } from "../health-wins/flag";
import { assertPrivateHealthAuthority, withInputAuthority } from "../health-wins/input-authority";
import { getPrisma } from "../prisma";
import { ownEvents, type OwnEvent } from "./private";
import { socialRows, type SocialRow } from "./social";

type Person = { memberId: string; firstName: string; avatarUrl: string | null };
const order = (a: { at: string; id: string }, b: { at: string; id: string }) =>
  b.at.localeCompare(a.at) || a.id.localeCompare(b.id);

export async function advanceMark(auth: HostedNativeMemberAuth, through: Date) {
  const member = auth.member.id;
  const ceiling = new Date();
  await getPrisma().$transaction(async tx => {
    await assertGameMemberAuthCurrentTx(auth, tx);
    await assertBrowserVaultMemberAuthority({ memberId: member, prisma: tx });
    await tx.$executeRaw`INSERT INTO health_notification_read (member_id, through)
      VALUES (${member}, least(${through}::timestamptz, greatest(statement_timestamp(), ${ceiling}::timestamptz)))
      ON CONFLICT (member_id) DO UPDATE SET through = excluded.through
      WHERE health_notification_read.through < excluded.through`;
  });
}

async function identities(db: Prisma.TransactionClient, rows: SocialRow[], signal: AbortSignal) {
  const ids = [...new Set(rows.flatMap(row => row.actors))];
  const profiles = ids.length ? await db.gameProfile.findMany({ where: { memberId: { in: ids } },
    select: { memberId: true, firstNameEncrypted: true, photoKey: true } }) : [];
  const names = await openGameTexts(profiles.map(p => ({ table: "game_profile", field: "first_name",
    rowId: p.memberId, memberId: p.memberId, value: p.firstNameEncrypted })), signal);
  return new Map(profiles.map((p, i) => [p.memberId, { memberId: p.memberId,
    firstName: names[i] || "A friend", avatarUrl: p.photoKey ? gameMediaUrl(p.photoKey) : null }]));
}

async function inviteTokens(db: Prisma.TransactionClient, rows: SocialRow[], signal: AbortSignal) {
  const ids = rows.filter(r => r.kind === "challenge").map(r => r.target);
  const games = ids.length ? await db.game.findMany({ where: { id: { in: ids } },
    select: { id: true, wordsOwnerMemberId: true, inviteTokenEncrypted: true } }) : [];
  const values = await openGameTexts(games.map(g => ({ table: "game", field: "invite_token", memberId: g.wordsOwnerMemberId,
    rowId: g.id, value: g.inviteTokenEncrypted })), signal);
  return new Map(games.map((g, i) => [g.id, values[i]]));
}

/** Each ticket's prize or dare, by ticket id, from its game's sealed words. Words that don't open or
 * parse leave that game's tickets unnamed rather than failing the list. */
async function ticketItems(db: Prisma.TransactionClient, rows: SocialRow[], signal: AbortSignal) {
  const ids = rows.filter(r => r.kind === "ticket").map(r => r.target);
  const tickets = ids.length ? await db.gameTicket.findMany({ where: { id: { in: ids } },
    select: { id: true, stakeKey: true, game: { select: { id: true, wordsOwnerMemberId: true, termsWordsEncrypted: true } } } }) : [];
  const games = [...new Map(tickets.map(t => [t.game.id, t.game])).values()];
  const plain = await openGameTexts(games.map(g => ({ table: "game", field: "terms_words", memberId: g.wordsOwnerMemberId,
    rowId: g.id, value: g.termsWordsEncrypted })), signal, "return-null");
  const words = new Map(games.map((g, i) => {
    try { return [g.id, plain[i] ? parseTermWords(plain[i]) : null]; } catch { return [g.id, null]; }
  }));
  return new Map(tickets.map(t => {
    const found = words.get(t.game.id);
    return [t.id, found ? stakeItem(found, t.stakeKey) : ""];
  }));
}

const ITEM_LIMIT = 40;
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

/** A ticket's prize as its row quotes it: capitalized like the ticket prints it, and past 40
 * characters cut at the last whole word before an ellipsis. Empty when there is none. */
export function ticketItemQuote(item: string): string {
  const text = item.replace(/\s+/gu, " ").trim();
  if (!text) return "";
  // "iPhone case" keeps its small i, as on the ticket.
  const first = text.split(" ")[0]!;
  const titled = /\p{Lu}/u.test(first.slice(1)) ? text : text[0]!.toUpperCase() + text.slice(1);
  const chars = Array.from(graphemes.segment(titled), part => part.segment);
  if (chars.length <= ITEM_LIMIT) return `"${titled}"`;
  const space = chars.slice(0, ITEM_LIMIT + 1).lastIndexOf(" ");
  const kept = chars.slice(0, space > 0 ? space : ITEM_LIMIT).join("").replace(/[\s,.;:!?-]+$/u, "");
  return `"${kept}…"`;
}

function ticketText(row: SocialRow, item: string) {
  const quote = ticketItemQuote(item);
  if (row.owed) return quote ? `earned ${quote} from you.` : "earned a ticket from you.";
  return `${row.count === 1 ? "owes" : "owe"} you ${quote || "a ticket"}.`;
}

function socialNote(row: SocialRow, member: string, mark: Date, people: Map<string, Person>, invites: Map<string, string | null>, items: Map<string, string>) {
  const actors = row.actors.flatMap(id => people.get(id) ?? []);
  if (!actors.length) return null;
  const lead = actors[0].firstName + (row.count > 1 ? ` and ${row.count - 1} other${row.count === 2 ? "" : "s"}` : "");
  const base = { kind: row.kind, id: row.id, at: row.at.toISOString(), unread: row.at > mark,
    actors, actorCount: row.count, lead };
  switch (row.kind) {
    case "cheer": case "reply": case "comment":
      return { ...base, text: row.kind === "cheer" ? "cheered your post." : row.kind === "reply" ? "replied to your comment." : "commented on your post.",
        thumb: { kind: "post", postId: row.target }, open: { kind: "post", postId: row.target } };
    case "workingOnCheer": {
      const factor = workingFactor(member, row.target);
      if (!factor) return null;
      const open = { kind: "workingOn", factor };
      return { ...base, text: `cheered your work on ${factorInfo[factor].title.toLowerCase()}.`, open, thumb: open };
    }
    case "ticket":
      return { ...base, text: ticketText(row, items.get(row.target) ?? ""), thumb: { kind: "ticket" }, open: { kind: "tickets" } };
    case "joined":
      return { ...base, text: "joined your game.", open: { kind: "game", gameId: row.target } };
    case "challenge": {
      const token = invites.get(row.target);
      return token ? { ...base, text: "invited you to a challenge.", open: { kind: "invite", token },
        action: { kind: "join", label: "Join", gameId: row.target, inviteToken: token } } : null;
    }
  }
}

function ownNote(e: OwnEvent, mark: Date) {
  const base = { id: e.kind === "milestone" ? e.key : e.kind + ":" + (e.eventId ?? e.key), kind: e.kind, at: e.at.toISOString(),
    unread: !e.seen && e.at > mark, actors: [], actorCount: 0, lead: e.kind === "ageChange" ? "Your" : "You", text: e.text };
  if (e.kind === "ageChange") return { ...base, open: { kind: "health" } };
  if (e.kind === "winReady") return { ...base, action: { kind: "post", label: "Post", winId: e.key } };
  const key = e.key.slice("milestone:".length);
  return { ...base, thumb: { kind: "medal", art: e.art }, open: { kind: "milestone", key },
    action: { kind: "post", label: "Post", milestoneKey: key } };
}

export async function readNotifications(auth: HostedNativeMemberAuth, signal: AbortSignal, units: ClientUnits, countOnly = false) {
  const db = getPrisma(), member = auth.member.id;
  return withInputAuthority(() => assertPrivateHealthAuthority(auth), async () => {
    const [profile, contacts] = await Promise.all([
      db.gameProfile.findUnique({ where: { memberId: member }, select: { timeZone: true } }), readGameVerifiedContacts(member),
    ]);
    if (!profile) return countOnly ? { unread: 0 } : { unread: 0, highlights: [], items: [] };
    const now = new Date(), from = new Date(now.getTime() - 30 * 86400000);
    const social = async () => (await socialRows(member, from, now, profile.timeZone,
      contacts.length ? await verifiedGameContactKeys(db, member, contacts) : [], isHealthEnabled()))
      .filter(row => row.kind !== "workingOnCheer" || Boolean(workingFactor(member, row.target)));
    const [rows, own] = await Promise.all([social(), ownEvents(member, profile.timeZone, from, now, signal, units, countOnly)]);
    const page = rows.slice(0, 80);
    const [people, invites, items] = countOnly ? [new Map<string, Person>(), new Map<string, string | null>(), new Map<string, string>()]
      : await Promise.all([identities(db, page, signal), inviteTokens(db, page, signal), ticketItems(db, page, signal)]);
    // A hide, departure, or consent change during name decryption also removes the actor from the count.
    const current = !countOnly && rows.length ? await social() : rows;
    const read = await db.healthNotificationRead.findUnique({ where: { memberId: member } });
    const mark = read?.through ?? new Date(0);
    const ownUnread = own.filter(e => !e.seen && e.at > mark).length;
    if (countOnly) return { unread: Math.min(99, current.filter(r => r.at > mark).length + ownUnread) };
    const personal = own.map(e => ownNote(e, mark));
    const socialNotes = current.slice(0, 80).flatMap(row => socialNote(row, member, mark, people, invites, items) ?? []);
    const socialUnread = socialNotes.filter(note => note.unread).length + current.slice(80).filter(r => r.at > mark).length;
    return { unread: Math.min(99, socialUnread + ownUnread), highlights: personal.filter(e => e.kind !== "ageChange").sort(order).slice(0, 3),
      items: [...socialNotes, ...personal.filter(e => e.kind === "ageChange")].sort(order).slice(0, 80) };
  });
}

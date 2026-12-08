import { normalizeGameText as words } from "./text";
import { isStrictIsoDate, normalizeIanaTimeZone } from "@murphai/contracts";

import {
  GAME_ACTIVITIES,
  GAME_ENTRY_KINDS,
  GAME_CHECK_IN_KINDS,
  GAME_REPORT_ABOUT,
  GAME_REPORT_REASONS,
  GAME_STAKE_KINDS,
  GAME_WEEKDAYS,
  type GameCommand,
  type AcceptInviteBody,
  type GameInviteRecipient,
  type GameInviteTargetInput,
  type GameChange,
  type GameInviteeLabel,
  type GameSchedule,
  type GameStake,
  type GameTask,
} from "./contract";
import { isGameMediaKey } from "./media";
import { parseGameEntryData } from "./entry-data";
import { isRecord } from "../primitives";
import { GAME_MIN_LENGTH_DAYS, GAME_MAX_LENGTH_DAYS, reject, validNewStakes, type GameTerms } from "./rules";

export type { GameTerms } from "./rules";
export type { GameCommand } from "./contract";
export type GameInviteTarget = GameInviteTargetInput;

/**
 * The one validator for game commands, shared by the app's routes and
 * Murph's tools: any value in, a typed command with trimmed words, a
 * normalized time zone and no extra fields out. Game rules (seats, schedules
 * against the game's length, who may post when) stay in rules.ts.
 */
export function parseGameCommand(value: unknown): GameCommand {
  const input = record(value, "command");
  const idOnly = idOnlyCommand(input);
  if (idOnly) return idOnly;
  switch (input.type) {
    case "replyToPost":
      return replyToPost(input);
    case "challenge":
      return { type: "challenge", gameId: clientId(input.gameId, "gameId"), entryId: clientId(input.entryId, "entryId") };
    case "editTerms":
      return { type: "editTerms", gameId: clientId(input.gameId, "gameId"), expectedTermsVersion: integer(input.expectedTermsVersion, "expectedTermsVersion", 1),
        ...(input.proposalId === undefined ? {} : { proposalId: clientId(input.proposalId, "proposalId") }), terms: terms(record(input.terms, "terms")) };
    case "setDayCompletion":
      return dayCompletion(input);
    case "proposeChange":
      return {
        type: "proposeChange", gameId: clientId(input.gameId, "gameId"),
        proposalId: clientId(input.proposalId, "proposalId"),
        expectedTermsVersion: integer(input.expectedTermsVersion, "expectedTermsVersion", 1),
        change: parseGameChange(input.change),
      };
    case "respondChange":
      return {
        type: "respondChange", gameId: clientId(input.gameId, "gameId"),
        proposalId: clientId(input.proposalId, "proposalId"),
        decision: oneOf(input.decision, "decision", ["approve", "decline", "cancel"] as const),
      };
    case "setProfile":
      return profile(input);
    case "setReminders":
      return reminders(input);
    case "setPlayerPhoto":
      return { type: "setPlayerPhoto", memberId: opaque(input.memberId, "memberId"), photoKey: nullable(input.photoKey, mediaKey) };
    case "createGame":
      return create(input);
    case "negotiate":
      return negotiate(input);
    case "join":
      return {
        ...parseGameAcceptance(input),
        token: opaque(input.token, "token"),
        type: "join",
      };
    case "post":
      return post(input);
    case "redeem":
      return { ticketId: opaque(input.ticketId, "ticketId"), type: "redeem" };
    case "report":
      return report(input);
    case "block":
      return block(input);
    case "unblock":
      return { type: "unblock", memberId: opaque(input.memberId, "memberId") };
    default:
      return reject("INVALID_REQUEST", "Unknown command.");
  }
}

function reminders(input: Record<string, unknown>): Extract<GameCommand, { type: "setReminders" }> {
  if (typeof input.push !== "boolean" || typeof input.text !== "boolean") reject("INVALID_REQUEST", "Choose push and text reminders.");
  return { type: "setReminders", minutes: integer(input.minutes, "minutes", 0, 1439), push: input.push, text: input.text,
    offGameIds: [...new Set(list(input.offGameIds, "offGameIds", 1000).map(id => clientId(id, "gameId")))],
    ...(input.everyDayGameIds === undefined ? {} : { everyDayGameIds: [...new Set(list(input.everyDayGameIds, "everyDayGameIds", 1000).map(id => clientId(id, "gameId")))] }),
    ...(input.gameMinutes === undefined ? {} : { gameMinutes: gameMinutes(input.gameMinutes) }),
    ...(input.timeForGameIds === undefined ? {} : { timeForGameIds: [...new Set(list(input.timeForGameIds, "timeForGameIds", 1000).map(id => clientId(id, "gameId")))] }),
    ...(input.gameMinutes !== undefined && input.timeForGameIds !== undefined ? reject("INVALID_REQUEST", "Send gameMinutes or timeForGameIds, not both.") : {}),
  };
}

/** Each game's own time. Left out, every game keeps the time it has. */
function gameMinutes(value: unknown): Record<string, number> {
  const entries = Object.entries(record(value, "gameMinutes"));
  if (entries.length > 1000) reject("INVALID_REQUEST", "gameMinutes has more than 1000 games.");
  return Object.fromEntries(entries.map(([id, minutes]) => [clientId(id, "gameId"), integer(minutes, "gameMinutes", 0, 1439)]));
}

/** Shared acceptance body for public token joins and addressed chat acceptance. */
export function parseGameAcceptance(value: unknown): AcceptInviteBody {
  const input = record(value, "acceptance");
  return { termsVersion: integer(input.termsVersion, "termsVersion", 1), timeZone: timeZone(input.timeZone) };
}

/** No-body removal routes carry only their path identities. */
/** Commands that carry nothing but their ids. */
function idOnlyCommand(input: Record<string, unknown>): GameCommand | null {
  switch (input.type) {
    case "leave":
      return { type: "leave", gameId: clientId(input.gameId, "gameId") };
    case "watchRecap":
      return { type: "watchRecap", gameId: clientId(input.gameId, "gameId") };
    case "deleteReply":
      return { type: "deleteReply", gameId: clientId(input.gameId, "gameId"), replyId: clientId(input.replyId, "replyId") };
    case "withdraw":
      return { type: "withdraw", gameId: clientId(input.gameId, "gameId"), entryId: clientId(input.entryId, "entryId") };
    case "dismissInvite": return { type: "dismissInvite", gameId: clientId(input.gameId, "gameId") };
    case "cancelInvite":
      return { type: "cancelInvite", gameId: clientId(input.gameId, "gameId") };
    default: return null;
  }
}

function negotiate(input: Record<string, unknown>): Extract<GameCommand, { type: "negotiate" }> {
  if ((input.note === undefined) === (input.change === undefined)) reject("INVALID_REQUEST", "Send a note or a change.");
  return {
    type: "negotiate", token: opaque(input.token, "token"),
    termsVersion: integer(input.termsVersion, "termsVersion", 1),
    timeZone: timeZone(input.timeZone), proposalId: clientId(input.proposalId, "proposalId"),
    ...(input.note === undefined ? { change: parseGameChange(input.change) }
      : { note: reportNote(input.note) ?? reject("INVALID_REQUEST", "A note needs 1 to 500 characters.") }),
  };
}

function dayCompletion(input: Record<string, unknown>): Extract<GameCommand, { type: "setDayCompletion" }> {
  if (typeof input.date !== "string" || !isStrictIsoDate(input.date) || typeof input.incomplete !== "boolean" || "memberId" in input || "entryId" in input
    || (input.credit !== undefined && (input.credit !== true || input.incomplete)) || (input.text !== undefined && !input.credit)) reject("INVALID_REQUEST", "Choose your own game day by date.");
  return { type: "setDayCompletion", gameId: clientId(input.gameId, "gameId"), date: input.date, incomplete: input.incomplete,
    ...(input.credit ? { credit: true } : {}), ...(input.text === undefined ? {} : { text: oneLineWords(input.text) }) };
}

function create(input: Record<string, unknown>): Extract<GameCommand, { type: "createGame" }> {
  return {
    gameId: clientId(input.gameId, "gameId"),
    ...(input.maxPlayers === 10 ? {} : { inviteeFirstName: words(input.inviteeFirstName, "inviteeFirstName") }),
    terms: terms(record(input.terms, "terms")),
    type: "createGame",
    ...optional(input.maxPlayers, value => ({ maxPlayers: oneOf(value, "maxPlayers", [2, 10] as const) })),
    ...optional(input.groupWord, value => ({ groupWord: words(value, "groupWord") })),
    ...optional(input.invitees, value => ({ invitees: inviteTargets(value) })),
    ...optional(input.inviteeLabel, (label) => ({ inviteeLabel: inviteeLabel(record(label, "inviteeLabel")) })),
    ...optional(input.inviteeRecipient, value => ({ inviteeRecipient: recipient(value) })),
    ...optional(input.inviteeMemberId, id => ({ inviteeMemberId: opaque(id, "inviteeMemberId") })),
    ...optional(input.previousGameId, (id) => ({ previousGameId: clientId(id, "previousGameId") })),
  };
}

function recipient(value: unknown): GameInviteRecipient {
  const input = record(value, "recipient");
  return { kind: oneOf(input.kind, "recipient.kind", ["phone", "email"] as const), value: string(input.value, "recipient.value", 320) };
}

const POST_TEXT_MAX = 2000;
const MEDIA_KEYS_MAX = 4;
const CAPTURE_AGE_MAX_MS = 7 * 24 * 60 * 60 * 1000;
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/u;
const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;
const ZWJ = "\u200D";
const PHOTO_EXTENSIONS = [".jpg", ".heic"];
const TRANSCRIPT_MAX = 500;

/**
 * A photo post carries 1-4 photo uploads (and optional words). An excuse is
 * only words, 1-500 characters; no audio is uploaded.
 */
function post(input: Record<string, unknown>): GameCommand {
  const kind = oneOf(input.kind, "kind", GAME_ENTRY_KINDS);
  const mediaKeys = list(input.mediaKeys ?? [], "mediaKeys", MEDIA_KEYS_MAX).map(mediaKey);
  const text = kind === "words" ? oneLineWords(input.text) : kind === "excuse"
    ? transcript(input.text)
    : input.text === undefined ? "" : string(input.text, "text", POST_TEXT_MAX).trim();
  if (["heart_rate", "route", "reps"].includes(kind) && (mediaKeys.length !== 1 || !mediaKeys[0]?.endsWith(".jpg"))) {
    reject("INVALID_REQUEST", "This artifact needs one rendered JPEG image.");
  }
  if (["excuse", "words"].includes(kind) && mediaKeys.length > 0) reject("INVALID_REQUEST", "This artifact is words only.");
  if (mediaKeys.some((key) => !PHOTO_EXTENSIONS.some((extension) => key.endsWith(extension)))) {
    reject("INVALID_REQUEST", "A photo post takes photos.");
  }
  const data = parseGameEntryData(kind, input.data);
  return {
    entryId: clientId(input.entryId, "entryId"),
    gameId: clientId(input.gameId, "gameId"),
    kind,
    mediaKeys,
    type: "post",
    ...(text ? { text } : {}),
    ...(data ? { data } : {}),
    ...optional(input.blurHash, (value) => ({ blurHash: string(value, "blurHash", 64) })),
    ...optional(input.captureAgeMs, (value) => ({ captureAgeMs: integer(value, "captureAgeMs", 0, CAPTURE_AGE_MAX_MS) })),
    ...optional(input.expectEmptySlot, value => {
      if (value !== true) reject("INVALID_REQUEST", "expectEmptySlot must be true.");
      return { expectEmptySlot: true as const };
    }),
  };
}

function replyToPost(input: Record<string, unknown>): Extract<GameCommand, { type: "replyToPost" }> {
  const kind = oneOf(input.kind, "kind", ["text", "voice"] as const);
  const allowed = new Set(["type", "gameId", "entryId", "replyId", "kind", ...(kind === "text" ? ["text"] : ["audio", "levels"])]);
  if (Object.keys(input).some(key => !allowed.has(key))) reject("INVALID_REQUEST", "Send one text or voice note.");
  const ids = { type: "replyToPost" as const, gameId: clientId(input.gameId, "gameId"), entryId: clientId(input.entryId, "entryId"), replyId: clientId(input.replyId, "replyId") };
  if (kind === "text") return { ...ids, kind, text: oneLineWords(input.text) };
  const audio = string(input.audio, "audio", Math.ceil(400_000 / 3) * 4);
  if (!audio || audio.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(audio)) reject("INVALID_REQUEST", "Send an M4A voice note.");
  const bytes = Buffer.from(audio, "base64");
  if (bytes.length > 400_000 || bytes.toString("base64") !== audio) reject("INVALID_REQUEST", "Send an M4A voice note of at most 400 KB.");
  const levels = list(input.levels, "levels", 32).map(value => integer(value, "levels", 0, 100));
  if (levels.length !== 32) reject("INVALID_REQUEST", "Include 32 waveform levels.");
  return { ...ids, kind, audio, levels };
}

function oneLineWords(value: unknown): string {
  const raw = string(value, "text", 64 * 1024);
  const text = raw.trim();
  if (!text || text.length > 140 || /[\r\n\u2028\u2029]/u.test(raw)) reject("INVALID_REQUEST", "Write one line of 1–140 characters.");
  return text;
}

function profile(input: Record<string, unknown>): Extract<GameCommand, { type: "setProfile" }> {
  const covers = ["coverPhotoKey", "coverArt", "cover"].filter(key => input[key] !== undefined);
  if (covers.length > 1 || (input.cover !== undefined && input.cover !== null)) {
    reject("INVALID_REQUEST", "Choose one cover or clear it.");
  }
  if (!covers.length && input.firstName === undefined && input.timeZone === undefined && input.photoKey === undefined && input.notForMe === undefined && input.everyoneJoined === undefined && input.everyonePhoto === undefined) {
    reject("INVALID_REQUEST", "Choose a profile field to update.");
  }
  return {
    type: "setProfile",
    ...optional(input.coverPhotoKey, value => ({ coverPhotoKey: mediaKey(value) })),
    ...optional(input.coverArt, value => ({ coverArt: oneOf(value, "coverArt", ["leaf", "cream", "ink", "gold"] as const) })),
    ...(input.cover === null && { cover: null }),
    ...optional(input.everyoneJoined, value => ({ everyoneJoined: flag(value, "everyoneJoined") })),
    ...optional(input.everyonePhoto, value => ({ everyonePhoto: flag(value, "everyonePhoto") })),
    ...optional(input.notForMe, value => {
      if (!Array.isArray(value)) reject("INVALID_REQUEST", "notForMe must be a list of activities.");
      const activities = value.map(item => oneOf(item, "notForMe", GAME_ACTIVITIES));
      return { notForMe: GAME_ACTIVITIES.filter(activity => activities.includes(activity)) };
    }),
    ...optional(input.firstName, (value) => ({ firstName: words(value, "firstName") })),
    ...optional(input.timeZone, (value) => ({ timeZone: timeZone(value) })),
    ...optional(input.photoKey, (value) => ({ photoKey: nullable(value, mediaKey) })),
  };
}

function inviteeLabel(input: Record<string, unknown>): GameInviteeLabel {
  return {
    ...optional(input.photoKey, (value) => ({ photoKey: nullable(value, mediaKey) })),
    ...optional(input.relationship, (value) => ({ relationship: nullable(value, (text) => words(text, "relationship")) })),
  };
}

function terms(input: Record<string, unknown>): GameTerms {
  return {
    ...optional(input.defaultTask, value => ({ defaultTask: words(value, "terms.defaultTask") })),
    checkInKind: input.checkInKind === undefined ? "any" : oneOf(input.checkInKind, "terms.checkInKind", GAME_CHECK_IN_KINDS),
    schedule: parseGameSchedule(input.schedule),
    stakes: newStakes(input.stakes),
    tasks: list(input.tasks, "terms.tasks", 10).map((value): GameTask => {
      const task = record(value, "terms.tasks[]");
      return { seat: integer(task.seat, "terms.tasks[].seat", 0), text: words(task.text, "terms.tasks[].text") };
    }),
    ...optional(input.lengthDays, (value) => ({ lengthDays: parseGameTermsLengthDays(value) })),
    ...optional(input.startsOn, (value) => ({ startsOn: calendarDate(value, "terms.startsOn") })),
  };
}

function inviteTargets(value: unknown): GameInviteTarget[] {
  const targets = list(value, "invitees", 9).map(value => {
    const target = record(value, "invitees[]");
    return {
      seat: integer(target.seat, "invitees[].seat", 1, 9),
      recipient: recipient(target.recipient),
      firstName: words(target.firstName, "firstName"),
      ...optional(target.label, value => ({ label: inviteeLabel(record(value, "label")) })),
    };
  });
  if (!targets.length || new Set(targets.map(target => target.seat)).size !== targets.length) reject("INVALID_REQUEST", "Choose one to nine distinct invitation seats.");
  return targets;
}

function newStakes(value: unknown): GameStake[] {
  const { stakes } = parseChangedStakes(value);
  validNewStakes(stakes);
  return stakes;
}

function calendarDate(value: unknown, field: string): string {
  const date = string(value, field, 10);
  if (!isStrictIsoDate(date)) reject("INVALID_REQUEST", `${field} must be a date like 2026-10-19.`);
  return date;
}

export function parseGameTermsLengthDays(value: unknown): number {
  return integer(value, "terms.lengthDays", GAME_MIN_LENGTH_DAYS, GAME_MAX_LENGTH_DAYS);
}

export function parseGameSchedule(value: unknown, field = "terms.schedule"): GameSchedule {
  const input = record(value, field);
  if (input.days !== undefined && input.count === undefined) {
    return { days: list(input.days, "terms.schedule.days", GAME_WEEKDAYS.length).map((day) => oneOf(day, "terms.schedule.days[]", GAME_WEEKDAYS)) };
  }
  if (input.count !== undefined && input.days === undefined) {
    return { count: integer(input.count, "terms.schedule.count", 1) };
  }
  return reject("INVALID_REQUEST", "terms.schedule needs exactly one of days or count.");
}

function optional<T>(value: unknown, parse: (value: unknown) => T): T | Record<string, never> {
  return value === undefined ? {} : parse(value);
}

function nullable<T>(value: unknown, parse: (value: unknown) => T): T | null {
  return value === null ? null : parse(value);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) reject("INVALID_REQUEST", `${field} must be an object.`);
  return value;
}

function list(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value)) reject("INVALID_REQUEST", `${field} must be a list.`);
  if (value.length > max) reject("INVALID_REQUEST", `${field} has more than ${max} items.`);
  return value;
}

function string(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") reject("INVALID_REQUEST", `${field} must be a string.`);
  if (value.length > max) reject("INVALID_REQUEST", `${field} is too long.`);
  return value;
}

function transcript(value: unknown): string {
  const text = string(value ?? "", "text", TRANSCRIPT_MAX * 2).replace(INVISIBLE, (char) => (char === ZWJ ? char : "")).trim();
  if (!text.replaceAll(ZWJ, "").trim() || text.length > TRANSCRIPT_MAX) {
    reject("INVALID_REQUEST", `An excuse needs its words: 1 to ${TRANSCRIPT_MAX} characters.`);
  }
  return text;
}

/** Exactly one of an id or an invite token. */
function idOrToken(input: Record<string, unknown>, field: "gameId" | "memberId"): { id: string } | { token: string } {
  if ((input[field] === undefined) === (input.token === undefined)) reject("INVALID_REQUEST", `Send ${field} or token.`);
  if (input.token !== undefined) return { token: opaque(input.token, "token") };
  return { id: field === "gameId" ? clientId(input[field], field) : opaque(input[field], field) };
}

function block(input: Record<string, unknown>): GameCommand {
  const target = idOrToken(input, "memberId");
  return "token" in target ? { type: "block", token: target.token } : { type: "block", memberId: target.id };
}

function report(input: Record<string, unknown>): GameCommand {
  const note = input.note === undefined ? null : reportNote(input.note);
  return {
    type: "report", reportId: clientId(input.reportId, "reportId"),
    reason: oneOf(input.reason, "reason", GAME_REPORT_REASONS),
    ...reportTarget(input),
    ...optional(input.reportedMemberId, value => ({ reportedMemberId: opaque(value, "reportedMemberId") })),
    ...(note ? { note } : {}),
    ...optional(input.block, (block) => ({ block: flag(block, "block") })),
  };
}

/** Exactly one content target; invites can report only the player or terms. */
function reportTarget(input: Record<string, unknown>) {
  const target = idOrToken(input, "gameId");
  const where = "token" in target ? { token: target.token } : { gameId: target.id };
  const entryId = input.entryId === undefined ? undefined : clientId(input.entryId, "entryId");
  const replyId = input.replyId === undefined ? undefined : clientId(input.replyId, "replyId");
  const about = input.about === undefined ? (entryId ? "post" : "player") : oneOf(input.about, "about", GAME_REPORT_ABOUT);
  if ((about === "post") !== (entryId !== undefined) || ("token" in where && (about === "post" || about === "reply")) || (about === "reply") !== (replyId !== undefined)) {
    reject("INVALID_REQUEST", "A post report needs entryId; a reply report needs replyId. Other reports need neither.");
  }
  return { ...where, about, ...(entryId ? { entryId } : {}), ...(replyId ? { replyId } : {}) };
}

/** A report's optional note: cleaned like other words, at most 500 characters; blank is none. */
function reportNote(value: unknown): string | null {
  const text = string(value, "note", TRANSCRIPT_MAX * 2).replace(INVISIBLE, (char) => (char === ZWJ ? char : "")).trim();
  if (text.length > TRANSCRIPT_MAX) reject("INVALID_REQUEST", `A note is at most ${TRANSCRIPT_MAX} characters.`);
  return text.replaceAll(ZWJ, "").trim() ? text : null;
}

function flag(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") reject("INVALID_REQUEST", `${field} must be true or false.`);
  return value;
}

/** Ids the client mints (UUIDs): retries reuse them. */
function clientId(value: unknown, field: string): string {
  const id = string(value, field, 64);
  if (!CLIENT_ID.test(id)) reject("INVALID_REQUEST", `${field} must be 8-64 letters, digits, - or _.`);
  return id;
}

/** Ids and tokens the server minted. */
function opaque(value: unknown, field: string): string {
  const text = string(value, field, 128);
  if (!text) reject("INVALID_REQUEST", `${field} is required.`);
  return text;
}

function mediaKey(value: unknown): string {
  const key = string(value, "mediaKey", 256);
  if (!isGameMediaKey(key)) reject("MEDIA_MISSING", "Upload the media before posting it.");
  return key;
}

function timeZone(value: unknown): string {
  return normalizeIanaTimeZone(string(value, "timeZone", 64))
    ?? reject("INVALID_REQUEST", "timeZone must be an IANA name like America/New_York.");
}

function integer(value: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    reject("INVALID_REQUEST", `${field} must be a whole number from ${min}.`);
  }
  return value;
}

function oneOf<T extends string | number>(value: unknown, field: string, options: readonly T[]): T {
  return options.find((option) => option === value)
    ?? reject("INVALID_REQUEST", `${field} must be one of ${options.join(", ")}.`);
}

export function parseGameChange(value: unknown, allowSealedWords = false): GameChange {
  const input = record(value, "change");
  if (input.kind === "start_now") return { kind: "start_now" };
  if (input.kind === "call_off") return { kind: "call_off" };
  if (input.kind !== "edit") return reject("INVALID_REQUEST", "Choose a game change.");
  if (input.schedule === undefined && input.lengthDays === undefined && input.startsOn === undefined && input.tasks === undefined && input.stakes === undefined && !allowSealedWords) {
    return reject("INVALID_REQUEST", "Choose a task, stake, schedule, duration or start date to change.");
  }
  if (input.stakesApplyToWholeGame !== undefined && input.stakesApplyToWholeGame !== true) reject("INVALID_REQUEST", "Confirm that new stakes apply to the whole game.");
  return {
    kind: "edit",
    ...optional(input.tasks, parseChangedTasks),
    ...optional(input.stakes, parseChangedStakes),
    ...(input.stakesApplyToWholeGame === true ? { stakesApplyToWholeGame: true as const } : {}),
    ...optional(input.schedule, (value) => ({ schedule: parseGameSchedule(value, "schedule") })),
    ...optional(input.lengthDays, (value) => ({ lengthDays: integer(value, "lengthDays", 1, GAME_MAX_LENGTH_DAYS) })),
    ...optional(input.startsOn, (value) => ({ startsOn: nullable(value, (date) => calendarDate(date, "startsOn")) })),
  };
}

function parseChangedTasks(value: unknown): { tasks: GameTask[] } {
  const tasks = list(value, "tasks", 2).map((item) => {
    const task = record(item, "task");
    return { seat: integer(task.seat, "task.seat", 0, 1), text: words(task.text, "task.text") };
  }).sort((a, b) => a.seat - b.seat);
  if (tasks.length !== 2 || tasks.some((task, seat) => task.seat !== seat)) reject("INVALID_REQUEST", "Include one task for each player.");
  return { tasks };
}
function parseChangedStakes(value: unknown): { stakes: GameStake[] } {
  if (Array.isArray(value) && (value.length === 0 || value.length > 2)) reject("INVALID_REQUEST", "A game can have one prize or dare and one prize you both get.");
  const stakes = list(value, "prizes", 2).map((item) => {
    const stake = record(item, "prize");
    return { kind: oneOf(stake.kind, "prize.kind", GAME_STAKE_KINDS), item: words(stake.item, "prize.item") };
  });
  return { stakes };
}

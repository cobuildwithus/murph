import { describe, expect, it } from "vitest";

import { parseGameCommand } from "@/src/lib/game/command";
import { GameRuleError } from "@/src/lib/game/rules";

const PHOTO_KEY = `game/hbm_leo/${"a".repeat(64)}.jpg`;
const SUMMARY = { durationSec: 60, avgBpm: 120, lowBpm: 100, peakBpm: 140 };

it("accepts explicit Everyone membership without changing omitted profile fields", () => {
  for (const everyoneJoined of [true, false]) {
    expect(parseGameCommand({ type: "setProfile", everyoneJoined })).toEqual({ type: "setProfile", everyoneJoined });
  }
  expect(parseGameCommand({ type: "setProfile", timeZone: "UTC" })).toEqual({ type: "setProfile", timeZone: "UTC" });
  for (const everyoneJoined of [null, "true", 1, {}]) {
    expect(() => parseGameCommand({ type: "setProfile", everyoneJoined })).toThrow(GameRuleError);
  }
});

it("accepts the Everyone photo choice alone or with membership", () => {
  for (const everyonePhoto of [true, false]) {
    expect(parseGameCommand({ type: "setProfile", everyonePhoto })).toEqual({ type: "setProfile", everyonePhoto });
    expect(parseGameCommand({ type: "setProfile", everyoneJoined: true, everyonePhoto }))
      .toEqual({ type: "setProfile", everyoneJoined: true, everyonePhoto });
  }
  for (const everyonePhoto of [null, "false", 0, []]) {
    expect(() => parseGameCommand({ type: "setProfile", everyonePhoto })).toThrow(GameRuleError);
  }
});

it("parses Prove it client ids without accepting caller identity or deadline", () => {
  expect(parseGameCommand({ type: "challenge", gameId: "game_prove_it", entryId: "entry_prove_it", memberId: "other", deadlineAt: "later" }))
    .toEqual({ type: "challenge", gameId: "game_prove_it", entryId: "entry_prove_it" });
  for (const entryId of [undefined, "", "with:colon", 123]) {
    expect(() => parseGameCommand({ type: "challenge", gameId: "game_prove_it", entryId })).toThrow(GameRuleError);
  }
});

it("parses a recap receipt by game id alone, never a caller identity", () => {
  expect(parseGameCommand({ type: "watchRecap", gameId: "game_recap", memberId: "other", seat: 1 }))
    .toEqual({ type: "watchRecap", gameId: "game_recap" });
  expect(() => parseGameCommand({ type: "watchRecap", gameId: "" })).toThrow(GameRuleError);
});

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof GameRuleError) return error.error.code;
    throw error;
  }
  return "OK";
}

it("counts a day on the speaker's word only as their own completion, never with a target", () => {
  const day = { type: "setDayCompletion", gameId: "game_day_credit", date: "2030-04-01" };
  expect(parseGameCommand({ ...day, incomplete: false, credit: true })).toEqual({ ...day, incomplete: false, credit: true });
  expect(parseGameCommand({ ...day, incomplete: false, credit: true, text: "  Read a chapter " })).toEqual({ ...day, incomplete: false, credit: true, text: "Read a chapter" });
  expect(parseGameCommand({ ...day, incomplete: false })).toEqual({ ...day, incomplete: false });
  for (const extra of [{ incomplete: false, text: "Read a chapter" }, { incomplete: false, credit: true, text: "" }, { incomplete: false, credit: true, text: "two\nlines" }, { incomplete: false, credit: true, text: "x".repeat(141) }, { incomplete: true, credit: true }, { incomplete: false, credit: false }, { incomplete: false, credit: "yes" }, { incomplete: false, credit: true, memberId: "other" }, { incomplete: false, credit: true, entryId: "entry_other" }]) {
    expect(() => parseGameCommand({ ...day, ...extra })).toThrow(GameRuleError);
  }
});

describe("weekly game command validator", () => {
  it("requires a player id and an explicit private photo upload or null", () => {
    const command = { type: "setPlayerPhoto", memberId: "hbm_ava", photoKey: PHOTO_KEY };
    expect(parseGameCommand({ ...command, actorMemberId: "hbm_other" })).toEqual(command);
    expect(parseGameCommand({ ...command, photoKey: null })).toEqual({ ...command, photoKey: null });
    for (const memberId of [undefined, null, "", "a".repeat(129), 123]) {
      expect(codeOf(() => parseGameCommand({ ...command, memberId }))).toBe("INVALID_REQUEST");
    }
    expect(codeOf(() => parseGameCommand({ type: "setPlayerPhoto", memberId: "hbm_ava" }))).toBe("INVALID_REQUEST");
    for (const photoKey of [undefined, 123, false, {}]) {
      expect(codeOf(() => parseGameCommand({ ...command, photoKey }))).toBe("INVALID_REQUEST");
    }
    for (const photoKey of ["", "https://example.com/photo.jpg", "game/../photo.jpg"]) {
      expect(codeOf(() => parseGameCommand({ ...command, photoKey }))).toBe("MEDIA_MISSING");
    }
  });

  it("accepts trimmed one-line words without an upload and bounds the locked preview", () => {
    const command = { type: "post", gameId: "game_words", entryId: "entry_words", kind: "words", text: "  Walked outside  ", blurHash: "x".repeat(64) };
    expect(parseGameCommand(command)).toMatchObject({ text: "Walked outside", mediaKeys: [], blurHash: "x".repeat(64) });
    for (const text of ["", "   ", "x".repeat(141), "first\nsecond", "first\rsecond", "first\u2028second"]) {
      expect(codeOf(() => parseGameCommand({ ...command, text }))).toBe("INVALID_REQUEST");
    }
    for (const extra of [{ mediaKeys: [PHOTO_KEY] }, { data: {} }, { blurHash: "x".repeat(65) }, { blurHash: 1 }]) {
      expect(codeOf(() => parseGameCommand({ ...command, ...extra }))).toBe("INVALID_REQUEST");
    }
  });

  it.each([
    { kind: "heart_rate", data: SUMMARY },
    { kind: "route", data: { activity: "walk", distanceM: 1250.5, durationSec: 600.5 } },
    { kind: "reps", data: { exercise: "pushups", count: 2, countLow: 1, countHigh: 3,
      reps: [{ tMs: 100, depth: 0.4 }, { tMs: 900, depth: 1 }], fastestMs: 800, slowestMs: 800, heartRate: SUMMARY } },
  ])("requires a rendered JPEG and closed summary for $kind", ({ kind, data }) => {
    const command = { type: "post", gameId: "game_artifact", entryId: "entry_artifact", kind, mediaKeys: [PHOTO_KEY], data };
    expect(parseGameCommand(command)).toMatchObject(command);
    expect(codeOf(() => parseGameCommand({ ...command, data: undefined }))).toBe(kind === "heart_rate" ? "OK" : "INVALID_REQUEST");
    for (const extra of [{ data: null }, { data: { ...data, bpm: [123] } },
      { data: { ...data, coordinates: [[1, 2]] } }, { mediaKeys: [] }, { mediaKeys: [PHOTO_KEY, PHOTO_KEY] },
      { mediaKeys: [PHOTO_KEY.replace(".jpg", ".heic")] }]) {
      expect(codeOf(() => parseGameCommand({ ...command, ...extra }))).toBe("INVALID_REQUEST");
    }
  });

  it("rejects invalid numeric summaries and raw nested samples", () => {
    const command = { type: "post", gameId: "game_numeric", entryId: "entry_numeric", mediaKeys: [PHOTO_KEY] };
    for (const data of [{ ...SUMMARY, avgBpm: 120.5 }, { ...SUMMARY, durationSec: -1 }, { ...SUMMARY, peakBpm: Infinity }]) {
      expect(codeOf(() => parseGameCommand({ ...command, kind: "heart_rate", data }))).toBe("INVALID_REQUEST");
    }
    for (const data of [{ activity: "bike", distanceM: 1, durationSec: 1 }, { activity: "run", distanceM: NaN, durationSec: 1 }]) {
      expect(codeOf(() => parseGameCommand({ ...command, kind: "route", data }))).toBe("INVALID_REQUEST");
    }
    const tape = { exercise: "pushups", count: 1, reps: [{ tMs: 100, depth: 0.5 }] };
    for (const extra of [{ count: 1.5 }, { exercise: "squats" }, { reps: Array(301).fill(tape.reps[0]) },
      { reps: [{ tMs: -1, depth: 0.5 }] }, { reps: [{ tMs: 1, depth: 1.1 }] },
      { heartRate: { ...SUMMARY, samples: [120] } }]) {
      expect(codeOf(() => parseGameCommand({ ...command, kind: "reps", data: { ...tape, ...extra } }))).toBe("INVALID_REQUEST");
    }
    expect(codeOf(() => parseGameCommand({ ...command, kind: "reps", data: { ...tape, reps: Array(300).fill(tape.reps[0]) } }))).toBe("OK");
  });

  it.each([1e308, Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER, 42_195, 1250.5])("bounds route amounts at admission: %s", distanceM => {
    const command = { type: "post", gameId: "game_route", entryId: "entry_route", kind: "route", mediaKeys: [PHOTO_KEY],
      data: { activity: "walk", distanceM, durationSec: 600 } };
    expect(codeOf(() => parseGameCommand(command))).toBe(distanceM > Number.MAX_SAFE_INTEGER ? "INVALID_REQUEST" : "OK");
  });

  it("validates legacy kind requests and defaults new games to free artifact choice", () => {
    const command = { type: "createGame", gameId: "game_checkin", inviteeFirstName: "Ava", terms: {
      tasks: [{ seat: 0, text: "Pushups" }, { seat: 1, text: "Pushups" }],
      schedule: { count: 3 }, stakes: [{ item: "Coffee", kind: "prize" }],
    } };
    expect(parseGameCommand(command)).toMatchObject({ terms: { checkInKind: "any" } });
    expect(parseGameCommand({ ...command, terms: { ...command.terms, checkInKind: "heart_rate" } })).toMatchObject({ terms: { checkInKind: "heart_rate" } });
    expect(codeOf(() => parseGameCommand({ ...command, terms: { ...command.terms, checkInKind: "video" } }))).toBe("INVALID_REQUEST");
  });

  it("accepts one rendered heart-rate graph and never admits raw sample fields", () => {
    const command = { type: "post", entryId: "entry_graph1", gameId: "game_0001", kind: "heart_rate", mediaKeys: [PHOTO_KEY], data: { durationSec: 60, avgBpm: 120, lowBpm: 100, peakBpm: 140 } };
    expect(parseGameCommand({ ...command, samples: [{ bpm: 123 }], captureAgeMs: 1500 }))
      .toEqual({ ...command, captureAgeMs: 1500 });
    for (const mediaKeys of [[], [PHOTO_KEY, PHOTO_KEY], [PHOTO_KEY.replace(".jpg", ".heic")]]) {
      expect(codeOf(() => parseGameCommand({ ...command, mediaKeys }))).toBe("INVALID_REQUEST");
    }
  });

  it("trims words, normalizes the time zone and drops fields it doesn't know", () => {
    expect(parseGameCommand({
      firstName: "  Leo ",
      memberId: "hbm_someone_else",
      timeZone: "america/new_york",
      type: "setProfile",
    })).toEqual({ firstName: "Leo", timeZone: "America/New_York", type: "setProfile" });
  });

  it("parses Not for me alone, rejects unknown activities, and distinguishes omission from clearing", () => {
    expect(parseGameCommand({ type: "setProfile", notForMe: ["dance", "swimming", "dance", "yoga"] }))
      .toEqual({ type: "setProfile", notForMe: ["swimming", "yoga", "dance"] });
    expect(parseGameCommand({ type: "setProfile", notForMe: [] })).toEqual({ type: "setProfile", notForMe: [] });
    expect(parseGameCommand({ type: "setProfile", firstName: "Player" })).not.toHaveProperty("notForMe");
    for (const notForMe of [["water"], ["unknown"], [1], "swimming", null]) {
      expect(codeOf(() => parseGameCommand({ type: "setProfile", notForMe }))).toBe("INVALID_REQUEST");
    }
  });

  it("distinguishes profile photo omission, replacement and removal without requiring unrelated fields", () => {
    expect(parseGameCommand({ type: "setProfile", photoKey: PHOTO_KEY })).toEqual({ type: "setProfile", photoKey: PHOTO_KEY });
    expect(parseGameCommand({ type: "setProfile", photoKey: null })).toEqual({ type: "setProfile", photoKey: null });
    expect(parseGameCommand({ type: "setProfile", firstName: "Ava" })).not.toHaveProperty("photoKey");
    expect(codeOf(() => parseGameCommand({ type: "setProfile" }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => parseGameCommand({ type: "setProfile", photoKey: "../photo.jpg" }))).toBe("MEDIA_MISSING");
  });

  it("builds a challenge with its private invitee label, ignoring client stake keys", () => {
    const created = parseGameCommand({
      gameId: "game_0001",
      inviteeFirstName: "Ava",
      inviteeLabel: { photoKey: PHOTO_KEY, relationship: " girlfriend " },
      terms: {
        schedule: { days: [0, 2, 4] },
        stakes: [{ item: "Breakfast in bed", key: "gsk_mine", kind: "prize" }],
        startsOn: "2026-10-19",
        tasks: [{ seat: 0, text: "100 pushups" }, { seat: 1, text: "10 min abs" }],
      },
      type: "createGame",
    });
    expect(created).toMatchObject({
      inviteeLabel: { photoKey: PHOTO_KEY, relationship: "girlfriend" },
      terms: { schedule: { days: [0, 2, 4] }, startsOn: "2026-10-19" },
    });
    expect(created.type === "createGame" && created.terms.stakes).toEqual([{ item: "Breakfast in bed", kind: "prize" }]);
  });

  it("keeps post text only when there is some, and bounds what a post can carry", () => {
    const post = { entryId: "entry_0001", gameId: "game_0001", kind: "photo", mediaKeys: [PHOTO_KEY], type: "post" };
    expect(parseGameCommand({ ...post, text: "   " })).not.toHaveProperty("text");
    expect(parseGameCommand({ ...post, captureAgeMs: 1500, text: " done " })).toMatchObject({ captureAgeMs: 1500, text: "done" });
    expect(codeOf(() => parseGameCommand({ ...post, kind: "video" }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => parseGameCommand({ ...post, mediaKeys: ["../../etc/passwd"] }))).toBe("MEDIA_MISSING");
    expect(codeOf(() => parseGameCommand({ ...post, mediaKeys: Array(5).fill(PHOTO_KEY) }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => parseGameCommand({ ...post, data: { route: [1, 2] } }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => parseGameCommand({ ...post, captureAgeMs: -1 }))).toBe("INVALID_REQUEST");
  });

  it("drops invisible characters from words, but keeps emoji joiners", () => {
    const profile = (firstName: string) => parseGameCommand({ firstName, timeZone: "UTC", type: "setProfile" });
    expect(profile("Le\u200Bo\u0007")).toMatchObject({ firstName: "Leo" });
    expect(profile("\u{1F468}\u200D\u{1F373} Leo")).toMatchObject({ firstName: "\u{1F468}\u200D\u{1F373} Leo" });
    expect(codeOf(() => profile("\u200B\u200D\uFEFF "))).toBe("INVALID_REQUEST");
  });

  it("matches a post's uploads to its kind", () => {
    const post = (kind: string, extension: string) => ({
      entryId: "entry_0001",
      gameId: "game_0001",
      kind,
      mediaKeys: [`game/hbm_leo/${"b".repeat(64)}${extension}`],
      type: "post",
    });
    expect(codeOf(() => parseGameCommand(post("photo", ".jpg")))).toBe("OK");
    expect(codeOf(() => parseGameCommand(post("photo", ".heic")))).toBe("OK");
    expect(codeOf(() => parseGameCommand(post("photo", ".m4a")))).toBe("MEDIA_MISSING");
    expect(codeOf(() => parseGameCommand({ ...post("excuse", ".jpg"), text: "Sick today" }))).toBe("INVALID_REQUEST");
  });

  it("takes exactly one cleaned talk note or concrete change", () => {
    const base = { type: "negotiate", token: "invite", proposalId: "proposal_talk", termsVersion: 1, timeZone: "UTC" };
    expect(parseGameCommand({ ...base, note: "  Can we pick another prize?\u200B  " })).toEqual({ ...base, note: "Can we pick another prize?" });
    for (const fields of [{}, { note: "" }, { note: " \u200B\u200D " }, { note: null }, { note: 4 },
      { note: "x".repeat(501) }, { note: "Talk", change: { kind: "edit", lengthDays: 10 } }]) {
      expect(codeOf(() => parseGameCommand({ ...base, ...fields }))).toBe("INVALID_REQUEST");
    }
    for (const note of ["x", "x".repeat(500)]) expect(parseGameCommand({ ...base, note })).toEqual({ ...base, note });
    expect(parseGameCommand({ ...base, change: { kind: "edit", lengthDays: 10 } })).toEqual({ ...base, change: { kind: "edit", lengthDays: 10 } });
  });

  it("takes an excuse as its transcript only", () => {
    const excuse = { entryId: "entry_0001", gameId: "game_0001", kind: "excuse", type: "post" };
    expect(parseGameCommand({ ...excuse, text: "  Flight was delayed  " })).toEqual({
      entryId: "entry_0001",
      gameId: "game_0001",
      kind: "excuse",
      mediaKeys: [],
      text: "Flight was delayed",
      type: "post",
    });
    expect(codeOf(() => parseGameCommand(excuse))).toBe("INVALID_REQUEST");
    expect(codeOf(() => parseGameCommand({ ...excuse, text: "\u200B " }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => parseGameCommand({ ...excuse, text: "x".repeat(501) }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => parseGameCommand({ ...excuse, text: "x".repeat(500) }))).toBe("OK");
  });

  it("takes a start date only as a real calendar date", () => {
    const create = (startsOn: unknown) => ({
      gameId: "game_0001",
      inviteeFirstName: "Ava",
      terms: { schedule: { count: 3 }, stakes: [], startsOn, tasks: [{ seat: 0, text: "Run" }, { seat: 1, text: "Swim" }] },
      type: "createGame",
    });
    expect(codeOf(() => parseGameCommand(create("2026-02-30")))).toBe("INVALID_REQUEST");
    expect(codeOf(() => parseGameCommand(create("2026-10-19T00:00:00Z")))).toBe("INVALID_REQUEST");
    expect(codeOf(() => parseGameCommand(create(20261019)))).toBe("INVALID_REQUEST");
  });

  it("rejects unknown commands, bad ids and zones", () => {
    expect(codeOf(() => parseGameCommand({ type: "settle" }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => parseGameCommand({ gameId: "game_0001", reason: "cancelled", type: "void" }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => parseGameCommand({ entryId: "x", gameId: "game_0001", type: "withdraw" }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => parseGameCommand({ firstName: "Leo", timeZone: "Mars/Olympus", type: "setProfile" }))).toBe("INVALID_REQUEST");
    expect(codeOf(() => parseGameCommand("setProfile"))).toBe("INVALID_REQUEST");
  });

  it("names a report's target exactly once: one post, the player, or the terms, in a game or on an invite", () => {
    const base = { type: "report", reportId: "report_0001", reason: "harassment" };
    expect(parseGameCommand({ ...base, gameId: "game_0001", entryId: "entry_0001", note: "  mean  ", block: true }))
      .toEqual({ ...base, about: "post", block: true, entryId: "entry_0001", gameId: "game_0001", note: "mean" });
    expect(parseGameCommand({ ...base, gameId: "game_0001" })).toEqual({ ...base, about: "player", gameId: "game_0001" });
    expect(parseGameCommand({ ...base, token: "tok_1", about: "terms", note: "   " })).toEqual({ ...base, about: "terms", token: "tok_1" });
    for (const bad of [
      { ...base },
      { ...base, gameId: "game_0001", token: "tok_1" },
      { ...base, gameId: "game_0001", about: "post" },
      { ...base, gameId: "game_0001", about: "terms", entryId: "entry_0001" },
      { ...base, token: "tok_1", entryId: "entry_0001" },
      { ...base, gameId: "game_0001", reason: "rude" },
      { ...base, gameId: "game_0001", note: "x".repeat(501) },
      { ...base, gameId: "game_0001", block: "yes" },
      { ...base, gameId: "game_0001", reportId: "x" },
    ]) {
      expect(codeOf(() => parseGameCommand(bad))).toBe("INVALID_REQUEST");
    }
  });

  it("blocks by member or by invite, and unblocks by member", () => {
    expect(parseGameCommand({ type: "block", memberId: "hbm_ava" })).toEqual({ type: "block", memberId: "hbm_ava" });
    expect(parseGameCommand({ type: "block", token: "tok_1" })).toEqual({ type: "block", token: "tok_1" });
    expect(parseGameCommand({ type: "unblock", memberId: "hbm_ava", token: "ignored" })).toEqual({ type: "unblock", memberId: "hbm_ava" });
    for (const bad of [{ type: "block" }, { type: "block", memberId: "hbm_ava", token: "tok_1" }, { type: "unblock" }, { type: "block", memberId: "" }]) {
      expect(codeOf(() => parseGameCommand(bad))).toBe("INVALID_REQUEST");
    }
  });
});


describe("post reply commands", () => {
  const base = { type: "replyToPost", gameId: "game_reply", entryId: "entry_reply", replyId: "reply_0001" };
  it("uses words-post trimming and UTF-16 length, including raw newlines", () => {
    for (const text of ["  Nice work  ", "x".repeat(140), "😀".repeat(70), " ", "x".repeat(141), "😀".repeat(71), "one\ntwo", "one\r", "one\u2028two"]) {
      expect(codeOf(() => parseGameCommand({ ...base, kind: "text", text })))
        .toBe(codeOf(() => parseGameCommand({ type: "post", gameId: base.gameId, entryId: base.entryId, kind: "words", text })));
    }
    expect(parseGameCommand({ ...base, kind: "text", text: "  Nice work  " })).toMatchObject({ text: "Nice work" });
  });
  it("rejects mixed, unknown and caller-supplied duration or transcript fields", () => {
    for (const extra of [{ audio: "YQ==" }, { levels: [] }, { transcript: "words" }, { durationMs: 1 }, { memberId: "peer" }, { unknown: null }]) {
      expect(codeOf(() => parseGameCommand({ ...base, kind: "text", text: "Good", ...extra }))).toBe("INVALID_REQUEST");
    }
    const voice = { ...base, kind: "voice", audio: "YQ==", levels: Array(32).fill(50) };
    expect(parseGameCommand(voice)).toEqual(voice);
    for (const extra of [{ text: "Good" }, { audio: "YQ" }, { audio: "YR==" }, { audio: "!!!!" }, { audio: Buffer.alloc(400_001).toString("base64") },
      { levels: Array(31).fill(0) }, { levels: Array(33).fill(0) }, { levels: Array(32).fill(-1) }, { levels: Array(32).fill(101) }, { levels: Array(32).fill(0.5) }]) {
      expect(codeOf(() => parseGameCommand({ ...voice, ...extra }))).toBe("INVALID_REQUEST");
    }
  });
  it("requires a reply target, without an entry or invite, for reply reports", () => {
    const report = { type: "report", about: "reply", gameId: "game_reply", reportId: "report_0001", replyId: "reply_0001", reason: "other" };
    expect(parseGameCommand(report)).toEqual(report);
    for (const extra of [{ replyId: undefined }, { entryId: "entry_reply" }, { about: "player" }, { gameId: undefined, token: "invite-token" }]) {
      expect(codeOf(() => parseGameCommand({ ...report, ...extra }))).toBe("INVALID_REQUEST");
    }
  });
});


describe("game reminder command", () => {
  const command = { type: "setReminders", minutes: 1140, push: true, text: false, offGameIds: ["game_one"] };
  it("parses the whole state and deduplicates game ids", () => {
    expect(parseGameCommand({ ...command, offGameIds: ["game_one", "game_one"], actor: "foreign" })).toEqual(command);
  });
  it.each([{ minutes: -1 }, { minutes: 1440 }, { minutes: 1.5 }, { minutes: "1140" }, { push: undefined },
    { push: "true" }, { text: "true" }, { text: undefined }, { offGameIds: undefined }, { offGameIds: [null] }])("refuses invalid preferences %o", invalid => {
    expect(codeOf(() => parseGameCommand({ ...command, ...invalid }))).toBe("INVALID_REQUEST");
  });
});

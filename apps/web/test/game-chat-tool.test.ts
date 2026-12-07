import { readRecapTime } from "../src/lib/health-time/friends";
vi.mock("../src/lib/health-time/friends", () => ({ readRecapTime: vi.fn() }));
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ audience: vi.fn(), groupAuthority: vi.fn(), exact: vi.fn(), runtime: vi.fn(), access: vi.fn(), wake: vi.fn(), route: vi.fn(), currentRoute: vi.fn(), block: vi.fn(), restriction: vi.fn(), sender: vi.fn(), game: vi.fn(), loreRows: vi.fn(), run: vi.fn(), read: vi.fn(), projection: vi.fn(), profiles: vi.fn(), players: vi.fn(), photo: vi.fn(), recapMaterial: vi.fn(), acceptedVideo: { value: null as null | { generationId: string; hash: string; byteLength: number } }, sealRecap: vi.fn(), mailbox: vi.fn(), decodeMailbox: vi.fn(), participant: vi.fn() }));
vi.mock("../src/lib/prisma", () => ({ getPrisma: () => ({ hostedLinqDelivery: { findFirst: async () => null }, game: { findFirst: m.game, findMany: m.loreRows }, gameBlock: { findFirst: m.block }, hostedMember: { findFirst: m.restriction }, $transaction: (fn: (tx: object) => unknown) => fn({ game: { findFirst: m.game } }), hostedMailboxItem: { findMany: m.mailbox } }) }));
vi.mock("../src/lib/hosted-execution/runtime-owner", () => ({ requireHostedRuntimeCallbackTx: m.runtime }));
vi.mock("../src/lib/hosted-mailbox/runtime-access", () => ({ requireHostedRuntimeActiveAccessForUpdateTx: m.access }));
vi.mock("../src/lib/hosted-mailbox/store", () => ({
  buildHostedMailboxLiveItemWhere: () => ({}),
  decodeHostedMailboxStoredPayloads: m.decodeMailbox,
  readHostedMailboxConversationWakeByAssistantInputId: m.wake,
}));
vi.mock("../src/lib/hosted-groups/group-message-sender", () => ({ resolveHostedGroupMessageSenderMemberId: m.sender }));
vi.mock("../src/lib/hosted-routing/thread-route-store", () => ({ lockHostedThreadRouteByThreadIdentityTx: vi.fn(), assertHostedThreadRouteEgressAuthority: m.route, readHostedThreadRouteByThreadIdentity: m.currentRoute }));
vi.mock("../src/lib/game/chat-membership", async (importOriginal) => ({
  ...await importOriginal<object>(), requireExactGameChat: m.exact, readGameChatPlayerIds: m.players,
  readGameChatAudience: m.audience, readGameChatAuthority: m.groupAuthority, readGroupGameNoticeAuthority: m.groupAuthority,
  hasGameChatRestriction: async () => false,
}));
vi.mock("../src/lib/game/service", () => ({
  readGameRecapMaterial: m.recapMaterial,
  runGameCommand: m.run,
  runGameChatUpdate: m.run,
  readGameChatState: m.read,
  readGameChatStateProjection: async (
    containerMemberId: string,
    playerMemberIds: readonly string[],
    actorMemberId?: string,
    multiplayer = true,
    prepared?: unknown,
    includeRoomProfiles = false,
  ) => {
    const preloaded = await m.projection(containerMemberId, playerMemberIds, actorMemberId, multiplayer, prepared, includeRoomProfiles);
    if (preloaded) return preloaded;
    const state = await m.read(
      containerMemberId,
      playerMemberIds,
      actorMemberId,
      multiplayer,
      ...(prepared !== undefined ? [prepared] : []),
    );
    return { state, gameLoreRows: undefined };
  },
  readGameChatProfiles: m.profiles,
  // The stored story stays the mock's value; the video Web accepted rides beside it.
  acceptGameRecap: async (...input: unknown[]) => {
    const recap = await m.sealRecap(...input);
    return recap ? { recap, video: m.acceptedVideo.value } : null;
  },
}));
vi.mock("../src/lib/game/chat-photo", () => ({ handleGameChatPhoto: m.photo }));
vi.mock("../src/lib/game/recap-asset-access", () => ({ readRecapEnvelope: async () => null }));
vi.mock("../src/lib/hosted-groups/participant-member", () => ({ lookupHostedGroupParticipantMemberByHandle: m.participant }));
import { buildHostedExecutionLinqConversationMessageWake } from "@murphai/hosted-execution";
import { hostedGameToolRequestSchema, hostedGameToolResponseSchema } from "@murphai/hosted-execution/runtime-control";
import { gameGroupLoreFingerprint, gamePairLoreFingerprint } from "../src/lib/game/audience";
import { handleGameChatTool } from "../src/lib/game/chat-tool";
const group = "container_synthetic";
const actor = "player_synthetic";
const origin = { kind: "accepted_input" as const, assistantInputId: "ain_" + "a".repeat(32) };
const read = { memberId: group, runtimeIdentity: null, request: { action: "read_game" as const, origin } };
const update = { ...read, request: { action: "update_game" as const, origin, update: { operation: "approve" as const, gameId: "game_synthetic", proposalId: "proposal_synthetic" } } };
function wake(overrides: object = {}) {
  return { userId: group, occurredAt: new Date().toISOString(), message: { channel: "linq", linqMessage: { isFromMe: false, threadIsDirect: false, chatId: "chat_synthetic" }, routeAuthority: { channel: "linq", containerMemberId: group, threadId: "chat_synthetic" }, ...overrides } };
}
describe("game chat tool authority", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
  beforeEach(() => {
    vi.resetAllMocks(); vi.stubEnv("HOSTED_ONBOARDING_PUBLIC_BASE_URL", "https://recaps.murph.test"); m.players.mockResolvedValue([actor, "other_synthetic"]); m.exact.mockResolvedValue([actor, "other_synthetic"]); m.wake.mockResolvedValue(wake()); m.sender.mockResolvedValue(actor); m.game.mockResolvedValue({ id: "game_synthetic", invitees: [], players: [{ memberId: actor }, { memberId: "other_synthetic" }] }); m.read.mockResolvedValue({ games: [] }); m.mailbox.mockResolvedValue([]); m.decodeMailbox.mockResolvedValue([]);
    m.loreRows.mockResolvedValue([{ id: "game_synthetic", maxPlayers: 2, audienceKey: null }]);
    m.run.mockResolvedValue({ ok: true, game: { privateRelationship: "synthetic-private", entries: ["private-image"], reply: { text: "synthetic-private-reply", audio: "private-reply-audio" } } });
  });
  it.each(["read_game", "write_recap"] as const)("keeps unretired %s unavailability nonterminal and retries temporary roster failures", async action => {
    const origin = { kind: "game_recap" as const, gameId: "game_synthetic", eventId: "game-recap:game_synthetic" };
    const request = action === "read_game" ? { action, origin } : { action, origin, priorChatLines: [], recap: { pages: [], chatLine: "Synthetic story" } };
    m.recapMaterial.mockResolvedValue(null);
    expect(await handleGameChatTool({ memberId: group, runtimeIdentity: null, request }))
      .toEqual({ action, result: { status: "unavailable", error: "recap_authority_unavailable" } });
    expect(m.recapMaterial).toHaveBeenCalledExactlyOnceWith(origin.gameId, group, [actor, "other_synthetic"], origin.eventId, undefined);
    m.recapMaterial.mockClear();
    const unavailable = new Error("Synthetic roster unavailable");
    m.exact.mockRejectedValueOnce(unavailable);
    await expect(handleGameChatTool({ memberId: group, runtimeIdentity: null, request })).rejects.toBe(unavailable);
    expect(m.recapMaterial).not.toHaveBeenCalled();
  });
  it("keeps app replies out of tool responses and read_game", async () => {
    for (const request of [read, update]) {
      const result = await handleGameChatTool(request);
      expect(JSON.stringify(result)).not.toContain("synthetic-private-reply");
      expect(JSON.stringify(result)).not.toContain("private-reply-audio");
      expect(JSON.stringify(result)).not.toContain('"reply":');
    }
  });
  it("routes set_reminder as the current sender and returns delivery reach without a shared state", async () => {
    m.run.mockResolvedValueOnce({ ok: true, reaches: "none", reminders: { minutes: 1080 } });
    const request = { action: "update_game" as const, origin, update: { operation: "set_reminder" as const, gameId: "game_synthetic", minutes: 1080 } };
    expect(await handleGameChatTool({ ...read, request })).toEqual({ action: "update_game", result: { status: "ok", reaches: "none" } });
    expect(m.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actorMemberId: actor, update: request.update }));
    expect(m.read).not.toHaveBeenCalled();
  });
  it("disables paid-group reads and mutations when the game flag is off", async () => {
    vi.stubEnv("MURPH_GAME_ENABLED", "false");
    expect((await handleGameChatTool(read)).result.status).toBe("unavailable");
    expect((await handleGameChatTool(update)).result.status).toBe("unavailable");
    expect(m.run).not.toHaveBeenCalled(); expect(m.read).not.toHaveBeenCalled(); expect(m.exact).not.toHaveBeenCalled();
  });
  it("returns player references only to marked reads, preserving old strict readers", async () => {
    const players = [{ memberId: actor, firstName: "Ava", timeZone: "UTC" }, { memberId: "other_synthetic", firstName: null, timeZone: null }];
    m.profiles.mockResolvedValue(players);
    const legacy = await handleGameChatTool(read);
    expect(legacy.result).not.toHaveProperty("state.players");
    expect(m.profiles).not.toHaveBeenCalled();
    const next = await handleGameChatTool({ ...read, request: { ...read.request, includePlayers: true } });
    expect(next.result).toHaveProperty("state.players", players.map(p => ({ ...p, isSender: p.memberId === actor })));
    expect(m.profiles).toHaveBeenCalledExactlyOnceWith([actor, "other_synthetic"]);
    expect(m.read).toHaveBeenLastCalledWith(group, [actor, "other_synthetic"], actor, false);
  });
  it("keeps verified room profiles available when setting up the first game", async () => {
    const players = [{ memberId: actor, firstName: "Ava", timeZone: "UTC" }, { memberId: "other_synthetic", firstName: "Sam", timeZone: "UTC" }];
    m.audience.mockResolvedValue({ memberIds: players.map(player => player.memberId), threadId: "chat_synthetic" });
    m.profiles.mockResolvedValue(players);
    const result = await handleGameChatTool({ ...read, multiplayer: true, request: { ...read.request, includePlayers: true } });
    expect(result.result).toHaveProperty("state.players", players.map(player => ({ ...player, isSender: player.memberId === actor })));
    expect(m.profiles).toHaveBeenCalledExactlyOnceWith(players.map(player => player.memberId));
  });
  it("reads a scheduled exact pair neutrally without sender or photo authority", async () => {
    const players = [{ memberId: actor, firstName: "Ava", timeZone: "UTC" }, { memberId: "other_synthetic", firstName: "Sam", timeZone: "UTC" }];
    m.profiles.mockResolvedValue(players);
    const result = await handleGameChatTool({ ...read, request: { action: "read_game", origin: { kind: "automation_occurrence", automationId: "automation_game_read", occurrenceAt: "2030-04-01T20:00:00Z" }, includePlayers: true } });
    expect(result).toEqual({ action: "read_game", result: { status: "ok", state: { games: [], players: players.map(p => ({ ...p, isSender: false })) } } });
    expect(result.result).not.toHaveProperty("state.photoCheckIn");
    expect(m.read).toHaveBeenCalledExactlyOnceWith(group, [actor, "other_synthetic"], undefined, false);
    expect(m.runtime).toHaveBeenCalledExactlyOnceWith(expect.anything(), group, null);
    expect(m.access).toHaveBeenCalledExactlyOnceWith(group, expect.anything());
    expect(m.wake).not.toHaveBeenCalled(); expect(m.sender).not.toHaveBeenCalled(); expect(m.run).not.toHaveBeenCalled(); expect(m.photo).not.toHaveBeenCalled();
  });
  it("refuses a capable scheduled read with no member identities", async () => {
    m.audience.mockResolvedValue({ memberIds: [], threadId: "chat_synthetic" });
    const result = await handleGameChatTool({ ...read, multiplayer: true, request: {
      action: "read_game", origin: { kind: "automation_occurrence", automationId: "automation_game_read", occurrenceAt: "2030-04-01T20:00:00Z" },
    } });
    expect(result.result.status).toBe("unavailable");
    expect(m.read).not.toHaveBeenCalled();
  });

  it("keeps the full roster proof for a capable scheduled read", async () => {
    const audience = { memberIds: [actor, "other_synthetic"], threadId: "chat_synthetic", contacts: [{ kind: "email", value: "a@example.test" }, { kind: "email", value: "b@example.test" }, { kind: "email", value: "unresolved@example.test" }], keys: { current: "key", candidates: ["key"] } };
    m.audience.mockResolvedValue(audience);
    await handleGameChatTool({ ...read, multiplayer: true, request: { action: "read_game", origin: { kind: "automation_occurrence", automationId: "automation_game_read", occurrenceAt: "2030-04-01T20:00:00Z" } } });
    expect(m.read).toHaveBeenCalledExactlyOnceWith(group, audience.memberIds, undefined, true, audience);
    expect(m.audience).toHaveBeenCalledOnce(); expect(m.exact).not.toHaveBeenCalled();
  });
  it.each(["changed", "extra", "disabled", "runtime", "access"])("refuses a scheduled read when %s authority fails", async (failure) => {
    const request = { ...read, request: { action: "read_game" as const, origin: { kind: "automation_occurrence" as const, automationId: "automation_game_read", occurrenceAt: "2030-04-01T20:00:00Z" }, includePlayers: true as const } };
    if (failure === "changed") m.exact.mockRejectedValue(new Error("Roster changed"));
    if (failure === "extra") m.exact.mockResolvedValue([actor, "other_synthetic", "third_synthetic"]);
    if (failure === "disabled") vi.stubEnv("MURPH_GAME_ENABLED", "false");
    if (failure === "runtime" || failure === "access") {
      m[failure].mockRejectedValue(new Error("Authority expired"));
      await expect(handleGameChatTool(request)).rejects.toThrow("Authority expired");
    } else expect((await handleGameChatTool(request)).result.status).toBe("unavailable");
    expect(m.read).not.toHaveBeenCalled(); expect(m.profiles).not.toHaveBeenCalled(); expect(m.run).not.toHaveBeenCalled(); expect(m.photo).not.toHaveBeenCalled();
  });
  it("allows an exact-pair read and create before any game but no other write", async () => {
    m.game.mockResolvedValue(null);
    expect((await handleGameChatTool(read)).result.status).toBe("ok");
    const creation = { operation: "create" as const, gameId: "game_new_chat", terms: {
      tasks: [{ memberId: actor, text: "Walk" }, { memberId: "other_synthetic", text: "Read" }],
      schedule: { days: [0, 1, 2, 3, 4, 5, 6] }, stakes: [{ kind: "prize" as const, item: "Lunch" }],
    } };
    expect((await handleGameChatTool({ ...read, request: { action: "update_game", origin, update: creation } })).result.status).toBe("ok");
    expect(m.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actorMemberId: actor, update: creation }));
    expect((await handleGameChatTool(update)).result.status).toBe("unavailable");
    expect(m.run).toHaveBeenCalledTimes(1);
  });
  it("authorizes an addressed rematch's signed invitee, never an unknown bearer or wrong pair", async () => {
    m.game.mockResolvedValue({ id: "game_rematch", status: "invited", previousGameId: "game_previous", createdBy: "other_synthetic", invitees: [{ memberId: actor }], players: [{ memberId: "other_synthetic" }] });
    const request = { ...read, request: { action: "update_game" as const, origin, update: { operation: "approve" as const, gameId: "game_rematch", expectedTermsVersion: 1 } } };
    expect((await handleGameChatTool(request)).result.status).toBe("ok");
    expect(m.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actorMemberId: actor, update: request.request.update }));
    for (const inviteeMemberId of [null, "third_synthetic"]) {
      m.game.mockResolvedValue({ id: "game_rematch", status: "invited", previousGameId: "game_previous", createdBy: "other_synthetic", invitees: [{ memberId: inviteeMemberId }], players: [{ memberId: "other_synthetic" }] });
      expect((await handleGameChatTool(request)).result.status).toBe("unavailable");
    }
    expect(m.run).toHaveBeenCalledTimes(1);
  });
  it("refuses create in a three-person room and when the signed sender is outside the pair", async () => {
    const request = { ...read, request: { action: "update_game" as const, origin, update: { operation: "create" as const, gameId: "game_new_chat", terms: {
      tasks: [{ memberId: actor, text: "Walk" }, { memberId: "other_synthetic", text: "Read" }], schedule: { days: [0] }, stakes: [{ kind: "dare" as const, item: "Sing" }],
    } } } };
    m.players.mockResolvedValue([actor, "other_synthetic", "third_synthetic"]);
    expect((await handleGameChatTool(request)).result.status).toBe("unavailable");
    m.players.mockResolvedValue([actor, "other_synthetic"]);
    m.sender.mockResolvedValue("third_synthetic");
    expect((await handleGameChatTool(request)).result.status).toBe("unavailable");
    expect(m.run).not.toHaveBeenCalled();
  });
  it("uses the authenticated sender and exact pair in any room; never forwards the private app view", async () => {
    const result = await handleGameChatTool(update);
    expect(result).toEqual({ action: "update_game", result: { status: "ok", state: { games: [] } } });
    expect(m.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actorMemberId: actor, chatContainerMemberId: group, update: { operation: "approve", gameId: "game_synthetic", proposalId: "proposal_synthetic" } }));
    expect(m.game).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      OR: expect.arrayContaining([expect.objectContaining({ AND: [{ players: { some: { memberId: actor } } }, { players: { some: { memberId: "other_synthetic" } } }] })]),
      id: "game_synthetic",
    }) }));
    expect(m.game.mock.calls[0][0].where).not.toHaveProperty("chatContainerMemberId");
    expect(m.run.mock.calls[0][0].chatPlayerMemberIds).toEqual([actor, "other_synthetic"]);
    expect(m.access).toHaveBeenCalledWith(group, expect.anything());
    expect(m.access).not.toHaveBeenCalledWith(actor, expect.anything());
    expect(JSON.stringify(result)).not.toContain("private");
  });
  it.each([
    { linqMessage: { isFromMe: true, threadIsDirect: false, chatId: "chat_synthetic" } },
    { linqMessage: { isFromMe: false, threadIsDirect: true, chatId: "chat_synthetic" } },
    { routeAuthority: { channel: "linq", containerMemberId: "other", threadId: "chat_synthetic" } },
    { routeAuthority: { channel: "linq", containerMemberId: group, threadId: "other" } },
  ])("rejects non-group, self-authored or mismatched routing %j", async (overrides) => {
    m.wake.mockResolvedValue(wake(overrides));
    expect((await handleGameChatTool(update)).result.status).toBe("unavailable");
    expect(m.run).not.toHaveBeenCalled(); expect(m.read).not.toHaveBeenCalled();
  });
  it("rejects a person outside this game's players", async () => {
    m.game.mockResolvedValue(null);
    expect((await handleGameChatTool(update)).result.status).toBe("unavailable");
    expect(m.run).not.toHaveBeenCalled();
  });
  it.each(["like", "heart"])("approves as the synthetic Linq %s reactor through the real sender resolver", async reaction => {
    const { resolveHostedGroupMessageSenderMemberId } = await vi.importActual<typeof import("../src/lib/hosted-groups/group-message-sender")>("../src/lib/hosted-groups/group-message-sender");
    m.sender.mockImplementation(resolveHostedGroupMessageSenderMemberId);
    m.participant.mockResolvedValue({ core: { id: "other_synthetic" } });
    const reactionWake = buildHostedExecutionLinqConversationMessageWake({
      eventId: "event_reaction", senderMemberId: actor, contactKind: "email", contactLookupKey: "hclk_synthetic", occurredAt: new Date().toISOString(), userId: group,
      routeAuthority: { channel: "linq", containerMemberId: group, threadId: "chat_synthetic" },
      linqMessage: { affirmativeReaction: true, reactionEligible: false, chatId: "chat_synthetic", from: "sam@example.test", isFromMe: false, threadIsDirect: false,
        messageId: "event_reaction", parts: [{ type: "text", value: `Reacted with a ${reaction} reaction.` }],
        replyToMessageId: "murph_waiting_ask", service: "imessage" },
    });
    m.wake.mockResolvedValue(reactionWake);
    m.run.mockImplementationOnce(async input => {
      await input.beforeMutationTx({ game: { findFirst: m.game } });
      return { ok: true, game: null };
    });
    expect((await handleGameChatTool(update)).result.status).toBe("ok");
    expect(m.participant).toHaveBeenCalledTimes(2);
    expect(m.participant).toHaveBeenLastCalledWith(expect.objectContaining({ handle: "sam@example.test" }));
    expect(m.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actorMemberId: "other_synthetic", update: update.request.update }));
    expect(m.read).toHaveBeenCalledExactlyOnceWith(group, [actor, "other_synthetic"], "other_synthetic", false);
  });
  it.each([24 * 60 * 60 * 1000 - 1, 24 * 60 * 60 * 1000])("approves for the earlier message's sender at age %i, not the current speaker", async age => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2030-04-02T12:00:00.000Z"));
    const earlierRef = "ain_" + "b".repeat(32);
    const earlierWake = { ...wake({ senderMemberId: "other_synthetic" }), occurredAt: new Date(Date.now() - age).toISOString() };
    m.wake.mockImplementation(async ({ assistantInputId }) => assistantInputId === earlierRef ? earlierWake : wake({ senderMemberId: actor }));
    m.sender.mockImplementation(async ({ wake }) => wake.message.senderMemberId);
    m.run.mockImplementationOnce(async input => {
      await input.beforeMutationTx({ game: { findFirst: m.game } });
      return { ok: true, game: null };
    });
    const request = { ...update.request, origin: { ...origin, assistantInputId: earlierRef } };
    expect((await handleGameChatTool({ ...read, request })).result.status).toBe("ok");
    expect(m.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actorMemberId: "other_synthetic", update: request.update }));
    expect(m.sender).toHaveBeenCalledTimes(2);
    expect(m.sender).toHaveBeenLastCalledWith(expect.objectContaining({ wake: earlierWake }));
    expect(m.read).toHaveBeenCalledExactlyOnceWith(group, [actor, "other_synthetic"], "other_synthetic", false);
  });
  it.each(["read_game", "update_game", "game_photo"] as const)("refuses a message over 24 hours old for %s", async action => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2030-04-02T12:00:00.000Z"));
    m.wake.mockResolvedValue({ ...wake(), occurredAt: "2030-04-01T11:59:59.999Z" });
    const request = action === "read_game" ? read.request : action === "update_game" ? update.request
      : { action, origin, photo: { operation: "save" as const, gameId: "game_synthetic" } };
    expect((await handleGameChatTool({ ...read, request })).result).toEqual({ status: "rejected",
      error: "INVALID_REQUEST: Use that player's own message in this chat from the last 24 hours, or ask them to say it again." });
    expect(m.run).not.toHaveBeenCalled(); expect(m.read).not.toHaveBeenCalled(); expect(m.photo).not.toHaveBeenCalled();
  });
  it("rechecks the age inside the mutation transaction and explains expiry", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2030-04-02T12:00:00.000Z"));
    m.wake.mockResolvedValue({ ...wake(), occurredAt: "2030-04-01T12:00:00.000Z" });
    m.run.mockImplementationOnce(async input => {
      vi.setSystemTime(new Date("2030-04-02T12:00:00.001Z"));
      await input.beforeMutationTx({ game: { findFirst: m.game } });
      throw new Error("Expired input must not reach the mutation");
    });
    expect((await handleGameChatTool(update)).result).toMatchObject({ status: "rejected", error: expect.stringContaining("last 24 hours") });
    expect(m.read).not.toHaveBeenCalled();
  });
  it("rechecks the runtime and actor inside the game mutation transaction", async () => {
    await handleGameChatTool(update);
    const callback = m.run.mock.calls[0]?.[0].beforeMutationTx;
    m.sender.mockResolvedValue("different-player");
    const tx = { game: { findFirst: m.game } };
    await expect(callback(tx)).rejects.toThrow("authority changed");
    expect(m.runtime).toHaveBeenCalledTimes(2);
  });
  it("blocks shared reads and mutations when an extra human joins the provider chat", async () => {
    m.exact.mockRejectedValue(new Error("Game roster changed"));
    expect((await handleGameChatTool(read)).result.status).toBe("unavailable");
    expect((await handleGameChatTool(update)).result.status).toBe("unavailable");
    expect(m.run).not.toHaveBeenCalled(); expect(m.read).not.toHaveBeenCalled();
  });
  it("checks the provider roster again after mutation before returning shared words", async () => {
    m.exact.mockResolvedValueOnce([actor, "other_synthetic"]).mockRejectedValueOnce(new Error("Game roster changed"));
    await expect(handleGameChatTool(update)).rejects.toThrow("Game roster changed");
    expect(m.run).toHaveBeenCalledOnce(); expect(m.read).not.toHaveBeenCalled();
  });
  it("passes only the provider-proven pair and rechecks accepted source actors for a photo save", async () => {
    m.photo.mockResolvedValue({ status: "ok", photoOutcome: "saved" });
    const request = { action: "game_photo" as const, origin, photo: { operation: "save" as const, gameId: "game_synthetic", sourceMessageRef: origin.assistantInputId, attachmentOrdinal: 1 } };
    expect((await handleGameChatTool({ ...read, request })).result).toMatchObject({ status: "ok", photoOutcome: "saved" });
    const bridge = m.photo.mock.calls[0][0];
    expect(bridge).toMatchObject({ actor, containerMemberId: group, playerMemberIds: [actor, "other_synthetic"] });
    expect(m.game.mock.calls[0][0].where).toMatchObject({ id: "game_synthetic" });
    expect(m.game.mock.calls[0][0].where).not.toHaveProperty("chatContainerMemberId");
    const tx = { game: { findFirst: m.game } };
    m.wake.mockClear();
    expect((await bridge.authorize(tx, origin.assistantInputId)).actor).toBe(actor);
    expect(m.wake).toHaveBeenCalledTimes(1);
    m.players.mockResolvedValue([actor, "new_person"]);
    expect(await bridge.authorize(tx, origin.assistantInputId)).toBeNull();
  });
  it.each(["update_game", "game_photo"] as const)("keeps the complete fresh audience after %s", async action => {
    const initial = { memberIds: [actor, "other_synthetic"], threadId: "chat_synthetic", contacts: [{ kind: "email", value: "a@example.test" }, { kind: "email", value: "b@example.test" }], keys: { current: "key-old", candidates: ["key-old"] } };
    const photo = { operation: "save" as const, gameId: "game_synthetic", sourceMessageRef: origin.assistantInputId, attachmentOrdinal: 1 };
    const request = action === "update_game" ? update.request : { action, origin, photo };
    m.photo.mockResolvedValue({ status: "ok", photoOutcome: "saved" });
    for (const change of ["addition", "member_addition", "replacement", "unchanged", "rotation"] as const) {
      m.read.mockClear(); m.run.mockClear(); m.photo.mockClear();
      const groupGame = change === "replacement";
      const before = groupGame ? { ...initial, contacts: [...initial.contacts, { kind: "email", value: "unjoined@example.test" }] } : initial;
      m.game.mockResolvedValue({ id: "game_synthetic", maxPlayers: groupGame ? 10 : 2, chatContainerMemberId: group, invitees: [], players: initial.memberIds.map(memberId => ({ memberId })) });
      m.groupAuthority.mockResolvedValue(before);
      const after = { ...before, keys: change === "rotation" ? { current: "key-new", candidates: ["key-new", "key-old"] } : change === "unchanged" ? before.keys : { current: "different-audience", candidates: ["different-audience"] },
        memberIds: change === "member_addition" ? [...before.memberIds, "bystander"] : before.memberIds,
        contacts: change === "addition" || change === "member_addition" ? [...before.contacts, { kind: "email", value: "outside@example.test" }] : change === "replacement" ? [...initial.contacts, { kind: "email", value: "replacement@example.test" }] : before.contacts };
      m.audience.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
      expect((await handleGameChatTool({ ...read, multiplayer: true, request })).result.status).toBe("ok");
      expect(m.read).toHaveBeenCalledExactlyOnceWith(group, after.memberIds, actor, true, after);
      expect(action === "update_game" ? m.run : m.photo).toHaveBeenCalledOnce();
    }
  });
  it("passes the provider-proven pair to the shared projection", async () => {
    await handleGameChatTool(read);
    expect(m.read).toHaveBeenCalledExactlyOnceWith(group, [actor, "other_synthetic"], actor, false);
  });
  it("returns lore guidance only when this room's shared game is live", async () => {
    const game = { id: "game_synthetic", status: "live" as const, startsOn: null, lengthDays: 7,
      terms: { n: 1, fromDay: 0, tasks: [], schedule: { count: 3 }, stakes: [] }, players: [actor, "other_synthetic"].map((memberId, seat) => ({ memberId, seat, firstName: "Player", dayOne: null, timeZone: "UTC" })), pendingChange: null,
      changeControls: { canStartNow: false, canEdit: false, canEditSchedule: false, canEditStartDate: false, editableFromDay: null } };
    m.read.mockResolvedValue({ games: [game] });
    expect((await handleGameChatTool(read)).result).toMatchObject({ status: "ok", loreGuidance: expect.stringContaining("murph.game_lore"), loreFingerprint: gamePairLoreFingerprint([actor, "other_synthetic"]) });
    for (const registered of [false, true]) {
      m.audience.mockResolvedValue({ memberIds: registered ? [actor, "other_synthetic", "bystander"] : [actor, "other_synthetic"],
        contacts: ["player-a", "player-b", "bystander"], resolvedContacts: [], keys: { current: null, candidates: [] }, threadId: "chat" });
      const expanded = await handleGameChatTool({ ...read, multiplayer: true });
      expect(expanded.result).toMatchObject({ status: "ok" });
      expect(expanded.result).not.toHaveProperty("loreFingerprint");
    }
    m.read.mockResolvedValue({ games: [{ ...game, status: "settled" }] });
    expect((await handleGameChatTool(read)).result).not.toHaveProperty("loreGuidance");
  });
  it.each(["accepted_input", "automation_occurrence"])("resolves group lore from every authorized game for %s reads", async kind => {
    const audienceKey = "synthetic-original-audience";
    const audience = { memberIds: [actor, "other_synthetic"], threadId: "chat_synthetic", contacts: [{ kind: "email", value: "a@example.test" }, { kind: "email", value: "b@example.test" }], keys: { current: "rotated-key", candidates: ["rotated-key", audienceKey] } };
    m.audience.mockResolvedValue(audience);
    const request = { ...read, multiplayer: true, request: { action: "read_game" as const, origin: kind === "accepted_input" ? origin : { kind: "automation_occurrence" as const, automationId: "automation_synthetic", occurrenceAt: "2030-04-01T20:00:00Z" } } };
    const game = { id: "game_synthetic", maxPlayers: 10, status: "live", startsOn: null, lengthDays: 7,
      terms: { n: 1, fromDay: 0, tasks: [], schedule: { count: 3 }, stakes: [] },
      players: audience.memberIds.map((memberId, seat) => ({ memberId, seat, firstName: "Alex", timeZone: "UTC", dayOne: "2030-04-01" })), pendingChange: null,
      changeControls: { canStartNow: false, canEdit: false, canEditSchedule: false, canEditStartDate: false, editableFromDay: null } };
    const row = { id: game.id, maxPlayers: 10, audienceKey };
    m.read.mockResolvedValue({ games: [game] }); m.loreRows.mockResolvedValue([row]);
    const expected = { loreGuidance: expect.stringContaining("murph.game_lore"), loreFingerprint: gameGroupLoreFingerprint(audienceKey) };
    const result = await handleGameChatTool(request);
    expect(result.result).toMatchObject(expected);
    expect(JSON.stringify(result)).not.toContain(audienceKey);
    expect(m.loreRows).toHaveBeenLastCalledWith({ where: { id: { in: [game.id] } }, select: { id: true, maxPlayers: true, audienceKey: true }, take: 1 });
    // A departure changes the visible seats, not the original-audience key.
    m.read.mockResolvedValue({ games: [{ ...game, players: game.players.slice(0, 1) }] });
    expect((await handleGameChatTool(request)).result).toMatchObject(expected);
    // Rematches and earlier games for the same audience share the notebook.
    m.read.mockResolvedValue({ games: [game, { ...game, id: "earlier", status: "settled" }] });
    m.loreRows.mockResolvedValue([row, { ...row, id: "earlier" }]);
    expect((await handleGameChatTool(request)).result).toMatchObject(expected);
    for (const rows of [[{ ...row, audienceKey: null }], []]) {
      m.read.mockResolvedValue({ games: [game] }); m.loreRows.mockResolvedValue(rows);
      expect((await handleGameChatTool(request)).result).not.toHaveProperty("loreFingerprint");
    }
    // Every status participates: a live pair plus an invited group is ambiguous.
    m.read.mockResolvedValue({ games: [{ ...game, maxPlayers: undefined }, { ...game, id: "invited", status: "invited", players: game.players.slice(0, 1) }] });
    m.loreRows.mockResolvedValue([{ ...row, maxPlayers: 2, audienceKey: null }, { ...row, id: "invited" }]);
    const mixed = await handleGameChatTool(request);
    expect(mixed.result).not.toHaveProperty("loreFingerprint");
    expect(mixed.result).not.toHaveProperty("loreGuidance");
    m.read.mockResolvedValue({ games: [{ ...game, status: "settled" }] });
    m.loreRows.mockClear();
    expect((await handleGameChatTool(request)).result).not.toHaveProperty("loreFingerprint");
    expect(m.loreRows).not.toHaveBeenCalled();
  });
  it("reuses preloaded profiles and lore rows from readGameChatStateProjection without duplicate DB/KMS calls", async () => {
    const audienceKey = "synthetic-preloaded-audience";
    const audience = { memberIds: [actor, "other_synthetic"], threadId: "chat_synthetic", contacts: [{ kind: "email", value: "a@example.test" }, { kind: "email", value: "b@example.test" }], keys: { current: audienceKey, candidates: [audienceKey] } };
    m.audience.mockResolvedValue(audience);
    const game = { id: "game_preloaded", maxPlayers: 10 as const, status: "live" as const, startsOn: null, lengthDays: 7,
      terms: { n: 1, fromDay: 0, tasks: [], schedule: { count: 3 }, stakes: [] },
      players: audience.memberIds.map((memberId, seat) => ({ memberId, seat, firstName: seat ? "Sam" : "Ava", timeZone: "UTC", dayOne: "2030-04-01" })), pendingChange: null,
      changeControls: { canStartNow: false, canEdit: false, canEditSchedule: false, canEditStartDate: false, editableFromDay: null } };
    const preloadedProfiles = [
      { memberId: actor, firstName: "Ava", timeZone: "America/New_York" },
      { memberId: "other_synthetic", firstName: "Sam", timeZone: "America/Chicago" },
    ];
    m.projection.mockResolvedValueOnce({
      state: { games: [game] },
      profiles: preloadedProfiles,
      gameLoreRows: [{ id: game.id, maxPlayers: 10, audienceKey }],
    });
    const result = await handleGameChatTool({ ...read, multiplayer: true, request: { ...read.request, includePlayers: true } });
    expect(result.result).toMatchObject({
      status: "ok",
      loreGuidance: expect.stringContaining("murph.game_lore"),
      loreFingerprint: gameGroupLoreFingerprint(audienceKey),
      state: {
        games: [game],
        players: [
          { memberId: actor, firstName: "Ava", timeZone: "America/New_York", isSender: true },
          { memberId: "other_synthetic", firstName: "Sam", timeZone: "America/Chicago", isSender: false },
        ],
      },
    });
    expect(m.projection).toHaveBeenCalledExactlyOnceWith(group, audience.memberIds, actor, true, audience, true);
    expect(m.profiles).not.toHaveBeenCalled();
    expect(m.loreRows).not.toHaveBeenCalled();
  });
  it("re-queries authorization with a fresh cache when post-mutation revalidation runs", async () => {
    const { canReadGameChatProjection, createGameChatAudienceCheckCache } = await vi.importActual<typeof import("../src/lib/game/chat-membership")>("../src/lib/game/chat-membership");
    const { filterReadableGameChatRows } = await vi.importActual<typeof import("../src/lib/game/service")>("../src/lib/game/service");
    m.currentRoute.mockResolvedValue({ containerMemberId: group });
    m.block.mockResolvedValue(null);
    m.restriction.mockResolvedValue(null);
    const audience = {
      memberIds: [actor, "other_synthetic"],
      contacts: [],
      resolvedContacts: [],
      keys: { current: "audience-key", candidates: ["audience-key"] },
      threadId: "chat_synthetic",
    };
    const row = {
      id: "game_recheck",
      status: "live",
      maxPlayers: 10,
      chatContainerMemberId: group,
      audienceKey: "audience-key",
      createdBy: actor,
      previousGameId: null,
      players: [
        { memberId: actor, seat: 0, leftAt: null },
        { memberId: "other_synthetic", seat: 1, leftAt: null },
      ],
      invitees: [],
    };
    const preMutationCache = createGameChatAudienceCheckCache();
    const context = { chatContainerMemberId: group, chatPlayerMemberIds: audience.memberIds, chatAudience: audience, audienceCheckCache: preMutationCache };
    expect(await canReadGameChatProjection(row, context)).toBe(true);
    expect(m.block).toHaveBeenCalledTimes(1);

    // Simulate a newly added block after the initial read.
    m.block.mockResolvedValue({ blockerMemberId: actor });
    const loaded = [{ row }];
    const candidateById = new Map([[row.id, row]]);
    // Unmutated with unchanged auth fields skips the redundant second pass.
    expect(await filterReadableGameChatRows(loaded, false, candidateById, context)).toEqual([row]);
    expect(m.block).toHaveBeenCalledTimes(1);
    // Mutated pass creates a fresh cache instead of serving the stale pre-mutation promise.
    expect(await filterReadableGameChatRows(loaded, true, candidateById, context)).toEqual([]);
    expect(m.block).toHaveBeenCalledTimes(2);
    expect(m.currentRoute).toHaveBeenCalledTimes(2);
  });
  it.each(["", ":synthetic_request"])("validates, saves and replays a recap without scoreLine", async (suffix) => {
    const recap = {
      pages: [
        { background: "night" as const, blocks: [{ kind: "headline" as const, text: "Ava opened the week on the mat" }] },
        { background: "sage" as const, blocks: [{ kind: "headline" as const, text: "Leo found the sauna clause" }] },
        { background: "paper" as const, blocks: [{ kind: "headline" as const, text: "Breakfast changed hands" }] },
      ],
      chatLine: "Sauna citizenship held. Open the week for the paperwork.",
    };
    m.recapMaterial.mockResolvedValue({
      entries: [], game: {}, players: ["Ava", "Leo"],
      validation: { playerNamesByMemberId: [{ memberId: actor, name: "Ava" }, { memberId: "other_synthetic", name: "Leo" }],
        result: [{ memberId: actor, name: "Ava", score: 3 }, { memberId: "other_synthetic", name: "Leo", score: 2 }],
        startedAt: new Date("2030-03-01T00:00:00.000Z"), settledAt: new Date("2030-03-09T09:00:00.000Z") },
    });
    const request = { action: "write_recap" as const,
      origin: { kind: "game_recap" as const, gameId: "game_synthetic", eventId: `game-recap:game_synthetic${suffix}` },
      priorChatLines: ["Sauna citizenship held. Earlier evidence arrived."], recap };

    const rejected = await handleGameChatTool({ memberId: group, request, runtimeIdentity: null });
    expect(m.recapMaterial).toHaveBeenLastCalledWith("game_synthetic", group, [actor, "other_synthetic"], request.origin.eventId, undefined);
    expect(rejected.result).toMatchObject({ status: "rejected", recapOutcome: expect.stringContaining('chatLine: repeats "sauna citizenship held"') });
    // A recap written after the game reads only that game's chat, never the next game's.
    expect(m.mailbox).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      occurredAt: { gte: new Date("2030-03-01T00:00:00.000Z"), lte: new Date("2030-03-09T09:00:00.000Z") } }) }));
    expect(m.sealRecap).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ recap: null }));

    const saved = { ...recap, chatLine: "Purple mat court adjourned. The week has the receipts." };
    m.sealRecap.mockReset();
    m.sealRecap.mockResolvedValueOnce(null).mockResolvedValueOnce(saved);
    const accepted = await handleGameChatTool({ memberId: group, request: { ...request, recap: saved }, runtimeIdentity: null });
    expect(accepted.result).toMatchObject({ status: "ok", recap: saved, chatLine: `${saved.chatLine}\nWatch the recap: https://recaps.murph.test/recap/game_synthetic` });
    expect(m.sealRecap.mock.calls[1][0].recap).toEqual(saved);
    const superlatives = [
      { memberId: actor, title: "Give the mat tenure", line: "The mat had a full week." },
      { memberId: "other_synthetic", title: "Book the sauna again", line: "The sauna kept its regular." },
    ];
    m.sealRecap.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...saved, superlatives });
    const rich = await handleGameChatTool({ memberId: group, request: { ...request, recap: { ...saved, superlatives } }, runtimeIdentity: null });
    expect(rich.result.recap?.superlatives).toEqual(superlatives);
    expect(m.sealRecap.mock.calls[3][0].recap).toEqual({ ...saved, superlatives });
    m.sealRecap.mockResolvedValueOnce(null).mockResolvedValueOnce(saved);
    await handleGameChatTool({ memberId: group, request: { ...request, recap: { ...saved, superlatives: [superlatives[0], { ...superlatives[1], memberId: "outsider" }] } }, runtimeIdentity: null });
    expect(m.sealRecap.mock.calls[5][0].recap).toEqual(saved);
    // Replay returns the canonical accepted story, including its cards.
    m.sealRecap.mockResolvedValueOnce({ ...saved, superlatives });
    const replay = await handleGameChatTool({ memberId: group, request: { ...request, recap: { ...saved, chatLine: "Ignore this retry candidate." } }, runtimeIdentity: null });
    expect(replay).toEqual(rich);
    expect(m.sealRecap).toHaveBeenCalledTimes(7);
    m.sealRecap.mockReset(); m.sealRecap.mockResolvedValue(null);
    expect(await handleGameChatTool({ memberId: group, request: { ...request, recap: saved }, runtimeIdentity: null }))
      .toEqual({ action: "write_recap", result: { status: "unavailable", error: "recap_authority_unavailable" } });
    expect(m.sealRecap).toHaveBeenCalledTimes(2);
    const audience = { memberIds: [actor, "other_synthetic"], threadId: "chat_synthetic", contacts: [{ kind: "email", value: "a@example.test" }, { kind: "email", value: "b@example.test" }], keys: { current: "pair-key", candidates: ["pair-key"] } };
    m.audience.mockResolvedValueOnce(audience).mockResolvedValueOnce({ ...audience,
      contacts: [...audience.contacts, { kind: "email", value: "unresolved@example.test" }], keys: { current: "changed-key", candidates: ["changed-key"] } });
    m.sealRecap.mockReset(); m.sealRecap.mockResolvedValue(null);
    const changed = await handleGameChatTool({ memberId: group, multiplayer: true, request: { ...request, recap: saved }, runtimeIdentity: null });
    expect(changed).toEqual({ action: "write_recap", result: { status: "unavailable", error: "recap_authority_unavailable" } });
    expect(m.sealRecap).toHaveBeenCalledTimes(2);
    expect(m.sealRecap).toHaveBeenNthCalledWith(2, expect.objectContaining({ recap: saved }));
  });
  it("returns the authorized stored recap on replay and records its server chat line", async () => {
    const stored = {
      pages: [
        { background: "night" as const, blocks: [{ kind: "headline" as const, text: "Stored page one" }] },
        { background: "sage" as const, blocks: [{ kind: "headline" as const, text: "Stored page two" }] },
        { background: "paper" as const, blocks: [{ kind: "headline" as const, text: "Stored page three" }] },
      ],
      scoreLine: "Leo owes Ava breakfast in bed.",
      chatLine: "The server kept this exact line.",
    };
    m.recapMaterial.mockResolvedValue({ entries: [], game: {}, players: ["Ava", "Leo"], validation: {
      playerNamesByMemberId: [{ memberId: actor, name: "Ava" }, { memberId: "other_synthetic", name: "Leo" }],
      result: [{ memberId: actor, name: "Ava", score: 3 }, { memberId: "other_synthetic", name: "Leo", score: 2 }],
      startedAt: new Date("2030-03-01T00:00:00.000Z"),
    } });
    m.sealRecap.mockResolvedValue(stored);
    const result = await handleGameChatTool({ memberId: group, runtimeIdentity: null, request: {
      action: "write_recap", origin: { kind: "game_recap", gameId: "game_synthetic", eventId: "game-recap:game_synthetic" },
      priorChatLines: [], recap: { ...stored, pages: [] },
    } });
    expect(result.result).toMatchObject({ status: "ok", recap: stored, chatLine: `${stored.chatLine}\nWatch the recap: https://recaps.murph.test/recap/game_synthetic` });
    expect(m.sealRecap).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ recap: null, beforeMutationTx: expect.any(Function) }));
    const authorize = m.sealRecap.mock.calls[0][0].beforeMutationTx;
    await authorize({});
    expect(m.runtime).toHaveBeenCalledTimes(2);
    expect(m.access).toHaveBeenCalledTimes(2);
  });
  it("keeps show completion, replay and recovery compatible with old response readers", async () => {
    const story = { treatment: "A train mystery", chatLine: "The train arrived.", pages: [
      { background: "paper" as const, blocks: [{ kind: "headline" as const, text: "The train was late" }, { kind: "scene" as const, scene: { cast: ["Leo", "Ava"], prompt: "Synthetic train scene.", faceY: 0.3 } }] },
    ], song: { title: "Train", style: "Folk", lyrics: ["Leo goes", "Ava stays"] } };
    m.recapMaterial.mockResolvedValue({ entries: [], game: {}, players: ["Leo", "Ava"], validation: { show: true, result: [], playerNamesByMemberId: [{ memberId: actor, name: "Leo" }, { memberId: "other_synthetic", name: "Ava" }], startedAt: new Date("2030-03-01T00:00:00Z") } });
    const origin = { kind: "game_recap" as const, gameId: "game_synthetic", eventId: "game-recap:game_synthetic" };
    const request = { action: "write_recap" as const, origin, priorChatLines: [], recap: story };
    m.sealRecap.mockResolvedValueOnce(null).mockResolvedValueOnce(story);
    const accepted = await handleGameChatTool({ memberId: group, runtimeIdentity: null, request });
    expect(accepted.result).toMatchObject({ status: "ok", chatLine: expect.stringContaining(story.chatLine) });
    expect(accepted.result).not.toHaveProperty("recap");
    expect(hostedGameToolResponseSchema.parse(accepted)).toEqual(accepted);
    expect(m.sealRecap.mock.calls[1][0].recap).toEqual(story);
    // Historical overlong requests reach replay before the new authoring cap.
    const historic = { ...story, treatment: "x".repeat(60) };
    m.sealRecap.mockResolvedValue(historic);
    const replayRequest = hostedGameToolRequestSchema.parse({ ...request, recap: historic });
    expect(await handleGameChatTool({ memberId: group, runtimeIdentity: null, request: replayRequest })).toEqual(accepted);
    const recovered = await handleGameChatTool({ memberId: group, runtimeIdentity: null, request: { action: "read_game", origin, recapRead: { kind: "recover" } } });
    expect(recovered.result).toMatchObject({ status: "ok", chatLine: accepted.result.chatLine });
    expect(recovered.result).not.toHaveProperty("recap");
    m.sealRecap.mockReset(); m.sealRecap.mockResolvedValue(null);
    const rejected = await handleGameChatTool({ memberId: group, runtimeIdentity: null, request: replayRequest });
    expect(rejected.result).toMatchObject({ status: "rejected", recapOutcome: expect.stringContaining("treatment") });
    expect(m.sealRecap).toHaveBeenCalledOnce();
  });
  it("prepares the story material when its optional Time read fails", async () => {
    const origin = { kind: "game_recap" as const, gameId: "game_synthetic", eventId: "game-recap:game_synthetic" };
    const timeWindows = [actor, "other_synthetic"].map(memberId => ({ memberId, from: "2030-01-07", to: "2030-01-11" }));
    m.recapMaterial.mockResolvedValue({ game: { id: origin.gameId }, entries: [], players: [], validation: {
      show: true, timeWindows, result: [], playerNamesByMemberId: [], startedAt: new Date(timeWindows[0]!.from), settledAt: new Date(timeWindows[0]!.to),
    } });
    const references = vi.spyOn(await import("../src/lib/game/recap-inputs"), "readRecapSourceReferences").mockResolvedValue([]);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      vi.mocked(readRecapTime).mockRejectedValueOnce(new Error("Unreadable synthetic receipt"));
      const response = await handleGameChatTool({ memberId: group, runtimeIdentity: null, request: { action: "read_game", origin, includeRecapTime: true } });
      expect(response.result).toMatchObject({ status: "ok", recapGame: { material: { game: { id: origin.gameId } } } });
      expect(response.result).not.toHaveProperty("recapGame.material.time");
      expect(warning).toHaveBeenCalledExactlyOnceWith("Hosted onboarding warning: game.recap.time-unavailable.", { warning: "game.recap.time-unavailable" });
    } finally { references.mockRestore(); warning.mockRestore(); }
  });
  it("answers with the video Web accepted only to a runtime that asked, on a write, a replay and a recovery", async () => {
    const story = { treatment: "A train mystery", chatLine: "The train arrived.", pages: [{ background: "paper" as const, blocks: [{ kind: "headline" as const, text: "The train" }] }] };
    const material = { entries: [], game: {}, players: ["Leo", "Ava"], validation: { show: true, result: [], playerNamesByMemberId: [{ memberId: actor, name: "Leo" }, { memberId: "other_synthetic", name: "Ava" }], startedAt: new Date("2030-03-01T00:00:00Z") } };
    m.recapMaterial.mockResolvedValue(material);
    const origin = { kind: "game_recap" as const, gameId: "game_synthetic", eventId: "game-recap:game_synthetic" };
    const hash = (char: string) => char.repeat(64), generationId = "a".repeat(32);
    const draft = (char: string) => ({ hash: hash(char), byteLength: 10, referenceIds: [], parts: [{ storageKey: `recap/${generationId}/${hash(char)}.mp4`, hash: hash(char), byteLength: 10 }] });
    const write = { action: "write_recap" as const, origin, priorChatLines: [], recap: story, assets: [] };
    const recover = (video?: true) => handleGameChatTool({ memberId: group, runtimeIdentity: null, request: { action: "read_game", origin, recapRead: { kind: "recover", ...(video ? { video } : {}) } } });
    try {
      // First acceptance: the candidate reaches the one writer, and the answer is what that writer stored.
      m.acceptedVideo.value = { generationId, hash: hash("c"), byteLength: 10 };
      m.sealRecap.mockResolvedValueOnce(null).mockResolvedValueOnce(story);
      const first = await handleGameChatTool({ memberId: group, runtimeIdentity: null, request: { ...write, video: draft("c") } });
      expect(first.result).toMatchObject({ status: "ok", recapVideo: m.acceptedVideo.value });
      expect(hostedGameToolResponseSchema.parse(first)).toEqual(first);
      expect(m.sealRecap.mock.calls[1][0]).toMatchObject({ recap: story, assets: [], video: { draft: draft("c"), material } });
      // A changed ledger total is authoritative for the page. Only matching pixels can accompany it.
      const time = { amount: 100800, memberIds: [actor, "other_synthetic"] } satisfies NonNullable<Awaited<ReturnType<typeof readRecapTime>>>;
      const timeWindows = time.memberIds.map(memberId => ({ memberId, from: "2030-04-02", to: "2030-04-05" }));
      m.recapMaterial.mockResolvedValue({ ...material, validation: { ...material.validation, timeWindows } });
      for (const current of [time, { ...time, amount: 102600 }, undefined]) {
        vi.mocked(readRecapTime).mockResolvedValueOnce(current);
        m.sealRecap.mockReset(); m.sealRecap.mockResolvedValueOnce(null).mockResolvedValueOnce(story);
        await handleGameChatTool({ memberId: group, runtimeIdentity: null, request: { ...write, timeAmount: time.amount, video: draft("c") } });
        const saved = m.sealRecap.mock.calls[1][0];
        expect(saved.time).toEqual(current);
        expect(!!saved.video).toBe(current?.amount === time.amount);
      }
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        vi.mocked(readRecapTime).mockRejectedValueOnce(new Error("Unreadable synthetic receipt"));
        m.sealRecap.mockReset(); m.sealRecap.mockResolvedValueOnce(null).mockResolvedValueOnce(story);
        const published = await handleGameChatTool({ memberId: group, runtimeIdentity: null, request: { ...write, timeAmount: time.amount, video: draft("c") } });
        expect(published.result).toMatchObject({ status: "ok" });
        const accepted = m.sealRecap.mock.calls[1][0];
        expect(accepted.recap).toEqual(story);
        expect(accepted.time).toBeUndefined();
        expect(accepted.video).toBeUndefined();
        expect(warning).toHaveBeenCalledExactlyOnceWith("Hosted onboarding warning: game.recap.time-unavailable.", { warning: "game.recap.time-unavailable" });
      } finally { warning.mockRestore(); }
      m.recapMaterial.mockResolvedValue(material);
      // A retry with a different file is answered before its draft is looked at, with the stored identity.
      m.sealRecap.mockReset(); m.sealRecap.mockResolvedValue(story);
      const retried = await handleGameChatTool({ memberId: group, runtimeIdentity: null, request: { ...write, video: draft("d") } });
      expect(retried).toEqual(first);
      expect(m.sealRecap).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ recap: null }));
      expect(m.sealRecap.mock.calls[0][0]).not.toHaveProperty("video");
      expect((await recover(true)).result).toMatchObject({ status: "ok", chatLine: first.result.chatLine, recapVideo: m.acceptedVideo.value });
      // A runtime that predates the field never receives it, whatever is stored.
      for (const result of [await handleGameChatTool({ memberId: group, runtimeIdentity: null, request: write }), await recover()]) {
        expect(result.result).toMatchObject({ status: "ok", chatLine: first.result.chatLine });
        expect(result.result).not.toHaveProperty("recapVideo");
      }
      // Web accepted the recap without a video: a retry that brings one is told so.
      m.acceptedVideo.value = null;
      expect((await handleGameChatTool({ memberId: group, runtimeIdentity: null, request: { ...write, video: draft("d") } })).result).toMatchObject({ status: "ok", recapVideo: null });
      expect((await recover(true)).result).toMatchObject({ status: "ok", recapVideo: null });
      // Nothing accepted: no identity, even when asked.
      m.sealRecap.mockReset(); m.sealRecap.mockResolvedValue(null);
      expect((await recover(true)).result).toEqual({ status: "ok", recapGame: { recovered: false } });
      // A candidate Web cannot read still reaches the writer, which drops it; asking is what earns the answer.
      m.sealRecap.mockReset(); m.sealRecap.mockResolvedValueOnce(null).mockResolvedValueOnce(story);
      const malformed = hostedGameToolRequestSchema.parse({ ...write, video: { ...draft("d"), durationMs: 1 } });
      expect((await handleGameChatTool({ memberId: group, runtimeIdentity: null, request: malformed })).result).toMatchObject({ status: "ok", recapVideo: null });
      expect(m.sealRecap.mock.calls[1][0]).toMatchObject({ recap: story, video: { draft: { ...draft("d"), durationMs: 1 } } });
      m.sealRecap.mockReset(); m.sealRecap.mockResolvedValue(null);
      // A plain recap never takes a candidate to the writer.
      m.recapMaterial.mockResolvedValue({ ...material, validation: { ...material.validation, show: undefined } });
      await handleGameChatTool({ memberId: group, runtimeIdentity: null, request: { ...write, assets: undefined, video: draft("d") } });
      for (const call of m.sealRecap.mock.calls) expect(call[0]).not.toHaveProperty("video");
    } finally { m.acceptedVideo.value = null; }
  });
  it("rejects timings for different final lyrics before sealing", async () => {
    m.recapMaterial.mockResolvedValue({ entries: [], game: {}, players: ["Leo", "Ava"], validation: { show: true, result: [], playerNamesByMemberId: [{ memberId: actor, name: "Leo" }, { memberId: "other_synthetic", name: "Ava" }] } });
    m.sealRecap.mockResolvedValue(null);
    const result = await handleGameChatTool({ memberId: group, runtimeIdentity: null, request: {
      action: "write_recap", origin: { kind: "game_recap", gameId: "game_synthetic", eventId: "game-recap:game_synthetic" }, priorChatLines: [],
      recap: { pages: [{ background: "paper", blocks: [{ kind: "headline", text: "The train" }] }], chatLine: "The train arrived.", song: { title: "Train", style: "Folk", lyrics: ["Leo goes", "Ava stays"] } },
      assets: [{ slot: "song", kind: "song", recipeId: "synthetic-song", storageKey: "synthetic-song", references: [], hash: "a".repeat(64), mediaType: "audio/mpeg", byteLength: 100, durationMs: 20_000,
        wordsTimestamps: [{ word: "unrelated", startMs: 100, endMs: 500 }] }],
    } });
    expect(result.result).toMatchObject({ status: "rejected", recapOutcome: expect.stringContaining("Song timings") });
    expect(m.sealRecap).toHaveBeenCalledOnce();
  });
  it("rejects an addressed game from a different pair within the same reused container", async () => {
    await handleGameChatTool(update);
    const callback = m.run.mock.calls[0]?.[0].beforeMutationTx;
    m.game.mockResolvedValue({ id: "game_synthetic", invitees: [], players: [{ memberId: actor }, { memberId: "former_player" }] });
    await expect(callback({ game: { findFirst: m.game } })).rejects.toThrow("authority changed");
  });
  it("rejects stale runtime before reading shared state", async () => {
    m.runtime.mockRejectedValue(new Error("Stale runtime"));
    await expect(handleGameChatTool(read)).rejects.toThrow("Stale runtime");
    expect(m.read).not.toHaveBeenCalled(); expect(m.run).not.toHaveBeenCalled();
  });
  it("returns a bounded command rejection rather than claiming an edit applied", async () => {
    m.run.mockResolvedValue({ ok: false, error: { code: "CHANGE_EXPIRED", message: "The proposed start date has passed. Propose a new date." }, status: 409 });
    expect((await handleGameChatTool(update)).result).toEqual({ status: "rejected", error: "CHANGE_EXPIRED: The proposed start date has passed. Propose a new date." });
    expect(m.read).not.toHaveBeenCalled();
  });
  it("returns each refusal's plain rule with its code so Murph can explain it", async () => {
    m.run.mockResolvedValue({ ok: false, error: { code: "INVALID_REQUEST", message: "Choose a start date from today to 60 days out." }, status: 400 });
    expect((await handleGameChatTool(update)).result).toEqual({ status: "rejected", error: "INVALID_REQUEST: Choose a start date from today to 60 days out." });
    m.run.mockResolvedValue({ ok: false, error: { code: "INVALID_REQUEST", message: "x".repeat(300) }, status: 400 });
    expect((await handleGameChatTool(update)).result.error).toHaveLength(128);
  });
  it("lets only a pair approval retry reach a void game, so the yes that called it off can replay", async () => {
    const pairStatuses = () => m.game.mock.calls.at(-1)![0].where.OR[0].status.in;
    await handleGameChatTool(update);
    expect(pairStatuses()).toEqual(["negotiating", "live", "settled", "void"]);
    for (const other of [{ operation: "decline" as const, gameId: "game_synthetic", proposalId: "proposal_synthetic" },
      { operation: "approve" as const, gameId: "game_synthetic", expectedTermsVersion: 1 }, { operation: "cancel_game" as const, gameId: "game_synthetic" }]) {
      await handleGameChatTool({ ...update, request: { action: "update_game", origin, update: other } });
      expect(pairStatuses()).toEqual(["negotiating", "live", "settled"]);
    }
  });
  it("cancels a not-yet-started game through the app's cancel command", async () => {
    m.run.mockClear();
    await handleGameChatTool({ ...update, request: { action: "update_game", origin, update: { operation: "cancel_game", gameId: "game_synthetic" } } });
    expect(m.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actorMemberId: actor, chatContainerMemberId: group, update: { operation: "cancel_game", gameId: "game_synthetic" } }));
  });
});


it("uses accepted speaker authority for day corrections and returns only the shared receipt", async () => {
  m.sender.mockResolvedValue(actor); m.wake.mockResolvedValue(wake()); m.players.mockResolvedValue([actor, "other_synthetic"]);
  m.exact.mockResolvedValue([actor, "other_synthetic"]); m.game.mockResolvedValue({ id: "game_synthetic", invitees: [], players: [{ memberId: actor }, { memberId: "other_synthetic" }] });
  m.read.mockResolvedValue({ games: [] }); m.run.mockClear();
  const dayOutcome = { date: "2030-04-01", status: "marked_incomplete" };
  m.run.mockResolvedValue({ ok: true, game: { private: "never shared" }, dayOutcome });
  const result = await handleGameChatTool({ ...read, request: { action: "update_game", origin, update: { gameId: "game_synthetic", operation: "mark_incomplete", date: "2030-04-01" } } });
  expect(m.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actorMemberId: actor, chatContainerMemberId: group, update: { operation: "mark_incomplete", gameId: "game_synthetic", date: "2030-04-01" } }));
  expect(result).toEqual({ action: "update_game", result: { status: "ok", state: { games: [] }, dayOutcome } });
  // A correction that changed a finished game's outcome also returns the one line that says so, and nothing private.
  const chatLine = "Alex's check-in for Monday, April 1 no longer counts. That changes the result. Sam won 6–5.";
  m.run.mockResolvedValue({ ok: true, game: { private: "never shared" }, dayOutcome, chatLine });
  const changed = await handleGameChatTool({ ...read, request: { action: "update_game", origin, update: { gameId: "game_synthetic", operation: "mark_incomplete", date: "2030-04-01" } } });
  expect(changed).toEqual({ action: "update_game", result: { status: "ok", state: { games: [] }, dayOutcome, chatLine } });
  expect(hostedGameToolResponseSchema.parse(changed)).toEqual(changed);
});

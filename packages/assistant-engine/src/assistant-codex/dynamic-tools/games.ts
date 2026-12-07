import { createHash } from 'node:crypto'
import { recapAssetSchema, gameRecapDraftSchema, recapVideoDraftSchema, recapVideoPartSchema, type GameRecapEnvelope, type RecapAsset, type RecapVideoDraft } from '@murphai/contracts/recap-show'
import { emitHostedExecutionStructuredLog } from '@murphai/hosted-execution'
import * as z from '@murphai/contracts/zod-runtime'
import { GAME_ACTIVITIES, type GameActivity, GAME_PRIZE_WORDS, hostedGameUpdateSchema, hostedGamePhotoSchema, hostedGameRecapWriterSchema, type HostedGameChatState, type HostedGameUpdate, type HostedGamePhoto, type HostedGameRecap, type HostedGameToolResponse, type HostedRuntimeGroupToolResponse } from '@murphai/hosted-execution/runtime-control'
import type { AssistantHostedToolContext } from '../../assistant/hosted-tool-context.js'
import { recapTimeWriteField } from '../../assistant/recap-files.js'
import { parseDynamicToolArguments } from './dynamic-tool-wrapper.js'
import { toolTextResult } from '../tool-failure-diagnostics.js'

// The tool descriptions below are sent on every group turn, so each one says only what its call is for.
// The rules for running a game are appended to the read_game result (see gameReadGuidance), where they
// are read on the turns that are about a game. Each rule is stated once.
export const MURPH_READ_GAME_TOOL = {
  namespace: 'murph', name: 'read_game',
  description: 'Read the app games shared by the 2 to 10 players in this group chat: players, tasks, prize or dare, schedule, start, check-in status by day, any change waiting for a yes, and the settled result. Call it first with the player\'s own messageRef whenever someone asks about a game, asks to start one (people may call it a challenge), answers a game ask, or pastes a game invite link. The result ends with the rules for the games in this chat; follow them. It never includes private labels, photos, captions or excuses.',
  inputSchema: { type: 'object', additionalProperties: false, properties: { messageRef: { type: 'string', description: "The player's own message in this chat from the last 24 hours; it decides isSender and photoCheckIn. Leave it out in a scheduled turn." } }, required: [] },
} as const
export const MURPH_MY_GAME_REMINDERS_TOOL = {
  deferLoading: true,
  namespace: 'murph', name: 'my_game_reminders',
  description: "Read or set this person's own game reminders, only in their direct chat; read before you answer about one, coach them or suggest a task. Each game has its own time and reminds only on its days they haven't posted. Set minutes to the local time they ask for, after midnight, with gameId for that game only or without for all games; push or text; and for one gameId on, or for an any-N-days game everyDay: every unposted day, not only when behind. Confirm delivery only from reaches: push is an app notification at that time, text adds a private text here an hour later, none means ask them to turn on Murph app notifications, no reaches means off. A game in a group chat gets that chat's evening check-in instead. If they want help sticking to it, use the behavior-followthrough skill. Never state or guess another player's status or private words.",
  inputSchema: { type: 'object', additionalProperties: false, required: ['operation'], properties: {
    operation: { type: 'string', enum: ['read', 'set'] }, messageRef: { type: 'string' }, after: { type: 'string' },
    minutes: { type: 'integer', minimum: 0, maximum: 1439 }, gameId: { type: 'string' },
    on: { type: 'boolean' }, everyDay: { type: 'boolean' }, text: { type: 'boolean' }, push: { type: 'boolean' },
  } },
} as const
export const MURPH_MY_GAME_NOT_FOR_ME_TOOL = {
  deferLoading: true,
  namespace: 'murph', name: 'my_game_not_for_me',
  description: "Read or set the app's About you, Not for me: activities Murph never suggests in this person's games. Direct chat only. Set replaces the whole list, so read first to add or remove one. Water that isn't swimming (surfing, kayaking, a beach day) is not swimming.",
  inputSchema: { type: 'object', additionalProperties: false, required: ['operation'], properties: {
    operation: { type: 'string', enum: ['read', 'set'] }, messageRef: { type: 'string' },
    activities: { type: 'array', items: { type: 'string', enum: GAME_ACTIVITIES }, description: 'The whole list; required for set. An empty list clears it.' },
  } },
} as const
export const GAME_PRIVATE_REMINDER_DIRECT_GUIDANCE = 'For game reminders, use murph.my_game_reminders.'
export const MURPH_READ_GAME_RECAP_TOOL = {
  namespace: 'murph', name: 'read_game',
  description: 'Read the finished game, shared chat, pair lore, photo reference IDs and writing guide bound to this recap turn. Call first.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] },
} as const
export const MURPH_GENERATE_IMAGE_RECAP_TOOL = {
  namespace: 'murph', name: 'generate_image',
  description: 'Generate one scene for the show from the cast\'s photos. Returns the path of the picture, a portrait JPEG, for the draft\'s files.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['prompt', 'referenceImageRefs'], properties: {
    prompt: { type: 'string', minLength: 1, maxLength: 4000 },
    referenceImageRefs: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'string', minLength: 1, maxLength: 1024 },
      description: 'Paths of photos listed under references in game.json, in the order the prompt names them.' },
  } },
} as const
export const MURPH_GENERATE_SONG_RECAP_TOOL = {
  namespace: 'murph', name: 'generate_song',
  description: "Generate the show's music from the draft: the band under each page, then the sung theme song. Returns the path of the song for the draft's files.",
  inputSchema: { type: 'object', additionalProperties: false, required: ['draftPath', 'voice'], properties: {
    draftPath: { type: 'string', minLength: 1, maxLength: 512, description: "The draft's path." },
    voice: { type: 'string', minLength: 1, maxLength: 220, description: 'The singer, in a few words: the kind of voice and how it sings.' },
  } },
} as const
export const MURPH_WRITE_RECAP_TOOL = {
  namespace: 'murph', name: 'write_recap',
  description: 'Save the recap for this finished game. Include superlatives only when read_game supplies eligible player memberIds, and then give at most one {memberId, title, line} for each player. A title completes the heading "Most likely to" without repeating those words: 2 to 6 words, at most 80 characters, no full stop at the end, and different for each player. A line is one short, warm, teasing sentence of at most 160 characters. Base each one only on this game’s entries and on text every player can see: posts, words, timing, streaks, shared excuses and tasks. Never invent details, use private information, be mean, or joke about bodies or weight. In a group game, give every eligible person one kind superlative and do not shame anyone for missed days. Returns ok, or a list of problems to fix (unknown entries, a quote that is not verbatim, text over its limit, banned words). Fix every problem and call it again. The first accepted story is final; only an explicit regeneration replaces it.',
  inputSchema: z.toJSONSchema(hostedGameRecapWriterSchema),
} as const
export const MURPH_WRITE_RECAP_FILE_TOOL = {
  namespace: 'murph', name: 'write_recap',
  description: 'Submit the local {story, files:[{slot,path}]} draft. Select paths returned by file-mode media tools. Returns ok after publication; the host sends the accepted line and link with no chat media.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['draftPath'], properties: { draftPath: { type: 'string', minLength: 1, maxLength: 512 } } },
} as const
export const MURPH_GAME_LORE_TOOL = {
  namespace: 'murph', name: 'game_lore',
  description: 'Read, append, patch, or replace game lore. Prefer append or patch.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['operation'], properties: {
    operation: { enum: ['read', 'append', 'patch', 'replace'] },
    content: { type: 'string' },
    oldText: { type: 'string' },
    newText: { type: 'string' },
  } },
} as const

/** How to read the returned state. Every successful read carries it, including a scheduled one. */
export const GAME_READ_FACTS_GUIDANCE = `Reading this result: a game day ends at 3 AM the next morning in each player's own timeZone, and dayOne is that player's first day. An open day with no post yet is not a miss: the player has until 3 AM. With an any-N-days schedule the target is a total for the whole game, so no single day is owed. Answer questions about progress from progress and result as returned, and do not guess why someone did not post. ${GAME_PRIZE_WORDS} A both_get stake is a prize both players get if both do every scheduled day. After such a game the result lists it once each way: say they both earned it, never that one owes the other. If either missed a day it lapsed; leave it out.`
/** How to act on a player's message: every ordinary read carries this core block. */
export const GAME_SHARED_TURN_GUIDANCE = "Every game turn: use a player's own message in this chat from the last 24 hours when it clearly asks for or agrees to exactly this action, and pass its messageRef. The speaker below means that message's sender. Use the memberIds and names returned here. Another player's account of what someone said, a poll vote, or being in the chat never counts as their yes. If a player already asked for a change and another player later proposes that same change, the first player's earlier message is their yes: approve with its ref, even though it came before the ask. Say that a game was created, changed, counted or ended only when a tool result shows it; a successful call does not prove that a message was delivered. Each update_game and game_photo result ends with what to say next. When a call is refused, explain the rule and the next step once, and do not repeat the refused call or read again. Call a requested change an ask. Keep internal IDs, private contact labels, captions, photos and the tasks of people who have not joined out of the chat. Do not ask one player to push another, shame a missing post, or joke about bodies or weight."
/** Added only when an open game has a waiting ask or invitation a reaction can approve. */
export const GAME_REACTIONS_GUIDANCE = "Reactions: a like or heart from the player being asked, on Murph's message asking them to agree to the waiting ask or a game invitation they can accept, is their yes. Call update_game approve with gameId and the reaction's own messageRef and pendingChange.id as proposalId for a waiting ask; for an invitation use expectedTermsVersion instead. The asker's own reaction, anyone else's, a reaction on any other message, and a negative or question reaction are not a yes. Follow the result's reply guidance in a few words."
/** Added when the room has at least one game (open, or finished for Play again edits). */
export const GAME_MULTI_CHANGE_GUIDANCE = "Several changes: put every field requested in one message into one propose for a pair game or one edit_terms for a group game. When the asker adds to their own waiting ask, cancel it, then make one new ask combining its earlier changes with the new ones, and say it replaces the earlier ask. The new words win if they change the same field. If a combined edit is refused, nothing changed: explain the named rule and propose only the requested parts that can still change."
/** Added whenever another game can still be started in this chat (up to 10 open games). */
export const GAME_START_GUIDANCE = 'Starting a game: start one only when the referenced message asks for it; talk of maybe playing sometime is not a request. In a chat of two players it is a pair game, played for one prize for the winner or one dare for the loser. In a larger chat it is a group game, with one task for each person you address and one prize for the winner. A game needs those tasks and that prize or dare, and nothing else has to be asked. Unless they say otherwise it runs 7 days, every day, with any kind of check-in, and starts when the others agree. If a task or the prize or dare is missing, ask for just that, and say it will otherwise run 7 days, every day. A length outside 3 to 365 days, or a picked start that is not between tomorrow and 60 days out, cannot be saved: say the limit and ask again without calling update_game. If a game already exists here and the request could be either a new game or a change to that one, ask which, once. If the same game is already waiting for a yes, say so and do not create it again. Otherwise call update_game create once with the complete terms; creating is the creator\'s yes and nobody else\'s. Write each task as a short command without the player\'s name, starting with the plain verb: "Jo runs a mile" becomes "Run a mile". Write the prize or dare the same way, without names or the words winner and loser: "winner picks dinner" becomes the prize "Pick dinner", and "loser buys the coffee" becomes the dare "Buy the coffee".'
/** Full shared setup ruleset (composed from the state-gated sections above). */
export const GAME_SHARED_SETUP_GUIDANCE = [
  GAME_SHARED_TURN_GUIDANCE,
  GAME_REACTIONS_GUIDANCE,
  GAME_MULTI_CHANGE_GUIDANCE,
  GAME_START_GUIDANCE,
].join('\n')
/** Carried unless every open game is already live. */
export const GAME_SHARED_CHOICE_POLL_GUIDANCE = "Polls: when the players ask for a vote, or are split between concrete options for something they share (a shared task, the prize or dare, the length, the start or the schedule), create one murph.poll with 2 to 4 options, keeping their labels word for word, and do not repeat the options in your reply. Later, read the poll's results before you propose terms from the winner; if it is tied, say so and ask them to choose. Run one poll at a time. Do not poll one person's own task or a yes-or-no question."
/** What a read for a player carries when the room has no game. */
export const GAME_SETUP_CHAT_GUIDANCE = [GAME_READ_FACTS_GUIDANCE, GAME_SHARED_TURN_GUIDANCE, GAME_START_GUIDANCE, GAME_SHARED_CHOICE_POLL_GUIDANCE].join('\n')
/** Added when the room has a finished game. */
export const GAME_PLAY_AGAIN_GUIDANCE = "Playing again: pass the finished game's id as previousGameId. For a pair game, pass the terms they want. For a group game the create copies the last game's final rules and ignores any other terms you pass, so if the starter wants changes, create once and then call edit_terms while nobody else has joined."
/** Added while a pair game is waiting for its first yes. */
export const GAME_PAIR_AGREE_GUIDANCE = "Agreeing to a pair game: seat 0 created the game and seat 1 is the other player; match the speaker's memberId to a seat. Only seat 1 can agree, and any plain yes counts: call update_game approve with expectedTermsVersion set to terms.n and no proposalId. Never approve for the creator. If the terms changed after the offer they answered, say what changed and ask again first. If seat 1 says no, or the creator changes their mind, call cancel_game. A game with status invited is a Play again request addressed to the other player: only that player can approve it, or ask for a change with propose, which takes their seat without accepting. Until they have done one of those they cannot decline or cancel it; the creator can cancel it but cannot approve it. An invitation sent as a link to nobody in particular can only be accepted in the Murph app. Until a game is live, nobody owes a post."
/** Added while a pair game is waiting or live. */
export const GAME_PAIR_CHAT_GUIDANCE = [
  "Changing a pair game (a game without maxPlayers): the player who asks calls update_game propose with the requested changes, and that call is their yes. Use the other player's own message for approve or decline, using pendingChange.id as proposalId, and the asker can withdraw the ask with cancel. One ask waits at a time, and only the returned pendingChange is open. For the other player's counter-offer, first decline the waiting ask, then propose their new request and say it replaces the earlier one. If a player comes round to an ask they just declined, propose that same change for them.",
  'What can change: tasks lock when either player reaches Day 1, and a task change sends both seats, keeping the unchanged words. The prize or dare can change until the game ends and covers the whole game. Length and schedule changes affect only days that have not started, and posts are kept. If someone asks to change a locked task, say no once and offer what can still change: the prize or dare, the length or schedule of the days ahead, their own unfinished days, or the tasks of the next game. Offer an early start only when changeControls.canStartNow is true, with propose and kind start_now.',
  "Ending early: a live game ends early only when a player clearly asks to stop the whole game. A joke, a missed day or venting is not that request. Call propose with kind call_off: the other player's yes ends it with no winner and nothing owed, and their no keeps it going.",
  "A both-win prize: a pair game can also carry one prize both players get if both do every scheduled day (kind both_get). It sits beside the prize or dare and never replaces it. When a player names one, call propose with change.stakes holding only that both_get entry; the other player's yes is approve. Never propose one from your own idea or from a bare yes to your offer: ask what it should be. A refusal means a day has already been missed: say once, plainly, that it can no longer be earned in this game.",
].join('\n')
/** Added while a group game still has people who can join. */
export const GAME_GROUP_JOIN_GUIDANCE = 'Joining a group game: the starter is seated when the game is created, and game.players lists who has joined. pendingInviteeCount is only a number, so never name or guess who has not joined. Each invited person joins for themselves: any plain yes counts, and you call update_game approve with expectedTermsVersion set to terms.n and no proposalId. If the terms changed after the offer they answered, say what changed and ask again first; when the change is to a task you cannot show, say only that the terms changed and that their invitation in the Murph app shows their own task. The second person to join starts the game, and people who join later play on the same calendar. A note someone sent before joining (Talk it over) can be attributed to its author, but it is not a yes and changes nothing. An invitation sent as a link to nobody in particular can only be accepted in the Murph app.'
/** Added while a group game is waiting or live. */
export const GAME_GROUP_MODE_GUIDANCE = [
  "Changing a group game (maxPlayers is 10, even with only two players): any seated player asks with update_game edit_terms. Pass the full terms with defaultTask, one task for each seated memberId, expectedTermsVersion and a new proposalId. Send tasks only for seated players; the server keeps the private tasks of people who have not joined. While only the starter has joined, the starter's edit applies at once. After that an edit applies when more than half of the remaining players agree, and the asker counts as a yes. Use each other player's own message for approve or decline with that proposalId. A yes or no is final for that ask, only the asker can cancel it, and one ask waits at a time. pendingChange.yesNeeded is already the number of further yeses needed, so say that number as it is. Use votes to say who has answered, and never say that everyone agreed or that someone who has not joined did. If someone joined between a Play again create and the starter's edit, read the game again, because the edit is now an ask that needs a majority; never create a second game to fix it. When a refusal needs a legal or profile step, give the one next step in the Murph app.",
  'What can change: tasks lock at Day 1, the start date locks at the first post, the prize can change until the end, length and weekday changes affect only days that have not started, and an any-N-days target locks at the start. When changeControls.canStartNow is true, a remaining player can ask for an earlier start with propose and kind start_now. That is their yes only, so the others still vote.',
  'Ending early: only the starter can call cancel_game, and only before any check-in and before a post is due, even if the game is already live. Otherwise a live game ends early only when a player clearly asks to stop the whole game; a joke, a missed day or venting is not that request. A remaining player calls propose with kind call_off, every remaining player must say yes (yesNeeded counts everyone left), and one no closes the ask.',
  'Prove it: only the challenged player can concede their own day. Do not judge the evidence or ask the group for a verdict.',
].join('\n')
/** Added while a game is live, or finished and still listing its days: how a player corrects one of their own days. */
export const GAME_DAY_CORRECTION_GUIDANCE = "Correcting a day: when a player says they did not finish a day, call update_game mark_incomplete with that date. When a player says they did a day, or asks you to count it, call mark_complete with that date, unless they sent a photo for today and murph.game_photo is available: then save that photo instead. Take their word: do not ask for proof, do not put it to the other players, and do not offer this unasked. Undoing their own not-done mark restores the post they already have, so leave text out. Otherwise the post for a counted day is the player's own words. When their message says what they did or that they did it (for example \"did my chapter tonight\" or \"finished for today\"), pass those words as text, as written, without the ask to count it. Leave text out only when they just answer yes or done; the result then asks what the post should say. When they answer that, or give the post's words (\"make my post say: ...\"), pass their words exactly as written. Both calls act only on the speaker's own days, in a live game in this chat or a finished one that still lists its days, and need gameId and date but no proposalId and nobody's approval. A finished game lists its days for 7 days after it ends; after that its result is final. While it lists them it is one of the games a day correction can apply to. Work out the date from the message's Occurred at time, converted to the speaker's timeZone. A game day runs until 3 AM, so before 3 AM the evening that just ended is still today's game day: today, tonight, last night and yesterday all mean the previous calendar date, and only a day or date they name means an earlier one. From 3 AM on, today is that calendar date and yesterday the one before. Do not use the current time. If there is no timestamp, or the message covers a range of times, ask once which day. A refusal names its rule: a day off, or a game that requires a photo or heart rate, cannot be counted this way."
/** Added while a game is waiting or live. */
export const GAME_REMINDER_GUIDANCE = "Reminders: when a player asks for a reminder for their own game, call update_game set_reminder with minutes after midnight in their local time. It is never a new room automation, and an older scheduled room reminder is left to finish on its own. Leave on out for a change of time; pass on together with gameId only when they ask to switch one game's reminders on or off. Ask which task only when several games could fit. A reminder belongs to the player who asked: never set another player's reminder from someone else's words or a group vote. The time is for this chat's game only, and the reminder comes just to them. Separately, this chat gets Murph's evening check-in on game days for anyone who hasn't posted, unless the players live hours apart."
/** What a read carries when the room's only games are group games that people are still joining. */
export const GAME_GROUP_CHAT_GUIDANCE = [GAME_READ_FACTS_GUIDANCE, GAME_SHARED_SETUP_GUIDANCE, GAME_SHARED_CHOICE_POLL_GUIDANCE, GAME_GROUP_JOIN_GUIDANCE, GAME_GROUP_MODE_GUIDANCE, GAME_REMINDER_GUIDANCE].join('\n')
/** With several games in one room, a move acts on the one game it can mean, or asks once. */
export const GAME_SELECTION_GUIDANCE = "Several games are open in this chat, and each update_game or game_photo call acts on exactly one gameId. First work out which games the message can apply to. For marking a day not done: games where the speaker has a post on that date. For counting a day as done: games where that date does not show as posted (a missed day and a day marked not done both show as unposted). For a change: games it would actually change. For a yes or no: the asks waiting on the speaker. For a photo nobody asked you to save: the speaker's games whose task it shows. For a photo they ask you to save: the game they name, or the photo offer waiting on them. Then choose among those only from the speaker's own words: task words in this message or the one they just sent, or their answer to your question. Do not choose by which game came up last, a recent notice, another player's messages, or the newest or first game. If exactly one game fits, act on it. If several fit, make no update_game or game_photo call and ask one short question that names only those games by their tasks, such as \"Which game, steps or plank?\", then act on the answer. The photo rules still decide whether a photo gets any reply or save. Talk about progress one named task at a time. Lore is shared by everyone who plays in this chat."
/** Stands in for rule blocks an earlier read_game already returned in this provider turn. */
export const GAME_RULES_REPEAT_POINTER = 'The rules in the earlier read_game result in this thread still apply.'
/** What to say after a successful update_game, appended to the result of the call it describes. */
export const GAME_UPDATE_RESULT_GUIDANCE = {
  created: "The game is created and waiting. Reply with one short invitation that names each task, the prize or dare, the schedule (say \"every day\" when it is every day), the length and the start, and asks each other player to agree for themselves. With no picked date, the yes that starts the game sets the start: that same day when it arrives from 3 AM up to 3 PM, otherwise the next game day. So do not promise a start today. If another player's own message in this chat from the last 24 hours already says yes to these same terms, call update_game approve now with that message's messageRef and expectedTermsVersion set to terms.n, and do not ask them again.",
  joined: 'Their yes is saved. Confirm it in a few words, without repeating the terms, offering reminders or asking a question. When this yes starts the game, a separate kickoff message introduces it.',
  ended: 'The game has ended. Send no message, because the app posts the one announcement.',
  waiting: 'The ask is waiting. Say who asked and what would change compared with the current terms, and ask the other players to answer for themselves. This reply is the only notice they get.',
  applied: 'No ask is waiting now, so the change applied. Confirm it in a few words.',
  counted: 'Their yes is counted and the ask is still waiting. Say how many more yeses pendingChange.yesNeeded shows.',
  declined: 'The ask is declined and the terms stay as they were. Say so in a few words.',
} as const
const GAME_DAY_REPLY_GUIDANCE = ' Reply in one plain line that names the date or weekday, with no day number, score change or remark about another player.'
/** A day correction that changed a finished game's outcome returns the one line to send. */
export const GAME_RESULT_CORRECTED_GUIDANCE = 'This day is in a finished game, and the change altered its result. Reply with the chatLine text exactly as written and nothing else.'
/** What a counted or uncounted day came back as. */
export const GAME_DAY_OUTCOME_GUIDANCE = {
  marked_incomplete: 'The day is now marked not done.' + GAME_DAY_REPLY_GUIDANCE,
  already_incomplete: 'The day was already marked not done.' + GAME_DAY_REPLY_GUIDANCE,
  restored: 'Their post counts again.' + GAME_DAY_REPLY_GUIDANCE,
  words_needed: "Nothing changed yet. Ask once, in one line that names the day (today, or else the date or weekday), what they want that day's post to say. Then call mark_complete for the same date with text set to their answer.",
  credited: 'The day now counts, posted in their own words.' + GAME_DAY_REPLY_GUIDANCE,
  no_artifact: 'That date has no post, so nothing changed. Say so in one plain line. If that day is still open, say they have until 3 AM to post it, and do not call it missed.',
  already_complete: 'The day already counted. Say so in one plain line.',
} as const
/** How a saved reminder arrives. */
export const GAME_REMINDER_OUTCOME_GUIDANCE = {
  push: 'The reminder is saved and reaches them. Confirm in a few words, such as "Done, Leo. 6pm your time, just to you, on days you haven\'t posted." Say "your time" and do not name a city or a time zone.',
  text: 'Confirm that the private text can arrive one hour after the saved reminder time on days they still have a post to make. Give that later local time if the request supplied minutes. This result confirms the private text only.',
  none: 'The reminder is saved but cannot reach them yet. Say so, and ask them to turn on notifications in the Murph app.',
  off: 'Reminders for that game are switched off. Confirm in a few words.',
} as const
/** What a photo call came back as. */
export const GAME_PHOTO_OUTCOME_GUIDANCE = {
  offer: 'The offer is recorded and nothing is saved yet. Ask one brief question, such as "Want me to use this as your check-in photo?"',
  suppressed: 'Send no reply about this photo.',
  saved: 'The check-in is saved. Confirm it in a few words.',
  dismissed: 'Nothing was saved, and this photo will not be offered again.',
} as const
/** What a refusal code means, appended to the refusal that carries it. */
export const GAME_REFUSAL_GUIDANCE = {
  PROFILE_REQUIRED: 'A player has no first name or time zone yet. Name that person by first name, leave the ID out, and ask them to add it in the Murph app.',
  CONTENT_NOT_ALLOWED: 'Those words cannot be used in a game. Ask for different words.',
  DAY_CLOSED: 'If this refusal is for a day off, credit the effort in one brief, kind reply and name the day off and the next game day from the refusal, or say that no game days remain. Do not retry, suggest a way around it in the app, or say the post counted or was saved.',
} as const
export const MURPH_UPDATE_GAME_TOOL = {
  deferLoading: true,
  namespace: 'murph', name: 'update_game',
  description: "Create or change an app game for the referenced message's sender. Call murph.read_game first in the same turn and follow the rules in its result; they cover starting, agreeing, changing, correcting a day, ending early, leaving and reminders. Pass the messageRef of the player whose own words you are acting on, and never act for another player. An ordinary yes or no in conversation counts, so do not ask for special words. Operations: create starts a game. approve accepts an invitation or a waiting ask. decline rejects a waiting change proposal. propose asks for a change in a pair game, and for start_now or call_off in any game. edit_terms asks for a change in a group game. cancel withdraws the speaker's own waiting ask. cancel_game calls off a game. leave takes the speaker out of a group game, only in its own chat when they clearly ask; a joke or a missed day is not that. mark_incomplete and mark_complete uncount or count one of the speaker's own days. set_reminder sets the speaker's own reminder.",
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    messageRef: { type: 'string', description: "The player's own message in this chat from the last 24 hours asking for or agreeing to exactly this change." },
    operation: { type: 'string', enum: ['create', 'propose', 'approve', 'decline', 'cancel', 'mark_incomplete', 'mark_complete', 'cancel_game', 'edit_terms', 'set_reminder', 'leave'] },
    minutes: { type: 'integer', minimum: 0, maximum: 1439, description: "set_reminder only: the speaker's local minutes after midnight." },
    on: { type: 'boolean', description: 'set_reminder only: pass with gameId only when the speaker asks to switch that game on or off. Leave out for a change of time.' },
    date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: "mark_incomplete and mark_complete only: the day as YYYY-MM-DD in the speaker's game time." },
    text: { type: 'string', minLength: 1, maxLength: 140, description: "mark_complete only: the speaker's own words about that day, copied exactly, on one line. Never write or edit them yourself; leave this out when they gave none." },
    gameId: { type: 'string', minLength: 8, maxLength: 64, description: 'For create: game_ plus at least 20 random lowercase letters and digits, with no names, dates or terms; reuse one only to retry the same create.' }, proposalId: { type: 'string', minLength: 8, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$', description: 'The waiting pendingChange.id when answering or cancelling an ask; a new unique ID for propose or a group edit_terms ask.' },
    expectedTermsVersion: { type: 'integer', minimum: 1, description: 'Current terms.n. Required for propose and edit_terms, and for approve without proposalId.' },
    groupWord: { type: 'string', maxLength: 40, description: 'Group create only: their shared group word; defaults to group.' },
    previousGameId: { type: 'string' },
    terms: { type: 'object', additionalProperties: false, properties: {
      defaultTask: { type: 'string', minLength: 1, maxLength: 200, description: 'Group only; required for edit_terms. Keep the returned default task unless asked to change it.' },
      tasks: { type: 'array', minItems: 1, maxItems: 10, description: 'create needs 2 to 10 addressed people; edit_terms needs one task for each returned seated player.', items: { type: 'object', additionalProperties: false, properties: { memberId: { type: 'string' }, text: { type: 'string', minLength: 1, maxLength: 200 } }, required: ['memberId', 'text'] } },
      stakes: { type: 'array', minItems: 1, maxItems: 1, items: { type: 'object', additionalProperties: false, properties: { kind: { type: 'string', enum: ['prize', 'dare'] }, item: { type: 'string', minLength: 1, maxLength: 200 } }, required: ['kind', 'item'] } },
      lengthDays: { type: 'integer', minimum: 3, maximum: 365, description: 'Leave out for 7.' }, startsOn: { type: 'string', description: 'YYYY-MM-DD. Leave out to start when the others agree.' },
      schedule: { type: 'object', additionalProperties: false, description: 'Either days or count.', properties: { days: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 }, description: 'Monday 0 through Sunday 6; every day is 0 through 6.' }, count: { type: 'integer', minimum: 1, maximum: 365, description: 'Any N days across the whole game.' } } },
    }, required: ['tasks', 'stakes', 'schedule'] },
    change: { type: 'object', additionalProperties: false, description: "All fields the referenced message asks to change, plus the earlier fields when adding to that player's own waiting ask.", properties: {
      kind: { type: 'string', enum: ['start_now', 'edit', 'call_off'], description: 'call_off asks to end a live game early with no winner.' },
      tasks: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'object', additionalProperties: false, properties: { seat: { type: 'integer', minimum: 0, maximum: 1 }, text: { type: 'string', minLength: 1, maxLength: 200 } }, required: ['seat', 'text'] } },
      stakes: { type: 'array', minItems: 1, maxItems: 1, items: { type: 'object', additionalProperties: false, properties: { kind: { type: 'string', enum: ['prize', 'dare', 'both_get'] }, item: { type: 'string', minLength: 1, maxLength: 200 } }, required: ['kind', 'item'] } },
      lengthDays: { type: 'integer', minimum: 3, maximum: 365 }, startsOn: { type: ['string', 'null'], description: 'YYYY-MM-DD, or null to reset the default start before play begins.' },
      schedule: { type: 'object', additionalProperties: false, properties: { days: { type: 'array', minItems: 1, maxItems: 7, items: { type: 'integer', minimum: 0, maximum: 6 }, description: 'Monday 0 through Sunday 6.' }, count: { type: 'integer', minimum: 1, maximum: 365, description: 'Any N days across the whole game.' } } },
    }, required: ['kind'] },
  }, required: ['messageRef', 'operation'] },
} as const
/** The one resident line for iMessage game chats. The procedure lives once, in the game_photo description. */
// Resident pointer for a group chat that has the game tools. The rules themselves
// arrive with each read_game result, so this only says where to start.
export const GAME_RESIDENT_GROUP_POINTER = "Challenges and games: when someone wants to start, change, check or settle a challenge or game, call `murph.read_game` first and follow the rules its result ends with. A new challenge is always an app game. Read group-challenge only when the idea is still loose or the room has an older challenge scored from shared data."
export const GAME_PHOTO_CHAT_GUIDANCE = "In this iMessage game chat, a photo a player sends as their check-in becomes their post: follow murph.game_photo. Other photos get no game reply."
export const MURPH_GAME_PHOTO_TOOL = {
  namespace: 'murph', name: 'game_photo',
  description: [
    "Save a player's photo from this chat as their game check-in. iMessage only. Call murph.read_game first with this messageRef.",
    "If read_game shows no currentEntryId for them, save without asking when they mean it as their check-in: their words around it say they did the task or want it posted (done, finished, here's my walk), it answers your ask for a photo, it shows them doing the task, or they ask. Take their word.",
    "A photo that might be their check-in: call offer if photoCheckIn.introductionAvailable, else give no game reply. A yes to the waiting offer: save without sourceMessageRef and attachmentOrdinal. A no: dismiss. Other photos get no game reply.",
    "With a currentEntryId, a new photo replaces that post: pass it as replaceEntryId. If you saved that post from this chat, swap in the right photo without asking; it changes in place and they keep their retake. If they posted it in the app, replacing it uses their one retake, so ask first unless they said to replace it.",
    "sourceMessageRef and attachmentOrdinal pick one attachment the sender sent in this chat today. Never save another person's photo or for an earlier day. An older game that requires another check-in kind does not take photos; say so. If the photo cannot be fetched, ask them to resend it as a JPEG or HEIC photo or post from the app. The result ends with what to say. Never mention internal IDs, flags or where the photo is stored.",
  ].join('\n'),
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    messageRef: { type: 'string', description: "The player's own message in this chat from the last 24 hours asking for or agreeing to this photo action." }, operation: { type: 'string', enum: ['offer', 'save', 'dismiss'] },
    gameId: { type: 'string', minLength: 8, maxLength: 64 },
    sourceMessageRef: { type: 'string' }, attachmentOrdinal: { type: 'integer', minimum: 1, maximum: 32 },
    replaceEntryId: { type: 'string', description: "Exact currentEntryId from read_game when replacing today's post." },
  }, required: ['messageRef', 'operation', 'gameId'] },
} as const
const rawPhotoArguments = hostedGamePhotoSchema.extend({ messageRef: z.string().min(1).max(128) }).strict()
// Validate the action and message selector separately so strict action parsing
// cannot accidentally accept identity or destination selectors.
const rawUpdateArguments = z.object({ messageRef: z.string().min(1).max(128), operation: z.unknown(), gameId: z.unknown().optional(), minutes: z.unknown().optional(), on: z.unknown().optional(), terms: z.unknown().optional(), groupWord: z.unknown().optional(), previousGameId: z.unknown().optional(), proposalId: z.unknown().optional(), date: z.unknown().optional(), text: z.unknown().optional(), expectedTermsVersion: z.unknown().optional(), change: z.unknown().optional() }).strict().transform((value, ctx) => {
  const { messageRef, ...update } = value
  const parsed = hostedGameUpdateSchema.safeParse(update)
  if (!parsed.success) {
    // Name the fields to fix (never their values), so a missing expectedTermsVersion is not mistaken for a bad gameId.
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.length ? issue.path.join('.') : issue.message))].slice(0, 4).join('; ')
    ctx.addIssue({ code: 'custom', message: `Name the gameId from read_game and supply the fields for this operation (check: ${fields}). If the game is unclear, ask which task.` }); return z.NEVER
  }
  return { messageRef, update: parsed.data }
})
export type GameDynamicRequest = { action: 'my_game_not_for_me'; operation: 'read' | 'set'; messageRef?: string; activities?: GameActivity[] } | { action: 'my_game_reminders'; operation: 'read' | 'set'; messageRef?: string; after?: string; minutes?: number; gameId?: string; on?: boolean; everyDay?: boolean; text?: boolean; push?: boolean } | { action: 'read_game'; messageRef?: string } | { action: 'update_game'; messageRef: string; update: HostedGameUpdate } | { action: 'game_photo'; messageRef: string; photo: HostedGamePhoto } | { action: 'write_recap'; recap: HostedGameRecap } | { action: 'write_recap_file'; draftPath: string } | { action: 'game_lore'; operation: 'read' } | { action: 'game_lore'; operation: 'append' | 'replace'; content: string } | { action: 'game_lore'; operation: 'patch'; oldText: string; newText: string }
export function readGameDynamicToolRequest(input: { arguments: unknown; tool: string | null }) {
  if (input.tool === 'my_game_not_for_me') {
    const schema = z.object({ operation: z.enum(['read', 'set']), messageRef: z.string().min(1).max(128).optional(),
      activities: z.array(z.enum(GAME_ACTIVITIES)).transform(values => GAME_ACTIVITIES.filter(value => values.includes(value))).optional() }).strict()
      .refine(value => value.operation !== 'set' || value.activities !== undefined, 'Set requires activities.')
    const parsed = parseDynamicToolArguments({ schema, value: input.arguments, schemaRootKeys: ['operation', 'messageRef', 'activities'], toolName: 'murph.my_game_not_for_me' })
    return parsed.ok ? { kind: 'game' as const, request: { action: 'my_game_not_for_me' as const, ...parsed.args } } : { kind: 'invalid-tool-arguments' as const, errorCode: 'invalid_game_arguments', validationDigest: parsed.validationDigest }
  }
  if (input.tool === 'my_game_reminders') {
    const schema = z.object({ operation: z.enum(['read', 'set']), messageRef: z.string().min(1).max(128).optional(),
      minutes: z.number().int().min(0).max(1439).optional(), gameId: z.string().min(8).max(64).optional(), after: z.string().min(8).max(64).optional(),
      on: z.boolean().optional(), everyDay: z.boolean().optional(), text: z.boolean().optional(), push: z.boolean().optional() }).strict()
    const parsed = parseDynamicToolArguments({ schema, value: input.arguments, schemaRootKeys: ['operation', 'messageRef', 'after', 'minutes', 'gameId', 'on', 'everyDay', 'text', 'push'], toolName: 'murph.my_game_reminders' })
    return parsed.ok ? { kind: 'game' as const, request: { action: 'my_game_reminders' as const, ...parsed.args } } : { kind: 'invalid-tool-arguments' as const, errorCode: 'invalid_game_arguments', validationDigest: parsed.validationDigest }
  }
  if (input.tool === 'game_lore') {
    const schema = z.discriminatedUnion('operation', [
      z.object({ operation: z.literal('read') }).strict(),
      z.object({ operation: z.literal('append'), content: z.string().min(1).max(40000) }).strict(),
      z.object({ operation: z.literal('patch'), oldText: z.string().min(1).max(40000), newText: z.string().max(40000) }).strict(),
      z.object({ operation: z.literal('replace'), content: z.string().max(40000) }).strict(),
    ])
    const parsed = parseDynamicToolArguments({ schema, value: input.arguments, schemaRootKeys: ['operation', 'content', 'oldText', 'newText'], toolName: 'murph.game_lore' })
    return parsed.ok ? { kind: 'game' as const, request: { action: 'game_lore' as const, ...parsed.args } } : { kind: 'invalid-tool-arguments' as const, errorCode: 'invalid_game_arguments', validationDigest: parsed.validationDigest }
  }
  if (input.tool === 'write_recap' && input.arguments && typeof input.arguments === 'object' && 'draftPath' in input.arguments) {
    const parsed = parseDynamicToolArguments({ schema: z.object({ draftPath: z.string().min(1).max(512) }).strict(), value: input.arguments, toolName: 'murph.write_recap' })
    return parsed.ok ? { kind: 'game' as const, request: { action: 'write_recap_file' as const, ...parsed.args } } : { kind: 'invalid-tool-arguments' as const, errorCode: 'invalid_game_arguments', validationDigest: parsed.validationDigest }
  }
  if (input.tool === 'write_recap') {
    const parsed = parseDynamicToolArguments({ schema: hostedGameRecapWriterSchema, value: input.arguments, schemaRootKeys: ['pages', 'scoreLine', 'chatLine', 'superlatives', 'treatment', 'song'], toolName: 'murph.write_recap' })
    return parsed.ok ? { kind: 'game' as const, request: { action: 'write_recap' as const, recap: parsed.args } } : { kind: 'invalid-tool-arguments' as const, errorCode: 'invalid_game_arguments', validationDigest: parsed.validationDigest }
  }
  if (input.tool === 'read_game') {
    const parsed = parseDynamicToolArguments({ schema: z.object({ messageRef: z.string().min(1).max(128).optional() }).strict(), value: input.arguments, schemaRootKeys: ['messageRef'], toolName: 'murph.read_game' })
    return parsed.ok ? { kind: 'game' as const, request: { action: 'read_game' as const, ...parsed.args } } : { kind: 'invalid-tool-arguments' as const, errorCode: 'invalid_game_arguments', validationDigest: parsed.validationDigest }
  }
  if (input.tool === 'game_photo') {
    const parsed = parseDynamicToolArguments({ schema: rawPhotoArguments, value: input.arguments, schemaRootKeys: ['messageRef', 'operation', 'gameId', 'sourceMessageRef', 'attachmentOrdinal', 'replaceEntryId'], toolName: 'murph.game_photo' })
    if (!parsed.ok) return { kind: 'invalid-tool-arguments' as const, errorCode: 'invalid_game_arguments', validationDigest: parsed.validationDigest }
    const { messageRef, ...photo } = parsed.args
    return { kind: 'game' as const, request: { action: 'game_photo' as const, messageRef, photo } }
  }
  if (input.tool !== 'update_game') return null
  const parsed = parseDynamicToolArguments({ schema: rawUpdateArguments, value: input.arguments, schemaRootKeys: ['messageRef', 'operation', 'gameId', 'minutes', 'on', 'proposalId', 'expectedTermsVersion', 'change', 'date', 'text', 'terms', 'previousGameId'], toolName: 'murph.update_game' })
  return parsed.ok ? { kind: 'game' as const, request: { action: 'update_game' as const, ...parsed.args } } : { kind: 'invalid-tool-arguments' as const, errorCode: 'invalid_game_arguments', validationDigest: parsed.validationDigest }
}

async function executeTrustedGameRecapTool(input: { request: GameDynamicRequest; context: AssistantHostedToolContext | null }): Promise<ReturnType<typeof toolTextResult> | null> {
  if (input.request.action !== 'read_game' && input.request.action !== 'write_recap') return null
  const tool = input.context?.groupTool
  const recapScope = input.context?.currentGameRecapScope?.()
  if (!tool || !recapScope) return unavailableGameRecapToolResult(input.request.action)
  const origin = { kind: 'game_recap' as const, gameId: recapScope.gameId, eventId: recapScope.eventId }
  try {
    return input.request.action === 'read_game'
      ? await executeTrustedGameRecapRead({ origin, tool, context: input.context })
      : await executeTrustedGameRecapWrite({ context: input.context, origin, recap: input.request.recap, tool })
  } catch (error) {
    return toolTextResult(false, 'The recap action could not be confirmed. Read the game and fix every reported problem before trying again.', 'handler_exception', error)
  }
}

function unavailableGameRecapToolResult(action: 'read_game' | 'write_recap'): ReturnType<typeof toolTextResult> | null {
  return action === 'write_recap'
    ? toolTextResult(false, 'write_recap is available only in the bound game recap turn.', 'authority_rejected')
    : null
}

async function executeTrustedGameRecapRead(input: {
  context: AssistantHostedToolContext | null
  origin: { kind: 'game_recap'; gameId: string; eventId: string }
  tool: NonNullable<AssistantHostedToolContext['groupTool']>
}): Promise<ReturnType<typeof toolTextResult>> {
  const show = input.context?.currentGameRecapScope?.()?.show
  const result = await input.tool.request({ action: 'read_game', origin: input.origin, ...(show && input.context?.prepareGameRecapInputs ? { includeRecapTime: true as const } : {}) })
  if (show && input.context && result.result.status === 'ok') {
    const prepared = await prepareRecapReadResult(input.context, result)
    if (prepared) return prepared

  }
  return toolTextResult(true, JSON.stringify('recapGame' in result.result ? result.result.recapGame : result))
}

async function executeTrustedGameRecapWrite(input: {
  context: AssistantHostedToolContext | null
  origin: { kind: 'game_recap'; gameId: string; eventId: string }
  recap: HostedGameRecap
  tool: NonNullable<AssistantHostedToolContext['groupTool']>
}): Promise<ReturnType<typeof toolTextResult>> {
  const lore = await input.context?.readGameLore?.() ?? ''
  const show = input.context?.currentGameRecapScope?.()?.show === true
  const priorChatLines = lore
    .split(/\r?\n/u)
    .flatMap((line) => {
      const marker = line.indexOf('Chat line used:')
      if (marker < 0) return []
      const chatLine = line.slice(marker + 'Chat line used:'.length).trim()
      return chatLine && chatLine.length <= 160 ? [chatLine] : []
    })
    .slice(-100)
  const result = await input.tool.request({ action: 'write_recap', origin: input.origin, recap: input.recap, priorChatLines })
  const payload = result.result
  if ('recapOutcome' in payload) await recordAcceptedRecap(input, payload, show)
  const output = 'recapOutcome' in payload && typeof payload.recapOutcome === 'string'
    ? payload.recapOutcome
    : JSON.stringify(result)
  return toolTextResult(true, output)
}

/**
 * The one place an accepted recap is recorded for delivery: its chat line and, when Web accepted a
 * video for it, that identity with the host-owned file whose bytes Web accepted. A rendered file is
 * handed over only when its hash, length and generation equal the identity Web returned; a recovery
 * finds a file handed over by an earlier attempt of this turn by the same identity, or none.
 */
export async function recordAcceptedRecap(input: { context: AssistantHostedToolContext | null; origin: { gameId: string; eventId: string } }, payload: HostedGameToolResponse['result'], show: boolean,
  candidate?: { draft: RecapVideoDraft; file: string } | null): Promise<void> {
  if (payload.status === 'ok' && 'chatLine' in payload && typeof payload.chatLine === 'string') {
    // Without a video the call is exactly today's.
    const video = await acceptedRecapVideo(input.context, payload, candidate)
    input.context?.recordSavedGameRecapChatLine?.(payload.chatLine, ...video)
  }
  if (payload.status === 'ok' && 'recap' in payload && payload.recap) {
    try {
      if (!show && input.context?.currentGameRecapScope?.()?.loreAccess === 'read') await input.context.appendGameRecapChatLine?.(payload.recap.chatLine)
    } catch {
      // Lore is optional; canonical acceptance owns the delivery.
    }
  }
}

async function acceptedRecapVideo(context: AssistantHostedToolContext | null, payload: HostedGameToolResponse['result'],
  candidate?: { draft: RecapVideoDraft; file: string } | null): Promise<[] | [NonNullable<Awaited<ReturnType<typeof import('../../assistant/recap-video-render.js').handOverRecapVideo>>>]> {
  const accepted = 'recapVideo' in payload ? payload.recapVideo : undefined
  if (!accepted || !context?.currentGameRecapScope?.()?.video) return []
  const { handOverRecapVideo } = await import('../../assistant/recap-video-render.js')
  const video = await handOverRecapVideo(accepted, candidate ?? null).catch(() => undefined)
  return video ? [video] : []
}

async function executeGameLoreTool(input: {
  request: Extract<GameDynamicRequest, { action: 'game_lore' }>
  context: AssistantHostedToolContext | null
}) {
  if (!input.context?.readGameLore || !input.context?.replaceGameLore) return toolTextResult(false, 'Game lore is unavailable for this turn.', 'authority_rejected')
  if (input.request.operation !== 'read' && input.context.currentGameRecapScope?.()?.loreAccess === 'read') {
    return toolTextResult(false, 'Game lore is read-only for this recap.', 'authority_rejected')
  }
  try {
    if (input.request.operation === 'read') return toolTextResult(true, await input.context.readGameLore())
    if (input.request.operation === 'append') {
      const current = await input.context.readGameLore()
      const addition = input.request.content.trim()
      if (!addition) return toolTextResult(false, 'Game lore append requires non-empty content.', 'invalid_input')
      const separator = current.length === 0 ? '' : current.endsWith('\n') ? '' : '\n'
      await input.context.replaceGameLore(`${current}${separator}${addition}\n`)
      return toolTextResult(true, 'ok: game lore appended')
    }
    if (input.request.operation === 'patch') {
      const current = await input.context.readGameLore()
      const firstIndex = current.indexOf(input.request.oldText)
      if (firstIndex < 0) return toolTextResult(false, 'Game lore patch target text was not found. Read game_lore and retry.', 'conflict')
      if (current.indexOf(input.request.oldText, firstIndex + input.request.oldText.length) >= 0) {
        return toolTextResult(false, 'Game lore patch target text matched more than once. Include more surrounding text.', 'conflict')
      }
      const next =
        current.slice(0, firstIndex)
        + input.request.newText
        + current.slice(firstIndex + input.request.oldText.length)
      await input.context.replaceGameLore(next)
      return toolTextResult(true, 'ok: game lore patched')
    }
    await input.context.replaceGameLore(input.request.content)
    return toolTextResult(true, 'ok: game lore replaced')
  } catch (error) {
    return toolTextResult(false, 'Game lore could not be accessed.', 'handler_exception', error)
  }
}

async function executeOrdinaryGameTool(input: {
  request: Extract<GameDynamicRequest, { action: 'read_game' | 'update_game' | 'game_photo' }>
  context: AssistantHostedToolContext | null
  turnState: GameRulesTurnState | null
}) {
  const tool = input.context?.groupTool
  const scope = input.context?.currentUserActionScope?.()
  if (!tool || scope?.conversationScope !== 'group' || !scope.acceptedInputIds.length) return toolTextResult(false, 'Game tools require current player input in the game group chat.', 'authority_rejected')
  const assistantInputId = input.request.messageRef ?? scope.acceptedInputIds[scope.acceptedInputIds.length - 1]!
  const origin = { kind: 'accepted_input' as const, assistantInputId }
  try {
    const result = await tool.request(input.request.action === 'read_game' ? { action: 'read_game', origin, includePlayers: true } : input.request.action === 'game_photo' ? { action: 'game_photo', origin, photo: input.request.photo } : { action: 'update_game', origin, update: input.request.update })
    return toolTextResult(true, JSON.stringify(gameResultForModel(result, input.request)) + gameResultGuidance(result.result, input.request, input.turnState))
  } catch (error) {
    return toolTextResult(false, 'The game action could not be confirmed. Read the game to check its current state before claiming a change applied.', 'handler_exception', error)
  }
}

type GameToolResponse = Awaited<ReturnType<NonNullable<AssistantHostedToolContext["groupTool"]>["request"]>>
type GameToolResult = GameToolResponse["result"]
type OrdinaryGameRequest = Extract<GameDynamicRequest, { action: 'read_game' | 'update_game' | 'game_photo' }>
type ChatGame = HostedGameChatState['games'][number]
/** SHA-256 digests of rule blocks read_game has already returned on this Codex thread. */
export type GameRulesTurnState = { gameRulesSent?: Set<string> }
const OPEN_GAME_STATUSES: readonly string[] = ['live', 'negotiating', 'invited']

/**
 * What the model sees of a game result. The lore keys feed the turn prompt, not the model. A read
 * returns every game, and a finished one only its terms, players and result. A write returns only
 * the game it acted on, without its days, because the read before it in this turn has the rest.
 */
function gameResultForModel(response: GameToolResponse, request: OrdinaryGameRequest) {
  if (!('state' in response.result)) return response
  const { loreGuidance: _guidance, loreFingerprint: _fingerprint, ...result } = response.result
  if (!result.state) return { ...response, result }
  const actedOn = request.action === 'read_game' ? null : request.action === 'game_photo' ? request.photo.gameId : request.update.gameId
  // set_reminder may name no game, in which case every game it can apply to stays.
  const compactPlayers = result.state.players?.map(({ firstName, timeZone, ...player }) => ({
    ...player, ...(firstName !== null ? { firstName } : {}), ...(timeZone !== null ? { timeZone } : {}),
  }))
  const state = actedOn === null
    ? { ...result.state, ...(compactPlayers ? { players: compactPlayers } : {}), games: result.state.games.map(game => gameForModel(game, true)) }
    : { games: result.state.games.filter(game => actedOn === undefined || game.id === actedOn).map(game => gameForModel(game, false)) }
  return { ...response, result: { ...result, state } }
}

/**
 * Stake keys are app bookkeeping. A finished game has no asks or controls left to act on, and
 * it keeps its days only while the app still sends them: that is how long they can be corrected.
 * Null fields are omitted to keep tool results compact for the model.
 */
function gameForModel(game: ChatGame, withDays: boolean) {
  const terms = { ...game.terms, stakes: game.terms.stakes.map(({ key: _key, ...stake }) => stake) }
  const players = game.players.map(({ dayOne, ...player }) => ({ ...player, ...(dayOne !== null ? { dayOne } : {}) }))
  const { progress, startsOn, result, changeControls, pendingChange, ...base } = game
  const common = { ...base, terms, players, ...(startsOn !== null ? { startsOn } : {}), ...(result != null ? { result } : {}) }
  if (!OPEN_GAME_STATUSES.includes(game.status)) {
    return { ...common, ...(withDays && isCorrectableFinishedGame(game) && progress ? { progress: progressForModel(progress) } : {}) }
  }
  const compactChange = pendingChange ? compactPendingChange(pendingChange) : undefined
  const { editableFromDay, ...controls } = changeControls
  return {
    ...common,
    ...(compactChange ? { pendingChange: compactChange } : {}),
    changeControls: { ...controls, ...(editableFromDay !== null ? { editableFromDay } : {}) },
    ...(withDays && progress ? { progress: progressForModel(progress) } : {}),
  }
}

function compactPendingChange(pendingChange: NonNullable<ChatGame['pendingChange']>) {
  const { startsOn, ...rest } = pendingChange
  return { ...rest, ...(startsOn !== null ? { startsOn } : {}) }
}

/** Each player's started days as date to status. Days ahead are known from the terms. */
function progressForModel(progress: NonNullable<ChatGame['progress']>) {
  return { players: progress.players.map(({ days, currentDayIndex, currentEntryId, ...player }) => ({
    ...player,
    ...(currentDayIndex !== null ? { currentDayIndex } : {}),
    ...(currentEntryId !== null ? { currentEntryId } : {}),
    days: Object.fromEntries(days
      .filter(day => day.status !== 'upcoming' && day.dayIndex <= (currentDayIndex ?? Infinity))
      .map(day => [day.date, day.status])),
  })) }
}

/**
 * The rules a result carries. A read carries the rules for what the room holds right now, so a room
 * with no game carries only how to start one. A write carries what to say about what it returned.
 */
function gameResultGuidance(payload: GameToolResult, request: OrdinaryGameRequest, turnState: GameRulesTurnState | null): string {
  const games = ('state' in payload ? payload.state?.games : undefined) ?? []
  if (request.action === 'read_game') {
    if (payload.status !== 'ok') return ''
    const open = games.filter(game => OPEN_GAME_STATUSES.includes(game.status))
    // A finished game whose days can still be corrected is one more game a message can mean.
    const actable = open.length + games.filter(isCorrectableFinishedGame).length
    return '\n' + unsentGameRules([...(actable > 1 ? [GAME_SELECTION_GUIDANCE] : []), ...gameReadGuidance(games, open)], turnState).join('\n')
  }
  const said = payload.status !== 'ok' ? gameRefusalGuidance(payload, request.action)
    : request.action === 'game_photo' ? ('photoOutcome' in payload && payload.photoOutcome ? GAME_PHOTO_OUTCOME_GUIDANCE[payload.photoOutcome] : '')
    : gameUpdateGuidance(payload, request.update, games)
  return said ? '\n' + said : ''
}

export function hashGameRuleBlock(rule: string): string {
  return createHash('sha256').update(rule).digest('hex')
}

/** Rule blocks an earlier read in this thread returned are replaced by one pointer to it. */
function unsentGameRules(rules: readonly string[], turnState: GameRulesTurnState | null): readonly string[] {
  if (!turnState) return rules
  const sent = turnState.gameRulesSent ??= new Set()
  const unsent: string[] = []
  for (const rule of rules) {
    const digest = hashGameRuleBlock(rule)
    if (!sent.has(digest)) {
      sent.add(digest)
      unsent.push(rule)
    }
  }
  return unsent.length < rules.length ? [GAME_RULES_REPEAT_POINTER, ...unsent] : unsent
}

type GameRuleFacts = { status: string; maxPlayers?: number | null; pendingInviteeCount?: number | null; pendingChange?: unknown; progress?: unknown }

/** A finished pair game whose days the app still sends: its players can still correct their own days. */
function isCorrectableFinishedGame(game: GameRuleFacts): boolean {
  return game.status === 'settled' && game.maxPlayers !== 10 && game.progress != null
}

/** The rules for what the room holds right now. `open` is the subset of `games` still in play. */
function gameReadGuidance(games: readonly GameRuleFacts[], open: readonly GameRuleFacts[]): string[] {
  const pair = open.filter(game => game.maxPlayers !== 10)
  const group = open.filter(game => game.maxPlayers === 10)
  const live = open.some(game => game.status === 'live')
  const hasWaitingApproval = open.some(game => game.pendingChange != null || game.status === 'invited' || game.status === 'negotiating' || (game.pendingInviteeCount ?? 0) > 0)
  return [
    GAME_READ_FACTS_GUIDANCE,
    GAME_SHARED_TURN_GUIDANCE,
    ...(hasWaitingApproval ? [GAME_REACTIONS_GUIDANCE] : []),
    ...(games.length ? [GAME_MULTI_CHANGE_GUIDANCE] : []),
    ...(open.length < 10 ? [GAME_START_GUIDANCE] : []),
    ...(!open.length || open.some(game => game.status !== 'live') ? [GAME_SHARED_CHOICE_POLL_GUIDANCE] : []),
    ...(games.some(game => game.status === 'settled' || game.status === 'void') ? [GAME_PLAY_AGAIN_GUIDANCE] : []),
    ...(pair.some(game => game.status !== 'live') ? [GAME_PAIR_AGREE_GUIDANCE] : []),
    ...(pair.length ? [GAME_PAIR_CHAT_GUIDANCE] : []),
    ...(group.some(game => game.status === 'invited' || (game.pendingInviteeCount ?? 0) > 0) ? [GAME_GROUP_JOIN_GUIDANCE] : []),
    ...(group.length ? [GAME_GROUP_MODE_GUIDANCE] : []),
    ...(live || games.some(isCorrectableFinishedGame) ? [GAME_DAY_CORRECTION_GUIDANCE] : []),
    ...(open.length ? [GAME_REMINDER_GUIDANCE] : []),
  ]
}

/** What to say after a successful update, worked out from the operation and the state it returned. */
function gameUpdateGuidance(payload: GameToolResult, update: HostedGameUpdate, games: readonly { id: string; status: string; pendingChange?: unknown }[]): string {
  if ('dayOutcome' in payload && payload.dayOutcome) return 'chatLine' in payload && payload.chatLine ? GAME_RESULT_CORRECTED_GUIDANCE : GAME_DAY_OUTCOME_GUIDANCE[payload.dayOutcome.status]
  if (update.operation === 'set_reminder') return GAME_REMINDER_OUTCOME_GUIDANCE[('reaches' in payload ? payload.reaches : undefined) ?? 'off']
  if (update.operation === 'create') return GAME_UPDATE_RESULT_GUIDANCE.created
  if (update.operation === 'cancel_game') return GAME_UPDATE_RESULT_GUIDANCE.ended
  if ('leaveOutcome' in payload && payload.leaveOutcome) {
    return {
      left: 'The speaker left the game. Confirm in one line.',
      left_and_game_ended: 'The speaker left, and with too few players left the game ended. Say both in one line.',
      already_left: 'The speaker had already left the game. Say so in one line.',
    }[payload.leaveOutcome]
  }
  // A yes with no proposalId accepts an invitation.
  if (update.operation === 'approve' && !update.proposalId) return GAME_UPDATE_RESULT_GUIDANCE.joined
  if (!('state' in payload) || !payload.state) return ''
  return gameChangeGuidance(update, games.find(candidate => candidate.id === update.gameId))
}

/** What to say after a yes, a no or an ask, from the game as the write left it. */
function gameChangeGuidance(update: HostedGameUpdate, game: { status: string; pendingChange?: unknown } | undefined): string {
  const waiting = game?.pendingChange != null
  switch (update.operation) {
    case 'approve':
      // A yes to an ask either applies it, still needs more yeses, or was the last yes of a
      // call-off, which ends the game.
      if (!game || !['live', 'negotiating', 'invited'].includes(game.status)) return GAME_UPDATE_RESULT_GUIDANCE.ended
      return waiting ? GAME_UPDATE_RESULT_GUIDANCE.counted : GAME_UPDATE_RESULT_GUIDANCE.applied
    case 'decline': return update.proposalId && !waiting ? GAME_UPDATE_RESULT_GUIDANCE.declined : ''
    case 'propose': case 'edit_terms': return !game ? '' : waiting ? GAME_UPDATE_RESULT_GUIDANCE.waiting : GAME_UPDATE_RESULT_GUIDANCE.applied
    default: return ''
  }
}

function gameRefusalGuidance(payload: GameToolResult, action: 'update_game' | 'game_photo'): string {
  const code = 'error' in payload && typeof payload.error === 'string' ? payload.error.split(':', 1)[0] : ''
  if (code === 'DAY_CLOSED') return action === 'game_photo' ? GAME_REFUSAL_GUIDANCE.DAY_CLOSED : ''
  return code === 'PROFILE_REQUIRED' || code === 'CONTENT_NOT_ALLOWED' ? GAME_REFUSAL_GUIDANCE[code] : ''
}

const REMINDER_WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const

function reminderClock(minutes: number): string {
  const hour = Math.floor(minutes / 60)
  return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`
}

/** The saved reminders in words: the one time for every game, each game's named days, and when each game reminds. */
export function describeMyGameReminders(response: HostedRuntimeGroupToolResponse) {
  if (response.action !== 'my_game_reminders' || !('reminders' in response.result) || !response.result.reminders) return response
  const reminders = response.result.reminders
  const { minutes, games, ...channels } = reminders
  const time = reminderClock(minutes)
  // everyDay changes only an any-N-days game, so a game on set weekdays never shows it.
  const described = games.map(({ schedule, everyDay, minutes: own, ...game }) => ({ ...(own === undefined ? {} : { minutes: own, time: reminderClock(own) }), ...('count' in schedule
    ? { ...game, days: `any ${schedule.count} days`, everyDay,
      reminds: !game.on ? 'off' : everyDay ? 'every day not posted yet' : `only once every remaining day is needed to reach ${schedule.count}` }
    : { ...game, days: schedule.days.length === 7 ? 'every day' : schedule.days.map(day => REMINDER_WEEKDAYS[day]).join(', '),
      reminds: game.on ? 'each of these days not posted yet' : 'off' }) }))
  return { ...response, result: { ...response.result, reminders: { minutes, time, ...channels, games: described } } }
}

export async function executeGameTool(input: { request: GameDynamicRequest; context: AssistantHostedToolContext | null; turnState?: GameRulesTurnState | null; signal?: AbortSignal }) {
  if (input.request.action === 'write_recap_file') return executeRecapFileWrite({ context: input.context, draftPath: input.request.draftPath, signal: input.signal })
  if (input.request.action === 'my_game_reminders' || input.request.action === 'my_game_not_for_me') {
    const setting = { my_game_reminders: 'Game reminders', my_game_not_for_me: 'Not for me' }[input.request.action]
    const scope = input.context?.currentUserActionScope?.()
    const tool = input.context?.myGameRemindersTool
    if (!tool || scope?.conversationScope !== 'direct' || !scope.acceptedInputIds.length) return toolTextResult(false, `${setting} requires your current direct message.`, 'authority_rejected')
    const assistantInputId = input.request.messageRef ?? scope.acceptedInputIds[scope.acceptedInputIds.length - 1]!
    if (!scope.acceptedInputIds.includes(assistantInputId)) return toolTextResult(false, `Use this direct message to change ${setting.toLowerCase()}.`, 'authority_rejected')
    try {
      const { messageRef: _messageRef, ...request } = input.request
      const response = await tool.request({ ...request, origin: { kind: 'accepted_input', assistantInputId } })
      return toolTextResult(true, JSON.stringify(describeMyGameReminders(response)))
    } catch (error) { return toolTextResult(false, `${setting} could not be confirmed.`, 'handler_exception', error) }
  }
  if (input.request.action === 'game_lore') return executeGameLoreTool({ ...input, request: input.request })
  const recapResult = await executeTrustedGameRecapTool(input)
  if (recapResult) return recapResult
  if (input.request.action === 'write_recap') return toolTextResult(false, 'write_recap is available only in the bound game recap turn.', 'authority_rejected')
  const turnState = input.turnState ?? null
  if (input.request.action === 'read_game') {
    const scheduledRead = await executeScheduledGameRead(input.context, turnState)
    if (scheduledRead) return scheduledRead
  }
  return executeOrdinaryGameTool({ context: input.context, request: input.request, turnState })
}

/** A verified scheduled occurrence reads the bound room's shared game state; it never acts for a player. */
async function executeScheduledGameRead(context: AssistantHostedToolContext | null, turnState: GameRulesTurnState | null) {
  const tool = context?.groupTool
  if (!tool || context?.currentUserActionScope?.()?.acceptedInputIds.length) return null
  const invocation = context?.currentInvocationScope?.()
  if (invocation?.origin.kind !== 'automation_occurrence' || invocation.conversationScope !== 'group') return null
  const { automationId, occurrenceAt } = invocation.origin
  try {
    const result = await tool.request({ action: 'read_game', origin: { kind: 'automation_occurrence', automationId, occurrenceAt }, includePlayers: true })
    return toolTextResult(true, JSON.stringify(gameResultForModel(result, { action: 'read_game' }))
      + (result.result.status === 'ok' ? '\n' + unsentGameRules([GAME_READ_FACTS_GUIDANCE], turnState).join('\n') : ''))
  } catch (error) {
    return toolTextResult(false, 'The game state could not be read.', 'handler_exception', error)
  }
}


async function executeRecapFileWrite(input: { context: AssistantHostedToolContext | null; draftPath: string; signal?: AbortSignal }) {
  const context = input.context
  const scope = context?.currentGameRecapScope?.()
  const tool = context?.groupTool
  if (!scope?.show || !tool || !context.readGameRecapDraft || !context.readGameRecapMedia) return toolTextResult(false, 'File submission requires a bound pair show.', 'authority_rejected')
  let video: RecapVideoCandidate | null = null
  try {
    const draft = gameRecapDraftSchema.parse(await context.readGameRecapDraft(input.draftPath))
    const origin = { kind: 'game_recap' as const, gameId: scope.gameId, eventId: scope.eventId }
    // Validate every selection against the final draft before uploading any bytes.
    const selections = await Promise.all(draft.files.map(async file => ({ file, media: await context.readGameRecapMedia!(file.path, draft.story) })))
    const assets = await uploadRecapAssets(tool, origin, selections)
    // Only a wake that asked for a video makes one; without it the write is exactly today's.
    if (scope.video && context.renderGameRecapVideo) {
      video = await prepareRecapVideoCandidate({ context, tool, origin, story: draft.story, assets, signal: input.signal,
        media: new Map(selections.map(({ file, media }) => [file.slot, Buffer.from(media.bytes, 'base64')])) })
    }
    const accepted = await tool.request({ action: 'write_recap', origin, recap: draft.story, assets,
      ...recapTimeWriteField(draft.story, context.currentRecapTime?.()), ...(video ? { video: video.draft } : {}) })
    if (accepted.action !== 'write_recap') throw new Error('Unexpected recap response.')
    await recordAcceptedRecap({ context, origin }, accepted.result, true, video)
    return toolTextResult(accepted.result.status === 'ok', 'recapOutcome' in accepted.result ? accepted.result.recapOutcome ?? JSON.stringify(accepted.result) : JSON.stringify(accepted.result))
  } catch (error) {
    return toolTextResult(false, error instanceof Error ? error.message : 'Recap submission failed.', 'handler_exception', error)
  } finally {
    await video?.dispose()
  }
}

async function uploadRecapAssets(tool: NonNullable<AssistantHostedToolContext['groupTool']>, origin: { kind: 'game_recap'; gameId: string; eventId: string },
  selections: readonly { file: { slot: string }; media: Awaited<ReturnType<NonNullable<AssistantHostedToolContext['readGameRecapMedia']>>> }[]): Promise<RecapAsset[]> {
  const assets: RecapAsset[] = []
  for (const { file, media } of selections) {
    const uploaded = await tool.request({ action: 'read_game', origin, recapRead: { kind: 'upload', slot: file.slot, ...media } })
    if (uploaded.result.status !== 'ok' || !('recapGame' in uploaded.result)) throw new Error('Media upload failed.')
    assets.push(recapAssetSchema.parse(uploaded.result.recapGame))
  }
  return assets
}

type RecapVideoCandidate = { draft: RecapVideoDraft; file: string; dispose(): Promise<void> }

/**
 * Render the show and stage its parts, or null for "no video": a refusal, a timeout, an upload Web
 * refuses (the flag off answers `recap_video_unavailable`) or one that fails all leave the recap as it
 * is today. The candidate has no authority of its own: Web's first acceptance decides the video.
 */
async function prepareRecapVideoCandidate(input: {
  context: AssistantHostedToolContext; tool: NonNullable<AssistantHostedToolContext['groupTool']>
  origin: { kind: 'game_recap'; gameId: string; eventId: string }
  story: GameRecapEnvelope['story']; assets: readonly RecapAsset[]; media: ReadonlyMap<string, Buffer>; signal?: AbortSignal
}): Promise<RecapVideoCandidate | null> {
  const { RECAP_VIDEO_BUDGET_MS, recapVideoParts } = await import('../../assistant/recap-video-render.js')
  const gameId = input.origin.gameId
  // One deadline for all of it: photo fetches, the render and the part uploads.
  const deadlineAt = Date.now() + RECAP_VIDEO_BUDGET_MS
  const budget = AbortSignal.timeout(RECAP_VIDEO_BUDGET_MS)
  const signal = input.signal ? AbortSignal.any([input.signal, budget]) : budget
  let rendered: Awaited<ReturnType<NonNullable<AssistantHostedToolContext['renderGameRecapVideo']>>> | null = null
  try {
    rendered = await input.context.renderGameRecapVideo!({ story: input.story, assets: input.assets, media: input.media, signal: input.signal, deadlineAt })
    if (rendered.kind !== 'rendered') return skipRecapVideo(gameId, rendered.reason)
    const { readFile } = await import('node:fs/promises')
    const parts = []
    for (const [index, bytes] of recapVideoParts(await readFile(rendered.file)).entries()) {
      const uploaded = await input.tool.request({ action: 'read_game', origin: input.origin,
        recapRead: { kind: 'upload', slot: `video-${index}`, mediaType: 'video/mp4', referenceIds: [], bytes: bytes.toString('base64') } }, { signal })
      const part = uploaded.result.status === 'ok' && 'recapGame' in uploaded.result ? recapVideoPartSchema.safeParse(uploaded.result.recapGame).data : undefined
      if (!part) throw new Error('A video part was not staged.')
      parts.push(part)
    }
    if (input.signal?.aborted) throw input.signal.reason
    const draft = recapVideoDraftSchema.safeParse({ hash: rendered.hash, byteLength: rendered.byteLength, referenceIds: rendered.referenceIds, parts }).data
    if (!draft) throw new Error('The video candidate is not one Web can read.')
    return { draft, file: rendered.file, dispose: rendered.dispose }
  } catch (error) {
    if (rendered?.kind === 'rendered') await rendered.dispose()
    // A cancelled turn stops here; every other failure, the deadline included, is the recap without a video.
    if (input.signal?.aborted) throw input.signal.reason ?? error
    return skipRecapVideo(gameId, 'failed', error)
  }
}

/** The recap goes out without its video. Logs why, so a missing video is never worked out from request timing. */
function skipRecapVideo(gameId: string, reason: string, error?: unknown): null {
  emitHostedExecutionStructuredLog({ component: 'hosted.runtime.recap-video', details: { gameId, reason }, ...(error === undefined ? {} : { error }),
    level: 'warn', message: 'Recap video skipped; the recap goes out without one.', phase: 'wake.running' })
  return null
}

async function prepareRecapReadResult(context: AssistantHostedToolContext, result: Awaited<ReturnType<NonNullable<AssistantHostedToolContext['groupTool']>['request']>>) {
  const game = 'recapGame' in result.result ? result.result.recapGame : null
  return typeof game === 'object' && game !== null && 'material' in game && context.prepareGameRecapInputs
    ? toolTextResult(true, JSON.stringify(await context.prepareGameRecapInputs(game.material))) : null
}

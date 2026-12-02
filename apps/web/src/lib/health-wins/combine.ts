import "server-only";
import { memberActionIdV1Schema } from "@murphai/contracts";
import type { HostedNativeMemberAuth } from "../better-auth/native-auth";
import { gameNotFound, invalidGameRequest } from "../game/http/errors";
import { hostedOnboardingError } from "../hosted-onboarding/errors";
import { readCombineShare } from "../health-you/check-ins/service";
import {
  prepareRecordedCandidate, previewRecordedCandidate, resolveRecordedSelection, type FrozenHealthCard, type HealthCardSelection,
} from "./card-options";
import { buildCombineCards } from "./engine/combine";
import { assertHealthYouEnabled } from "./flag";

const parts = new Set(["shape", "strength", "movement"]);

/** `combine:<session>:<part>`, the session its action ID as submitted. */
export function combineSessionId(candidateId: string) {
  const [prefix, session, part, ...rest] = candidateId.split(":");
  const valid = prefix === "combine" && memberActionIdV1Schema.safeParse(session).success && part && parts.has(part) && !rest.length;
  return valid ? session! : null;
}

async function combineCandidates(auth: HostedNativeMemberAuth, sessionId: string, signal: AbortSignal) {
  assertHealthYouEnabled(auth.member.id);
  const share = await readCombineShare(auth, sessionId, signal);
  return share && buildCombineCards(share.session, share.today).map(card => prepareRecordedCandidate(card, "Did the Murph Combine"));
}

/** The composer's cards for one of the member's Combine sessions. */
export async function readCombineCards(auth: HostedNativeMemberAuth, sessionId: string, signal: AbortSignal) {
  const candidates = await combineCandidates(auth, sessionId, signal);
  if (!candidates) throw gameNotFound();
  return { cards: candidates.map(previewRecordedCandidate) };
}

export async function readCombineCandidateSpec(auth: HostedNativeMemberAuth, candidateId: string, signal: AbortSignal) {
  const session = combineSessionId(candidateId);
  const candidate = session ? (await combineCandidates(auth, session, signal))?.find(card => card.id === candidateId) : undefined;
  if (!candidate) throw gameNotFound();
  return candidate.variants[0].spec;
}

const combineChanged = () => hostedOnboardingError({
  code: "HEALTH_COMBINE_CHANGED", httpStatus: 409, message: "Open your Combine again before posting.",
});

/** Picks from one session, each checked against the card the composer showed. */
export async function resolveCombineSelections(
  auth: HostedNativeMemberAuth, picks: readonly HealthCardSelection[], signal = new AbortController().signal,
) {
  const sessions = new Set(picks.map(pick => combineSessionId(pick.candidateId)));
  const [session, ...others] = sessions;
  if (!session || others.length) throw invalidGameRequest("Choose cards from one Combine.");
  const candidates = await combineCandidates(auth, session, signal);
  if (!candidates) throw combineChanged();
  return new Map<string, FrozenHealthCard | null>(picks.map(pick => [pick.candidateId, resolveRecordedSelection(candidates, pick, combineChanged)]));
}

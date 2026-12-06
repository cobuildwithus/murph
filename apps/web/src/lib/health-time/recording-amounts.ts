import "server-only";
import type { HostedNativeMemberAuth } from "../better-auth/native-auth";
import { assertPrivateHealthAuthority, withInputAuthority } from "../health-wins/input-authority";
import { healthTimeLookupKeys } from "../hosted-onboarding/contact-privacy-core";
import { isHostedOnboardingError } from "../hosted-onboarding/errors";
import { getPrisma } from "../prisma";
import { workoutIdentity } from "./ledger";
import { openTimeReceipts } from "./receipt";
import { recorderSourceId } from "./workout-source";

async function workoutReceipts(memberId: string, ids: string[]) {
  const keys = ids.flatMap(id => healthTimeLookupKeys(memberId, workoutIdentity(id)).candidates);
  const rows = await getPrisma().healthTimeEntry.findMany({ where: { memberId, lookup: { in: keys } } });
  return openTimeReceipts(memberId, rows);
}

export async function readRecordingAmounts(auth: HostedNativeMemberAuth, recordings: string[]) {
  const amounts = new Map<string, number>();
  const memberId = auth.member.id;
  try {
    const sources = new Map(recordings.map(id => [id, recorderSourceId(id)]));
    return await withInputAuthority(() => assertPrivateHealthAuthority(auth), async () => {
      const receipts = await workoutReceipts(memberId, [...sources.values()]);
      const aliases = new Map(receipts.flatMap(r => r.kind === "workout_alias" ? [[r.copyId, r.occurrenceId]] : []));
      if (aliases.size) receipts.push(...await workoutReceipts(memberId, [...new Set(aliases.values())]));
      const paid = new Map(receipts.flatMap(r => r.kind === "occurrence" && r.standard[1] > 0 ? [[r.sourceId, r.standard[1]]] : []));
      for (const [id, sourceId] of sources) {
        const amount = paid.get(aliases.get(sourceId) ?? sourceId);
        if (amount !== undefined) amounts.set(id, amount);
      }
      return amounts;
    });
  } catch (error) {
    // The feed can still return deletion receipts after health consent is withdrawn.
    if (!(isHostedOnboardingError(error) && error.httpStatus === 403)) {
      console.warn("Time amounts omitted from health feed.");
    }
    return new Map<string, number>();
  }
}

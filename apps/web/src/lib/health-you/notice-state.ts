import type { Prisma } from "@prisma/client";

/** First observation wins. A pre-existing displayable estimate is a silent baseline. */
export function observeAgeSetup(
  tx: Prisma.TransactionClient,
  memberId: string,
  alreadyReady: boolean,
  now: Date,
) {
  return tx.healthAgeNotice.createMany({
    data: { memberId, nextCheckAt: alreadyReady ? null : now },
    skipDuplicates: true,
  });
}

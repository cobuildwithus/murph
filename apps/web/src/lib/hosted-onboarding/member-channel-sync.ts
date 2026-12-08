import type { Prisma } from "@prisma/client";
import { buildHostedExecutionMemberChannelsUpdatedWake } from "@murphai/hosted-execution";

import { appendHostedMailboxEnvelopeTx } from "../hosted-mailbox/store";
import { hostedOnboardingError } from "./errors";
import { readActiveHostedMemberAccess } from "./member-access";
import {
  readHostedMemberEmailAuthorization,
  readHostedMemberSnapshot,
} from "./hosted-member-store";
import { resolveHostedMemberChannels } from "./messaging-state";
import { lockHostedMemberRow } from "./shared";

export async function enqueueHostedMemberChannelsUpdatedForActiveMemberTx(input: {
  memberId: string;
  occurredAt: string;
  prisma: Prisma.TransactionClient;
  sourceType: string;
}): Promise<{ mailboxItemId: string } | null> {
  await lockHostedMemberRow(input.prisma, input.memberId);

  const member = await readHostedMemberSnapshot({
    memberId: input.memberId,
    prisma: input.prisma,
  });

  if (!member) {
    throw hostedOnboardingError({
      code: "HOSTED_MEMBER_NOT_FOUND",
      message: "Finish signup from your latest Murph link before continuing.",
      httpStatus: 403,
    });
  }

  if (!await readActiveHostedMemberAccess({
    memberId: member.core.id,
    prisma: input.prisma,
  })) {
    return null;
  }

  const emailAuthorization = await readHostedMemberEmailAuthorization({
    memberId: input.memberId,
    prisma: input.prisma,
  });
  const wake = buildHostedExecutionMemberChannelsUpdatedWake({
    eventId: ["member.channels.updated", input.sourceType, input.memberId, input.occurredAt].join(":"),
    memberChannels: resolveHostedMemberChannels({
      emailLinked: Boolean(emailAuthorization?.verifiedEmail),
      identity: { phoneLookupKey: member.identity?.phoneLookupKey ?? null },
      routing: member.routing,
    }),
    memberId: input.memberId,
    occurredAt: input.occurredAt,
  });
  const append = await appendHostedMailboxEnvelopeTx({ envelope: wake, tx: input.prisma });
  return { mailboxItemId: append.item.id };
}

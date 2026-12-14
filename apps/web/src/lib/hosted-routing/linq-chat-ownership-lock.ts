import { ContractValidationError } from "@murphai/contracts/validation-error";
import type { Prisma } from "@prisma/client";

import { normalizeHostedOpaqueInput } from "../hosted-onboarding/contact-privacy";
import {
  buildHostedLinqParticipantContactLockValue,
  type HostedLinqParticipantContact,
} from "../hosted-onboarding/linq-participant-contact";

const heldChat = Symbol("heldLinqChat");

export type HostedLinqChatOwnershipLock = {
  readonly [heldChat]: {
    readonly chatId: string;
    readonly tx: Pick<Prisma.TransactionClient, "$executeRaw">;
  };
};

export async function acquireHostedLinqChatOwnershipLockTx(input: {
  chatId: string | number | null | undefined;
  held?: HostedLinqChatOwnershipLock;
  participantContact?: HostedLinqParticipantContact;
  tx: Pick<Prisma.TransactionClient, "$executeRaw">;
}): Promise<HostedLinqChatOwnershipLock> {
  const chatId = normalizeHostedOpaqueInput(input.chatId);
  if (!chatId) {
    throw new ContractValidationError("Hosted Linq chat ownership lock requires a non-empty chat id.");
  }

  // A transaction-scoped advisory lock lasts until commit. Only reuse the
  // exact chat on the same client, never a participant lock or route result.
  const held = input.held?.[heldChat];
  if (
    input.held
    && !input.participantContact
    && held?.tx === input.tx
    && held.chatId === chatId
    // Interactive clients support nested transactions. Only a root client
    // can connect, and its statement lock would already have been released.
    && !("$connect" in input.tx)
  ) {
    return input.held;
  }
  if (input.participantContact) {
    const lockValue = buildHostedLinqParticipantContactLockValue(input.participantContact);
    // Consume the participant lock result before acquiring the chat lock.
    // Route reads must remain a following statement for a fresh snapshot.
    await input.tx.$executeRaw`
      WITH participant AS MATERIALIZED (
        SELECT pg_advisory_xact_lock(
          hashtext('hosted-linq-routing:participant-contact'), hashtext(${lockValue})
        )
      )
      SELECT pg_advisory_xact_lock(hashtext(${"hosted-linq-routing:chat"}), hashtext(${chatId}))
      FROM participant
    `;
  } else {
    await input.tx.$executeRaw`
      SELECT pg_advisory_xact_lock(
        hashtext(${"hosted-linq-routing:chat"}),
        hashtext(${chatId})
      )
    `;
  }
  return { [heldChat]: { chatId, tx: input.tx } };
}

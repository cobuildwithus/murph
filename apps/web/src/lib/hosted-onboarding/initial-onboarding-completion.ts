import { after } from "next/server";
import type { PrismaClient } from "@prisma/client";
import {
  appendHostedMailboxEnvelopeWithPreparedCryptoTx,
  runWithPreparedHostedMailboxItemAppendCrypto,
  type appendHostedMailboxEnvelopeTx,
} from "../hosted-mailbox/store";
import { createHostedPostCommitDeadline, waitForHostedPostCommitOperation } from "./bounded-post-commit";
import { completeHostedInitialOnboardingTx, type HostedInitialOnboardingCompletionRequest } from "./initial-onboarding";
import type { HostedMailboxAppendDispatch } from "./member-preferences";
import { HOSTED_ONBOARDING_TRANSACTION_OPTIONS } from "./shared";

export async function completeHostedInitialOnboarding(
  prisma: PrismaClient, memberId: string, request: HostedInitialOnboardingCompletionRequest,
) {
  const commit = (appendWake?: typeof appendHostedMailboxEnvelopeTx) => prisma.$transaction(
    tx => completeHostedInitialOnboardingTx({ memberId, now: new Date(), prisma: tx, request, appendWake }),
    HOSTED_ONBOARDING_TRANSACTION_OPTIONS,
  );

  async function save() {
    let enteredTransaction = false;
    try {
      return await runWithPreparedHostedMailboxItemAppendCrypto({
        userId: memberId, prisma,
        append: prepared => {
          enteredTransaction = true;
          return commit(input => appendHostedMailboxEnvelopeWithPreparedCryptoTx({ ...input, prepared }));
        },
      });
    } catch (error) {
      if (enteredTransaction) throw error;
      // A replay or superseded preference needs no key. The locked writer can
      // complete it during a provider outage, and fails closed if an append is needed.
      return commit(() => { throw error; });
    }
  }

  const result = request.action === "save" ? await save() : await commit();
  if (result.dispatch) scheduleOnboardingMailboxWake(memberId, result.dispatch);
  return result;
}

function scheduleOnboardingMailboxWake(memberId: string, dispatch: HostedMailboxAppendDispatch): void {
  after(async () => {
    const deadlineMs = createHostedPostCommitDeadline(undefined);
    try {
      const { signalHostedMailboxAppendRuntime } = await import("../hosted-orchestration/signal-runtime");
      await waitForHostedPostCommitOperation({
        deadlineMs,
        operation: abortSignal => signalHostedMailboxAppendRuntime({
          expectedUserId: memberId, mailboxItemId: dispatch.mailboxItemId, abortSignal,
        }),
      });
    } catch {
      // The committed mailbox item owns recovery.
    }
  });
}

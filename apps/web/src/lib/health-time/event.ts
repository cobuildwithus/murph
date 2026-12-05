import "server-only";
import { waitForAbortableSettlement } from "../hosted-onboarding/abortable-settlement";
import { isHealthTimeEnabled } from "../health-wins/flag";

/** Return the committed source response even if the optional wallet read or its provider stalls. */
export async function reconcileTimeAfterEvent(member: string, clock = new Date()) {
  if (!isHealthTimeEnabled(member)) return;
  const signal = AbortSignal.timeout(650);
  try {
    const work = import("./reconcile").then(({ reconcileTime }) => reconcileTime(member, undefined, clock, signal));
    await waitForAbortableSettlement(work, signal);
  }
  catch { /* Re-read durable sources on the next reconcile. */ }
}

import "server-only";
import { isHealthTimeEnabled } from "../health-wins/flag";
import { runWithHostedDomainRootProviderCallsDisabled } from "../hosted-crypto/domain-root-unwrap-cache";

export type TimeEvent = { kind: "photo"; gameId: string; entryId: string } | { kind: "recording"; recordingId: string };

/** Cold roots and work beyond this request's budget are handled by publication. */
export async function reconcileTimeAfterEvent(member: string, source: TimeEvent, clock = new Date()) {
  if (!isHealthTimeEnabled(member)) return;
  const controller = new AbortController();
  const expires = performance.now() + 650;
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve(); },650);
  });
  try {
    const work = runWithHostedDomainRootProviderCallsDisabled(async () => {
      const { reconcileTime } = await import("./reconcile");
      controller.signal.throwIfAborted();
      return reconcileTime(member,undefined,clock,controller.signal,{ source, expires });
    });
    await Promise.race([deadline,work]);
  } catch { /* Publication retries from the committed source. */ }
  finally { clearTimeout(timer!); }
}

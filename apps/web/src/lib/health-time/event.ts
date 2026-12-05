import "server-only";
import { isHealthTimeEnabled } from "../health-wins/flag";

/** The response races its own timer. A pending database read can outlive cancellation. */
export async function reconcileTimeAfterEvent(member: string, clock = new Date()) {
  if (!isHealthTimeEnabled(member)) return;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      resolve();
      controller.abort();
    }, 650);
  });
  try {
    const work = import("./reconcile").then(({ reconcileTime }) => reconcileTime(member, undefined, clock, controller.signal));
    await Promise.race([deadline, work]);
  } catch { /* The durable source is retried on the next reconcile. */ }
  finally { clearTimeout(timer!); }
}

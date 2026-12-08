import { expect, test } from "vitest";

import { createCoalescingRuntimeWakeSignal } from "../src/hosted-runtime.ts";

// A wait that must yield to a member wake reads the signal without consuming it.
test("reports a waiting wake and one another waiter took, consuming neither", async () => {
  const signal = createCoalescingRuntimeWakeSignal();
  const { mark } = signal.wokenSince!();
  expect(signal.wokenSince!(mark).woken).toBe(false);

  signal.notify();
  expect(signal.wokenSince!().woken).toBe(true);
  // Reading left the wake for the loop to take.
  expect(signal.consumePending()).not.toBeNull();
  expect(signal.wokenSince!().woken).toBe(false);
  expect(signal.wokenSince!(mark).woken).toBe(true);

  const before = signal.wokenSince!().mark;
  const taken = signal.wait();
  signal.notify();
  await taken;
  expect(signal.consumePending()).toBeNull();
  expect(signal.wokenSince!(before).woken).toBe(true);
});

// The runtime's own progress wakes the loop, but brings no input to yield to.
test("wakes the loop on an internal wake without reporting it, and keeps that through a re-notify", async () => {
  const signal = createCoalescingRuntimeWakeSignal();
  const heard: string[] = [];
  const unsubscribe = signal.onWake!(() => heard.push("wake"));
  const { mark } = signal.wokenSince!();

  signal.notify({ internal: true });
  expect(signal.wokenSince!(mark).woken).toBe(false);
  const internal = signal.consumePending();
  expect(internal).toMatchObject({ internal: true });
  signal.notify(internal!);
  expect(signal.wokenSince!(mark).woken).toBe(false);
  expect(await signal.wait()).toMatchObject({ internal: true });
  expect(heard).toEqual([]);

  // Coalesced with input, the wake is input.
  signal.notify({ internal: true });
  signal.notify({ mailboxWakeHighWater: null });
  expect(signal.wokenSince!(mark).woken).toBe(true);
  expect(signal.consumePending()).not.toHaveProperty("internal");
  expect(heard).toEqual(["wake"]);
  unsubscribe();
});

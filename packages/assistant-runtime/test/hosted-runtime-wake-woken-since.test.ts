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

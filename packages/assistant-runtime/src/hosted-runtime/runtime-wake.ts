import {
  mergeHostedMailboxWakeHighWater,
  type HostedMailboxWakeHighWater,
  type HostedRuntimeOrchestrationLatencyDiagnostics,
  type HostedWorkspaceInvocationProcessingMode,
} from "@murphai/hosted-execution/runtime-control";

export interface RuntimeWakeNotifyInput {
  /**
   * Raised by the runtime for its own background work. It wakes the loop like
   * any other notify, but `wokenSince` and `onWake` ignore it: they report only
   * wakes that may bring new input.
   */
  internal?: boolean;
  mailboxWakeHighWater?: HostedMailboxWakeHighWater | null;
  notifiedAtEpochMs?: number | null;
  orchestration?: HostedRuntimeOrchestrationLatencyDiagnostics | null;
  requestedProcessingMode?: HostedWorkspaceInvocationProcessingMode | null;
}

export interface RuntimeWakeNotification {
  /** Every wake it coalesced was internal; re-notify with it to keep that. */
  internal?: true;
  mailboxWakeHighWater?: HostedMailboxWakeHighWater | null;
  latestNotifiedAtEpochMs?: number;
  notifiedAtEpochMs: number;
  orchestration?: HostedRuntimeOrchestrationLatencyDiagnostics | null;
  requestedProcessingMode?: HostedWorkspaceInvocationProcessingMode | null;
}

export interface RuntimeWakeSignal {
  consumePending(): RuntimeWakeNotification | null;
  /**
   * Whether a wake that may bring new input arrived after `mark` (a value this
   * returned earlier), or is still waiting to be consumed. Reading it consumes
   * nothing, and it also sees a wake another waiter already took. Internal
   * wakes are not counted.
   */
  wokenSince?(mark?: number): { woken: boolean; mark: number };
  /** Calls `listener` on each later non-internal wake without consuming it; returns the unsubscribe. */
  onWake?(listener: () => void): () => void;
  notify(input?: number | RuntimeWakeNotifyInput): void;
  wait(signal?: AbortSignal | null): Promise<RuntimeWakeNotification>;
}

export function consumePendingRuntimeWakeUnlessShuttingDown(input: {
  runtimeWakeSignal: RuntimeWakeSignal | null | undefined;
  shutdownSignal?: AbortSignal | null;
}): RuntimeWakeNotification | null {
  if (input.shutdownSignal?.aborted === true) {
    return null;
  }

  return input.runtimeWakeSignal?.consumePending() ?? null;
}

export function createCoalescingRuntimeWakeSignal(): RuntimeWakeSignal {
  let latestPendingNotifyAtEpochMs: number | null = null;
  let pendingNotifyAtEpochMs: number | null = null;
  let pendingOrchestration: HostedRuntimeOrchestrationLatencyDiagnostics | null = null;
  let pendingRequestedProcessingMode: HostedWorkspaceInvocationProcessingMode | null = null;
  let pendingMailboxWakeHighWater: HostedMailboxWakeHighWater | null = null;
  let pending = false;
  // Wakes that may bring input, as `wokenSince` and `onWake` report them.
  let inputPending = false;
  let inputNotifications = 0;
  const listeners = new Set<() => void>();
  let flushScheduled = false;
  const waiters = new Set<(notification: RuntimeWakeNotification) => void>();
  const consumePendingNotification = (): RuntimeWakeNotification => {
    const notifiedAtEpochMs = pendingNotifyAtEpochMs ?? Date.now();
    const latestNotifiedAtEpochMs =
      latestPendingNotifyAtEpochMs ?? notifiedAtEpochMs;
    const notification = {
      ...(inputPending ? {} : { internal: true as const }),
      ...(pendingMailboxWakeHighWater ? { mailboxWakeHighWater: pendingMailboxWakeHighWater } : {}),
      ...(latestNotifiedAtEpochMs !== notifiedAtEpochMs
        ? { latestNotifiedAtEpochMs }
        : {}),
      notifiedAtEpochMs,
      ...(pendingOrchestration ? { orchestration: pendingOrchestration } : {}),
      ...(pendingRequestedProcessingMode
        ? { requestedProcessingMode: pendingRequestedProcessingMode }
        : {}),
    };
    inputPending = false;
    pendingMailboxWakeHighWater = null;
    latestPendingNotifyAtEpochMs = null;
    pendingNotifyAtEpochMs = null;
    pendingOrchestration = null;
    pendingRequestedProcessingMode = null;
    return notification;
  };
  const flushWaiters = () => {
    flushScheduled = false;
    if (!pending || waiters.size === 0) {
      return;
    }

    pending = false;
    const notification = consumePendingNotification();
    const ready = [...waiters];
    waiters.clear();
    for (const wake of ready) {
      wake(notification);
    }
  };

  return {
    wokenSince(mark?: number) {
      return { woken: inputPending || (mark !== undefined && inputNotifications > mark), mark: inputNotifications };
    },
    onWake(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    consumePending() {
      if (!pending || waiters.size > 0) {
        return null;
      }
      pending = false;
      return consumePendingNotification();
    },
    notify(input?: number | RuntimeWakeNotifyInput) {
      const notification = normalizeRuntimeWakeNotifyInput(input);
      if (!pending) {
        pendingMailboxWakeHighWater = notification.mailboxWakeHighWater ?? null;
        latestPendingNotifyAtEpochMs = notification.notifiedAtEpochMs;
        pendingNotifyAtEpochMs = notification.notifiedAtEpochMs;
        pendingOrchestration = notification.orchestration ?? null;
        pendingRequestedProcessingMode = notification.requestedProcessingMode ?? null;
      } else {
        pendingMailboxWakeHighWater = mergeHostedMailboxWakeHighWater(
          pendingMailboxWakeHighWater, notification.mailboxWakeHighWater,
        );
        latestPendingNotifyAtEpochMs = Math.max(
          latestPendingNotifyAtEpochMs
            ?? pendingNotifyAtEpochMs
            ?? notification.notifiedAtEpochMs,
          notification.notifiedAtEpochMs,
        );
        if (!pendingOrchestration && notification.orchestration) {
          pendingOrchestration = notification.orchestration;
        }
        pendingRequestedProcessingMode =
          notification.requestedProcessingMode
          ?? pendingRequestedProcessingMode;
      }
      pending = true;
      if (typeof input !== "object" || input.internal !== true) {
        inputPending = true;
        inputNotifications += 1;
        for (const listener of [...listeners]) listener();
      }
      if (waiters.size > 0 && !flushScheduled) {
        flushScheduled = true;
        // Collapse same-tick wake bursts into one foreground mailbox import.
        queueMicrotask(flushWaiters);
      }
    },
    wait(signal?: AbortSignal | null) {
      if (signal?.aborted) {
        return Promise.reject(readRuntimeWakeAbortReason(signal));
      }
      if (pending && waiters.size === 0) {
        pending = false;
        return Promise.resolve(consumePendingNotification());
      }

      return new Promise<RuntimeWakeNotification>((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          waiters.delete(resolveWake);
          signal?.removeEventListener("abort", abort);
        };
        const settle = (finish: () => void) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          finish();
        };
        const resolveWake = (notification: RuntimeWakeNotification) => {
          settle(() => resolve(notification));
        };
        const abort = () => {
          settle(() => reject(readRuntimeWakeAbortReason(signal)));
        };

        waiters.add(resolveWake);
        signal?.addEventListener("abort", abort, { once: true });
      });
    },
  };
}

function normalizeRuntimeWakeNotifyInput(
  input: number | RuntimeWakeNotifyInput | undefined,
): RuntimeWakeNotification {
  if (typeof input === "number") {
    return { notifiedAtEpochMs: input };
  }

  return {
    ...(input?.mailboxWakeHighWater ? { mailboxWakeHighWater: input.mailboxWakeHighWater } : {}),
    ...(input?.orchestration ? { orchestration: input.orchestration } : {}),
    notifiedAtEpochMs: input?.notifiedAtEpochMs ?? Date.now(),
    ...(input?.requestedProcessingMode
      ? { requestedProcessingMode: input.requestedProcessingMode }
      : {}),
  };
}

function readRuntimeWakeAbortReason(signal: AbortSignal | null | undefined): unknown {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException("Runtime wake wait was aborted.", "AbortError");
}

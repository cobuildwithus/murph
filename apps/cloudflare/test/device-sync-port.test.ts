import {
  HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_APPLY_BODY_LIMIT_BYTES,
  HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_APPLY_PATH,
  HOSTED_EXECUTION_DEVICE_SYNC_NO_DATA_OUTREACH_PATH,
  HOSTED_EXECUTION_DEVICE_SYNC_DISCONNECT_PATH,
  type HostedExecutionDeviceSyncRuntimeApplyRequest,
} from "@murphai/device-syncd/hosted-runtime";
import { describe, expect, it, vi } from "vitest";

import {
  createHostedWebDeviceSyncPort,
} from "../src/runtime-platform/device-sync-port.ts";

describe("hosted device-sync runtime port", () => {
  it("passes the exact connection ID to Web and fails closed when the route is absent", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(new URL(request.url).pathname).toBe(HOSTED_EXECUTION_DEVICE_SYNC_DISCONNECT_PATH);
      expect(request.method).toBe("POST");
      await expect(request.json()).resolves.toEqual({ connectionId: "account_maya" });
      return Response.json({ status: "disconnected" });
    });
    const port = createHostedWebDeviceSyncPort({
      boundUserId: "member_synthetic", fetchImpl: fetchMock, timeoutMs: 5_000, transport: { mode: "proxy" },
    });
    await expect(port.disconnectAccount!({ connectionId: "account_maya" })).resolves.toEqual({ status: "disconnected" });
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(port.disconnectAccount!({ connectionId: "account_maya" })).rejects.toMatchObject({ status: 404 });
  });

  it("reads only the bound member contact projection and rejects unexpected response fields", async () => {
    const contact = { status: "recently_active", lastContactAt: "2026-10-01T12:00:00.000Z", lastForegroundAt: null };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      expect(new URL(request.url).pathname).toBe("/api/internal/companion/presence");
      expect(await request.json()).toEqual({});
      return Response.json(contact);
    });
    const port = createHostedWebDeviceSyncPort({ boundUserId: "member-synthetic", fetchImpl: fetchMock as typeof fetch, timeoutMs: 5_000, transport: { mode: "proxy" } });
    await expect(port.companionStatus?.({})).resolves.toEqual(contact);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValue(Response.json({ ...contact, deviceIdentifier: "unexpected" }));
    await expect(port.companionStatus?.({})).rejects.toThrow();
  });
  it("sends the accepted-input-bound no-data preference through the signed control port", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      expect(new URL(request.url).pathname).toBe(
        HOSTED_EXECUTION_DEVICE_SYNC_NO_DATA_OUTREACH_PATH,
      );
      await expect(request.json()).resolves.toEqual({
        afterDays: 10,
        assistantInputId: "ain_00000000000000000000000000000001",
        mode: "after_days",
        sourceProviderSlug: "garmin",
      });
      return Response.json({
        action: "configure_no_data_outreach",
        effectiveAfterDays: 10,
        setting: "custom",
        sourceProviderSlug: "garmin",
        status: "saved",
      });
    });
    const port = createHostedWebDeviceSyncPort({
      boundUserId: "member_device_sync_1",
      fetchImpl: fetchMock as typeof fetch,
      timeoutMs: 5_000,
      transport: { mode: "proxy" },
    });

    await expect(port.configureNoDataOutreach?.({
      afterDays: 10,
      assistantInputId: "ain_00000000000000000000000000000001",
      mode: "after_days",
      sourceProviderSlug: "garmin",
    })).resolves.toEqual({
      action: "configure_no_data_outreach",
      effectiveAfterDays: 10,
      setting: "custom",
      sourceProviderSlug: "garmin",
      status: "saved",
    });
  });

  it("partitions runtime apply callbacks by final serialized body bytes", async () => {
    const received: Array<{
      body: HostedExecutionDeviceSyncRuntimeApplyRequest;
      bodyBytes: number;
      path: string;
    }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const bodyText = await request.text();
      const body = JSON.parse(bodyText) as HostedExecutionDeviceSyncRuntimeApplyRequest;
      received.push({
        body,
        bodyBytes: new TextEncoder().encode(bodyText).byteLength,
        path: new URL(request.url).pathname,
      });
      return Response.json({
        appliedAt: `2026-08-11T12:00:${String(received.length).padStart(2, "0")}.000Z`,
        updates: body.updates.map((update) => ({
          connection: null,
          connectionId: update.connectionId,
          status: "updated",
          tokenUpdate: "unchanged",
          writeUpdate: "applied",
        })),
        userId: body.userId,
      });
    });
    const updates = Array.from(
      { length: 100 },
      (_, index) => buildRuntimeApplyUpdate(index, {
        sourceCount: 64,
        sourceKeyPadding: "x".repeat(80),
      }),
    );
    const unsplitBytes = new TextEncoder().encode(JSON.stringify({
      occurredAt: "2026-08-11T12:00:00.000Z",
      updates,
      userId: "member_device_sync_1",
    })).byteLength;
    const port = createHostedWebDeviceSyncPort({
      boundUserId: "member_device_sync_1",
      fetchImpl: fetchMock as typeof fetch,
      timeoutMs: 5_000,
      transport: { mode: "proxy" },
    });

    const response = await port.applyUpdates({
      occurredAt: "2026-08-11T12:00:00.000Z",
      updates,
    });

    expect(unsplitBytes).toBeGreaterThan(
      HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_APPLY_BODY_LIMIT_BYTES,
    );
    expect(received.length).toBeGreaterThan(1);
    expect(received.every((entry) =>
      entry.bodyBytes <= HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_APPLY_BODY_LIMIT_BYTES
    )).toBe(true);
    expect(received.every((entry) => entry.body.updates.length <= 100)).toBe(true);
    expect(received.every((entry) => entry.path === HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_APPLY_PATH))
      .toBe(true);
    expect(received.flatMap((entry) => entry.body.updates).map((update) => update.connectionId))
      .toEqual(updates.map((update) => update.connectionId));
    expect(response.userId).toBe("member_device_sync_1");
    expect(response.updates.map((update) => update.connectionId))
      .toEqual(updates.map((update) => update.connectionId));
    expect(response.updates.every((update) => update.writeUpdate === "applied")).toBe(true);
  });

  it("does not return a misleading complete response after a later split request fails", async () => {
    const received: HostedExecutionDeviceSyncRuntimeApplyRequest[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = await request.json() as HostedExecutionDeviceSyncRuntimeApplyRequest;
      received.push(body);
      if (received.length === 2) {
        return new Response("temporary failure", { status: 502 });
      }
      return Response.json({
        appliedAt: "2026-08-11T12:00:00.000Z",
        updates: body.updates.map((update) => ({
          connection: null,
          connectionId: update.connectionId,
          status: "updated",
          tokenUpdate: "unchanged",
          writeUpdate: "applied",
        })),
        userId: body.userId,
      });
    });
    const port = createHostedWebDeviceSyncPort({
      boundUserId: "member_device_sync_1",
      fetchImpl: fetchMock as typeof fetch,
      timeoutMs: 5_000,
      transport: { mode: "proxy" },
    });

    await expect(port.applyUpdates({
      updates: Array.from(
        { length: 100 },
        (_, index) => buildRuntimeApplyUpdate(index, {
          sourceCount: 64,
          sourceKeyPadding: "x".repeat(80),
        }),
      ),
    })).rejects.toThrow("Hosted device-sync runtime apply failed with HTTP 502.");
    expect(received.length).toBe(2);
  });

  it("aborts the active split request on lane cancellation and converges on retry", async () => {
    const attempts: HostedExecutionDeviceSyncRuntimeApplyRequest[][] = [[], []];
    const committedConnectionIds = new Set<string>();
    let attemptIndex = 0;
    let resolveSecondRequestStarted: (() => void) | null = null;
    const secondRequestStarted = new Promise<void>((resolve) => {
      resolveSecondRequestStarted = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = await request.json() as HostedExecutionDeviceSyncRuntimeApplyRequest;
      const attempt = attempts[attemptIndex];
      if (!attempt) {
        throw new Error("Unexpected runtime apply attempt.");
      }
      attempt.push(body);

      if (attemptIndex === 0 && attempt.length === 2) {
        const signal = input instanceof Request ? input.signal : (init?.signal ?? request.signal);
        resolveSecondRequestStarted?.();
        return await new Promise<Response>((_resolve, reject) => {
          const rejectForAbort = () => reject(signal.reason);
          if (signal.aborted) {
            rejectForAbort();
            return;
          }
          signal.addEventListener("abort", rejectForAbort, { once: true });
        });
      }

      const responseUpdates = body.updates.map((update) => {
        const alreadyCommitted = committedConnectionIds.has(update.connectionId);
        committedConnectionIds.add(update.connectionId);
        return {
          connection: null,
          connectionId: update.connectionId,
          status: "updated" as const,
          tokenUpdate: "unchanged" as const,
          writeUpdate: alreadyCommitted ? "unchanged" as const : "applied" as const,
        };
      });
      return Response.json({
        appliedAt: "2026-08-11T12:00:00.000Z",
        updates: responseUpdates,
        userId: body.userId,
      });
    });
    const updates = Array.from(
      { length: 100 },
      (_, index) => buildRuntimeApplyUpdate(index, {
        sourceCount: 64,
        sourceKeyPadding: "x".repeat(80),
      }),
    );
    const port = createHostedWebDeviceSyncPort({
      boundUserId: "member_device_sync_1",
      fetchImpl: fetchMock as typeof fetch,
      timeoutMs: 45_000,
      transport: { mode: "proxy" },
    });
    const firstCancellation = new AbortController();

    const firstApply = port.applyUpdates({
      signal: firstCancellation.signal,
      updates,
    });
    await secondRequestStarted;
    firstCancellation.abort(
      new DOMException("Background maintenance yielded to foreground input.", "AbortError"),
    );

    await expect(firstApply).rejects.toMatchObject({
      hostedRuntimeFetchCallerSignalAborted: true,
      hostedRuntimeFetchCauseKind: "abort",
      hostedRuntimeFetchRequestSignalAborted: true,
      hostedRuntimeFetchTimeoutSignalAborted: false,
    });
    expect(attempts[0]).toHaveLength(2);
    expect(committedConnectionIds.size).toBe(attempts[0]?.[0]?.updates.length);

    attemptIndex = 1;
    const retryResponse = await port.applyUpdates({ updates });

    expect(attempts[1].length).toBeGreaterThan(2);
    expect(attempts[1].flatMap((body) => body.updates).map((update) => update.connectionId))
      .toEqual(updates.map((update) => update.connectionId));
    expect(retryResponse.updates.map((update) => update.connectionId))
      .toEqual(updates.map((update) => update.connectionId));
    expect(retryResponse.updates.some((update) => update.writeUpdate === "unchanged")).toBe(true);
    expect(committedConnectionIds.size).toBe(updates.length);
  });

  it("rejects one independently oversized update before transport retry loops", async () => {
    const fetchMock = vi.fn();
    const port = createHostedWebDeviceSyncPort({
      boundUserId: "member_device_sync_1",
      fetchImpl: fetchMock as typeof fetch,
      timeoutMs: 5_000,
      transport: { mode: "proxy" },
    });

    await expect(port.applyUpdates({
      updates: [buildRuntimeApplyUpdate(1, {
        sourceCount: 1,
        sourceKeyPadding: "x".repeat(HOSTED_EXECUTION_DEVICE_SYNC_RUNTIME_APPLY_BODY_LIMIT_BYTES),
      })],
    })).rejects.toThrow("Hosted device-sync runtime apply update exceeds the callback body limit.");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

function buildRuntimeApplyUpdate(
  index: number,
  options: {
    sourceCount: number;
    sourceKeyPadding: string;
  },
): HostedExecutionDeviceSyncRuntimeApplyRequest["updates"][number] {
  const connectionId = `connection_${String(index).padStart(3, "0")}`;
  return {
    connectionId,
    observedConnectedAt: "2026-08-11T12:00:00.000Z",
    sources: Array.from({ length: options.sourceCount }, (_, sourceIndex) => ({
      lastSeenAt: "2026-08-11T12:00:00.000Z",
      observedLastSeenAt: null,
      sourceInstanceKey:
        `${connectionId}:source:${String(sourceIndex).padStart(2, "0")}:${options.sourceKeyPadding}`,
      sourceProviderSlug: `source_${sourceIndex}`,
      status: "connected",
    })),
  };
}

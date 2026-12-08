import { renderAssistantResponseCardText } from "@murphai/operator-config/assistant-response-cards";
import { VaultCliError } from "@murphai/operator-config/vault-cli-errors";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { buildHostedLinqLinkDelayNotice } from "../src/hosted-runtime/linq-link-delay-notice.ts";
import { drainHostedRuntimeLogWritesBestEffort } from "../src/hosted-runtime/runtime-logs.ts";

import {
  createAssistantOutboxIntent,
  deliverAssistantOutboxReaction,
  listAssistantOutboxIntents,
  readAssistantOutboxIntent,
  saveAssistantOutboxIntent,
} from "@murphai/assistant-engine/assistant-outbox";
import {
  saveAssistantAutomationState,
} from "@murphai/assistant-engine/assistant-state";
import {
  buildHostedExecutionRuntimeTimerWake,
} from "@murphai/hosted-execution";
import {
  buildHostedAssistantDeliveryEffect,
  type HostedAssistantDeliveryMedia,
  type HostedAssistantResponseCard,
} from "@murphai/hosted-execution/side-effects";

import {
  assertHostedAssistantLinqTurnCommitAuthority,
  collectHostedAssistantDeliverySideEffects,
  drainHostedPreparedAssistantDeliveries,
  prepareHostedAssistantDeliveryEffectsForDispatch,
  resolveHostedAssistantOutboxNextWakeAt,
} from "../src/hosted-runtime/callbacks.ts";
import {
  readExistingHostedPendingAssistantInputIds,
} from "../src/hosted-runtime/pending-input-index.ts";
import type {
  HostedRuntimeActionApprovalPort,
} from "../src/hosted-runtime/platform.ts";
import {
  buildHostedRuntimeResolvedLinqRoute,
  createHostedRuntimeEffectsPortStub,
  createHostedRuntimeWorkspace,
} from "./hosted-runtime-test-helpers.ts";

const cleanupTasks: Array<() => Promise<void>> = [];

const HOSTED_DIRECT_APP_CARD: HostedAssistantResponseCard = {
  kind: "daily_nutrition",
  localDate: "2026-08-06",
  mealCount: 1,
  totals: {
    calories: { mealCount: 1, total: 500 },
    carbsGrams: { mealCount: 1, total: 45 },
    fatGrams: { mealCount: 1, total: 20 },
    proteinGrams: { mealCount: 1, total: 35 },
  },
};

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(cleanupTasks.splice(0).map((cleanup) => cleanup()));
});

it.each([
  { threadIsDirect: true, withMedia: false }, { threadIsDirect: false, withMedia: false },
  { threadIsDirect: true, withMedia: true }, { threadIsDirect: false, withMedia: true },
])("claims a text reply in one call and keeps two calls for media (direct=$threadIsDirect, media=$withMedia)", async ({ threadIsDirect, withMedia }) => {
  // A direct reply to the member's bound thread carries the home-route fallback
  // flag in production; it must not keep an anchored reply off the one-call path.
  const fixture = await createHostedLinqAttachmentFixture({ imageCount: 0,
    key: "one-claim", target: "synthetic-current-chat", message: "Synthetic reply.",
    ...(threadIsDirect ? { homeRoute: { directRecipientPhoneNumber: "+15550000001", fromPhoneNumber: "+15550000002" } } : {}) });
  const replyToMessageId = "synthetic-inbound-message";
  const media: HostedAssistantDeliveryMedia[] = withMedia
    ? [{ kind: "image", url: "https://cdn.example.test/synthetic.png", alt: "Synthetic image", source: "synthetic" }] : [];
  await saveAssistantOutboxIntent(fixture.vaultRoot, { ...fixture.intent, threadIsDirect, replyToMessageId, media });
  fixture.effect = { ...fixture.effect, payload: { ...fixture.effect.payload, threadIsDirect, replyToMessageId, media } };
  const context = { ...fixture.linqDeliveryContext, threadIsDirect, replyToMessageId };
  let monotonicMs = 100;
  vi.spyOn(performance, "now").mockImplementation(() => monotonicMs);
  const logPort = { write: vi.fn(async () => ({ loggedCount: 1 })) };
  const order: string[] = [];
  const assertLinqRecentInboundEngagement = vi.fn<NonNullable<ReturnType<typeof createHostedRuntimeEffectsPortStub>["assertLinqRecentInboundEngagement"]>>(async request => {
    order.push(request.authorityCheckOnly ? "probe" : "claim");
    // A text reply claims with no prior route read; media keeps the route read first.
    expect(request.expectedResolvedRoute === undefined).toBe(!withMedia || request.authorityCheckOnly);
    expect(request.homeRouteFallbackAllowed).toBe(
      threadIsDirect && request.intentId != null && request.expectedResolvedRoute === undefined,
    );
    monotonicMs += 40;
    return { providerDispatchClaimed: true, resolvedRoute: buildHostedRuntimeResolvedLinqRoute(request, {
      threadIsDirect, directRecipientPhoneNumber: threadIsDirect ? "+15550000001" : null,
    }) };
  });
  const effectsPort = createHostedRuntimeEffectsPortStub({ assertLinqRecentInboundEngagement });
  await assertHostedAssistantLinqTurnCommitAuthority({ effectsPort, linqDeliveryContexts: [context], signal: null });
  const providerFetch = vi.fn<typeof fetch>(async (request, init) => {
    order.push("provider");
    expect(String(request)).toContain(`/chats/${fixture.target}/messages`);
    expect(JSON.parse(await readFetchRequestBody(request, init))).toMatchObject({ message: {
      idempotency_key: `assistant-outbox:${fixture.intent.intentId}`,
    } });
    return new Response(JSON.stringify({ message: { id: "synthetic-accepted-message" } }));
  });
  const outcomes = await drainHostedPreparedAssistantDeliveries({
    ...buildHostedLinqDrainInput({ fixture, providerFetch, publicInternetFetch: vi.fn<typeof fetch>() }),
    linqDeliveryContext: context, effectsPort,
    deliveryTraceContext: { runtimeAttemptId: "synthetic-reply-attempt", latencyTracePort: null },
    platform: { logPort },
  });
  expect(outcomes[0]?.deliveryStatus).toBe("sent");
  // Direct replies start with the turn-commit probe; media adds the route read.
  expect(order).toEqual([
    ...(threadIsDirect ? ["probe"] : []), ...(withMedia ? ["probe"] : []), "claim", "provider",
  ]);
  expect(providerFetch).toHaveBeenCalledOnce();
  await drainHostedRuntimeLogWritesBestEffort();
  expect(logPort.write).toHaveBeenCalledWith(expect.objectContaining({ entries: [expect.objectContaining({
    redactedJson: expect.objectContaining({ deliveryProviderEntryFenceMs: 40, deliveryRouteAuthorityCheckMs: withMedia ? 40 : 0 }),
  })] }));
});

it("keeps two calls for an unanchored group alias even with a matching stored delivery context", async () => {
  const fixture = await createHostedLinqAttachmentFixture({ imageCount: 0,
    key: "stored-group-alias", target: "synthetic-retired-chat", message: "Synthetic group update." });
  await saveAssistantOutboxIntent(fixture.vaultRoot, { ...fixture.intent, threadIsDirect: false });
  fixture.effect = { ...fixture.effect, payload: { ...fixture.effect.payload, threadIsDirect: false } };
  const resolvedRoute = buildHostedRuntimeResolvedLinqRoute({ target: "synthetic-current-chat" }, {
    conversationThreadId: fixture.target, threadIsDirect: false, directRecipientPhoneNumber: null,
  });
  const assertLinqRecentInboundEngagement = vi.fn<NonNullable<ReturnType<typeof createHostedRuntimeEffectsPortStub>["assertLinqRecentInboundEngagement"]>>(async request => {
    if (request.authorityCheckOnly) {
      expect(request.target).toBe(fixture.target);
      expect(request.expectedResolvedRoute).toBeUndefined();
    } else {
      expect(request.target).toBe(resolvedRoute.target);
      expect(request.expectedResolvedRoute).toEqual(resolvedRoute);
    }
    return { providerDispatchClaimed: true, resolvedRoute };
  });
  const providerFetch = vi.fn<typeof fetch>(async request => {
    expect(String(request)).toContain(`/chats/${resolvedRoute.target}/messages`);
    return new Response(JSON.stringify({ message: { id: "synthetic-alias-accepted" } }));
  });
  const outcomes = await drainHostedPreparedAssistantDeliveries({
    ...buildHostedLinqDrainInput({ fixture, providerFetch, publicInternetFetch: vi.fn<typeof fetch>() }),
    linqDeliveryContext: { ...fixture.linqDeliveryContext, threadIsDirect: false, routeAuthority: {
      channel: "linq", accountLookupKey: "synthetic-line-lookup", containerMemberId: "synthetic-container", threadId: fixture.target,
    } },
    effectsPort: createHostedRuntimeEffectsPortStub({ assertLinqRecentInboundEngagement }),
  });
  expect(outcomes[0]?.deliveryStatus).toBe("sent");
  expect(assertLinqRecentInboundEngagement.mock.calls.map(([request]) => request.authorityCheckOnly)).toEqual([true, false]);
  expect(providerFetch).toHaveBeenCalledOnce();
});

it("retries a local failure after the claim to one Linq request without stamping an attempt early", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const fixture = await createHostedLinqAttachmentFixture({ imageCount: 0,
    key: "claim-before-local-failure", target: "synthetic-retry-chat", message: "Synthetic reply." });
  const replyToMessageId = "synthetic-retry-inbound";
  await saveAssistantOutboxIntent(fixture.vaultRoot, { ...fixture.intent, replyToMessageId });
  fixture.effect = { ...fixture.effect, payload: { ...fixture.effect.payload, replyToMessageId } };
  const controller = new AbortController();
  const localFailure = new VaultCliError("SYNTHETIC_LIVENESS_LOST", "Synthetic liveness loss after claim", { retryable: true });
  let claimed = false;
  const assertLinqRecentInboundEngagement = vi.fn<NonNullable<ReturnType<typeof createHostedRuntimeEffectsPortStub>["assertLinqRecentInboundEngagement"]>>(async request => {
    expect(request.authorityCheckOnly).toBe(false);
    expect(request.expectedResolvedRoute).toBeUndefined();
    const providerDispatchClaimed = !claimed;
    claimed = true;
    if (providerDispatchClaimed) controller.abort(localFailure);
    return { providerDispatchClaimed, resolvedRoute: buildHostedRuntimeResolvedLinqRoute(request) };
  });
  const recordLinqDeliveryOutcome = vi.fn(async () => {});
  const providerFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ message: { id: "synthetic-retry-accepted" } })));
  const input = {
    ...buildHostedLinqDrainInput({ fixture, providerFetch, publicInternetFetch: vi.fn<typeof fetch>() }),
    effectsPort: createHostedRuntimeEffectsPortStub({ assertLinqRecentInboundEngagement, recordLinqDeliveryOutcome }),
    linqDeliveryContext: { ...fixture.linqDeliveryContext, replyToMessageId },
  };
  await expect(drainHostedPreparedAssistantDeliveries({ ...input, signal: controller.signal })).rejects.toBe(localFailure);
  expect(assertLinqRecentInboundEngagement).toHaveBeenCalledOnce();
  expect(providerFetch.mock.calls.filter(([request]) => String(request).endsWith("/messages"))).toHaveLength(0);
  expect(recordLinqDeliveryOutcome).not.toHaveBeenCalled();
  const pending = await readAssistantOutboxIntent(fixture.vaultRoot, fixture.intent.intentId);
  expect(pending?.deliveryConfirmationPending).toBe(false);
  expect(pending?.status).toBe("retryable");
  if (!pending?.nextAttemptAt) throw new Error("Expected a scheduled pre-provider retry");
  vi.setSystemTime(new Date(pending.nextAttemptAt));
  expect((await drainHostedPreparedAssistantDeliveries(input))[0]?.deliveryStatus).toBe("sent");
  expect(assertLinqRecentInboundEngagement).toHaveBeenCalledTimes(2);
  expect(providerFetch.mock.calls.filter(([request]) => String(request).endsWith("/messages"))).toHaveLength(1);
  expect(recordLinqDeliveryOutcome).toHaveBeenCalledOnce();
});

it("checks exact Web ownership before a direct iMessage turn can commit", async () => {
  const alreadyAnswered = Object.assign(
    new Error("Web already answered the exact inbound"),
    {
      code: "HOSTED_LINQ_INSTANT_FIRST_TURN_ALREADY_ANSWERED",
      retryable: false as const,
    },
  );
  const assertLinqRecentInboundEngagement = vi.fn(async () => {
    throw alreadyAnswered;
  });
  const directContext = {
    directRecipientPhoneNumber: "+15555550123",
    fromPhoneNumber: null,
    replyToMessageId: "linq_message_first_turn",
    routeAuthority: null,
    service: "iMessage",
    target: "linq_chat_first_turn",
    threadIsDirect: true,
  };

  await expect(assertHostedAssistantLinqTurnCommitAuthority({
    effectsPort: createHostedRuntimeEffectsPortStub({
      assertLinqRecentInboundEngagement,
    }),
    linqDeliveryContexts: [
      directContext,
      directContext,
      { ...directContext, service: "SMS" },
      { ...directContext, threadIsDirect: false },
    ],
    signal: null,
  })).rejects.toMatchObject({
    code: "HOSTED_LINQ_INSTANT_FIRST_TURN_ALREADY_ANSWERED",
    retryable: false,
  });
  expect(assertLinqRecentInboundEngagement).toHaveBeenCalledOnce();
  expect(assertLinqRecentInboundEngagement).toHaveBeenCalledWith(
    expect.objectContaining({
      authorityCheckOnly: true,
      idempotencyKey: null,
      replyToMessageId: "linq_message_first_turn",
      target: "linq_chat_first_turn",
      targetKind: "thread",
      turnCommitProbe: true,
    }),
    { signal: null },
  );
});

it("sends turnCommitProbe with answeredMailboxItemIds and runs distinct direct commit probes in parallel", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  let releaseBoth!: () => void;
  const bothEntered = new Promise<void>((resolve) => {
    releaseBoth = resolve;
  });
  const assertLinqRecentInboundEngagement = vi.fn(async (request) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (inFlight === 2) {
      releaseBoth();
    }
    await bothEntered;
    inFlight -= 1;
    return {
      providerDispatchClaimed: false,
      resolvedRoute: buildHostedRuntimeResolvedLinqRoute(request, {
        directRecipientPhoneNumber: "+15555550123",
        threadIsDirect: true,
      }),
    };
  });

  await assertHostedAssistantLinqTurnCommitAuthority({
    effectsPort: createHostedRuntimeEffectsPortStub({
      assertLinqRecentInboundEngagement,
    }),
    linqDeliveryContexts: [
      {
        directRecipientPhoneNumber: "+15555550123",
        fromPhoneNumber: null,
        mailboxItemId: "mailbox_commit_a",
        replyToMessageId: "linq_msg_a",
        routeAuthority: null,
        service: "iMessage",
        target: "linq_chat_a",
        threadIsDirect: true,
      },
      {
        directRecipientPhoneNumber: "+15555550124",
        fromPhoneNumber: null,
        mailboxItemId: "mailbox_commit_b",
        replyToMessageId: "linq_msg_b",
        routeAuthority: null,
        service: "iMessage",
        target: "linq_chat_b",
        threadIsDirect: true,
      },
    ],
    signal: null,
  });

  expect(maxInFlight).toBe(2);
  expect(assertLinqRecentInboundEngagement).toHaveBeenCalledTimes(2);
  for (const [request] of assertLinqRecentInboundEngagement.mock.calls) {
    expect(request.turnCommitProbe).toBe(true);
    expect(request.authorityCheckOnly).toBe(true);
    expect(request.deliveryPurpose).toBeUndefined();
  }
  expect(assertLinqRecentInboundEngagement.mock.calls.map(([req]) => req.answeredMailboxItemIds)).toEqual([
    ["mailbox_commit_a"],
    ["mailbox_commit_b"],
  ]);
});

it("terminally supersedes a stale runtime reply after Web answered the exact first turn", async () => {
  const fixture = await createHostedLinqAttachmentFixture({
    imageCount: 0,
    key: "web-first-turn-already-answered",
    target: "linq_chat_web_first_turn_already_answered",
  });
  const alreadyAnswered = Object.assign(
    new Error("Web already answered the exact inbound"),
    {
      code: "HOSTED_LINQ_INSTANT_FIRST_TURN_ALREADY_ANSWERED",
      deliveryMayHaveSucceeded: false as const,
      retryable: false as const,
    },
  );
  const assertLinqRecentInboundEngagement = vi.fn(async () => {
    throw alreadyAnswered;
  });
  const providerFetch = vi.fn<typeof fetch>();
  const publicInternetFetch = vi.fn<typeof fetch>();

  const outcomes = await drainHostedPreparedAssistantDeliveries({
    ...buildHostedLinqDrainInput({
      fixture,
      providerFetch,
      publicInternetFetch,
    }),
    effectsPort: createHostedRuntimeEffectsPortStub({
      assertLinqRecentInboundEngagement,
    }),
  });

  expect(outcomes).toEqual([
    expect.objectContaining({
      deliveryErrorCode: "HOSTED_LINQ_INSTANT_FIRST_TURN_ALREADY_ANSWERED",
      deliveryStatus: "failed_ambiguous",
      effectId: fixture.intent.intentId,
      retryable: false,
    }),
  ]);
  expect(assertLinqRecentInboundEngagement).toHaveBeenCalledTimes(1);
  expect(providerFetch).not.toHaveBeenCalled();
  expect(publicInternetFetch).not.toHaveBeenCalled();
  await expect(readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  )).resolves.toMatchObject({
    deliveryConfirmationPending: false,
    lastError: {
      code: "HOSTED_LINQ_INSTANT_FIRST_TURN_ALREADY_ANSWERED",
    },
    nextAttemptAt: null,
    status: "abandoned",
  });
});

it("freezes an accepted reaction's exact-consume set across callback retry and replay", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-06T20:00:00.000Z"));
  const fixture = await createHostedLinqReactionFixture();
  const lateMailboxItemId = "mailbox_item_reaction_after_acceptance";
  const pendingMailboxItemIds = new Set([
    fixture.mailboxItemId,
    lateMailboxItemId,
  ]);
  const providerFetch = vi.fn<typeof fetch>(async (request) => {
    const url = String(request);
    if (!url.endsWith(`/messages/${fixture.messageId}/reactions`)) {
      throw new Error(`Unexpected Linq provider request: ${url}`);
    }
    return new Response(JSON.stringify({}), {
      headers: { "Content-Type": "application/json" },
    });
  });
  const assertRecentInboundEngagement = vi.fn(async (request) => ({
    ...(request.authorityCheckOnly === true
      ? {}
      : { providerDispatchClaimed: true }),
    resolvedRoute: buildHostedRuntimeResolvedLinqRoute(request, {
      directRecipientPhoneNumber: null,
      fromPhoneNumber: null,
    }),
  }));
  let confirmationAttempt = 0;
  const recordLinqDeliveryOutcome = vi.fn<
    NonNullable<ReturnType<typeof createHostedRuntimeEffectsPortStub>["recordLinqDeliveryOutcome"]>
  >(async (request) => {
    confirmationAttempt += 1;
    if (confirmationAttempt === 1) {
      throw new Error("Web confirmation unavailable");
    }
    for (const mailboxItemId of request.answeredMailboxItemIds ?? []) {
      pendingMailboxItemIds.delete(mailboxItemId);
    }
  });
  const effectsPort = createHostedRuntimeEffectsPortStub({
    assertLinqRecentInboundEngagement: assertRecentInboundEngagement,
    recordLinqDeliveryOutcome,
  });

  const firstOutcomes = await drainHostedPreparedAssistantDeliveries({
    assistantDeliveryEffects: [fixture.effect],
    effectsPort,
    forwardedEnv: { LINQ_API_TOKEN: "linq-token" },
    linqDeliveryContext: fixture.linqDeliveryContext,
    platformEnv: {},
    providerFetch,
    vaultRoot: fixture.vaultRoot,
    wake: fixture.wake,
  });

  expect(firstOutcomes).toEqual([
    expect.objectContaining({
      deliveryStatus: "retryable",
      effectId: fixture.intent.intentId,
      retryable: true,
    }),
  ]);
  expect(providerFetch).toHaveBeenCalledTimes(1);
  expect(assertRecentInboundEngagement).toHaveBeenCalledTimes(2);
  expect(recordLinqDeliveryOutcome).toHaveBeenCalledTimes(1);
  expect(recordLinqDeliveryOutcome).toHaveBeenCalledWith(
    expect.objectContaining({
      acceptedAt: expect.any(String),
      answeredMailboxItemIds: [fixture.mailboxItemId],
      intentId: fixture.intent.intentId,
    }),
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );

  const retained = await readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  );
  expect(retained).toMatchObject({
    answeredMailboxItemIds: [fixture.mailboxItemId],
    delivery: {
      channel: "linq",
      kind: "message-reaction",
      targetMessageId: fixture.messageId,
    },
    deliveryConfirmationPending: true,
    lastError: { code: "ASSISTANT_DELIVERY_CONFIRMATION_PENDING" },
    nextAttemptAt: expect.any(String),
    status: "retryable",
  });
  if (!retained?.nextAttemptAt) {
    throw new Error("Expected the retained reaction confirmation to schedule a retry.");
  }
  expect(await resolveHostedAssistantOutboxNextWakeAt({
    now: new Date(),
    vaultRoot: fixture.vaultRoot,
  })).toBe(retained.nextAttemptAt);

  const widenedReplay = await deliverAssistantOutboxReaction({
    actorId: fixture.intent.actorId,
    answeredMailboxItemIds: [fixture.mailboxItemId, lateMailboxItemId],
    bindingDelivery: fixture.intent.bindingDelivery,
    channel: "linq",
    dedupeToken: "reaction-confirmation",
    dispatchMode: "queue-only",
    identityId: fixture.intent.identityId,
    reaction: "heart",
    sessionId: fixture.intent.sessionId,
    targetMessageId: fixture.messageId,
    threadId: fixture.intent.threadId,
    threadIsDirect: fixture.intent.threadIsDirect,
    turnId: fixture.intent.turnId,
    vault: fixture.vaultRoot,
  });

  expect(widenedReplay.kind).toBe("failed");
  expect(widenedReplay.deliveryError).toMatchObject({
    code: "ASSISTANT_OUTBOX_ANSWERED_ITEMS_UNCOVERED",
    diagnosticContext: { retryable: true },
  });
  expect(widenedReplay.intent).toMatchObject({
    answeredMailboxItemIds: [fixture.mailboxItemId],
    deliveryConfirmationPending: true,
    status: "retryable",
  });
  await expect(readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  )).resolves.toMatchObject({
    answeredMailboxItemIds: [fixture.mailboxItemId],
    deliveryConfirmationPending: true,
  });
  expect(providerFetch).toHaveBeenCalledTimes(1);
  expect(assertRecentInboundEngagement).toHaveBeenCalledTimes(2);

  vi.setSystemTime(new Date(retained.nextAttemptAt));
  const retryEffects = await collectHostedAssistantDeliverySideEffects({
    includeBackgroundDueIntents: true,
    vaultRoot: fixture.vaultRoot,
  });
  expect(retryEffects.map((effect) => effect.effectId)).toEqual([
    fixture.intent.intentId,
  ]);

  const retryOutcomes = await drainHostedPreparedAssistantDeliveries({
    assistantDeliveryEffects: retryEffects,
    effectsPort,
    forwardedEnv: { LINQ_API_TOKEN: "linq-token" },
    linqDeliveryContext: fixture.linqDeliveryContext,
    platformEnv: {},
    providerFetch,
    vaultRoot: fixture.vaultRoot,
    wake: fixture.wake,
  });

  expect(retryOutcomes).toEqual([
    expect.objectContaining({
      deliveryStatus: "sent",
      effectId: fixture.intent.intentId,
      retryable: false,
    }),
  ]);
  expect(providerFetch).toHaveBeenCalledTimes(1);
  expect(assertRecentInboundEngagement).toHaveBeenCalledTimes(2);
  expect(recordLinqDeliveryOutcome).toHaveBeenCalledTimes(2);
  expect([...pendingMailboxItemIds]).toEqual([lateMailboxItemId]);
  await expect(readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  )).resolves.toMatchObject({
    deliveryConfirmationPending: false,
    status: "sent",
  });

  const lateIntent = await createAssistantOutboxIntent({
    actorId: fixture.intent.actorId,
    answeredMailboxItemIds: [lateMailboxItemId],
    bindingDelivery: fixture.intent.bindingDelivery,
    channel: "linq",
    dedupeToken: "reaction-after-acceptance",
    identityId: fixture.intent.identityId,
    message: "",
    operation: { kind: "message-reaction", reaction: "laugh" },
    replyToMessageId: fixture.messageId,
    sessionId: fixture.intent.sessionId,
    threadId: fixture.intent.threadId,
    threadIsDirect: fixture.intent.threadIsDirect,
    turnId: "turn_reaction_after_acceptance",
    vault: fixture.vaultRoot,
  });
  const lateEffect = buildHostedAssistantDeliveryEffect({
    dedupeKey: lateIntent.dedupeKey,
    deliveryPhase: "background_retry",
    effectId: lateIntent.intentId,
    payload: {
      actorId: lateIntent.actorId,
      answeredMailboxItemIds: lateIntent.answeredMailboxItemIds,
      bindingDeliveryKind: "thread",
      bindingDeliveryTarget: fixture.linqDeliveryContext.target,
      channel: "linq",
      deliverySourceKey: null,
      explicitTarget: null,
      idempotencyKey:
        lateIntent.deliveryIdempotencyKey
          ?? `assistant-outbox:${lateIntent.intentId}`,
      identityId: lateIntent.identityId,
      media: [],
      message: "",
      replyToMessageId: fixture.messageId,
      sessionId: lateIntent.sessionId,
      subject: null,
      threadId: lateIntent.threadId,
      threadIsDirect: true,
      transportIdempotent: lateIntent.deliveryTransportIdempotent,
      turnId: lateIntent.turnId,
    },
  });

  const lateOutcomes = await drainHostedPreparedAssistantDeliveries({
    assistantDeliveryEffects: [lateEffect],
    effectsPort,
    forwardedEnv: { LINQ_API_TOKEN: "linq-token" },
    linqDeliveryContext: fixture.linqDeliveryContext,
    platformEnv: {},
    providerFetch,
    vaultRoot: fixture.vaultRoot,
    wake: fixture.wake,
  });

  expect(lateOutcomes).toEqual([
    expect.objectContaining({
      deliveryStatus: "sent",
      effectId: lateIntent.intentId,
      retryable: false,
    }),
  ]);
  expect(providerFetch).toHaveBeenCalledTimes(2);
  expect(assertRecentInboundEngagement).toHaveBeenCalledTimes(4);
  expect(recordLinqDeliveryOutcome).toHaveBeenCalledTimes(3);
  expect([...pendingMailboxItemIds]).toEqual([]);
});

it.each([
  {
    homeRoute: null,
    key: "provider-skipped",
    label: "existing-thread private image",
    target: "linq_chat_hosted_provider_skipped",
  },
  {
    homeRoute: {
      directRecipientPhoneNumber: "+15550001",
      fromPhoneNumber: "+15550000",
    },
    key: "redacted-direct-provider-skipped",
    label: "redacted direct-materialization private image",
    target: "h1_222222222222222222222222",
  },
] as const)("defers a real hosted Linq $label before provider entry and later sends the same outbox intent", async ({
  homeRoute,
  key,
  target,
}) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-06T20:00:00.000Z"));
  const fixture = await createHostedLinqAttachmentFixture({
    ...(homeRoute ? { homeRoute } : {}),
    key,
    target,
  });
  const providerMessageId = `linq_${key}_sent`;
  const providerFetch = vi.fn<typeof fetch>(async (request) => {
    const url = String(request);
    if (url.endsWith("/attachments")) {
      return new Response(JSON.stringify({
        attachment_id: `attachment_${key}`,
        expires_at: "2026-08-06T21:00:00.000Z",
        http_method: "PUT",
        required_headers: {
          "content-type": "image/png",
        },
        upload_url: `https://uploads.example.test/private/${key}`,
      }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    if (homeRoute && url.endsWith("/chats")) {
      return new Response(JSON.stringify({
        chat: {
          id: `materialized_${key}`,
          message: { id: providerMessageId },
        },
      }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    if (!homeRoute && url.endsWith(`/chats/${fixture.target}/messages`)) {
      return new Response(JSON.stringify({
        message: { id: providerMessageId },
      }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected Linq provider request: ${url}`);
  });
  const publicInternetFetch = vi.fn<typeof fetch>(async () =>
    new Response(null, { status: 204 }));
  const drainInput = buildHostedLinqDrainInput({
    fixture,
    providerFetch,
    publicInternetFetch,
  });
  const reservationCalls = () => providerFetch.mock.calls.filter(([request]) =>
    String(request).endsWith("/attachments")
  );
  const messageCalls = () => providerFetch.mock.calls.filter(([request]) =>
    String(request).endsWith(
      homeRoute ? "/chats" : `/chats/${fixture.target}/messages`,
    )
  );
  expect(fixture.intent.deliveryTransportIdempotent).toBe(true);
  const firstPreparation = await prepareHostedAssistantDeliveryEffectsForDispatch({
    assistantDeliveryEffects: [fixture.effect],
    linqDeliveryContext: fixture.linqDeliveryContext,
    now: () => "2026-08-06T20:00:00.000Z",
    vaultRoot: fixture.vaultRoot,
  });
  expect(firstPreparation.preparedDispatches).toHaveLength(1);
  const onBackgroundDeliveryYield = vi.fn();
  let yieldChecks = 0;

  const deferredOutcomes = await drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    allowPreparedSending: true,
    onBackgroundDeliveryYield,
    preparedDispatches: firstPreparation.preparedDispatches,
    shouldYieldBackgroundDelivery: () => {
      yieldChecks += 1;
      return yieldChecks === 3;
    },
  });

  expect(deferredOutcomes).toEqual([]);
  expect(onBackgroundDeliveryYield).toHaveBeenCalledWith({
    yieldedEffectCount: 1,
  });
  expect(reservationCalls()).toHaveLength(0);
  expect(messageCalls()).toHaveLength(0);
  expect(publicInternetFetch).not.toHaveBeenCalled();
  await expect(readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  )).resolves.toMatchObject({
    intentId: fixture.intent.intentId,
    lastError: null,
    preparedDispatchToken: null,
    status: "pending",
  });
  await expect(listAssistantOutboxIntents(fixture.vaultRoot)).resolves.toEqual([
    expect.objectContaining({ intentId: fixture.intent.intentId }),
  ]);

  vi.setSystemTime(new Date("2026-08-06T20:00:31.000Z"));
  const secondPreparation = await prepareHostedAssistantDeliveryEffectsForDispatch({
    assistantDeliveryEffects: [fixture.effect],
    linqDeliveryContext: fixture.linqDeliveryContext,
    now: () => "2026-08-06T20:00:31.000Z",
    vaultRoot: fixture.vaultRoot,
  });
  expect(secondPreparation.preparedDispatches).toHaveLength(1);
  const sentOutcomes = await drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    allowPreparedSending: true,
    preparedDispatches: secondPreparation.preparedDispatches,
    shouldYieldBackgroundDelivery: () => false,
  });

  expect(sentOutcomes).toEqual([
    expect.objectContaining({
      deliveryStatus: "sent",
      effectId: fixture.intent.intentId,
      providerMessageId,
      retryable: false,
    }),
  ]);
  expect(reservationCalls()).toHaveLength(1);
  expect(messageCalls()).toHaveLength(1);
  expect(publicInternetFetch).toHaveBeenCalledTimes(1);
  await expect(listAssistantOutboxIntents(fixture.vaultRoot)).resolves.toEqual([
    expect.objectContaining({
      intentId: fixture.intent.intentId,
      status: "sent",
    }),
  ]);
});

it("retries an identity-less hosted Linq text acknowledgement with the same body and provider key", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-06T20:00:00.000Z"));
  const fixture = await createHostedLinqAttachmentFixture({
    imageCount: 0,
    key: "identity-less-text-retry",
    target: "linq_chat_hosted_identity_less_text_retry",
  });
  const requestBodies: string[] = [];
  let messageAttempt = 0;
  const providerMessageId = "linq_identity_less_text_retry_sent";
  const providerFetch = vi.fn<typeof fetch>(async (request, init) => {
    const url = String(request);
    if (!url.endsWith(`/chats/${fixture.target}/messages`)) {
      throw new Error(`Unexpected Linq provider request: ${url}`);
    }
    requestBodies.push(await readFetchRequestBody(request, init));
    messageAttempt += 1;
    return new Response(JSON.stringify({
      message: messageAttempt === 1 ? {} : { id: providerMessageId },
    }), {
      headers: { "Content-Type": "application/json" },
    });
  });
  const publicInternetFetch = vi.fn<typeof fetch>();
  const drainInput = buildHostedLinqDrainInput({
    fixture,
    providerFetch,
    publicInternetFetch,
  });

  const firstOutcomes = await drainHostedPreparedAssistantDeliveries(drainInput);

  expect(firstOutcomes).toEqual([
    expect.objectContaining({
      deliveryStatus: "retryable",
      effectId: fixture.intent.intentId,
      retryable: true,
    }),
  ]);
  expect(providerFetch).toHaveBeenCalledTimes(1);
  expect(publicInternetFetch).not.toHaveBeenCalled();
  const retained = await readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  );
  expect(retained).toMatchObject({
    deliveryConfirmationPending: true,
    lastError: { code: "ASSISTANT_DELIVERY_CONFIRMATION_PENDING" },
    nextAttemptAt: expect.any(String),
    status: "retryable",
  });
  if (!retained?.nextAttemptAt) {
    throw new Error("Expected the identity-less text delivery to schedule a retry.");
  }

  vi.setSystemTime(new Date(retained.nextAttemptAt));
  const retryEffects = await collectHostedAssistantDeliverySideEffects({
    includeBackgroundDueIntents: true,
    vaultRoot: fixture.vaultRoot,
  });
  expect(retryEffects.map((effect) => effect.effectId)).toEqual([
    fixture.intent.intentId,
  ]);

  const retryOutcomes = await drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    assistantDeliveryEffects: retryEffects,
  });

  expect(retryOutcomes).toEqual([
    expect.objectContaining({
      deliveryStatus: "sent",
      effectId: fixture.intent.intentId,
      providerMessageId,
      retryable: false,
    }),
  ]);
  expect(requestBodies).toHaveLength(2);
  const firstRequestBody = requestBodies[0];
  const retryRequestBody = requestBodies[1];
  if (!firstRequestBody || !retryRequestBody) {
    throw new Error("Expected both hosted Linq text request bodies.");
  }
  expect(retryRequestBody).toBe(firstRequestBody);
  const parsedRequestBody = JSON.parse(firstRequestBody) as {
    message?: { idempotency_key?: string };
  };
  expect(parsedRequestBody.message?.idempotency_key).toBe(
    fixture.intent.deliveryIdempotencyKey
      ?? `assistant-outbox:${fixture.intent.intentId}`,
  );
  expect(publicInternetFetch).not.toHaveBeenCalled();
  await expect(readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  )).resolves.toMatchObject({
    deliveryConfirmationPending: false,
    status: "sent",
  });
});

it("retries an identity-less hosted Linq link-only acknowledgement before acceptance and mailbox consumption", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-06T20:00:00.000Z"));
  const mailboxItemId = "mailbox_item_identity_less_link_retry";
  const linkUrl = "https://pay.example.test/checkout/session_123";
  const fixture = await createHostedLinqAttachmentFixture({
    answeredMailboxItemIds: [mailboxItemId],
    imageCount: 0,
    key: "identity-less-link-retry",
    message: linkUrl,
    target: "linq_chat_hosted_identity_less_link_retry",
  });
  const pendingMailboxItemIds = new Set([mailboxItemId]);
  const requestBodies: string[] = [];
  let messageAttempt = 0;
  const providerMessageId = "linq_identity_less_link_retry_sent";
  const providerFetch = vi.fn<typeof fetch>(async (request, init) => {
    const url = String(request);
    if (!url.endsWith(`/chats/${fixture.target}/messages`)) {
      throw new Error(`Unexpected Linq provider request: ${url}`);
    }
    requestBodies.push(await readFetchRequestBody(request, init));
    messageAttempt += 1;
    return new Response(JSON.stringify({
      message: messageAttempt === 1 ? {} : { id: providerMessageId },
    }), {
      headers: { "Content-Type": "application/json" },
    });
  });
  const publicInternetFetch = vi.fn<typeof fetch>();
  const recordLinqDeliveryOutcome = vi.fn<
    NonNullable<ReturnType<typeof createHostedRuntimeEffectsPortStub>["recordLinqDeliveryOutcome"]>
  >(async (request) => {
    for (const answeredMailboxItemId of request.answeredMailboxItemIds ?? []) {
      pendingMailboxItemIds.delete(answeredMailboxItemId);
    }
  });
  const drainInput = {
    ...buildHostedLinqDrainInput({
      fixture,
      providerFetch,
      publicInternetFetch,
    }),
    effectsPort: createHostedRuntimeEffectsPortStub({
      recordLinqDeliveryOutcome,
    }),
  };

  const firstOutcomes = await drainHostedPreparedAssistantDeliveries(drainInput);

  expect(firstOutcomes).toEqual([
    expect.objectContaining({
      deliveryStatus: "retryable",
      effectId: fixture.intent.intentId,
      retryable: true,
    }),
  ]);
  expect(providerFetch).toHaveBeenCalledTimes(1);
  expect(recordLinqDeliveryOutcome).not.toHaveBeenCalled();
  expect([...pendingMailboxItemIds]).toEqual([mailboxItemId]);
  expect(publicInternetFetch).not.toHaveBeenCalled();
  const retained = await readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  );
  expect(retained).toMatchObject({
    answeredMailboxItemIds: [mailboxItemId],
    deliveryConfirmationPending: true,
    lastError: { code: "ASSISTANT_DELIVERY_CONFIRMATION_PENDING" },
    nextAttemptAt: expect.any(String),
    status: "retryable",
  });
  if (!retained?.nextAttemptAt) {
    throw new Error("Expected the identity-less link delivery to schedule a retry.");
  }

  vi.setSystemTime(new Date(retained.nextAttemptAt));
  const retryEffects = await collectHostedAssistantDeliverySideEffects({
    includeBackgroundDueIntents: true,
    vaultRoot: fixture.vaultRoot,
  });
  expect(retryEffects.map((effect) => effect.effectId)).toEqual([
    fixture.intent.intentId,
  ]);

  const retryOutcomes = await drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    assistantDeliveryEffects: retryEffects,
  });

  expect(retryOutcomes).toEqual([
    expect.objectContaining({
      deliveryStatus: "sent",
      effectId: fixture.intent.intentId,
      providerMessageId,
      retryable: false,
    }),
  ]);
  expect(requestBodies).toHaveLength(2);
  const firstRequestBody = requestBodies[0];
  const retryRequestBody = requestBodies[1];
  if (!firstRequestBody || !retryRequestBody) {
    throw new Error("Expected both hosted Linq link request bodies.");
  }
  expect(retryRequestBody).toBe(firstRequestBody);
  expect(JSON.parse(firstRequestBody)).toEqual({
    message: {
      idempotency_key:
        fixture.intent.deliveryIdempotencyKey
        ?? `assistant-outbox:${fixture.intent.intentId}`,
      parts: [{ type: "link", value: linkUrl }],
    },
  });
  expect(recordLinqDeliveryOutcome).toHaveBeenCalledOnce();
  expect(recordLinqDeliveryOutcome).toHaveBeenCalledWith(
    expect.objectContaining({
      acceptedAt: expect.any(String),
      answeredMailboxItemIds: [mailboxItemId],
      intentId: fixture.intent.intentId,
      providerMessageId,
    }),
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect([...pendingMailboxItemIds]).toEqual([]);
  expect(publicInternetFetch).not.toHaveBeenCalled();
  await expect(readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  )).resolves.toMatchObject({
    deliveryConfirmationPending: false,
    status: "sent",
  });
});

it("terminalizes an identity-less hosted Linq auto-reply as ambiguous when the channel is disabled before retry", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-06T20:00:00.000Z"));
  const mailboxItemId = "mailbox_item_identity_less_disabled_auto_reply";
  const linkUrl = "https://pay.example.test/checkout/disabled-auto-reply";
  const fixture = await createHostedLinqAttachmentFixture({
    answeredMailboxItemIds: [mailboxItemId],
    autoReply: true,
    imageCount: 0,
    key: "identity-less-disabled-auto-reply",
    message: linkUrl,
    target: "linq_chat_identity_less_disabled_auto_reply",
  });
  await saveAssistantAutomationState(fixture.vaultRoot, {
    autoReply: [{
      channel: "linq",
      eligibleAfter: null,
      enabledAt: "2026-08-06T19:59:00.000Z",
    }],
    updatedAt: "2026-08-06T19:59:00.000Z",
    version: 1,
  });
  const pendingMailboxItemIds = new Set([mailboxItemId]);
  const providerFetch = vi.fn<typeof fetch>(async (request) => {
    const url = String(request);
    if (!url.endsWith(`/chats/${fixture.target}/messages`)) {
      throw new Error(`Unexpected Linq provider request: ${url}`);
    }
    return new Response(JSON.stringify({ message: {} }), {
      headers: { "Content-Type": "application/json" },
    });
  });
  const publicInternetFetch = vi.fn<typeof fetch>();
  const recordLinqDeliveryOutcome = vi.fn<
    NonNullable<ReturnType<typeof createHostedRuntimeEffectsPortStub>["recordLinqDeliveryOutcome"]>
  >(async (request) => {
    for (const answeredMailboxItemId of request.answeredMailboxItemIds ?? []) {
      pendingMailboxItemIds.delete(answeredMailboxItemId);
    }
  });
  const drainInput = {
    ...buildHostedLinqDrainInput({
      fixture,
      providerFetch,
      publicInternetFetch,
    }),
    effectsPort: createHostedRuntimeEffectsPortStub({
      recordLinqDeliveryOutcome,
    }),
  };

  const firstOutcomes = await drainHostedPreparedAssistantDeliveries(drainInput);
  expect(firstOutcomes).toEqual([
    expect.objectContaining({
      deliveryStatus: "retryable",
      effectId: fixture.intent.intentId,
      retryable: true,
    }),
  ]);
  const retained = await readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  );
  expect(retained).toMatchObject({
    deliveryConfirmationPending: true,
    lastError: { code: "ASSISTANT_DELIVERY_CONFIRMATION_PENDING" },
    nextAttemptAt: expect.any(String),
    status: "retryable",
  });
  if (!retained?.nextAttemptAt) {
    throw new Error("Expected the identity-less auto-reply to schedule confirmation retry.");
  }

  await saveAssistantAutomationState(fixture.vaultRoot, {
    autoReply: [],
    updatedAt: "2026-08-06T20:00:01.000Z",
    version: 1,
  });
  vi.setSystemTime(new Date(retained.nextAttemptAt));
  const retryEffects = await collectHostedAssistantDeliverySideEffects({
    includeBackgroundDueIntents: true,
    vaultRoot: fixture.vaultRoot,
  });
  expect(retryEffects.map((effect) => effect.effectId)).toEqual([
    fixture.intent.intentId,
  ]);

  const disabledOutcomes = await drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    assistantDeliveryEffects: retryEffects,
  });

  expect(disabledOutcomes).toEqual([
    expect.objectContaining({
      deliveryErrorCode: "ASSISTANT_DELIVERY_AMBIGUOUS",
      deliveryStatus: "failed_ambiguous",
      effectId: fixture.intent.intentId,
      retryable: false,
    }),
  ]);
  expect(providerFetch).toHaveBeenCalledOnce();
  expect(publicInternetFetch).not.toHaveBeenCalled();
  expect(recordLinqDeliveryOutcome).not.toHaveBeenCalled();
  expect([...pendingMailboxItemIds]).toEqual([mailboxItemId]);
  await expect(readExistingHostedPendingAssistantInputIds({
    vaultRoot: fixture.vaultRoot,
  })).resolves.toEqual([]);
  await expect(readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  )).resolves.toMatchObject({
    answeredMailboxItemIds: [mailboxItemId],
    deliveryConfirmationPending: false,
    lastError: { code: "ASSISTANT_DELIVERY_AMBIGUOUS" },
    nextAttemptAt: null,
    status: "abandoned",
  });
});

it("terminalizes exhausted identity-less hosted Linq link acknowledgements as ambiguous without consuming or recovering", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-06T20:00:00.000Z"));
  const mailboxItemId = "mailbox_item_identity_less_link_exhausted";
  const linkUrl = "https://pay.example.test/checkout/session_exhausted";
  const fixture = await createHostedLinqAttachmentFixture({
    answeredMailboxItemIds: [mailboxItemId],
    imageCount: 0,
    key: "identity-less-link-exhausted",
    message: linkUrl,
    target: "linq_chat_hosted_identity_less_link_exhausted",
  });
  const pendingMailboxItemIds = new Set([mailboxItemId]);
  const requestBodies: string[] = [];
  const providerFetch = vi.fn<typeof fetch>(async (request, init) => {
    const url = String(request);
    if (!url.endsWith(`/chats/${fixture.target}/messages`)) {
      throw new Error(`Unexpected Linq provider request: ${url}`);
    }
    requestBodies.push(await readFetchRequestBody(request, init));
    return new Response(JSON.stringify({ message: {} }), {
      headers: { "Content-Type": "application/json" },
    });
  });
  const publicInternetFetch = vi.fn<typeof fetch>();
  const recordLinqDeliveryOutcome = vi.fn<
    NonNullable<ReturnType<typeof createHostedRuntimeEffectsPortStub>["recordLinqDeliveryOutcome"]>
  >(async (request) => {
    for (const answeredMailboxItemId of request.answeredMailboxItemIds ?? []) {
      pendingMailboxItemIds.delete(answeredMailboxItemId);
    }
  });
  const drainInput = {
    ...buildHostedLinqDrainInput({
      fixture,
      providerFetch,
      publicInternetFetch,
    }),
    effectsPort: createHostedRuntimeEffectsPortStub({
      recordLinqDeliveryOutcome,
    }),
  };

  const firstOutcomes = await drainHostedPreparedAssistantDeliveries(drainInput);
  expect(firstOutcomes).toEqual([
    expect.objectContaining({
      deliveryStatus: "retryable",
      effectId: fixture.intent.intentId,
      retryable: true,
    }),
  ]);
  const firstRetained = await readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  );
  if (!firstRetained?.nextAttemptAt) {
    throw new Error("Expected the first identity-less acknowledgement to schedule a retry.");
  }

  vi.setSystemTime(new Date(firstRetained.nextAttemptAt));
  const retryEffects = await collectHostedAssistantDeliverySideEffects({
    includeBackgroundDueIntents: true,
    vaultRoot: fixture.vaultRoot,
  });
  const retryOutcomes = await drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    assistantDeliveryEffects: retryEffects,
  });
  expect(retryOutcomes).toEqual([
    expect.objectContaining({
      deliveryStatus: "retryable",
      effectId: fixture.intent.intentId,
      retryable: true,
    }),
  ]);
  expect(requestBodies).toHaveLength(2);
  const firstRequestBody = requestBodies[0];
  const retryRequestBody = requestBodies[1];
  if (!firstRequestBody || !retryRequestBody) {
    throw new Error("Expected both hosted Linq exhaustion request bodies.");
  }
  expect(retryRequestBody).toBe(firstRequestBody);
  expect(JSON.parse(firstRequestBody)).toEqual({
    message: {
      idempotency_key:
        fixture.intent.deliveryIdempotencyKey
        ?? `assistant-outbox:${fixture.intent.intentId}`,
      parts: [{ type: "link", value: linkUrl }],
    },
  });

  const finalRetry = await readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  );
  if (!finalRetry?.nextAttemptAt) {
    throw new Error("Expected the repeated identity-less acknowledgement to schedule a retry.");
  }
  const finalRetryAt = finalRetry.nextAttemptAt;
  await saveAssistantOutboxIntent(fixture.vaultRoot, {
    ...finalRetry,
    attemptCount: Number.MAX_SAFE_INTEGER,
  });

  vi.setSystemTime(new Date(finalRetryAt));
  const exhaustionEffects = await collectHostedAssistantDeliverySideEffects({
    includeBackgroundDueIntents: true,
    vaultRoot: fixture.vaultRoot,
  });
  expect(exhaustionEffects.map((effect) => effect.effectId)).toEqual([
    fixture.intent.intentId,
  ]);
  const preparation = await prepareHostedAssistantDeliveryEffectsForDispatch({
    assistantDeliveryEffects: exhaustionEffects,
    linqDeliveryContext: fixture.linqDeliveryContext,
    now: () => finalRetryAt,
    vaultRoot: fixture.vaultRoot,
  });
  expect(preparation.preparedDispatches).toEqual([]);

  const exhaustedOutcomes = await drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    allowPreparedSending: true,
    assistantDeliveryEffects: exhaustionEffects,
    preparedDispatches: preparation.preparedDispatches,
  });
  expect(exhaustedOutcomes).toEqual([
    expect.objectContaining({
      deliveryErrorCode: "ASSISTANT_DELIVERY_AMBIGUOUS",
      deliveryStatus: "failed_ambiguous",
      effectId: fixture.intent.intentId,
      retryable: false,
    }),
  ]);
  expect(requestBodies).toHaveLength(2);
  expect(recordLinqDeliveryOutcome).not.toHaveBeenCalled();
  expect([...pendingMailboxItemIds]).toEqual([mailboxItemId]);
  expect(publicInternetFetch).not.toHaveBeenCalled();
  await expect(readExistingHostedPendingAssistantInputIds({
    vaultRoot: fixture.vaultRoot,
  })).resolves.toEqual([]);
  await expect(readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  )).resolves.toMatchObject({
    answeredMailboxItemIds: [mailboxItemId],
    deliveryConfirmationPending: false,
    lastError: { code: "ASSISTANT_DELIVERY_AMBIGUOUS" },
    nextAttemptAt: null,
    preparedDispatchToken: null,
    status: "abandoned",
  });

  vi.setSystemTime(new Date("2026-08-07T20:00:00.000Z"));
  await expect(resolveHostedAssistantOutboxNextWakeAt({
    now: new Date(),
    vaultRoot: fixture.vaultRoot,
  })).resolves.toBeNull();
  const laterEffects = await collectHostedAssistantDeliverySideEffects({
    includeBackgroundDueIntents: true,
    vaultRoot: fixture.vaultRoot,
  });
  expect(laterEffects).toEqual([]);
  await expect(drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    assistantDeliveryEffects: laterEffects,
  })).resolves.toEqual([]);
  expect(requestBodies).toHaveLength(2);
  expect(recordLinqDeliveryOutcome).not.toHaveBeenCalled();
  expect([...pendingMailboxItemIds]).toEqual([mailboxItemId]);
  await expect(readExistingHostedPendingAssistantInputIds({
    vaultRoot: fixture.vaultRoot,
  })).resolves.toEqual([]);
});

it("terminalizes an identity-less hosted Linq direct app-card acknowledgement without consuming answered mailbox work", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-06T20:00:00.000Z"));
  const mailboxItemId = "mailbox_item_identity_less_direct_app_card";
  const fixture = await createHostedLinqAttachmentFixture({
    answeredMailboxItemIds: [mailboxItemId],
    card: HOSTED_DIRECT_APP_CARD,
    homeRoute: {
      directRecipientPhoneNumber: "+15550001",
      fromPhoneNumber: "+15550000",
    },
    imageCount: 0,
    key: "identity-less-direct-app-card",
    message: "Your daily nutrition.",
    target: "linq_chat_identity_less_direct_app_card",
  });
  const pendingMailboxItemIds = new Set([mailboxItemId]);
  const requestBodies: Array<{ body: string; method: string; url: string }> = [];
  const providerFetch = vi.fn<typeof fetch>(async (request, init) => {
    const url = String(request);
    requestBodies.push({
      body: await readFetchRequestBody(request, init),
      method: (
        request instanceof Request ? request.method : init?.method ?? "GET"
      ).toUpperCase(),
      url,
    });
    if (url.endsWith("/capability/check_imessage")) {
      return new Response(JSON.stringify({ available: true }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith(`/chats/${fixture.target}/messages`)) {
      return new Response(JSON.stringify({ message: {} }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected Linq provider request: ${url}`);
  });
  const publicInternetFetch = vi.fn<typeof fetch>();
  const recordLinqDeliveryOutcome = vi.fn<
    NonNullable<ReturnType<typeof createHostedRuntimeEffectsPortStub>["recordLinqDeliveryOutcome"]>
  >(async (request) => {
    for (const answeredMailboxItemId of request.answeredMailboxItemIds ?? []) {
      pendingMailboxItemIds.delete(answeredMailboxItemId);
    }
  });
  const drainInput = {
    ...buildHostedLinqDrainInput({
      fixture,
      providerFetch,
      publicInternetFetch,
    }),
    effectsPort: createHostedRuntimeEffectsPortStub({
      recordLinqDeliveryOutcome,
    }),
  };

  const outcomes = await drainHostedPreparedAssistantDeliveries(drainInput);

  expect(outcomes).toEqual([
    expect.objectContaining({
      deliveryErrorCode: "ASSISTANT_DELIVERY_AMBIGUOUS",
      deliveryStatus: "failed_ambiguous",
      effectId: fixture.intent.intentId,
      retryable: false,
    }),
  ]);
  expect(providerFetch).toHaveBeenCalledTimes(2);
  expect(requestBodies.map(({ url }) => url)).toEqual([
    expect.stringMatching(/\/capability\/check_imessage$/u),
    expect.stringMatching(new RegExp(`/chats/${fixture.target}/messages$`, "u")),
  ]);
  expect(JSON.parse(requestBodies[0]?.body ?? "null")).toEqual({
    address: "+15550001",
    from: "+15550000",
  });
  expect(JSON.parse(requestBodies[1]?.body ?? "null")).toMatchObject({
    message: {
      idempotency_key:
        fixture.intent.deliveryIdempotencyKey
        ?? `assistant-outbox:${fixture.intent.intentId}`,
      parts: [{ type: "imessage_app" }],
      preferred_service: "iMessage",
    },
  });
  expect(recordLinqDeliveryOutcome).not.toHaveBeenCalled();
  expect([...pendingMailboxItemIds]).toEqual([mailboxItemId]);
  expect(publicInternetFetch).not.toHaveBeenCalled();
  await expect(readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  )).resolves.toMatchObject({
    answeredMailboxItemIds: [mailboxItemId],
    deliveryConfirmationPending: false,
    lastError: { code: "ASSISTANT_DELIVERY_AMBIGUOUS" },
    nextAttemptAt: null,
    status: "abandoned",
  });

  vi.setSystemTime(new Date("2026-08-07T20:00:00.000Z"));
  await expect(resolveHostedAssistantOutboxNextWakeAt({
    now: new Date(),
    vaultRoot: fixture.vaultRoot,
  })).resolves.toBeNull();
  const laterEffects = await collectHostedAssistantDeliverySideEffects({
    includeBackgroundDueIntents: true,
    vaultRoot: fixture.vaultRoot,
  });
  expect(laterEffects).toEqual([]);
  await expect(drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    assistantDeliveryEffects: laterEffects,
  })).resolves.toEqual([]);
  const capabilityRequests = requestBodies.filter(({ url }) =>
    url.endsWith("/capability/check_imessage")
  );
  const messageRequests = requestBodies.filter(({ url }) =>
    url.endsWith(`/chats/${fixture.target}/messages`)
  );
  expect(capabilityRequests).toHaveLength(1);
  expect(capabilityRequests[0]?.method).toBe("POST");
  expect(messageRequests).toHaveLength(1);
  expect(messageRequests[0]?.method).toBe("POST");
  expect(JSON.parse(messageRequests[0]?.body ?? "null")).toMatchObject({
    message: {
      idempotency_key:
        fixture.intent.deliveryIdempotencyKey
        ?? `assistant-outbox:${fixture.intent.intentId}`,
      parts: [{ type: "imessage_app" }],
      preferred_service: "iMessage",
    },
  });
  expect(recordLinqDeliveryOutcome).not.toHaveBeenCalled();
  expect([...pendingMailboxItemIds]).toEqual([mailboxItemId]);
  expect(publicInternetFetch).not.toHaveBeenCalled();
});

it("terminalizes an identity-less hosted Linq private-image acknowledgement without a second reservation", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-06T20:00:00.000Z"));
  const fixture = await createHostedLinqAttachmentFixture({
    key: "identity-less-private-image",
    target: "linq_chat_hosted_identity_less_private_image",
  });
  let reservationCount = 0;
  let messageRequestCount = 0;
  const requestBodiesByIdempotencyKey = new Map<string, string>();
  const messageRequestBodies: string[] = [];
  const providerFetch = vi.fn<typeof fetch>(async (request, init) => {
    const url = String(request);
    if (url.endsWith("/attachments")) {
      reservationCount += 1;
      return new Response(JSON.stringify({
        attachment_id: `attachment_identity_less_private_${reservationCount}`,
        expires_at: "2026-08-06T21:00:00.000Z",
        http_method: "PUT",
        required_headers: {
          "content-type": "image/png",
        },
        upload_url:
          `https://uploads.example.test/private/identity-less-${reservationCount}`,
      }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith(`/chats/${fixture.target}/messages`)) {
      messageRequestCount += 1;
      const requestBody = await readFetchRequestBody(request, init);
      const parsedRequestBody = JSON.parse(requestBody) as {
        message?: {
          idempotency_key?: string;
          parts?: Array<{ attachment_id?: string }>;
        };
      };
      const idempotencyKey = parsedRequestBody.message?.idempotency_key;
      if (!idempotencyKey) {
        throw new Error("Expected the private-image provider idempotency key.");
      }
      const priorRequestBody = requestBodiesByIdempotencyKey.get(idempotencyKey);
      if (priorRequestBody && priorRequestBody !== requestBody) {
        return new Response(JSON.stringify({ error: "idempotency body conflict" }), {
          headers: { "Content-Type": "application/json" },
          status: 409,
        });
      }
      requestBodiesByIdempotencyKey.set(idempotencyKey, requestBody);
      messageRequestBodies.push(requestBody);
      return new Response(JSON.stringify({ message: {} }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected Linq provider request: ${url}`);
  });
  const publicInternetFetch = vi.fn<typeof fetch>(async () =>
    new Response(null, { status: 204 }));
  const drainInput = buildHostedLinqDrainInput({
    fixture,
    providerFetch,
    publicInternetFetch,
  });

  const firstOutcomes = await drainHostedPreparedAssistantDeliveries(drainInput);

  expect(firstOutcomes).toEqual([
    expect.objectContaining({
      deliveryErrorCode: "ASSISTANT_DELIVERY_AMBIGUOUS",
      deliveryStatus: "failed_ambiguous",
      effectId: fixture.intent.intentId,
      retryable: false,
    }),
  ]);
  expect(reservationCount).toBe(1);
  expect(publicInternetFetch).toHaveBeenCalledTimes(1);
  expect(messageRequestCount).toBe(1);
  expect(messageRequestBodies).toHaveLength(1);
  const firstMessageRequestBody = messageRequestBodies[0];
  if (!firstMessageRequestBody) {
    throw new Error("Expected the hosted Linq private-image message request.");
  }
  expect(JSON.parse(firstMessageRequestBody)).toMatchObject({
    message: {
      idempotency_key:
        fixture.intent.deliveryIdempotencyKey
          ?? `assistant-outbox:${fixture.intent.intentId}`,
      parts: expect.arrayContaining([
        expect.objectContaining({
          attachment_id: "attachment_identity_less_private_1",
        }),
      ]),
    },
  });
  await expect(readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  )).resolves.toMatchObject({
    deliveryConfirmationPending: false,
    lastError: { code: "ASSISTANT_DELIVERY_AMBIGUOUS" },
    nextAttemptAt: null,
    status: "abandoned",
  });

  vi.setSystemTime(new Date("2026-08-06T20:11:00.000Z"));
  const laterOutcomes = await drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    wake: buildHostedExecutionRuntimeTimerWake({
      eventId: "evt_hosted_identity_less_private_image_later",
      occurredAt: "2026-08-06T20:11:00.000Z",
      triggerKind: "runtime_timer",
      userId: "member_identity_less_private_image",
    }),
  });

  expect(laterOutcomes).toEqual([
    expect.objectContaining({
      deliveryErrorCode: "ASSISTANT_DELIVERY_AMBIGUOUS",
      deliveryStatus: "failed_ambiguous",
      effectId: fixture.intent.intentId,
      retryable: false,
    }),
  ]);
  expect(reservationCount).toBe(1);
  expect(publicInternetFetch).toHaveBeenCalledTimes(1);
  expect(messageRequestCount).toBe(1);
  expect(messageRequestBodies).toHaveLength(1);
});

it("terminalizes a two-image hosted Linq delivery when a later reservation yields after provider entry", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-06T20:00:00.000Z"));
  const fixture = await createHostedLinqAttachmentFixture({
    imageCount: 2,
    key: "cumulative-provider-entry",
    target: "linq_chat_hosted_cumulative_provider_entry",
  });
  let reservationIndex = 0;
  const providerFetch = vi.fn<typeof fetch>(async (request) => {
    const url = String(request);
    if (url.endsWith("/attachments")) {
      reservationIndex += 1;
      return new Response(JSON.stringify({
        attachment_id: `attachment_cumulative_provider_entry_${reservationIndex}`,
        expires_at: "2026-08-06T21:00:00.000Z",
        http_method: "PUT",
        required_headers: {
          "content-type": "image/png",
        },
        upload_url:
          `https://uploads.example.test/private/cumulative-provider-entry-${reservationIndex}`,
      }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected Linq provider request: ${url}`);
  });
  const publicInternetFetch = vi.fn<typeof fetch>(async () =>
    new Response(null, { status: 204 }));
  const drainInput = buildHostedLinqDrainInput({
    fixture,
    providerFetch,
    publicInternetFetch,
  });
  const preparation = await prepareHostedAssistantDeliveryEffectsForDispatch({
    assistantDeliveryEffects: [fixture.effect],
    linqDeliveryContext: fixture.linqDeliveryContext,
    now: () => "2026-08-06T20:00:00.000Z",
    vaultRoot: fixture.vaultRoot,
  });
  expect(preparation.preparedDispatches).toHaveLength(1);
  const onBackgroundDeliveryYield = vi.fn();
  let laterReservationYieldRequested = false;

  const outcomes = await drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    allowPreparedSending: true,
    onBackgroundDeliveryYield,
    preparedDispatches: preparation.preparedDispatches,
    shouldYieldBackgroundDelivery: () => {
      const reservationCallCount = providerFetch.mock.calls.filter(([request]) =>
        String(request).endsWith("/attachments")
      ).length;
      const shouldYield = !laterReservationYieldRequested
        && reservationCallCount === 1
        && publicInternetFetch.mock.calls.length === 1;
      laterReservationYieldRequested ||= shouldYield;
      return shouldYield;
    },
  });

  expect(outcomes).toEqual([
    expect.objectContaining({
      deliveryErrorCode: "ASSISTANT_DELIVERY_AMBIGUOUS",
      deliveryStatus: "failed_ambiguous",
      effectId: fixture.intent.intentId,
      retryable: false,
    }),
  ]);
  expect(laterReservationYieldRequested).toBe(true);
  expect(onBackgroundDeliveryYield).not.toHaveBeenCalled();
  expect(providerFetch.mock.calls.filter(([request]) =>
    String(request).endsWith("/attachments")
  )).toHaveLength(1);
  expect(providerFetch.mock.calls.filter(([request]) =>
    String(request).endsWith(`/chats/${fixture.target}/messages`)
  )).toHaveLength(0);
  expect(publicInternetFetch).toHaveBeenCalledTimes(1);
  await expect(readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  )).resolves.toMatchObject({
    intentId: fixture.intent.intentId,
    nextAttemptAt: null,
    status: "abandoned",
  });

  vi.setSystemTime(new Date("2026-08-06T20:11:00.000Z"));
  const laterOutcomes = await drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    shouldYieldBackgroundDelivery: () => false,
    wake: buildHostedExecutionRuntimeTimerWake({
      eventId: "evt_hosted_cumulative_provider_entry_later",
      occurredAt: "2026-08-06T20:11:00.000Z",
      triggerKind: "runtime_timer",
      userId: "member_hosted_cumulative_provider_entry",
    }),
  });

  expect(laterOutcomes).toEqual([
    expect.objectContaining({
      deliveryErrorCode: "ASSISTANT_DELIVERY_AMBIGUOUS",
      deliveryStatus: "failed_ambiguous",
      effectId: fixture.intent.intentId,
      retryable: false,
    }),
  ]);
  expect(providerFetch.mock.calls.filter(([request]) =>
    String(request).endsWith("/attachments")
  )).toHaveLength(1);
  expect(providerFetch.mock.calls.filter(([request]) =>
    String(request).endsWith(`/chats/${fixture.target}/messages`)
  )).toHaveLength(0);
  expect(publicInternetFetch).toHaveBeenCalledTimes(1);
  await expect(listAssistantOutboxIntents(fixture.vaultRoot)).resolves.toEqual([
    expect.objectContaining({
      intentId: fixture.intent.intentId,
      status: "abandoned",
    }),
  ]);
});

it.each([
  {
    homeRoute: null,
    key: "post-upload-vault_image",
    label: "private image",
    mediaKind: "vault_image",
    target: "linq_chat_hosted_post-upload-vault_image",
  },
  {
    homeRoute: null,
    key: "post-upload-vault_file",
    label: "private file",
    mediaKind: "vault_file",
    target: "linq_chat_hosted_post-upload-vault_file",
  },
  {
    homeRoute: {
      directRecipientPhoneNumber: "+15550001",
      fromPhoneNumber: "+15550000",
    },
    key: "redacted-direct-post-upload",
    label: "redacted direct-materialization private image",
    mediaKind: "vault_image",
    target: "h1_111111111111111111111111",
  },
] as const)("terminalizes a hosted Linq $label delivery when foreground input arrives after upload but before the message send", async ({
  homeRoute,
  key,
  mediaKind,
  target,
}) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-06T20:00:00.000Z"));
  const fixture = await createHostedLinqAttachmentFixture({
    ...(homeRoute ? { homeRoute } : {}),
    key,
    mediaKind,
    target,
  });
  const providerFetch = vi.fn<typeof fetch>(async (request) => {
    const url = String(request);
    if (url.endsWith("/attachments")) {
      return new Response(JSON.stringify({
        attachment_id: `attachment_${key}`,
        expires_at: "2026-08-06T21:00:00.000Z",
        http_method: "PUT",
        required_headers: {
          "content-type": mediaKind === "vault_file"
            ? "application/pdf"
            : "image/png",
        },
        upload_url: `https://uploads.example.test/private/${key}`,
      }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected Linq provider request: ${url}`);
  });
  const publicInternetFetch = vi.fn<typeof fetch>(async () =>
    new Response(null, { status: 204 }));
  const drainInput = buildHostedLinqDrainInput({
    fixture,
    providerFetch,
    publicInternetFetch,
  });
  const preparation = await prepareHostedAssistantDeliveryEffectsForDispatch({
    assistantDeliveryEffects: [fixture.effect],
    linqDeliveryContext: fixture.linqDeliveryContext,
    now: () => "2026-08-06T20:00:00.000Z",
    vaultRoot: fixture.vaultRoot,
  });
  expect(preparation.preparedDispatches).toHaveLength(
    mediaKind === "vault_image" ? 1 : 0,
  );
  if (homeRoute) {
    expect(fixture.intent).toMatchObject({
      actorId: homeRoute.directRecipientPhoneNumber,
      bindingDelivery: { kind: "thread", target },
      deliverySource: {
        fromPhoneNumber: homeRoute.fromPhoneNumber,
        kind: "linq",
      },
      explicitTarget: null,
    });
  }
  const onBackgroundDeliveryYield = vi.fn();
  let postUploadYieldRequested = false;

  const outcomes = await drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    allowPreparedSending: preparation.preparedDispatches.length > 0,
    onBackgroundDeliveryYield,
    preparedDispatches: preparation.preparedDispatches,
    shouldYieldBackgroundDelivery: () => {
      const reservationCallCount = providerFetch.mock.calls.filter(([request]) =>
        String(request).endsWith("/attachments")
      ).length;
      const shouldYield = !postUploadYieldRequested
        && reservationCallCount === 1
        && publicInternetFetch.mock.calls.length === 1;
      postUploadYieldRequested ||= shouldYield;
      return shouldYield;
    },
  });

  expect(outcomes).toEqual([
    expect.objectContaining({
      deliveryErrorCode: "ASSISTANT_DELIVERY_AMBIGUOUS",
      deliveryStatus: "failed_ambiguous",
      effectId: fixture.intent.intentId,
      retryable: false,
    }),
  ]);
  expect(postUploadYieldRequested).toBe(true);
  expect(onBackgroundDeliveryYield).not.toHaveBeenCalled();
  expect(providerFetch.mock.calls.filter(([request]) =>
    String(request).endsWith("/attachments")
  )).toHaveLength(1);
  expect(providerFetch.mock.calls.filter(([request]) =>
    String(request).endsWith(
      homeRoute ? "/chats" : `/chats/${fixture.target}/messages`,
    )
  )).toHaveLength(0);
  expect(publicInternetFetch).toHaveBeenCalledTimes(1);
  await expect(readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  )).resolves.toMatchObject({
    intentId: fixture.intent.intentId,
    lastError: { code: "ASSISTANT_DELIVERY_AMBIGUOUS" },
    nextAttemptAt: null,
    status: "abandoned",
  });

  vi.setSystemTime(new Date("2026-08-06T20:11:00.000Z"));
  const laterOutcomes = await drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    shouldYieldBackgroundDelivery: () => false,
    wake: buildHostedExecutionRuntimeTimerWake({
      eventId: `evt_hosted_${key}_later`,
      occurredAt: "2026-08-06T20:11:00.000Z",
      triggerKind: "runtime_timer",
      userId: `member_${key}`,
    }),
  });

  expect(laterOutcomes).toEqual([
    expect.objectContaining({
      deliveryErrorCode: "ASSISTANT_DELIVERY_AMBIGUOUS",
      deliveryStatus: "failed_ambiguous",
      effectId: fixture.intent.intentId,
      retryable: false,
    }),
  ]);
  expect(providerFetch.mock.calls.filter(([request]) =>
    String(request).endsWith("/attachments")
  )).toHaveLength(1);
  expect(providerFetch.mock.calls.filter(([request]) =>
    String(request).endsWith(
      homeRoute ? "/chats" : `/chats/${fixture.target}/messages`,
    )
  )).toHaveLength(0);
  expect(publicInternetFetch).toHaveBeenCalledTimes(1);
  await expect(listAssistantOutboxIntents(fixture.vaultRoot)).resolves.toEqual([
    expect.objectContaining({
      intentId: fixture.intent.intentId,
      status: "abandoned",
    }),
  ]);
  if (mediaKind === "vault_file") {
    expect(fixture.actionApprovalPort?.consume).toHaveBeenCalledTimes(1);
  }
});

it.each([
  {
    key: "missing-fields",
    label: "missing required fields",
    payload: {
      attachment_id: "attachment_missing_upload_url",
      expires_at: "2026-08-06T21:00:00.000Z",
      http_method: "PUT",
      required_headers: {
        "content-type": "image/png",
      },
    },
  },
  {
    key: "unsupported-method",
    label: "an unsupported upload method",
    payload: {
      attachment_id: "attachment_unsupported_method",
      expires_at: "2026-08-06T21:00:00.000Z",
      http_method: "POST",
      required_headers: {
        "content-type": "image/png",
      },
      upload_url: "https://uploads.example.test/private/unsupported-method",
    },
  },
  {
    key: "empty-headers",
    label: "empty required headers",
    payload: {
      attachment_id: "attachment_empty_headers",
      expires_at: "2026-08-06T21:00:00.000Z",
      http_method: "PUT",
      required_headers: {},
      upload_url: "https://uploads.example.test/private/empty-headers",
    },
  },
  {
    key: "malformed-json",
    label: "malformed JSON",
    payload: null,
    responseBody: '{"attachment_id":',
  },
])("terminalizes a real hosted Linq 2xx reservation with $label", async ({
  key,
  payload,
  responseBody,
}) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-06T20:00:00.000Z"));
  const fixture = await createHostedLinqAttachmentFixture({
    key,
    target: "linq_chat_hosted_unusable_reservation",
  });
  const providerFetch = vi.fn<typeof fetch>(async (request) => {
    const url = String(request);
    if (!url.endsWith("/attachments")) {
      throw new Error(`Unexpected Linq provider request: ${url}`);
    }
    return new Response(responseBody ?? JSON.stringify(payload), {
      headers: { "Content-Type": "application/json" },
    });
  });
  const publicInternetFetch = vi.fn<typeof fetch>(async () =>
    new Response(null, { status: 204 }));
  const onBackgroundDeliveryYield = vi.fn();
  const drainInput = buildHostedLinqDrainInput({
    fixture,
    providerFetch,
    publicInternetFetch,
  });

  const outcomes = await drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    onBackgroundDeliveryYield,
    shouldYieldBackgroundDelivery: () => false,
  });

  expect(outcomes).toEqual([
    expect.objectContaining({
      deliveryErrorCode: "ASSISTANT_DELIVERY_AMBIGUOUS",
      deliveryStatus: "failed_ambiguous",
      effectId: fixture.intent.intentId,
      retryable: false,
    }),
  ]);
  expect(providerFetch.mock.calls.filter(([request]) =>
    String(request).endsWith("/attachments")
  )).toHaveLength(1);
  expect(providerFetch.mock.calls.filter(([request]) =>
    String(request).endsWith(`/chats/${fixture.target}/messages`)
  )).toHaveLength(0);
  expect(publicInternetFetch).not.toHaveBeenCalled();
  expect(onBackgroundDeliveryYield).not.toHaveBeenCalled();
  await expect(readAssistantOutboxIntent(
    fixture.vaultRoot,
    fixture.intent.intentId,
  )).resolves.toMatchObject({
    intentId: fixture.intent.intentId,
    lastError: { code: "ASSISTANT_DELIVERY_AMBIGUOUS" },
    nextAttemptAt: null,
    preparedDispatchToken: null,
    status: "abandoned",
  });

  vi.setSystemTime(new Date("2026-08-06T20:01:00.000Z"));
  const laterOutcomes = await drainHostedPreparedAssistantDeliveries({
    ...drainInput,
    shouldYieldBackgroundDelivery: () => false,
    wake: buildHostedExecutionRuntimeTimerWake({
      eventId: `evt_hosted_unusable_reservation_later_${key}`,
      occurredAt: "2026-08-06T20:01:00.000Z",
      triggerKind: "runtime_timer",
      userId: "member_hosted_unusable_reservation",
    }),
  });

  expect(laterOutcomes).toEqual([
    expect.objectContaining({
      deliveryErrorCode: "ASSISTANT_DELIVERY_AMBIGUOUS",
      deliveryStatus: "failed_ambiguous",
      effectId: fixture.intent.intentId,
      retryable: false,
    }),
  ]);
  expect(providerFetch.mock.calls.filter(([request]) =>
    String(request).endsWith("/attachments")
  )).toHaveLength(1);
  expect(providerFetch.mock.calls.filter(([request]) =>
    String(request).endsWith(`/chats/${fixture.target}/messages`)
  )).toHaveLength(0);
  expect(publicInternetFetch).not.toHaveBeenCalled();
  expect(onBackgroundDeliveryYield).not.toHaveBeenCalled();
  await expect(listAssistantOutboxIntents(fixture.vaultRoot)).resolves.toEqual([
    expect.objectContaining({
      intentId: fixture.intent.intentId,
      status: "abandoned",
    }),
  ]);
});

it.each([
  { label: "successful notice", partial: true, noticeFails: false, foreground: true, direct: true, expectedNotices: 1 },
  { label: "failed notice", partial: true, noticeFails: true, foreground: true, direct: true, expectedNotices: 1 },
  { label: "normal delivery", partial: false, noticeFails: false, foreground: true, direct: true, expectedNotices: 0 },
  { label: "background retry", partial: true, noticeFails: false, foreground: false, direct: true, expectedNotices: 0 },
  { label: "group delivery", partial: true, noticeFails: false, foreground: true, direct: false, expectedNotices: 0 },
])("acknowledges a newly delayed Linq link once: $label", async (scenario) => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date("2026-08-06T20:00:00.000Z"));
  const fixture = await createHostedLinqAttachmentFixture({
    imageCount: 0,
    key: "link-delay-notice",
    answeredMailboxItemIds: ["mailbox_item_link_delay"],
    message: "Your calendar is ready https://calendar.example.test/view",
    target: "linq_chat_link_delay",
  });
  const intent = { ...fixture.intent, threadIsDirect: scenario.direct };
  await saveAssistantOutboxIntent(fixture.vaultRoot, intent);
  fixture.effect = {
    ...fixture.effect,
    deliveryPhase: scenario.foreground ? "foreground_current_turn" : "background_retry",
    payload: { ...fixture.effect.payload, threadIsDirect: scenario.direct },
  };
  fixture.linqDeliveryContext.threadIsDirect = scenario.direct;
  let linkFails = scenario.partial;
  const sends: Array<{ key: string; kind: "primary" | "link" | "notice" }> = [];
  const providerFetch = vi.fn<typeof fetch>(async (request, init) => {
    expect(String(request)).toContain(`/chats/${fixture.target}/messages`);
    const body = JSON.parse(await readFetchRequestBody(request, init));
    const part = body.message.parts[0];
    const kind = part.type === "link"
      ? "link"
      : part.value === "Your calendar is ready" ? "primary" : "notice";
    sends.push({ key: body.message.idempotency_key, kind });
    if (kind === "notice") {
      expect(part.value).toBe(buildHostedLinqLinkDelayNotice(intent.intentId));
      expect(await readAssistantOutboxIntent(fixture.vaultRoot, intent.intentId))
        .toMatchObject({ status: "retryable", nextAttemptAt: expect.any(String) });
    }
    if ((kind === "link" && linkFails) || (kind === "notice" && scenario.noticeFails)) {
      return new Response(JSON.stringify({ error: "Temporarily unavailable" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ message: { id: `linq_${kind}_accepted` } }), {
      headers: { "Content-Type": "application/json" },
    });
  });
  const recordLinqDeliveryOutcome = vi.fn<
    NonNullable<ReturnType<typeof createHostedRuntimeEffectsPortStub>["recordLinqDeliveryOutcome"]>
  >(async () => {});
  const drainInput = {
    ...buildHostedLinqDrainInput({
      fixture,
      providerFetch,
      publicInternetFetch: vi.fn<typeof fetch>(),
    }),
    effectsPort: createHostedRuntimeEffectsPortStub({ recordLinqDeliveryOutcome }),
  };
  const first = await drainHostedPreparedAssistantDeliveries(drainInput);
  expect(first[0]?.deliveryStatus).toBe(scenario.partial ? "retryable" : "sent");
  const noticeAttempts = sends.filter((send) => send.kind === "notice");
  expect(new Set(noticeAttempts.map((send) => send.key)).size).toBe(scenario.expectedNotices);
  const noticeAttemptCount = noticeAttempts.length;
  if (scenario.partial) {
    for (const retrySucceeds of [false, true]) {
      const pending = await readAssistantOutboxIntent(fixture.vaultRoot, intent.intentId);
      expect(pending?.deliveryConfirmationPending).toBe(false);
      if (!pending?.nextAttemptAt) throw new Error("Expected durable link retry");
      vi.setSystemTime(new Date(pending.nextAttemptAt));
      linkFails = !retrySucceeds;
      const retried = await drainHostedPreparedAssistantDeliveries(drainInput);
      expect(retried[0]?.deliveryStatus).toBe(retrySucceeds ? "sent" : "retryable");
    }
  }
  expect(sends.filter((send) => send.kind === "notice")).toHaveLength(noticeAttemptCount);
  for (const kind of ["primary", "link"] as const) {
    expect(new Set(sends.filter((send) => send.kind === kind).map((send) => send.key)).size).toBe(1);
  }
  const completed = await readAssistantOutboxIntent(fixture.vaultRoot, intent.intentId);
  expect(completed).toMatchObject({
    status: "sent",
    delivery: { providerMessageIds: ["linq_primary_accepted", "linq_link_accepted"] },
  });
  const noticeOutcomes = recordLinqDeliveryOutcome.mock.calls
    .map(([outcome]) => outcome)
    .filter((outcome) => outcome.idempotencyKey?.startsWith("assistant-link-delay:"));
  if (scenario.expectedNotices && !scenario.noticeFails) {
    expect(noticeOutcomes).toHaveLength(1);
  }
  for (const outcome of noticeOutcomes) {
    expect(outcome.intentId).toBeNull();
    expect(outcome.answeredMailboxItemIds ?? []).toEqual([]);
  }
});

async function createHostedLinqAttachmentFixture(input: {
  answeredMailboxItemIds?: readonly string[];
  autoReply?: boolean;
  card?: HostedAssistantResponseCard;
  homeRoute?: {
    directRecipientPhoneNumber: string;
    fromPhoneNumber: string;
  };
  imageCount?: number;
  key: string;
  mediaKind?: "vault_file" | "vault_image";
  message?: string;
  target: string;
}) {
  const workspace = await createHostedRuntimeWorkspace(
    `hosted-runtime-linq-${input.key}-`,
  );
  cleanupTasks.push(workspace.cleanup);

  const mediaKind = input.mediaKind ?? "vault_image";
  const media: HostedAssistantDeliveryMedia[] = [];
  let actionApprovalPort: HostedRuntimeActionApprovalPort | null = null;
  if (mediaKind === "vault_file") {
    const fileBytes = new TextEncoder().encode("%PDF-1.4\nfixture\n");
    const fileRef = `documents/${input.key}.pdf`;
    const filePath = path.join(workspace.vaultRoot, fileRef);
    const approvalGeneration = "b".repeat(64);
    const approvalId = `haa_${"a".repeat(32)}`;
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, fileBytes);
    media.push({
      approvalGeneration,
      approvalId,
      contentType: "application/pdf",
      filename: `${input.key}.pdf`,
      kind: "vault_file",
      ref: fileRef,
      sha256: createHash("sha256").update(fileBytes).digest("hex"),
      sizeBytes: fileBytes.byteLength,
    });
    actionApprovalPort = {
      consume: vi.fn(async () => ({
        approvalGeneration,
        approvalId,
        status: "approved" as const,
      })),
      read: vi.fn(async () => {
        throw new Error("Vault-file approval read was not expected.");
      }),
      request: vi.fn(async () => {
        throw new Error("Vault-file approval request was not expected.");
      }),
    };
  } else {
    const imageBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d,
    ]);
    for (let index = 0; index < (input.imageCount ?? 1); index += 1) {
      const imageKey = input.imageCount
        ? `${input.key}-${index + 1}`
        : input.key;
      const imageRef = `raw/captures/${imageKey}.png`;
      const imagePath = path.join(workspace.vaultRoot, imageRef);
      await mkdir(path.dirname(imagePath), { recursive: true });
      await writeFile(imagePath, imageBytes);
      media.push({
        alt: "Private generated image",
        contentType: "image/png",
        filename: `${imageKey}.png`,
        kind: "vault_image",
        ref: imageRef,
        sha256: createHash("sha256").update(imageBytes).digest("hex"),
        sizeBytes: imageBytes.byteLength,
        source: "gpt-image-2",
      });
    }
  }
  const intent = await createAssistantOutboxIntent({
    actorId:
      input.homeRoute?.directRecipientPhoneNumber ?? `actor_${input.key}`,
    ...(input.answeredMailboxItemIds
      ? { answeredMailboxItemIds: input.answeredMailboxItemIds }
      : {}),
    ...(input.homeRoute
      ? {
          bindingDelivery: { kind: "thread" as const, target: input.target },
          deliverySource: {
            fromPhoneNumber: input.homeRoute.fromPhoneNumber,
            kind: "linq" as const,
          },
          explicitTarget: null,
        }
      : { explicitTarget: input.target }),
    ...(input.card ? { card: input.card } : {}),
    channel: "linq",
    dedupeToken: input.key,
    identityId: `identity_${input.key}`,
    media,
    message: input.message ?? "Private generated image",
    sessionId: `session_${input.key}`,
    threadId: input.target,
    threadIsDirect: true,
    ...(input.autoReply ? { turnTrigger: "automation-auto-reply" as const } : {}),
    turnId: `turn_${input.key}`,
    vault: workspace.vaultRoot,
  });
  const effect = buildHostedAssistantDeliveryEffect({
    dedupeKey: intent.dedupeKey,
    deliveryPhase: "background_retry",
    effectId: intent.intentId,
    payload: {
      actorId: intent.actorId,
      answeredMailboxItemIds: intent.answeredMailboxItemIds,
      bindingDeliveryKind: "thread",
      bindingDeliveryTarget: input.target,
      ...(intent.card ? { card: intent.card } : {}),
      channel: "linq",
      deliverySourceKey: input.homeRoute
        ? `linq:${input.homeRoute.fromPhoneNumber}`
        : null,
      explicitTarget: input.homeRoute ? null : input.target,
      idempotencyKey:
        intent.deliveryIdempotencyKey ?? `assistant-outbox:${intent.intentId}`,
      identityId: intent.identityId,
      media,
      message: intent.message,
      replyToMessageId: intent.replyToMessageId,
      sessionId: intent.sessionId,
      subject: intent.subject,
      threadId: intent.threadId,
      threadIsDirect: intent.threadIsDirect,
      transportIdempotent: intent.deliveryTransportIdempotent,
      turnId: intent.turnId,
    },
  });
  const linqDeliveryContext = {
    directRecipientPhoneNumber:
      input.homeRoute?.directRecipientPhoneNumber ?? null,
    fromPhoneNumber: input.homeRoute?.fromPhoneNumber ?? null,
    replyToMessageId: null,
    routeAuthority: null,
    service: "iMessage" as const,
    target: input.target,
    threadIsDirect: true,
  };

  return {
    actionApprovalPort,
    effect,
    intent,
    linqDeliveryContext,
    target: input.target,
    vaultRoot: workspace.vaultRoot,
    wake: buildHostedExecutionRuntimeTimerWake({
      eventId: `evt_hosted_${input.key}`,
      occurredAt: "2026-08-06T20:00:00.000Z",
      triggerKind: "runtime_timer",
      userId: `member_${input.key}`,
    }),
  };
}

async function createHostedLinqReactionFixture() {
  const workspace = await createHostedRuntimeWorkspace(
    "hosted-runtime-linq-reaction-confirmation-",
  );
  cleanupTasks.push(workspace.cleanup);

  const mailboxItemId = "mailbox_item_reaction_confirmation";
  const messageId = "linq_message_reaction_confirmation";
  const target = "linq_chat_reaction_confirmation";
  const intent = await createAssistantOutboxIntent({
    actorId: "actor_reaction_confirmation",
    answeredMailboxItemIds: [mailboxItemId],
    bindingDelivery: { kind: "thread", target },
    channel: "linq",
    dedupeToken: "reaction-confirmation",
    identityId: "identity_reaction_confirmation",
    message: "",
    operation: { kind: "message-reaction", reaction: "heart" },
    replyToMessageId: messageId,
    sessionId: "session_reaction_confirmation",
    threadId: target,
    threadIsDirect: true,
    turnId: "turn_reaction_confirmation",
    vault: workspace.vaultRoot,
  });
  const effect = buildHostedAssistantDeliveryEffect({
    dedupeKey: intent.dedupeKey,
    deliveryPhase: "background_retry",
    effectId: intent.intentId,
    payload: {
      actorId: intent.actorId,
      answeredMailboxItemIds: intent.answeredMailboxItemIds,
      bindingDeliveryKind: "thread",
      bindingDeliveryTarget: target,
      channel: "linq",
      deliverySourceKey: null,
      explicitTarget: null,
      idempotencyKey:
        intent.deliveryIdempotencyKey ?? `assistant-outbox:${intent.intentId}`,
      identityId: intent.identityId,
      media: [],
      message: "",
      replyToMessageId: messageId,
      sessionId: intent.sessionId,
      subject: null,
      threadId: target,
      threadIsDirect: true,
      transportIdempotent: intent.deliveryTransportIdempotent,
      turnId: intent.turnId,
    },
  });

  return {
    effect,
    intent,
    linqDeliveryContext: {
      directRecipientPhoneNumber: null,
      fromPhoneNumber: null,
      replyToMessageId: messageId,
      routeAuthority: null,
      service: "iMessage" as const,
      target,
      threadIsDirect: true,
    },
    mailboxItemId,
    messageId,
    vaultRoot: workspace.vaultRoot,
    wake: buildHostedExecutionRuntimeTimerWake({
      eventId: "evt_hosted_reaction_confirmation",
      occurredAt: "2026-08-06T20:00:00.000Z",
      triggerKind: "runtime_timer",
      userId: "member_reaction_confirmation",
    }),
  };
}

function buildHostedLinqDrainInput(input: {
  fixture: Awaited<ReturnType<typeof createHostedLinqAttachmentFixture>>;
  providerFetch: typeof fetch;
  publicInternetFetch: typeof fetch;
}) {
  return {
    ...(input.fixture.actionApprovalPort
      ? { actionApprovalPort: input.fixture.actionApprovalPort }
      : {}),
    assistantDeliveryEffects: [input.fixture.effect],
    effectsPort: createHostedRuntimeEffectsPortStub(),
    forwardedEnv: {
      LINQ_API_TOKEN: "linq-token",
    },
    linqDeliveryContext: input.fixture.linqDeliveryContext,
    platformEnv: {},
    providerFetch: input.providerFetch,
    publicInternetFetch: input.publicInternetFetch,
    vaultRoot: input.fixture.vaultRoot,
    wake: input.fixture.wake,
  };
}

async function readFetchRequestBody(
  request: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
): Promise<string> {
  if (typeof init?.body === "string") {
    return init.body;
  }
  return request instanceof Request ? await request.clone().text() : "";
}

const SYNTHETIC_SLEEP_CARD = {
  kind: "sleep_summary", version: 1, localDate: "2026-11-03",
  bedtime: null, wakeTime: null, totalSleepMinutes: 436, score: null,
  stages: null, awakeMinutes: null, efficiencyPercent: null,
  hrv: null, restingHeartRate: null, wakeUps: null,
} as const;


it("keeps a hosted sleep-note partial unconsumed with no link notice and completes both identities on replay", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date("2026-08-06T20:00:00.000Z"));
  const note = "Synthetic sleep context.";
  const fixture = await createHostedLinqAttachmentFixture({
    card: SYNTHETIC_SLEEP_CARD, imageCount: 0, key: "synthetic-sleep-note",
    answeredMailboxItemIds: ["synthetic-mailbox"], message: renderAssistantResponseCardText(SYNTHETIC_SLEEP_CARD, note),
    homeRoute: { directRecipientPhoneNumber: "+12025550100", fromPhoneNumber: "+12025550101" }, target: "synthetic-sleep-chat",
  });
  fixture.effect = { ...fixture.effect, deliveryPhase: "foreground_current_turn" };
  let failNote = true;
  const accepted = new Map<string, string>();
  const sends: string[] = [];
  const providerFetch = vi.fn<typeof fetch>(async (request, init) => {
    if (String(request).endsWith("/capability/check_imessage")) return new Response(JSON.stringify({ available: true }));
    const { message } = JSON.parse(await readFetchRequestBody(request, init));
    const isCard = message.parts[0].type === "imessage_app";
    if (!isCard) expect(message.parts).toEqual([{ type: "text", value: note }]);
    sends.push(message.idempotency_key);
    if (!isCard && failNote) return new Response("{}", { status: 422 });
    const id = accepted.get(message.idempotency_key) ?? (isCard ? "synthetic-card" : "synthetic-note");
    accepted.set(message.idempotency_key, id);
    return new Response(JSON.stringify({ message: { id } }));
  });
  const recordLinqDeliveryOutcome = vi.fn<NonNullable<ReturnType<typeof createHostedRuntimeEffectsPortStub>["recordLinqDeliveryOutcome"]>>(async () => {});
  const drainInput = { ...buildHostedLinqDrainInput({ fixture, providerFetch, publicInternetFetch: vi.fn<typeof fetch>() }), effectsPort: createHostedRuntimeEffectsPortStub({ recordLinqDeliveryOutcome }) };
  const first = await drainHostedPreparedAssistantDeliveries(drainInput);
  expect(first[0]?.deliveryStatus).toBe("retryable");
  const pending = await readAssistantOutboxIntent(fixture.vaultRoot, fixture.intent.intentId);
  expect(pending).toMatchObject({ card: SYNTHETIC_SLEEP_CARD, deliveryConfirmationPending: false, delivery: { providerMessageIds: ["synthetic-card"] } });
  expect(recordLinqDeliveryOutcome.mock.calls.map(([outcome]) => outcome)).toEqual([expect.objectContaining({ failureCode: "ASSISTANT_LINQ_RICH_LINK_PARTIAL_DELIVERY", providerMessageIds: ["synthetic-card"] })]);
  for (const [outcome] of recordLinqDeliveryOutcome.mock.calls) expect(outcome.answeredMailboxItemIds ?? []).toEqual([]);
  if (!pending?.nextAttemptAt) throw new Error("Expected sleep-note retry.");
  vi.setSystemTime(new Date(pending.nextAttemptAt));
  failNote = false;
  const recovered = await drainHostedPreparedAssistantDeliveries(drainInput);
  expect(recovered[0]?.deliveryStatus).toBe("sent");
  expect(accepted.size).toBe(2);
  const key = `assistant-outbox:${fixture.intent.intentId}`;
  expect(sends).toEqual([key, `${key}:note`, key, `${key}:note`]);
  expect(recordLinqDeliveryOutcome.mock.calls.at(-1)?.[0]).toMatchObject({ providerMessageIds: ["synthetic-card", "synthetic-note"], answeredMailboxItemIds: ["synthetic-mailbox"] });
});
